/**
 * The hosted Stripe scan against the stubbed api.stripe.com, through the hub container's real HTTPS client: a
 * pasted test key (stored encrypted, shown as a hint), "Connect Stripe" (OAuth: authorize redirect, code exchange,
 * refresh on each scan), scans that only read, and disconnecting. The stub flags any write; none may arrive.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { env, uid } from '../../lib/env.js';
import { HubBrowser, sql, type Org } from '../../lib/hub.js';
import { stubRequests } from '../../lib/stubs.js';

const id = uid();
const RK = `rk_test_${id}IntegrationRestrictedKey${id}`;
const owner = new HubBrowser();
let org: Org;
let projectId = '';
const stripeCalls = async (auth: (a: string) => boolean) => (await stubRequests('api.stripe.com')).filter((r) => auth(r.auth));

beforeAll(async () => {
  await owner.signIn(`owner-${id}@scan.it.test`);
  org = await owner.setUp(`Scan ${id}`);
  projectId = (await sql<{ id: string }>('hub_main', 'select id from projects where org_id = $1', [org.orgId]))[0]!.id;
});

describe('pasted test key', () => {
  it('refuses secret and live keys; stores a restricted test key encrypted, shown as a hint', async () => {
    const at = `${org.settings}/projects/${projectId}/stripe-key`;
    expect((await owner.post(at, { key: 'sk_test_abc' })).status).toBe(400);
    const live = await owner.post(at, { key: 'rk_' + `live_${id}FakeRestricted0000` });
    expect(live.status).toBe(400);
    expect(live.text).toContain('Connect Stripe');
    expect((await owner.post(at, { key: RK })).status).toBe(303);
    const [row] = await sql<{ stripe_key_encrypted: string; stripe_key_hint: string }>('hub_main', 'select stripe_key_encrypted, stripe_key_hint from projects where id = $1', [projectId]);
    expect(row!.stripe_key_encrypted).toMatch(/^v2:/);
    expect(row!.stripe_key_encrypted).not.toContain('rk_test');
    const page = (await owner.get(`${org.settings}/scan`)).text;
    expect(page).toContain(row!.stripe_key_hint);
    expect(page).not.toContain(RK);
  });

  it('"Scan now" reads Stripe over HTTPS with GET only and stores the finding; a second scan keeps its id', async () => {
    expect((await owner.post(`${org.settings}/projects/${projectId}/scan`)).status).toBe(303);
    const calls = await stripeCalls((a) => a === `Bearer ${RK}`);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    const first = await sql<{ id: string; confidence: string; impact_minor: string }>('hub_main', 'select id, confidence, impact_minor from discrepancies where project_id = $1', [projectId]);
    expect(first.map((d) => [d.confidence, Number(d.impact_minor)])).toEqual([['confirmed', 1000]]);
    expect((await owner.post(`${org.settings}/projects/${projectId}/scan`)).status).toBe(303);
    const again = await sql<{ id: string }>('hub_main', 'select id from discrepancies where project_id = $1', [projectId]);
    expect(again.map((d) => d.id)).toEqual(first.map((d) => d.id));
    expect(JSON.stringify(await sql('hub_main', 'select detail from audit_log where org_id = $1', [org.orgId]))).not.toContain(RK);
  });

  it('removing the key forgets it', async () => {
    expect((await owner.post(`${org.settings}/projects/${projectId}/stripe-key`, { key: '' })).status).toBe(303);
    const [row] = await sql<{ stripe_key_encrypted: string | null }>('hub_main', 'select stripe_key_encrypted from projects where id = $1', [projectId]);
    expect(row!.stripe_key_encrypted).toBeNull();
  });
});

describe('Connect Stripe (OAuth)', () => {
  let o2: Org;
  let p2 = '';
  beforeAll(async () => {
    o2 = await owner.setUp(`Scan OAuth ${id}`);
    p2 = (await sql<{ id: string }>('hub_main', 'select id from projects where org_id = $1', [o2.orgId]))[0]!.id;
  });

  it('redirects to Stripe with a single-use state; the code is exchanged with the app key; only the refresh token is kept, encrypted', async () => {
    const start = await owner.post(`${o2.settings}/projects/${p2}/stripe-connect`);
    expect(start.status).toBe(303);
    const to = new URL(start.location!);
    expect(to.origin).toBe('https://marketplace.stripe.com');
    expect(to.searchParams.get('client_id')).toBe('ca_integration');
    expect(to.searchParams.get('redirect_uri')).toBe(`${new URL(env.main).origin}/stripe/connected`);
    const state = to.searchParams.get('state')!;
    // A wrong code: Stripe refuses the exchange, nothing is stored.
    expect((await owner.get(`/stripe/connected?state=${encodeURIComponent(state)}&code=ac_wrong`)).status).toBe(409);
    const again = new URL((await owner.post(`${o2.settings}/projects/${p2}/stripe-connect`)).location!);
    const back = await owner.get(`/stripe/connected?state=${encodeURIComponent(again.searchParams.get('state')!)}&code=ac_integration`);
    expect(back.status).toBe(303);
    expect(back.location).toBe(`/o/${o2.orgId}/settings/scan?stripe=connected`);
    // The same state cannot be used twice.
    expect((await owner.get(`/stripe/connected?state=${encodeURIComponent(again.searchParams.get('state')!)}&code=ac_integration`)).status).toBeGreaterThanOrEqual(400);
    const exchanges = (await stubRequests('api.stripe.com')).filter((r) => r.path === '/v1/oauth/token');
    expect(exchanges.some((r) => r.auth === `Bearer ${env.stripeAppKey}`)).toBe(true);
    const [row] = await sql<{ stripe_refresh_encrypted: string; stripe_account: string }>('hub_main', 'select stripe_refresh_encrypted, stripe_account from projects where id = $1', [p2]);
    expect(row!.stripe_account).toBe('acct_integration');
    expect(row!.stripe_refresh_encrypted).toMatch(/^v2:/);
    expect(row!.stripe_refresh_encrypted).not.toContain('rt_it_');
  });

  it('a scan refreshes the grant and reads with the access token, GET only', async () => {
    expect((await owner.post(`${o2.settings}/projects/${p2}/scan`)).status).toBe(303);
    const reads = await stripeCalls((a) => a.startsWith('Bearer at_it_'));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((r) => r.method === 'GET')).toBe(true);
    expect((await sql('hub_main', 'select 1 from discrepancies where project_id = $1', [p2])).length).toBe(1);
  });

  it('disconnecting forgets the connection', async () => {
    expect((await owner.post(`${o2.settings}/projects/${p2}/stripe-disconnect`)).status).toBe(303);
    const [row] = await sql<{ stripe_refresh_encrypted: string | null }>('hub_main', 'select stripe_refresh_encrypted from projects where id = $1', [p2]);
    expect(row!.stripe_refresh_encrypted).toBeNull();
  });

  it('a member who is not an admin cannot connect or scan', async () => {
    await owner.post(`${o2.settings}/members`, { email: `member-${id}@scan.it.test`, role: 'member' });
    const m = await new HubBrowser().signIn(`member-${id}@scan.it.test`);
    expect((await m.post(`${o2.settings}/projects/${p2}/stripe-connect`)).status).toBe(403);
    expect((await m.post(`${o2.settings}/projects/${p2}/scan`)).status).toBe(403);
  });
});

describe('read-only, whatever happened above', () => {
  it('no write request ever reached the Stripe stub (the OAuth token exchange is the only POST)', async () => {
    const all = await stubRequests('api.stripe.com');
    expect(all.filter((r) => r.write)).toEqual([]);
    expect(all.filter((r) => r.method !== 'GET').every((r) => r.path === '/v1/oauth/token')).toBe(true);
  });
});
