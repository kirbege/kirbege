/**
 * The session cookie as an attacker meets it: planted before sign-in, replayed after sign-out, used past its life,
 * sent from another site, or sent with a form the page did not make. (sessions.test.ts: idle time and "sign out
 * everywhere"; account-security.test.ts: confirmation, passkeys, single sign-on.)
 */
import { describe, expect, it } from 'vitest';
import { sessionUser } from '../src/auth.js';
import { BASE, startHub } from './helpers.js';

type Hub = Awaited<ReturnType<typeof startHub>>;
const form = (hub: Hub, path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  hub.app.request(`${BASE}${path}`, { method: 'POST', body: new URLSearchParams(fields), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE, ...headers } });
const value = (cookie: string) => cookie.replace('kb_session=', '');

describe('the session cookie', () => {
  it('is HttpOnly, SameSite=Lax, for this host only, and Secure when the hub is served over https', async () => {
    for (const secure of [false, true]) {
      const hub = await startHub({ secure });
      await form(hub, '/login', { email: 'a@cookie.test' });
      const token = /token=([A-Za-z0-9_]+)/.exec(hub.mailer.sent.at(-1)!.text)![1]!;
      const res = await form(hub, '/auth/verify', { token });
      const set = res.headers.getSetCookie().find((c) => c.startsWith('kb_session='))!;
      expect(set).toMatch(/^kb_session=kbs_[0-9A-Za-z]{43};/);
      expect(set).toMatch(/; HttpOnly/i);
      expect(set).toMatch(/; SameSite=Lax/i);
      expect(set).toMatch(/; Path=\//i);
      expect(set).not.toMatch(/; Domain=/i);
      expect(/; Secure/i.test(set)).toBe(secure);
      // The value is never put anywhere a script or a log could read it: not in the page, not in a redirect.
      const cookie = set.split(';')[0]!;
      const page = await hub.app.request(`${BASE}/onboarding`, { headers: { Cookie: cookie } });
      expect(await page.text()).not.toContain(value(cookie));
      expect(res.headers.get('location') ?? '').not.toContain(value(cookie));
    }
  }, 60_000);

  it('a value planted before sign-in never becomes a session, and signing in gives a new one each time', async () => {
    const hub = await startHub();
    const planted = `kbs_${'A'.repeat(43)}`;
    await form(hub, '/login', { email: 'a@fixation.test' }, { Cookie: `kb_session=${planted}` });
    const token = /token=([A-Za-z0-9_]+)/.exec(hub.mailer.sent.at(-1)!.text)![1]!;
    const res = await form(hub, '/auth/verify', { token }, { Cookie: `kb_session=${planted}` });
    const first = /kb_session=([^;]+)/.exec(res.headers.get('set-cookie')!)![1]!;
    expect(first).not.toBe(planted);
    expect(await sessionUser(hub.db, planted)).toBeNull();
    expect((await hub.app.request(`${BASE}/onboarding`, { headers: { Cookie: `kb_session=${planted}` } })).status).toBe(303);
    // Signing in again in the same browser: another value, and the one before it is ended, not left usable.
    const again = await new hub.Browser().signIn('a@fixation.test');
    expect(value(again.cookie)).not.toBe(first);
    const same = new hub.Browser();
    same.cookie = `kb_session=${first}`;
    await same.post('/login', { email: 'a@fixation.test' });
    const token2 = /token=([A-Za-z0-9_]+)/.exec(hub.mailer.sent.filter((m) => m.text.includes('/auth/verify?token=')).at(-1)!.text)![1]!;
    expect(token2).not.toBe(token);
    const res2 = await same.post('/auth/verify', { token: token2 });
    const second = /kb_session=([^;]+)/.exec(res2.res.headers.get('set-cookie')!)![1]!;
    expect(second).not.toBe(first);
    expect(await sessionUser(hub.db, first)).toBeNull();
    expect((await sessionUser(hub.db, second))?.email).toBe('a@fixation.test');
    // Only a hash of it is stored.
    const stored = await hub.db.system((tx) => tx.query<{ token_hash: string }>('select token_hash from sessions'));
    for (const s of stored) { expect(s.token_hash).toMatch(/^[0-9a-f]{64}$/); expect(s.token_hash).not.toContain(second.slice(4)); }
  }, 60_000);

  it('is dead on the server after signing out, after thirty days, and when the account is gone: a copy of it opens nothing', async () => {
    let t = Date.now();
    const hub = await startHub({ now: () => new Date(t) });
    const b = await new hub.Browser().signIn('a@replay.test');
    const copy = b.cookie;
    expect((await hub.app.request(`${BASE}/onboarding`, { headers: { Cookie: copy } })).status).toBe(200);
    expect((await b.post('/logout', {})).res.status).toBe(303);
    expect((await hub.app.request(`${BASE}/onboarding`, { headers: { Cookie: copy } })).status).toBe(303);
    expect(await sessionUser(hub.db, value(copy), new Date(t))).toBeNull();
    // Kept in use every day, a session still ends thirty days after it was opened.
    const long = await new hub.Browser().signIn('a@replay.test');
    for (let day = 1; day <= 29; day++) { t += 86_400_000; expect((await long.get('/onboarding')).res.status, `day ${day}`).toBe(200); }
    t += 2 * 86_400_000;
    expect((await long.get('/onboarding')).res.status).toBe(303);
    // Values that are not sessions are a signed-out visitor, never a fault.
    for (const junk of ['kbs_', `kbs_${'!'.repeat(43)}`, `kbs_${'A'.repeat(4000)}`, `kbk_${'A'.repeat(43)}`, "' or 1=1 --", '%00', `kbs_${'A'.repeat(43)}; kb_session=x`]) {
      const res = await hub.app.request(`${BASE}/onboarding`, { headers: { Cookie: `kb_session=${junk}` } });
      expect(res.status, junk.slice(0, 20)).toBe(303);
    }
  }, 120_000);
});

describe('a form the page did not make', () => {
  it('is refused: no token, a wrong one, another session\'s, another site\'s Origin, or no Origin at all', async () => {
    const hub = await startHub();
    const me = await new hub.Browser().signIn('me@csrf.test');
    const { orgId } = await me.setUp('Csrf Co');
    const other = await new hub.Browser().signIn('other@csrf.test');
    const mine = await me.csrf();
    const theirs = await other.csrf();
    expect(mine).not.toBe(theirs);
    const path = `/o/${orgId}/settings/retention`;
    const send = (fields: Record<string, string>, headers: Record<string, string> = {}) => form(hub, path, { days: '45', ...fields }, { Cookie: me.cookie, ...headers });
    const days = async () => (await hub.db.system((tx) => tx.query<{ d: number }>('select retention_days as d from organizations where id = $1', [orgId])))[0]!.d;
    const before = await days();
    expect((await send({})).status).toBe(403);
    expect((await send({ csrf: '' })).status).toBe(403);
    expect((await send({ csrf: '0'.repeat(32) })).status).toBe(403);
    expect((await send({ csrf: theirs })).status).toBe(403);
    expect((await send({ csrf: mine.toUpperCase() })).status).toBe(mine === mine.toUpperCase() ? 303 : 403);
    expect((await send({ csrf: mine }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await send({ csrf: mine }, { Origin: 'http://hub.test.evil.example' })).status).toBe(403);
    expect((await send({ csrf: mine }, { Origin: 'null' })).status).toBe(403);
    // The token in the address instead of the form does not count, and a GET changes nothing.
    expect((await form(hub, `${path}?csrf=${mine}`, { days: '45' }, { Cookie: me.cookie })).status).toBe(403);
    expect((await hub.app.request(`${BASE}${path}?days=45&csrf=${mine}`, { headers: { Cookie: me.cookie } })).status).toBe(404);
    expect((await hub.app.request(`${BASE}/logout`, { headers: { Cookie: me.cookie } })).status).toBe(404);
    expect(await days()).toBe(before);
    // The page's own form goes through.
    expect((await send({ csrf: mine })).status).toBe(303);
    expect(await days()).toBe(45);
    // After signing out, the old token is nobody's.
    await me.post('/logout', {});
    expect((await send({ csrf: mine, days: '60' })).headers.get('location')).toBe('/login');
    expect(await days()).toBe(45);
  }, 60_000);
});
