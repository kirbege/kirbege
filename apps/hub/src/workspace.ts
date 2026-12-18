/**
 * What the redesigned pages read beyond the findings themselves: whether the project's data is arriving (its
 * integrations' health), which open findings to act on first, what happened recently, and one finding's timeline.
 * Every function takes a tenant transaction; nothing here is estimated: each value is a stored fact or derived from one.
 */
import type { Tx } from './db.js';
import { AUDIT_ACTOR_ID, type DiscrepancyRow, type RunRow } from './queries.js';
import { ACTIVE_SQL as ACTIVE, withDigits } from './totals.js';

/** The project's own record of its data sources: cadence, last upload, failures, the hosted Stripe scan. */
export interface ProjectHealth {
  /** How often a run is expected (Settings → schedule), or null when no schedule was set. */
  expectedEveryHours: number | null;
  lastUploadAt: Date | null;
  /** The latest run, if any. */
  lastRun: Pick<RunRow, 'id' | 'period_start' | 'period_end' | 'uploaded_at' | 'sources' | 'coverage'> | null;
  /** Customers the latest reconciliation could not read or price in full (a scan sends one report for each currency). */
  partlyChecked: number;
  /** True when a schedule is set and no upload arrived within it (plus an hour's slack). */
  overdue: boolean;
  /** Runs the CLI reported as failed since the last successful upload (or ever, with no upload). */
  failures: { count: number; latest: { at: Date; message: string } | null };
  /** The hosted Stripe scan, when this project uses it. */
  scan: { connected: boolean; mode: 'live' | 'test' | null; keyHint: string | null; lastScanAt: Date | null; lastError: string | null; /** What the last one, which worked, did not read. */ note: string | null; everyHours: number | null } | null;
  /** The overall state, worst first: what the overview and the navigation say about data arriving. */
  state: 'not_connected' | 'awaiting_first_run' | 'failing' | 'overdue' | 'healthy';
  /** API tokens that can upload (a project with one is set up, even before its first run). */
  uploadTokens: number;
}

export async function projectHealth(tx: Tx, projectId: string, now: Date): Promise<ProjectHealth> {
  const [p] = await tx.query<{
    expected_every_hours: number | null; last_upload_at: Date | null; stripe_key_hint: string | null; stripe_key_encrypted: string | null; stripe_refresh_encrypted: string | null;
    stripe_livemode: boolean | null; last_scan_at: Date | null; last_scan_error: string | null; last_scan_note: string | null; scan_every_hours: number | null;
  }>(
    `select expected_every_hours, last_upload_at, stripe_key_hint, stripe_key_encrypted, stripe_refresh_encrypted, stripe_livemode, last_scan_at, last_scan_error, last_scan_note, scan_every_hours
     from projects where id = $1`, [projectId]);
  const [lastRun] = await tx.query<ProjectHealth['lastRun'] & object>('select id, period_start, period_end, uploaded_at, sources, coverage from runs where project_id = $1 order by uploaded_at desc limit 1', [projectId]);
  const [partly] = await tx.query<{ n: number }>(
    `select coalesce(sum(r.partly_checked), 0)::int as n from runs r
     where r.project_id = $1 and (r.generated_at, r.plan) = (select generated_at, plan from runs where project_id = $1 order by uploaded_at desc limit 1)`, [projectId]);
  const since = lastRun ? new Date(lastRun.uploaded_at) : new Date(0);
  const [f] = await tx.query<{ n: number; at: Date | null; message: string | null }>(
    `select count(*)::int as n, max(reported_at) as at,
       (select message from run_failures where project_id = $1 and reported_at > $2 order by reported_at desc limit 1) as message
     from run_failures where project_id = $1 and reported_at > $2`, [projectId, since]);
  // Ways this project can upload: tokens people made, and CI trust rules (a job then uploads with no stored token).
  // The 30-minute tokens handed to CI jobs are not counted: they outlive their use until the daily purge, and one
  // from a job that failed would read as a connection.
  const [{ n: uploadTokens }] = await tx.query<{ n: number }>(
    `select (select count(*) from api_tokens where project_id = $1 and revoked_at is null and scope = 'write' and ci_rule_id is null)::int
          + (select count(*) from ci_trust_rules where project_id = $1 and scope = 'write')::int as n`, [projectId]) as [{ n: number }];
  const connected = Boolean(p?.stripe_refresh_encrypted || p?.stripe_key_encrypted);
  const scan = connected || p?.last_scan_at ? {
    connected, mode: p?.stripe_refresh_encrypted ? (p.stripe_livemode ? 'live' as const : 'test' as const) : p?.stripe_key_encrypted ? 'test' as const : null,
    keyHint: p?.stripe_key_hint ?? null, lastScanAt: p?.last_scan_at ?? null, lastError: p?.last_scan_error ?? null, note: p?.last_scan_note ?? null, everyHours: p?.scan_every_hours ?? null,
  } : null;
  const expected = p?.expected_every_hours ?? null;
  const last = p?.last_upload_at ? new Date(p.last_upload_at) : lastRun ? new Date(lastRun.uploaded_at) : null;
  const overdue = expected !== null && last !== null && now.getTime() - last.getTime() > (expected + 1) * 3_600_000;
  const failing = (f?.n ?? 0) > 0 || Boolean(scan?.lastError);
  const state: ProjectHealth['state'] = !lastRun
    ? (uploadTokens > 0 || connected ? (failing ? 'failing' : 'awaiting_first_run') : 'not_connected')
    : failing ? 'failing' : overdue ? 'overdue' : 'healthy';
  return {
    expectedEveryHours: expected, lastUploadAt: last, lastRun: lastRun ?? null, partlyChecked: partly?.n ?? 0, overdue,
    failures: { count: f?.n ?? 0, latest: f?.at && f.message ? { at: f.at, message: f.message } : null },
    scan, state, uploadTokens,
  };
}

/**
 * Open findings to act on first: those that can still be fixed before their invoice closes (soonest deadline first),
 * then confirmed money (largest first), then the rest. The same order a person would work in.
 */
export async function priorityIssues(tx: Tx, projectId: string, now: Date, limit = 6): Promise<DiscrepancyRow[]> {
  // Read without its currency's decimals, a finding's amount was shown as " USD", with no figure.
  return withDigits(tx, projectId, await tx.query<Omit<DiscrepancyRow, 'digits'>>(
    `select d.*, u.email as assignee_email from discrepancies d left join users u on u.id = d.assignee_id
     where d.project_id = $1 and ${ACTIVE} and coalesce(amount_minor, 0) <> 0
     order by (recovery_action in ('resend', 'cancel') and recovery_deadline > $2) desc nulls last, recovery_deadline asc nulls last,
       (confidence = 'confirmed') desc, abs(amount_minor) desc, d.id
     limit $3`,
    [projectId, now, limit],
  ));
}

/** Counts for the navigation: open findings, and those that can still be fixed before their invoice closes. */
export async function issueCounts(tx: Tx, projectId: string, now: Date): Promise<{ open: number; beforeClose: number }> {
  const [r] = await tx.query<{ open: number; before: number }>(
    `select count(*)::int as open,
       count(*) filter (where confidence = 'confirmed' and recovery_action in ('resend', 'cancel') and recovery_deadline > $2 and coalesce(amount_minor, 0) <> 0)::int as before
     from discrepancies where project_id = $1 and ${ACTIVE}`, [projectId, now]);
  return { open: r?.open ?? 0, beforeClose: r?.before ?? 0 };
}

export interface ActivityRow { action: string; target: string | null; detail: Record<string, unknown>; at: Date; actor_type: string; email: string | null; title: string | null }

/** What happened in this project lately: uploads, failures, decisions, comments, connections. */
export async function recentActivity(tx: Tx, projectId: string, limit = 8): Promise<ActivityRow[]> {
  return tx.query<ActivityRow>(
    `select a.action, a.target, a.detail, a.at, a.actor_type, u.email, d.title
     from audit_log a
       left join users u on u.id = ${AUDIT_ACTOR_ID}
       left join discrepancies d on d.project_id = $1 and d.id = a.target
     where (a.target = $1::text
        or a.target in (select id::text from runs where project_id = $1)
        or a.target in (select id::text from run_failures where project_id = $1)
        or d.id is not null)
       and a.action not in ('evidence.viewed', 'evidence.downloaded')
     order by a.id desc limit $2`,
    [projectId, limit],
  );
}

/** One finding's decisions, assignments and comments, oldest first (its detections come from run_findings). */
export async function issueEvents(tx: Tx, id: string): Promise<ActivityRow[]> {
  return tx.query<ActivityRow>(
    `select a.action, a.target, a.detail, a.at, a.actor_type, u.email, null as title
     from audit_log a left join users u on u.id = ${AUDIT_ACTOR_ID}
     where a.target = $1 and a.action like 'discrepancy.%' order by a.id limit 200`, [id]);
}

export interface SinceLastRun {
  /** When the reconciliation before the latest one was uploaded, or null when the latest is the first. */
  previousAt: Date | null;
  /** Issues the latest reconciliation no longer found: last seen by the one before it for the same period. */
  gone: number;
}

/**
 * What changed between the latest reconciliation and the one before it: when that was, and how many issues it found
 * that are no longer detected. (How many are new is on the latest run itself: new_count.)
 */
export async function sinceLastRun(tx: Tx, projectId: string, latest: { id: string; uploaded_at: Date; period_start: Date; period_end: Date; currency: string }): Promise<SinceLastRun> {
  const [prev] = await tx.query<{ id: string; uploaded_at: Date }>(
    // In the same currency: a scan uploads a report for each, and those are one reconciliation.
    'select id, uploaded_at from runs where project_id = $1 and id <> $2 and uploaded_at <= $3 and lower(currency) = lower($4) order by uploaded_at desc, id desc limit 1',
    [projectId, latest.id, latest.uploaded_at, latest.currency]);
  if (!prev) return { previousAt: null, gone: 0 };
  // An issue is retired by a reconciliation of its own period, so the ones the latest retired were last seen by the
  // reconciliation before it for that period. That is not always the upload before it: a job that uploads the closing
  // period and then the current one alternates between two periods, and counting by upload order found none.
  const [g] = await tx.query<{ n: number }>(
    `select count(*)::int as n from discrepancies where project_id = $1 and not still_detected and last_run_id = (
       select id from runs where project_id = $1 and id <> $2 and period_start = $4 and period_end = $5 and uploaded_at <= $3 and lower(currency) = lower($6)
       order by uploaded_at desc, id desc limit 1)`,
    [projectId, latest.id, latest.uploaded_at, latest.period_start, latest.period_end, latest.currency]);
  return { previousAt: prev.uploaded_at, gone: g?.n ?? 0 };
}
