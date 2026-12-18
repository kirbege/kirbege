/**
 * Report ingestion: a `kirbege assure` report (JSON) uploaded by the CLI with a project API token.
 *
 * - Idempotent: the same report body uploaded twice is one run.
 * - A finding is identified by its stable ID (disc_...) within the project. Its latest evidence replaces the
 *   old one; the status people set (investigating, resolved, ignored) is kept.
 * - A finding absent from the newest run for its period is marked no longer detected.
 * Only reports are stored: never provider credentials, never the ledger or raw usage.
 */
import { z } from 'zod';
import { countShown, exactMinor, findingTotals, MinorUnitRangeError, parseTimestamp, reportInDigits, reportSchema, restId, settledApart, SETTLES_AN_AMOUNT, sumMinor, type KnownFinding, type ReportCloseData, type ReportData } from '@kirbege/core';
import type { Db, Tx } from './db.js';
import { sha256, uuid } from './crypto.js';
import { audit, HubError, limitsFor, type Actor } from './orgs.js';
import { detectAnomalies, type Anomaly } from './anomalies.js';
import { knownBefore, lockFindings, recount } from './counted-once.js';
import { SCAN_PLAN } from './totals.js';
import { applyMaterialityRule, decisionProblem, NEEDS_DOCUMENT, recoversMoney, requiresSecondApproval, type PendingDecision } from './queries.js';

export const MAX_REPORT_BYTES = 10 * 1024 * 1024;

export { reportSchema };
/** A report as the hub stores it: read with core's schema, the summary recomputed from the findings. */
export type UploadedReport = ReportData;
export type UploadedClose = ReportCloseData;

export function parseReport(body: string): UploadedReport {
  if (Buffer.byteLength(body) > MAX_REPORT_BYTES) throw new HubError('Report is larger than 10 MB', 413);
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new HubError('Report is not valid JSON');
  }
  const parsed = reportSchema.safeParse(json);
  if (!parsed.success) throw new HubError(`Not a kirbege assure report: ${z.prettifyError(parsed.error).slice(0, 1000)}`);
  if (Date.parse(parsed.data.period.end) <= Date.parse(parsed.data.period.start)) throw new HubError('Report period ends before it starts');
  const ids = new Set<string>();
  for (const d of parsed.data.discrepancies) {
    if (ids.has(d.id)) throw new HubError(`Discrepancy ${d.id} appears twice in the report`);
    ids.add(d.id);
    if (d.impact.currency.toLowerCase() !== parsed.data.currency) throw new HubError(`Discrepancy ${d.id} is in ${d.impact.currency.toUpperCase()}, the report in ${parsed.data.currency.toUpperCase()}: one currency per report`);
  }
  return totalled(parsed.data);
}

/** The report with its summary worked out from its findings, its amounts in `digits` decimals where that is asked for. */
function totalled(given: UploadedReport, digits = given.minorUnitDigits): UploadedReport {
  // Every amount in the report is a whole number a JavaScript number holds exactly (the schema refuses the rest). The
  // hub adds them up, here and on every page that shows the run: a report whose amounts together pass that range is
  // refused now, whole, so no total computed from it later can be rounded or fail.
  try {
    const report = reportInDigits(given, digits);
    if (!report) {
      const c = given.currency.toUpperCase();
      throw new HubError(`This report writes ${c} with ${given.minorUnitDigits} decimals and this project's earlier ones with ${digits}, and some of its amounts cannot be written that way without rounding. Set minorUnitDigits: ${digits} on the plans, or upload to another project`);
    }
    const abs = (v: number | null | undefined) => Math.abs(v ?? 0);
    sumMinor(report.discrepancies.map((d) => abs(d.impact.amountMinor)), 'The findings\' amounts together');
    sumMinor(report.customers.map((c) => abs(c.expectedChargeMinor)), 'The customers\' expected charges together');
    sumMinor(report.customers.map((c) => abs(c.invoicedTotalMinor)), 'The customers\' invoiced totals together');
    // The summary is a function of the findings: computed here, so a report cannot show totals its findings do not have.
    return { ...report, summary: { ...report.summary, ...findingTotals(report.discrepancies) } };
  } catch (err) {
    if (err instanceof MinorUnitRangeError) throw new HubError(`Not a kirbege assure report: ${err.message}`);
    throw err;
  }
}

/**
 * The findings with these IDs that the project has, and the rests of them (settled.ts): for each, the amount a person
 * settled it at, or null where nobody did. What the materiality rule accepted has no such amount, and is looked at again whole.
 */
async function knownFindings(tx: Tx, projectId: string, ids: string[]): Promise<Map<string, KnownFinding>> {
  const out = new Map<string, KnownFinding>();
  for (let next = ids; next.length;) {
    const rows = await tx.query<{ id: string; resolution: string | null; settled_minor: string | number | null }>(
      "select id, case when status = 'resolved' then resolution end as resolution, settled_minor from discrepancies where project_id = $1 and id = any($2::text[])", [projectId, next]);
    for (const r of rows) out.set(r.id, { settledMinor: r.settled_minor !== null && SETTLES_AN_AMOUNT.has(r.resolution ?? '') ? exactMinor(r.settled_minor) : null });
    next = rows.map((r) => restId(r.id)).filter((id) => !out.has(id));
  }
  return out;
}

/** How far ahead of the hub's clock a report may be dated (clock skew between a CI runner and the hub). */
const FUTURE_SKEW_MS = 10 * 60_000;

export interface IngestResult {
  runId: string;
  duplicate: boolean;
  /** The report's period, so a caller that alerts does not read the report a second time. */
  period: { start: string; end: string };
  newIds: string[];
  newConfirmed: { id: string; customer: string; category: string; title: string; impactMinor: number | null }[];
  /** Findings marked resolved (usage corrected) that the provider still bills wrongly: open again. */
  reopened: { id: string; customer: string; reason: string; impactMinor: number | null; confidence: string }[];
  noLongerDetected: number;
  /** Customers whose recorded usage changed sharply from the previous period, first seen in this upload. */
  anomalies: Anomaly[];
  /**
   * Decisions the report carried for findings new to the hub (settled or ignored in the CLI's previous report) that
   * were not applied, because the organization requires a second approval: they wait for a member.
   */
  awaitingApproval: number;
  /**
   * Findings that can still be fixed the normal way before the period's invoice closes, and that no earlier upload for
   * the period already listed: each is alerted once.
   */
  closing?: { closesAt: string; provider?: string; fixable: { id: string; customer: string; action: string; deadline: string; confidence: string; amountMinor: number | null }[] };
}

/**
 * A scan's findings of usage on a meter no line bills, beside the ones the project has. Each is of a window that begins
 * where the scan first sees the customer billed without that meter, so as the scan's own window moves on, the same
 * usage is found over less and less of its time. One inside the time of an earlier finding is that finding, read in
 * part; one that holds an earlier finding's time replaces it. Two findings would be the same units twice.
 */
async function unbilledBefore<F extends { id: string; customer: string; cause?: string | undefined; period: { start: string; end: string }; evidence: { ref: string }[] }>(tx: Tx, projectId: string, found: F[]) {
  const meterOf = (d: { evidence: { ref: string }[] }) => d.evidence[0]?.ref ?? '';
  const mine = found.filter((d) => d.cause === 'meter_not_billed');
  const readInPart = new Set<string>();
  const replaced: string[] = [];
  if (mine.length === 0) return { discrepancies: found, readInPart, replaced };
  const before = (await tx.query<{ id: string; customer: string; period_start: Date; period_end: Date; evidence: { ref: string }[] }>(
    "select id, customer, period_start, period_end, evidence from discrepancies where project_id = $1 and from_scan and still_detected and cause = 'meter_not_billed' and customer = any($2::text[])",
    [projectId, [...new Set(mine.map((d) => d.customer))]])).map((r) => ({ ...r, start: new Date(r.period_start).getTime(), end: new Date(r.period_end).getTime() }));
  const discrepancies: F[] = [];
  for (const d of found) {
    const [start, end] = [Date.parse(d.period.start), Date.parse(d.period.end)];
    const same: typeof before = d.cause === 'meter_not_billed' ? before.filter((b) => b.customer === d.customer && meterOf(b) === meterOf(d)) : [];
    const whole = same.find((b) => b.start < start && b.end >= end);
    for (const b of same) if (b !== whole && b.id !== d.id && b.start >= start && b.end <= end) replaced.push(b.id);
    if (!whole) { discrepancies.push(d); continue; }
    if (!readInPart.has(whole.id)) discrepancies.push({ ...d, id: whole.id });
    readInPart.add(whole.id);
  }
  return { discrepancies, readInPart, replaced };
}

export async function ingestReport(
  db: Db,
  auth: { orgId: string; projectId: string; tokenId?: string; actor?: Actor },
  body: string,
  opts: {
    cliVersion?: string; now?: Date; sample?: boolean;
    /** Runs in the ingest's transaction once the report is stored (a duplicate too): the alerts it raises are queued here. */
    within?: (tx: Tx, result: IngestResult) => Promise<void>;
  } = {},
): Promise<IngestResult> {
  const uploaded = parseReport(body);
  const hash = sha256(body);
  const now = opts.now ?? new Date();
  // "Newest" decides which run updates and retires findings: a report dated in the future would win over every honest
  // upload after it, so its date may not be ahead of the hub's clock.
  if (Date.parse(uploaded.generatedAt) > now.getTime() + FUTURE_SKEW_MS) throw new HubError(`The report is dated ${uploaded.generatedAt}, after this hub's time (${now.toISOString()}): check the clock where the CLI runs`);
  const actor: Actor = auth.actor ?? { type: 'token', id: auth.tokenId ?? '' };
  const store = async (tx: Tx): Promise<IngestResult> => {
    // One upload at a time per organization. Two at once would both pass the checks below: the same report twice
    // (the second then fails on the unique hash instead of answering "duplicate"), or two more than the plan allows.
    await lockFindings(tx, auth.orgId);
    const dup = await tx.query<{ id: string }>('select id from runs where project_id = $1 and content_hash = $2', [auth.projectId, hash]);
    if (dup[0]) return { runId: dup[0].id, duplicate: true, period: uploaded.period, newIds: [], newConfirmed: [], reopened: [], noLongerDetected: 0, anomalies: [], awaitingApproval: 0 };

    const [org] = await tx.query<{ plan: string }>('select plan from organizations');
    const [{ n }] = await tx.query<{ n: number }>("select count(*)::int as n from runs where uploaded_at > $1::timestamptz - interval '30 days'", [now]) as [{ n: number }];
    const limit = limitsFor(org!.plan).uploadsPer30Days;
    if (n >= limit) throw new HubError(`Upload limit reached: your plan allows ${limit} uploads per 30 days`, 429);

    // A project's amounts in one currency are all in the same decimals, so any of them can be added to any other: 500000
    // yen written with two decimals and 300 written with none are 5,300 JPY, not 500,300 (2026-12-16 review). The first
    // run in a currency sets them, and a later report that writes it otherwise is converted, exactly, or refused.
    const [first] = await tx.query<{ d: number }>('select minor_unit_digits as d from runs where project_id = $1 and lower(currency) = lower($2) limit 1', [auth.projectId, uploaded.currency]);
    const given = first ? totalled(uploaded, first.d) : uploaded;
    // A finding worth more than it was settled at is two: what was settled, and the rest, open. Everything below sees both.
    const decidedBefore = await knownFindings(tx, auth.projectId, given.discrepancies.map((d) => d.id));
    const unbilled = given.plan === SCAN_PLAN ? await unbilledBefore(tx, auth.projectId, given.discrepancies) : null;
    const report = { ...given, discrepancies: settledApart(unbilled?.discrepancies ?? given.discrepancies, (id) => decidedBefore.get(id), given.minorUnitDigits) };

    const runId = uuid();
    const { period } = report;
    const scan = report.plan === SCAN_PLAN;
    // Customers the run could not read or price in full: what it does not repeat of theirs was not looked at again.
    const partly = [...new Set(report.partlyChecked ?? [])];
    // Invoice lines a scan read and did not compare: the findings on them, and the rests of those, were not either.
    const skipped = report.notLookedAt ?? [];
    const notLookedAt = [...(await knownFindings(tx, auth.projectId, skipped.flatMap((l) => l.findings))).keys()];
    const notInFull = new Set([...partly, ...skipped.map((l) => l.customer)]);
    // Only the newest run decides what a finding is and whether it is still there (uploads can arrive out of order): the
    // newest of its kind in its currency. A report is in one, and says nothing about findings in another: a scan uploads
    // one for each. A reconciliation is of a period, and the newest of that period has the last word on all of it. A
    // scan's window moves from day to day, and it looks at the lines that ended inside it: a late scan's finding is
    // decided by a newer one whose window has that line, and is news where none has.
    const newer = await tx.query<{ period_start: Date; period_end: Date }>(
      `select period_start, period_end from runs
       where project_id = $1 and lower(currency) = lower($2) and generated_at > $3 and (plan = $4) = $5 and ($5 or (period_start = $6 and period_end = $7))`,
      [auth.projectId, report.currency, report.generatedAt, SCAN_PLAN, scan, period.start, period.end]);
    const windows = newer.map((r) => [new Date(r.period_start).getTime(), new Date(r.period_end).getTime()] as const);
    const superseded = (d: { period: { end: string } }) => (scan ? windows.some(([s, e]) => Date.parse(d.period.end) > s && Date.parse(d.period.end) <= e) : windows.length > 0);
    // Fixable before the close and not listed by an earlier upload for this period: alerted once each. A report that comes
    // after a newer one of its period alerts nothing: what it lists may be fixed, and the newer one said what is not.
    let closing: IngestResult['closing'];
    const open = new Set(report.discrepancies.filter((d) => (d.status === 'open' || d.status === 'investigating') && !superseded(d)).map((d) => d.id)); // the CLI's own statuses
    if (report.close && report.close.state !== 'closed' && Date.parse(report.close.closesAt) > now.getTime()) {
      const earlier = await tx.query<{ id: string }>(
        `select f->>'id' as id from runs, jsonb_array_elements(coalesce(close->'fixable', '[]'::jsonb)) f
         where project_id = $1 and period_start = $2 and period_end = $3`, [auth.projectId, period.start, period.end]);
      const seen = new Set(earlier.map((r) => r.id));
      const fixable = report.close.fixable.filter((f) => !seen.has(f.id) && open.has(f.id));
      if (fixable.length) closing = { closesAt: report.close.closesAt, ...(report.close.provider ? { provider: report.close.provider } : {}), fixable };
    }

    // Only the report's own findings are looked up (by the primary key), not every finding the project ever had:
    // that list grows with each period, and each upload read all of it.
    const readInPart = unbilled?.readInPart ?? new Set<string>();
    const existing = new Set((await tx.query<{ id: string }>('select id from discrepancies where project_id = $1 and id = any($2::text[])', [auth.projectId, report.discrepancies.map((d) => d.id)])).map((r) => r.id));
    const newIds = report.discrepancies.filter((d) => !existing.has(d.id)).map((d) => d.id);
    const fresh = new Set(newIds);

    await tx.query(
      `insert into runs (id, org_id, project_id, content_hash, period_start, period_end, plan, currency, minor_unit_digits, generated_at, uploaded_at,
        summary, sources, customers, warnings, not_checked, new_count, cli_version, sample, unit, compared, close, coverage, partly_checked)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
      [runId, auth.orgId, auth.projectId, hash, period.start, period.end, report.plan, report.currency, report.minorUnitDigits, report.generatedAt, now,
        JSON.stringify(report.summary), JSON.stringify(report.sources), JSON.stringify(report.customers), JSON.stringify(report.warnings),
        JSON.stringify(report.notChecked), newIds.length, opts.cliVersion?.slice(0, 40) ?? null, Boolean(opts.sample), report.unit ?? null, JSON.stringify(report.compared),
        report.close ? JSON.stringify(report.close) : null, report.coverage ? JSON.stringify(report.coverage) : null, notInFull.size],
    );

    // Set-based writes: the findings go in as JSON arrays, unpacked by Postgres, a thousand at a time,
    // instead of one statement per finding while the organization's audit lock is held.
    const reopened: IngestResult['reopened'] = [];
    const row = (d: typeof report.discrepancies[number]) => ({
      id: d.id, category: d.category, confidence: d.confidence, severity: d.severity, customer: d.customer, title: d.title, expected: d.expected, actual: d.actual,
      measure: d.measure, units: d.units ?? null, impact_minor: d.impact.amountMinor, currency: d.impact.currency, direction: d.impact.direction, method: d.impact.method,
      evidence: d.evidence, period_end: d.period.end, dimension: d.dimension ? `${d.dimension.key}=${d.dimension.value}` : null, cause: d.cause ?? null, group_id: d.group ?? null,
      customer_name: d.customerName ?? null, recovery_action: d.recovery?.action ?? null, recovery_text: d.recovery?.text ?? null, recovery_deadline: d.recovery?.deadline ?? null,
      count_shown: countShown(d), below_minor_unit: d.impact.belowMinorUnit === true,
    });
    const COLS = `id text, category text, confidence text, severity text, customer text, title text, expected text, actual text, measure text, units text,
      impact_minor bigint, currency text, direction text, method text, evidence jsonb, period_end timestamptz, dimension text, cause text, group_id text, customer_name text,
      recovery_action text, recovery_text text, recovery_deadline timestamptz, count_shown boolean, below_minor_unit boolean`;
    const chunks = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / 1000) }, (_, i) => xs.slice(i * 1000, i * 1000 + 1000));
    // A status set in the CLI's previous report (--previous) is honoured on first upload, with one exception. A
    // decision that takes money out of the open total (settled or ignored, on a finding with an amount) is the kind
    // the dashboard has a second person approve when the organization requires it, and an upload token is not a
    // second person. With that setting on, the finding arrives open with the decision proposed, and a member approves
    // or rejects it; a decision the dashboard itself would refuse (no document, no resolution) arrives open with a
    // note saying why. The audit log says how many decisions an upload carried, and which.
    const secondApproval = await requiresSecondApproval(tx);
    const carried = { applied: [] as string[], proposed: [] as string[], refused: [] as string[] };
    const decision = (d: typeof report.discrepancies[number]) => {
      const kind = d.status === 'resolved' ? d.resolution?.kind ?? null : null;
      const asUploaded = {
        status: d.status as string, status_note: d.note ?? null, resolution: kind, recovered_minor: d.status === 'resolved' ? d.resolution?.recoveredMinor ?? null : null,
        recovered_ref: d.status === 'resolved' ? d.resolution?.reference ?? null : null, pending: null as PendingDecision | null,
      };
      if (d.status !== 'resolved' && d.status !== 'ignored') return asUploaded;
      // Recovered money is at most what the finding was worth: a larger figure would inflate "recovered" for everyone.
      const recovered = d.resolution?.recoveredMinor;
      if (d.status === 'resolved' && recovered !== undefined && recovered > Math.abs(d.impact.amountMinor ?? 0)) {
        carried.refused.push(d.id);
        return { status: 'open', resolution: null, recovered_minor: null, recovered_ref: null, pending: null,
          status_note: `The uploaded report marked this recovered with ${recovered} minor units, more than the finding's ${Math.abs(d.impact.amountMinor ?? 0)}. Decide it here.` };
      }
      const wrongWay = kind && recoversMoney(kind) ? decisionProblem({ status: 'resolved', resolution: kind, note: '', reference: 'any' }, d.impact.amountMinor, scan) : null;
      if (wrongWay) {
        carried.refused.push(d.id);
        return { status: 'open', resolution: null, recovered_minor: null, recovered_ref: null, pending: null, status_note: `The uploaded report marked this ${kind!.replace(/_/g, ' ')}. ${wrongWay}. Decide it here.` };
      }
      if (!secondApproval || !d.impact.amountMinor) { carried.applied.push(d.id); return asUploaded; }
      const held = { status: 'open', resolution: null, recovered_minor: null, recovered_ref: null };
      const reference = kind && NEEDS_DOCUMENT.includes(kind) ? d.resolution?.reference ?? null : null;
      const problem = decisionProblem({ status: d.status, note: d.note ?? '', ...(kind ? { resolution: kind } : {}), ...(reference ? { reference } : {}) }, d.impact.amountMinor, scan);
      if (problem) {
        carried.refused.push(d.id);
        return { ...held, status_note: `The uploaded report marked this ${d.status}${kind ? ` (${kind.replace(/_/g, ' ')})` : ''}, which needs a second approval here and cannot be proposed as it is: ${problem}. Decide it here.`.slice(0, 2000), pending: null };
      }
      carried.proposed.push(d.id);
      const pending: PendingDecision = {
        status: d.status, resolution: kind, note: d.note ?? null, reference, impact_minor: String(d.impact.amountMinor), source: 'upload',
        recovered_minor: recoversMoney(kind) && d.resolution?.recoveredMinor !== undefined ? String(d.resolution.recoveredMinor) : null,
      };
      return { ...held, status_note: null, pending };
    };
    for (const part of chunks(report.discrepancies.filter((d) => fresh.has(d.id)))) {
      const rows = part.map((d) => {
        const decided = decision(d);
        return { ...row(d), period_start: d.period.start, first_detected_at: d.detectedAt, still: !superseded(d), ...decided,
          // What the report says it was settled at counts only beside an amount: one settled here without a second approval,
          // because it is worth nothing yet, is settled at nothing.
          settled_minor: decided.status !== 'resolved' && decided.status !== 'ignored' ? null : d.impact.amountMinor ? d.resolution?.settledMinor ?? d.impact.amountMinor : d.impact.amountMinor };
      });
      await tx.query(
        `insert into discrepancies (org_id, project_id, id, period_start, period_end, category, confidence, severity, customer, title, expected, actual,
          measure, units, impact_minor, currency, direction, method, evidence, dimension, cause, group_id, customer_name, recovery_action, recovery_text, recovery_deadline, count_shown, below_minor_unit,
          first_detected_at, first_run_id, last_run_id, last_seen_at, status, status_note, resolution, recovered_minor, settled_minor, recovered_ref, pending, pending_at, still_detected, from_scan)
         select $1, $2, x.id, x.period_start, x.period_end, x.category, x.confidence, x.severity, x.customer, x.title, x.expected, x.actual,
          x.measure, x.units, x.impact_minor, x.currency, x.direction, x.method, x.evidence, x.dimension, x.cause, x.group_id, x.customer_name, x.recovery_action, x.recovery_text, x.recovery_deadline, x.count_shown, x.below_minor_unit,
          x.first_detected_at, $3, $3, $4, x.status, x.status_note, x.resolution, x.recovered_minor, x.settled_minor, x.recovered_ref,
          nullif(x.pending, 'null'::jsonb), case when nullif(x.pending, 'null'::jsonb) is null then null else $4::timestamptz end, x.still, $6
         from jsonb_to_recordset($5::jsonb) as x(${COLS}, period_start timestamptz, first_detected_at timestamptz, status text, status_note text,
           resolution text, recovered_minor bigint, settled_minor bigint, recovered_ref text, pending jsonb, still boolean)`,
        // A finding first seen in a run older than the newest to look at it (a late or re-run job) is one the newest run
        // does not have, or it would be here already: it is kept, for the run's own page, as no longer detected.
        [auth.orgId, auth.projectId, runId, now, JSON.stringify(rows), scan],
      );
    }
    const current = report.discrepancies.filter((d) => !superseded(d));
    if (current.length) {
      for (const part of chunks(current.filter((d) => !fresh.has(d.id) && !readInPart.has(d.id)))) {
        await tx.query(
          `update discrepancies d set category = x.category, confidence = x.confidence, severity = x.severity, customer = x.customer, title = x.title,
             expected = x.expected, actual = x.actual, measure = x.measure, units = x.units, impact_minor = x.impact_minor, currency = x.currency,
             direction = x.direction, method = x.method, evidence = x.evidence, dimension = x.dimension, cause = x.cause, group_id = x.group_id,
             customer_name = x.customer_name, recovery_action = x.recovery_action, recovery_text = x.recovery_text, recovery_deadline = x.recovery_deadline, count_shown = x.count_shown, below_minor_unit = x.below_minor_unit,
             last_run_id = $2, last_seen_at = $3, still_detected = true, from_scan = $5,
             -- A meter no line bills goes on counting: the time its finding is of grows from scan to scan.
             period_end = case when $5 then x.period_end else d.period_end end
           from jsonb_to_recordset($4::jsonb) as x(${COLS})
           where d.project_id = $1 and d.id = x.id`,
          [auth.projectId, runId, now, JSON.stringify(part.map(row)), scan],
        );
      }
      // Found again over part of its time: still there, at what it was when all of it was read.
      const still = current.filter((d) => readInPart.has(d.id)).map((d) => d.id);
      if (still.length) await tx.query('update discrepancies set last_run_id = $3, last_seen_at = $4, still_detected = true where project_id = $1 and id = any($2::text[])', [auth.projectId, still, runId, now]);
      // The CLI reopens a fix that did not reach the bill (core applyPreviousReport). Only a finding still marked
      // resolved here is reopened, so a status someone changed since is left alone. Rare: one statement each.
      // A scan compares final invoices and carries no decisions: what it still finds, no corrected usage has fixed.
      const unfixed = scan ? new Set((await tx.query<{ id: string }>("select id from discrepancies where project_id = $1 and id = any($2::text[]) and status = 'resolved' and resolution = 'usage_corrected'", [auth.projectId, current.map((d) => d.id)])).map((x) => x.id)) : null;
      for (const d of current) {
        const reason = unfixed?.has(d.id) ? 'A later Stripe scan still finds it on the final invoice, so the corrected usage did not reach the bill' : d.reopened?.reason;
        if (fresh.has(d.id) || !reason) continue;
        const rows = await tx.query<{ id: string }>(
          // Everything the resolution carried goes with it: the recovered amount and its document, who settled it
          // and who approved. Left behind, the page would name the person who resolved it as having set it to New,
          // and the old document would be offered again for the next resolution.
          `update discrepancies set status = 'open', status_note = $3, resolution = null, recovered_minor = null, settled_minor = null, settled_here_minor = null, recovered_ref = null,
             status_by = null, status_at = $4, approved_by = null, approved_at = null
           where project_id = $1 and id = $2 and status = 'resolved' and resolution = 'usage_corrected' returning id`,
          [auth.projectId, d.id, reason, now],
        );
        if (rows[0]) {
          reopened.push({ id: d.id, customer: d.customer, reason, impactMinor: d.impact.amountMinor, confidence: d.confidence });
          await audit(tx, auth.orgId, actor, 'discrepancy.reopened', d.id, { previous: 'usage_corrected', run: runId });
        }
      }
    }
    for (const part of chunks(report.discrepancies)) {
      await tx.query(
        `insert into run_findings (org_id, run_id, project_id, discrepancy_id, confidence, impact_minor, below_minor_unit, is_new)
         select $1, $2, $3, x.id, x.confidence, x.impact_minor, x.below_minor_unit, x.is_new from jsonb_to_recordset($4::jsonb) as x(id text, confidence text, impact_minor bigint, below_minor_unit boolean, is_new boolean)`,
        [auth.orgId, runId, auth.projectId, JSON.stringify(part.map((d) => ({ id: d.id, confidence: d.confidence, impact_minor: d.impact.amountMinor, below_minor_unit: d.impact.belowMinorUnit === true, is_new: fresh.has(d.id) })))],
      );
    }

    // Only findings of this kind of report: a reconciliation that does not repeat what a scan found of the same month
    // did not look for it, and a scan compares Stripe with itself, never with the customer's records. And only what this
    // run looked at: not the customers it read in part, nor the lines it did not compare.
    const kept = [...report.discrepancies.map((d) => d.id), ...notLookedAt];
    const notHere = "project_id = $1 and lower(currency) = lower($5) and still_detected and not (id = any($4::text[])) and not (customer = any($6::text[]))";
    const at = [auth.projectId, period.start, period.end, kept, report.currency, partly];
    const gone = scan
      // A Stripe scan covers a moving window and each finding keeps its invoice line's period: retire scan findings
      // in this report's currency whose line ended inside the window this scan read and that it no longer finds, unless a
      // newer scan has read that line too. (Older ones are out of view, not fixed, and stay.)
      ? (await tx.query(
        `update discrepancies d set still_detected = false
         where ${notHere} and from_scan and period_end > $2 and period_end <= $3
           -- A meter that went silent, or that no line bills, is told from invoices before it, which leave the window while
           -- the problem goes on: these two are over only when the scan says that it looked at them again.
           and (cause is null or cause not in ('usage_stopped', 'meter_not_billed') or id = any($9::text[]))
           and not exists (select 1 from runs r where r.project_id = $1 and r.plan = $7 and lower(r.currency) = lower($5) and r.generated_at > $8 and d.period_end > r.period_start and d.period_end <= r.period_end)
         returning id`, [...at, SCAN_PLAN, report.generatedAt, [...(report.lookedAtAgain ?? []), ...(unbilled?.replaced ?? [])]])).length
      : newer.length ? 0
        : (await tx.query(`update discrepancies set still_detected = false where ${notHere} and not from_scan and period_start = $2 and period_end = $3 returning id`, at)).length;
    await tx.query('update projects set last_upload_at = $2 where id = $1', [auth.projectId, now]);
    // What a scan and a reconciliation both found is counted once, before anything below looks at amounts.
    const compared = await recount(tx, auth.projectId);
    const known = knownBefore(compared, fresh);
    // The project's materiality rule, when on: small confirmed findings accepted as risk (or proposed), and earlier
    // ones reopened when they grew. Findings it accepts are not alerted on as new.
    const rule = await applyMaterialityRule(tx, auth.orgId, auth.projectId, { type: 'system', id: 'materiality-rule' });
    const ruled = rule.accepted ? new Set((await tx.query<{ id: string }>('select id from discrepancies where project_id = $1 and accepted_by_rule and id = any($2::text[])', [auth.projectId, [...fresh]])).map((r) => r.id)) : new Set<string>();
    await audit(tx, auth.orgId, actor, 'report.uploaded', runId, { period: `${period.start}/${period.end}`, discrepancies: report.discrepancies.length, new: newIds.length });
    if (carried.applied.length || carried.proposed.length || carried.refused.length) {
      const listed = (ids: string[]) => (ids.length ? { count: ids.length, ids: ids.slice(0, 200) } : undefined);
      await audit(tx, auth.orgId, actor, 'report.decisions_carried', runId, {
        ...(listed(carried.applied) ? { applied: listed(carried.applied) } : {}), ...(listed(carried.proposed) ? { proposed: listed(carried.proposed) } : {}),
        ...(listed(carried.refused) ? { refused: listed(carried.refused) } : {}), second_approval: secondApproval,
      });
    }

    // What is left of an amount partly decided already, on another finding about the same invoice lines.
    const left = new Map(compared.filter((f) => f.partCountedIn).map((f) => [f.id, f.sign * exactMinor(f.counted)]));
    // Nothing is alerted as new that a newer run looked at: that run no longer finds it.
    const newConfirmed = report.discrepancies
      .filter((d) => !superseded(d) && fresh.has(d.id) && d.confidence === 'confirmed' && d.status === 'open' && !ruled.has(d.id) && !known.has(d.id))
      .map((d) => ({ id: d.id, customer: d.customer, category: d.category, title: d.title, impactMinor: left.get(d.id) ?? d.impact.amountMinor }));
    // A scan holds no customer's recorded usage: read as a run in which nobody used anything, everyone had "stopped".
    const anomalies = scan ? [] : await detectAnomalies(tx, auth.orgId, auth.projectId, {
      id: runId, periodStart: period.start, periodEnd: period.end, currency: report.currency, customers: report.customers,
    }, now);
    return { runId, duplicate: false, period, newIds, newConfirmed, reopened, noLongerDetected: gone, anomalies, awaitingApproval: carried.proposed.length, ...(closing ? { closing } : {}) };
  };
  return db.tenant(auth.orgId, async (tx) => {
    const result = await store(tx);
    // Alerts are stored with the run they are about, or not at all (notify.ts).
    if (opts.within) await opts.within(tx, result);
    return result;
  });
}

/**
 * The statuses people set in the hub, shaped as a previous report for the CLI's --previous, so a finding marked
 * resolved in the dashboard stays resolved in the next run's output and exit code.
 */
export async function statusesForPeriod(db: Db, auth: { orgId: string; projectId: string }, period: { start: string; end: string }) {
  // Read as the engine reads times (a timezone, real calendar dates), and given to Postgres as times. Date.parse
  // takes "2026-02-31T00:00:00Z" and "March 7"; Postgres takes neither, and the request was a 500.
  const start = parseTimestamp(period.start);
  const end = parseTimestamp(period.end);
  if (start === null || end === null) throw new HubError('start and end must be ISO-8601 times with a timezone, such as 2026-01-01T00:00:00Z');
  const rows = await db.tenant(auth.orgId, (tx: Tx) => tx.query<{ id: string; customer: string; status: string; status_note: string | null; first_detected_at: Date; resolution: string | null; recovered_minor: string | number | null; settled_minor: string | number | null; recovered_ref: string | null; part_counted_in: string | null; conflicts_with: string | null; waiting: boolean; digits: number }>(
    // A finding counted in another has that one's status: the money was decided there, up to this one's amount.
    `select d.id, d.customer, d.first_detected_at, s.status, s.status_note, s.resolution, s.recovered_ref, d.part_counted_in, d.conflicts_with, s.pending is not null as waiting,
       coalesce((select r.minor_unit_digits from runs r where r.id = d.last_run_id), 2) as digits,
       case when s.accepted_by_rule then null when d.counted_in is null then s.settled_minor else sign(d.impact_minor) * least(abs(s.settled_minor), abs(d.impact_minor)) end::bigint as settled_minor,
       case when d.counted_in is null then s.recovered_minor else least(s.recovered_minor, abs(coalesce(d.impact_minor, 0))) end as recovered_minor
     from discrepancies d join discrepancies s on s.project_id = d.project_id and s.id = coalesce(d.counted_in, d.id)
     where d.project_id = $1 and d.period_start = $2 and d.period_end = $3 and d.still_detected`,
    [auth.projectId, new Date(start), new Date(end)],
  ));
  // The CLI reports the finding's whole amount, so it is told that part of it is counted in another.
  const noteOf = (r: (typeof rows)[number]) => [r.status_note ?? '', r.part_counted_in ? `Part of this amount is counted in ${r.part_counted_in} in the hub, about the same invoice lines.` : ''].filter(Boolean).join(' ').slice(0, 2000);
  // Why the command line's corrections leave it to a person, as the hub's own charges.csv does (chargesToBillCsv).
  const holdOf = (r: (typeof rows)[number]) => (r.waiting ? 'a decision on it is waiting for a second approval in the hub, so it may be billed, credited or sent again already: run again once it is approved or rejected'
    : r.part_counted_in ? `part of the amount was already decided on ${r.part_counted_in} in the hub, about the same invoice lines: correct only what is left`
      : r.conflicts_with ? `${r.conflicts_with} in the hub says the opposite of the same invoice line: find out which count is right first` : null);
  return {
    version: 1 as const,
    discrepancies: rows.map((r) => ({
      // The CLI knows open, investigating, resolved and ignored: the hub's other active states are work in progress.
      // The customer says whose finding it is: one of a customer the run could not read in full is not "no longer detected".
      id: r.id, customer: r.customer, status: r.status === 'acknowledged' || r.status === 'correction_prepared' ? 'investigating' : r.status, detectedAt: new Date(r.first_detected_at).toISOString(), ...(noteOf(r) ? { note: noteOf(r)! } : {}), ...(holdOf(r) ? { hold: holdOf(r)! } : {}),
      ...(r.resolution ? { resolution: { kind: r.resolution, ...(r.recovered_minor !== null ? { recoveredMinor: exactMinor(r.recovered_minor) } : {}),
        // What it was worth when it was settled: the run reports what it is worth beyond that as a finding of its own.
        ...(r.settled_minor !== null ? { settledMinor: exactMinor(r.settled_minor) } : {}), minorUnitDigits: r.digits, ...(r.recovered_ref ? { reference: r.recovered_ref } : {}) } } : {}),
    })),
  };
}
