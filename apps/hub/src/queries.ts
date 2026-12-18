import { randomUUID } from 'node:crypto';
import { Decimal } from '@kirbege/core';
import type { UploadedClose } from './reports.js';
/** Dashboard reads and status changes. Every function takes a tenant transaction (see db.tenant). */
import type { Tx } from './db.js';
import { audit, HubError, type Actor } from './orgs.js';
import { formatMinor } from './money.js';
import { chargesCsv, csvCell, exposureOf, type Coverage, type Exposure, type ExposureFinding, type RecoveryPath, RECOVERY_PATHS } from '@kirbege/core';
import { addMinor } from '@kirbege/core';
import { lockFindings, recount } from './counted-once.js';
import { ACTIVE_SQL as ACTIVE, BELOW_SQL, BILLING_PERIOD_RUN, CREDITED_SQL, digitsOf, FOUND_SQL, mainCurrency, mainRun, NO_THRESHOLD, OPEN_SUMS, otherCurrencies, PERIOD_END_SQL, PERIOD_START_SQL, RECOVERED_AMOUNT_SQL, RECOVERED_SQL, sumFindings, thresholdInDigits, UNEVIDENCED_SQL, withDigits, type OtherCurrency } from './totals.js';
import { exactMinor, parseTimestamp } from '@kirbege/core';

/** Stored statuses. `open` is shown as New; the workflow names are derived by workflowOf. */
export type Status = 'open' | 'acknowledged' | 'investigating' | 'correction_prepared' | 'resolved' | 'ignored';
export const STATUSES: Status[] = ['open', 'acknowledged', 'investigating', 'correction_prepared', 'resolved', 'ignored'];
/** Findings still being worked on: they count toward revenue at risk, alerts and the close window. */
export const ACTIVE_STATUSES: readonly string[] = ['open', 'acknowledged', 'investigating', 'correction_prepared'];
export const isActiveStatus = (s: string) => ACTIVE_STATUSES.includes(s);
/** ACTIVE_SQL for a row already read: open, still found, and its amount counted here. */
export const isOpen = (d: Pick<DiscrepancyRow, 'status' | 'still_detected' | 'counted_in'>) => isActiveStatus(d.status) && d.still_detected && !d.counted_in;

/** The finding workflow people see and set. */
export const WORKFLOW = ['new', 'acknowledged', 'investigating', 'correction_prepared', 'recovered', 'accepted_risk', 'false_positive'] as const;
export type Workflow = typeof WORKFLOW[number];
export const WORKFLOW_LABELS: Record<Workflow, string> = {
  new: 'New',
  acknowledged: 'Acknowledged',
  investigating: 'Investigating',
  correction_prepared: 'Correction prepared',
  recovered: 'Recovered',
  accepted_risk: 'Accepted risk',
  false_positive: 'False positive',
};
export const WORKFLOW_HELP: Record<Workflow, string> = {
  new: 'Not looked at yet',
  acknowledged: 'Someone owns it',
  investigating: 'Being confirmed or traced',
  correction_prepared: 'A correction is ready for approval; nothing is sent automatically',
  recovered: 'Billed, corrected or credited: say how',
  accepted_risk: 'Known and left as it is (written off)',
  false_positive: 'Not a billing problem',
};

/** Each workflow status as a condition on the stored columns (the inverse of workflowOf). */
export const WORKFLOW_SQL: Record<Workflow, string> = {
  new: "status = 'open'",
  acknowledged: "status = 'acknowledged'",
  investigating: "status = 'investigating'",
  correction_prepared: "status = 'correction_prepared'",
  recovered: "(status = 'resolved' and resolution in ('invoiced', 'usage_corrected', 'credited'))",
  accepted_risk: "(status = 'ignored' or (status = 'resolved' and resolution = 'written_off'))",
  false_positive: "(status = 'resolved' and resolution = 'not_an_issue')",
};

/** The workflow status of a stored status and resolution. */
export function workflowOf(status: string, resolution: string | null | undefined): Workflow {
  if (status === 'open') return 'new';
  if (status === 'acknowledged' || status === 'investigating' || status === 'correction_prepared') return status;
  if (status === 'ignored') return 'accepted_risk';
  if (resolution === 'not_an_issue') return 'false_positive';
  if (resolution === 'written_off') return 'accepted_risk';
  return 'recovered';
}

export interface Overview {
  /** Every amount below is in this currency; what is open in any other is in `others`, and never added to it. */
  currency: string | null;
  minorUnitDigits: number;
  others: OtherCurrency[];
  /** Counts (open, investigate, resolved) are of findings in every currency. */
  open: number;
  confirmedUnderMinor: number;
  confirmedOverMinor: number;
  potentialUnderMinor: number;
  potentialOverMinor: number;
  investigate: number;
  /** Confirmed findings marked resolved (their impact, either direction). */
  resolvedConfirmedMinor: number;
  /** Revenue billed after all (resolved as invoiced or usage corrected): what Kirbege brought back. */
  recoveredMinor: number;
  /** Billed after or credited, recorded without the provider document: shown apart, never counted as recovered. */
  unevidencedMinor: number;
  /** Over-billing returned to customers (resolved as credited). */
  refundedMinor: number;
  resolvedCount: number;
  totalLedgerUnits: string | null;
  lastRun: RunRow | null;
}

export interface RunRow {
  id: string;
  period_start: Date;
  period_end: Date;
  plan: string;
  currency: string;
  minor_unit_digits: number;
  generated_at: Date;
  uploaded_at: Date;
  summary: { customers: number; ledgerRecords: number; ledgerUnits: string; billedUnits: string | null; discrepancies: number; confirmedUnderBilledMinor: number; confirmedOverBilledMinor: number; potentialUnderBilledMinor: number; potentialOverBilledMinor: number; investigateMinor: number };
  sources: Record<string, string>;
  new_count: number;
  cli_version: string | null;
  /** The report's close window (core close.ts), when the CLI sent one. */
  close?: UploadedClose | null;
  /** Which links of the billing chain the run checked (core coverage.ts), when the CLI sent it. */
  coverage?: Coverage | null;
}

export async function overview(tx: Tx, projectId: string): Promise<Overview> {
  const lastRun = await mainRun<RunRow>(tx, projectId);
  const currency = lastRun?.currency.toLowerCase() ?? null;
  const open = await sumFindings(tx, projectId, { where: ACTIVE, sums: OPEN_SUMS, counts: { open: 'true', inv: "confidence = 'investigate'" } });
  const settled = await sumFindings(tx, projectId, {
    where: "status = 'resolved'",
    sums: { rec: ['size', "confidence = 'confirmed'"], recovered: ['recovered', RECOVERED_SQL], refunded: ['recovered', CREDITED_SQL], unevidenced: ['recovered', UNEVIDENCED_SQL] },
    counts: { n: 'true' },
  });
  const a = open.find((r) => r.currency === currency);
  const r = settled.find((x) => x.currency === currency);
  return {
    currency: lastRun?.currency ?? null,
    minorUnitDigits: lastRun?.minor_unit_digits ?? 2,
    others: otherCurrencies(open, currency, settled),
    open: open.reduce((s, x) => s + x.open, 0),
    confirmedUnderMinor: a?.cu ?? 0,
    confirmedOverMinor: a?.co ?? 0,
    potentialUnderMinor: a?.pu ?? 0,
    potentialOverMinor: a?.po ?? 0,
    investigate: open.reduce((s, x) => s + x.inv, 0),
    resolvedConfirmedMinor: r?.rec ?? 0,
    recoveredMinor: r?.recovered ?? 0,
    refundedMinor: r?.refunded ?? 0,
    unevidencedMinor: r?.unevidenced ?? 0,
    resolvedCount: settled.reduce((s, x) => s + x.n, 0),
    totalLedgerUnits: lastRun?.summary.ledgerUnits ?? null,
    lastRun,
  };
}

/**
 * Revenue at risk for a project: core's exposureOf over every finding, so the hub and the CLI report count the
 * same way. A finding the latest run no longer detects is not open, whatever its status says, and one counted in
 * another finding is not in it at all.
 */
export async function exposure(tx: Tx, projectId: string, currency: string | null, now: Date): Promise<Exposure | null> {
  if (!currency) return null;
  const rows = await tx.query<{
    id: string; customer: string; period_start: Date; period_end: Date; category: string; confidence: ExposureFinding['confidence']; amount_minor: string | number | null;
    currency: string; status: string; still_detected: boolean; recovery_action: string | null; recovery_deadline: Date | null; resolution: string | null;
    recovered_minor: string | number | null; recovered_ref: string | null; provider: string | null;
  }>(
    `select d.id, d.customer, coalesce(d.count_start, d.period_start) as period_start, coalesce(d.count_end, d.period_end) as period_end, d.category, d.confidence, d.amount_minor, d.currency, d.status, d.still_detected,
       d.recovery_action, d.recovery_deadline, d.resolution, ${RECOVERED_AMOUNT_SQL} as recovered_minor, d.recovered_ref, r.close->>'provider' as provider
     from discrepancies d left join runs r on r.id = d.last_run_id
     where d.project_id = $1 and d.counted_in is null
       -- Left out in the database: findings still being worked on that the newest run no longer detects. They are
       -- neither open nor settled, so they add nothing below, and over the months they are most of the table.
       and not (d.status in ('open', 'acknowledged', 'investigating', 'correction_prepared') and not d.still_detected
                and d.recovered_minor is null and lower(d.currency) = lower($2))`,
    [projectId, currency],
  );
  const iso = (d: Date) => new Date(d).toISOString();
  return exposureOf(rows.map((d) => ({
    id: d.id, customer: d.customer, period: { start: iso(d.period_start), end: iso(d.period_end) }, category: d.category, confidence: d.confidence,
    amountMinor: d.amount_minor === null ? null : exactMinor(d.amount_minor), currency: d.currency,
    status: isActiveStatus(d.status) && !d.still_detected ? 'gone' : d.status,
    ...(d.recovery_action ? { action: d.recovery_action } : {}),
    ...(d.recovery_deadline ? { deadline: iso(d.recovery_deadline) } : {}),
    ...(d.provider ? { provider: d.provider } : {}),
    resolution: d.resolution, recoveredMinor: d.recovered_minor === null ? null : exactMinor(d.recovered_minor), recoveredRef: d.recovered_ref,
  })), { currency, now });
}

export async function listRuns(tx: Tx, projectId: string, limit = 50): Promise<RunRow[]> {
  return tx.query<RunRow>('select * from runs where project_id = $1 order by uploaded_at desc limit $2', [projectId, limit]);
}

export async function getRun(tx: Tx, projectId: string, runId: string): Promise<(RunRow & { warnings: string[]; not_checked: string[] }) | null> {
  if (!/^[0-9a-f-]{36}$/.test(runId)) return null;
  return (await tx.query<RunRow & { warnings: string[]; not_checked: string[] }>('select * from runs where project_id = $1 and id = $2', [projectId, runId]))[0] ?? null;
}

export interface DiscrepancyRow {
  id: string; period_start: Date; period_end: Date; category: string; confidence: string; severity: string; customer: string; title: string;
  expected: string; actual: string; measure: string; units: string | null; impact_minor: string | number | null; currency: string; direction: string;
  method: string; evidence: { kind: string; ref: string; detail: string; url?: string }[]; first_detected_at: Date; last_seen_at: Date; still_detected: boolean;
  status: Status; status_note: string | null; status_at: Date | null; status_by_email?: string | null;
  dimension: string | null;
  cause: string | null; group_id: string | null; resolution: string | null; recovered_minor: string | number | null; recovered_ref: string | null;
  assignee_id: string | null; assignee_email?: string | null;
  accepted_by_rule: boolean;
  /** The finding that carries this one's amount: both are about the same invoice lines (counted-once.ts). */
  counted_in: string | null;
  /** Another finding about the same invoice lines that carries part of this one's amount: decided, or confirmed, there. */
  part_counted_in: string | null;
  /** What is counted of this finding, signed as impact_minor: all of it, or what part_counted_in leaves. */
  amount_minor: string | number | null;
  /** A finding about the same invoice line that says the opposite: not billed against billed too much. */
  conflicts_with: string | null;
  /** Found by a Stripe scan, on invoices that are final. */
  from_scan: boolean;
  /** The billing period a scan's finding is counted in, where a reconciliation also has it. Null: its own period. */
  count_start: Date | null; count_end: Date | null;
  pending: PendingDecision | null; pending_at: Date | null; pending_by: string | null; pending_by_email?: string | null; approved_at: Date | null; approved_by_email?: string | null;
  customer_name: string | null; recovery_action: string | null; recovery_text: string | null; recovery_deadline: Date | null;
  /** The provider's count is known to be wrong, whatever else is not (core countShown): true of every confirmed finding. */
  count_shown: boolean;
  /** Worth less than the smallest unit of the currency on its own: an amount of 0 that is not "nothing". */
  below_minor_unit: boolean;
  /** The decimals of the finding's own currency (2 for USD, 0 for JPY): every amount of it is read with these. */
  digits: number;
}

export interface Filters {
  category?: string; customer?: string; confidence?: string; status?: string; period?: string; active?: boolean; group?: string; assignee?: string;
  /** How a settled finding was resolved (the dashboard's outcome tiles link here). */
  resolution?: string;
  /** A recovery path (core exposure.ts), decided at `now`. */
  path?: RecoveryPath;
  /** Not billed (under) or billed too much (over): an overview amount links to exactly its findings. */
  direction?: 'under' | 'over';
  /** The provider of the run that last saw the finding. */
  provider?: string;
  /** Only findings with a decision waiting for a second approval. */
  pending?: boolean;
  /** Words to find in the title, customer, customer name or ID. */
  q?: string;
  /** Column to sort by; the default puts confirmed money first. */
  sort?: SortKey;
  dir?: 'asc' | 'desc';
  /** Rows to skip (pages of the list). */
  offset?: number;
  now?: Date;
}

export const SORT_KEYS = ['impact', 'deadline', 'detected', 'customer'] as const;
export type SortKey = typeof SORT_KEYS[number];
const SORT_SQL: Record<SortKey, (dir: 'asc' | 'desc') => string> = {
  impact: (dir) => `abs(coalesce(amount_minor, 0)) ${dir}, d.id`,
  // Findings with a deadline first (soonest first), then the rest by money.
  deadline: (dir) => `(recovery_deadline is null), recovery_deadline ${dir}, abs(coalesce(amount_minor, 0)) desc, d.id`,
  detected: (dir) => `last_seen_at ${dir}, d.id`,
  customer: (dir) => `coalesce(customer_name, customer) ${dir}, abs(coalesce(amount_minor, 0)) desc, d.id`,
};
/** A search term for ILIKE, with its wildcards taken literally. */
const likeTerm = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * core's recoveryPath() in SQL, so a dashboard number links to exactly its findings. `now` is a parameter
 * reference. A test checks the two agree on every combination.
 */
export const PATH_SQL = (now: string) => `case
  when confidence <> 'confirmed' then 'investigate'
  when amount_minor is null or amount_minor = 0 then 'other'
  when recovery_action in ('resend', 'cancel') and recovery_deadline > ${now} then 'before_close'
  when amount_minor > 0 then 'manual'
  else 'credit' end`;

/**
 * The columns the CSV exports print. A finding's evidence, method and recovery text are most of its bytes, and an
 * export reads up to 50,000 findings at once: with every column that was hundreds of megabytes held in memory.
 */
const EXPORT_COLUMNS = ['id', 'period_start', 'period_end', 'customer', 'customer_name', 'dimension', 'cause', 'category', 'confidence', 'severity', 'impact_minor', 'currency', 'direction',
  'expected', 'actual', 'measure', 'status', 'status_note', 'resolution', 'recovered_minor', 'recovered_ref', 'pending', 'title', 'first_detected_at', 'still_detected', 'recovery_action', 'counted_in', 'part_counted_in', 'amount_minor', 'conflicts_with', 'count_start', 'count_end'] as const;
export type ExportRow = Pick<DiscrepancyRow, typeof EXPORT_COLUMNS[number] | 'digits'>;

export function listDiscrepancies(tx: Tx, projectId: string, f: Filters, limit = 500): Promise<DiscrepancyRow[]> {
  return selectDiscrepancies<DiscrepancyRow>(tx, 'd.*, u.email as assignee_email from discrepancies d left join users u on u.id = d.assignee_id', projectId, f, limit);
}

/** The same findings, in the same order, with only the columns an export prints. */
export function listDiscrepanciesForExport(tx: Tx, projectId: string, f: Filters, limit: number): Promise<ExportRow[]> {
  return selectDiscrepancies<ExportRow>(tx, `${EXPORT_COLUMNS.map((c) => `d.${c}`).join(', ')} from discrepancies d`, projectId, f, limit);
}

async function selectDiscrepancies<T extends { currency: string }>(tx: Tx, selectFrom: string, projectId: string, f: Filters, limit: number): Promise<T[]> {
  const where = ['project_id = $1'];
  const params: unknown[] = [projectId];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.category) add('category = ?', f.category);
  if (f.customer) add('customer = ?', f.customer);
  if (f.confidence) add('confidence = ?', f.confidence);
  if (f.status && f.status in WORKFLOW_SQL) where.push(WORKFLOW_SQL[f.status as Workflow]);
  else if (f.status) add('status = ?', f.status);
  if (f.group) add('group_id = ?', f.group);
  if (f.resolution && (RESOLUTIONS as readonly string[]).includes(f.resolution)) { add('resolution = ?', f.resolution); where.push("status = 'resolved'"); }
  if (f.path && (RECOVERY_PATHS as string[]).includes(f.path)) {
    params.push((f.now ?? new Date()).toISOString());
    const nowRef = `$${params.length}::timestamptz`;
    add(`(${PATH_SQL(nowRef)}) = ?`, f.path);
  }
  if (f.direction) where.push(`amount_minor ${f.direction === 'under' ? '>' : '<'} 0`);
  if (f.provider) add("exists (select 1 from runs r where r.id = d.last_run_id and r.close->>'provider' = ?)", f.provider);
  if (f.assignee && /^[0-9a-f-]{36}$/.test(f.assignee)) add('assignee_id = ?', f.assignee);
  if (f.period) {
    // Read here, and given to Postgres as times: text passed on as written made "2026-02-31T…" a 500. A period that
    // cannot be read is refused, not ignored: an export of one period must not turn into an export of every period.
    const [s, e] = f.period.split('/');
    const from = parseTimestamp(s ?? '');
    const to = parseTimestamp(e ?? '');
    if (from === null || to === null) throw new HubError('The period in the address is not two times (start/end, ISO-8601 with a timezone)');
    add(`${PERIOD_START_SQL} = ?`, new Date(from));
    add(`${PERIOD_END_SQL} = ?`, new Date(to));
  }
  if (f.active) where.push(ACTIVE);
  if (f.pending) where.push('pending is not null');
  const q = f.q?.trim();
  if (q) {
    params.push(likeTerm(q));
    const n = `$${params.length}`;
    where.push(`(title ilike ${n} or customer ilike ${n} or coalesce(customer_name, '') ilike ${n} or d.id ilike ${n})`);
  }
  const order = f.sort && f.sort in SORT_SQL ? SORT_SQL[f.sort](f.dir === 'asc' ? 'asc' : 'desc') : "(confidence = 'confirmed') desc, abs(coalesce(amount_minor, 0)) desc, d.id";
  params.push(limit);
  const lim = `$${params.length}`;
  params.push(Math.max(0, Math.floor(f.offset ?? 0)));
  return withDigits(tx, projectId, await tx.query<T>(`select ${selectFrom} where ${where.join(' and ')} order by ${order} limit ${lim} offset $${params.length}`, params));
}

export async function facets(tx: Tx, projectId: string): Promise<{ categories: string[]; customers: string[]; periods: { start: Date; end: Date }[] }> {
  const categories = (await tx.query<{ v: string }>('select distinct category as v from discrepancies where project_id = $1 order by 1', [projectId])).map((r) => r.v);
  const customers = (await tx.query<{ v: string }>('select distinct customer as v from discrepancies where project_id = $1 order by 1 limit 1000', [projectId])).map((r) => r.v);
  // The billing periods reconciled, and those a Stripe scan found something in: its own window is no finding's period.
  const periods = (await tx.query<{ start: Date; end: Date }>(
    `select period_start as start, period_end as end from runs where project_id = $1 and ${BILLING_PERIOD_RUN}
     union select ${PERIOD_START_SQL}, ${PERIOD_END_SQL} from discrepancies where project_id = $1 order by 1 desc, 2 desc limit 36`, [projectId]));
  return { categories, customers, periods };
}

export interface FindingComment { id: string; body: string; created_at: Date; email: string | null; redacted_at: Date | null }

/** The finding's comments, oldest first. */
export async function listComments(tx: Tx, projectId: string, id: string): Promise<FindingComment[]> {
  return tx.query<FindingComment>(
    'select c.id, c.body, c.created_at, c.redacted_at, u.email from finding_comments c left join users u on u.id = c.user_id where c.project_id = $1 and c.discrepancy_id = $2 order by c.created_at, c.id limit 500',
    [projectId, id],
  );
}

/** Adds a comment; returns the emails of the people following the finding (assignee, earlier commenters), not the author. */
export async function addComment(tx: Tx, orgId: string, projectId: string, userId: string, id: string, body: string): Promise<string[]> {
  const text = body.trim();
  if (text.length === 0) throw new HubError('Write something first');
  if (text.length > 4000) throw new HubError('A comment is at most 4000 characters');
  const [d] = await tx.query<{ id: string }>('select id from discrepancies where project_id = $1 and id = $2', [projectId, id]);
  if (!d) throw new HubError('No such discrepancy', 404);
  await tx.query('insert into finding_comments (id, org_id, project_id, discrepancy_id, user_id, body) values ($1, $2, $3, $4, $5, $6)', [randomUUID(), orgId, projectId, id, userId, text]);
  await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.commented', id, {});
  const followers = await tx.query<{ email: string }>(
    `select distinct u.email from users u where u.id <> $3 and (
       u.id in (select assignee_id from discrepancies where project_id = $1 and id = $2)
       or u.id in (select user_id from finding_comments where project_id = $1 and discrepancy_id = $2))`,
    [projectId, id, userId],
  );
  return followers.map((f) => f.email);
}

/** Another finding about the same invoice lines, for the page of one. */
export interface SameLines { id: string; title: string; from_scan: boolean; status: Status; resolution: string | null; impact_minor: string | number | null; amount_minor: string | number | null; recovered_minor: string | number | null; counted_in: string | null; part_counted_in: string | null }

export async function getDiscrepancy(tx: Tx, projectId: string, id: string): Promise<{ d: DiscrepancyRow; sameLines: SameLines[]; history: { run_id: string; uploaded_at: Date; confidence: string; impact_minor: string | number | null; below_minor_unit: boolean; is_new: boolean }[] } | null> {
  if (!/^disc_[0-9a-f]{16}$/.test(id)) return null;
  const [d] = await tx.query<DiscrepancyRow>(
    `select d.*, u.email as status_by_email, a.email as assignee_email, pb.email as pending_by_email, ab.email as approved_by_email from discrepancies d
       left join users u on u.id = d.status_by left join users a on a.id = d.assignee_id left join users pb on pb.id = d.pending_by left join users ab on ab.id = d.approved_by
     where d.project_id = $1 and d.id = $2`,
    [projectId, id],
  );
  if (!d) return null;
  const [row] = await withDigits(tx, projectId, [d]);
  const history = await tx.query<{ run_id: string; uploaded_at: Date; confidence: string; impact_minor: string | number | null; below_minor_unit: boolean; is_new: boolean }>(
    'select f.run_id, r.uploaded_at, f.confidence, f.impact_minor, f.below_minor_unit, f.is_new from run_findings f join runs r on r.id = f.run_id where f.project_id = $1 and f.discrepancy_id = $2 order by r.uploaded_at desc limit 100',
    [projectId, id],
  );
  const sameLines = await tx.query<SameLines>(
    `select id, title, from_scan, status, resolution, impact_minor, amount_minor, recovered_minor, counted_in, part_counted_in from discrepancies
     where project_id = $1 and (id = any($2::text[]) or counted_in = $3 or part_counted_in = $3) order by abs(coalesce(impact_minor, 0)) desc, id limit 20`,
    [projectId, [d.counted_in, d.part_counted_in, d.conflicts_with].filter(Boolean), id]);
  return { d: row!, sameLines, history };
}

export const RESOLUTIONS = ['invoiced', 'credited', 'usage_corrected', 'written_off', 'not_an_issue'] as const;
export type ResolutionKind = typeof RESOLUTIONS[number];
export const RESOLUTION_LABELS: Record<ResolutionKind, string> = {
  invoiced: 'Billed after all (invoice item or corrected invoice)',
  credited: 'Customer credited or refunded',
  usage_corrected: 'Usage sent again or corrected before the invoice',
  written_off: 'Written off',
  not_an_issue: 'Not an issue',
};

export interface StatusChange {
  status: string;
  note: string;
  resolution?: string;
  /** Minor units recovered; 'full' means each finding's own impact (bulk changes). */
  recovered?: bigint | 'full';
  /** The provider document that billed it or paid it back (invoice, invoice item or credit note ID). */
  reference?: string;
}

/** Billed after all and credited count as recovered only with the provider document that shows it. */
export const NEEDS_DOCUMENT = ['invoiced', 'credited'];
const DOC_ID = /^[A-Za-z0-9_.:/-]{3,200}$/;

/** Recovered needs to say how; the other terminal workflow states carry their own resolution. */
const RECOVERED_HOW = ['invoiced', 'usage_corrected', 'credited'];

/**
 * Accepts the workflow vocabulary (new, recovered, accepted_risk, false_positive, ...) as well as the stored one
 * (open, resolved + resolution, ignored), so older API clients keep working. Returns the stored form.
 */
export function normalizeChange(c: StatusChange): StatusChange {
  switch (c.status) {
    case 'new': return { ...c, status: 'open', resolution: undefined };
    case 'recovered':
      if (!c.resolution || !RECOVERED_HOW.includes(c.resolution)) throw new HubError('Say how it was recovered: billed after all, usage corrected, or credited');
      return { ...c, status: 'resolved' };
    case 'accepted_risk': return { ...c, status: 'resolved', resolution: 'written_off' };
    case 'false_positive': return { ...c, status: 'resolved', resolution: 'not_an_issue' };
    default: return c;
  }
}

function checkChange(c: StatusChange): void {
  if (!STATUSES.includes(c.status as Status)) throw new HubError('Unknown status');
  if (c.note.length > 2000) throw new HubError('Note is longer than 2000 characters');
  if (c.resolution && !RESOLUTIONS.includes(c.resolution as ResolutionKind)) throw new HubError('Unknown resolution');
  if (c.status === 'resolved' && !c.resolution) throw new HubError('Say how it was resolved');
  if (c.status === 'resolved' && c.resolution && NEEDS_DOCUMENT.includes(c.resolution)) {
    const ref = c.reference?.trim() ?? '';
    if (!ref) throw new HubError(c.resolution === 'credited' ? 'Enter the credit note (or refund) ID from your billing provider: credited money counts only with the document that shows it' : 'Enter the invoice or invoice item ID from your billing provider: money billed after all counts only with the document that shows it');
    if (!DOC_ID.test(ref)) throw new HubError('A document ID is 3 to 200 letters, digits and . _ - : / (for example in_1Qx..., ii_1Qx..., cn_1Qx... or an invoice UUID)');
  }
}

/**
 * How it was settled fits what was found: a credit does not settle usage nobody billed, and billing more does not settle
 * over-billing. Taken all the same, the amount left the open total and was recovered nowhere. And what a Stripe scan finds
 * is on invoices that are final (`scan`): no usage sent or cancelled since can have corrected them.
 */
function checkDirection(c: StatusChange, amount: bigint, scan: boolean): void {
  if (c.status !== 'resolved') return;
  if (c.resolution === 'usage_corrected' && scan) throw new HubError('A Stripe scan found this on an invoice that is already final, so correcting the usage does not settle it. Choose billed after all or credited, with the document that shows it, or accept it as written off');
  if (c.resolution === 'credited' && amount > 0n) throw new HubError('This issue is usage that was not billed, so a credit does not settle it. Choose billed after all or usage corrected, or accept it as written off');
  if (c.resolution === 'invoiced' && amount < 0n) throw new HubError('This issue is over-billing, so billing more does not settle it. Choose credited (with the credit note, the refund or the corrected invoice) or usage corrected');
}

/** Why a decision on a finding of this amount could not be applied as it stands (what the dashboard would tell the person), or null when it could. */
export function decisionProblem(c: StatusChange, amount: number | null, scan = false): string | null {
  try {
    const change = normalizeChange(c);
    checkChange(change);
    checkDirection(change, BigInt(amount ?? 0), scan);
    return null;
  } catch (err) {
    if (err instanceof HubError) return err.message;
    throw err;
  }
}

/** Only revenue billed after all or money returned counts as recovered; other resolutions recover nothing. */
export const recoversMoney = (r: string | null | undefined) => r === 'invoiced' || r === 'usage_corrected' || r === 'credited';

/**
 * A decision that takes money out of the open total: settled (recovered, written off, not an issue) or ignored. When
 * the organization requires a second approval, such a decision on a finding with an amount is proposed, not applied.
 */
const takesMoneyOut = (c: StatusChange) => c.status === 'resolved' || c.status === 'ignored';

export async function requiresSecondApproval(tx: Tx): Promise<boolean> {
  return (await tx.query<{ r: boolean }>('select require_second_approval as r from organizations'))[0]?.r ?? false;
}

/** A proposed decision waiting for a second person (discrepancies.pending, migration 019). Amounts are decimal strings. */
export interface PendingDecision {
  status: string; resolution: string | null; note: string | null;
  /** Null: the finding's own amount, when it recovers money. */
  recovered_minor: string | null; reference: string | null;
  /** The finding's amount when proposed (what is counted of it); an approval on a different amount is refused. */
  impact_minor: string;
  /** Proposed by a project rule rather than a person ('materiality': below the threshold). */
  rule?: 'materiality';
  /** Proposed by an uploaded report (a decision the CLI carried over), not by a person: any member may approve it. */
  source?: 'upload';
}

const CLEAR_PENDING = 'pending = null, pending_by = null, pending_at = null';

/**
 * Writes a checked change; approvedBy is the second person, or null when no approval was needed. What is decided is
 * what is counted of the finding; one whose proposal was made before its amount was counted elsewhere is decided for
 * all of it, and recount() leaves the other with the rest.
 */
async function applyChange(tx: Tx, projectId: string, id: string, change: StatusChange, statusBy: string | null, approvedBy: string | null, byRule = false): Promise<void> {
  const resolved = change.status === 'resolved';
  const recovered = resolved && recoversMoney(change.resolution) ? (change.recovered === 'full' || change.recovered === undefined ? null : change.recovered) : null;
  const rows = await tx.query<{ status: string }>(
    `update discrepancies set status = $3, status_note = $4, status_by = $5, status_at = now(), resolution = $6,
       recovered_minor = case when $7::boolean then coalesce($8::bigint, abs(coalesce(amount_minor, 0))) else null end, counted_in = null,
       settled_minor = case when $3::text in ('resolved', 'ignored') and not $11::boolean then impact_minor end,
       settled_here_minor = case when $3::text in ('resolved', 'ignored') and not $11::boolean then amount_minor end,
       recovered_ref = $9, ${CLEAR_PENDING}, approved_by = $10::uuid, approved_at = case when $10::uuid is null then null else now() end,
       accepted_by_rule = $11, rule_declined = rule_declined or (accepted_by_rule and not $11)
     where project_id = $1 and id = $2 returning status`,
    [projectId, id, change.status, change.note.trim() || null, statusBy, resolved ? change.resolution : null, resolved && recoversMoney(change.resolution), recovered === null ? null : recovered.toString(),
      resolved && change.resolution && NEEDS_DOCUMENT.includes(change.resolution) ? change.reference!.trim() : null, approvedBy, byRule],
  );
  if (rows.length === 0) throw new HubError('Unknown discrepancy', 404);
}

async function lockFinding(tx: Tx, projectId: string, id: string) {
  if (!/^disc_[0-9a-f]{16}$/.test(id)) throw new HubError('Unknown discrepancy', 404);
  const [cur] = await tx.query<{ amount_minor: string | number | null; pending: PendingDecision | null; pending_by: string | null; counted_in: string | null; from_scan: boolean }>(
    'select amount_minor, pending, pending_by, counted_in, from_scan from discrepancies where project_id = $1 and id = $2 for update', [projectId, id]);
  if (!cur) throw new HubError('Unknown discrepancy', 404);
  return { ...cur, amount: cur.amount_minor === null ? 0n : BigInt(cur.amount_minor) };
}

/**
 * Changes a finding's status. Returns 'proposed' when the organization requires a second approval and the change
 * settles or ignores a finding with an amount: the finding keeps its status until a different member approves.
 * Any other change applies at once and drops a waiting proposal (the audit entry says so).
 */
export async function setStatus(tx: Tx, orgId: string, projectId: string, userId: string, id: string, input: StatusChange): Promise<'applied' | 'proposed'> {
  const change = normalizeChange(input);
  checkChange(change);
  await lockFindings(tx, orgId);
  const cur = await lockFinding(tx, projectId, id);
  if (cur.counted_in) throw new HubError(`This issue is about the same invoice lines as ${cur.counted_in}, which carries the amount. Decide that one`, 409);
  checkDirection(change, cur.amount, cur.from_scan);
  const resolved = change.status === 'resolved';
  // Recovered money is at most what the finding was worth: more would inflate "recovered" on every report.
  const worth = cur.amount < 0n ? -cur.amount : cur.amount;
  if (resolved && typeof change.recovered === 'bigint' && change.recovered > worth) {
    throw new HubError(`The amount recovered can be at most the issue's amount (${worth} in minor units). Record the rest on its own issue.`);
  }
  if (takesMoneyOut(change) && cur.amount !== 0n && await requiresSecondApproval(tx)) {
    const pending: PendingDecision = {
      status: change.status, resolution: resolved ? change.resolution! : null, note: change.note.trim() || null,
      recovered_minor: resolved && recoversMoney(change.resolution) && typeof change.recovered === 'bigint' ? change.recovered.toString() : null,
      reference: resolved && change.resolution && NEEDS_DOCUMENT.includes(change.resolution) ? change.reference!.trim() : null,
      impact_minor: cur.amount.toString(),
    };
    await tx.query('update discrepancies set pending = $3, pending_by = $4, pending_at = now() where project_id = $1 and id = $2', [projectId, id, JSON.stringify(pending), userId]);
    await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.decision_proposed', id, { workflow: workflowOf(change.status, change.resolution), ...(resolved ? { resolution: change.resolution } : {}), ...(cur.pending ? { replaced: true } : {}) });
    await recount(tx, projectId);
    return 'proposed';
  }
  await applyChange(tx, projectId, id, change, userId, null);
  // A person deciding over the rule's waiting proposal overrules the rule for this finding.
  if (cur.pending?.rule === 'materiality') await tx.query('update discrepancies set rule_declined = true where project_id = $1 and id = $2', [projectId, id]);
  await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.status_changed', id, { status: change.status, workflow: workflowOf(change.status, change.resolution), ...(resolved ? { resolution: change.resolution } : {}), ...(cur.pending ? { dropped_proposal: true } : {}) });
  await recount(tx, projectId);
  return 'applied';
}

/** A different member approves the proposed decision, on the same amount; it then applies as proposed. */
export async function approveDecision(tx: Tx, orgId: string, projectId: string, userId: string, id: string, note: string): Promise<void> {
  await lockFindings(tx, orgId);
  const cur = await lockFinding(tx, projectId, id);
  if (!cur.pending) throw new HubError('No decision is waiting for approval on this issue', 409);
  if (cur.pending_by === userId) throw new HubError('A second person must approve: you proposed this decision');
  if (note.length > 2000) throw new HubError('Note is longer than 2000 characters');
  const p = cur.pending;
  if (p.impact_minor !== cur.amount.toString()) throw new HubError('The amount of this issue changed after the decision was proposed. Reject it and propose it again on the new amount', 409);
  const change: StatusChange = {
    status: p.status, note: p.note ?? '', ...(p.resolution ? { resolution: p.resolution } : {}),
    ...(p.recovered_minor !== null ? { recovered: BigInt(p.recovered_minor) } : {}), ...(p.reference ? { reference: p.reference } : {}),
  };
  checkChange(change);
  checkDirection(change, cur.amount, cur.from_scan);
  await applyChange(tx, projectId, id, change, cur.pending_by, userId, p.rule === 'materiality');
  await recount(tx, projectId);
  await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.decision_approved', id, {
    status: p.status, workflow: workflowOf(p.status, p.resolution), ...(p.resolution ? { resolution: p.resolution } : {}), proposed_by: cur.pending_by, ...(note.trim() ? { note: note.trim() } : {}),
  });
}

/** Drops the proposed decision: rejected by another member, or withdrawn by the one who proposed it. */
export async function rejectDecision(tx: Tx, orgId: string, projectId: string, userId: string, id: string, note: string): Promise<'rejected' | 'withdrawn'> {
  await lockFindings(tx, orgId);
  const cur = await lockFinding(tx, projectId, id);
  if (!cur.pending) throw new HubError('No decision is waiting for approval on this issue', 409);
  if (note.length > 2000) throw new HubError('Note is longer than 2000 characters');
  // Rejecting what the rule proposed tells the rule to leave this finding alone from now on.
  await tx.query(`update discrepancies set ${CLEAR_PENDING}, rule_declined = rule_declined or $3 where project_id = $1 and id = $2`, [projectId, id, cur.pending.rule === 'materiality']);
  await recount(tx, projectId);
  const kind = cur.pending_by === userId ? 'withdrawn' : 'rejected';
  await audit(tx, orgId, { type: 'user', id: userId }, `discrepancy.decision_${kind}`, id, { workflow: workflowOf(cur.pending.status, cur.pending.resolution), proposed_by: cur.pending_by, ...(note.trim() ? { note: note.trim() } : {}) });
  return kind;
}

/**
 * The same change for many findings: a whole cause group, or a selection. Only findings still open or under
 * investigation change, so an earlier "ignored" or "resolved" decision is never overwritten. When the money is
 * recovered, each finding records its own impact. With a second approval required, a settling decision is proposed
 * for each finding with an amount and applied to the others.
 */
export async function bulkSetStatus(tx: Tx, orgId: string, projectId: string, userId: string, target: { group?: string; ids?: string[] }, input: StatusChange): Promise<{ applied: number; proposed: number }> {
  const change = normalizeChange(input);
  checkChange(change);
  if (!target.group && !target.ids?.length) throw new HubError('Tick the issues to decide, or choose a cause');
  if (target.ids?.some((id) => !/^disc_[0-9a-f]{16}$/.test(id))) throw new HubError('Unknown discrepancy');
  const resolved = change.status === 'resolved';
  const reference = resolved && change.resolution && NEEDS_DOCUMENT.includes(change.resolution) ? change.reference!.trim() : null;
  await lockFindings(tx, orgId);
  const match = `project_id = $1 and ${ACTIVE} and (($2::text is not null and group_id = $2) or id = any($3::text[]))`;
  if (resolved && (change.resolution === 'credited' || change.resolution === 'invoiced')) {
    const [wrong] = await tx.query<{ n: number }>(`select count(*)::int as n from discrepancies where ${match} and amount_minor ${change.resolution === 'credited' ? '>' : '<'} 0`, [projectId, target.group ?? null, target.ids ?? []]);
    if (wrong!.n) throw new HubError(change.resolution === 'credited'
      ? `${wrong!.n} of these issues ${wrong!.n === 1 ? 'is' : 'are'} usage that was not billed, which a credit does not settle. Decide ${wrong!.n === 1 ? 'it' : 'them'} apart`
      : `${wrong!.n} of these issues ${wrong!.n === 1 ? 'is' : 'are'} over-billing, which billing more does not settle. Decide ${wrong!.n === 1 ? 'it' : 'them'} apart`);
  }
  if (resolved && change.resolution === 'usage_corrected') {
    const [scanned] = await tx.query<{ n: number }>(`select count(*)::int as n from discrepancies where ${match} and from_scan`, [projectId, target.group ?? null, target.ids ?? []]);
    if (scanned!.n) throw new HubError(`${scanned!.n} of these issues ${scanned!.n === 1 ? 'was' : 'were'} found by a Stripe scan on invoices that are already final, which correcting the usage does not settle. Decide ${scanned!.n === 1 ? 'it' : 'them'} apart`);
  }
  let proposed: { id: string }[] = [];
  if (takesMoneyOut(change) && await requiresSecondApproval(tx)) {
    proposed = await tx.query<{ id: string }>(
      `update discrepancies set pending = jsonb_build_object('status', $4::text, 'resolution', $5::text, 'note', $6::text, 'recovered_minor', null, 'reference', $7::text, 'impact_minor', amount_minor::text),
         pending_by = $8, pending_at = now()
       where ${match} and coalesce(amount_minor, 0) <> 0 returning id`,
      [projectId, target.group ?? null, target.ids ?? [], change.status, resolved ? change.resolution : null, change.note.trim() || null, reference, userId],
    );
  }
  const applied = await tx.query<{ id: string }>(
    `update discrepancies set status = $4, status_note = $5, status_by = $6, status_at = now(), resolution = $7,
       recovered_minor = case when $8::boolean then abs(coalesce(amount_minor, 0)) else null end,
       settled_minor = case when $4::text in ('resolved', 'ignored') then impact_minor end,
       settled_here_minor = case when $4::text in ('resolved', 'ignored') then amount_minor end,
       recovered_ref = $9, ${CLEAR_PENDING}, approved_by = null, approved_at = null, rule_declined = rule_declined or accepted_by_rule, accepted_by_rule = false
     where ${match} and not (id = any($10::text[]))
     returning id`,
    [projectId, target.group ?? null, target.ids ?? [], change.status, change.note.trim() || null, userId, resolved ? change.resolution : null, resolved && recoversMoney(change.resolution),
      reference, proposed.map((r) => r.id)],
  );
  if (applied.length) await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.bulk_status_changed', target.group ?? `${applied.length} findings`, { status: change.status, count: applied.length });
  if (proposed.length) await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.bulk_decision_proposed', target.group ?? `${proposed.length} findings`, { status: change.status, workflow: workflowOf(change.status, change.resolution), count: proposed.length });
  await recount(tx, projectId);
  return { applied: applied.length, proposed: proposed.length };
}

/** Findings in a project with a decision waiting for a second approval, optionally in one period. */
export async function pendingCount(tx: Tx, projectId: string, period?: { start: Date; end: Date }): Promise<number> {
  const [r] = await tx.query<{ n: number }>(
    `select count(*)::int as n from discrepancies where project_id = $1 and pending is not null
       and ($2::timestamptz is null or (${PERIOD_START_SQL} = $2 and ${PERIOD_END_SQL} = $3))`,
    [projectId, period?.start ?? null, period?.end ?? null]);
  return r?.n ?? 0;
}

/** Assigns a finding to a member (or nobody). Returns the assignee's email to notify, when it changed. */
export async function assign(tx: Tx, orgId: string, projectId: string, userId: string, id: string, assigneeId: string | null): Promise<string | null> {
  if (assigneeId !== null) {
    const [m] = await tx.query('select 1 from memberships where user_id = $1 and role in (\'owner\', \'admin\', \'member\')', [assigneeId]);
    if (!m) throw new HubError('Issues are assigned to members who can work on them (not viewers or auditors)');
  }
  const rows = await tx.query<{ prev: string | null }>(
    'update discrepancies d set assignee_id = $3 from (select assignee_id as prev from discrepancies where project_id = $1 and id = $2) p where d.project_id = $1 and d.id = $2 returning p.prev',
    [projectId, id, assigneeId],
  );
  if (rows.length === 0) throw new HubError('Unknown discrepancy', 404);
  await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.assigned', id, { assignee: assigneeId });
  if (!assigneeId || rows[0]!.prev === assigneeId) return null;
  const [u] = await tx.query<{ email: string }>('select email from users where id = $1', [assigneeId]);
  return u?.email ?? null;
}

/** A cause's open money in one currency: each kind apart, and each direction (a charge to one customer is never netted against a credit to another). */
export interface CauseAmounts { currency: string; digits: number; findings: number; confirmed_under: number; confirmed_over: number; potential_under: number; potential_over: number; investigate: number }
export interface CauseRow { group_id: string; cause: string; findings: number; customers: number; amounts: CauseAmounts[];
  one_customer: string | null; one_customer_name?: string | null; dimension_values: number }

/** Open findings by cause, largest confirmed money first (in the project's own currency, then in any other). */
export async function causes(tx: Tx, projectId: string, f: Filters = {}): Promise<CauseRow[]> {
  const where = [`group_id is not null`, ACTIVE];
  const params: unknown[] = [];
  if (f.period && /^\d{4}-\d{2}-\d{2}T[^/]+\/\d{4}-\d{2}-\d{2}T.+$/.test(f.period)) {
    const [s, e] = f.period.split('/');
    params.push(s, e);
    where.push(`${PERIOD_START_SQL} = $2`, `${PERIOD_END_SQL} = $3`);
  }
  const groups = await tx.query<Omit<CauseRow, 'amounts'>>(
    `select group_id, min(cause) as cause, count(*)::int as findings, count(distinct customer)::int as customers,
       case when count(distinct customer) = 1 then min(customer) end as one_customer,
       case when count(distinct customer) = 1 then min(customer_name) end as one_customer_name,
       count(distinct dimension)::int as dimension_values
     from discrepancies where project_id = $1 and ${where.join(' and ')} group by group_id order by group_id`,
    [projectId, ...params],
  );
  const sums = await sumFindings(tx, projectId, {
    where: where.join(' and '), params, by: 'group_id', counts: { findings: 'true' },
    sums: {
      confirmed_under: ['under', "confidence = 'confirmed'"], confirmed_over: ['over', "confidence = 'confirmed'"],
      potential_under: ['under', "confidence = 'potential'"], potential_over: ['over', "confidence = 'potential'"],
      investigate: ['size', "confidence = 'investigate'"],
    },
  });
  const main = (await mainCurrency(tx, projectId))?.currency;
  const byGroup = new Map<string, CauseAmounts[]>();
  for (const { key, ...amounts } of sums) byGroup.set(key!, [...(byGroup.get(key!) ?? []), amounts]);
  const rows = groups.map((g) => ({ ...g, amounts: (byGroup.get(g.group_id) ?? []).sort((a, b) => Number(b.currency === main) - Number(a.currency === main)) }));
  // Sizes are compared within a currency: the project's own first, then the rest by how many findings they hold.
  const size = (g: CauseRow, k: 'confirmed' | 'potential') => { const a = g.amounts.find((x) => x.currency === main); return a ? BigInt(a[`${k}_under`]) + BigInt(a[`${k}_over`]) : 0n; };
  const desc = (x: bigint, y: bigint) => (x === y ? 0 : x > y ? -1 : 1);
  return rows.sort((a, b) => desc(size(a, 'confirmed'), size(b, 'confirmed')) || desc(size(a, 'potential'), size(b, 'potential')) || b.findings - a.findings);
}

export interface CustomerRow {
  customer: string; plan?: string; ledgerUsage: string; billedUsage: string | null; invoicedUsage: string | null; expectedChargeMinor: number; invoicedTotalMinor: number | null;
  /** Which plan the customer is on could not be told: expectedChargeMinor is at a plan that may not be theirs, and is not shown. */
  priceUnknown?: boolean;
  /** Other currencies their invoices for the period are in: the invoiced total leaves those out, and is compared with nothing. */
  otherInvoiceCurrencies?: string[];
  open: number;
  /** Open findings for the period, kept apart by confidence and direction: never added together or netted. */
  confirmedUnderMinor: number; confirmedOverMinor: number; potentialUnderMinor: number; potentialOverMinor: number;
}

type StoredCustomer = { customer: string; customerName?: string; plan?: string; ledgerUsage: string; billedUsage: string | null; invoicedUsage: string | null; expectedChargeMinor: number; invoicedTotalMinor: number | null; priceUnknown?: boolean; otherInvoiceCurrencies?: string[] };

/**
 * One customer's rows in one run as one: with pricing by dimension a run has a row for each customer and value. Exact
 * decimals: usage can be fractional, and floating point would show 0.1 + 0.2 as 0.30000000000000004.
 */
function addUp(rows: StoredCustomer[]): StoredCustomer {
  const sum = (k: 'ledgerUsage' | 'billedUsage' | 'invoicedUsage') => (rows.every((x) => x[k] === null) ? null : rows.reduce((s, x) => s.plus(x[k] ?? 0), new Usage(0)).toString());
  const plans = new Set(rows.map((x) => x.plan));
  const name = rows.find((x) => x.customerName)?.customerName;
  const plan = plans.size === 1 ? rows[0]!.plan : undefined;
  const priceUnknown = rows.some((x) => x.priceUnknown);
  const others = [...new Set(rows.flatMap((x) => x.otherInvoiceCurrencies ?? []))].sort();
  return {
    customer: rows[0]!.customer, ...(name ? { customerName: name } : {}), ...(plan ? { plan } : {}), ...(priceUnknown ? { priceUnknown } : {}), ...(others.length ? { otherInvoiceCurrencies: others } : {}),
    ledgerUsage: sum('ledgerUsage') ?? '0', billedUsage: sum('billedUsage'), invoicedUsage: sum('invoicedUsage'),
    expectedChargeMinor: rows.reduce((s, x) => addMinor(s, x.expectedChargeMinor), 0),
    invoicedTotalMinor: rows.every((x) => x.invoicedTotalMinor === null) ? null : rows.reduce((s, x) => addMinor(s, x.invoicedTotalMinor ?? 0), 0),
  };
}

export type CustomerSort = 'exposure' | 'customer' | 'difference';

/** Customers as of the latest run for the latest billing period, with their open findings for that period. (A Stripe scan lists no customers.) */
export async function customers(tx: Tx, projectId: string, opts: { sort?: CustomerSort; dir?: 'asc' | 'desc'; q?: string } = {}): Promise<{ run: RunRow | null; rows: CustomerRow[]; others: OtherCurrency[] }> {
  const main = (await mainCurrency(tx, projectId))?.currency ?? '';
  const [run] = await tx.query<RunRow & { customers: StoredCustomer[] }>(
    `select * from runs where project_id = $1 order by (${BILLING_PERIOD_RUN}) desc, period_start desc, (lower(currency) = $2) desc, generated_at desc limit 1`,
    [projectId, main],
  );
  if (!run) return { run: null, rows: [], others: [] };
  const currency = run.currency.toLowerCase();
  const sums = await sumFindings(tx, projectId, { where: `${ACTIVE} and ${PERIOD_START_SQL} = $2 and ${PERIOD_END_SQL} = $3`, params: [run.period_start, run.period_end], by: 'customer', sums: OPEN_SUMS, counts: { open: 'true' } });
  const byCustomer = new Map(sums.filter((o) => o.currency === currency).map((o) => [o.key, o]));
  const open = new Map<string | null, number>();
  for (const o of sums) open.set(o.key, (open.get(o.key) ?? 0) + o.open);
  const q = opts.q?.trim().toLowerCase();
  // One row for each customer: their open findings are summed for the customer, so a row for each value of a dimension
  // showed the same money again on every one.
  const stored = new Map<string, StoredCustomer[]>();
  for (const c of run.customers) stored.set(c.customer, [...(stored.get(c.customer) ?? []), c]);
  let rows: CustomerRow[] = [...stored.values()].map((of) => {
    const c = addUp(of);
    const o = byCustomer.get(c.customer);
    return {
      ...c, open: open.get(c.customer) ?? 0,
      confirmedUnderMinor: o?.cu ?? 0, confirmedOverMinor: o?.co ?? 0, potentialUnderMinor: o?.pu ?? 0, potentialOverMinor: o?.po ?? 0,
    };
  });
  if (q) rows = rows.filter((c) => c.customer.toLowerCase().includes(q) || ((c as { customerName?: string }).customerName ?? '').toLowerCase().includes(q));
  const sort = opts.sort ?? 'exposure';
  const sign = (opts.dir ?? (sort === 'customer' ? 'asc' : 'desc')) === 'asc' ? 1 : -1;
  // Exposure orders by the larger confirmed amount, either direction; potential only breaks ties, so a guess never outranks a proof.
  const exposureKey = (c: CustomerRow) => Math.max(c.confirmedUnderMinor, c.confirmedOverMinor);
  const difference = (c: CustomerRow) => (c.invoicedTotalMinor === null || c.priceUnknown || c.otherInvoiceCurrencies ? null : addMinor(c.invoicedTotalMinor, -c.expectedChargeMinor, 'difference'));
  rows.sort((a, b) => {
    if (sort === 'customer') return sign * a.customer.localeCompare(b.customer);
    if (sort === 'difference') {
      const da = difference(a); const db = difference(b);
      if (da === null || db === null) return (da === null ? 1 : 0) - (db === null ? 1 : 0);
      return sign * (da - db) || a.customer.localeCompare(b.customer);
    }
    return sign * (exposureKey(a) - exposureKey(b))
      || sign * (Math.max(a.potentialUnderMinor, a.potentialOverMinor) - Math.max(b.potentialUnderMinor, b.potentialOverMinor))
      || b.open - a.open || a.customer.localeCompare(b.customer);
  });
  return { run, rows, others: otherCurrencies(sums, currency) };
}

export interface AuditRow { id: string; at: Date; actor_type: string; actor_email: string | null; action: string; target: string | null; detail: Record<string, unknown>; prev_hash: string | null; hash: string | null }

/** The organization's audit log, newest first (or oldest first for an export). */
/** Entries after an ID, oldest first: the CSV is streamed in pages of these. */
/**
 * The entry's actor as a user id, or null when the actor is a token or the system. The entry's side is converted,
 * not the user's (u.id::text = a.actor_id): that way each entry finds its user by the primary key. Compared as text,
 * every page of the audit log read every user, each through the row-level security check. The CASE makes sure only
 * a value shaped like a UUID is ever cast.
 */
export const AUDIT_ACTOR_ID = "case when a.actor_type = 'user' and a.actor_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then a.actor_id::uuid end";

export async function auditLogAfter(tx: Tx, afterId: string, limit: number): Promise<AuditRow[]> {
  return tx.query<AuditRow>(
    `select a.id::text as id, a.at, a.actor_type, u.email as actor_email, a.action, a.target, a.detail, a.prev_hash, a.hash
     from audit_log a left join users u on u.id = ${AUDIT_ACTOR_ID} where a.id > $1::bigint order by a.id limit $2`,
    [afterId, limit],
  );
}

export async function auditLog(tx: Tx, limit = 200, oldestFirst = false): Promise<AuditRow[]> {
  return tx.query<AuditRow>(
    `select a.id::text as id, a.at, a.actor_type, u.email as actor_email, a.action, a.target, a.detail, a.prev_hash, a.hash
     from audit_log a left join users u on u.id = ${AUDIT_ACTOR_ID} order by a.id ${oldestFirst ? 'asc' : 'desc'} limit $1`,
    [limit],
  );
}

/**
 * What the hub counts of a finding's recovered money (totals.ts, for one finding): nothing where another finding about
 * the same invoice lines carries the amount, or the document is missing, or the finding is now the other way round.
 * Null when nothing was recorded.
 */
export function countedRecovered(d: Pick<DiscrepancyRow, 'status' | 'resolution' | 'recovered_minor' | 'recovered_ref' | 'counted_in' | 'part_counted_in' | 'amount_minor'>): bigint | null {
  if (d.recovered_minor === null) return null;
  const amount = d.amount_minor === null ? 0n : BigInt(d.amount_minor);
  const counts = d.status === 'resolved' && !d.counted_in && (d.resolution === 'usage_corrected'
    || (d.resolution === 'invoiced' && d.recovered_ref !== null && amount >= 0n) || (d.resolution === 'credited' && d.recovered_ref !== null && amount <= 0n));
  if (!counts) return 0n;
  const recovered = BigInt(d.recovered_minor);
  const size = amount < 0n ? -amount : amount;
  return d.part_counted_in && recovered > size ? size : recovered;
}

/**
 * CSV for finance: one row per finding, amounts in major units of its own currency. `impact` is each finding's own; add
 * up `counted`, which holds the money two findings about the same invoice lines share once, and `recovered`, which is
 * what the hub counts as recovered, stopped or credited.
 */
export function discrepanciesCsv(rows: ExportRow[]): string {
  const esc = csvCell; // formulas neutralized (core)
  const major = (d: ExportRow, m: string | number | null) => (m === null ? '' : formatMinor(m, d.digits));
  const head = ['id', 'period_start', 'period_end', 'customer', 'dimension', 'cause', 'category', 'confidence', 'severity', 'impact', 'currency', 'direction', 'expected', 'actual', 'measure', 'status', 'note', 'resolution', 'recovered', 'title', 'first_detected_at', 'still_detected', 'workflow', 'counted_in', 'part_counted_in', 'counted', 'conflicts_with'];
  const lines = rows.map((d) => [d.id, new Date(d.period_start).toISOString(), new Date(d.period_end).toISOString(), d.customer, d.dimension ?? '', d.cause ?? '', d.category, d.confidence, d.severity,
    major(d, d.impact_minor), d.currency, d.direction, d.expected, d.actual, d.measure, d.status, d.status_note ?? '', d.resolution ?? '', major(d, countedRecovered(d)?.toString() ?? null), d.title, new Date(d.first_detected_at).toISOString(), d.still_detected, workflowOf(d.status, d.resolution), d.counted_in ?? '', d.part_counted_in ?? '',
    d.counted_in && d.amount_minor !== null ? major(d, 0) : major(d, d.amount_minor), d.conflicts_with ?? ''].map(esc).join(','));
  return `${head.join(',')}\n${lines.join('\n')}${lines.length ? '\n' : ''}`;
}

export interface TrendRow { period_start: Date; period_end: Date; found: number; over: number; recovered: number }

/** Per billing period (the last 12; a Stripe scan's window is not one), in the project's currency: confirmed under- and over-billing found (as the close counts it), and revenue recovered. */
export async function trend(tx: Tx, projectId: string): Promise<TrendRow[]> {
  const main = (await mainCurrency(tx, projectId))?.currency;
  const KEY = (start: string, end: string) => `${start}::text || '/' || ${end}::text`;
  const periods = await tx.query<{ period_start: Date; period_end: Date; key: string }>(`select distinct period_start, period_end, ${KEY('period_start', 'period_end')} as key from runs where project_id = $1 and ${BILLING_PERIOD_RUN} order by period_start desc limit 12`, [projectId]);
  if (periods.length === 0) return [];
  const found = `confidence = 'confirmed' and ${FOUND_SQL}`;
  const sums = await sumFindings(tx, projectId, {
    where: `${PERIOD_START_SQL} >= $2`, params: [periods.at(-1)!.period_start], by: KEY(`(${PERIOD_START_SQL})`, `(${PERIOD_END_SQL})`),
    sums: { found: ['under', found], over: ['over', found], recovered: ['recovered', RECOVERED_SQL] },
  });
  return periods.reverse().map((p) => {
    const s = sums.find((x) => x.key === p.key && x.currency === main);
    return { period_start: p.period_start, period_end: p.period_end, found: s?.found ?? 0, over: s?.over ?? 0, recovered: s?.recovered ?? 0 };
  });
}

/**
 * Usage added up for a page: the engine's 50 digits, written out in full up to the size an upload may have
 * (`quantity` in core's report-schema.ts) and as an exponent past it, so no stored value can make a page of zeros.
 */
const Usage = Decimal.clone({ precision: 50, toExpPos: 101, toExpNeg: -101 });

export interface CustomerPeriod { period_start: Date; period_end: Date; currency: string; digits: number; ledgerUsage: string; billedUsage: string | null; invoicedUsage: string | null; expectedChargeMinor: number; invoicedTotalMinor: number | null; priceUnknown?: boolean; otherInvoiceCurrencies?: string[] }

export interface CustomerDetail {
  periods: CustomerPeriod[]; findings: DiscrepancyRow[]; name: string | null;
  /** The currency the customer is billed in (their newest period's), which the amounts below are in, and what is open in any other. */
  currency: string | null; digits: number; others: OtherCurrency[];
  confirmedUnderMinor: number; confirmedOverMinor: number; potentialUnderMinor: number; potentialOverMinor: number; recoveredMinor: number;
}

/**
 * One customer across periods: usage and charges from the latest run of each period in each currency, and every finding.
 * A Stripe scan is of no period and holds no customer's usage: daily ones filled the list and left the real ones out.
 */
export async function customerDetail(tx: Tx, projectId: string, customer: string): Promise<CustomerDetail> {
  const runs = await tx.query<{ period_start: Date; period_end: Date; currency: string; minor_unit_digits: number; customers: StoredCustomer[] }>(
    `select distinct on (period_start, period_end, lower(currency)) period_start, period_end, currency, minor_unit_digits, customers
     from runs where project_id = $1 and ${BILLING_PERIOD_RUN} order by period_start desc, period_end, lower(currency), generated_at desc limit 48`,
    [projectId],
  );
  const periods: CustomerPeriod[] = [];
  let name: string | null = null;
  for (const r of runs) {
    const c = r.customers.filter((x) => x.customer === customer);
    if (c.length === 0) continue;
    name ??= c[0]!.customerName ?? null;
    const t = addUp(c);
    periods.push({
      period_start: r.period_start, period_end: r.period_end, currency: r.currency, digits: r.minor_unit_digits, ledgerUsage: t.ledgerUsage, billedUsage: t.billedUsage, invoicedUsage: t.invoicedUsage,
      expectedChargeMinor: t.expectedChargeMinor, invoicedTotalMinor: t.invoicedTotalMinor, ...(t.priceUnknown ? { priceUnknown: true } : {}), ...(t.otherInvoiceCurrencies ? { otherInvoiceCurrencies: t.otherInvoiceCurrencies } : {}),
    });
  }
  const findings = await listDiscrepancies(tx, projectId, { customer }, 500);
  name ??= findings.find((f) => f.customer_name)?.customer_name ?? null;
  const open = await sumFindings(tx, projectId, { where: `customer = $2 and ${ACTIVE}`, params: [customer], sums: OPEN_SUMS, counts: { open: 'true' } });
  const settled = await sumFindings(tx, projectId, { where: "customer = $2 and status = 'resolved'", params: [customer], sums: { recovered: ['recovered', RECOVERED_SQL] } });
  const main = await mainCurrency(tx, projectId);
  const currency = (periods[0]?.currency ?? findings[0]?.currency ?? main?.currency)?.toLowerCase() ?? null;
  const a = open.find((r) => r.currency === currency);
  return {
    periods, findings, name, currency, digits: periods[0]?.digits ?? findings[0]?.digits ?? main?.digits ?? 2, others: otherCurrencies(open, currency, settled),
    confirmedUnderMinor: a?.cu ?? 0, confirmedOverMinor: a?.co ?? 0, potentialUnderMinor: a?.pu ?? 0, potentialOverMinor: a?.po ?? 0,
    recoveredMinor: settled.find((r) => r.currency === currency)?.recovered ?? 0,
  };
}

/** Removes the built-in sample runs and the findings they brought. */
export async function removeSample(tx: Tx, orgId: string, projectId: string, userId: string): Promise<number> {
  const runs = await tx.query<{ id: string }>('select id from runs where project_id = $1 and sample', [projectId]);
  if (runs.length === 0) return 0;
  const ids = runs.map((r) => r.id);
  await tx.query('delete from discrepancies where project_id = $1 and first_run_id = any($2::uuid[])', [projectId, ids]);
  await tx.query('delete from usage_anomalies where project_id = $1 and first_run_id = any($2::uuid[])', [projectId, ids]);
  await tx.query('delete from runs where project_id = $1 and id = any($2::uuid[])', [projectId, ids]);
  await audit(tx, orgId, { type: 'user', id: userId }, 'sample.removed', projectId, { runs: ids.length });
  return ids.length;
}

/**
 * What finance bills or credits by hand: open, confirmed findings whose recovery is an invoice item or a credit,
 * in the CLI's charges.csv format (core/corrections.ts). The hub holds no usage, so events to resend come only
 * from the CLI's corrections pack. A credit for a customer who already had credit notes for that period (`credited`)
 * is left out, and named: the notes may be for the same thing, and the file would credit it again. So is a finding
 * part of whose amount was already decided on another one about the same invoice lines, one that another finding about
 * the same invoice line contradicts (not billed against billed too much), and one with a decision waiting for a second
 * person: someone may have billed it already, and a person looks at those first.
 */
export function chargesToBillCsv(rows: ExportRow[], credited: ReadonlySet<string>): { csv: string; creditsLeftOut: string[]; waiting: string[]; partDecided: string[]; contradicted: string[] } {
  const owed = rows
    .filter((d) => d.confidence === 'confirmed' && isOpen(d))
    .filter((d) => (d.recovery_action === 'invoice_item' || d.recovery_action === 'credit') && d.amount_minor !== null);
  const names = (of: ExportRow[]) => [...new Set(of.map((d) => d.customer))].sort();
  // Each left out for one reason, the first that holds.
  const why = (d: ExportRow) => (d.pending ? 'waiting' : BigInt(d.amount_minor!) < 0n && credited.has(creditedKey(d)) ? 'credited' : d.part_counted_in ? 'part' : d.conflicts_with ? 'contradicted' : null);
  const left = (reason: NonNullable<ReturnType<typeof why>>) => names(owed.filter((d) => why(d) === reason));
  const charges = owed
    .filter((d) => why(d) === null)
    .map((d) => {
      const minor = BigInt(d.amount_minor!);
      return {
        finding: d.id, customer: d.customer, providerCustomer: '', customerName: d.customer_name ?? '',
        kind: minor < 0n ? 'credit' as const : 'charge' as const, amount: formatMinor((minor < 0n ? -minor : minor).toString(), d.digits),
        currency: d.currency.toUpperCase(), reason: d.title, confidence: d.confidence,
        period: `${new Date(d.period_start).toISOString().slice(0, 10)}..${new Date(d.period_end).toISOString().slice(0, 10)}`,
      };
    });
  return { csv: chargesCsv({ charges }), waiting: left('waiting'), creditsLeftOut: left('credited'), partDecided: left('part'), contradicted: left('contradicted') };
}

const creditedKey = (d: { customer: string; period_start: string | Date; period_end: string | Date; count_start?: string | Date | null; count_end?: string | Date | null }) =>
  JSON.stringify([d.customer, new Date(d.count_start ?? d.period_start).toISOString(), new Date(d.count_end ?? d.period_end).toISOString()]);

/** The customers and periods with credit notes nobody has decided about yet (an open `credit_note` finding). */
export async function creditedAlready(tx: Tx, projectId: string): Promise<Set<string>> {
  const rows = await tx.query<{ customer: string; period_start: Date; period_end: Date }>(
    `select distinct customer, period_start, period_end from discrepancies
     where project_id = $1 and cause = 'credit_note' and ${ACTIVE}`, [projectId]);
  return new Set(rows.map(creditedKey));
}

/** The note a finding accepted by the materiality rule carries (status_note, or the proposal's note). */
export const ruleNote = (thresholdText: string) => `Below the project's materiality threshold of ${thresholdText}: accepted as risk by the project's rule`;

/**
 * The materiality rule (migration 020), run after each upload and when the rule is turned on:
 * - reopens findings it accepted earlier that a later run puts at or above the threshold;
 * - accepts as risk the New (untouched), confirmed findings below the threshold whose cause also adds up to less than the
 *   threshold across its open findings (a cause with many small findings is material together and stays open).
 *   With the organization's second approval on, it only proposes; a member approves.
 * Potential and investigate findings are never accepted by rule, nor findings someone is working on (acknowledged,
 * investigating, correction prepared), nor any a person has overruled (rule_declined, migration 022). Returns what it did.
 */
export async function applyMaterialityRule(tx: Tx, orgId: string, projectId: string, actor: Actor): Promise<{ accepted: number; proposed: number; reopened: number }> {
  const main = await mainCurrency(tx, projectId);
  const [p] = await tx.query<{ materiality_minor: string | number; materiality_currency: string | null; auto_accept_small: boolean }>(
    'select materiality_minor, materiality_currency, auto_accept_small from projects where id = $1 for update', [projectId]);
  if (!p) return { accepted: 0, proposed: 0, reopened: 0 };
  // A threshold set before the first run takes the currency of that run, and its decimals: 2500 was read as 2,500.00, and
  // as it stood would be 250,000 yen (2026-12-16 review).
  if (p.materiality_currency === null && main && BigInt(p.materiality_minor) !== 0n) {
    p.materiality_minor = thresholdInDigits(BigInt(p.materiality_minor), NO_THRESHOLD.digits, main.digits).toString();
    p.materiality_currency = main.currency;
    await tx.query('update projects set materiality_minor = $2, materiality_currency = $3 where id = $1', [projectId, p.materiality_minor, p.materiality_currency]);
  }
  const threshold = BigInt(p.materiality_minor);
  const currency = p.materiality_currency ?? '';
  const reopened = await tx.query<{ id: string }>(
    `update discrepancies set status = 'open', resolution = null, recovered_minor = null, settled_minor = null, settled_here_minor = null, recovered_ref = null, accepted_by_rule = false, status_by = null, status_at = now(),
       status_note = 'Reopened: now at or above the materiality threshold the rule accepted it under', approved_by = null, approved_at = null
     where project_id = $1 and accepted_by_rule and status = 'resolved' and resolution = 'written_off' and still_detected and counted_in is null
       and not ${BELOW_SQL('$2::bigint', '$3')} returning id`,
    [projectId, threshold.toString(), currency],
  );
  for (const r of reopened) await audit(tx, orgId, actor, 'discrepancy.reopened', r.id, { previous: 'below_materiality', threshold: threshold.toString() });
  if (!p.auto_accept_small || threshold === 0n || !currency) return { accepted: 0, proposed: 0, reopened: reopened.length };
  // A finding qualifies when it, and its cause's open total, are both below the threshold.
  const totals = new Map((await sumFindings(tx, projectId, { where: `${ACTIVE} and group_id is not null and lower(currency) = $2`, params: [currency], by: 'group_id', sums: { total: ['size', 'true'] } })).map((g) => [g.key, g.total]));
  const candidates = (await tx.query<{ id: string; group_id: string | null }>(
    `select id, group_id from discrepancies
     where project_id = $1 and ${ACTIVE} and ${BELOW_SQL('$2::bigint', '$3')}
       and confidence = 'confirmed' and status = 'open' and not rule_declined and pending is null
     order by id`,
    [projectId, threshold.toString(), currency],
  )).filter((c) => c.group_id === null || BigInt(totals.get(c.group_id) ?? 0) < threshold);
  if (candidates.length === 0) return { accepted: 0, proposed: 0, reopened: reopened.length };
  const ids = candidates.map((c) => c.id);
  const note = ruleNote(`${formatMinor(threshold, (await digitsOf(tx, projectId, [currency])).get(currency)!)} ${currency.toUpperCase()}`);
  const detail = { threshold: threshold.toString(), count: ids.length, ids: ids.slice(0, 200) };
  if (await requiresSecondApproval(tx)) {
    await tx.query(
      `update discrepancies set pending = jsonb_build_object('status', 'resolved', 'resolution', 'written_off', 'note', $3::text, 'recovered_minor', null, 'reference', null,
         'impact_minor', amount_minor::text, 'rule', 'materiality'), pending_by = null, pending_at = now()
       where project_id = $1 and id = any($2::text[])`, [projectId, ids, note]);
    await audit(tx, orgId, actor, 'discrepancy.rule_proposed', projectId, { ...detail, rule: 'materiality' });
    return { accepted: 0, proposed: ids.length, reopened: reopened.length };
  }
  await tx.query(
    `update discrepancies set status = 'resolved', resolution = 'written_off', status_note = $3, status_by = null, status_at = now(), recovered_minor = null, settled_minor = null, settled_here_minor = null, recovered_ref = null,
       accepted_by_rule = true, approved_by = null, approved_at = null
     where project_id = $1 and id = any($2::text[])`, [projectId, ids, note]);
  await audit(tx, orgId, actor, 'discrepancy.rule_accepted', projectId, { ...detail, rule: 'materiality' });
  return { accepted: ids.length, proposed: 0, reopened: reopened.length };
}
