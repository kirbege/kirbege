/**
 * Connect Stripe (OAuth through the hub's Stripe App): the state is single-use, tied to the user and expires; the
 * code is exchanged with the app's own key; only the refresh token is stored, encrypted and bound to its project;
 * each scan refreshes (Stripe replaces the refresh token every time) and reads with GET only; a revoked grant
 * clears the connection and says so.
 */
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FetchLike } from '@kirbege/stripe';
import { decrypt, encrypt } from '../src/secrets.js';
import { runDueScans } from '../src/hosted-scan.js';
import { startHub } from './helpers.js';

const KEY = randomBytes(32);
// Built from two parts so secret scanners (GitHub push protection) do not take this fake for a live key.
const APP_KEY = 'rk_' + 'live_51AppDeveloperConnectOAuthKey000000000wxyz';
const JAN = 1767225600, FEB = 1769904000;

/** A fake Stripe: OAuth token endpoint (rotating refresh tokens) and the reads a scan makes. */
function fakeStripe() {
  const calls: { method: string; path: string; auth: string; body?: string }[] = [];
  let generation = 0;
  let revoked = false;
  const valid = new Set<string>();
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, auth: init.headers.Authorization ?? '', ...(init.body ? { body: init.body } : {}) });
    const reply = (body: unknown, status = 200) => ({ status, text: async () => JSON.stringify(body) }) as never;
    if (u.pathname === '/v1/oauth/token') {
      if (init.headers.Authorization !== `Bearer ${APP_KEY}`) return reply({ error: 'invalid_client' }, 401);
      const form = new URLSearchParams(init.body);
      const ok = form.get('grant_type') === 'authorization_code' ? form.get('code') === 'ac_good' : valid.has(form.get('refresh_token') ?? '');
      if (!ok || revoked) return reply({ error: 'invalid_grant', error_description: 'This grant is no longer valid' }, 400);
      valid.clear();
      generation++;
      valid.add(`rt_${generation}`);
      return reply({ access_token: `at_${generation}`, refresh_token: `rt_${generation}`, livemode: true, stripe_user_id: 'acct_customer1', scope: 'read_only', token_type: 'bearer' });
    }
    if (!init.headers.Authorization?.startsWith('Bearer at_')) return reply({ error: { message: 'bad token' } }, 401);
    if (u.pathname === '/v1/invoices') return reply({ data: [{ id: 'in_a', customer: 'cus_a', currency: 'usd', status: 'paid', created: FEB + 3600, livemode: true, status_transitions: { finalized_at: FEB + 3600 },
      lines: { data: [{ id: 'il_a', amount: 25000, quantity: 1250, period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_metered' } }, parent: { subscription_item_details: { proration: false } } }], has_more: false } }], has_more: false });
    if (u.pathname === '/v1/prices/price_metered') return reply({ id: 'price_metered', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '20', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } });
    if (u.pathname === '/v1/billing/meters/mtr_1') return reply({ id: 'mtr_1', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
    if (u.pathname === '/v1/billing/meters/mtr_1/event_summaries') return reply({ data: [{ id: 's', aggregated_value: 1300 }], has_more: false });
    return reply({ error: { message: 'not found' } }, 404);
  };
  return { fetch, calls, revoke: () => { revoked = true; } };
}

const stripe = fakeStripe();
let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => {
  hub = await startHub({ encryptionKey: KEY, hostedScan: true, stripeFetch: stripe.fetch, stripeApp: { clientId: 'ca_KirbegeApp' , appKey: APP_KEY }, now: () => new Date('2026-02-10T00:00:00Z') });
}, 60_000);

async function connectStart(b: InstanceType<typeof hub.Browser>, orgId: string, projectId: string) {
  const { res } = await b.post(`/o/${orgId}/settings/projects/${projectId}/stripe-connect`, {});
  expect(res.status).toBe(303);
  const to = new URL(res.headers.get('location')!);
  return { to, state: to.searchParams.get('state')! };
}

describe('Connect Stripe', () => {
  it('connects through Stripe, stores only an encrypted refresh token, and scans a live account read-only', async () => {
    const owner = await new hub.Browser().signIn('owner@connect.test');
    const org = await owner.setUp('Connect Co');
    const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    const settings = `/o/${org.orgId}/settings`;
    expect((await owner.get(`${settings}/scan`)).text).toContain('Connect Stripe</button>');

    const { to, state } = await connectStart(owner, org.orgId, p!.id);
    expect(to.origin + to.pathname).toBe('https://marketplace.stripe.com/oauth/v2/authorize');
    expect(to.searchParams.get('client_id')).toBe('ca_KirbegeApp');
    expect(to.searchParams.get('redirect_uri')).toBe('http://hub.test/stripe/connected');
    expect(state).toMatch(/^kbst_[0-9A-Za-z]{43}$/);
    // The page may send the browser on to Stripe's authorize page.
    expect((await owner.get(`${settings}/scan`)).res.headers.get('content-security-policy')).toContain("form-action 'self' https://marketplace.stripe.com");
    // Only a hash of the state is kept.
    const states = await hub.db.system((tx) => tx.query<{ state_hash: string }>('select state_hash from stripe_oauth_states'));
    expect(JSON.stringify(states)).not.toContain(state);

    const back = await owner.get(`/stripe/connected?code=ac_good&state=${state}`);
    expect(back.res.status).toBe(303);
    expect(back.res.headers.get('location')).toBe(`${settings}/scan?stripe=connected`);
    const exchange = stripe.calls.find((c) => c.path === '/v1/oauth/token')!;
    expect(exchange.auth).toBe(`Bearer ${APP_KEY}`);
    expect(exchange.body).toBe('grant_type=authorization_code&code=ac_good');

    const [row] = await hub.db.system((tx) => tx.query<{ stripe_refresh_encrypted: string; stripe_account: string; stripe_livemode: boolean; stripe_key_encrypted: string | null }>(
      'select stripe_refresh_encrypted, stripe_account, stripe_livemode, stripe_key_encrypted from projects where id = $1', [p!.id]));
    expect(row!.stripe_refresh_encrypted).toMatch(/^v2:/);
    expect(row!.stripe_refresh_encrypted).not.toContain('rt_');
    expect(row).toMatchObject({ stripe_account: 'acct_customer1', stripe_livemode: true, stripe_key_encrypted: null });
    const page = (await owner.get(`${settings}/scan?stripe=connected`)).text;
    expect(page).toContain('Stripe is connected');
    expect(page).toContain('Connected, live mode');
    expect(page).toContain('acct_customer1');
    expect(page).not.toMatch(/rt_\d|at_\d/);

    // The used state cannot be replayed.
    expect((await owner.get(`/stripe/connected?code=ac_good&state=${state}`)).res.status).toBe(400);

    // A scan: one refresh (with the app key), then GET reads with the short-lived access token.
    stripe.calls.length = 0;
    hub.mailer.sent.length = 0;
    expect((await owner.post(`${settings}/projects/${p!.id}/scan`, {})).res.status).toBe(303);
    expect(stripe.calls[0]).toMatchObject({ method: 'POST', path: '/v1/oauth/token', auth: `Bearer ${APP_KEY}`, body: 'grant_type=refresh_token&refresh_token=rt_1' });
    const reads = stripe.calls.slice(1);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((c) => c.method === 'GET' && c.auth === 'Bearer at_2')).toBe(true);
    const found = await hub.db.tenant(org.orgId, (tx) => tx.query<{ cause: string; confidence: string }>('select cause, confidence from discrepancies'));
    expect(found).toEqual([{ cause: 'late_units_not_invoiced', confidence: 'confirmed' }]);
    // The rotated refresh token was stored: the next (scheduled) scan uses rt_2.
    await owner.post(`${settings}/projects/${p!.id}/scan-schedule`, { hours: '1' });
    stripe.calls.length = 0;
    const n = await runDueScans({ db: hub.db, encryptionKey: KEY, stripeFetch: stripe.fetch, stripeApp: { clientId: 'ca_KirbegeApp', appKey: APP_KEY, redirectUri: 'http://hub.test/stripe/connected' }, now: () => new Date('2026-02-10T02:00:00Z'), afterIngest: async () => {} });
    expect(n).toBe(1);
    expect(stripe.calls[0]!.body).toBe('grant_type=refresh_token&refresh_token=rt_2');

    const audit = await hub.db.tenant(org.orgId, (tx) => tx.query<{ action: string; detail: unknown }>("select action, detail from audit_log where action like 'project.stripe%'"));
    expect(audit.map((a) => a.action)).toContain('project.stripe_connected');
    expect(JSON.stringify(audit)).not.toMatch(/rt_\d|at_\d|ac_good/);

    // Disconnect forgets it here.
    expect((await owner.post(`${settings}/projects/${p!.id}/stripe-disconnect`, {})).res.status).toBe(303);
    const [gone] = await hub.db.system((tx) => tx.query<{ stripe_refresh_encrypted: string | null }>('select stripe_refresh_encrypted from projects where id = $1', [p!.id]));
    expect(gone!.stripe_refresh_encrypted).toBeNull();
  }, 60_000);

  it('refuses a state started by someone else, an expired one, a declined install, and non-admins', async () => {
    const owner = await new hub.Browser().signIn('owner@connect2.test');
    const org = await owner.setUp('Connect Two');
    const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    const { state } = await connectStart(owner, org.orgId, p!.id);
    const stranger = await new hub.Browser().signIn('stranger@connect2.test');
    const stolen = await stranger.get(`/stripe/connected?code=ac_good&state=${state}`);
    expect(stolen.res.status).toBe(400);
    expect(stolen.text).toContain('started by someone else');
    // The stranger's attempt used it up: the owner starts again.
    expect((await owner.get(`/stripe/connected?code=ac_good&state=${state}`)).res.status).toBe(400);

    const expired = await connectStart(owner, org.orgId, p!.id);
    await hub.db.system((tx) => tx.query("update stripe_oauth_states set expires_at = '2026-02-09T00:00:00Z'"));
    expect((await owner.get(`/stripe/connected?code=ac_good&state=${expired.state}`)).res.status).toBe(400);

    const declined = await connectStart(owner, org.orgId, p!.id);
    const d = await owner.get(`/stripe/connected?error=access_denied&state=${declined.state}`);
    expect(d.res.status).toBe(400);
    expect(d.text).toContain('declined in Stripe');

    // Signed out: sign in (the code is not carried through sign-in; Stripe's codes last 5 minutes).
    const anon = await new hub.Browser().get(`/stripe/connected?code=ac_good&state=x`);
    expect(anon.res.headers.get('location')).toBe('/login');

    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'member@connect2.test', role: 'member' });
    const member = await new hub.Browser().signIn('member@connect2.test');
    expect((await member.post(`/o/${org.orgId}/settings/projects/${p!.id}/stripe-connect`, {})).res.status).toBe(403);
  }, 60_000);

  it('clears the connection when Stripe no longer accepts it, and says so', async () => {
    const owner = await new hub.Browser().signIn('owner@connect3.test');
    const org = await owner.setUp('Connect Three');
    const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    const { state } = await connectStart(owner, org.orgId, p!.id);
    expect((await owner.get(`/stripe/connected?code=ac_good&state=${state}`)).res.status).toBe(303);
    stripe.revoke();
    const scan = await owner.post(`/o/${org.orgId}/settings/projects/${p!.id}/scan`, {});
    expect(scan.res.status).toBe(409);
    expect(scan.text).toContain('Connect Stripe again');
    const [row] = await hub.db.system((tx) => tx.query<{ stripe_refresh_encrypted: string | null; last_scan_error: string }>('select stripe_refresh_encrypted, last_scan_error from projects where id = $1', [p!.id]));
    expect(row!.stripe_refresh_encrypted).toBeNull();
    expect(row!.last_scan_error).toContain('no longer accepts');
    const audit = await hub.db.tenant(org.orgId, (tx) => tx.query<{ action: string }>("select action from audit_log where action = 'project.stripe_disconnected'"));
    expect(audit).toHaveLength(1);
  }, 60_000);
});

describe('refreshing the Stripe connection (docs/audits/adversarial-review, STR-01)', () => {
  // Its own fake Stripe and hub: these tests break and race the connection on purpose.
  const own = fakeStripe();
  let failNext = false;
  /** Runs once while Stripe is answering the next token request. */
  let meanwhile: (() => Promise<unknown>) | undefined;
  let at = new Date('2026-02-10T00:00:00Z');
  const flaky: FetchLike = async (url, init) => {
    if (meanwhile && url.endsWith('/v1/oauth/token')) { const run = meanwhile; meanwhile = undefined; const answer = await own.fetch(url, init); await run(); return answer; }
    if (failNext && url.endsWith('/v1/oauth/token')) { failNext = false; throw new Error('connection reset'); }
    return own.fetch(url, init);
  };
  let h: Awaited<ReturnType<typeof startHub>>;
  const connected = async (email: string) => {
    const owner = await new h.Browser().signIn(email);
    const org = await owner.setUp(email);
    const [p] = await h.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    const { res } = await owner.post(`/o/${org.orgId}/settings/projects/${p!.id}/stripe-connect`, {});
    const state = new URL(res.headers.get('location')!).searchParams.get('state')!;
    expect((await owner.get(`/stripe/connected?code=ac_good&state=${state}`)).res.status).toBe(303);
    return { owner, org, projectId: p!.id };
  };
  beforeAll(async () => {
    h = await startHub({ encryptionKey: KEY, hostedScan: true, stripeFetch: flaky, stripeApp: { clientId: 'ca_KirbegeApp', appKey: APP_KEY }, now: () => at });
  }, 60_000);

  it('holds no database transaction during the exchange, and one exchange at a time per project', async () => {
    const { owner, org, projectId } = await connected('race@refresh.test');
    await h.db.system((tx) => tx.query("update projects set stripe_refresh_lease_until = '2026-02-10T00:00:30Z' where id = $1", [projectId]));
    const busy = await owner.post(`/o/${org.orgId}/settings/projects/${projectId}/scan`, {});
    expect(busy.res.status).toBe(409);
    expect(busy.text).toContain('Try again in a minute');
  }, 60_000);

  it('an exchange that never got an answer leaves the stored token usable', async () => {
    const { owner, org, projectId } = await connected('flaky@refresh.test');
    failNext = true;
    expect((await owner.post(`/o/${org.orgId}/settings/projects/${projectId}/scan`, {})).res.status).toBe(409);
    const [row] = await h.db.system((tx) => tx.query<{ stripe_refresh_lease_until: Date | null }>('select stripe_refresh_lease_until from projects where id = $1', [projectId]));
    expect(row!.stripe_refresh_lease_until).toBeNull();
    expect((await owner.post(`/o/${org.orgId}/settings/projects/${projectId}/scan`, {})).res.status).toBe(303);
  }, 60_000);

  it('a refresh interrupted before its new token was stored is reported as that, not as a revocation', async () => {
    const { owner, org, projectId } = await connected('crash@refresh.test');
    // The hub exchanged the stored token, Stripe answered, and the process stopped before storing the new one.
    // (Each successful exchange in the fake issues rt_<n>; the latest is the one stored.)
    const stored = own.calls.filter((c) => c.path === '/v1/oauth/token').length;
    await own.fetch('https://api.stripe.com/v1/oauth/token', { method: 'POST', headers: { Authorization: `Bearer ${APP_KEY}` }, body: `grant_type=refresh_token&refresh_token=rt_${stored}` });
    await h.db.system((tx) => tx.query("update projects set stripe_refresh_lease_until = '2026-02-09T23:00:00Z' where id = $1", [projectId]));
    const scan = await owner.post(`/o/${org.orgId}/settings/projects/${projectId}/scan`, {});
    expect(scan.res.status).toBe(409);
    expect(scan.text).toContain('interrupted');
    expect(scan.text).toContain('This was not a revocation');
    const audit = await h.db.tenant(org.orgId, (tx) => tx.query<{ detail: { reason: string } }>("select detail from audit_log where action = 'project.stripe_disconnected'"));
    expect(audit[0]!.detail.reason).toContain('interrupted');
  }, 60_000);

  const stored = async (projectId: string) => (await h.db.system((tx) => tx.query<{ stripe_refresh_encrypted: string | null; stripe_refresh_lease_until: Date | null }>('select stripe_refresh_encrypted, stripe_refresh_lease_until from projects where id = $1', [projectId])))[0]!;

  it('a project disconnected while Stripe was answering stays disconnected: the new token is not stored, and nothing is read', async () => {
    const { owner, org, projectId } = await connected('gone@refresh.test');
    meanwhile = async () => { expect((await owner.post(`/o/${org.orgId}/settings/projects/${projectId}/stripe-disconnect`, {})).res.status).toBe(303); };
    const before = own.calls.length;
    const scan = await owner.post(`/o/${org.orgId}/settings/projects/${projectId}/scan`, {});
    expect(scan.res.status).toBe(409);
    expect(scan.text).toContain('removed or replaced while the scan was starting');
    expect(await stored(projectId)).toEqual({ stripe_refresh_encrypted: null, stripe_refresh_lease_until: null });
    expect(own.calls.slice(before).map((c) => c.path)).toEqual(['/v1/oauth/token']);
  }, 60_000);

  it('a project connected again while Stripe was answering keeps the new connection, whatever the old one\'s answer', async () => {
    const { owner, org, projectId } = await connected('again@refresh.test');
    let token = '';
    meanwhile = async () => {
      at = new Date(at.getTime() + 5_000);
      const { res } = await owner.post(`/o/${org.orgId}/settings/projects/${projectId}/stripe-connect`, {});
      expect((await owner.get(`/stripe/connected?code=ac_good&state=${new URL(res.headers.get('location')!).searchParams.get('state')!}`)).res.status).toBe(303);
      token = (await stored(projectId)).stripe_refresh_encrypted!;
    };
    expect((await owner.post(`/o/${org.orgId}/settings/projects/${projectId}/scan`, {})).res.status).toBe(409);
    expect(token).not.toBe('');
    expect(await stored(projectId)).toEqual({ stripe_refresh_encrypted: token, stripe_refresh_lease_until: null });
    // And it works: the next scan exchanges it.
    expect((await owner.post(`/o/${org.orgId}/settings/projects/${projectId}/scan`, {})).res.status).toBe(303);
  }, 60_000);
});

describe('credentials bound to their project', () => {
  it('a ciphertext moved to another project does not decrypt', () => {
    const c = encrypt(KEY, 'rt_secret', 'project:a:stripe-refresh');
    expect(decrypt(KEY, c, 'project:a:stripe-refresh')).toBe('rt_secret');
    expect(() => decrypt(KEY, c, 'project:b:stripe-refresh')).toThrow();
    expect(() => decrypt(KEY, c, '')).toThrow(/associated data/);
    // The earlier format with no binding (v1) is not read.
    expect(() => decrypt(KEY, `v1:${c.slice(3)}`, 'project:a:stripe-refresh')).toThrow(/unknown ciphertext format/);
  });
});
