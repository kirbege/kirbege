/**
 * Control coverage across projects (roadmap B15): for each project, which links of the billing chain its latest run
 * checked, and in how many of its recent runs each link was checked. Counts only, as in core's coverage.ts: a link
 * is checked, checked in part, or not checked, and nothing is averaged into a percentage.
 */
import type { Coverage, CoverageKey } from '@kirbege/core';
import type { Tx } from './db.js';

export const COVERAGE_KEYS: CoverageKey[] = ['sent', 'counted', 'invoiced', 'close'];
/** How far back "recent runs" go. */
export const COVERAGE_DAYS = 90;

export interface ProjectCoverage {
  id: string; name: string; slug: string;
  latest: { runId: string; uploadedAt: Date; provider: string | null; unit: string | null; sample: boolean; coverage: Coverage | null } | null;
  /** Runs in the window that recorded coverage, and per link how many checked it fully and in part. */
  recent: { runs: number; checked: Record<CoverageKey, number>; partial: Record<CoverageKey, number> };
}

const zero = (): Record<CoverageKey, number> => ({ sent: 0, counted: 0, invoiced: 0, close: 0 });

export async function coverageByProject(tx: Tx, now: Date): Promise<ProjectCoverage[]> {
  const projects = await tx.query<{ id: string; name: string; slug: string }>('select id, name, slug from projects order by created_at');
  const runs = await tx.query<{ id: string; project_id: string; uploaded_at: Date; provider: string | null; unit: string | null; sample: boolean; coverage: Coverage | null }>(
    `select id, project_id, uploaded_at, close->>'provider' as provider, unit, sample, coverage from runs
     where uploaded_at > $1::timestamptz - make_interval(days => $2) order by uploaded_at desc limit 20000`, [now, COVERAGE_DAYS]);
  const latestAny = await tx.query<{ id: string; project_id: string; uploaded_at: Date; provider: string | null; unit: string | null; sample: boolean; coverage: Coverage | null }>(
    `select distinct on (project_id) id, project_id, uploaded_at, close->>'provider' as provider, unit, sample, coverage from runs order by project_id, uploaded_at desc`);
  return projects.map((p) => {
    const l = latestAny.find((r) => r.project_id === p.id);
    const recent = { runs: 0, checked: zero(), partial: zero() };
    for (const r of runs) {
      if (r.project_id !== p.id || !r.coverage) continue;
      recent.runs++;
      for (const k of r.coverage.checks) {
        if (k.state === 'checked') recent.checked[k.key]++;
        else if (k.state === 'partial') recent.partial[k.key]++;
      }
    }
    return { ...p, latest: l ? { runId: l.id, uploadedAt: l.uploaded_at, provider: l.provider, unit: l.unit, sample: l.sample, coverage: l.coverage } : null, recent };
  });
}
