/**
 * Organizations, members and roles, ownership transfer, projects and API tokens, and isolation between
 * organizations: another organization's page, export, change or API object is "not found", never "forbidden".
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { uid } from '../../lib/env.js';
import { api, assureUpload, findings, HubBrowser, setPlan, sql, type Org } from '../../lib/hub.js';
import { waitForEmail } from '../../lib/stubs.js';

const id = uid();
const owner = new HubBrowser();
const admin = new HubBrowser();
const member = new HubBrowser();
const viewer = new HubBrowser();
const auditor = new HubBrowser();
const outsider = new HubBrowser();
const email = (who: string) => `${who}-${id}@roles.it.test`;
let org: Org;
let other: Org;
const userId = async (who: string) => (await sql<{ id: string }>('hub_main', 'select id from users where email = $1', [email(who)]))[0]!.id;

beforeAll(async () => {
  await owner.signIn(email('owner'));
  org = await owner.setUp(`Roles ${id}`);
  expect((await assureUpload(org.token)).code).toBe(0);
  // A trial allows three members and one project: the fourth member is refused until the plan grows.
  for (const who of ['admin', 'member'] as const) expect((await owner.post(`${org.settings}/members`, { email: email(who), role: who })).status).toBe(303);
  expect((await owner.post(`${org.settings}/members`, { email: email('viewer'), role: 'viewer' })).status).toBe(403);
  await setPlan(org.orgId, 'business');
  for (const [who, role] of [['viewer', 'viewer'], ['auditor', 'auditor']] as const) {
    expect((await owner.post(`${org.settings}/members`, { email: email(who), role })).status).toBe(303);
  }
  await Promise.all([admin.signIn(email('admin')), member.signIn(email('member')), viewer.signIn(email('viewer')), auditor.signIn(email('auditor')), outsider.signIn(email('outsider'))]);
  other = await outsider.setUp(`Outsider ${id}`);
  expect((await assureUpload(other.token)).code).toBe(0);
});

describe('members and roles', () => {
  it('a new member is told by email and sees the organization after signing in', async () => {
    const mail = await waitForEmail(email('member'), (m) => m.subject.startsWith('You were added to'));
    expect(mail.subject).toContain(`Roles ${id}`);
    expect((await member.get(org.projectPath)).status).toBe(200);
  });

  it('each role gets what it should', async () => {
    const [f] = await findings(org.token);
    const status = (b: HubBrowser) => b.post(`${org.projectPath}/discrepancies/${f!.id}/status`, { status: 'acknowledged', note: '' });
    expect((await status(member)).status).toBe(303);
    expect((await status(viewer)).status).toBe(403);
    // Settings changes need an admin.
    expect((await member.post(`${org.settings}/projects`, { name: 'Not allowed' })).status).toBe(403);
    expect((await admin.post(`${org.settings}/projects`, { name: `Second ${id}` })).status).toBe(303);
    // The audit log is for owners, admins and auditors.
    expect((await auditor.get(`/o/${org.orgId}/audit`)).status).toBe(200);
    expect((await member.get(`/o/${org.orgId}/audit`)).status).toBe(403);
    // Only the owner deletes or exports the organization.
    expect((await admin.post(`${org.settings}/delete`, { confirm: org.name })).status).toBe(403);
  });

  it('an admin changes a role; removing a member takes their access away at once', async () => {
    expect((await owner.post(`${org.settings}/members/${await userId('viewer')}`, { role: 'member' })).status).toBe(303);
    const [f] = await findings(org.token);
    expect((await viewer.post(`${org.projectPath}/discrepancies/${f!.id}/status`, { status: 'investigating', note: '' })).status).toBe(303);
    expect((await owner.post(`${org.settings}/members/${await userId('viewer')}`, { remove: '1' })).status).toBe(303);
    expect((await viewer.get(org.projectPath)).status).toBe(404);
  });

  it('ownership moves only by transfer, with the name typed; the old owner becomes an admin', async () => {
    const adminId = await userId('admin');
    expect((await owner.post(`${org.settings}/transfer-ownership`, { user: adminId, confirm: 'wrong name' })).status).toBe(400);
    expect((await owner.post(`${org.settings}/transfer-ownership`, { user: adminId, confirm: org.name })).status).toBe(303);
    const roles = await sql<{ email: string; role: string }>('hub_main', 'select u.email, m.role from memberships m join users u on u.id = m.user_id where m.org_id = $1 order by u.email', [org.orgId]);
    expect(roles.filter((r) => r.role === 'owner').map((r) => r.email)).toEqual([email('admin')]);
    expect(roles.find((r) => r.email === email('owner'))!.role).toBe('admin');
    // The new owner can now export; the old one cannot.
    expect((await admin.get(`${org.settings}/export`)).status).toBe(200);
    expect((await owner.get(`${org.settings}/export`)).status).toBe(403);
  });
});

describe('projects and API tokens', () => {
  it('a token reads only its own project; a revoked token is refused', async () => {
    const [p2] = await sql<{ id: string }>('hub_main', "select id from projects where org_id = $1 and name like 'Second%'", [org.orgId]);
    const made = await admin.post(`${org.settings}/tokens`, { project: p2!.id, name: 'second', scope: 'write' });
    const token2 = /(kbk_[0-9A-Za-z]{43})/.exec(made.text)![1]!;
    expect(await findings(token2)).toEqual([]);
    const [tok] = await sql<{ id: string }>('hub_main', "select id from api_tokens where org_id = $1 and name = 'second'", [org.orgId]);
    expect((await admin.post(`${org.settings}/tokens/${tok!.id}/revoke`)).status).toBe(303);
    expect((await api(token2, '/api/v1/discrepancies')).status).toBe(401);
    // The token is shown once and stored only as a hash.
    const stored = JSON.stringify(await sql('hub_main', 'select * from api_tokens where org_id = $1', [org.orgId]));
    expect(stored).not.toContain(token2);
    expect((await admin.get(`${org.settings}/access`)).text).not.toContain(token2);
  });
});

describe('isolation between organizations', () => {
  it('every page, export and change of another organization is not found', async () => {
    const [f] = await findings(other.token);
    const p = other.projectPath;
    const o = `/o/${other.orgId}`;
    const [proj] = await sql<{ id: string }>('hub_main', 'select id from projects where org_id = $1', [other.orgId]);
    const gets = [o, p, `${p}/discrepancies`, `${p}/discrepancies/${f!.id}`, `${p}/discrepancies.csv`, `${p}/charges.csv`, `${p}/runs`, `${p}/customers`, `${p}/close`, `${p}/reports`, `${p}/connect`,
      `${o}/settings`, `${o}/settings/members`, `${o}/settings/access`, `${o}/settings/alerts`, `${o}/settings/rules`, `${o}/settings/scan`, `${o}/settings/data`, `${o}/audit`, `${o}/audit.csv`, `${o}/coverage`, `${o}/settings/export`];
    for (const g of gets) expect((await owner.get(g)).status, `GET ${g}`).toBe(404);
    const posts: [string, Record<string, string>][] = [
      [`${p}/discrepancies/${f!.id}/status`, { status: 'acknowledged', note: '' }], [`${p}/discrepancies/${f!.id}/comments`, { body: 'x' }],
      [`${p}/discrepancies/${f!.id}/assign`, { assignee: '' }], [`${p}/close/sign-off`, { period: '2026-01-01T00:00:00.000Z/2026-02-01T00:00:00.000Z', note: 'x' }],
      [`${o}/settings/members`, { email: 'x@x.test', role: 'admin' }], [`${o}/settings/tokens`, { project: proj!.id, name: 'x' }],
      [`${o}/settings/projects/${proj!.id}/materiality`, { amount: '1' }], [`${o}/settings/delete`, { confirm: other.name }], [`${o}/settings/retention`, { days: '30' }],
      [`${o}/settings/channels/test`, {}], [`${p}/connect/token`, { name: 'x' }],
    ];
    for (const [path, form] of posts) expect((await owner.post(path, form)).status, `POST ${path}`).toBe(404);
    // Nothing changed over there.
    expect((await findings(other.token)).find((x) => x.id === f!.id)!.status).toBe('open');
  });

  it("one organization's API token cannot read another's objects", async () => {
    // Finding ids come from the finding itself, so the same example data gives the same ids in both organizations:
    // asking for one returns the caller's own finding with that id, never the other organization's.
    const [f] = await findings(other.token);
    await outsider.post(`${other.projectPath}/discrepancies/${f!.id}/status`, { status: 'investigating', note: `outsider note ${id}` });
    const r = await api(org.token, `/api/v1/discrepancies/${f!.id}`);
    expect(r.text).not.toContain(`outsider note ${id}`);
    if (r.status === 200) expect((await findings(org.token)).map((x) => x.id)).toContain(f!.id);
    else expect(r.status).toBe(404);
    const [run] = (await api(other.token, '/api/v1/runs')).json.data as { id: string }[];
    expect((await api(org.token, `/api/v1/runs/${run!.id}`)).status).toBe(404);
  });
});
