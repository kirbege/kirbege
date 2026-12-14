/**
 * Working findings through the dashboard: statuses, assignment (with its email), comments (with follower emails)
 * and redaction, bulk decisions, and decisions that wait for a second person. The API must agree with every page.
 * The example upload has four findings: +100.00, +200.00 and −120.00 confirmed, −180.00 potential.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { uid } from '../../lib/env.js';
import { assureUpload, findings, HubBrowser, sql, type Finding, type Org } from '../../lib/hub.js';
import { waitForEmail } from '../../lib/stubs.js';

const id = uid();
const owner = new HubBrowser();
const member = new HubBrowser();
const viewer = new HubBrowser();
const memberEmail = `member-${id}@workflow.it.test`;
let org: Org;
let list: Finding[];
const byImpact = (n: number) => list.find((f) => Number(f.impactMinor) === n)!;

beforeAll(async () => {
  await owner.signIn(`owner-${id}@workflow.it.test`);
  org = await owner.setUp(`Workflow ${id}`);
  expect((await assureUpload(org.token)).code).toBe(0);
  await owner.post(`${org.settings}/members`, { email: memberEmail, role: 'member' });
  await owner.post(`${org.settings}/members`, { email: `viewer-${id}@workflow.it.test`, role: 'viewer' });
  await member.signIn(memberEmail);
  await viewer.signIn(`viewer-${id}@workflow.it.test`);
  list = await findings(org.token);
});

describe('statuses', () => {
  it('the example produced the four findings, confirmed and potential kept apart', () => {
    expect(list.map((f) => [f.confidence, Number(f.impactMinor)]).sort()).toEqual([['confirmed', -12000], ['confirmed', 10000], ['confirmed', 20000], ['potential', -18000]].sort());
  });

  it('moves through the workflow; a recovery needs how it was recovered; the API sees each step', async () => {
    const f = byImpact(10000);
    const at = `${org.projectPath}/discrepancies/${f.id}`;
    expect((await member.post(`${at}/status`, { status: 'acknowledged', note: 'mine' })).status).toBe(303);
    expect((await member.post(`${at}/status`, { status: 'investigating', note: '' })).status).toBe(303);
    expect((await findings(org.token)).find((x) => x.id === f.id)).toMatchObject({ status: 'investigating', workflow: 'investigating' });
    expect((await member.post(`${at}/status`, { status: 'recovered', note: '' })).status).toBe(400);
    expect((await member.post(`${at}/status`, { status: 'recovered', resolution: 'invoiced', note: 'billed by hand', reference: 'ii_it_1', recovered: '100.00' })).status).toBe(303);
    expect((await findings(org.token)).find((x) => x.id === f.id)).toMatchObject({ status: 'resolved', workflow: 'recovered' });
  });

  it('a viewer reads findings but cannot change them', async () => {
    const f = byImpact(20000);
    expect((await viewer.get(`${org.projectPath}/discrepancies/${f.id}`)).status).toBe(200);
    expect((await viewer.post(`${org.projectPath}/discrepancies/${f.id}/status`, { status: 'acknowledged', note: '' })).status).toBe(403);
  });
});

describe('assignment and comments', () => {
  it('assigning emails the assignee a link to the finding', async () => {
    const f = byImpact(20000);
    const memberId = (await sql<{ id: string }>('hub_main', 'select id from users where email = $1', [memberEmail]))[0]!.id;
    expect((await owner.post(`${org.projectPath}/discrepancies/${f.id}/assign`, { assignee: memberId })).status).toBe(303);
    const mail = await waitForEmail(memberEmail, (m) => m.subject.includes('assigned you a billing issue'));
    expect(mail.text).toContain(`/discrepancies/${f.id}`);
  });

  it('a comment notifies followers without its text; an admin redacts it and the text is gone everywhere', async () => {
    const f = byImpact(20000);
    const at = `${org.projectPath}/discrepancies/${f.id}`;
    const secret = `call ${id} on +1 555 0100`;
    expect((await owner.post(`${at}/comments`, { body: secret })).status).toBe(303);
    const mail = await waitForEmail(memberEmail, (m) => m.subject.includes('commented on a billing issue'));
    expect(mail.text).not.toContain(secret);
    const page = await member.get(at);
    expect(page.text).toContain(secret);
    // Members cannot redact; admins and owners can.
    const commentId = (await sql<{ id: string }>('hub_main', 'select id from finding_comments where discrepancy_id = $1 and org_id = $2', [f.id, org.orgId]))[0]!.id;
    expect((await member.post(`${at}/comments/${commentId}/redact`)).status).toBe(403);
    expect((await owner.post(`${at}/comments/${commentId}/redact`)).status).toBe(303);
    expect((await member.get(at)).text).not.toContain(secret);
    expect(JSON.stringify(await sql('hub_main', 'select * from finding_comments where org_id = $1', [org.orgId]))).not.toContain(secret);
  });
});

describe('bulk decisions and second approval', () => {
  it('a bulk decision applies to every finding ticked', async () => {
    const [a, b] = [byImpact(-12000), byImpact(-18000)];
    expect((await member.post(`${org.projectPath}/discrepancies/bulk`, { id: [a.id, b.id], status: 'acknowledged', note: 'batch' })).status).toBe(303);
    const now = await findings(org.token);
    expect([a, b].map((x) => now.find((y) => y.id === x.id)!.status)).toEqual(['acknowledged', 'acknowledged']);
  });

  it('with second approval on, a settling decision waits; the proposer cannot approve it; another member can', async () => {
    expect((await owner.post(`${org.settings}/second-approval`, { on: '1' })).status).toBe(303);
    const f = byImpact(-12000);
    const at = `${org.projectPath}/discrepancies/${f.id}`;
    expect((await member.post(`${at}/status`, { status: 'false_positive', note: 'contract allows it' })).status).toBe(303);
    let now = (await findings(org.token)).find((x) => x.id === f.id)!;
    expect(now).toMatchObject({ status: 'acknowledged', awaitingApproval: 'false_positive' });
    expect((await member.post(`${at}/approve`, { note: '' })).status).toBeGreaterThanOrEqual(400);
    expect((await owner.post(`${at}/approve`, { note: 'checked' })).status).toBe(303);
    now = (await findings(org.token)).find((x) => x.id === f.id)!;
    expect(now).toMatchObject({ workflow: 'false_positive', awaitingApproval: null });
  });

  it('a rejected proposal leaves the finding as it was', async () => {
    const f = byImpact(-18000);
    const at = `${org.projectPath}/discrepancies/${f.id}`;
    await member.post(`${at}/status`, { status: 'accepted_risk', note: 'small' });
    expect((await findings(org.token)).find((x) => x.id === f.id)!.awaitingApproval).toBe('accepted_risk');
    expect((await owner.post(`${at}/reject`, { note: 'no' })).status).toBe(303);
    expect((await findings(org.token)).find((x) => x.id === f.id)).toMatchObject({ status: 'acknowledged', awaitingApproval: null });
  });

  it('every change is in the audit log', async () => {
    const actions = (await sql<{ action: string }>('hub_main', 'select action from audit_log where org_id = $1', [org.orgId])).map((r) => r.action);
    for (const a of ['discrepancy.status_changed', 'organization.second_approval_changed']) expect(actions).toContain(a);
  });
});
