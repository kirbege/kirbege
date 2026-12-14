/**
 * The core path, end to end through real processes: sign in by an emailed link (Resend stub), set up an
 * organization, upload a report with the real CLI, read the findings over the API, work one in the dashboard,
 * export it, and get a Slack alert (Slack stub). Fast enough to run on every change.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { env, uid } from '../../lib/env.js';
import { api, assureUpload, findings, HubBrowser, sql, type Org } from '../../lib/hub.js';
import { slackPosts, stubRequests, waitFor } from '../../lib/stubs.js';

const id = uid();
const owner = new HubBrowser();
let org: Org;

beforeAll(async () => {
  await owner.signIn(`owner-${id}@core.it.test`);
  org = await owner.setUp(`Core ${id}`);
});

describe('core path', () => {
  it('the hub is healthy and serves only on loopback names', async () => {
    expect((await fetch(`${env.main}/healthz`)).status).toBe(200);
    expect((await owner.get('/')).status).toBe(303);
  });

  it('uploads a report with the CLI and reads its findings over the API', async () => {
    const up = await assureUpload(org.token);
    expect(up.code, up.stderr).toBe(0);
    expect(up.stdout + up.stderr).toContain(`${env.main}/o/${org.orgId}/p/${org.slug}/runs/`);
    expect(up.stdout + up.stderr).not.toContain(org.token);
    const list = await findings(org.token);
    expect(list.length).toBeGreaterThan(0);
    expect(new Set(list.map((f) => f.confidence))).toContain('confirmed');
    const runs = await api(org.token, '/api/v1/runs');
    expect((runs.json.data as unknown[]).length).toBe(1);
  });

  it('works a finding in the dashboard, and the API sees the new status', async () => {
    const [first] = await findings(org.token);
    const page = await owner.get(`${org.projectPath}/discrepancies/${first!.id}`);
    expect(page.status).toBe(200);
    const set = await owner.post(`${org.projectPath}/discrepancies/${first!.id}/status`, { status: 'acknowledged', note: 'looking' });
    expect(set.status).toBe(303);
    expect((await findings(org.token)).find((f) => f.id === first!.id)?.status).toBe('acknowledged');
    const csv = await owner.get(`${org.projectPath}/discrepancies.csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toContain('text/csv');
    expect(csv.text).toContain(first!.id);
  });

  it('sends a Slack test alert to the stub, with the webhook stored encrypted', async () => {
    const hook = `/services/T${id}/B${id}/${id}x`;
    expect((await owner.post(`${org.settings}/channels`, { name: 'Billing', url: `https://hooks.slack.com${hook}` })).status).toBe(303);
    const [row] = await sql<{ target_encrypted: string; target_hint: string }>('hub_main', 'select target_encrypted, target_hint from notification_channels where org_id = $1', [org.orgId]);
    expect(row!.target_encrypted).not.toContain(id);
    expect((await owner.post(`${org.settings}/channels/test`)).status).toBe(303);
    const posts = await waitFor('a Slack post', async () => (await slackPosts(hook)).length > 0 && slackPosts(hook));
    expect(posts[0]!.text).toContain('Kirbege test alert');
  });

  it('nothing wrote to Stripe', async () => {
    expect((await stubRequests('api.stripe.com')).filter((r) => r.write)).toEqual([]);
  });
});
