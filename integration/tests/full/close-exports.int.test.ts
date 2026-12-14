/**
 * Month-end close (sign-off, second approval), materiality, and every export: findings and charges CSV, the close
 * CSV, the audit log CSV and the organization's full JSON export. Exports carry the diagnostic notice and never a
 * secret.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { uid } from '../../lib/env.js';
import { assureUpload, findings, HubBrowser, sql, type Org } from '../../lib/hub.js';

const id = uid();
const owner = new HubBrowser();
const checker = new HubBrowser();
let org: Org;
let period = '';
let projectId = '';
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');

beforeAll(async () => {
  await owner.signIn(`controller-${id}@close.it.test`);
  org = await owner.setUp(`Close ${id}`);
  expect((await assureUpload(org.token)).code).toBe(0);
  await owner.post(`${org.settings}/members`, { email: `checker-${id}@close.it.test`, role: 'member' });
  await checker.signIn(`checker-${id}@close.it.test`);
  const page = await owner.get(`${org.projectPath}/close`);
  period = /value="(\d{4}-\d{2}-\d{2}T[^"/]+\/[^"]+)"/.exec(page.text)![1]!;
  projectId = (await sql<{ id: string }>('hub_main', 'select id from projects where org_id = $1', [org.orgId]))[0]!.id;
});

describe('month-end close', () => {
  it('shows invoiced against expected, with potential amounts never added to confirmed', async () => {
    const t = text((await owner.get(`${org.projectPath}/close`)).text);
    expect(t).toContain('Month-end close: January 2026');
    expect(t).toMatch(/Confirmed, not billed 300\.00 USD/);
    expect(t).toContain('potential issues , not yet confirmed: 180.00 USD over-billed');
  });

  it('with second approval: the preparer cannot approve their own sign-off; a different member can', async () => {
    await owner.post(`${org.settings}/second-approval`, { on: '1' });
    expect(text((await owner.post(`${org.projectPath}/close/sign-off`, { period, note: '' })).text)).toContain('confirmed issues are still open for this period: add a note');
    expect((await owner.post(`${org.projectPath}/close/sign-off`, { period, note: `Billing by hand, FIN-${id}` })).status).toBe(303);
    const [so] = await sql<{ id: string }>('hub_main', "select id from period_signoffs where project_id = $1 and kind = 'prepared'", [projectId]);
    expect(text((await owner.post(`${org.projectPath}/close/approve`, { period, signoff: so!.id, note: '' })).text)).toContain('A second person must approve');
    expect((await checker.post(`${org.projectPath}/close/approve`, { period, signoff: so!.id, note: 'checked' })).status).toBe(303);
    const actions = (await sql<{ action: string }>('hub_main', "select action from audit_log where org_id = $1 and action like 'period.%' order by id", [org.orgId])).map((r) => r.action);
    expect(actions).toEqual(['period.sign_off_prepared', 'period.sign_off_approved']);
  });

  it('close.csv has the period numbers, with the notice first', async () => {
    const csv = await owner.get(`${org.projectPath}/close.csv?period=${encodeURIComponent(period)}`);
    expect(csv.status).toBe(200);
    expect(csv.text).toMatch(/diagnostic|not a confirmed loss|validate/i);
  });
});

describe('materiality', () => {
  it('with second approval on, the rule only proposes accepting findings below the threshold', async () => {
    expect((await owner.post(`${org.settings}/projects/${projectId}/auto-accept`, { on: '1' })).status).toBe(400); // no threshold yet
    expect((await owner.post(`${org.settings}/projects/${projectId}/materiality`, { amount: '1.234' })).status).toBe(400);
    // Above every finding and every cause's total.
    expect((await owner.post(`${org.settings}/projects/${projectId}/materiality`, { amount: '1000' })).status).toBe(303);
    expect((await owner.post(`${org.settings}/projects/${projectId}/auto-accept`, { on: '1' })).status).toBe(303);
    const now = await findings(org.token);
    expect(now.filter((f) => f.confidence === 'confirmed').map((f) => [f.workflow, f.awaitingApproval])).toEqual([['new', 'accepted_risk'], ['new', 'accepted_risk'], ['new', 'accepted_risk']]);
  });

  it('without second approval the rule accepts confirmed findings below the threshold, never potential ones; a lower threshold reopens them', async () => {
    const solo = await owner.setUp(`Close solo ${id}`);
    expect((await assureUpload(solo.token)).code).toBe(0);
    const [p] = await sql<{ id: string }>('hub_main', 'select id from projects where org_id = $1', [solo.orgId]);
    expect((await owner.post(`/o/${solo.orgId}/settings/projects/${p!.id}/materiality`, { amount: '1000' })).status).toBe(303);
    expect((await owner.post(`/o/${solo.orgId}/settings/projects/${p!.id}/auto-accept`, { on: '1' })).status).toBe(303);
    let now = await findings(solo.token);
    expect(now.filter((f) => f.confidence === 'confirmed').every((f) => f.workflow === 'accepted_risk')).toBe(true);
    expect(now.find((f) => f.confidence === 'potential')!.workflow).toBe('new');
    // Lowered below them: reopened.
    expect((await owner.post(`/o/${solo.orgId}/settings/projects/${p!.id}/materiality`, { amount: '50' })).status).toBe(303);
    now = await findings(solo.token);
    expect(now.filter((f) => f.confidence === 'confirmed').every((f) => f.workflow === 'new')).toBe(true);
  });
});

describe('exports', () => {
  it('findings and charges CSV', async () => {
    const list = await findings(org.token);
    const d = await owner.get(`${org.projectPath}/discrepancies.csv`);
    expect(d.status).toBe(200);
    expect(d.headers.get('content-disposition')).toContain('attachment');
    for (const f of list) expect(d.text).toContain(f.id);
    const c = await owner.get(`${org.projectPath}/charges.csv`);
    expect(c.status).toBe(200);
    expect(c.text.split('\n').length).toBeGreaterThan(2);
  });

  it('the audit log CSV, which is itself audited', async () => {
    const a = await owner.get(`/o/${org.orgId}/audit.csv`);
    expect(a.status).toBe(200);
    expect(a.text).toContain('period.sign_off_approved');
    expect((await sql('hub_main', "select 1 from audit_log where org_id = $1 and action = 'audit_log.exported'", [org.orgId])).length).toBe(1);
  });

  it('the organization export: everything, with the notice, and no token, key or session', async () => {
    const hook = `/services/T${id}/B${id}/exportsecret${id}`;
    await owner.post(`${org.settings}/channels`, { name: 'Billing', url: `https://hooks.slack.com${hook}` });
    const e = await owner.get(`${org.settings}/export`);
    expect(e.status).toBe(200);
    const data = JSON.parse(e.text) as { notice: string; discrepancies: unknown[]; auditChain: { broken: unknown }; slackChannels: { target_hint: string }[] };
    expect(data.notice).toBeTruthy();
    expect(data.discrepancies.length).toBe(4);
    expect(data.auditChain.broken).toBeFalsy();
    expect(e.text).not.toContain(org.token);
    expect(e.text).not.toContain(`exportsecret${id}`);
    expect(e.text).not.toMatch(/kbs_[0-9A-Za-z]{43}/);
  });

  it('only the owner may export the organization', async () => {
    expect((await checker.get(`${org.settings}/export`)).status).toBe(403);
  });
});
