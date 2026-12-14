/** Chain coverage across projects (B15): the latest run's links per project and counts over recent runs. */
import { beforeAll, describe, expect, it } from 'vitest';
import { coverageByProject } from '../src/coverage.js';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ');

describe('chain coverage across projects', () => {
  it('counts each link over recent runs, from the coverage each run recorded', async () => {
    const owner = await new hub.Browser().signIn('owner@coverage.test');
    const org = await owner.setUp('Coverage Co');
    await hub.assure(org.token);
    await hub.assure(org.token, ['--fail-on', 'never']);
    const [p] = await hub.db.tenant(org.orgId, (tx) => coverageByProject(tx, new Date()));
    const runs = await hub.db.tenant(org.orgId, (tx) => tx.query<{ coverage: { checks: { key: string; state: string }[] } }>('select coverage from runs'));
    expect(p!.recent.runs).toBe(runs.length);
    for (const key of ['sent', 'counted', 'invoiced', 'close'] as const) {
      expect(p!.recent.checked[key], key).toBe(runs.filter((r) => r.coverage.checks.some((k) => k.key === key && k.state === 'checked')).length);
      expect(p!.recent.partial[key], key).toBe(runs.filter((r) => r.coverage.checks.some((k) => k.key === key && k.state === 'partial')).length);
    }
    expect(p!.latest!.provider).toBe('stripe');

    const page = text((await owner.get(`/o/${org.orgId}/coverage`)).text);
    const c = p!.latest!.coverage!;
    expect(page).toContain(`Latest reconciliations, all projects: ${c.checked} of ${c.of} links checked`);
    expect(page).toContain(`${p!.recent.checked.invoiced} of ${p!.recent.runs} reconciliations`);
    expect(text((await owner.get(`${org.base}/reports`)).text)).toContain('Coverage across all projects');
  });

  it('a project without runs says so; a viewer can read the page; another organization cannot', async () => {
    const owner = await new hub.Browser().signIn('owner2@coverage.test');
    const org = await owner.setUp('Empty Coverage Co');
    expect(text((await owner.get(`/o/${org.orgId}/coverage`)).text)).toContain('No reconciliations yet.');
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'viewer@coverage.test', role: 'viewer' });
    expect((await (await new hub.Browser().signIn('viewer@coverage.test')).get(`/o/${org.orgId}/coverage`)).res.status).toBe(200);
    expect((await (await new hub.Browser().signIn('owner@coverage.test')).get(`/o/${org.orgId}/coverage`)).res.status).toBe(404);
  });
});
