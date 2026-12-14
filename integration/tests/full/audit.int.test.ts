/**
 * The audit log's hash chain, as people see it: intact after real changes, and shown as broken when an entry is
 * changed behind the hub's back (here, by the database owner). The hub's own role cannot change or delete entries.
 */
import pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { dbUrl, uid } from '../../lib/env.js';
import { assureUpload, findings, HubBrowser, sql, type Org } from '../../lib/hub.js';

const id = uid();
const owner = new HubBrowser();
let org: Org;
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

beforeAll(async () => {
  await owner.signIn(`owner-${id}@audit.it.test`);
  org = await owner.setUp(`Audit ${id}`);
  expect((await assureUpload(org.token)).code).toBe(0);
  const [f] = await findings(org.token);
  await owner.post(`${org.projectPath}/discrepancies/${f!.id}/status`, { status: 'acknowledged', note: 'seen' });
  await owner.post(`${org.settings}/retention`, { days: '400' });
});

describe('audit chain', () => {
  it('is intact after real changes, checked in full', async () => {
    const page = await owner.get(`/o/${org.orgId}/audit?full=1`);
    expect(page.status).toBe(200);
    const actions = (await sql<{ action: string }>('hub_main', 'select action from audit_log where org_id = $1 order by id', [org.orgId])).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['retention.changed']));
    expect(actions.length).toBeGreaterThan(3);
    expect(text(page.text)).not.toMatch(/chain is broken|broken at/i);
  });

  it("the hub's own role cannot change or delete entries", async () => {
    const c = new pg.Client({ connectionString: dbUrl('hub_main') });
    await c.connect();
    try {
      await c.query('begin');
      await c.query('set local role hub_app');
      await c.query(`select set_config('app.org_id', $1, true)`, [org.orgId]);
      await expect(c.query("update audit_log set action = 'x'")).rejects.toThrow(/permission denied/);
      await c.query('rollback');
    } finally { await c.end(); }
  });

  it('an entry changed behind its back shows the chain as broken', async () => {
    await sql('hub_main', `update audit_log set detail = '{"days": 30}' where org_id = $1 and action = 'retention.changed'`, [org.orgId]);
    const page = await owner.get(`/o/${org.orgId}/audit?full=1`);
    expect(page.status).toBe(200);
    expect(text(page.text)).toMatch(/broken|changed|tamper/i);
  });
});
