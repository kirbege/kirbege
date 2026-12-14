/** Sessions end when idle; "sign out everywhere"; sign-in posts must come from the hub (security review, Dec 2026). */
import { describe, expect, it } from 'vitest';
import { BASE, startHub } from './helpers.js';
import { purgeExpired } from '../src/orgs.js';

describe('sessions', () => {
  it('ends a session after a week without use, keeps one in use, and purges ended ones', async () => {
    let t = Date.now();
    const { app, db, Browser } = await startHub({ now: () => new Date(t) });
    const b = await new Browser().signIn('idle@example.com');
    const signedIn = async () => (await app.request(`${BASE}/onboarding`, { headers: { Cookie: b.cookie } })).status === 200;
    expect(await signedIn()).toBe(true);
    // Used every 6 days: still signed in on day 24.
    for (let i = 0; i < 4; i++) { t += 6 * 86_400_000; expect(await signedIn()).toBe(true); }
    // Then 8 days away: ended.
    t += 8 * 86_400_000;
    expect(await signedIn()).toBe(false);
    const purged = await purgeExpired(db, new Date(t));
    expect(purged.sessions).toBe(1);
  }, 60_000);

  it('signs a user out on every device, and only that user', async () => {
    const { app, Browser } = await startHub();
    const laptop = await new Browser().signIn('many@example.com');
    const phone = await new Browser().signIn('many@example.com');
    const other = await new Browser().signIn('other@example.com');
    const ok = async (cookie: string) => (await app.request(`${BASE}/onboarding`, { headers: { Cookie: cookie } })).status === 200;
    // Without the session's CSRF token the post is refused.
    const forged = await app.request(`${BASE}/logout-all`, { method: 'POST', body: new URLSearchParams({}), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE, Cookie: laptop.cookie } });
    expect(forged.status).toBe(403);
    expect(await ok(phone.cookie)).toBe(true);
    const { res } = await laptop.post('/logout-all', {});
    expect(res.status).toBe(303);
    expect(await ok(laptop.cookie)).toBe(false);
    expect(await ok(phone.cookie)).toBe(false);
    expect(await ok(other.cookie)).toBe(true);
  }, 60_000);

  it('refuses a sign-in post that carries neither Origin nor a same-origin Referer', async () => {
    const { app, mailer } = await startHub();
    const post = (headers: Record<string, string>) => app.request(`${BASE}/login`, { method: 'POST', body: new URLSearchParams({ email: 'x@example.com' }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers } });
    expect((await post({})).status).toBe(403);
    expect((await post({ Referer: 'https://evil.example/hub.test/login' })).status).toBe(403);
    expect((await post({ Referer: `${BASE}.evil.example/login` })).status).toBe(403);
    expect((await post({ Origin: 'https://evil.example' })).status).toBe(403);
    expect(mailer.sent).toHaveLength(0);
    expect((await post({ Referer: `${BASE}/login` })).status).toBe(200);
    expect((await post({ Origin: BASE })).status).toBe(200);
    expect(mailer.sent).toHaveLength(2);
  }, 60_000);
});
