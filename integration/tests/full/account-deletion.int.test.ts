/**
 * Deleting an account and an organization. An owner cannot delete their account until ownership moves; a deleted
 * person's email is in no table afterwards and their sessions end; deleting an organization takes its data and
 * tokens with it, and leaves other organizations alone.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { uid } from '../../lib/env.js';
import { api, assureUpload, findings, HubBrowser, sql, type Org } from '../../lib/hub.js';

const id = uid();
const owner = new HubBrowser();
const leaver = new HubBrowser();
const leaverEmail = `leaver-${id}@delete.it.test`;
let org: Org;

/** Rows in any table of the hub's database whose text mentions `needle`. */
async function tablesMentioning(needle: string): Promise<string[]> {
  const tables = await sql<{ t: string }>('hub_main', "select tablename as t from pg_tables where schemaname = 'public'");
  const hits: string[] = [];
  for (const { t } of tables) {
    const [r] = await sql<{ n: number }>('hub_main', `select count(*)::int as n from "${t}" x where x::text ilike $1`, [`%${needle}%`]);
    if (r!.n > 0) hits.push(t);
  }
  return hits;
}

beforeAll(async () => {
  await owner.signIn(`owner-${id}@delete.it.test`);
  org = await owner.setUp(`Delete ${id}`);
  expect((await assureUpload(org.token)).code).toBe(0);
  await owner.post(`${org.settings}/members`, { email: leaverEmail, role: 'admin' });
  await leaver.signIn(leaverEmail);
});

describe('account deletion', () => {
  it('the sole owner is refused, with the way out', async () => {
    const r = await owner.post('/account/delete', { confirm: `owner-${id}@delete.it.test` });
    expect(r.status).toBe(200);
    expect(r.text).toContain('Transfer ownership to another member');
    expect((await owner.get('/account')).status).toBe(200);
  });

  it('a typo in the email is refused', async () => {
    const r = await leaver.post('/account/delete', { confirm: 'someone-else@delete.it.test' });
    expect(r.text).toContain('Type your email address exactly');
  });

  it('deletes the account: sessions end, the email is in no table, their comments can go too', async () => {
    const [f] = await findings(org.token);
    await leaver.post(`${org.projectPath}/discrepancies/${f!.id}/comments`, { body: `note from ${id}` });
    await leaver.post(`${org.projectPath}/discrepancies/${f!.id}/assign`, { assignee: (await sql<{ id: string }>('hub_main', 'select id from users where email = $1', [leaverEmail]))[0]!.id });
    const cookie = leaver.cookie;
    const r = await leaver.post('/account/delete', { confirm: leaverEmail, remove_comments: '1' });
    expect(r.status).toBe(303);
    expect(r.location).toBe('/login?deleted=1');
    const stale = new HubBrowser();
    stale.cookie = cookie;
    expect((await stale.get('/account')).status).toBe(303);
    expect(await tablesMentioning(leaverEmail)).toEqual([]);
    expect(await tablesMentioning(`note from ${id}`)).toEqual([]);
    // The organization goes on.
    expect((await owner.get(org.projectPath)).status).toBe(200);
  });

  it('after a transfer, a former owner can delete their account', async () => {
    const second = new HubBrowser();
    await second.signIn(`second-${id}@delete.it.test`);
    const o2 = await second.setUp(`Delete two ${id}`);
    await second.post(`${o2.settings}/members`, { email: `heir-${id}@delete.it.test`, role: 'admin' });
    await new HubBrowser().signIn(`heir-${id}@delete.it.test`);
    const heirId = (await sql<{ id: string }>('hub_main', 'select id from users where email = $1', [`heir-${id}@delete.it.test`]))[0]!.id;
    expect((await second.post(`${o2.settings}/transfer-ownership`, { user: heirId, confirm: o2.name })).status).toBe(303);
    expect((await second.post('/account/delete', { confirm: `second-${id}@delete.it.test` })).status).toBe(303);
    expect(await tablesMentioning(`second-${id}@delete.it.test`)).toEqual([]);
  });
});

describe('organization deletion', () => {
  it('needs the name typed; then its data and tokens are gone, and nothing of another organization', async () => {
    const keep = new HubBrowser();
    await keep.signIn(`keep-${id}@delete.it.test`);
    const kept = await keep.setUp(`Kept ${id}`);
    expect((await assureUpload(kept.token)).code).toBe(0);

    expect((await owner.post(`${org.settings}/delete`, { confirm: 'Not the name' })).status).toBe(400);
    expect((await owner.post(`${org.settings}/delete`, { confirm: org.name })).status).toBe(303);
    for (const t of ['discrepancies', 'runs', 'projects', 'api_tokens', 'audit_log', 'memberships', 'evidence_packs', 'finding_comments']) {
      const [r] = await sql<{ n: number }>('hub_main', `select count(*)::int as n from ${t} where org_id = $1`, [org.orgId]);
      expect(r!.n, t).toBe(0);
    }
    expect((await api(org.token, '/api/v1/discrepancies')).status).toBe(401);
    expect((await findings(kept.token)).length).toBe(4);
  });
});
