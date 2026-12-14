/** Settings actions with no other test: revoking an API token, removing a Slack channel, and the project limit per plan. */
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ encryptionKey: randomBytes(32) }); }, 60_000);

const one = async <T>(sql: string, params: unknown[] = []) => (await hub.db.system((tx) => tx.query<T>(sql, params)))[0]!;

describe('settings actions', () => {
  it('revoking a token stops it at once, is audited, and cannot be done twice or from another organization', async () => {
    const owner = await new hub.Browser().signIn('owner@revoke.test');
    const org = await owner.setUp('Revoke Co');
    expect((await hub.api(org.token, '/api/v1/discrepancies')).status).toBe(200);
    const { id } = await one<{ id: string }>('select id from api_tokens where org_id = $1', [org.orgId]);
    // Another organization's admin, naming this token in their own organization's address: not found there.
    const other = await new hub.Browser().signIn('owner@other-revoke.test');
    const otherOrg = await other.setUp('Other Co');
    expect((await other.post(`/o/${otherOrg.orgId}/settings/tokens/${id}/revoke`, {})).res.status).toBe(404);
    expect((await hub.api(org.token, '/api/v1/discrepancies')).status).toBe(200);

    expect((await owner.post(`/o/${org.orgId}/settings/tokens/${id}/revoke`, {})).res.status).toBe(303);
    expect((await hub.api(org.token, '/api/v1/discrepancies')).status).toBe(401);
    expect((await owner.post(`/o/${org.orgId}/settings/tokens/${id}/revoke`, {})).res.status).toBe(404);
    expect((await owner.get(`/o/${org.orgId}/audit`)).text).toContain('token.revoked');
  }, 60_000);

  it('removing a Slack channel deletes it, is audited, and an unknown one is not found', async () => {
    const owner = await new hub.Browser().signIn('owner@channel.test');
    const org = await owner.setUp('Channel Co');
    expect((await owner.post(`/o/${org.orgId}/settings/channels`, { name: '#finance', url: 'https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstuvwx' })).res.status).toBe(303);
    const { id } = await one<{ id: string }>('select id from notification_channels where org_id = $1', [org.orgId]);
    // Silencing alerts needs a recent confirmation, like adding a channel: a session left open is not enough.
    await hub.db.system((tx) => tx.query("update sessions set confirmed_at = now() - interval '11 minutes'"));
    for (const path of [`channels/${id}/remove`, `channels/${id}/rule`]) {
      const r = await owner.post(`/o/${org.orgId}/settings/${path}`, { min_amount: '1000000', min_confidence: 'confirmed' });
      expect(r.res.headers.get('location'), path).toMatch(/^\/confirm\?next=/);
    }
    expect(await one('select id from notification_channels where id = $1', [id])).toBeTruthy();
    await hub.db.system((tx) => tx.query('update sessions set confirmed_at = now()'));
    expect((await owner.post(`/o/${org.orgId}/settings/channels/${id}/remove`, {})).res.status).toBe(303);
    expect((await hub.db.system((tx) => tx.query('select id from notification_channels where org_id = $1', [org.orgId])))).toEqual([]);
    expect((await owner.post(`/o/${org.orgId}/settings/channels/${id}/remove`, {})).res.status).toBe(404);
    const log = (await owner.get(`/o/${org.orgId}/audit`)).text;
    expect(log).toContain('channel.added');
    expect(log).toContain('channel.removed');
  }, 60_000);

  it('projects: as many as the plan allows, a name of 1 to 80 characters, and a second of the same name gets its own address', async () => {
    const owner = await new hub.Browser().signIn('owner@projects.test');
    const org = await owner.setUp('Projects Co'); // the trial's one project
    const refused = await owner.post(`/o/${org.orgId}/settings/projects`, { name: 'Second' });
    expect(refused.res.status).toBe(403);
    expect(refused.text).toContain('Your plan allows 1 project(s)');
    await hub.db.system((tx) => tx.query("update organizations set plan = 'growth' where id = $1", [org.orgId]));
    expect((await owner.post(`/o/${org.orgId}/settings/projects`, { name: '   ' })).res.status).toBe(400);
    expect((await owner.post(`/o/${org.orgId}/settings/projects`, { name: 'x'.repeat(81) })).res.status).toBe(400);
    const a = (await owner.post(`/o/${org.orgId}/settings/projects`, { name: 'EU billing' })).res.headers.get('location')!;
    const b = (await owner.post(`/o/${org.orgId}/settings/projects`, { name: 'EU billing' })).res.headers.get('location')!;
    expect(a).toBe(`/o/${org.orgId}/p/eu-billing`);
    expect(b).toMatch(new RegExp(`^/o/${org.orgId}/p/eu-billing-[0-9a-f]{6}$`));
    expect((await owner.get(b)).res.status).toBe(200);
    // Growth allows 5: three exist, two more fit, the sixth does not.
    for (const name of ['Four', 'Five']) expect((await owner.post(`/o/${org.orgId}/settings/projects`, { name })).res.status).toBe(303);
    expect((await owner.post(`/o/${org.orgId}/settings/projects`, { name: 'Six' })).res.status).toBe(403);
  }, 60_000);
});
