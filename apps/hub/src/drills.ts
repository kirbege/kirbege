/**
 * Drills of usage reporting kept in the hub (migration 040): the scorecard `kirbege drill --upload` sends, so a
 * team can show its reporting was tested through the same failures release by release. Only verdicts and totals are
 * stored: core's parseDrillScorecard drops every field it does not know, so no customer identifier, event or
 * recording reaches the table. Never changed afterwards.
 */
import { drillRegressions, drillVerdict, parseDrillScorecard, type DrillScorecard } from '@kirbege/core';
import type { Tx } from './db.js';
import { sha256, uuid } from './crypto.js';
import { audit, canonicalJson, HubError, type Actor } from './orgs.js';

/** A scorecard is a few kilobytes; this is far above any real one. */
export const MAX_DRILL_BYTES = 256 * 1024;
/** How far ahead of the hub's clock a drill may say it finished (a CI runner's clock, not a mistake in the year). */
const MAX_AHEAD_MS = 24 * 3600 * 1000;

export interface DrillRow {
  id: string; period_start: Date; period_end: Date; provider: string | null; commit_sha: string | null; ref_name: string | null;
  scenarios: number; differing: number; not_run: number; ledger_differs: boolean | null; generated_at: Date; uploaded_at: Date; cli_version: string | null;
}

const COLUMNS = 'id, period_start, period_end, provider, commit_sha, ref_name, scenarios, differing, not_run, ledger_differs, generated_at, uploaded_at, cli_version';

/**
 * The drill before this one: the latest earlier drill of the project on the same branch or tag, or, when this one
 * names none, the latest earlier one of any. What "got worse" is measured against.
 */
export async function previousDrill(tx: Tx, projectId: string, d: { id: string; generated_at: Date | string; ref_name: string | null }): Promise<(DrillRow & { scorecard: DrillScorecard }) | null> {
  return (await tx.query<DrillRow & { scorecard: DrillScorecard }>(
    `select ${COLUMNS}, scorecard from drill_runs where project_id = $1 and id <> $2 and generated_at < $3 and ($4::text is null or ref_name = $4)
     order by generated_at desc, uploaded_at desc limit 1`, [projectId, d.id, d.generated_at, d.ref_name]))[0] ?? null;
}

/**
 * Stores a scorecard for a project. Sending the same one again (a retried upload) keeps the first. `regressions`
 * lists what got worse since the previous drill (core drillRegressions): scenarios that billed the same as their
 * baseline and no longer do.
 */
export async function storeDrill(tx: Tx, orgId: string, projectId: string, actor: Actor, body: unknown, opts: { now: Date; cliVersion?: string }): Promise<{ id: string; duplicate: boolean; regressions: string[]; ref: string | null }> {
  let card: DrillScorecard;
  try {
    card = parseDrillScorecard(body);
  } catch (err) {
    throw new HubError((err as Error).message);
  }
  if (Date.parse(card.generatedAt) > opts.now.getTime() + MAX_AHEAD_MS) throw new HubError('Not a drill scorecard: generatedAt is in the future');
  const hash = sha256(canonicalJson(card));
  const [existing] = await tx.query<{ id: string }>('select id from drill_runs where project_id = $1 and content_sha256 = $2', [projectId, hash]);
  if (existing) return { id: existing.id, duplicate: true, regressions: [], ref: card.ref ?? null };
  const v = drillVerdict(card);
  const id = uuid();
  await tx.query(
    `insert into drill_runs (id, org_id, project_id, period_start, period_end, provider, commit_sha, ref_name, scenarios, differing, not_run, ledger_differs, scorecard, content_sha256, cli_version, generated_at, uploaded_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17)`,
    [id, orgId, projectId, card.periodStart, card.periodEnd, card.provider ?? null, card.commit ?? null, card.ref ?? null, v.compared, v.differs, v.notRun,
      card.ledger ? v.ledgerDiffers : null, JSON.stringify(card), hash, opts.cliVersion && /^[0-9A-Za-z.+-]{1,40}$/.test(opts.cliVersion) ? opts.cliVersion : null, card.generatedAt, opts.now],
  );
  await audit(tx, orgId, actor, 'drill.uploaded', id, { period: `${card.periodStart}/${card.periodEnd}`, scenarios: v.compared, differing: v.differs, not_run: v.notRun, ...(card.commit ? { commit: card.commit } : {}) });
  const before = await previousDrill(tx, projectId, { id, generated_at: card.generatedAt, ref_name: card.ref ?? null });
  return { id, duplicate: false, regressions: before ? drillRegressions(before.scorecard, card) : [], ref: card.ref ?? null };
}

export async function listDrills(tx: Tx, projectId: string, limit = 100): Promise<DrillRow[]> {
  return tx.query<DrillRow>(`select ${COLUMNS} from drill_runs where project_id = $1 order by generated_at desc, uploaded_at desc limit $2`, [projectId, limit]);
}

export async function getDrill(tx: Tx, projectId: string, id: string): Promise<(DrillRow & { scorecard: DrillScorecard }) | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return null;
  return (await tx.query<DrillRow & { scorecard: DrillScorecard }>(`select ${COLUMNS}, scorecard from drill_runs where project_id = $1 and id = $2`, [projectId, id]))[0] ?? null;
}

/** The line a list shows for a drill. */
export function drillRowVerdict(r: Pick<DrillRow, 'scenarios' | 'differing' | 'not_run'>): string {
  if (r.scenarios === 0) return r.not_run ? 'The baseline did not run' : 'Baseline only';
  if (r.differing === 0 && r.not_run === 0) return `All ${r.scenarios} scenarios billed the same as the baseline`;
  return `${r.differing} of ${r.scenarios} ${r.differing === 1 ? 'scenario differs' : 'scenarios differ'} from the baseline${r.not_run ? `, ${r.not_run} not run` : ''}`;
}
