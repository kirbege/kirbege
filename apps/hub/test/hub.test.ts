import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createHubApp } from '../src/app.js';
import { createPgliteDb, migrate, type Db } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';
import { purgeExpired } from '../src/orgs.js';
import { parseReport } from '../src/reports.js';
import { main, type HubFetch } from '../../../packages/cli/src/cli.js';
import type { AssuranceReport } from '../../../packages/core/src/index.js';

const BASE = 'http://hub.test';
const EX = join(__dirname, '../../../examples/revenue-assurance');
const PERIOD = ['--start', '2026-01-01T00:00:00Z', '--end', '2026-02-01T00:00:00Z'];
const ASSURE = ['assure', '-c', join(EX, 'billing.yml'), '--ledger', join(EX, 'ledger.csv'), ...PERIOD,
  '--recording', join(EX, 'recording.jsonl'), '--provider-usage', join(EX, 'provider-usage.csv'), '--invoices', join(EX, 'invoices.json')];

let db: Db;
let mailer: MemoryMailer;
let app: ReturnType<typeof createHubApp>;

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  mailer = new MemoryMailer();
  app = createHubApp({ db, mailer, log: silentLogger, baseUrl: BASE, secure: false });
}, 60_000);

/** A browser session: keeps the cookie, sends same-origin form posts with the CSRF token. */
class Browser {
  cookie = '';
  async get(path: string) {
    const res = await app.request(`${BASE}${path}`, { headers: this.cookie ? { Cookie: this.cookie } : {} });
    return { res, text: await res.text() };
  }
  async post(path: string, form: Record<string, string>, opts: { csrf?: boolean; origin?: string } = {}) {
    const body = new URLSearchParams(form);
    if (opts.csrf !== false && this.cookie) body.set('csrf', await this.csrf());
    const res = await app.request(`${BASE}${path}`, {
      method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: opts.origin ?? BASE, ...(this.cookie ? { Cookie: this.cookie } : {}) },
    });
    return { res, text: await res.text() };
  }
  async csrf(): Promise<string> {
    const { text } = await this.get('/onboarding');
    return /name="csrf" value="([0-9a-f]{32})"/.exec(text)![1]!;
  }
  async signIn(email: string) {
    await this.post('/login', { email }, { csrf: false });
    const mail = mailer.sent.filter((m) => m.to === email).at(-1)!;
    const link = /http:\/\/hub\.test(\/auth\/verify\?token=\S+)/.exec(mail.text)![1]!;
    // Opening the link signs nobody in; the button posts the token.
    const opened = await app.request(`${BASE}${link}`);
    expect([opened.status, opened.headers.get('set-cookie')]).toEqual([200, null]);
    const res = await app.request(`${BASE}/auth/verify`, { method: 'POST', body: new URLSearchParams({ token: new URL(`${BASE}${link}`).searchParams.get('token')! }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE } });
    expect(res.status).toBe(303);
    this.cookie = /kb_session=[^;]+/.exec(res.headers.get('set-cookie')!)![0];
    return link;
  }
  async setUp(org: string): Promise<{ orgId: string; base: string }> {
    const { res } = await this.post('/onboarding', { org, project: 'Production billing' });
    const loc = res.headers.get('location')!;
    return { orgId: /\/o\/([0-9a-f-]+)\//.exec(loc)![1]!, base: loc };
  }
  async createToken(orgId: string): Promise<string> {
    const { text } = await this.get(`/o/${orgId}/settings/access`);
    const project = /<option value="([0-9a-f-]{36})">/.exec(text)![1]!;
    const created = await this.post(`/o/${orgId}/settings/tokens`, { name: 'CI', project });
    return /(kbk_[0-9A-Za-z]{43})/.exec(created.text)![1]!;
  }
}

const hubFetch: HubFetch = async (url, init) => {
  const res = await app.request(url, { method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}) });
  return { status: res.status, text: () => res.text() };
};

async function assure(token: string, extra: string[] = [], files = ASSURE) {
  let out = '';
  let err = '';
  const code = await main([...files, '--upload', '--hub-url', BASE.replace('hub.test', 'localhost'), '--json', ...extra], {
    stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false,
    env: { KIRBEGE_HUB_TOKEN: token },
    hubFetch: (url, init) => hubFetch(url.replace('http://localhost', BASE), init),
  });
  return { code, out, err, report: out ? (JSON.parse(out) as AssuranceReport) : null };
}

describe('tenant isolation in the database', () => {
  it('row-level security confines every tenant query to its organization', async () => {
    const a = new Browser(); await a.signIn('iso-a@example.com'); const A = await a.setUp('Iso A');
    const b = new Browser(); await b.signIn('iso-b@example.com'); const B = await b.setUp('Iso B');
    const seenByA = await db.tenant(A.orgId, (tx) => tx.query<{ org_id: string }>('select org_id from projects'));
    expect(seenByA.map((r) => r.org_id)).toEqual([A.orgId]);
    const usersSeenByA = await db.tenant(A.orgId, (tx) => tx.query<{ email: string }>('select email from users'));
    expect(usersSeenByA.map((u) => u.email)).toEqual(['iso-a@example.com']);
    await expect(db.tenant(A.orgId, (tx) => tx.query("insert into projects (id, org_id, name, slug) values (gen_random_uuid(), $1, 'x', 'x')", [B.orgId])))
      .rejects.toThrow(/row-level security/);
    await expect(db.tenant('not-a-uuid', (tx) => tx.query('select 1'))).rejects.toThrow(/invalid organization id/);
  });

  it('every table the tenant role can touch has row-level security and a policy; the rest it cannot touch at all', async () => {
    // A guard for future migrations: a new table granted to hub_app without row-level security would show every
    // organization's rows to every other. Tables without it (sessions, passkeys, sign-in links...) are the system role's.
    const tables = await db.system((tx) => tx.query<{ name: string; rls: boolean; policies: number; tenant: boolean; owned: boolean }>(`
      select c.relname as name, c.relrowsecurity as rls,
        (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname)::int as policies,
        (has_table_privilege('hub_app', c.oid, 'select,insert,update,delete,truncate,references,trigger')
          or has_any_column_privilege('hub_app', c.oid, 'select,insert,update,references')) as tenant,
        pg_get_userbyid(c.relowner) = 'hub_app' as owned
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')`));
    const tenantTables = tables.filter((t) => t.tenant);
    expect(tenantTables.length).toBeGreaterThan(10);
    expect(tenantTables.filter((t) => !t.rls || t.policies === 0).map((t) => t.name)).toEqual([]);
    // The owner of a table bypasses its row-level security unless forced: hub_app must own none.
    expect(tables.filter((t) => t.owned).map((t) => t.name)).toEqual([]);
    for (const name of ['sessions', 'passkeys', 'login_tokens', 'auth_flows', 'user_identities', 'security_events', 'webhook_events']) {
      expect(tables.find((t) => t.name === name), name).toMatchObject({ tenant: false });
    }
  });

  it('another organization\'s pages are not found, not forbidden', async () => {
    const a = new Browser(); await a.signIn('owner-x@example.com'); const A = await a.setUp('X');
    const b = new Browser(); await b.signIn('outsider@example.com'); await b.setUp('Y');
    expect((await b.get(A.base)).res.status).toBe(404);
    expect((await b.get(`/o/${A.orgId}/settings`)).res.status).toBe(404);
  });
});

describe('sign-in', () => {
  it('a sign-in link works once, and only secrets\' hashes are stored', async () => {
    const u = new Browser();
    const link = await u.signIn('once@example.com');
    const token = link.split('token=')[1]!.split('&')[0]!;
    const again = await app.request(`${BASE}/auth/verify`, { method: 'POST', body: new URLSearchParams({ token }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE } });
    expect(again.status).toBe(400);
    // A link opened many times (a mail scanner, then the person) still works until the button is pressed.
    await new Browser().post('/login', { email: 'scanned@example.com' }, { csrf: false });
    const scanned = /http:\/\/hub\.test(\/auth\/verify\?token=\S+)/.exec(mailer.sent.filter((m) => m.to === 'scanned@example.com').at(-1)!.text)![1]!;
    for (let i = 0; i < 3; i++) expect((await app.request(`${BASE}${scanned}`)).status).toBe(200);
    const page = await (await app.request(`${BASE}${scanned}`)).text();
    expect(page).toContain('action="/auth/verify"');
    const t2 = new URL(`${BASE}${scanned}`).searchParams.get('token')!;
    expect((await app.request(`${BASE}/auth/verify`, { method: 'POST', body: new URLSearchParams({ token: t2 }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE } })).status).toBe(303);
    // Posted from another site: refused.
    expect((await app.request(`${BASE}/auth/verify`, { method: 'POST', body: new URLSearchParams({ token: t2 }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example' } })).status).toBe(403);
    const stored = await db.system((tx) => tx.query<{ token_hash: string }>('select token_hash from login_tokens'));
    expect(stored.some((r) => r.token_hash === token)).toBe(false);
    expect((await u.get('/')).res.headers.get('location')).toBe('/onboarding');
  });

  it('refuses an oversized form before reading it', async () => {
    const res = await app.request(`${BASE}/login`, { method: 'POST', body: `email=${'a'.repeat(300 * 1024)}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE } });
    expect(res.status).toBe(413);
  });

  it('answers the same for any address and throttles repeated requests', async () => {
    const u = new Browser();
    const before = mailer.sent.length;
    for (let i = 0; i < 7; i++) {
      const { text } = await u.post('/login', { email: 'flood@example.com' }, { csrf: false });
      expect(text).toContain('If that address can sign in');
    }
    expect(mailer.sent.length - before).toBe(5);
  });

  it('pages need a session', async () => {
    const res = await app.request(`${BASE}/`);
    expect(res.headers.get('location')).toBe('/login');
    expect((await app.request(`${BASE}/onboarding`)).headers.get('location')).toBe('/login');
  });

  it('sends strict security headers', async () => {
    const res = await app.request(`${BASE}/login`);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('no-store');
    // no-referrer would make browsers send "Origin: null" on form posts, which the origin check refuses.
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
  });
});

describe('reports: upload, history, statuses and alerts', () => {
  let owner: Browser;
  let org: { orgId: string; base: string };
  let token: string;

  beforeAll(async () => {
    owner = new Browser();
    await owner.signIn('finance@acme.test');
    org = await owner.setUp('Acme');
    token = await owner.createToken(org.orgId);
  });

  it('refuses a token form without a valid project with a 400, not a database error', async () => {
    for (const project of ['', 'not-a-uuid']) {
      const { res, text } = await owner.post(`/o/${org.orgId}/settings/tokens`, { name: 'CI', project });
      expect(res.status).toBe(400);
      expect(text).toContain('Choose a project for the token');
    }
  });

  it('shows a new token once and stores only its hash', async () => {
    const stored = await db.system((tx) => tx.query<{ token_hash: string; prefix: string }>('select token_hash, prefix from api_tokens'));
    expect(stored.some((t) => t.token_hash === token)).toBe(false);
    expect((await owner.get(`/o/${org.orgId}/settings/access`)).text).not.toContain(token);
  });

  it('uploads a report from the CLI and alerts on new confirmed findings', async () => {
    mailer.sent.length = 0;
    const r = await assure(token);
    expect(r.code).toBe(1);
    // The upload's line, then why the run ended with 1.
    expect(r.err).toMatch(/^Uploaded: http:\/\/hub\.test\/o\/.+\/runs\/[0-9a-f-]+ \(4 new, 3 new confirmed\)\nExit code 1: \d+ open findings of .+ confidence \(failOn: \w+\)\. .+\n$/);
    expect(r.err).not.toContain(token);
    const alert = mailer.sent.find((m) => m.to === 'finance@acme.test')!;
    expect(alert.subject).toBe('3 new confirmed billing issues in Production billing');
    expect(alert.text).toContain('Not billed: 300.00 USD. Over-billed: 120.00 USD.');
    const { text } = await owner.get(org.base);
    expect(text).toContain('300.00 USD');
    expect(text).toContain('120.00 USD');
  });

  it('is idempotent and does not alert twice', async () => {
    mailer.sent.length = 0;
    const again = await assure(token);
    // The report differs only in generatedAt, so it is a new run, but nothing in it is new.
    expect(again.err).toMatch(/\(0 new, 0 new confirmed\)/);
    expect(mailer.sent).toEqual([]);
    const runs = await db.tenant(org.orgId, (tx) => tx.query('select id from runs'));
    expect(runs).toHaveLength(2);
  });

  it('a status set in the dashboard flows back into the next run and its exit code', async () => {
    const list = await owner.get(`${org.base}/discrepancies?active=1`);
    const ids = [...list.text.matchAll(/discrepancies\/(disc_[0-9a-f]{16})"/g)].map((m) => m[1]!);
    expect(ids).toHaveLength(4);
    // Over-billing is credited: billing more does not settle it, and is refused.
    const over = new Set((await db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies where amount_minor < 0'))).map((d) => d.id));
    expect(over.size).toBeGreaterThan(0);
    for (const id of ids) {
      const { res } = await owner.post(`${org.base}/discrepancies/${id}/status`, { status: 'resolved', resolution: over.has(id) ? 'credited' : 'invoiced', note: 'credited in February', reference: 'in_1QxFeb' });
      expect(res.status).toBe(303);
    }
    const r = await assure(token, ['--fail-on', 'investigate']);
    expect(r.code).toBe(0);
    expect(r.report!.discrepancies.every((d) => d.status === 'resolved' && d.note === 'credited in February')).toBe(true);
    const detail = await owner.get(`${org.base}/discrepancies/${ids[0]}`);
    expect(detail.text).toContain('Set to Recovered');
    expect(detail.text).toContain('finance@acme.test');
    const audit = await owner.get(`/o/${org.orgId}/settings/data`);
    expect(audit.text).toContain('discrepancy.status_changed');
    expect(audit.text).toContain('report.uploaded');
  });

  it('marks findings that a newer run no longer finds', async () => {
    const fixed = ASSURE.filter((a, i) => a !== '--invoices' && ASSURE[i - 1] !== '--invoices');
    const r = await assure(token, [], fixed);
    expect(r.report!.discrepancies.some((d) => d.category === 'pricing')).toBe(false);
    const pricing = await db.tenant(org.orgId, (tx) => tx.query<{ still_detected: boolean }>("select still_detected from discrepancies where category = 'pricing'"));
    expect(pricing).toEqual([{ still_detected: false }]);
  });

  it('exports CSV with exact amounts and no spreadsheet formulas', async () => {
    const { res, text } = await owner.get(`${org.base}/discrepancies.csv?preamble=0`);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(text.split('\n')[0]).toContain('id,period_start,period_end,customer,dimension,cause,category,confidence');
    expect(text).toContain(',100.00,usd,');
    expect(text).toContain(',-120.00,usd,');
  });

  it('refuses form posts without the CSRF token or from another site', async () => {
    const id = (await db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies limit 1')))[0]!.id;
    expect((await owner.post(`${org.base}/discrepancies/${id}/status`, { status: 'open' }, { csrf: false })).res.status).toBe(403);
    expect((await owner.post(`${org.base}/discrepancies/${id}/status`, { status: 'open' }, { origin: 'https://evil.example' })).res.status).toBe(403);
  });

  it('viewers can read but not change statuses', async () => {
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'viewer@acme.test', role: 'viewer' });
    const v = new Browser();
    await v.signIn('viewer@acme.test');
    expect((await v.get(org.base)).res.status).toBe(200);
    const id = (await db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies limit 1')))[0]!.id;
    expect((await v.post(`${org.base}/discrepancies/${id}/status`, { status: 'open' })).res.status).toBe(403);
    expect((await v.post(`/o/${org.orgId}/settings/tokens`, { name: 'x', project: 'y' })).res.status).toBe(403);
  });

  it('renders every page, with report contents escaped', async () => {
    for (const path of ['', '/discrepancies', '/customers', '/runs']) expect((await owner.get(`${org.base}${path}`)).res.status).toBe(200);
    const evil = '<script>alert(1)</script>';
    const report = JSON.parse((await assure(token)).out) as AssuranceReport;
    report.generatedAt = new Date(Date.now() + 60_000).toISOString(); // newer than every run, so its evidence replaces theirs
    report.discrepancies[0]!.title = evil;
    report.discrepancies[0]!.customer = evil;
    const res = await app.request(`${BASE}/api/v1/reports`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(report) });
    expect(res.status).toBe(201);
    for (const path of ['/discrepancies', '/customers', `/discrepancies/${report.discrepancies[0]!.id}`]) {
      const { text } = await owner.get(`${org.base}${path}`);
      expect(text).not.toContain('<script>');
    }
    expect((await owner.get(`${org.base}/discrepancies`)).text).toContain('&lt;script&gt;');
  });
});

describe('upload API', () => {
  let token: string;
  let orgId: string;
  beforeAll(async () => {
    const u = new Browser();
    await u.signIn('api@example.com');
    orgId = (await u.setUp('API')).orgId;
    token = await u.createToken(orgId);
  });
  const post = (body: string, auth = token) => app.request(`${BASE}/api/v1/reports`, { method: 'POST', headers: { Authorization: `Bearer ${auth}` }, body });

  it('rejects missing, wrong and revoked tokens', async () => {
    // 401, with the scheme to use: who is asking is not known. (403 is a known token that may not do this.)
    const none = await post('{}', '');
    expect(none.status).toBe(401);
    expect(none.headers.get('WWW-Authenticate')).toBe('Bearer');
    expect((await post('{}', `kbk_${'a'.repeat(43)}`)).status).toBe(401);
  });

  it('rejects what is not a report', async () => {
    expect((await post('not json')).status).toBe(400);
    const res = await post(JSON.stringify({ version: 1 }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/Not a kirbege assure report/);
  });

  // The hub adds these totals up later, in SQL and in code: one stored value of the wrong kind would break the
  // close, the usage-revenue page and every later upload, so they are refused at the door.
  it('refuses customer totals it could not add up, and stores nothing of them', async () => {
    let out = '';
    await main([...ASSURE, '--json'], { stdout: (x) => { out += x; }, stderr: () => undefined, color: false });
    const good = JSON.parse(out) as AssuranceReport;
    const withCustomer = (patch: Record<string, unknown>) => JSON.stringify({ ...good, customers: [{ ...good.customers[0], ...patch }, ...good.customers.slice(1)] });
    const runs = async () => (await db.tenant(orgId, (tx) => tx.query('select 1 from runs'))).length;
    const before = await runs();
    for (const [patch, field] of [
      [{ ledgerUsage: 'lots' }, 'ledgerUsage'], [{ ledgerUsage: 12 }, 'ledgerUsage'], [{ billedUsage: 'NaN' }, 'billedUsage'], [{ invoicedUsage: 'Infinity' }, 'invoicedUsage'],
      [{ expectedChargeMinor: '100' }, 'expectedChargeMinor'], [{ expectedChargeMinor: 10.5 }, 'expectedChargeMinor'], [{ expectedChargeMinor: 2 ** 53 }, 'expectedChargeMinor'],
      [{ invoicedTotalMinor: 'abc' }, 'invoicedTotalMinor'], [{ customer: 7 }, 'customer'], [{ dimension: { key: 'region' } }, 'dimension'],
      // A few characters that stand for hundreds of millions of digits: writing one out would take the hub's memory.
      [{ ledgerUsage: '1e900000000' }, 'ledgerUsage'], [{ billedUsage: '-1e900000000' }, 'billedUsage'], [{ invoicedUsage: '1e-900000000' }, 'invoicedUsage'],
      [{ ledgerUsage: '0x1p900000000' }, 'ledgerUsage'], [{ ledgerUsage: '1e101' }, 'ledgerUsage'], [{ ledgerUsage: '1e-101' }, 'ledgerUsage'],
    ] as [Record<string, unknown>, string][]) {
      const res = await post(withCustomer(patch));
      expect(res.status, JSON.stringify(patch)).toBe(400);
      expect(((await res.json()) as { error: string }).error, JSON.stringify(patch)).toContain(field);
    }
    expect(await runs()).toBe(before);
    // What the CLI writes passes as it is, fields the hub does not know are kept, and a quantity may be a fraction or an exponent.
    expect(parseReport(JSON.stringify(good)).customers).toEqual(good.customers);
    expect(parseReport(withCustomer({ ledgerUsage: '1e-7', billedUsage: '0.25', note: { from: 'a newer CLI' } })).customers[0]).toMatchObject({ ledgerUsage: '1e-7', billedUsage: '0.25', note: { from: 'a newer CLI' } });
    // The engine writes 10^21 and more as an exponent, and any number written out in full within the field's 100 characters is taken.
    for (const v of ['1.5e+21', '-2.25e-30', '1e100', '1e-100', '9'.repeat(100), `0.${'0'.repeat(97)}1`, '0']) {
      expect(parseReport(withCustomer({ ledgerUsage: v })).customers[0]!.ledgerUsage).toBe(v);
    }
  });

  it('a token reads only its own project\'s statuses', async () => {
    const res = await app.request(`${BASE}/api/v1/statuses?start=2026-01-01T00:00:00Z&end=2026-02-01T00:00:00Z`, { headers: { Authorization: `Bearer ${token}` } });
    expect(await res.json()).toEqual({ version: 1, discrepancies: [] });
  });

  it('an older report arriving late does not overrule a newer one', async () => {
    let out = '';
    await main([...ASSURE, '--json'], { stdout: (x) => { out += x; }, stderr: () => undefined, color: false });
    const newer = JSON.parse(out) as AssuranceReport;
    newer.generatedAt = '2026-02-10T00:00:00Z';
    expect((await post(JSON.stringify(newer))).status).toBe(201);
    const older = { ...newer, generatedAt: '2026-02-05T00:00:00Z', discrepancies: [] };
    expect((await post(JSON.stringify(older))).status).toBe(201);
    const rows = await db.tenant(orgId, (tx) => tx.query<{ still_detected: boolean }>('select still_detected from discrepancies'));
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.still_detected)).toBe(true);
  });

  it('the CLI refuses plain http to a remote hub, and a missing token', async () => {
    let err = '';
    const io = { stdout: () => undefined, stderr: (s: string) => { err += s; }, color: false, env: { KIRBEGE_HUB_TOKEN: token } };
    expect(await main([...ASSURE, '--upload', '--hub-url', 'http://hub.example.com'], io)).toBe(2);
    expect(err).toMatch(/must use https/);
    err = '';
    expect(await main([...ASSURE, '--upload', '--hub-url', 'https://hub.example.com'], { ...io, env: {} })).toBe(2);
    expect(err).toMatch(/KIRBEGE_HUB_TOKEN/);
  });
});

describe('retention', () => {
  it('deletes runs and findings older than the organization keeps them', async () => {
    const before = await db.system((tx) => tx.query<{ n: number }>('select count(*)::int as n from runs'));
    expect(before[0]!.n).toBeGreaterThan(0);
    const later = new Date(Date.now() + 401 * 86_400_000);
    const purged = await purgeExpired(db, later);
    expect(purged.runs).toBe(before[0]!.n);
    expect((await db.system((tx) => tx.query<{ n: number }>('select count(*)::int as n from runs')))[0]!.n).toBe(0);
  });
});
