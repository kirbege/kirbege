/**
 * Report ingestion: a `kirbege assure` report (JSON) uploaded by the CLI with a project API token.
 *
 * - Idempotent: the same report body uploaded twice is one run.
 * - A finding is identified by its stable ID (disc_...) within the project. Its latest evidence replaces the
 *   old one; the status people set (investigating, resolved, ignored) is kept.
 * - A finding absent from the newest run for its period is marked no longer detected.
 * Only reports are stored: never provider credentials, never the ledger or raw usage.
 */
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { addMinor, exactMinor, isStripeDashboardUrl, MinorUnitRangeError, parseTimestamp, sumMinor, type AssuranceReport } from '@kirbege/core';
import type { Db, Tx } from './db.js';
import { sha256, uuid } from './crypto.js';
import { audit, HubError, limitsFor, type Actor } from './orgs.js';
import { detectAnomalies, type Anomaly } from './anomalies.js';
import { applyMaterialityRule, decisionProblem, NEEDS_DOCUMENT, recoversMoney, requiresSecondApproval, type PendingDecision } from './queries.js';

export const MAX_REPORT_BYTES = 10 * 1024 * 1024;

// ISO-8601 with a zone, read as the engine reads it: Date.parse also takes "January 1, 2026" or a zoneless time, which
// Postgres would then read in its own time zone, so a period could be stored hours off and never match its earlier runs.
const iso = z.string().max(64).refine((v) => parseTimestamp(v) !== null, 'must be an ISO-8601 time with a time zone');
const text = (max: number) => z.string().max(max);
// A link is kept only when it points at the Stripe Dashboard: a report cannot send a reader anywhere else.
const evidence = z.object({ kind: text(40), ref: text(500), detail: text(2000), url: z.string().max(300).refine(isStripeDashboardUrl, 'must be a Stripe Dashboard link').optional() });
const discrepancy = z.object({
  id: z.string().regex(/^disc_[0-9a-f]{16}$/),
  category: text(40),
  confidence: z.enum(['confirmed', 'potential', 'investigate']),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  customer: text(200),
  period: z.object({ start: iso, end: iso }),
  title: text(1000),
  expected: text(100),
  actual: text(100),
  measure: z.enum(['units', 'amount_minor']),
  units: text(100).optional(),
  impact: z.object({
    amountMinor: z.number().int().nullable(),
    amount: z.string().max(100).nullable(),
    currency: text(10),
    direction: z.enum(['under_billed', 'over_billed', 'none', 'unknown']),
    method: text(2000),
  }),
  evidence: z.array(evidence).max(50),
  detectedAt: iso,
  status: z.enum(['open', 'investigating', 'resolved', 'ignored']),
  note: text(2000).optional(),
  dimension: z.object({ key: text(80), value: text(100) }).optional(),
  cause: text(120).optional(),
  group: z.string().regex(/^grp_[0-9a-f]{16}$/).optional(),
  customerName: text(200).optional(),
  recovery: z.object({ action: text(40), text: text(1000), deadline: iso.optional() }).optional(),
  resolution: z.object({
    kind: z.enum(['invoiced', 'credited', 'usage_corrected', 'written_off', 'not_an_issue']),
    recoveredMinor: z.number().int().min(0).optional(),
    reference: z.string().min(3).max(200).regex(/^[A-Za-z0-9_.:/-]+$/).optional(),
  }).optional(),
  reopened: z.object({ resolution: z.enum(['invoiced', 'credited', 'usage_corrected', 'written_off', 'not_an_issue']), reason: text(1000) }).optional(),
});
/** A quantity as the hub will read it: a decimal string decimal.js parses to a finite number. */
const quantity = z.string().max(100).refine((v) => { try { return new Decimal(v).isFinite(); } catch { return false; } }, 'must be a decimal number');
/**
 * A customer's totals for the period. The hub adds these up (the close, usage revenue, unusual usage) long after the
 * upload, in SQL and in code, so a value of the wrong kind stored here would break those pages and every later upload,
 * not only this one: each field the hub computes with is checked. Fields it does not know are kept as they are.
 */
const customerTotals = z.looseObject({
  customer: text(500),
  customerName: text(500).optional(),
  dimension: z.object({ key: text(80), value: text(100) }).optional(),
  plan: text(200).optional(),
  ledgerUsage: quantity,
  billedUsage: quantity.nullable(),
  billedSource: text(40).nullable().optional(),
  invoicedUsage: quantity.nullable(),
  expectedChargeMinor: z.number().int(),
  invoicedTotalMinor: z.number().int().nullable(),
  discrepancies: z.number().int().min(0).optional(),
});
const closeWindow = z.object({
  provider: text(40).optional(),
  closesAt: iso,
  graceSeconds: z.number().int().min(0).max(10 * 365 * 86_400),
  state: z.enum(['period_open', 'grace', 'closed']),
  fixable: z.array(z.object({
    id: z.string().regex(/^disc_[0-9a-f]{16}$/),
    customer: text(500),
    action: z.enum(['resend', 'cancel']),
    deadline: iso,
    confidence: z.enum(['confirmed', 'potential']),
    amountMinor: z.number().int().nullable(),
    cause: text(100).optional(),
  })).max(50_000),
  fixableUnderMinor: z.number().int().min(0),
  fixableOverMinor: z.number().int().min(0),
  notYetSent: z.object({ events: z.number().int().min(0), amountMinor: z.number().int() }),
  delivery: z.object({
    events: z.number().int().min(0),
    p50Seconds: z.number().int().min(0),
    p95Seconds: z.number().int().min(0),
    maxSeconds: z.number().int().min(0),
    slowest: z.array(z.object({ id: text(500), customer: text(500), seconds: z.number().int().min(0) })).max(10),
    afterClose: z.number().int().min(0),
  }).optional(),
  notes: z.array(text(2000)).max(20),
});
export type UploadedClose = z.infer<typeof closeWindow>;

export const reportSchema = z.object({
  version: z.literal(1),
  generatedAt: iso,
  period: z.object({ start: iso, end: iso }),
  plan: text(200),
  currency: z.string().regex(/^[a-z]{3}$/),
  minorUnitDigits: z.number().int().min(0).max(6),
  sources: z.record(z.string(), text(500)),
  summary: z.object({
    customers: z.number().int(),
    ledgerRecords: z.number().int(),
    ledgerUnits: text(100),
    billedUnits: text(100).nullable(),
    discrepancies: z.number().int(),
    byConfidence: z.record(z.string(), z.number().int()),
    byCategory: z.record(z.string(), z.number().int()),
    confirmedUnderBilledMinor: z.number().int(),
    confirmedOverBilledMinor: z.number().int(),
    potentialUnderBilledMinor: z.number().int(),
    potentialOverBilledMinor: z.number().int(),
    investigateMinor: z.number().int(),
  }),
  customers: z.array(customerTotals).max(100_000),
  discrepancies: z.array(discrepancy).max(50_000),
  noLongerDetected: z.array(z.string()).max(50_000).default([]),
  newSincePrevious: z.array(z.string()).max(50_000).default([]),
  reopened: z.array(z.string()).max(50_000).optional(),
  warnings: z.array(text(2000)).max(1000),
  notChecked: z.array(text(2000)).max(100),
  compared: z.array(text(300)).max(20).default([]),
  unit: text(40).optional(),
  close: closeWindow.optional(),
  coverage: z.object({
    checks: z.array(z.object({ key: z.enum(['sent', 'counted', 'invoiced', 'close']), label: text(100), state: z.enum(['checked', 'partial', 'not_checked']), detail: text(1000) })).max(10),
    checked: z.number().int().min(0).max(10),
    partial: z.number().int().min(0).max(10),
    of: z.number().int().min(0).max(10),
  }).optional(),
});
export type UploadedReport = z.infer<typeof reportSchema>;

/**
 * The report's shape is written twice: as types in core (assurance.ts), which the engine builds, and as the schema
 * above, which checks uploads. This line fails to compile when the engine's report stops fitting the schema (a field
 * the schema types differently, or a value it does not list), so the two cannot drift apart unnoticed.
 */
export const engineReportFitsSchema = (report: EngineReport): z.input<typeof reportSchema> => report;
/** The engine's report, with customer rows open to further fields as the schema's are (an interface has no index signature). */
type EngineReport = Omit<AssuranceReport, 'customers'> & { customers: (AssuranceReport['customers'][number] & Record<string, unknown>)[] };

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
  // Every amount in the report is a whole number a JavaScript number holds exactly (the schema refuses the rest). The
  // hub adds them up, here and on every page that shows the run: a report whose amounts together pass that range is
  // refused now, whole, so no total computed from it later can be rounded or fail.
  try {
    const abs = (v: number | null | undefined) => Math.abs(v ?? 0);
    sumMinor(parsed.data.discrepancies.map((d) => abs(d.impact.amountMinor)), 'The findings\' amounts together');
    sumMinor(parsed.data.customers.map((c) => abs(c.expectedChargeMinor)), 'The customers\' expected charges together');
    sumMinor(parsed.data.customers.map((c) => abs(c.invoicedTotalMinor)), 'The customers\' invoiced totals together');
    // The summary is a function of the findings: computed here, so a report cannot show totals its findings do not have.
    return { ...parsed.data, summary: { ...parsed.data.summary, ...summaryOf(parsed.data.discrepancies) } };
  } catch (err) {
    if (err instanceof MinorUnitRangeError) throw new HubError(`Not a kirbege assure report: ${err.message}`);
    throw err;
  }
}

/** Counts and money by confidence, exactly as the CLI computes them (core reconcileRevenue). */
function summaryOf(ds: UploadedReport['discrepancies']) {
  const byConfidence: Record<string, number> = { confirmed: 0, potential: 0, investigate: 0 };
  const byCategory: Record<string, number> = {};
  const m = { cu: 0, co: 0, pu: 0, po: 0, inv: 0 };
  for (const d of ds) {
    byConfidence[d.confidence] = (byConfidence[d.confidence] ?? 0) + 1;
    byCategory[d.category] = (byCategory[d.category] ?? 0) + 1;
    const a = d.impact.amountMinor ?? 0;
    if (d.confidence === 'confirmed') { if (a > 0) m.cu = addMinor(m.cu, a); else m.co = addMinor(m.co, -a); } else if (d.confidence === 'potential') { if (a > 0) m.pu = addMinor(m.pu, a); else m.po = addMinor(m.po, -a); } else m.inv = addMinor(m.inv, Math.abs(a));
  }
  return { discrepancies: ds.length, byConfidence, byCategory, confirmedUnderBilledMinor: m.cu, confirmedOverBilledMinor: m.co, potentialUnderBilledMinor: m.pu, potentialOverBilledMinor: m.po, investigateMinor: m.inv };
}

/** How far ahead of the hub's clock a report may be dated (clock skew between a CI runner and the hub). */
const FUTURE_SKEW_MS = 10 * 60_000;

export interface IngestResult {
  runId: string;
  duplicate: boolean;
  newIds: string[];
  newConfirmed: { id: string; customer: string; category: string; title: string; impactMinor: number | null }[];
  /** Findings marked resolved (usage corrected) that the provider still bills wrongly: open again. */
  reopened: { id: string; customer: string; reason: string; impactMinor: number | null }[];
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

export async function ingestReport(
  db: Db,
  auth: { orgId: string; projectId: string; tokenId?: string; actor?: Actor },
  body: string,
  opts: { cliVersion?: string; now?: Date; sample?: boolean } = {},
): Promise<IngestResult> {
  const report = parseReport(body);
  const hash = sha256(body);
  const now = opts.now ?? new Date();
  // "Newest" decides which run updates and retires findings: a report dated in the future would win over every honest
  // upload after it, so its date may not be ahead of the hub's clock.
  if (Date.parse(report.generatedAt) > now.getTime() + FUTURE_SKEW_MS) throw new HubError(`The report is dated ${report.generatedAt}, after this hub's time (${now.toISOString()}): check the clock where the CLI runs`);
  const actor: Actor = auth.actor ?? { type: 'token', id: auth.tokenId ?? '' };
  return db.tenant(auth.orgId, async (tx) => {
    // One upload at a time per organization. Two at once would both pass the checks below: the same report twice
    // (the second then fails on the unique hash instead of answering "duplicate"), or two more than the plan allows.
    await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`upload:${auth.orgId}`]);
    const dup = await tx.query<{ id: string }>('select id from runs where project_id = $1 and content_hash = $2', [auth.projectId, hash]);
    if (dup[0]) return { runId: dup[0].id, duplicate: true, newIds: [], newConfirmed: [], reopened: [], noLongerDetected: 0, anomalies: [], awaitingApproval: 0 };

    const [org] = await tx.query<{ plan: string }>('select plan from organizations');
    const [{ n }] = await tx.query<{ n: number }>("select count(*)::int as n from runs where uploaded_at > $1::timestamptz - interval '30 days'", [now]) as [{ n: number }];
    const limit = limitsFor(org!.plan).uploadsPer30Days;
    if (n >= limit) throw new HubError(`Upload limit reached: your plan allows ${limit} uploads per 30 days`, 429);

    const runId = uuid();
    const { period } = report;
    // Fixable before the close and not listed by an earlier upload for this period: alerted once each.
    let closing: IngestResult['closing'];
    const open = new Set(report.discrepancies.filter((d) => d.status === 'open' || d.status === 'investigating').map((d) => d.id)); // the CLI's own statuses
    if (report.close && report.close.state !== 'closed' && Date.parse(report.close.closesAt) > now.getTime()) {
      const earlier = await tx.query<{ id: string }>(
        `select f->>'id' as id from runs, jsonb_array_elements(coalesce(close->'fixable', '[]'::jsonb)) f
         where project_id = $1 and period_start = $2 and period_end = $3`, [auth.projectId, period.start, period.end]);
      const seen = new Set(earlier.map((r) => r.id));
      const fresh = report.close.fixable.filter((f) => !seen.has(f.id) && open.has(f.id));
      if (fresh.length) closing = { closesAt: report.close.closesAt, ...(report.close.provider ? { provider: report.close.provider } : {}), fixable: fresh };
    }
    // Only the newest run for a period decides what is no longer detected (uploads can arrive out of order).
    // Runs dated after the upload (from before future dates were refused) do not count as newer.
    const [newest] = await tx.query<{ latest: Date | null }>('select max(generated_at) as latest from runs where project_id = $1 and period_start = $2 and period_end = $3 and generated_at <= uploaded_at + make_interval(secs => $4)', [auth.projectId, period.start, period.end, FUTURE_SKEW_MS / 1000]);
    const isNewest = !newest?.latest || new Date(report.generatedAt) >= new Date(newest.latest);

    const existing = new Set((await tx.query<{ id: string }>('select id from discrepancies where project_id = $1', [auth.projectId])).map((r) => r.id));
    const newIds = report.discrepancies.filter((d) => !existing.has(d.id)).map((d) => d.id);
    const fresh = new Set(newIds);

    await tx.query(
      `insert into runs (id, org_id, project_id, content_hash, period_start, period_end, plan, currency, minor_unit_digits, generated_at, uploaded_at,
        summary, sources, customers, warnings, not_checked, new_count, cli_version, sample, unit, compared, close, coverage)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
      [runId, auth.orgId, auth.projectId, hash, period.start, period.end, report.plan, report.currency, report.minorUnitDigits, report.generatedAt, now,
        JSON.stringify(report.summary), JSON.stringify(report.sources), JSON.stringify(report.customers), JSON.stringify(report.warnings),
        JSON.stringify(report.notChecked), newIds.length, opts.cliVersion?.slice(0, 40) ?? null, Boolean(opts.sample), report.unit ?? null, JSON.stringify(report.compared),
        report.close ? JSON.stringify(report.close) : null, report.coverage ? JSON.stringify(report.coverage) : null],
    );

    // Set-based writes: the findings go in as JSON arrays, unpacked by Postgres, a thousand at a time,
    // instead of one statement per finding while the organization's audit lock is held.
    const reopened: IngestResult['reopened'] = [];
    const row = (d: typeof report.discrepancies[number]) => ({
      id: d.id, category: d.category, confidence: d.confidence, severity: d.severity, customer: d.customer, title: d.title, expected: d.expected, actual: d.actual,
      measure: d.measure, units: d.units ?? null, impact_minor: d.impact.amountMinor, currency: d.impact.currency, direction: d.impact.direction, method: d.impact.method,
      evidence: d.evidence, dimension: d.dimension ? `${d.dimension.key}=${d.dimension.value}` : null, cause: d.cause ?? null, group_id: d.group ?? null,
      customer_name: d.customerName ?? null, recovery_action: d.recovery?.action ?? null, recovery_text: d.recovery?.text ?? null, recovery_deadline: d.recovery?.deadline ?? null,
    });
    const COLS = `id text, category text, confidence text, severity text, customer text, title text, expected text, actual text, measure text, units text,
      impact_minor bigint, currency text, direction text, method text, evidence jsonb, dimension text, cause text, group_id text, customer_name text,
      recovery_action text, recovery_text text, recovery_deadline timestamptz`;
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
      if (!secondApproval || !d.impact.amountMinor) { carried.applied.push(d.id); return asUploaded; }
      const held = { status: 'open', resolution: null, recovered_minor: null, recovered_ref: null };
      const reference = kind && NEEDS_DOCUMENT.includes(kind) ? d.resolution?.reference ?? null : null;
      const problem = decisionProblem({ status: d.status, note: d.note ?? '', ...(kind ? { resolution: kind } : {}), ...(reference ? { reference } : {}) });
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
      const rows = part.map((d) => ({ ...row(d), period_start: d.period.start, period_end: d.period.end, first_detected_at: d.detectedAt, ...decision(d) }));
      await tx.query(
        `insert into discrepancies (org_id, project_id, id, period_start, period_end, category, confidence, severity, customer, title, expected, actual,
          measure, units, impact_minor, currency, direction, method, evidence, dimension, cause, group_id, customer_name, recovery_action, recovery_text, recovery_deadline,
          first_detected_at, first_run_id, last_run_id, last_seen_at, status, status_note, resolution, recovered_minor, recovered_ref, pending, pending_at)
         select $1, $2, x.id, x.period_start, x.period_end, x.category, x.confidence, x.severity, x.customer, x.title, x.expected, x.actual,
          x.measure, x.units, x.impact_minor, x.currency, x.direction, x.method, x.evidence, x.dimension, x.cause, x.group_id, x.customer_name, x.recovery_action, x.recovery_text, x.recovery_deadline,
          x.first_detected_at, $3, $3, $4, x.status, x.status_note, x.resolution, x.recovered_minor, x.recovered_ref,
          nullif(x.pending, 'null'::jsonb), case when nullif(x.pending, 'null'::jsonb) is null then null else $4::timestamptz end
         from jsonb_to_recordset($5::jsonb) as x(${COLS}, period_start timestamptz, period_end timestamptz, first_detected_at timestamptz, status text, status_note text,
           resolution text, recovered_minor bigint, recovered_ref text, pending jsonb)`,
        [auth.orgId, auth.projectId, runId, now, JSON.stringify(rows)],
      );
    }
    if (isNewest) {
      for (const part of chunks(report.discrepancies.filter((d) => !fresh.has(d.id)))) {
        await tx.query(
          `update discrepancies d set category = x.category, confidence = x.confidence, severity = x.severity, customer = x.customer, title = x.title,
             expected = x.expected, actual = x.actual, measure = x.measure, units = x.units, impact_minor = x.impact_minor, currency = x.currency,
             direction = x.direction, method = x.method, evidence = x.evidence, dimension = x.dimension, cause = x.cause, group_id = x.group_id,
             customer_name = x.customer_name, recovery_action = x.recovery_action, recovery_text = x.recovery_text, recovery_deadline = x.recovery_deadline,
             last_run_id = $2, last_seen_at = $3, still_detected = true
           from jsonb_to_recordset($4::jsonb) as x(${COLS})
           where d.project_id = $1 and d.id = x.id`,
          [auth.projectId, runId, now, JSON.stringify(part.map(row))],
        );
      }
      // The CLI reopens a fix that did not reach the bill (core applyPreviousReport). Only a finding still marked
      // resolved here is reopened, so a status someone changed since is left alone. Rare: one statement each.
      for (const d of report.discrepancies) {
        if (fresh.has(d.id) || !d.reopened) continue;
        const rows = await tx.query<{ id: string }>(
          // Everything the resolution carried goes with it: the recovered amount and its document, who settled it
          // and who approved. Left behind, the page would name the person who resolved it as having set it to New,
          // and the old document would be offered again for the next resolution.
          `update discrepancies set status = 'open', status_note = $3, resolution = null, recovered_minor = null, recovered_ref = null,
             status_by = null, status_at = $4, approved_by = null, approved_at = null
           where project_id = $1 and id = $2 and status = 'resolved' and resolution = 'usage_corrected' returning id`,
          [auth.projectId, d.id, d.reopened.reason, now],
        );
        if (rows[0]) {
          reopened.push({ id: d.id, customer: d.customer, reason: d.reopened.reason, impactMinor: d.impact.amountMinor });
          await audit(tx, auth.orgId, actor, 'discrepancy.reopened', d.id, { previous: 'usage_corrected', run: runId });
        }
      }
    }
    for (const part of chunks(report.discrepancies)) {
      await tx.query(
        `insert into run_findings (org_id, run_id, project_id, discrepancy_id, confidence, impact_minor, is_new)
         select $1, $2, $3, x.id, x.confidence, x.impact_minor, x.is_new from jsonb_to_recordset($4::jsonb) as x(id text, confidence text, impact_minor bigint, is_new boolean)`,
        [auth.orgId, runId, auth.projectId, JSON.stringify(part.map((d) => ({ id: d.id, confidence: d.confidence, impact_minor: d.impact.amountMinor, is_new: fresh.has(d.id) })))],
      );
    }

    let gone = 0;
    if (isNewest) {
      const ids = report.discrepancies.map((d) => d.id);
      const rows = await tx.query(
        `update discrepancies set still_detected = false
         where project_id = $1 and period_start = $2 and period_end = $3 and still_detected and not (id = any($4::text[])) returning id`,
        [auth.projectId, period.start, period.end, ids],
      );
      gone = rows.length;
      // A Stripe scan covers a moving window and each finding keeps its invoice line's period: retire scan findings
      // whose line ended inside the window this scan read and that it no longer finds. (Older ones are out of view,
      // not fixed, and stay.)
      if (report.plan === 'stripe scan') {
        const scanned = await tx.query(
          `update discrepancies set still_detected = false
           where project_id = $1 and still_detected and period_end > $2 and period_end <= $3 and not (id = any($4::text[]))
             and first_run_id in (select id from runs where project_id = $1 and plan = 'stripe scan') returning id`,
          [auth.projectId, period.start, period.end, ids],
        );
        gone += scanned.length;
      }
    }
    await tx.query('update projects set last_upload_at = $2 where id = $1', [auth.projectId, now]);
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

    const newConfirmed = report.discrepancies
      .filter((d) => fresh.has(d.id) && d.confidence === 'confirmed' && d.status === 'open' && !ruled.has(d.id))
      .map((d) => ({ id: d.id, customer: d.customer, category: d.category, title: d.title, impactMinor: d.impact.amountMinor }));
    const anomalies = await detectAnomalies(tx, auth.orgId, auth.projectId, {
      id: runId, periodStart: period.start, periodEnd: period.end, customers: report.customers,
    }, now);
    return { runId, duplicate: false, newIds, newConfirmed, reopened, noLongerDetected: gone, anomalies, awaitingApproval: carried.proposed.length, ...(closing ? { closing } : {}) };
  });
}

/**
 * The statuses people set in the hub, shaped as a previous report for the CLI's --previous, so a finding marked
 * resolved in the dashboard stays resolved in the next run's output and exit code.
 */
export async function statusesForPeriod(db: Db, auth: { orgId: string; projectId: string }, period: { start: string; end: string }) {
  if (Number.isNaN(Date.parse(period.start)) || Number.isNaN(Date.parse(period.end))) throw new HubError('start and end must be ISO-8601 times');
  const rows = await db.tenant(auth.orgId, (tx: Tx) => tx.query<{ id: string; status: string; status_note: string | null; first_detected_at: Date; resolution: string | null; recovered_minor: string | number | null; recovered_ref: string | null }>(
    'select id, status, status_note, first_detected_at, resolution, recovered_minor, recovered_ref from discrepancies where project_id = $1 and period_start = $2 and period_end = $3 and still_detected',
    [auth.projectId, period.start, period.end],
  ));
  return {
    version: 1 as const,
    discrepancies: rows.map((r) => ({
      // The CLI knows open, investigating, resolved and ignored: the hub's other active states are work in progress.
      id: r.id, status: r.status === 'acknowledged' || r.status === 'correction_prepared' ? 'investigating' : r.status, detectedAt: new Date(r.first_detected_at).toISOString(), ...(r.status_note ? { note: r.status_note } : {}),
      ...(r.resolution ? { resolution: { kind: r.resolution, ...(r.recovered_minor !== null ? { recoveredMinor: exactMinor(r.recovered_minor) } : {}), ...(r.recovered_ref ? { reference: r.recovered_ref } : {}) } } : {}),
    })),
  };
}
