/** Sign-in limits in Postgres: shared by every hub process, kept as hashes, purged when old. */
import { describe, expect, it } from 'vitest';
import { createHubApp } from '../src/app.js';
import { createPgliteDb, migrate } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';
import { purgeRateLimits } from '../src/ratelimit.js';

describe('sign-in limits across hub processes', () => {
  it('two processes on one database share the per-address limit, and store no address', async () => {
    const db = await createPgliteDb();
    await migrate(db);
    const mailer = new MemoryMailer();
    const apps = [0, 1].map(() => createHubApp({ db, mailer, log: silentLogger, baseUrl: 'http://hub.test' }));
    for (let i = 0; i < 8; i++) {
      await apps[i % 2]!.request('http://hub.test/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://hub.test' }, body: 'email=shared%40example.com' });
    }
    expect(mailer.sent.filter((m) => m.to === 'shared@example.com')).toHaveLength(5);
    const rows = await db.system((tx) => tx.query<{ key_hash: string }>('select key_hash from rate_limit_hits'));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.key_hash))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('example.com');
    expect(await purgeRateLimits(db, new Date(Date.now() + 2 * 86_400_000))).toBe(rows.length);
  }, 60_000);
});

// ---------------------------------------------------------------- API, export, scan and settings limits

import { makeLimiters, RATE_LIMIT_DEFAULTS, WindowLimiter, parseRateLimits, type RateLimits } from '../src/ratelimit.js';
import { classifyRequest } from '../src/app.js';
import { startHub } from './helpers.js';

const tight = (over: Partial<RateLimits>): RateLimits => ({ ...RATE_LIMIT_DEFAULTS, ...over });

describe('purging sign-in hits', () => {
  it('keeps them as long as the longest configured window, so a limit over several days still counts them', async () => {
    const db = await createPgliteDb();
    await migrate(db);
    const week = tight({ SIGNIN_EMAIL_DAY: { max: 2, windowMs: 7 * 86_400_000 } });
    const perWeek = makeLimiters(db, week).perEmailDay;
    const t0 = Date.UTC(2026, 0, 1);
    expect(await perWeek.allow('a@example.com', new Date(t0))).toBe(true);
    expect(await perWeek.allow('a@example.com', new Date(t0 + 3_600_000))).toBe(true);
    // Two days on, the daily purge runs: the hits are inside the week, so they stay and the limit holds.
    expect(await purgeRateLimits(db, new Date(t0 + 2 * 86_400_000), undefined, week)).toBe(0);
    expect(await perWeek.allow('a@example.com', new Date(t0 + 2 * 86_400_000))).toBe(false);
    // Past the week they go.
    expect(await purgeRateLimits(db, new Date(t0 + 8 * 86_400_000), undefined, week)).toBe(2);
    await db.close();
  }, 60_000);
});

describe('the sliding-window counter', () => {
  it('allows the limit, refuses past it, and waiting for a window boundary does not reset the count', async () => {
    const db = await createPgliteDb();
    await migrate(db);
    const l = new WindowLimiter(db, 'test', { max: 10, windowMs: 60_000 });
    const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    for (let i = 0; i < 10; i++) expect((await l.hit('k', new Date(t0 + 50_000))).allowed).toBe(true);
    const over = await l.hit('k', new Date(t0 + 55_000));
    expect(over).toEqual({ allowed: false, retryAfterS: 5 });
    // Just after the boundary the previous window still weighs almost fully: refused.
    expect((await l.hit('k', new Date(t0 + 61_000))).allowed).toBe(false);
    // Two windows on, the old hits no longer count.
    expect((await l.hit('k', new Date(t0 + 180_000))).allowed).toBe(true);
    // Another key has its own count; check() counts nothing.
    expect((await l.check('other', new Date(t0 + 50_000))).allowed).toBe(true);
    expect((await l.hit('other', new Date(t0 + 50_000))).allowed).toBe(true);
    await db.close();
  }, 60_000);

  it('limits come from the environment, and cannot be turned off', () => {
    expect(parseRateLimits({ HUB_RATE_LIMIT_API_READ: '1200/60' }).API_READ).toEqual({ max: 1200, windowMs: 60_000 });
    expect(parseRateLimits({}).EXPORT).toEqual(RATE_LIMIT_DEFAULTS.EXPORT);
    for (const bad of ['0/60', '10/0', 'off', '-1/60', '10']) expect(() => parseRateLimits({ HUB_RATE_LIMIT_SCAN: bad }), bad).toThrow(/cannot be turned off/);
  });

  it('classifies the requests it limits', () => {
    expect(classifyRequest('GET', '/o/x/p/y/discrepancies.csv')).toEqual({ limit: 'export', by: 'user' });
    expect(classifyRequest('GET', '/o/x/settings/export')).toEqual({ limit: 'export', by: 'user' });
    expect(classifyRequest('GET', '/o/x/audit.csv')).toEqual({ limit: 'export', by: 'user' });
    expect(classifyRequest('GET', '/o/x/p/y/evidence/z/events.csv')).toEqual({ limit: 'export', by: 'user' });
    expect(classifyRequest('POST', '/o/x/settings/projects/y/scan')).toEqual({ limit: 'scan', by: 'org' });
    expect(classifyRequest('POST', '/o/x/settings/members')).toEqual({ limit: 'admin', by: 'user' });
    expect(classifyRequest('POST', '/account/delete')).toEqual({ limit: 'account', by: 'user' });
    expect(classifyRequest('POST', '/confirm/email')).toEqual({ limit: 'account', by: 'user' });
    expect(classifyRequest('POST', '/o/x/p/y/discrepancies/z/comments')).toEqual({ limit: 'write', by: 'user' });
    expect(classifyRequest('GET', '/o/x/p/y/discrepancies')).toBeNull();
    // The router answers a HEAD by running the GET route and dropping the body: it costs the same and counts the same.
    for (const [path, query] of [['/o/x/p/y/discrepancies.csv'], ['/o/x/settings/export'], ['/o/x/audit.csv'], ['/o/x/p/y/evidence/z/pack.md'], ['/o/x/audit', '?full=1'], ['/o/x/p/y/discrepancies'], ['/o/x/audit']] as [string, string?][]) {
      expect(classifyRequest('HEAD', path, query), path).toEqual(classifyRequest('GET', path, query));
    }
    expect(classifyRequest('POST', '/api/v1/reports')).toBeNull();
  });
});

describe('API limits', () => {
  it('normal use passes; a burst past the project\'s limit gets 429 with Retry-After, whichever of its tokens is used', async () => {
    const hub = await startHub({ rateLimits: tight({ API_READ: { max: 8, windowMs: 60_000 } }) });
    const owner = await new hub.Browser().signIn('owner@limits.test');
    const a = await owner.setUp('Limits');
    const second = /(kbk_[0-9A-Za-z]{43})/.exec((await owner.post(`${a.base}/connect/token`, { name: 'second' })).text)![1]!;
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await hub.api(i % 2 ? second : a.token, '/api/v1/runs')).status);
    expect(statuses.slice(0, 8)).toEqual(Array(8).fill(200));
    expect(statuses.slice(8)).toEqual([429, 429]);
    const res = await hub.api(a.token, '/api/v1/runs');
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await res.json()).toEqual({ error: 'Too many API requests for this project. Wait and try again.' });
    // Another organization's project is not affected.
    const other = await (await new hub.Browser().signIn('other@limits.test')).setUp('Other');
    expect((await hub.api(other.token, '/api/v1/runs')).status).toBe(200);
    // Nothing about a token is kept: only hashes.
    const rows = JSON.stringify(await hub.db.system((tx) => tx.query('select * from rate_limit_counters')));
    expect(rows).not.toContain(a.token);
    expect(rows).not.toContain(second);
    await hub.db.close();
  }, 120_000);

  it('repeated invalid tokens from one address get 429 for a while; a valid token from that address still works', async () => {
    const hub = await startHub({ rateLimits: tight({ API_AUTH_FAILURES: { max: 5, windowMs: 15 * 60_000 } }) });
    const a = await (await new hub.Browser().signIn('owner@fail.test')).setUp('Fail');
    for (let i = 0; i < 5; i++) expect((await hub.api(`kbk_${String(i).repeat(43)}`, '/api/v1/runs')).status).toBe(401);
    const refused = await hub.api(`kbk_${'9'.repeat(43)}`, '/api/v1/runs');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
    // No token at all is a failure too.
    expect((await hub.app.request('http://hub.test/api/v1/runs')).status).toBe(429);
    // Clients behind one address (an office, a CI provider) are not locked out by someone else's broken job.
    expect((await hub.api(a.token, '/api/v1/runs')).status).toBe(200);
    // And the address stays refused for wrong tokens: refused attempts count.
    expect((await hub.api(`kbk_${'8'.repeat(43)}`, '/api/v1/runs')).status).toBe(429);
    await hub.db.close();
  }, 120_000);

  it('uploads have their own, lower limit per project', async () => {
    const hub = await startHub({ rateLimits: tight({ API_UPLOAD: { max: 2, windowMs: 3_600_000 } }) });
    const a = await (await new hub.Browser().signIn('owner@upload.test')).setUp('Upload');
    const fail = () => hub.app.request('http://hub.test/api/v1/failures', { method: 'POST', headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'boom' }) });
    expect([(await fail()).status, (await fail()).status, (await fail()).status]).toEqual([201, 201, 429]);
    // Reading is still allowed.
    expect((await hub.api(a.token, '/api/v1/runs')).status).toBe(200);
    await hub.db.close();
  }, 120_000);

  it('two hub processes on one database share the API limit', async () => {
    const hub = await startHub({ rateLimits: tight({ API_READ: { max: 6, windowMs: 60_000 } }) });
    const a = await (await new hub.Browser().signIn('owner@multi.test')).setUp('Multi');
    const twin = createHubApp({ db: hub.db, mailer: new MemoryMailer(), log: silentLogger, baseUrl: 'http://hub.test', rateLimits: tight({ API_READ: { max: 6, windowMs: 60_000 } }) });
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      const app = i % 2 ? twin : hub.app;
      statuses.push((await app.request('http://hub.test/api/v1/runs', { headers: { Authorization: `Bearer ${a.token}` } })).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 429, 429]);
    await hub.db.close();
  }, 120_000);
});

describe('limits for signed-in people', () => {
  it('exports are counted per person: a second session does not get a fresh allowance', async () => {
    const hub = await startHub({ rateLimits: tight({ EXPORT: { max: 3, windowMs: 600_000 } }) });
    const first = await new hub.Browser().signIn('exporter@limits.test');
    const a = await first.setUp('Exports');
    const second = await new hub.Browser().signIn('exporter@limits.test');
    expect(second.cookie).not.toBe(first.cookie);
    const got = [];
    for (const b of [first, second, first, second]) got.push((await b.get(`${a.base}/discrepancies.csv`)).res.status);
    expect(got).toEqual([200, 200, 200, 429]);
    const { res, text } = await second.get(`/o/${a.orgId}/settings/export`);
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(text).toContain('Too many requests');
    // Pages that are not exports are not affected.
    expect((await first.get(`${a.base}/discrepancies`)).res.status).toBe(200);
    await hub.db.close();
  }, 120_000);

  it('a HEAD for an export is counted with the GETs: asking without the body is no way around the limit', async () => {
    const hub = await startHub({ rateLimits: tight({ EXPORT: { max: 3, windowMs: 600_000 } }) });
    const b = await new hub.Browser().signIn('head@limits.test');
    const a = await b.setUp('Heads');
    const ask = async (method: string, path: string) => (await hub.app.request(`http://hub.test${path}`, { method, headers: { Cookie: b.cookie } })).status;
    expect([await ask('HEAD', `${a.base}/discrepancies.csv`), await ask('HEAD', `/o/${a.orgId}/audit.csv`), await ask('GET', `${a.base}/discrepancies.csv`)]).toEqual([200, 200, 200]);
    expect([await ask('HEAD', `${a.base}/discrepancies.csv`), await ask('HEAD', `/o/${a.orgId}/audit?full=1`), await ask('GET', `${a.base}/discrepancies.csv`)]).toEqual([429, 429, 429]);
    expect(await ask('HEAD', `${a.base}/discrepancies`)).toBe(200);
    await hub.db.close();
  }, 120_000);

  it('an organization\'s scan allowance is used only by people who may start one there', async () => {
    const hub = await startHub({ rateLimits: tight({ SCAN: { max: 2, windowMs: 3_600_000 } }) });
    const admin = await new hub.Browser().signIn('admin@scan.test');
    const a = await admin.setUp('Scans');
    expect((await admin.post(`/o/${a.orgId}/settings/members`, { email: 'viewer@scan.test', role: 'viewer' })).res.status).toBe(303);
    const viewer = await new hub.Browser().signIn('viewer@scan.test');
    const outsider = await new hub.Browser().signIn('outsider@scan.test');
    await outsider.setUp('Elsewhere');
    // Refused, and not counted against the organization: someone outside it (404) and a member without the role (403).
    for (let i = 0; i < 3; i++) {
      expect((await outsider.post(`${a.base}/sample`, {})).res.status).toBe(404);
      expect((await viewer.post(`${a.base}/sample`, {})).res.status).toBe(403);
    }
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await admin.post(`${a.base}/sample`, {})).res.status);
    expect(statuses).toEqual([303, 303, 429]);
    await hub.db.close();
  }, 120_000);

  it('refused attempts at a scan still count against the person making them', async () => {
    const hub = await startHub({ rateLimits: tight({ WRITE: { max: 4, windowMs: 600_000 } }) });
    const a = await (await new hub.Browser().signIn('admin@scan2.test')).setUp('Scans 2');
    const outsider = await new hub.Browser().signIn('outsider@scan2.test');
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await outsider.post(`${a.base}/sample`, {})).res.status);
    expect(statuses).toEqual([404, 404, 404, 404, 429, 429]);
    await hub.db.close();
  }, 120_000);

  it('settings changes and account recovery have their own limits', async () => {
    const hub = await startHub({ rateLimits: tight({ ADMIN: { max: 2, windowMs: 600_000 }, ACCOUNT: { max: 2, windowMs: 600_000 } }) });
    const b = await new hub.Browser().signIn('admin@limits.test');
    const a = await b.setUp('Admin');
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await b.post(`/o/${a.orgId}/settings/retention`, { days: '90' })).res.status);
    expect(statuses).toEqual([303, 303, 429]);
    const confirm = [];
    for (let i = 0; i < 3; i++) confirm.push((await b.post('/confirm/email', {})).res.status);
    expect(confirm[2]).toBe(429);
    await hub.db.close();
  }, 120_000);
});
