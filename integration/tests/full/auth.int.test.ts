/**
 * Sign-in and sessions through the real HTTP interface: the email link (opened, then pressed: a mail scanner's GET
 * signs nobody in), single use; origin and CSRF checks; cookie and security headers; confirming it is you before
 * sensitive changes; passkeys (a software authenticator making real WebAuthn responses); signing out everywhere.
 */
import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { SoftPasskey } from '../../../apps/hub/test/webauthn-authenticator.js';
import { env, uid } from '../../lib/env.js';
import { HubBrowser, sql, type Org } from '../../lib/hub.js';
import { emailsTo, waitForEmail } from '../../lib/stubs.js';

const id = uid();
const sessionHash = (b: HubBrowser) => createHash('sha256').update(b.cookie.replace('kb_session=', '')).digest('hex');

describe('email link sign-in', () => {
  it('opening the link does not sign in; pressing the button does, once', async () => {
    const email = `link-${id}@auth.it.test`;
    const b = new HubBrowser();
    expect((await b.post('/login', { email })).status).toBe(200);
    const mail = await waitForEmail(email, (m) => m.subject === 'Your Kirbege sign-in link');
    const link = HubBrowser.linkIn(mail.text);
    const opened = await b.get(`${link.pathname}${link.search}`);
    expect(opened.status).toBe(200);
    expect(b.cookie).toBe('');
    const token = link.searchParams.get('token')!;
    const signed = await b.post('/auth/verify', { token });
    expect(signed.status).toBe(303);
    expect(b.cookie).toMatch(/^kb_session=kbs_/);
    const again = await new HubBrowser().post('/auth/verify', { token });
    expect(again.status).toBe(400);
  });

  it('the same answer for any address (no enumeration), and a bad link is refused', async () => {
    const a = await new HubBrowser().post('/login', { email: `nobody-${id}@auth.it.test` });
    const b = await new HubBrowser().post('/login', { email: 'not an email' });
    expect(a.status).toBe(200);
    expect(b.status).toBe(400);
    expect((await new HubBrowser().post('/auth/verify', { token: 'kbl_short' })).status).toBe(400);
  });

  it('pages need a session and send you back after signing in', async () => {
    const r = await new HubBrowser().get('/o/00000000-0000-0000-0000-000000000000/settings');
    expect(r.status).toBe(303);
    expect(r.location).toMatch(/^\/login\?next=/);
  });

  it('the session cookie is HttpOnly and SameSite=Lax; every page has a strict CSP', async () => {
    const email = `cookie-${id}@auth.it.test`;
    await new HubBrowser().post('/login', { email });
    const link = HubBrowser.linkIn((await waitForEmail(email)).text);
    const res = await fetch(`${env.main}/auth/verify`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ token: link.searchParams.get('token')! }), headers: { Origin: new URL(env.main).origin, 'Content-Type': 'application/x-www-form-urlencoded' } });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('kb_session='))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    const page = await fetch(`${env.main}/login`);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
});

describe('form protections', () => {
  let b: HubBrowser;
  let org: Org;
  beforeAll(async () => {
    b = await new HubBrowser().signIn(`forms-${id}@auth.it.test`);
    org = await b.setUp(`Forms ${id}`);
  });

  it('a post from another site is refused, signed in or not', async () => {
    expect((await b.post(`${org.settings}/projects`, { name: 'x' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await new HubBrowser().post('/login', { email: `x-${id}@auth.it.test` }, { origin: 'https://evil.example' })).status).toBe(403);
    // Without a session the post must show it came from this hub: no Origin and no Referer is refused.
    expect((await new HubBrowser().post('/login', { email: `x-${id}@auth.it.test` }, { origin: null })).status).toBe(403);
  });

  it('a signed-in post without the CSRF token is refused', async () => {
    expect((await b.post(`${org.settings}/projects`, { name: 'x' }, { csrf: false })).status).toBe(403);
  });

  it('sensitive changes need a recent confirmation; an emailed link confirms this session', async () => {
    await sql('hub_main', "update sessions set confirmed_at = now() - interval '1 hour' where token_hash = $1", [sessionHash(b)]);
    const refused = await b.post(`${org.settings}/members`, { email: `new-${id}@auth.it.test`, role: 'member' });
    expect(refused.status).toBe(303);
    expect(refused.location).toMatch(/^\/confirm/);
    await b.confirmByEmail();
    expect((await b.post(`${org.settings}/members`, { email: `new-${id}@auth.it.test`, role: 'member' })).status).toBe(303);
    expect((await sql('hub_main', 'select 1 from memberships m join users u on u.id = m.user_id where u.email = $1', [`new-${id}@auth.it.test`])).length).toBe(1);
  });
});

describe('passkeys', () => {
  const email = `passkey-${id}@auth.it.test`;
  const rp = new URL(env.main);
  const pk = new SoftPasskey(rp.hostname, rp.origin);
  const options = async (b: HubBrowser, purpose: string, extra: Record<string, string> = {}) => {
    const r = await b.post('/auth/passkey/options', { purpose, ...extra });
    return { status: r.status, body: JSON.parse(r.text) as { challenge: string; error?: string } };
  };
  const verify = async (b: HubBrowser, purpose: string, response: string, extra: Record<string, string> = {}) => {
    const r = await b.post('/auth/passkey/verify', { purpose, response, ...extra });
    return { status: r.status, body: JSON.parse(r.text) as { redirect?: string; error?: string } };
  };

  it('registers a passkey, signs in with it in a new browser, and confirms with it', async () => {
    const b = await new HubBrowser().signIn(email);
    const reg = await options(b, 'register');
    expect(reg.status).toBe(200);
    expect((await verify(b, 'register', pk.register(reg.body), { name: 'Integration key' })).body).toEqual({ redirect: '/account?done=added' });
    expect((await b.get('/account')).text).toContain('Integration key');

    const fresh = new HubBrowser();
    const o = await options(fresh, 'signin');
    const v = await verify(fresh, 'signin', pk.assert(o.body, { counter: 1 }));
    expect(v.status).toBe(200);
    expect(v.body.redirect).toBe('/');
    expect(fresh.cookie).toMatch(/^kb_session=kbs_/);
    expect((await fresh.get('/account')).status).toBe(200);

    const c = await options(fresh, 'confirm');
    expect((await verify(fresh, 'confirm', pk.assert(c.body, { counter: 2 }))).status).toBe(200);
  });

  it('a response for another site, or a replayed one, is refused', async () => {
    const fresh = new HubBrowser();
    const o = await options(fresh, 'signin');
    expect((await verify(fresh, 'signin', pk.assert(o.body, { origin: 'https://evil.example', counter: 3 }))).status).toBeGreaterThanOrEqual(400);
    const o2 = await options(fresh, 'signin');
    const response = pk.assert(o2.body, { counter: 4 });
    expect((await verify(fresh, 'signin', response)).status).toBe(200);
    expect((await verify(new HubBrowser(), 'signin', response)).status).toBeGreaterThanOrEqual(400);
  });
});

describe('signing out', () => {
  it('sign out ends this session; sign out everywhere ends the others too', async () => {
    const email = `out-${id}@auth.it.test`;
    const one = await new HubBrowser().signIn(email);
    const two = await new HubBrowser().signIn(email);
    const three = await new HubBrowser().signIn(email);
    expect((await one.post('/logout')).status).toBe(303);
    expect((await one.get('/account')).status).toBe(303);
    expect((await two.get('/account')).status).toBe(200);
    const cookieOfThree = three.cookie;
    expect((await two.post('/logout-all')).status).toBe(303);
    const stale = new HubBrowser();
    stale.cookie = cookieOfThree;
    expect((await stale.get('/account')).status).toBe(303);
    expect((await emailsTo(email)).filter((m) => m.subject === 'Your Kirbege sign-in link').length).toBe(3);
  });
});
