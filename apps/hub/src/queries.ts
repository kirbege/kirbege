import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { UploadedClose } from './reports.js';
/** Dashboard reads and status changes. Every function takes a tenant transaction (see db.tenant). */
import type { Tx } from './db.js';
import { audit, HubError, type Actor } from './orgs.js';
import { formatMinor } from './money.js';
import { chargesCsv, csvCell, exposureOf, type Coverage, type Exposure, type ExposureFinding, type RecoveryPath, RECOVERY_PATHS } from '@kirbege/core';
import { addMinor } from '@kirbege/core';
import { exactMinor } from '@kirbege/core';

/** Stored statuses. `open` is shown as New; the workflow names are derived by workflowOf. */
export type Status = 'open' | 'acknowledged' | 'investigating' | 'correction_prepared' | 'resolved' | 'ignored';
export const STATUSES: Status[] = ['open', 'acknowledged', 'investigating', 'correction_prepared', 'resolved', 'ignored'];
/** Findings still being worked on: they count toward revenue at risk, alerts and the close window. */
export const ACTIVE_STATUSES: readonly string[] = ['open', 'acknowledged', 'investigating', 'correction_prepared'];
export const ACTIVE_STATUS_SQL = "status in ('open', 'acknowledged', 'investigating', 'correction_prepared')";
export const isActiveStatus = (s: string) => ACTIVE_STATUSES.includes(s);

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
  currency: string | null;
  minorUnitDigits: number;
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

const ACTIVE = `${ACTIVE_STATUS_SQL} and still_detected`;

export async function overview(tx: Tx, projectId: string): Promise<Overview> {
  const [lastRun] = await tx.query<RunRow>('select * from runs where project_id = $1 order by uploaded_at desc limit 1', [projectId]);
  const [a] = await tx.query<Record<string, string | number | null>>(
    `select count(*)::int as open,
       coalesce(sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor > 0), 0)::bigint as cu,
       coalesce(-sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor < 0), 0)::bigint as co,
       coalesce(sum(impact_minor) filter (where confidence = 'potential' and impact_minor > 0), 0)::bigint as pu,
       coalesce(-sum(impact_minor) filter (where confidence = 'potential' and impact_minor < 0), 0)::bigint as po,
       count(*) filter (where confidence = 'investigate')::int as inv
     from discrepancies where project_id = $1 and ${ACTIVE}`,
    [projectId],
  );
  const [r] = await tx.query<{ rec: string | number; recovered: string | number; refunded: string | number; unevidenced: string | number; n: number }>(
    `select coalesce(sum(abs(impact_minor)) filter (where confidence = 'confirmed'), 0)::bigint as rec,
       coalesce(sum(recovered_minor) filter (where ${RECOVERED_SQL}), 0)::bigint as recovered,
       coalesce(sum(recovered_minor) filter (where ${CREDITED_SQL}), 0)::bigint as refunded,
       coalesce(sum(recovered_minor) filter (where ${UNEVIDENCED_SQL}), 0)::bigint as unevidenced,
       count(*)::int as n
     from discrepancies where project_id = $1 and status = 'resolved'`,
    [projectId],
  );
  return {
    currency: lastRun?.currency ?? null,
    minorUnitDigits: lastRun?.minor_unit_digits ?? 2,
    open: Number(a!.open),
    confirmedUnderMinor: exactMinor(a!.cu ?? 0),
    confirmedOverMinor: exactMinor(a!.co ?? 0),
    potentialUnderMinor: exactMinor(a!.pu ?? 0),
    potentialOverMinor: exactMinor(a!.po ?? 0),
    investigate: Number(a!.inv),
    resolvedConfirmedMinor: exactMinor(r!.rec),
    recoveredMinor: exactMinor(r!.recovered),
    refundedMinor: exactMinor(r!.refunded),
    unevidencedMinor: exactMinor(r!.unevidenced),
    resolvedCount: r!.n,
    totalLedgerUnits: lastRun?.summary.ledgerUnits ?? null,
    lastRun: lastRun ?? null,
  };
}

/**
 * Revenue at risk for a project: core's exposureOf over every finding, so the hub and the CLI report count the
 * same way. A finding the latest run no longer detects is not open, whatever its status says.
 */
export async function exposure(tx: Tx, projectId: string, currency: string | null, now: Date): Promise<Exposure | null> {
  if (!currency) return null;
  const rows = await tx.query<{
    id: string; customer: string; period_start: Date; period_end: Date; category: string; confidence: ExposureFinding['confidence']; impact_minor: string | number | null;
    currency: string; status: string; still_detected: boolean; recovery_action: string | null; recovery_deadline: Date | null; resolution: string | null;
    recovered_minor: string | number | null; recovered_ref: string | null; provider: string | null;
  }>(
    `select d.id, d.customer, d.period_start, d.period_end, d.category, d.confidence, d.impact_minor, d.currency, d.status, d.still_detected,
       d.recovery_action, d.recovery_deadline, d.resolution, d.recovered_minor, d.recovered_ref, r.close->>'provider' as provider
     from discrepancies d left join runs r on r.id = d.last_run_id
     where d.project_id = $1
       -- Left out in the database: findings still being worked on that the newest run no longer detects. They are
       -- neither open nor settled, so they add nothing below, and over the months they are most of the table.
       and not (d.status in ('open', 'acknowledged', 'investigating', 'correction_prepared') and not d.still_detected
                and d.recovered_minor is null and lower(d.currency) = lower($2))`,
    [projectId, currency],
  );
  const iso = (d: Date) => new Date(d).toISOString();
  return exposureOf(rows.map((d) => ({
    id: d.id, customer: d.customer, period: { start: iso(d.period_start), end: iso(d.period_end) }, category: d.category, confidence: d.confidence,
    amountMinor: d.impact_minor === null ? null : exactMinor(d.impact_minor), currency: d.currency,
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
  pending: PendingDecision | null; pending_at: Date | null; pending_by: string | null; pending_by_email?: string | null; approved_at: Date | null; approved_by_email?: string | null;
  customer_name: string | null; recovery_action: string | null; recovery_text: string | null; recovery_deadline: Date | null;
}

export interface Filters {
  category?: string; customer?: string; confidence?: string; status?: string; period?: string; active?: boolean; group?: string; assignee?: string;
  /** How a settled finding was resolved (the dashboard's outcome tiles link here). */
  resolution?: string;
  /** A recovery path (core exposure.ts), decided at `now`. */
  path?: RecoveryPath;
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
  impact: (dir) => `abs(coalesce(impact_minor, 0)) ${dir}, d.id`,
  // Findings with a deadline first (soonest first), then the rest by money.
  deadline: (dir) => `(recovery_deadline is null), recovery_deadline ${dir}, abs(coalesce(impact_minor, 0)) desc, d.id`,
  detected: (dir) => `last_seen_at ${dir}, d.id`,
  customer: (dir) => `coalesce(customer_name, customer) ${dir}, abs(coalesce(impact_minor, 0)) desc, d.id`,
};
/** A search term for ILIKE, with its wildcards taken literally. */
const likeTerm = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * core's recoveryPath() in SQL, so a dashboard number links to exactly its findings. `now` is a parameter
 * reference. A test checks the two agree on every combination.
 */
export const PATH_SQL = (now: string) => `case
  when confidence <> 'confirmed' then 'investigate'
  when impact_minor is null or impact_minor = 0 then 'other'
  when recovery_action in ('resend', 'cancel') and recovery_deadline > ${now} then 'before_close'
  when impact_minor > 0 then 'manual'
  else 'credit' end`;

export async function listDiscrepancies(tx: Tx, projectId: string, f: Filters, limit = 500): Promise<DiscrepancyRow[]> {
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
  if (f.provider) add("exists (select 1 from runs r where r.id = d.last_run_id and r.close->>'provider' = ?)", f.provider);
  if (f.assignee && /^[0-9a-f-]{36}$/.test(f.assignee)) add('assignee_id = ?', f.assignee);
  if (f.period && /^\d{4}-\d{2}-\d{2}T[^/]+\/\d{4}-\d{2}-\d{2}T.+$/.test(f.period)) {
    const [s, e] = f.period.split('/');
    add('period_start = ?', s);
    add('period_end = ?', e);
  }
  if (f.active) where.push(ACTIVE);
  if (f.pending) where.push('pending is not null');
  const q = f.q?.trim();
  if (q) {
    params.push(likeTerm(q));
    const n = `$${params.length}`;
    where.push(`(title ilike ${n} or customer ilike ${n} or coalesce(customer_name, '') ilike ${n} or d.id ilike ${n})`);
  }
  const order = f.sort && f.sort in SORT_SQL ? SORT_SQL[f.sort](f.dir === 'asc' ? 'asc' : 'desc') : "(confidence = 'confirmed') desc, abs(coalesce(impact_minor, 0)) desc, d.id";
  params.push(limit);
  const lim = `$${params.length}`;
  params.push(Math.max(0, Math.floor(f.offset ?? 0)));
  return tx.query<DiscrepancyRow>(
    `select d.*, u.email as assignee_email from discrepancies d left join users u on u.id = d.assignee_id where ${where.join(' and ')}
     order by ${order} limit ${lim} offset $${params.length}`,
    params,
  );
}

export async function facets(tx: Tx, projectId: string): Promise<{ categories: string[]; customers: string[]; periods: { start: Date; end: Date }[] }> {
  const categories = (await tx.query<{ v: string }>('select distinct category as v from discrepancies where project_id = $1 order by 1', [projectId])).map((r) => r.v);
  const customers = (await tx.query<{ v: string }>('select distinct customer as v from discrepancies where project_id = $1 order by 1 limit 1000', [projectId])).map((r) => r.v);
  const periods = (await tx.query<{ start: Date; end: Date }>('select distinct period_start as start, period_end as end from runs where project_id = $1 order by 1 desc limit 36', [projectId]));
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

export async function getDiscrepancy(tx: Tx, projectId: string, id: string): Promise<{ d: DiscrepancyRow; history: { run_id: string; uploaded_at: Date; confidence: string; impact_minor: string | number | null; is_new: boolean }[] } | null> {
  if (!/^disc_[0-9a-f]{16}$/.test(id)) return null;
  const [d] = await tx.query<DiscrepancyRow>(
    `select d.*, u.email as status_by_email, a.email as assignee_email, pb.email as pending_by_email, ab.email as approved_by_email from discrepancies d
       left join users u on u.id = d.status_by left join users a on a.id = d.assignee_id left join users pb on pb.id = d.pending_by left join users ab on ab.id = d.approved_by
     where d.project_id = $1 and d.id = $2`,
    [projectId, id],
  );
  if (!d) return null;
  const history = await tx.query<{ run_id: string; uploaded_at: Date; confidence: string; impact_minor: string | number | null; is_new: boolean }>(
    'select f.run_id, r.uploaded_at, f.confidence, f.impact_minor, f.is_new from run_findings f join runs r on r.id = f.run_id where f.project_id = $1 and f.discrepancy_id = $2 order by r.uploaded_at desc limit 100',
    [projectId, id],
  );
  return { d, history };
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
/** SQL: money that counts as recovered (or credited) only with its document; corrected usage needs none. */
export const RECOVERED_SQL = "(resolution = 'usage_corrected' or (resolution = 'invoiced' and recovered_ref is not null))";
export const CREDITED_SQL = "(resolution = 'credited' and recovered_ref is not null)";
export const UNEVIDENCED_SQL = "(resolution in ('invoiced', 'credited') and recovered_ref is null)";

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

/** Why a decision could not be applied as it stands (what the dashboard would tell the person), or null when it could. */
export function decisionProblem(c: StatusChange): string | null {
  try {
    checkChange(normalizeChange(c));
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
  /** The finding's amount when proposed; an approval on a different amount is refused. */
  impact_minor: string;
  /** Proposed by a project rule rather than a person ('materiality': below the threshold). */
  rule?: 'materiality';
  /** Proposed by an uploaded report (a decision the CLI carried over), not by a person: any member may approve it. */
  source?: 'upload';
}

const CLEAR_PENDING = 'pending = null, pending_by = null, pending_at = null';

/** Writes a checked change; approvedBy is the second person, or null when no approval was needed. */
async function applyChange(tx: Tx, projectId: string, id: string, change: StatusChange, statusBy: string | null, approvedBy: string | null, byRule = false): Promise<void> {
  const resolved = change.status === 'resolved';
  const recovered = resolved && recoversMoney(change.resolution) ? (change.recovered === 'full' || change.recovered === undefined ? null : change.recovered) : null;
  const rows = await tx.query<{ status: string }>(
    `update discrepancies set status = $3, status_note = $4, status_by = $5, status_at = now(), resolution = $6,
       recovered_minor = case when $7::boolean then coalesce($8::bigint, abs(coalesce(impact_minor, 0))) else null end,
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
  const [cur] = await tx.query<{ impact_minor: string | number | null; pending: PendingDecision | null; pending_by: string | null }>(
    'select impact_minor, pending, pending_by from discrepancies where project_id = $1 and id = $2 for update', [projectId, id]);
  if (!cur) throw new HubError('Unknown discrepancy', 404);
  return { ...cur, amount: cur.impact_minor === null ? 0n : BigInt(cur.impact_minor) };
}

/**
 * Changes a finding's status. Returns 'proposed' when the organization requires a second approval and the change
 * settles or ignores a finding with an amount: the finding keeps its status until a different member approves.
 * Any other change applies at once and drops a waiting proposal (the audit entry says so).
 */
export async function setStatus(tx: Tx, orgId: string, projectId: string, userId: string, id: string, input: StatusChange): Promise<'applied' | 'proposed'> {
  const change = normalizeChange(input);
  checkChange(change);
  const cur = await lockFinding(tx, projectId, id);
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
    return 'proposed';
  }
  await applyChange(tx, projectId, id, change, userId, null);
  // A person deciding over the rule's waiting proposal overrules the rule for this finding.
  if (cur.pending?.rule === 'materiality') await tx.query('update discrepancies set rule_declined = true where project_id = $1 and id = $2', [projectId, id]);
  await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.status_changed', id, { status: change.status, workflow: workflowOf(change.status, change.resolution), ...(resolved ? { resolution: change.resolution } : {}), ...(cur.pending ? { dropped_proposal: true } : {}) });
  return 'applied';
}

/** A different member approves the proposed decision, on the same amount; it then applies as proposed. */
export async function approveDecision(tx: Tx, orgId: string, projectId: string, userId: string, id: string, note: string): Promise<void> {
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
  await applyChange(tx, projectId, id, change, cur.pending_by, userId, p.rule === 'materiality');
  await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.decision_approved', id, {
    status: p.status, workflow: workflowOf(p.status, p.resolution), ...(p.resolution ? { resolution: p.resolution } : {}), proposed_by: cur.pending_by, ...(note.trim() ? { note: note.trim() } : {}),
  });
}

/** Drops the proposed decision: rejected by another member, or withdrawn by the one who proposed it. */
export async function rejectDecision(tx: Tx, orgId: string, projectId: string, userId: string, id: string, note: string): Promise<'rejected' | 'withdrawn'> {
  const cur = await lockFinding(tx, projectId, id);
  if (!cur.pending) throw new HubError('No decision is waiting for approval on this issue', 409);
  if (note.length > 2000) throw new HubError('Note is longer than 2000 characters');
  // Rejecting what the rule proposed tells the rule to leave this finding alone from now on.
  await tx.query(`update discrepancies set ${CLEAR_PENDING}, rule_declined = rule_declined or $3 where project_id = $1 and id = $2`, [projectId, id, cur.pending.rule === 'materiality']);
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
  const match = `project_id = $1 and ${ACTIVE_STATUS_SQL} and still_detected and (($2::text is not null and group_id = $2) or id = any($3::text[]))`;
  let proposed: { id: string }[] = [];
  if (takesMoneyOut(change) && await requiresSecondApproval(tx)) {
    proposed = await tx.query<{ id: string }>(
      `update discrepancies set pending = jsonb_build_object('status', $4::text, 'resolution', $5::text, 'note', $6::text, 'recovered_minor', null, 'reference', $7::text, 'impact_minor', impact_minor::text),
         pending_by = $8, pending_at = now()
       where ${match} and coalesce(impact_minor, 0) <> 0 returning id`,
      [projectId, target.group ?? null, target.ids ?? [], change.status, resolved ? change.resolution : null, change.note.trim() || null, reference, userId],
    );
  }
  const applied = await tx.query<{ id: string }>(
    `update discrepancies set status = $4, status_note = $5, status_by = $6, status_at = now(), resolution = $7,
       recovered_minor = case when $8::boolean then abs(coalesce(impact_minor, 0)) else null end,
       recovered_ref = $9, ${CLEAR_PENDING}, approved_by = null, approved_at = null, rule_declined = rule_declined or accepted_by_rule, accepted_by_rule = false
     where ${match} and not (id = any($10::text[]))
     returning id`,
    [projectId, target.group ?? null, target.ids ?? [], change.status, change.note.trim() || null, userId, resolved ? change.resolution : null, resolved && recoversMoney(change.resolution),
      reference, proposed.map((r) => r.id)],
  );
  if (applied.length) await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.bulk_status_changed', target.group ?? `${applied.length} findings`, { status: change.status, count: applied.length });
  if (proposed.length) await audit(tx, orgId, { type: 'user', id: userId }, 'discrepancy.bulk_decision_proposed', target.group ?? `${proposed.length} findings`, { status: change.status, workflow: workflowOf(change.status, change.resolution), count: proposed.length });
  return { applied: applied.length, proposed: proposed.length };
}

/** Findings in a project with a decision waiting for a second approval, optionally in one period. */
export async function pendingCount(tx: Tx, projectId: string, period?: { start: Date; end: Date }): Promise<number> {
  const [r] = await tx.query<{ n: number }>(
    `select count(*)::int as n from discrepancies where project_id = $1 and pending is not null
       and ($2::timestamptz is null or (period_start = $2 and period_end = $3))`,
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

export interface CauseRow { group_id: string; cause: string; findings: number; customers: number; confirmed: string | number; potential: string | number; investigate: string | number; one_customer: string | null; one_customer_name?: string | null; dimension_values: number }

/** Open findings by cause, largest confirmed money first. */
export async function causes(tx: Tx, projectId: string, f: Filters = {}): Promise<CauseRow[]> {
  const where = [`project_id = $1`, `group_id is not null`, ACTIVE_STATUS_SQL, `still_detected`];
  const params: unknown[] = [projectId];
  if (f.period && /^\d{4}-\d{2}-\d{2}T[^/]+\/\d{4}-\d{2}-\d{2}T.+$/.test(f.period)) {
    const [s, e] = f.period.split('/');
    params.push(s, e);
    where.push(`period_start = $2`, `period_end = $3`);
  }
  return tx.query<CauseRow>(
    `select group_id, min(cause) as cause, count(*)::int as findings, count(distinct customer)::int as customers,
       coalesce(sum(impact_minor) filter (where confidence = 'confirmed'), 0)::bigint as confirmed,
       coalesce(sum(impact_minor) filter (where confidence = 'potential'), 0)::bigint as potential,
       coalesce(sum(abs(impact_minor)) filter (where confidence = 'investigate'), 0)::bigint as investigate,
       case when count(distinct customer) = 1 then min(customer) end as one_customer,
       case when count(distinct customer) = 1 then min(customer_name) end as one_customer_name,
       count(distinct dimension)::int as dimension_values
     from discrepancies where ${where.join(' and ')}
     group by group_id
     order by abs(coalesce(sum(impact_minor) filter (where confidence = 'confirmed'), 0)) desc,
       abs(coalesce(sum(impact_minor) filter (where confidence = 'potential'), 0)) desc, count(*) desc`,
    params,
  );
}

export interface CustomerRow {
  customer: string; plan?: string; ledgerUsage: string; billedUsage: string | null; invoicedUsage: string | null; expectedChargeMinor: number; invoicedTotalMinor: number | null;
  open: number;
  /** Open findings for the period, kept apart by confidence and direction: never added together or netted. */
  confirmedUnderMinor: number; confirmedOverMinor: number; potentialUnderMinor: number; potentialOverMinor: number;
}

export type CustomerSort = 'exposure' | 'customer' | 'difference';

/** Customers as of the latest run for the latest period, with their open findings for that period. */
export async function customers(tx: Tx, projectId: string, opts: { sort?: CustomerSort; dir?: 'asc' | 'desc'; q?: string } = {}): Promise<{ run: RunRow | null; rows: CustomerRow[] }> {
  const [run] = await tx.query<RunRow & { customers: (Omit<CustomerRow, 'open' | 'confirmedUnderMinor' | 'confirmedOverMinor' | 'potentialUnderMinor' | 'potentialOverMinor'> & { customerName?: string })[] }>(
    'select * from runs where project_id = $1 order by period_start desc, generated_at desc limit 1',
    [projectId],
  );
  if (!run) return { run: null, rows: [] };
  const open = await tx.query<{ customer: string; n: number; cu: string | number; co: string | number; pu: string | number; po: string | number }>(
    `select customer, count(*)::int as n,
       coalesce(sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor > 0), 0)::bigint as cu,
       coalesce(-sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor < 0), 0)::bigint as co,
       coalesce(sum(impact_minor) filter (where confidence = 'potential' and impact_minor > 0), 0)::bigint as pu,
       coalesce(-sum(impact_minor) filter (where confidence = 'potential' and impact_minor < 0), 0)::bigint as po
     from discrepancies where project_id = $1 and ${ACTIVE} and period_start = $2 and period_end = $3 group by customer`,
    [projectId, run.period_start, run.period_end],
  );
  const byCustomer = new Map(open.map((o) => [o.customer, o]));
  const q = opts.q?.trim().toLowerCase();
  let rows: CustomerRow[] = run.customers.map((c) => {
    const o = byCustomer.get(c.customer);
    return {
      ...c, open: o?.n ?? 0,
      confirmedUnderMinor: exactMinor(o?.cu ?? 0), confirmedOverMinor: exactMinor(o?.co ?? 0),
      potentialUnderMinor: exactMinor(o?.pu ?? 0), potentialOverMinor: exactMinor(o?.po ?? 0),
    };
  });
  if (q) rows = rows.filter((c) => c.customer.toLowerCase().includes(q) || ((c as { customerName?: string }).customerName ?? '').toLowerCase().includes(q));
  const sort = opts.sort ?? 'exposure';
  const sign = (opts.dir ?? (sort === 'customer' ? 'asc' : 'desc')) === 'asc' ? 1 : -1;
  // Exposure orders by the larger confirmed amount, either direction; potential only breaks ties, so a guess never outranks a proof.
  const exposureKey = (c: CustomerRow) => Math.max(c.confirmedUnderMinor, c.confirmedOverMinor);
  const difference = (c: CustomerRow) => (c.invoicedTotalMinor === null ? null : addMinor(c.invoicedTotalMinor, -c.expectedChargeMinor, 'difference'));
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
  return { run, rows };
}

export interface AuditRow { id: string; at: Date; actor_type: string; actor_email: string | null; action: string; target: string | null; detail: Record<string, unknown>; prev_hash: string | null; hash: string | null }

/** The organization's audit log, newest first (or oldest first for an export). */
/** Entries after an ID, oldest first: the CSV is streamed in pages of these. */
export async function auditLogAfter(tx: Tx, afterId: string, limit: number): Promise<AuditRow[]> {
  return tx.query<AuditRow>(
    `select a.id::text as id, a.at, a.actor_type, u.email as actor_email, a.action, a.target, a.detail, a.prev_hash, a.hash
     from audit_log a left join users u on a.actor_type = 'user' and u.id::text = a.actor_id where a.id > $1::bigint order by a.id limit $2`,
    [afterId, limit],
  );
}

export async function auditLog(tx: Tx, limit = 200, oldestFirst = false): Promise<AuditRow[]> {
  return tx.query<AuditRow>(
    `select a.id::text as id, a.at, a.actor_type, u.email as actor_email, a.action, a.target, a.detail, a.prev_hash, a.hash
     from audit_log a left join users u on a.actor_type = 'user' and u.id::text = a.actor_id order by a.id::bigint ${oldestFirst ? 'asc' : 'desc'} limit $1`,
    [limit],
  );
}

/** CSV for finance: one row per finding, amounts in major units. */
export function discrepanciesCsv(rows: DiscrepancyRow[], minorUnitDigits: number): string {
  const esc = csvCell; // formulas neutralized (core)
  const major = (m: string | number | null) => (m === null ? '' : formatMinor(m, minorUnitDigits));
  const head = ['id', 'period_start', 'period_end', 'customer', 'dimension', 'cause', 'category', 'confidence', 'severity', 'impact', 'currency', 'direction', 'expected', 'actual', 'measure', 'status', 'note', 'resolution', 'recovered', 'title', 'first_detected_at', 'still_detected', 'workflow'];
  const lines = rows.map((d) => [d.id, new Date(d.period_start).toISOString(), new Date(d.period_end).toISOString(), d.customer, d.dimension ?? '', d.cause ?? '', d.category, d.confidence, d.severity,
    major(d.impact_minor), d.currency, d.direction, d.expected, d.actual, d.measure, d.status, d.status_note ?? '', d.resolution ?? '', d.recovered_minor === null ? '' : formatMinor(d.recovered_minor, minorUnitDigits), d.title, new Date(d.first_detected_at).toISOString(), d.still_detected, workflowOf(d.status, d.resolution)].map(esc).join(','));
  return `${head.join(',')}\n${lines.join('\n')}${lines.length ? '\n' : ''}`;
}

export interface TrendRow { period_start: Date; period_end: Date; found: string | number; over: string | number; recovered: string | number }

/** Per billing period (the last 12): confirmed under- and over-billing found (false positives excluded), and revenue recovered. */
export async function trend(tx: Tx, projectId: string): Promise<TrendRow[]> {
  return tx.query<TrendRow>(
    `with periods as (select distinct period_start, period_end from runs where project_id = $1 order by period_start desc limit 12)
     select p.period_start, p.period_end,
       coalesce(sum(d.impact_minor) filter (where d.confidence = 'confirmed' and d.impact_minor > 0 and not (d.status = 'resolved' and coalesce(d.resolution, '') = 'not_an_issue')), 0)::bigint as found,
       coalesce(-sum(d.impact_minor) filter (where d.confidence = 'confirmed' and d.impact_minor < 0 and not (d.status = 'resolved' and coalesce(d.resolution, '') = 'not_an_issue')), 0)::bigint as over,
       coalesce(sum(d.recovered_minor) filter (where d.resolution = 'usage_corrected' or (d.resolution = 'invoiced' and d.recovered_ref is not null)), 0)::bigint as recovered
     from periods p left join discrepancies d on d.project_id = $1 and d.period_start = p.period_start and d.period_end = p.period_end
     group by p.period_start, p.period_end order by p.period_start`,
    [projectId],
  );
}

export interface CustomerPeriod { period_start: Date; period_end: Date; ledgerUsage: string; billedUsage: string | null; invoicedUsage: string | null; expectedChargeMinor: number; invoicedTotalMinor: number | null }

/** One customer across periods: usage and charges from the latest run of each period, and every finding. */
export async function customerDetail(tx: Tx, projectId: string, customer: string): Promise<{ periods: CustomerPeriod[]; findings: DiscrepancyRow[]; name: string | null; recoveredMinor: number; currency: string | null; digits: number }> {
  const runs = await tx.query<{ period_start: Date; period_end: Date; currency: string; minor_unit_digits: number; customers: { customer: string; customerName?: string; ledgerUsage: string; billedUsage: string | null; invoicedUsage: string | null; expectedChargeMinor: number; invoicedTotalMinor: number | null }[] }>(
    `select distinct on (period_start, period_end) period_start, period_end, currency, minor_unit_digits, customers
     from runs where project_id = $1 order by period_start desc, period_end, generated_at desc limit 24`,
    [projectId],
  );
  const periods: CustomerPeriod[] = [];
  let name: string | null = null;
  for (const r of runs) {
    const c = r.customers.filter((x) => x.customer === customer);
    if (c.length === 0) continue;
    name ??= c[0]!.customerName ?? null;
    // With pricing by dimension a customer has one row per value: add them up.
    // Exact decimals: usage can be fractional, and floating point would show 0.1 + 0.2 as 0.30000000000000004.
    const sum = (k: 'ledgerUsage' | 'billedUsage' | 'invoicedUsage') => (c.every((x) => x[k] === null) ? null : c.reduce((s, x) => s.plus(x[k] ?? 0), new Decimal(0)).toFixed());
    periods.push({
      period_start: r.period_start, period_end: r.period_end, ledgerUsage: sum('ledgerUsage') ?? '0', billedUsage: sum('billedUsage'), invoicedUsage: sum('invoicedUsage'),
      expectedChargeMinor: c.reduce((s, x) => addMinor(s, x.expectedChargeMinor), 0), invoicedTotalMinor: c.every((x) => x.invoicedTotalMinor === null) ? null : c.reduce((s, x) => addMinor(s, (x.invoicedTotalMinor ?? 0)), 0),
    });
  }
  const findings = await listDiscrepancies(tx, projectId, { customer }, 500);
  name ??= findings.find((f) => f.customer_name)?.customer_name ?? null;
  const recoveredMinor = findings.filter((f) => f.resolution === 'usage_corrected' || (f.resolution === 'invoiced' && f.recovered_ref)).reduce((s, f) => addMinor(s, exactMinor(f.recovered_minor ?? 0)), 0);
  return { periods, findings, name, recoveredMinor, currency: runs[0]?.currency ?? null, digits: runs[0]?.minor_unit_digits ?? 2 };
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
 * from the CLI's corrections pack.
 */
export function chargesToBillCsv(rows: DiscrepancyRow[], minorUnitDigits: number): string {
  const charges = rows
    .filter((d) => d.confidence === 'confirmed' && isActiveStatus(d.status) && d.still_detected)
    .filter((d) => (d.recovery_action === 'invoice_item' || d.recovery_action === 'credit') && d.impact_minor !== null)
    .map((d) => {
      const minor = BigInt(d.impact_minor!);
      return {
        finding: d.id, customer: d.customer, providerCustomer: '', customerName: d.customer_name ?? '',
        kind: minor < 0n ? 'credit' as const : 'charge' as const, amount: formatMinor((minor < 0n ? -minor : minor).toString(), minorUnitDigits),
        currency: d.currency.toUpperCase(), reason: d.title, confidence: d.confidence,
        period: `${new Date(d.period_start).toISOString().slice(0, 10)}..${new Date(d.period_end).toISOString().slice(0, 10)}`,
      };
    });
  return chargesCsv({ charges });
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
  const [p] = await tx.query<{ materiality_minor: string | number; auto_accept_small: boolean }>('select materiality_minor, auto_accept_small from projects where id = $1', [projectId]);
  if (!p) return { accepted: 0, proposed: 0, reopened: 0 };
  const threshold = BigInt(p.materiality_minor);
  const reopened = await tx.query<{ id: string }>(
    `update discrepancies set status = 'open', resolution = null, recovered_minor = null, recovered_ref = null, accepted_by_rule = false, status_by = null, status_at = now(),
       status_note = 'Reopened: now at or above the materiality threshold the rule accepted it under', approved_by = null, approved_at = null
     where project_id = $1 and accepted_by_rule and status = 'resolved' and resolution = 'written_off' and still_detected
       and ($2::bigint = 0 or abs(coalesce(impact_minor, 0)) >= $2::bigint) returning id`,
    [projectId, threshold.toString()],
  );
  for (const r of reopened) await audit(tx, orgId, actor, 'discrepancy.reopened', r.id, { previous: 'below_materiality', threshold: threshold.toString() });
  if (!p.auto_accept_small || threshold === 0n) return { accepted: 0, proposed: 0, reopened: reopened.length };
  // A finding qualifies when it, and its cause's open total, are both below the threshold.
  const candidates = await tx.query<{ id: string; impact_minor: string | number }>(
    `with open as (
       select id, group_id, impact_minor, confidence, pending, status, rule_declined from discrepancies
       where project_id = $1 and ${ACTIVE_STATUS_SQL} and still_detected and impact_minor is not null and impact_minor <> 0),
     totals as (select group_id, sum(abs(impact_minor)) as total from open where group_id is not null group by group_id)
     select o.id, o.impact_minor from open o left join totals t on t.group_id = o.group_id
     where o.confidence = 'confirmed' and o.status = 'open' and not o.rule_declined and o.pending is null
       and abs(o.impact_minor) < $2::bigint and coalesce(t.total, abs(o.impact_minor)) < $2::bigint
     order by o.id`,
    [projectId, threshold.toString()],
  );
  if (candidates.length === 0) return { accepted: 0, proposed: 0, reopened: reopened.length };
  const ids = candidates.map((c) => c.id);
  const [run] = await tx.query<{ currency: string; minor_unit_digits: number }>('select currency, minor_unit_digits from runs where project_id = $1 order by uploaded_at desc limit 1', [projectId]);
  const note = ruleNote(`${formatMinor(threshold, run?.minor_unit_digits ?? 2)} ${(run?.currency ?? '').toUpperCase()}`.trim());
  const detail = { threshold: threshold.toString(), count: ids.length, ids: ids.slice(0, 200) };
  if (await requiresSecondApproval(tx)) {
    await tx.query(
      `update discrepancies set pending = jsonb_build_object('status', 'resolved', 'resolution', 'written_off', 'note', $3::text, 'recovered_minor', null, 'reference', null,
         'impact_minor', impact_minor::text, 'rule', 'materiality'), pending_by = null, pending_at = now()
       where project_id = $1 and id = any($2::text[])`, [projectId, ids, note]);
    await audit(tx, orgId, actor, 'discrepancy.rule_proposed', projectId, { ...detail, rule: 'materiality' });
    return { accepted: 0, proposed: ids.length, reopened: reopened.length };
  }
  await tx.query(
    `update discrepancies set status = 'resolved', resolution = 'written_off', status_note = $3, status_by = null, status_at = now(), recovered_minor = null, recovered_ref = null,
       accepted_by_rule = true, approved_by = null, approved_at = null
     where project_id = $1 and id = any($2::text[])`, [projectId, ids, note]);
  await audit(tx, orgId, actor, 'discrepancy.rule_accepted', projectId, { ...detail, rule: 'materiality' });
  return { accepted: ids.length, proposed: 0, reopened: reopened.length };
}
