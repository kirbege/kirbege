/**
 * Account security (December 2026): passkeys, Google and Microsoft, single sign-on and directory sync through
 * WorkOS, confirming it is you before sensitive actions, organization sign-in rules, the session list, new-device
 * emails and sign-ins in the audit log. Providers are faked at the HTTP boundary; every check in the hub is real.
 */
import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { BASE, startHub } from './helpers.js';
import { createLoginToken, redeemLoginToken, sessionUser } from '../src/auth.js';
import { SoftPasskey } from './webauthn-authenticator.js';
import { clearJwksCache, MSA_CONSUMER_TENANT, type OidcFetch } from '../src/oidc.js';
import type { WorkosFetch } from '../src/enterprise.js';
import { effectivePolicy, ssoAllowed } from '../src/ee/plans.js';
import { meetsPolicy } from '../src/routes/shared.js';

type Hub = Awaited<ReturnType<typeof startHub>>;
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36';
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';

/** A browser with a real cookie jar (session, device, flow cookies). */
class Client {
  jar = new Map<string, string>();
  constructor(private readonly hub: Hub, readonly ua = MAC) {}
  get cookie() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '); }
  private take(res: Response) {
    for (const sc of res.headers.getSetCookie()) {
      const kv = sc.split(';')[0]!;
      const i = kv.indexOf('=');
      const k = kv.slice(0, i).trim();
      const v = kv.slice(i + 1);
      if (/max-age=0/i.test(sc) || v === '') this.jar.delete(k); else this.jar.set(k, v);
    }
  }
  async get(path: string) {
    const res = await this.hub.app.request(path.startsWith('http') ? path : `${BASE}${path}`, { headers: { Cookie: this.cookie, 'User-Agent': this.ua } });
    this.take(res);
    return { res, text: await res.text() };
  }
  async csrf() { return /name="csrf" value="([0-9a-f]{32})"/.exec((await this.get('/account')).text)![1]!; }
  async post(path: string, form: Record<string, string>) {
    const body = new URLSearchParams(form);
    if (this.jar.has('kb_session') && !form.csrf) body.set('csrf', await this.csrf());
    const res = await this.hub.app.request(`${BASE}${path}`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE, Cookie: this.cookie, 'User-Agent': this.ua } });
    this.take(res);
    return { res, text: await res.text() };
  }
  /**
   * Submits a form as the page rendered it: its hidden fields (csrf included, or not) plus what the person typed. Unlike
   * post(), which adds the CSRF token itself, this catches a form that forgets to carry it.
   */
  async submit(text: string, action: string, typed: Record<string, string> = {}) {
    const form = new RegExp(`<form[^>]*action="${action.replace(/[?]/g, '\\?')}"[^>]*>([\\s\\S]*?)</form>`).exec(text);
    expect(form, `a form posting to ${action}`).not.toBeNull();
    const fields: Record<string, string> = {};
    for (const m of form![1]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) fields[m[1]!] = m[2]!.replace(/&amp;/g, '&');
    const body = new URLSearchParams({ ...fields, ...typed });
    const res = await this.hub.app.request(`${BASE}${action}`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE, Cookie: this.cookie, 'User-Agent': this.ua } });
    this.take(res);
    return { res, text: await res.text() };
  }
  /** Uses a registered passkey in this session ("Use my passkey"), as the confirm forms do. */
  async usePasskey(pk: SoftPasskey, next?: string) {
    const o = await this.passkeyOptions('confirm', next ? { next } : {});
    expect(o.status).toBe(200);
    const v = await this.passkeyVerify('confirm', pk.assert(o.body));
    expect(v.status).toBe(200);
    return v.body;
  }
  lastLink(email: string) {
    const mail = this.hub.mailer.sent.filter((m) => m.to === email && m.text.includes('/auth/verify?token=')).at(-1)!;
    return new URL(/http:\/\/hub\.test(\/auth\/verify\?token=\S+)/.exec(mail.text)![1]!, BASE);
  }
  async signIn(email: string) {
    await this.post('/login', { email });
    const link = this.lastLink(email);
    await this.post('/auth/verify', { token: link.searchParams.get('token')!, ...(link.searchParams.get('next') ? { next: link.searchParams.get('next')! } : {}) });
    expect(this.jar.has('kb_session')).toBe(true);
    return this;
  }
  async setUp(org: string) {
    const { res } = await this.post('/onboarding', { org, project: 'Production billing' });
    return /\/o\/([0-9a-f-]+)\//.exec(res.headers.get('location')!)![1]!;
  }
  async passkeyOptions(purpose: string, extra: Record<string, string> = {}) {
    const { res, text } = await this.post('/auth/passkey/options', { purpose, ...extra });
    return { status: res.status, body: JSON.parse(text) as Record<string, unknown> & { challenge: string; error?: string } };
  }
  async passkeyVerify(purpose: string, response: string, extra: Record<string, string> = {}) {
    const { res, text } = await this.post('/auth/passkey/verify', { purpose, response, ...extra });
    return { status: res.status, body: JSON.parse(text) as { redirect?: string; error?: string } };
  }
  /** Adds a passkey; with `vouch`, an existing passkey is used in the same step to carry its approvals over. */
  async addPasskey(name = 'Laptop', vouch?: SoftPasskey) {
    const pk = new SoftPasskey('hub.test', BASE);
    let extra: Record<string, string> = {};
    if (vouch) {
      const vo = await this.passkeyOptions('confirm');
      expect(vo.status).toBe(200);
      extra = { vouch: vouch.assert(vo.body) };
    }
    const o = await this.passkeyOptions('register');
    expect(o.status).toBe(200);
    const v = await this.passkeyVerify('register', pk.register(o.body), { name, ...extra });
    expect(v.body).toEqual({ redirect: '/account?done=added' });
    return pk;
  }
}

// ------------------------------------------------------------------ fake Google / Microsoft

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
function jwt(claims: Record<string, unknown>, key: KeyObject = rsa.privateKey, kid = 'test-key'): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${enc({ alg: 'RS256', kid, typ: 'JWT' })}.${enc(claims)}`;
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
}

function fakeOidc() {
  const state = { claims: {} as Record<string, unknown>, tokenCalls: [] as URLSearchParams[], key: rsa.privateKey };
  const fetch: OidcFetch = async (url, init) => {
    if (url.endsWith('/certs') || url.endsWith('/keys')) return { status: 200, json: async () => ({ keys: [jwk] }) };
    if (url.endsWith('/token')) {
      const body = new URLSearchParams(init!.body!);
      state.tokenCalls.push(body);
      return { status: 200, json: async () => ({ id_token: jwt(state.claims, state.key), access_token: 'x' }) };
    }
    return { status: 404, json: async () => ({}) };
  };
  return { state, fetch };
}

/**
 * Posts to /sso/start and returns where the browser goes next: the WorkOS address the answer page moves on to (by meta
 * refresh, outside the CSP's form-action), or the sign-in page with a failure code.
 */
async function ssoStart(c: Client, form: Record<string, string>): Promise<string> {
  const { res, text } = await c.post('/sso/start', form);
  if (res.status === 303) return res.headers.get('location')!;
  expect(res.status).toBe(200);
  return /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(text)![1]!.replace(/&amp;/g, '&');
}

/** Starts "Continue with <provider>" and returns the parameters the hub sent the provider. */
async function startOidc(c: Client, provider: 'google' | 'microsoft', query = '') {
  const { res } = await c.get(`/auth/${provider}${query}`);
  expect(res.status).toBe(303);
  return new URL(res.headers.get('location')!).searchParams;
}

const now = () => Math.floor(Date.now() / 1000);
const googleClaims = (sp: URLSearchParams, extra: Record<string, unknown> = {}) => ({ iss: 'https://accounts.google.com', aud: 'google-client', sub: 'g-123', email: 'ana@acme.test', email_verified: true, nonce: sp.get('nonce'), iat: now(), exp: now() + 600, ...extra });
const TENANT = '11111111-2222-3333-4444-555555555555';
const msClaims = (sp: URLSearchParams, extra: Record<string, unknown> = {}) => ({ iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, aud: 'ms-client', sub: 'pairwise', tid: TENANT, oid: 'oid-9', email: 'bo@acme.test', nonce: sp.get('nonce'), iat: now(), exp: now() + 600, ...extra });

// ------------------------------------------------------------------ fake WorkOS

function fakeWorkos() {
  const state = {
    profile: { id: 'prof_1', email: 'cy@acme.test', organization_id: 'org_ACME' } as Record<string, unknown>,
    domains: [{ domain: 'acme.test', state: 'verified' }] as { domain: string; state: string }[],
    calls: [] as { method: string; url: string; body?: unknown }[],
    /** The id the next organization created gets, and domains per organization (default: domains above). */
    nextOrgId: 'org_ACME',
    byOrg: {} as Record<string, { domain: string; state: string }[]>,
    /** Paths (method and path, e.g. "POST /sso/token") WorkOS answers with an error, and the status. */
    failing: {} as Record<string, number>,
  };
  const fetch: WorkosFetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    state.calls.push({ method, url, body });
    const path = new URL(url).pathname;
    const failing = state.failing[`${method} ${path}`] ?? state.failing[`${method} ${path.replace(/\/[^/]+$/, '/:id')}`];
    if (failing) return { status: failing, json: async () => ({ message: 'something broke at WorkOS', request: 'sk_test_x' }) };
    if (path === '/sso/token') return { status: 200, json: async () => ({ access_token: 'a', profile: state.profile }) };
    if (path === '/organizations' && method === 'POST') return { status: 201, json: async () => ({ id: state.nextOrgId, domains: [] }) };
    if (path.startsWith('/organizations/')) {
      const id = decodeURIComponent(path.slice('/organizations/'.length));
      return { status: 200, json: async () => ({ id, domains: state.byOrg[id] ?? state.domains }) };
    }
    if (path === '/portal/generate_link') return { status: 201, json: async () => ({ link: 'https://setup.workos.test/portal/abc' }) };
    return { status: 404, json: async () => ({ message: 'not found' }) };
  };
  return { state, fetch };
}
const WEBHOOK_SECRET = 'whsec_test';
function signed(body: string, at = Date.now(), secret = WEBHOOK_SECRET) {
  return `t=${at}, v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}`;
}

beforeEach(() => clearJwksCache());

describe('confirming it is you before sensitive actions', () => {
  it('asks again after 10 minutes, confirms by email link in the same browser, and the action then goes through', async () => {
    let t = Date.now();
    const hub = await startHub({ now: () => new Date(t) });
    const c = await new Client(hub).signIn('owner@confirm.test');
    const orgId = await c.setUp('Confirm Co');
    const projectId = /name="project"[^>]*>\s*<option value="([0-9a-f-]+)"/.exec((await c.get(`/o/${orgId}/settings/access`)).text)![1]!;
    // Right after signing in: allowed.
    expect((await c.post(`/o/${orgId}/settings/tokens`, { name: 'CI', project: projectId })).text).toContain('Copy this token now');
    t += 11 * 60_000;
    const refused = await c.post(`/o/${orgId}/settings/tokens`, { name: 'CI 2', project: projectId });
    expect(refused.res.status).toBe(303);
    expect(refused.res.headers.get('location')).toBe(`/confirm?next=${encodeURIComponent(`/o/${orgId}/settings/access`)}`);
    // Members, exports and deletion are guarded the same way.
    expect((await c.post(`/o/${orgId}/settings/members`, { email: 'x@confirm.test', role: 'member' })).res.headers.get('location')).toMatch(/^\/confirm/);
    expect((await c.get(`/o/${orgId}/settings/export`)).res.headers.get('location')).toBe(`/confirm?next=${encodeURIComponent(`/o/${orgId}/settings/export`)}`);
    expect((await c.post(`/o/${orgId}/settings/delete`, { confirm: 'Confirm Co' })).res.headers.get('location')).toMatch(/^\/confirm/);
    // Confirm by email: the link confirms this session and returns to Settings; no new session is opened.
    const page = await c.get(`/confirm?next=${encodeURIComponent(`/o/${orgId}/settings`)}`);
    expect(page.text).toContain('Confirm it is you');
    const before = c.jar.get('kb_session');
    await c.post('/confirm/email', { next: `/o/${orgId}/settings` });
    const link = c.lastLink('owner@confirm.test');
    // Through the page the link opens, as a browser submits it: its form must carry this session's CSRF token.
    const opened = await c.get(link.pathname + link.search);
    const done = await c.submit(opened.text, '/auth/verify');
    expect(done.res.headers.get('location')).toBe(`/o/${orgId}/settings`);
    expect(c.jar.get('kb_session')).toBe(before);
    expect((await c.post(`/o/${orgId}/settings/tokens`, { name: 'CI 2', project: projectId })).text).toContain('Copy this token now');
  }, 60_000);

  it('a browser that is already signed in can still use the sign-in page\'s forms', async () => {
    const hub = await startHub({ workos: { apiKey: 'sk_test_x', clientId: 'client_x' }, workosFetch: fakeWorkos().fetch });
    const c = await new Client(hub).signIn('again@confirm.test');
    const login = (await c.get('/login')).text;
    expect((await c.submit(login, '/login', { email: 'again@confirm.test' })).res.status).toBe(200);
    expect(await ssoStart(c, { email: 'x@nosso.test' })).toBe('/login?failed=sso_none');
    expect((await c.submit(login, '/sso/start', { email: 'x@nosso.test' })).res.headers.get('location')).toBe('/login?failed=sso_none');
    expect(login).toMatch(/data-passkey="signin"[^>]*>\s*<input type="hidden" name="csrf"/);
  }, 60_000);

  it('a confirmation link opened in another browser signs nobody in, confirms nothing, and still works where it was asked for', async () => {
    let t = Date.now();
    const hub = await startHub({ now: () => new Date(t) });
    const c = await new Client(hub).signIn('two@confirm.test');
    const orgId = await c.setUp('Two Co');
    t += 11 * 60_000;
    await c.post('/confirm/email', {});
    const token = c.lastLink('two@confirm.test').searchParams.get('token')!;
    // A browser with no session, and a browser signed in as someone else: neither gets a session of this person.
    const other = new Client(hub, WIN);
    const refused = await other.post('/auth/verify', { token });
    expect(refused.res.status).toBe(400);
    expect(refused.text).toContain('That link confirms a session in the browser it was asked for from.');
    expect(other.jar.has('kb_session')).toBe(false);
    const stranger = await new Client(hub, WIN).signIn('stranger@confirm.test');
    const theirs = stranger.jar.get('kb_session');
    expect((await stranger.post('/auth/verify', { token })).res.status).toBe(400);
    expect(stranger.jar.get('kb_session')).toBe(theirs);
    expect((await stranger.get('/account')).text).toContain('stranger@confirm.test');
    expect((await c.post(`/o/${orgId}/settings/retention`, { days: '90' })).res.headers.get('location')).toMatch(/^\/confirm/);
    // Not used up by either: in its own browser it confirms, once.
    const mine = c.jar.get('kb_session');
    expect((await c.post('/auth/verify', { token })).res.status).toBe(303);
    expect(c.jar.get('kb_session')).toBe(mine);
    expect((await c.post(`/o/${orgId}/settings/retention`, { days: '90' })).res.headers.get('location')).toBe(`/o/${orgId}/settings/data`);
    t += 11 * 60_000;
    const again = await c.post('/auth/verify', { token });
    expect(again.res.status).toBe(400);
    expect(again.text).toContain('That link has expired or was already used');
    expect((await c.post(`/o/${orgId}/settings/retention`, { days: '90' })).res.headers.get('location')).toMatch(/^\/confirm/);
  }, 60_000);

  it('a confirmation link is used once however many requests arrive together, and not at all once it or its session has ended', async () => {
    let t = Date.now();
    const hub = await startHub({ now: () => new Date(t) });
    const c = await new Client(hub).signIn('once@confirm.test');
    await c.setUp('Once Co');
    const link = async () => { await c.post('/confirm/email', {}); return c.lastLink('once@confirm.test').searchParams.get('token')!; };
    // Five requests at once with one link: one confirms, four are told it was used.
    const token = await link();
    const session = c.jar.get('kb_session')!;
    const results = await Promise.all(Array.from({ length: 5 }, () => redeemLoginToken(hub.db, token, new Date(t), { currentSession: session })));
    expect(results.filter((r) => r?.kind === 'confirmed')).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(4);
    // Past its 15 minutes: nothing, in its own browser too.
    const late = await link();
    t += 16 * 60_000;
    expect(await redeemLoginToken(hub.db, late, new Date(t), { currentSession: session })).toBeNull();
    // After signing out, the link for that session confirms nothing and opens nothing, here or anywhere.
    const orphan = await link();
    await c.post('/logout', {});
    expect(await redeemLoginToken(hub.db, orphan, new Date(t), { currentSession: session })).toBeNull();
    expect(await redeemLoginToken(hub.db, orphan, new Date(t))).toBeNull();
    expect((await hub.db.system((tx) => tx.query('select 1 from sessions s join users u on u.id = s.user_id where u.email = $1', ['once@confirm.test']))).length).toBe(0);
  }, 60_000);

  it('sign-in links others ask for the address do not use up the links to confirm it is you', async () => {
    let t = Date.now();
    const hub = await startHub({ now: () => new Date(t), trustProxy: true });
    const c = await new Client(hub).signIn('mine@confirm.test');
    await c.setUp('Mine Co');
    t += 11 * 60_000;
    // Sign-in requests for this address, each from a different network, until its sign-in links are used up.
    for (let i = 0; i < 6; i++) {
      await hub.app.request(`${BASE}/login`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE, 'X-Forwarded-For': `203.0.113.${i + 1}` }, body: 'email=mine%40confirm.test' });
    }
    const before = hub.mailer.sent.length;
    const asked = await c.post('/confirm/email', {});
    expect(asked.text).not.toContain('Too many links asked for');
    expect(hub.mailer.sent.slice(before).map((m) => [m.to, m.subject])).toEqual([['mine@confirm.test', 'Confirm it is you on Kirbege']]);
  }, 60_000);

  it('a sign-in link is not a confirmation: it opens a new session and ends the one the browser had', async () => {
    let t = Date.now();
    const hub = await startHub({ now: () => new Date(t) });
    const c = await new Client(hub).signIn('swap@confirm.test');
    const orgId = await c.setUp('Swap Co');
    t += 11 * 60_000;
    const before = c.jar.get('kb_session')!;
    // An ordinary sign-in link, used in the signed-in browser: a new session (so a session id never outlives a new
    // proof of identity), and the old one no longer works.
    const signIn = await createLoginToken(hub.db, 'swap@confirm.test', new Date(t));
    expect((await c.post('/auth/verify', { token: signIn })).res.status).toBe(303);
    const after = c.jar.get('kb_session')!;
    expect(after).not.toBe(before);
    expect(await sessionUser(hub.db, before, new Date(t))).toBeNull();
    expect((await c.post(`/o/${orgId}/settings/retention`, { days: '90' })).res.headers.get('location')).toBe(`/o/${orgId}/settings/data`);
  }, 60_000);
});

describe('passkeys', () => {
  it('adds a passkey after confirming, signs in with it on the sign-in page, and refuses replays and other origins', async () => {
    const hub = await startHub();
    const c = await new Client(hub).signIn('pk@passkey.test');
    const pk = await c.addPasskey('Work laptop');
    expect((await c.get('/account')).text).toContain('Work laptop');

    const fresh = new Client(hub, WIN);
    const login = await fresh.get('/login');
    // The sign-in page runs the passkey script; its CSP allows scripts from this origin only.
    expect(login.res.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(login.text).toContain('data-passkey="signin"');
    const o = await fresh.passkeyOptions('signin', { next: '/account' });
    expect(o.body.allowCredentials ?? []).toEqual([]);
    const response = pk.assert(o.body);
    const v = await fresh.passkeyVerify('signin', response);
    expect(v.body).toEqual({ redirect: '/account' });
    expect(fresh.jar.has('kb_session')).toBe(true);
    expect((await fresh.get('/account')).text).toMatch(/Passkey<\/td>/);
    // The same response again: its challenge is used up.
    const replay = await new Client(hub).passkeyVerify('signin', response);
    expect(replay.status).toBe(400);
    // A look-alike site's response (another origin) is refused.
    const o2 = await new Client(hub).passkeyOptions('signin');
    const phished = await new Client(hub).passkeyVerify('signin', pk.assert(o2.body, { origin: 'https://hub.test.evil.example' }));
    expect(phished.status).toBe(400);
    // Pages without passkeys run no script at all.
    expect((await fresh.get('/onboarding')).res.headers.get('content-security-policy')).not.toContain('script-src');
  }, 60_000);

  it('needs a recent confirmation to add one, refuses a passkey without user verification, and an unknown passkey', async () => {
    let t = Date.now();
    const hub = await startHub({ now: () => new Date(t) });
    const c = await new Client(hub).signIn('late@passkey.test');
    t += 11 * 60_000;
    expect((await c.get('/account')).text).toContain('/confirm?next=/account');
    const late = await c.passkeyOptions('register');
    expect(late.status).toBe(403);
    expect(late.body.error).toMatch(/Confirm it is you/);

    t = Date.now() + 12 * 60_000;
    const d = await new Client(hub).signIn('uv@passkey.test');
    const o = await d.passkeyOptions('register');
    const noUv = await d.passkeyVerify('register', new SoftPasskey('hub.test', BASE).register(o.body, { uv: false }), { name: 'x' });
    expect(noUv.status).toBe(400);

    const stranger = new SoftPasskey('hub.test', BASE);
    const so = await new Client(hub).passkeyOptions('signin');
    expect((await new Client(hub).passkeyVerify('signin', stranger.assert(so.body))).body.error).toMatch(/not registered/);
  }, 60_000);

  it('a passkey confirms an open session, and removing one is recorded', async () => {
    let t = Date.now();
    const hub = await startHub({ now: () => new Date(t) });
    const c = await new Client(hub).signIn('conf@passkey.test');
    const orgId = await c.setUp('PK Co');
    const pk = await c.addPasskey();
    t += 11 * 60_000;
    expect((await c.post(`/o/${orgId}/settings/retention`, { days: '90' })).res.headers.get('location')).toMatch(/^\/confirm/);
    expect((await c.get('/confirm')).text).toContain('data-passkey="confirm"');
    const o = await c.passkeyOptions('confirm', { next: `/o/${orgId}/settings` });
    expect((o.body.allowCredentials as unknown[]).length).toBe(1);
    expect((await c.passkeyVerify('confirm', pk.assert(o.body))).body).toEqual({ redirect: `/o/${orgId}/settings` });
    expect((await c.post(`/o/${orgId}/settings/retention`, { days: '90' })).res.headers.get('location')).toBe(`/o/${orgId}/settings/data`);
    const id = /\/account\/passkeys\/([0-9a-f-]{36})\/remove/.exec((await c.get('/account')).text)![1]!;
    await c.post(`/account/passkeys/${id}/remove`, {});
    const account = (await c.get('/account')).text;
    expect(account).toContain('You have no passkeys yet');
    expect(account).toContain('Removed a passkey');
  }, 60_000);
});

describe('Google and Microsoft', () => {
  it('signs in with Google: PKCE, state bound to this browser, signature, nonce and a verified email', async () => {
    const g = fakeOidc();
    const hub = await startHub({ google: { clientId: 'google-client', clientSecret: 'gs' }, oidcFetch: g.fetch });
    const c = new Client(hub);
    expect((await c.get('/login')).text).toContain('Continue with Google');
    const sp = await startOidc(c, 'google', '?next=/account');
    expect(sp.get('code_challenge_method')).toBe('S256');
    expect(sp.get('redirect_uri')).toBe(`${BASE}/auth/callback/google`);
    g.state.claims = googleClaims(sp);
    const cb = await c.get(`/auth/callback/google?state=${sp.get('state')}&code=abc`);
    expect(cb.res.headers.get('location')).toBe('/account');
    expect(g.state.tokenCalls[0]!.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await c.get('/account')).text).toContain('ana@acme.test');
    // The same callback again (state used up), or in another browser: refused.
    const again = await new Client(hub).get(`/auth/callback/google?state=${sp.get('state')}&code=abc`);
    expect(again.res.headers.get('location')).toBe('/login?failed=expired');
    const c2 = new Client(hub);
    const sp2 = await startOidc(c2, 'google');
    const attacker = new Client(hub);
    expect((await attacker.get(`/auth/callback/google?state=${sp2.get('state')}&code=abc`)).res.headers.get('location')).toBe('/login?failed=expired');
    expect(attacker.jar.has('kb_session')).toBe(false);
  }, 60_000);

  it('refuses an unverified email, a wrong nonce, a forged signature and a token for another app', async () => {
    const g = fakeOidc();
    const hub = await startHub({ google: { clientId: 'google-client', clientSecret: 'gs' }, oidcFetch: g.fetch });
    const attempt = async (claims: (sp: URLSearchParams) => Record<string, unknown>, key?: KeyObject) => {
      const c = new Client(hub);
      const sp = await startOidc(c, 'google');
      g.state.claims = claims(sp);
      g.state.key = key ?? rsa.privateKey;
      const { res } = await c.get(`/auth/callback/google?state=${sp.get('state')}&code=abc`);
      return { location: res.headers.get('location'), signedIn: c.jar.has('kb_session') };
    };
    expect(await attempt((sp) => googleClaims(sp, { email_verified: false }))).toEqual({ location: '/login?failed=unverified', signedIn: false });
    expect(await attempt((sp) => googleClaims(sp, { nonce: 'other' }))).toEqual({ location: '/login?failed=provider', signedIn: false });
    expect(await attempt((sp) => googleClaims(sp, { aud: 'someone-else' }))).toEqual({ location: '/login?failed=provider', signedIn: false });
    expect(await attempt((sp) => googleClaims(sp, { iss: 'https://evil.example' }))).toEqual({ location: '/login?failed=provider', signedIn: false });
    expect(await attempt((sp) => googleClaims(sp, { exp: now() - 3600 }))).toEqual({ location: '/login?failed=provider', signedIn: false });
    const forger = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    expect(await attempt((sp) => googleClaims(sp), forger)).toEqual({ location: '/login?failed=provider', signedIn: false });
    // The failure page says why in its own words only.
    expect((await new Client(hub).get('/login?failed=unverified')).text).toContain('does not show a verified email');
    expect((await new Client(hub).get('/login?failed=<script>')).text).not.toContain('<script>');
  }, 60_000);

  it('Microsoft: trusts the email only with xms_edov or a personal account; otherwise links from the Account page', async () => {
    const m = fakeOidc();
    const hub = await startHub({ microsoft: { clientId: 'ms-client', clientSecret: 'ms' }, oidcFetch: m.fetch });
    // A tenant admin can put any address in "email": without xms_edov it signs nobody in.
    const c = new Client(hub);
    let sp = await startOidc(c, 'microsoft');
    m.state.claims = msClaims(sp, { email: 'victim@acme.test' });
    expect((await c.get(`/auth/callback/microsoft?state=${sp.get('state')}&code=x`)).res.headers.get('location')).toBe('/login?failed=unverified');
    // An issuer for another tenant than the token names: refused.
    sp = await startOidc(c, 'microsoft');
    m.state.claims = msClaims(sp, { iss: 'https://login.microsoftonline.com/99999999-2222-3333-4444-555555555555/v2.0', xms_edov: true });
    expect((await c.get(`/auth/callback/microsoft?state=${sp.get('state')}&code=x`)).res.headers.get('location')).toBe('/login?failed=provider');
    // Verified domain owner: signs in.
    sp = await startOidc(c, 'microsoft');
    m.state.claims = msClaims(sp, { xms_edov: true });
    expect((await c.get(`/auth/callback/microsoft?state=${sp.get('state')}&code=x`)).res.headers.get('location')).toBe('/');
    expect((await c.get('/account')).text).toContain('bo@acme.test');
    // A personal Microsoft account: its email is Microsoft's own, trusted.
    const p = new Client(hub);
    sp = await startOidc(p, 'microsoft');
    m.state.claims = msClaims(sp, { tid: MSA_CONSUMER_TENANT, iss: `https://login.microsoftonline.com/${MSA_CONSUMER_TENANT}/v2.0`, oid: 'oid-personal', email: 'me@outlook.test' });
    expect((await p.get(`/auth/callback/microsoft?state=${sp.get('state')}&code=x`)).res.headers.get('location')).toBe('/');

    // Linking from the Account page: signed in by email, recently confirmed; matched on tid + oid from then on.
    const d = await new Client(hub).signIn('dee@acme.test');
    sp = await startOidc(d, 'microsoft', '?link=1');
    m.state.claims = msClaims(sp, { oid: 'oid-dee', email: 'whatever@acme.test' });
    expect((await d.get(`/auth/callback/microsoft?state=${sp.get('state')}&code=x`)).res.headers.get('location')).toBe('/account?done=linked');
    const e = new Client(hub);
    sp = await startOidc(e, 'microsoft');
    m.state.claims = msClaims(sp, { oid: 'oid-dee', email: 'changed@acme.test' });
    expect((await e.get(`/auth/callback/microsoft?state=${sp.get('state')}&code=x`)).res.headers.get('location')).toBe('/');
    expect((await e.get('/account')).text).toContain('dee@acme.test');
    // That Microsoft account cannot be linked to someone else as well.
    const f = await new Client(hub).signIn('eve@acme.test');
    sp = await startOidc(f, 'microsoft', '?link=1');
    m.state.claims = msClaims(sp, { oid: 'oid-dee' });
    expect((await f.get(`/auth/callback/microsoft?state=${sp.get('state')}&code=x`)).res.headers.get('location')).toBe('/account?failed=linked_elsewhere');
  }, 60_000);

  it('is off unless configured', async () => {
    const hub = await startHub();
    expect((await new Client(hub).get('/login')).text).not.toContain('Continue with Google');
    expect((await new Client(hub).get('/auth/google')).res.status).toBe(404);
  }, 60_000);
});

describe('organization sign-in rules', () => {
  it('requires a passkey when the organization says so; adding one is not enough, using it is; API tokens are unaffected', async () => {
    const hub = await startHub();
    const owner = await new Client(hub).signIn('own@rules.test');
    const orgId = await owner.setUp('Rules Co');
    await owner.post(`/o/${orgId}/settings/members`, { email: 'mem@rules.test', role: 'member' });
    // Not while the owner's own session would not meet it: they would lock themselves out.
    expect((await owner.post(`/o/${orgId}/settings/security/policy`, { policy: 'passkey' })).res.status).toBe(409);
    const ownerKey = await owner.addPasskey();
    // Adding a passkey needs only an email confirmation, so it does not count as signing in with one.
    expect((await owner.post(`/o/${orgId}/settings/security/policy`, { policy: 'passkey' })).res.status).toBe(409);
    await owner.usePasskey(ownerKey);
    expect((await owner.post(`/o/${orgId}/settings/security/policy`, { policy: 'passkey' })).res.status).toBe(303);
    const member = await new Client(hub).signIn('mem@rules.test');
    const blocked = await member.get(`/o/${orgId}/settings`);
    expect(blocked.res.status).toBe(403);
    expect(blocked.text).toContain('Rules Co needs a stronger sign-in');
    // Someone holding only the member's mailbox can sign in by link and add a passkey of their own, and even use it:
    // still refused, until an admin of the organization approves that passkey.
    const memberKey = await member.addPasskey();
    expect((await member.get(`/o/${orgId}/settings`)).res.status).toBe(403);
    await member.usePasskey(memberKey, `/o/${orgId}`);
    const unapproved = await member.get(`/o/${orgId}/settings`);
    expect(unapproved.res.status).toBe(403);
    expect(unapproved.text).toContain('Rules Co has not approved the passkey you used');
    expect((await member.post(`/o/${orgId}/passkey-request`, {})).res.status).toBe(303);
    const waiting = await member.get(`/o/${orgId}/settings`);
    expect(waiting.res.status).toBe(403);
    expect(waiting.text).toContain('waiting for an admin of Rules Co to approve it');
    // The owner's passkey was approved with the rule, so the owner can approve the member's.
    const settings = (await owner.get(`/o/${orgId}/settings`)).text;
    expect(settings).toContain('Passkeys waiting for approval');
    expect(settings).toContain('mem@rules.test');
    const pending = /security\/passkeys\/([0-9a-f-]{36})\/approve/.exec(settings)![1]!;
    expect((await owner.post(`/o/${orgId}/settings/security/passkeys/${pending}/approve`, {})).res.status).toBe(303);
    expect((await owner.get(`/o/${orgId}/settings`)).text).not.toContain('mem@rules.test</td>');
    expect(await hub.db.system((tx) => tx.query('select 1 from passkey_requests'))).toEqual([]); // answered
    expect((await member.get(`/o/${orgId}/settings`)).res.status).toBe(200);
    // An email-link session of the owner's is held to the rule too.
    const ownerByEmail = await new Client(hub, WIN).signIn('own@rules.test');
    expect((await ownerByEmail.get(`/o/${orgId}/audit`)).res.status).toBe(403);
    const log = (await owner.get(`/o/${orgId}/audit`)).text;
    expect(log).toContain('organization.sign_in_policy_changed');
    expect(log).toContain('organization.passkey_approval_requested');
    expect(log).toContain('organization.passkey_approved');
    expect(log).toContain('member.signed_in');
  }, 60_000);

  it('a passkey added with an approved one used in the same step is approved by the same organizations; one added after only a confirmed session is not', async () => {
    const hub = await startHub();
    const c = await new Client(hub).signIn('chain@rules.test');
    const orgId = await c.setUp('Chain Co');
    const first = await c.addPasskey('Laptop');
    expect((await c.get('/account')).text).toContain('<td>none yet</td>');
    await c.usePasskey(first);
    expect((await c.post(`/o/${orgId}/settings/security/policy`, { policy: 'passkey' })).res.status).toBe(303);
    expect((await c.get('/account')).text).toContain('approved by 1 organization');
    // Using the approved passkey earlier in the session is not enough: a stolen session cookie would be.
    await c.usePasskey(first);
    await c.addPasskey('Tablet');
    expect((await c.get('/account')).text.match(/approved by 1 organization/g)).toHaveLength(1);
    // Used in the same step as the addition, it carries its approvals over; the form offers that.
    expect((await c.get('/account')).text).toContain('name="vouch"');
    await c.addPasskey('Phone', first);
    expect((await c.get('/account')).text.match(/approved by 1 organization/g)).toHaveLength(2);
    // Another passkey of someone else's, or a vouch answer used twice, carries nothing and adds nothing.
    const vo = await c.passkeyOptions('confirm');
    const once = first.assert(vo.body);
    const r1 = await c.passkeyOptions('register');
    expect((await c.passkeyVerify('register', new SoftPasskey('hub.test', BASE).register(r1.body), { name: 'Again', vouch: once })).status).toBe(200);
    const r2 = await c.passkeyOptions('register');
    const replay = await c.passkeyVerify('register', new SoftPasskey('hub.test', BASE).register(r2.body), { name: 'Replay', vouch: once });
    expect(replay.status).toBe(400);
    expect((await c.get('/account')).text).not.toContain('Replay');
    // Another browser holding only the mailbox: its passkey is added, but no organization accepts it.
    const other = await new Client(hub, WIN).signIn('chain@rules.test');
    await other.addPasskey('Unknown');
    expect((await other.get('/account')).text).toContain('<td>none yet</td>');
    // The person hears of each passkey added, with what to do if it was not them.
    const mails = hub.mailer.sent.filter((m) => m.to === 'chain@rules.test' && m.subject === 'A passkey was added to your Kirbege account');
    expect(mails).toHaveLength(5);
    expect(mails.at(-1)!.text).toContain('"Unknown"');
    expect(mails.at(-1)!.text).toContain('sign out everywhere');
    // The email is sent after the change: a mail provider that is down does not turn a passkey that was added, or
    // removed, into an error page (addPasskey expects the redirect).
    const send = hub.mailer.send.bind(hub.mailer);
    hub.mailer.send = async () => { throw new Error('mail provider answered 503'); };
    try {
      await other.addPasskey('While mail is down');
      const account = (await other.get('/account')).text;
      expect(account).toContain('While mail is down');
      const id = /\/account\/passkeys\/([0-9a-f-]{36})\/remove/.exec(account)![1]!;
      const removed = await other.post(`/account/passkeys/${id}/remove`, {});
      expect(removed.res.status).toBe(303);
    } finally {
      hub.mailer.send = send;
    }
  }, 60_000);

  it('someone added without agreeing to it: nothing about their passkeys is shown until they ask, and removing them withdraws it', async () => {
    const hub = await startHub();
    const owner = await new Client(hub).signIn('own@nosy.test');
    const orgId = await owner.setUp('Nosy Co');
    await owner.usePasskey(await owner.addPasskey());
    expect((await owner.post(`/o/${orgId}/settings/security/policy`, { policy: 'passkey' })).res.status).toBe(303);
    // Someone with an account and a passkey here, in no organization, is added by an address anyone could type.
    const person = await new Client(hub).signIn('dana@elsewhere.test');
    const key = await person.addPasskey('Dana\'s work laptop');
    const add = async (email: string) => expect((await owner.post(`/o/${orgId}/settings/members`, { email, role: 'member' })).res.status).toBe(303);
    const security = async () => { const t = (await owner.get(`/o/${orgId}/settings`)).text; return t.slice(t.indexOf('Passkeys waiting for approval'), t.indexOf('id="smax"')); };
    const before = await security();
    expect(before).toContain('<p>None.</p>');
    await add('dana@elsewhere.test');
    expect(await security()).toBe(before); // before the fix: the passkey's name and the day it was added
    await add('nobody@elsewhere.test');
    expect(await security()).toBe(before); // the same for an address with no account
    // Signing in opens a person's oldest organization by itself: being sent there is not asking.
    await person.usePasskey(key);
    const front = (await person.get('/')).res.headers.get('location')!;
    expect(front).toContain(orgId);
    const refused = await person.get(front);
    expect(refused.res.status).toBe(403);
    expect(refused.text).toContain('Ask for this passkey to be approved');
    expect(refused.text).toContain('If you do not know Nosy Co, do nothing');
    expect(await security()).toBe(before);
    const [{ id }] = await hub.db.system((tx) => tx.query<{ id: string }>("select p.id from passkeys p join users u on u.id = p.user_id where u.email = 'dana@elsewhere.test'"));
    expect((await owner.post(`/o/${orgId}/settings/security/passkeys/${id}/approve`, {})).res.status).toBe(404);
    // A session that has used no passkey has none to ask for.
    const byEmail = await new Client(hub, WIN).signIn('dana@elsewhere.test');
    expect((await byEmail.post(`/o/${orgId}/passkey-request`, {})).res.status).toBe(403);
    expect(await security()).toBe(before);
    // Asked: shown, once however often.
    for (const _ of [1, 2]) expect((await person.post(`/o/${orgId}/passkey-request`, {})).res.status).toBe(303);
    expect((await security()).match(/work laptop/g)).toHaveLength(1);
    // Another organization they were added to sees nothing of it.
    const other = await new Client(hub).signIn('own@nosy-too.test');
    const otherOrg = await other.setUp('Nosy Too');
    await other.usePasskey(await other.addPasskey());
    expect((await other.post(`/o/${otherOrg}/settings/security/policy`, { policy: 'passkey' })).res.status).toBe(303);
    expect((await other.post(`/o/${otherOrg}/settings/members`, { email: 'dana@elsewhere.test', role: 'member' })).res.status).toBe(303);
    expect((await other.get(`/o/${otherOrg}/settings`)).text).not.toContain('work laptop');
    // Removed and added again: they have asked for nothing.
    const [{ user_id }] = await hub.db.system((tx) => tx.query<{ user_id: string }>('select user_id from passkeys where id = $1', [id]));
    expect((await owner.post(`/o/${orgId}/settings/members/${user_id}`, { remove: '1' })).res.status).toBe(303);
    await add('dana@elsewhere.test');
    expect(await security()).toBe(before);
  }, 60_000);

  it('an approval ends with the membership: someone removed and added again is asked for a new one; a member who stayed keeps theirs', async () => {
    const hub = await startHub();
    const owner = await new Client(hub).signIn('own@back.test');
    const orgId = await owner.setUp('Back Co');
    await owner.usePasskey(await owner.addPasskey());
    expect((await owner.post(`/o/${orgId}/settings/security/policy`, { policy: 'passkey' })).res.status).toBe(303);
    const join = async (email: string) => expect((await owner.post(`/o/${orgId}/settings/members`, { email, role: 'member' })).res.status).toBe(303);
    const person = async (email: string) => {
      await join(email);
      const client = await new Client(hub).signIn(email);
      const key = await client.addPasskey();
      await client.usePasskey(key);
      expect((await client.post(`/o/${orgId}/passkey-request`, {})).res.status).toBe(303);
      const [{ id, user_id }] = await hub.db.system((tx) => tx.query<{ id: string; user_id: string }>('select p.id, p.user_id from passkeys p join users u on u.id = p.user_id where u.email = $1', [email]));
      expect((await owner.post(`/o/${orgId}/settings/security/passkeys/${id}/approve`, {})).res.status).toBe(303);
      expect((await client.get(`/o/${orgId}`)).res.status).not.toBe(403);
      return { client, key, id, userId: user_id };
    };
    const leaver = await person('leaver@back.test');
    const stayer = await person('stayer@back.test');
    const approvals = () => hub.db.system((tx) => tx.query<{ passkey_id: string }>('select passkey_id from passkey_approvals where org_id = $1', [orgId])).then((rows) => rows.map((r) => r.passkey_id));
    expect(await approvals()).toEqual(expect.arrayContaining([leaver.id, stayer.id]));

    expect((await owner.post(`/o/${orgId}/settings/members/${leaver.userId}`, { remove: '1' })).res.status).toBe(303);
    expect(await approvals()).not.toContain(leaver.id);
    await join('leaver@back.test');
    // Before: the old approval still stood, so the session (and a new one with the same passkey) was let straight in.
    expect((await leaver.client.get(`/o/${orgId}`)).res.status).toBe(403);
    const again = await new Client(hub).signIn('leaver@back.test');
    await again.usePasskey(leaver.key);
    expect((await again.get(`/o/${orgId}`)).text).toContain('Ask for this passkey to be approved');
    // Nor does a passkey added on the old one's word carry an approval that ended.
    await again.addPasskey('Second laptop', leaver.key);
    expect(await approvals()).toHaveLength(2); // the owner's and the stayer's
    expect((await stayer.client.get(`/o/${orgId}`)).res.status).not.toBe(403);
    expect(await approvals()).toContain(stayer.id);
    // Approved anew, it counts again.
    expect((await again.post(`/o/${orgId}/passkey-request`, {})).res.status).toBe(303);
    expect((await owner.post(`/o/${orgId}/settings/security/passkeys/${leaver.id}/approve`, {})).res.status).toBe(303);
    expect((await again.get(`/o/${orgId}`)).res.status).not.toBe(403);
  }, 60_000);

  it('approving: only by an admin, only while a rule is on, only a member\'s passkey; removing an approved passkey stops it counting', async () => {
    const hub = await startHub();
    const owner = await new Client(hub).signIn('own@appr.test');
    const orgId = await owner.setUp('Appr Co');
    await owner.post(`/o/${orgId}/settings/members`, { email: 'mem@appr.test', role: 'member' });
    const member = await new Client(hub).signIn('mem@appr.test');
    const memberKey = await member.addPasskey();
    const [{ id }] = await hub.db.system((tx) => tx.query<{ id: string }>("select p.id from passkeys p join users u on u.id = p.user_id where u.email = 'mem@appr.test'"));
    // No rule yet: nothing to approve, and nothing listed.
    expect((await owner.get(`/o/${orgId}/settings`)).text).not.toContain('Passkeys waiting for approval');
    expect((await owner.post(`/o/${orgId}/settings/security/passkeys/${id}/approve`, {})).res.status).toBe(409);
    await owner.usePasskey(await owner.addPasskey());
    expect((await owner.post(`/o/${orgId}/settings/security/policy`, { policy: 'passkey' })).res.status).toBe(303);
    // Another organization's owner, with a rule of its own, cannot approve a passkey of someone not in it.
    const stranger = await new Client(hub).signIn('own@other.test');
    const other = await stranger.setUp('Other Co');
    await stranger.usePasskey(await stranger.addPasskey());
    expect((await stranger.post(`/o/${other}/settings/security/policy`, { policy: 'passkey' })).res.status).toBe(303);
    expect((await stranger.post(`/o/${other}/settings/security/passkeys/${id}/approve`, {})).res.status).toBe(404);
    expect((await stranger.get(`/o/${other}/settings`)).text).not.toContain('mem@appr.test');
    // Nor can the member approve their own.
    await member.usePasskey(memberKey);
    expect((await member.post(`/o/${orgId}/settings/security/passkeys/${id}/approve`, {})).res.status).toBe(403);
    expect(await hub.db.system((tx) => tx.query('select org_id from passkey_approvals where passkey_id = $1', [id]))).toEqual([]);
    // Nor an admin, before the member asks for it.
    expect((await owner.post(`/o/${orgId}/settings/security/passkeys/${id}/approve`, {})).res.status).toBe(404);
    expect((await member.post(`/o/${orgId}/passkey-request`, {})).res.status).toBe(303);
    expect((await owner.post(`/o/${orgId}/settings/security/passkeys/${id}/approve`, {})).res.status).toBe(303);
    expect((await member.get(`/o/${orgId}/settings`)).res.status).toBe(200);
    expect((await member.get('/account')).text).toContain('An organization approved a passkey');
    // Removed: the session that used it no longer meets the rule.
    await member.post(`/account/passkeys/${id}/remove`, {});
    expect((await member.get(`/o/${orgId}`)).res.status).toBe(403);
    expect(hub.mailer.sent.some((m) => m.to === 'mem@appr.test' && m.subject === 'A passkey was removed from your Kirbege account')).toBe(true);
  }, 60_000);

  it('ends a session older than the organization allows', async () => {
    let t = Date.now();
    const hub = await startHub({ now: () => new Date(t) });
    const c = await new Client(hub).signIn('short@rules.test');
    const orgId = await c.setUp('Short Co');
    await c.post(`/o/${orgId}/settings/security/session`, { hours: '8' });
    t += 7 * 3_600_000;
    expect((await c.get(`/o/${orgId}/settings`)).res.status).toBe(200);
    t += 2 * 3_600_000;
    const r = await c.get(`/o/${orgId}/settings`);
    expect(r.res.status).toBe(303);
    expect(r.res.headers.get('location')).toMatch(/^\/login/);
    expect((await c.get('/account')).res.status).toBe(303);
  }, 60_000);

  it('policy rules: sso lets owners in with a passkey only, and an sso session counts for its own organization only', () => {
    const approved = { id: 'k', approvedFor: ['A', 'B'] };
    const s = (method: 'email' | 'passkey' | 'sso', ssoOrgId: string | null = null, passkeyAt: Date | null = method === 'passkey' ? new Date() : null, passkey: { id: string; approvedFor: string[] } | null = passkeyAt ? approved : null) => ({ method, ssoOrgId, passkeyAt, passkey });
    const m = (role: 'owner' | 'member', signInPolicy: 'any' | 'passkey' | 'sso') => ({ orgId: 'A', role, signInPolicy });
    expect(meetsPolicy(m('member', 'any'), s('email'))).toBe(true);
    expect(meetsPolicy(m('member', 'passkey'), s('email'))).toBe(false);
    expect(meetsPolicy(m('member', 'passkey'), s('sso', 'A'))).toBe(true);
    expect(meetsPolicy(m('member', 'passkey'), s('sso', 'B'))).toBe(false);
    expect(meetsPolicy(m('member', 'sso'), s('passkey'))).toBe(false);
    expect(meetsPolicy(m('owner', 'sso'), s('passkey'))).toBe(true);
    expect(meetsPolicy(m('owner', 'sso'), s('email'))).toBe(false);
    // What counts is using a passkey (passkeyAt), not the method's name: one added in this session does not count,
    // and one used in a session another organization's single sign-on opened does.
    expect(meetsPolicy(m('member', 'passkey'), s('passkey', null, null))).toBe(false);
    expect(meetsPolicy(m('member', 'passkey'), s('sso', 'B', new Date()))).toBe(true);
    expect(meetsPolicy(m('owner', 'sso'), s('sso', 'B', new Date()))).toBe(true);
    // A passkey added with only an email confirmation counts only where an organization approved it.
    const added = { id: 'k', approvedFor: ['B'] };
    expect(meetsPolicy(m('member', 'passkey'), s('passkey', null, new Date(), added))).toBe(false);
    expect(meetsPolicy(m('member', 'passkey'), s('passkey', null, new Date(), { ...added, approvedFor: ['B', 'A'] }))).toBe(true);
    expect(meetsPolicy(m('owner', 'sso'), s('passkey', null, new Date(), added))).toBe(false);
    // Removed since (passkey_id set null): used, but no passkey left to count.
    expect(meetsPolicy(m('member', 'passkey'), s('passkey', null, new Date(), null))).toBe(false);
  });
});

describe('single sign-on and directory sync (WorkOS)', () => {
  async function ssoHub() {
    const w = fakeWorkos();
    const hub = await startHub({ workos: { apiKey: 'sk_test_x', clientId: 'client_x', webhookSecret: WEBHOOK_SECRET }, workosFetch: w.fetch });
    const owner = await new Client(hub).signIn('boss@acme.test');
    const orgId = await owner.setUp('Acme');
    await hub.db.system((tx) => tx.query("update organizations set plan = 'business' where id = $1", [orgId]));
    const saved = await owner.post(`/o/${orgId}/settings/security/sso`, { domains: 'acme.test', role: 'viewer' });
    expect(saved.res.status).toBe(303);
    return { w, hub, owner, orgId };
  }

  it('returns to next after single sign-on, and checks it again at the redirect', async () => {
    const { hub, orgId } = await ssoHub();
    const c = new Client(hub);
    const ok = new URL(await ssoStart(c, { email: 'cy@acme.test', next: `/o/${orgId}/settings` }));
    expect((await c.get(`/sso/callback?state=${ok.searchParams.get('state')}&code=c1`)).res.headers.get('location')).toBe(`/o/${orgId}/settings`);
    // A stored flow whose next was changed after /sso/start (a row written by a future bug, or by hand) cannot send
    // the browser to another site: the callback falls back to the organization.
    for (const evil of ['https://evil.test', '//evil.test', '/\\evil.test', 'javascript:alert(1)']) {
      const d = new Client(hub);
      const start = new URL(await ssoStart(d, { email: 'cy@acme.test' }));
      await hub.db.system((tx) => tx.query("update auth_flows set next = $1 where kind = 'sso'", [evil]));
      const cb = await d.get(`/sso/callback?state=${start.searchParams.get('state')}&code=c1`);
      expect(cb.res.headers.get('location'), evil).toBe(`/o/${orgId}`);
    }
  });

  it('sets up single sign-on, opens the setup pages, and signs people in at verified domains only', async () => {
    const { w, hub, owner, orgId } = await ssoHub();
    expect(w.state.calls.find((c) => c.method === 'POST' && c.url.endsWith('/organizations'))!.body).toEqual({ name: 'Acme', domain_data: [{ domain: 'acme.test', state: 'pending' }] });
    const portal = await owner.get(`/o/${orgId}/settings/security/portal?intent=sso`);
    expect(portal.res.headers.get('location')).toBe('https://setup.workos.test/portal/abc');
    // form-action stays 'self': /sso/start leaves for WorkOS (and the identity provider after it) by meta refresh.
    const login = await new Client(hub).get('/login');
    expect(login.res.headers.get('content-security-policy')).toContain("form-action 'self';");

    const c = new Client(hub);
    const authorize = new URL(await ssoStart(c, { email: 'cy@acme.test' }));
    expect(authorize.origin + authorize.pathname).toBe('https://api.workos.com/sso/authorize');
    expect(authorize.searchParams.get('organization')).toBe('org_ACME');
    const cb = await c.get(`/sso/callback?state=${authorize.searchParams.get('state')}&code=c1`);
    expect(cb.res.headers.get('location')).toBe(`/o/${orgId}`);
    // Joined as the default role, by single sign-on, in the audit log.
    expect((await c.get(`/o/${orgId}/settings`)).text).toContain('<h1>Settings</h1><p class="sub">Acme</p>');
    expect((await owner.get(`/o/${orgId}/audit`)).text).toContain('member.added');

    // A domain WorkOS has not verified: no sign-in by that email address; and if verification is withdrawn between
    // start and callback, the callback refuses, though the identity provider asserted the address.
    w.state.domains = [{ domain: 'acme.test', state: 'pending' }];
    expect(await ssoStart(new Client(hub), { email: 'cy@acme.test' })).toBe('/login?failed=sso_none');
    w.state.domains = [{ domain: 'acme.test', state: 'verified' }];
    const d = new Client(hub);
    const s2 = new URL(await ssoStart(d, { email: 'cy@acme.test' }));
    w.state.domains = [{ domain: 'acme.test', state: 'pending' }];
    expect((await d.get(`/sso/callback?state=${s2.searchParams.get('state')}&code=c2`)).res.headers.get('location')).toBe('/login?failed=sso_domain');
    // A profile for another WorkOS organization: refused.
    w.state.domains = [{ domain: 'acme.test', state: 'verified' }];
    w.state.profile = { id: 'prof_2', email: 'cy@acme.test', organization_id: 'org_OTHER' };
    const e = new Client(hub);
    const s3 = new URL(await ssoStart(e, { email: 'cy@acme.test' }));
    expect((await e.get(`/sso/callback?state=${s3.searchParams.get('state')}&code=c3`)).res.headers.get('location')).toBe('/login?failed=sso_org');
    // An address outside the organization's domains, even if verified elsewhere: refused.
    w.state.profile = { id: 'prof_3', email: 'ceo@other.test', organization_id: 'org_ACME' };
    const f = new Client(hub);
    const s4 = new URL(await ssoStart(f, { email: 'cy@acme.test' }));
    expect((await f.get(`/sso/callback?state=${s4.searchParams.get('state')}&code=c4`)).res.headers.get('location')).toBe('/login?failed=sso_domain');
    expect(await ssoStart(new Client(hub), { email: 'x@nosso.test' })).toBe('/login?failed=sso_none');
  }, 60_000);

  it('"single sign-on only" sends other sessions to sign in that way; owners may use a passkey', async () => {
    const { w, hub, owner, orgId } = await ssoHub();
    await owner.usePasskey(await owner.addPasskey());
    await owner.post(`/o/${orgId}/settings/members`, { email: 'm@acme.test', role: 'member' });
    expect((await owner.post(`/o/${orgId}/settings/security/policy`, { policy: 'sso' })).res.status).toBe(303);
    expect((await owner.get(`/o/${orgId}/settings`)).res.status).toBe(200);
    const m = await new Client(hub).signIn('m@acme.test');
    const blocked = await m.get(`/o/${orgId}/settings`);
    expect(blocked.res.status).toBe(403);
    expect(blocked.text).toContain('Continue with single sign-on');
    w.state.profile = { id: 'prof_m', email: 'm@acme.test', organization_id: 'org_ACME' };
    // The page's own form, as rendered: it carries the CSRF token of the member's email-link session.
    const answer = await m.submit(blocked.text, '/sso/start');
    expect(answer.res.status).toBe(200);
    const start = new URL(/content="0;url=([^"]+)"/.exec(answer.text)![1]!.replace(/&amp;/g, '&'));
    await m.get(`/sso/callback?state=${start.searchParams.get('state')}&code=x`);
    expect((await m.get(`/o/${orgId}/settings`)).res.status).toBe(200);
  }, 60_000);

  it('directory sync adds people, and removing them ends their membership and every session at once', async () => {
    const { hub, owner, orgId } = await ssoHub();
    const send = (event: string, data: Record<string, unknown>, id: string, sig?: string) => {
      const body = JSON.stringify({ id, event, data, created_at: new Date().toISOString() });
      return hub.app.request(`${BASE}/api/webhooks/workos`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'WorkOS-Signature': sig ?? signed(body) } });
    };
    const user = { id: 'directory_user_1', directory_id: 'directory_1', organization_id: 'org_ACME', email: 'dana@acme.test', state: 'active' };
    expect((await send('dsync.user.created', user, 'event_1', 't=1, v1=00')).status).toBe(401);
    expect((await send('dsync.user.created', user, 'event_1', signed('{}'))).status).toBe(401);
    const stale = Date.now() - 10 * 60_000;
    const staleBody = JSON.stringify({ id: 'event_0', event: 'dsync.user.created', data: user });
    expect((await hub.app.request(`${BASE}/api/webhooks/workos`, { method: 'POST', body: staleBody, headers: { 'WorkOS-Signature': signed(staleBody, stale) } })).status).toBe(401);
    expect((await send('dsync.user.created', user, 'event_1')).status).toBe(200);
    expect((await owner.get(`/o/${orgId}/settings/members`)).text).toContain('dana@acme.test');

    const dana = await new Client(hub).signIn('dana@acme.test');
    const laptop = await new Client(hub, WIN).signIn('dana@acme.test');
    expect((await dana.get(`/o/${orgId}/settings`)).res.status).toBe(200);
    // Most directories deactivate rather than delete.
    expect((await send('dsync.user.updated', { ...user, state: 'inactive' }, 'event_2')).status).toBe(200);
    expect((await dana.get('/account')).res.status).toBe(303);
    expect((await laptop.get('/account')).res.status).toBe(303);
    const again = await new Client(hub).signIn('dana@acme.test');
    expect((await again.get(`/o/${orgId}/settings`)).res.status).toBe(404);
    const log = (await owner.get(`/o/${orgId}/audit`)).text;
    expect(log).toContain('member.removed');
    // A replayed delivery changes nothing: Dana is not re-added by an old "created".
    expect(await (await send('dsync.user.created', user, 'event_1')).json()).toEqual({ ok: true, duplicate: true });
    // The owner is never removed by the directory: kept, and said so.
    await send('dsync.user.deleted', { ...user, email: 'boss@acme.test' }, 'event_3');
    expect((await owner.get(`/o/${orgId}/audit`)).text).toContain('member.deprovision_skipped');
  }, 60_000);

  it('a directory adds only addresses at the organization\'s verified domains, and signs out everywhere only people at them', async () => {
    const { w, hub, owner, orgId } = await ssoHub();
    const send = (event: string, data: Record<string, unknown>, id: string) => {
      const body = JSON.stringify({ id, event, data, created_at: new Date().toISOString() });
      return hub.app.request(`${BASE}/api/webhooks/workos`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'WorkOS-Signature': signed(body) } });
    };
    const base = { directory_id: 'directory_1', organization_id: 'org_ACME', state: 'active' };
    const members = async () => (await owner.get(`/o/${orgId}/settings/members`)).text;

    // A directory is the customer's own list, and a list can name anyone: another company's address is not added.
    const outside = await send('dsync.user.created', { ...base, id: 'du_out', email: 'ceo@rival.test' }, 'event_out');
    expect(await outside.json()).toEqual({ ok: true, ignored: true });
    expect(await members()).not.toContain('ceo@rival.test');
    expect(await hub.db.system((tx) => tx.query("select 1 from users where email = 'ceo@rival.test'"))).toEqual([]);
    // Nor an address at the organization's own domain while WorkOS has not verified it.
    w.state.domains = [{ domain: 'acme.test', state: 'pending' }];
    await send('dsync.user.created', { ...base, id: 'du_pending', email: 'early@acme.test' }, 'event_pending');
    expect(await members()).not.toContain('early@acme.test');
    w.state.domains = [{ domain: 'acme.test', state: 'verified' }];
    await send('dsync.user.created', { ...base, id: 'du_in', email: 'inside@acme.test' }, 'event_in');
    expect(await members()).toContain('inside@acme.test');
    // WorkOS cannot be asked: nobody is added, and the delivery is not taken as done (WorkOS sends it again).
    w.state.failing['GET /organizations/:id'] = 500;
    expect((await send('dsync.user.created', { ...base, id: 'du_later', email: 'later@acme.test' }, 'event_later')).status).toBe(500);
    delete w.state.failing['GET /organizations/:id'];
    expect((await send('dsync.user.created', { ...base, id: 'du_later', email: 'later@acme.test' }, 'event_later')).status).toBe(200);
    expect(await members()).toContain('later@acme.test');

    // A contractor with an address of their own, invited by hand, who also belongs to another organization.
    await owner.post(`/o/${orgId}/settings/members`, { email: 'pat@contractor.test', role: 'member' });
    const pat = await new Client(hub).signIn('pat@contractor.test');
    const own = await pat.setUp('Pat Consulting');
    // The directory lists them and then drops them: the membership here goes, their account and other work stay.
    await send('dsync.user.deleted', { ...base, id: 'du_pat', email: 'pat@contractor.test' }, 'event_pat');
    expect(await members()).not.toContain('pat@contractor.test');
    expect((await pat.get(`/o/${own}/settings`)).res.status).toBe(200); // still signed in
    expect((await pat.get(`/o/${orgId}/settings`)).res.status).toBe(404);
    const events = await hub.db.system((tx) => tx.query<{ action: string }>("select e.action from security_events e join users u on u.id = e.user_id where u.email = 'pat@contractor.test'"));
    expect(events.map((e) => e.action)).not.toContain('signed_out_everywhere');
    // Someone at the organization's own domain is signed out everywhere, as before.
    const inside = await new Client(hub).signIn('inside@acme.test');
    expect((await inside.get(`/o/${orgId}/settings`)).res.status).toBe(200);
    await send('dsync.user.deleted', { ...base, id: 'du_in', email: 'inside@acme.test' }, 'event_in_gone');
    expect((await inside.get('/account')).res.status).toBe(303);
  }, 60_000);

  it('a member an admin removed is not added back by signing in with single sign-on again', async () => {
    const { w, hub, owner, orgId } = await ssoHub();
    w.state.profile = { id: 'prof_bob', email: 'bob@acme.test', organization_id: 'org_ACME' };
    const signInBySso = async () => {
      const b = new Client(hub);
      const s = new URL(await ssoStart(b, { email: 'bob@acme.test' }));
      await b.get(`/sso/callback?state=${s.searchParams.get('state')}&code=b`);
      return b;
    };
    const bob = await signInBySso();
    expect((await bob.get(`/o/${orgId}/settings`)).res.status).toBe(200);
    const bobId = (await hub.db.system((tx) => tx.query<{ id: string }>("select id from users where email = 'bob@acme.test'")))[0]!.id;
    expect((await owner.post(`/o/${orgId}/settings/members/${bobId}`, { remove: "1" })).res.status).toBe(303);
    const back = await signInBySso();
    expect(back.jar.has('kb_session')).toBe(true);
    expect((await back.get(`/o/${orgId}/settings`)).res.status).toBe(404);
  }, 60_000);

  it('sign-ins by email domain go only to an organization whose domain WorkOS verified, not one that just lists it', async () => {
    const w = fakeWorkos();
    const hub = await startHub({ workos: { apiKey: 'sk_test_x', clientId: 'client_x' }, workosFetch: w.fetch });
    const setUp = async (email: string, name: string, workosId: string) => {
      const o = await new Client(hub).signIn(email);
      const id = await o.setUp(name);
      await hub.db.system((tx) => tx.query("update organizations set plan = 'business' where id = $1", [id]));
      w.state.nextOrgId = workosId;
      expect((await o.post(`/o/${id}/settings/security/sso`, { domains: 'bigcorp.test' })).res.status).toBe(303);
      return id;
    };
    // The squatter sets up first and lists BigCorp's domain; WorkOS never verifies it for them.
    w.state.byOrg.org_SQUAT = [{ domain: 'bigcorp.test', state: 'pending' }];
    await setUp('x@squatter.test', 'Squatter', 'org_SQUAT');
    w.state.byOrg.org_BIG = [{ domain: 'bigcorp.test', state: 'verified' }];
    await setUp('it@bigcorp.test', 'BigCorp', 'org_BIG');
    const to = new URL(await ssoStart(new Client(hub), { email: 'ann@bigcorp.test' }));
    expect(to.searchParams.get('organization')).toBe('org_BIG');
  }, 60_000);

  it('a directory event that fails part-way is done again when WorkOS retries it', async () => {
    const { hub, owner, orgId } = await ssoHub();
    const body = JSON.stringify({ id: 'event_retry', event: 'dsync.user.created', data: { id: 'du_r', organization_id: 'org_ACME', email: 'rita@acme.test', state: 'active' } });
    const send = () => hub.app.request(`${BASE}/api/webhooks/workos`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'WorkOS-Signature': signed(body) } });
    // A failure while adding the person (here, a trigger standing in for a database error).
    await hub.db.system(async (tx) => {
      await tx.query("create or replace function fail_once() returns trigger language plpgsql as $$ begin raise exception 'down'; end $$");
      await tx.query('create trigger fail_once before insert on memberships for each row execute function fail_once()');
    });
    expect((await send()).status).toBe(500);
    await hub.db.system(async (tx) => { await tx.query('drop trigger fail_once on memberships'); await tx.query('drop function fail_once()'); });
    expect(await (await send()).json()).toEqual({ ok: true });
    expect((await owner.get(`/o/${orgId}/settings/members`)).text).toContain('rita@acme.test');
  }, 60_000);

  it('a passkey added in a session opened by one organization\'s single sign-on is approved there; another organization\'s rule needs its own approval', async () => {
    const { w, hub, orgId } = await ssoHub();
    w.state.profile = { id: 'prof_cy', email: 'cy@acme.test', organization_id: 'org_ACME' };
    const cy = new Client(hub);
    const s = new URL(await ssoStart(cy, { email: 'cy@acme.test' }));
    await cy.get(`/sso/callback?state=${s.searchParams.get('state')}&code=cy`);
    expect((await cy.get(`/o/${orgId}/settings`)).res.status).toBe(200);
    const pk = await cy.addPasskey();
    // Organization B, which cy also belongs to, requires a passkey.
    const bOwner = await new Client(hub).signIn('own@b.test');
    const orgB = await bOwner.setUp('B Co');
    await bOwner.post(`/o/${orgB}/settings/members`, { email: 'cy@acme.test', role: 'member' });
    await bOwner.usePasskey(await bOwner.addPasskey());
    expect((await bOwner.post(`/o/${orgB}/settings/security/policy`, { policy: 'passkey' })).res.status).toBe(303);
    expect((await cy.get(`/o/${orgB}/settings`)).res.status).toBe(403);
    await cy.usePasskey(pk, `/o/${orgB}`);
    expect((await cy.get(`/o/${orgB}/settings`)).text).toContain('B Co has not approved the passkey you used');
    expect((await cy.post(`/o/${orgB}/passkey-request`, {})).res.status).toBe(303);
    expect((await cy.get(`/o/${orgB}/settings`)).text).toContain('waiting for an admin of B Co');
    // Acme's single sign-on vouched for it, so it is approved for Acme, and B approves it for itself.
    expect((await cy.get('/account')).text).toContain('approved by 1 organization');
    const pending = /security\/passkeys\/([0-9a-f-]{36})\/approve/.exec((await bOwner.get(`/o/${orgB}/settings`)).text)![1]!;
    expect((await bOwner.post(`/o/${orgB}/settings/security/passkeys/${pending}/approve`, {})).res.status).toBe(303);
    expect((await cy.get(`/o/${orgB}/settings`)).res.status).toBe(200);
    // Still signed in by single sign-on for Acme.
    expect((await cy.get(`/o/${orgId}/settings`)).res.status).toBe(200);
  }, 60_000);

  it('when WorkOS fails or the person cancels, sign-in ends on the sign-in page with the reason, and nothing is half done', async () => {
    const { w, hub } = await ssoHub();
    // WorkOS down while checking the domain at the start.
    w.state.failing['GET /organizations/:id'] = 500;
    expect(await ssoStart(new Client(hub), { email: 'cy@acme.test' })).toBe('/login?failed=provider');
    delete w.state.failing['GET /organizations/:id'];
    // The code exchange refused at the callback.
    w.state.failing['POST /sso/token'] = 400;
    const a = new Client(hub);
    const s1 = new URL(await ssoStart(a, { email: 'cy@acme.test' }));
    expect((await a.get(`/sso/callback?state=${s1.searchParams.get('state')}&code=bad`)).res.headers.get('location')).toMatch(/^\/login\?failed=provider&next=/);
    expect(a.jar.has('kb_session')).toBe(false);
    delete w.state.failing['POST /sso/token'];
    // Cancelled at the identity provider.
    const b = new Client(hub);
    const s2 = new URL(await ssoStart(b, { email: 'cy@acme.test' }));
    expect((await b.get(`/sso/callback?state=${s2.searchParams.get('state')}&error=access_denied`)).res.headers.get('location')).toMatch(/^\/login\?failed=declined/);
    // Its state is used up: the same callback again is refused as expired.
    expect((await b.get(`/sso/callback?state=${s2.searchParams.get('state')}&code=c`)).res.headers.get('location')).toBe('/login?failed=expired');
    // A callback from a browser that never started one.
    expect((await new Client(hub).get('/sso/callback?state=made-up&code=c')).res.headers.get('location')).toBe('/login?failed=expired');
    const login = (await new Client(hub).get('/login?failed=provider')).text;
    expect(login).toContain('did not confirm who you are');
  }, 60_000);

  it('setup refuses bad domains and says when WorkOS fails, without showing the API key; the setup pages need setup first', async () => {
    const w = fakeWorkos();
    const hub = await startHub({ workos: { apiKey: 'sk_test_x', clientId: 'client_x' }, workosFetch: w.fetch });
    const owner = await new Client(hub).signIn('boss@setup.test');
    const orgId = await owner.setUp('Setup Co');
    await hub.db.system((tx) => tx.query("update organizations set plan = 'business' where id = $1", [orgId]));
    // Before setup, the portal has no WorkOS organization to open.
    expect((await owner.get(`/o/${orgId}/settings/security/portal?intent=sso`)).text).toContain('Set up single sign-on first');
    for (const domains of ['', 'not a domain', 'localhost', 'a.test, http://b.test', Array.from({ length: 11 }, (_, i) => `d${i}.test`).join(' ')]) {
      const r = await owner.post(`/o/${orgId}/settings/security/sso`, { domains });
      expect(r.res.status, domains).toBe(400);
      expect(r.text).toContain('Enter up to 10 email domains');
    }
    expect(w.state.calls).toHaveLength(0);
    w.state.failing['POST /organizations'] = 422;
    const failed = await owner.post(`/o/${orgId}/settings/security/sso`, { domains: 'setup.test' });
    expect(failed.res.status).toBe(409);
    expect(failed.text).toContain('Single sign-on could not be saved: WorkOS: something broke at WorkOS');
    expect(failed.text).not.toContain('sk_test_x');
    delete w.state.failing['POST /organizations'];
    // Duplicates and case are tidied before they are sent.
    expect((await owner.post(`/o/${orgId}/settings/security/sso`, { domains: 'Setup.test setup.test, other.test' })).res.status).toBe(303);
    expect(w.state.calls.at(-1)!.body).toEqual({ name: 'Setup Co', domain_data: [{ domain: 'setup.test', state: 'pending' }, { domain: 'other.test', state: 'pending' }] });
    expect((await owner.get(`/o/${orgId}/settings/security/portal?intent=billing`)).res.status).toBe(400);
    w.state.failing['POST /portal/generate_link'] = 500;
    expect((await owner.get(`/o/${orgId}/settings/security/portal?intent=dsync`)).text).toContain('WorkOS could not open the setup page');
  }, 60_000);

  it('the directory webhook refuses what is not a signed WorkOS event and ignores what is not for it', async () => {
    const { hub } = await ssoHub();
    const post = (body: string, sig = signed(body)) => hub.app.request(`${BASE}/api/webhooks/workos`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'WorkOS-Signature': sig } });
    expect((await post('not json')).status).toBe(400);
    expect((await post(JSON.stringify({ id: 'e1', event: 'dsync.user.created' }))).status).toBe(400);
    expect((await post('{}', '')).status).toBe(401);
    const ignored = async (event: string, data: Record<string, unknown>, id: string) => expect(await (await post(JSON.stringify({ id, event, data }))).json()).toEqual({ ok: true, ignored: true });
    await ignored('connection.activated', { id: 'conn_1' }, 'e2');
    await ignored('dsync.user.created', { organization_id: 'org_NOBODY', email: 'x@acme.test', state: 'active' }, 'e3');
    await ignored('dsync.user.created', { organization_id: 'org_ACME', state: 'active' }, 'e4');
    const big = JSON.stringify({ id: 'e5', event: 'dsync.user.created', data: { pad: 'x'.repeat(300 * 1024) } });
    expect((await post(big)).status).toBe(413);
    // Without a webhook secret the endpoint does not exist.
    const bare = await startHub({ workos: { apiKey: 'sk_test_x', clientId: 'client_x' }, workosFetch: fakeWorkos().fetch });
    expect((await bare.app.request(`${BASE}/api/webhooks/workos`, { method: 'POST', body: '{}' })).status).toBe(404);
  }, 60_000);

  it('is paid: Business and Enterprise, or the add-on on Starter and Growth; HUB_SSO_EVERY_PLAN lifts it', () => {
    expect(ssoAllowed({ plan: 'trial', ssoAddon: false })).toBe(false);
    expect(ssoAllowed({ plan: 'trial', ssoAddon: true })).toBe(false);
    expect(ssoAllowed({ plan: 'starter', ssoAddon: false })).toBe(false);
    expect(ssoAllowed({ plan: 'growth', ssoAddon: true })).toBe(true);
    expect(ssoAllowed({ plan: 'business', ssoAddon: false })).toBe(true);
    expect(ssoAllowed({ plan: 'enterprise', ssoAddon: false })).toBe(true);
    expect(ssoAllowed({ plan: 'trial', ssoAddon: false }, true)).toBe(true);
    expect(effectivePolicy('sso', false)).toBe('passkey');
    expect(effectivePolicy('sso', true)).toBe('sso');
    expect(effectivePolicy('any', false)).toBe('any');
  });

  it('refuses setup on a plan without it, and allows it with the add-on or on a self-hosted licence', async () => {
    const w = fakeWorkos();
    const hub = await startHub({ workos: { apiKey: 'sk_test_x', clientId: 'client_x' }, workosFetch: w.fetch });
    const owner = await new Client(hub).signIn('boss@starter.test');
    const orgId = await owner.setUp('Starter Co');
    await hub.db.system((tx) => tx.query("update organizations set plan = 'starter' where id = $1", [orgId]));
    const settings = (await owner.get(`/o/${orgId}/settings`)).text;
    expect(settings).toContain('an add-on on your plan, $150 a month');
    expect(settings).not.toContain('Set up single sign-on');
    expect((await owner.post(`/o/${orgId}/settings/security/sso`, { domains: 'starter.test' })).res.status).toBe(403);
    expect((await owner.get(`/o/${orgId}/settings/security/portal?intent=sso`)).res.status).toBe(403);
    expect(w.state.calls).toHaveLength(0);

    await hub.db.system((tx) => tx.query('update organizations set sso_addon = true where id = $1', [orgId]));
    expect((await owner.get(`/o/${orgId}/settings`)).text).toContain('Set up single sign-on');
    expect((await owner.post(`/o/${orgId}/settings/security/sso`, { domains: 'starter.test' })).res.status).toBe(303);

    const selfHosted = await startHub({ workos: { apiKey: 'sk_test_x', clientId: 'client_x' }, workosFetch: fakeWorkos().fetch, ssoEveryPlan: true });
    const o2 = await new Client(selfHosted).signIn('boss@self.test');
    const org2 = await o2.setUp('Self Co');
    expect((await o2.post(`/o/${org2}/settings/security/sso`, { domains: 'self.test' })).res.status).toBe(303);
  }, 60_000);

  it('after a downgrade: no sign-in by single sign-on, "sso only" asks for a passkey, the directory still removes people', async () => {
    const { hub, owner, orgId } = await ssoHub();
    await owner.usePasskey(await owner.addPasskey());
    await owner.post(`/o/${orgId}/settings/members`, { email: 'm@acme.test', role: 'member' });
    expect((await owner.post(`/o/${orgId}/settings/security/policy`, { policy: 'sso' })).res.status).toBe(303);
    await hub.db.system((tx) => tx.query("update organizations set plan = 'growth' where id = $1", [orgId]));

    expect(await ssoStart(new Client(hub), { email: 'cy@acme.test' })).toBe('/login?failed=sso_plan');
    // The member is asked for a passkey, and not offered single sign-on.
    const m = await new Client(hub).signIn('m@acme.test');
    const blocked = await m.get(`/o/${orgId}/settings`);
    expect(blocked.res.status).toBe(403);
    expect(blocked.text).toContain('passkey');
    expect(blocked.text).not.toContain('Continue with single sign-on');
    expect((await owner.get(`/o/${orgId}/settings`)).text).toContain('not included in your plan');

    const send = (event: string, data: Record<string, unknown>, id: string) => {
      const body = JSON.stringify({ id, event, data });
      return hub.app.request(`${BASE}/api/webhooks/workos`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'WorkOS-Signature': signed(body) } });
    };
    const base = { id: 'directory_user_9', organization_id: 'org_ACME', state: 'active' };
    await send('dsync.user.created', { ...base, email: 'new@acme.test' }, 'event_new');
    expect((await owner.get(`/o/${orgId}/settings/members`)).text).not.toContain('new@acme.test');
    await send('dsync.user.deleted', { ...base, email: 'm@acme.test' }, 'event_gone');
    expect((await owner.get(`/o/${orgId}/audit`)).text).toContain('member.removed');
  }, 60_000);
});

describe('sessions, devices and the record of sign-ins', () => {
  it('lists sessions, ends another one, emails a sign-in from a new device, and writes sign-ins to the audit log', async () => {
    const hub = await startHub();
    const mac = await new Client(hub, MAC).signIn('dev@devices.test');
    const orgId = await mac.setUp('Device Co');
    // First sign-in ever: no "new device" email. A second browser: one.
    expect(hub.mailer.sent.filter((m) => m.subject.startsWith('New sign-in'))).toHaveLength(0);
    const win = await new Client(hub, WIN).signIn('dev@devices.test');
    const alerts = hub.mailer.sent.filter((m) => m.subject.startsWith('New sign-in'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.text).toContain('Firefox on Windows');
    expect(alerts[0]!.text).toContain('http://hub.test/account');
    // Signing in again on a known device: no email.
    await mac.signIn('dev@devices.test');
    expect(hub.mailer.sent.filter((m) => m.subject.startsWith('New sign-in'))).toHaveLength(1);

    const account = (await mac.get('/account')).text;
    expect(account).toContain('Chrome on macOS');
    expect(account).toContain('this browser');
    expect(account).toContain('Firefox on Windows');
    const other = /\/account\/sessions\/([0-9a-f-]{36})\/end/.exec(account)![1]!;
    await mac.post(`/account/sessions/${other}/end`, {});
    expect((await win.get('/account')).res.status).toBe(303);
    expect((await mac.get('/account')).res.status).toBe(200);
    // Another user cannot end this user's sessions by id.
    const eve = await new Client(hub).signIn('eve@devices.test');
    const mine = /\/account\/sessions\/([0-9a-f-]{36})\/end/.exec((await (await new Client(hub, WIN).signIn('dev@devices.test')).get('/account')).text)![1]!;
    await eve.post(`/account/sessions/${mine}/end`, {});
    expect((await mac.get('/account')).res.status).toBe(200);

    const log = (await mac.get(`/o/${orgId}/audit`)).text;
    expect(log).toContain('member.signed_in');
    expect((await mac.get('/account')).text).toContain('Signed in');
    await mac.post('/logout', {});
    expect(mac.jar.has('kb_session')).toBe(false);
  }, 60_000);
});
