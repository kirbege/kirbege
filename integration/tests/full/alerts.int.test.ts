/**
 * Alerts, as they leave the hub: email through the stubbed Resend and Slack through the stubbed webhook, after an
 * upload with new confirmed findings and after a failed run. Webhooks are stored encrypted and shown as a hint; a
 * broken webhook is recorded without its URL; thresholds and removal are respected.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { uid } from '../../lib/env.js';
import { api, assureUpload, HubBrowser, setPlan, sql, type Org } from '../../lib/hub.js';
import { slackPosts, stubRequests, waitFor, waitForEmail } from '../../lib/stubs.js';

const id = uid();
const owner = new HubBrowser();
const ownerEmail = `owner-${id}@alerts.it.test`;
let org: Org;
const hook = `/services/T${id}/B${id}/ok${id}`;
const broken = `/services/T${id}/B${id}/fail${id}`;

beforeAll(async () => {
  await owner.signIn(ownerEmail);
  org = await owner.setUp(`Alerts ${id}`);
  expect((await owner.post(`${org.settings}/channels`, { name: 'Billing', url: `https://hooks.slack.com${hook}` })).status).toBe(303);
});

describe('Slack channel setup', () => {
  it('refuses anything but a Slack incoming webhook', async () => {
    expect((await owner.post(`${org.settings}/channels`, { name: 'x', url: 'https://example.com/hook' })).status).toBe(400);
    expect((await owner.post(`${org.settings}/channels`, { name: 'x', url: 'http://hooks.slack.com/services/A/B/C' })).status).toBe(400);
  });

  it('stores the webhook encrypted and shows only a hint', async () => {
    const [row] = await sql<{ target_encrypted: string; target_hint: string }>('hub_main', 'select target_encrypted, target_hint from notification_channels where org_id = $1', [org.orgId]);
    expect(row!.target_encrypted).toMatch(/^v2:/);
    expect(row!.target_encrypted).not.toContain(id);
    expect((await owner.get(`${org.settings}/alerts`)).text).not.toContain(`ok${id}`);
  });
});

describe('alerts after an upload', () => {
  it('new confirmed findings reach email and Slack, each with a link back', async () => {
    expect((await assureUpload(org.token)).code).toBe(0);
    const mail = await waitForEmail(ownerEmail, (m) => /new confirmed billing issue/.test(m.subject));
    expect(mail.subject).toMatch(/^3 new confirmed billing issues/);
    expect(mail.text).toContain(`/o/${org.orgId}/p/${org.slug}`);
    const posts = await waitFor('Slack alert', async () => (await slackPosts(hook)).length > 0 && slackPosts(hook));
    expect(posts.at(-1)!.text).toMatch(/new confirmed billing issue/);
    expect(posts.at(-1)!.text).toContain(`/o/${org.orgId}/p/${org.slug}`);
  });

  it('a failed run is reported to the team', async () => {
    const r = await api(org.token, '/api/v1/failures', { method: 'POST', body: JSON.stringify({ message: 'ledger export timed out' }) });
    expect(r.status).toBe(201);
    const mail = await waitForEmail(ownerEmail, (m) => m.subject.startsWith('Reconciliation failed'));
    expect(mail.text).toContain('ledger export timed out');
    await waitFor('Slack failure alert', async () => (await slackPosts(hook)).some((p) => p.text.includes('Reconciliation failed')));
  });

  it('the email sent through Resend has the configured sender and the API key only in the header', async () => {
    const [req] = (await stubRequests('api.resend.com')).filter((r) => (r.body as { to: string[] }).to.includes(ownerEmail));
    expect((req!.body as { from: string }).from).toContain('hub@integration.test');
    expect(req!.auth).toMatch(/^Bearer re_it_/);
    expect(JSON.stringify(req!.body)).not.toContain('re_it_');
  });
});

describe('channel rules and failures', () => {
  it('a broken webhook is recorded on the channel, without its URL', async () => {
    expect((await owner.post(`${org.settings}/channels`, { name: 'Broken', url: `https://hooks.slack.com${broken}` })).status).toBe(303);
    await owner.post(`${org.settings}/channels/test`);
    const [row] = await waitFor('the error recorded', async () => {
      const rows = await sql<{ last_error: string | null }>('hub_main', "select last_error from notification_channels where org_id = $1 and name = 'Broken'", [org.orgId]);
      return rows[0]?.last_error ? rows : null;
    });
    expect(row!.last_error).not.toContain(`fail${id}`);
    expect(row!.last_error).not.toContain('hooks.slack.com/services');
    expect((await owner.get(`${org.settings}/alerts`)).text).not.toContain(`fail${id}`);
  });

  it('a channel threshold above every finding keeps it quiet; removing a channel stops it', async () => {
    const [ok] = await sql<{ id: string }>('hub_main', "select id from notification_channels where org_id = $1 and name = 'Billing'", [org.orgId]);
    expect((await owner.post(`${org.settings}/channels/${ok!.id}/rule`, { min_amount: '100000', min_confidence: 'confirmed' })).status).toBe(303);
    const before = (await slackPosts(hook)).length;
    // A second project in the same organization: its first upload has new confirmed findings, all below the threshold.
    await setPlan(org.orgId, 'growth');
    const made = await owner.post(`${org.settings}/projects`, { name: `Second ${id}` });
    expect(made.status).toBe(303);
    const token = /(kbk_[0-9A-Za-z]{43})/.exec((await owner.post(`${made.location}/connect/token`, { name: 'CI' })).text)![1]!;
    expect((await assureUpload(token)).code).toBe(0);
    await waitForEmail(ownerEmail, (m) => m.subject.includes(`Second ${id}`));
    await new Promise((r) => setTimeout(r, 500));
    expect((await slackPosts(hook)).length).toBe(before);

    expect((await owner.post(`${org.settings}/channels/${ok!.id}/remove`)).status).toBe(303);
    await owner.post(`${org.settings}/channels/test`);
    await new Promise((r) => setTimeout(r, 500));
    expect((await slackPosts(hook)).length).toBe(before);
  });
});
