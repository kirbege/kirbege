import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createHubApp } from '../src/app.js';
import { checkMissedRuns } from '../src/alerts.js';
import { createPgliteDb, migrate, type Db } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';
import { Notifier, type FetchImpl } from '../src/notify.js';
import { decrypt, encrypt, parseEncryptionKey } from '../src/secrets.js';
import { main } from '../../../packages/cli/src/cli.js';

const BASE = 'http://hub.test';
const EX = join(__dirname, '../../../examples/revenue-assurance');
const KEY = randomBytes(32);
const WEBHOOK = 'https://hooks.slack.com/services/T0000000/B0000000/abcdefghijklmnopqrstuvwx';

let db: Db;
let mailer: MemoryMailer;
let slackCalls: { url: string; body: string }[];
let slackStatus = 200;
/** The hub's clock runs this far ahead of real time (missing-run tests). */
let offsetMs = 0;
let app: ReturnType<typeof createHubApp>;
const fakeSlack: FetchImpl = async (url, init) => { slackCalls.push({ url, body: init.body }); return { status: slackStatus }; };

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  mailer = new MemoryMailer();
  slackCalls = [];
  app = createHubApp({ db, mailer, log: silentLogger, baseUrl: BASE, secure: false, encryptionKey: KEY, fetch: fakeSlack, now: () => new Date(Date.now() + offsetMs) });
}, 60_000);

class Browser {
  cookie = '';
  async get(path: string) {
    const res = await app.request(`${BASE}${path}`, { headers: this.cookie ? { Cookie: this.cookie } : {} });
    return { res, text: await res.text() };
  }
  async post(path: string, form: Record<string, string>) {
    const body = new URLSearchParams(form);
    if (this.cookie) body.set('csrf', /name="csrf" value="([0-9a-f]{32})"/.exec((await this.get('/onboarding')).text)![1]!);
    const res = await app.request(`${BASE}${path}`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE, ...(this.cookie ? { Cookie: this.cookie } : {}) } });
    return { res, text: await res.text() };
  }
  async signIn(email: string) {
    await this.post('/login', { email });
    const link = /http:\/\/hub\.test(\/auth\/verify\?token=\S+)/.exec(mailer.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
    const res = await app.request(`${BASE}/auth/verify`, { method: 'POST', body: new URLSearchParams({ token: new URL(`${BASE}${link}`).searchParams.get('token')! }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE } });
    this.cookie = /kb_session=[^;]+/.exec(res.headers.get('set-cookie')!)![0];
  }
  async setUp(org: string) {
    const { res } = await this.post('/onboarding', { org, project: 'Production billing' });
    const loc = res.headers.get('location')!;
    const orgId = /\/o\/([0-9a-f-]+)\//.exec(loc)![1]!;
    const { text } = await this.get(`/o/${orgId}/settings/access`);
    const projectId = /<option value="([0-9a-f-]{36})">/.exec(text)![1]!;
    const created = await this.post(`/o/${orgId}/settings/tokens`, { name: 'CI', project: projectId });
    return { orgId, projectId, base: loc, token: /(kbk_[0-9A-Za-z]{43})/.exec(created.text)![1]! };
  }
}

async function assure(token: string, args: string[]) {
  let err = '';
  const code = await main(['assure', '-c', join(EX, 'billing.yml'), '--start', '2026-01-01T00:00:00Z', '--end', '2026-02-01T00:00:00Z', '--upload', '--hub-url', 'http://localhost', ...args], {
    stdout: () => undefined, stderr: (s) => { err += s; }, color: false, env: { KIRBEGE_HUB_TOKEN: token },
    hubFetch: async (url, init) => {
      const res = await app.request(url.replace('http://localhost', BASE), { method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}) });
      return { status: res.status, text: () => res.text() };
    },
  });
  return { code, err };
}

describe('secrets', () => {
  it('round-trips, and detects tampering', () => {
    const c = encrypt(KEY, WEBHOOK, 'channel:c:slack');
    expect(c).not.toContain('hooks.slack.com');
    expect(decrypt(KEY, c, 'channel:c:slack')).toBe(WEBHOOK);
    const raw = Buffer.from(c.slice(3), 'base64');
    raw[raw.length - 1] ^= 1;
    expect(() => decrypt(KEY, `v2:${raw.toString('base64')}`, 'channel:c:slack')).toThrow();
    expect(() => decrypt(randomBytes(32), c, 'channel:c:slack')).toThrow();
    expect(() => parseEncryptionKey('c2hvcnQ=')).toThrow(/32 bytes/);
  });

  it('refuses a truncated authentication tag', () => {
    // An empty plaintext is IV (12) + tag (16). Cut to a 4-byte tag, GCM without a fixed tag length would accept it.
    const raw = Buffer.from(encrypt(KEY, '', 'channel:c:slack').slice(3), 'base64');
    expect(decrypt(KEY, `v2:${raw.toString('base64')}`, 'channel:c:slack')).toBe('');
    expect(() => decrypt(KEY, `v2:${raw.subarray(0, 16).toString('base64')}`, 'channel:c:slack')).toThrow(/too short/);
  });
});

describe('failed runs', () => {
  let owner: Browser;
  let org: Awaited<ReturnType<Browser['setUp']>>;
  beforeAll(async () => { owner = new Browser(); await owner.signIn('ops@fail.test'); org = await owner.setUp('Fail Co'); });

  it('a run that fails before uploading is reported, redacted, and alerted', async () => {
    mailer.sent.length = 0;
    const r = await assure(org.token, ['--ledger', '/home/someone/secret-dir/missing-usage.csv']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('Reported the failure to the hub.');
    const [f] = await db.tenant(org.orgId, (tx) => tx.query<{ message: string; period_start: Date }>('select message, period_start from run_failures'));
    expect(f!.message).toMatch(/^ConfigError: Cannot read …\/missing-usage\.csv/);
    expect(f!.message).not.toContain('secret-dir');
    expect(new Date(f!.period_start).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    const alert = mailer.sent.find((m) => m.to === 'ops@fail.test')!;
    expect(alert.subject).toBe('Reconciliation failed in Production billing');
    expect(alert.text).toContain('new issues in this project are not being detected');
    const runs = await owner.get(`${org.base}/runs`);
    expect(runs.text).toContain('Failed reconciliations');
  });

  it('a crash loop alerts once an hour, not every time', async () => {
    mailer.sent.length = 0;
    await assure(org.token, ['--ledger', '/nope.csv']);
    expect(mailer.sent).toEqual([]);
    expect(await db.tenant(org.orgId, (tx) => tx.query('select id from run_failures'))).toHaveLength(2);
  });

  it('upload failures themselves are not reported in a loop', async () => {
    const r = await assure(`kbk_${'b'.repeat(43)}`, ['--ledger', join(EX, 'ledger.csv')]);
    expect(r.code).toBe(2);
    expect(r.err).not.toContain('Reported the failure');
  });

  it('failures are private to their organization', async () => {
    const other = new Browser(); await other.signIn('x@other.test'); const o = await other.setUp('Other');
    expect(await db.tenant(o.orgId, (tx) => tx.query('select id from run_failures'))).toEqual([]);
  });
});

describe('missing runs', () => {
  let owner: Browser;
  let org: Awaited<ReturnType<Browser['setUp']>>;
  const notifier = () => new Notifier(db, mailer, silentLogger, KEY, fakeSlack);
  beforeAll(async () => { owner = new Browser(); await owner.signIn('ops@miss.test'); org = await owner.setUp('Miss Co'); });

  it('alerts once when a project expecting daily reports goes quiet, and again after the next gap', async () => {
    await owner.post(`/o/${org.orgId}/settings/projects/${org.projectId}/schedule`, { hours: '24' });
    const t0 = Date.now();
    expect(await checkMissedRuns(db, notifier(), BASE, new Date(t0 + 23 * 3_600_000))).toBe(0);
    mailer.sent.length = 0;
    expect(await checkMissedRuns(db, notifier(), BASE, new Date(t0 + 25 * 3_600_000))).toBe(1);
    expect(mailer.sent.find((m) => m.to === 'ops@miss.test')!.subject).toMatch(/^No reconciliation for Production billing in 2[45] hours$/);
    expect(await checkMissedRuns(db, notifier(), BASE, new Date(t0 + 30 * 3_600_000))).toBe(0);
    // A report arrives 31 hours in, then the next gap alerts again.
    offsetMs = 31 * 3_600_000;
    await assure(org.token, ['--ledger', join(EX, 'ledger.csv'), '--fail-on', 'never']);
    offsetMs = 0;
    expect(await checkMissedRuns(db, notifier(), BASE, new Date(t0 + 40 * 3_600_000))).toBe(0);
    expect(await checkMissedRuns(db, notifier(), BASE, new Date(t0 + 57 * 3_600_000))).toBe(1);
  });

  it('turning the expectation off stops the alerts', async () => {
    await owner.post(`/o/${org.orgId}/settings/projects/${org.projectId}/schedule`, { hours: '' });
    expect(await checkMissedRuns(db, notifier(), BASE, new Date(Date.now() + 100 * 3_600_000))).toBe(0);
  });

  it('rejects nonsense intervals', async () => {
    const { res } = await owner.post(`/o/${org.orgId}/settings/projects/${org.projectId}/schedule`, { hours: '0' });
    expect(res.status).toBe(400);
  });
});

describe('Slack', () => {
  let owner: Browser;
  let org: Awaited<ReturnType<Browser['setUp']>>;
  beforeAll(async () => { owner = new Browser(); await owner.signIn('ops@slack.test'); org = await owner.setUp('Slack Co'); });

  it('stores the webhook encrypted and shows only its last characters', async () => {
    const { res } = await owner.post(`/o/${org.orgId}/settings/channels`, { name: '#billing', url: WEBHOOK });
    expect(res.status).toBe(303);
    const [row] = await db.tenant(org.orgId, (tx) => tx.query<{ target_encrypted: string; target_hint: string }>('select target_encrypted, target_hint from notification_channels'));
    expect(row!.target_encrypted).not.toContain('hooks.slack.com');
    expect(row!.target_hint).toBe('…uvwx');
    const page = await owner.get(`/o/${org.orgId}/settings/alerts`);
    expect(page.text).toContain('#billing');
    expect(page.text).not.toContain(WEBHOOK);
  });

  it('refuses what is not a Slack webhook', async () => {
    expect((await owner.post(`/o/${org.orgId}/settings/channels`, { name: 'x', url: 'https://evil.example/hook' })).res.status).toBe(400);
  });

  it('sends alerts to Slack and email; a failing channel keeps its error and does not stop email', async () => {
    slackCalls.length = 0;
    mailer.sent.length = 0;
    await assure(org.token, ['--ledger', join(EX, 'ledger.csv'), '--recording', join(EX, 'recording.jsonl'), '--provider-usage', join(EX, 'provider-usage.csv'), '--invoices', join(EX, 'invoices.json'), '--fail-on', 'never']);
    expect(slackCalls).toHaveLength(1);
    expect(slackCalls[0]!.url).toBe(WEBHOOK);
    expect(JSON.parse(slackCalls[0]!.body).text).toMatch(/^\*3 new confirmed billing issues in Production billing\*/);
    expect(mailer.sent.some((m) => m.to === 'ops@slack.test')).toBe(true);

    slackStatus = 500;
    mailer.sent.length = 0;
    await owner.post(`/o/${org.orgId}/settings/channels/test`, {});
    expect(mailer.sent.some((m) => m.subject === 'Kirbege test alert')).toBe(true);
    expect((await owner.get(`/o/${org.orgId}/settings/alerts`)).text).toContain('Slack answered HTTP 500');
    slackStatus = 200;
  });

  it('is unavailable without an encryption key', async () => {
    const noKey = createHubApp({ db, mailer, log: silentLogger, baseUrl: BASE, secure: false });
    const res = await noKey.request(`${BASE}/o/${org.orgId}/settings/alerts`, { headers: { Cookie: owner.cookie } });
    expect(await res.text()).toContain('Slack alerts need an encryption key');
  });
});

describe('dimensional findings', () => {
  it('stores and shows which value a finding was priced by', async () => {
    const owner = new Browser();
    await owner.signIn('ops@dims.test');
    const org = await owner.setUp('Dims Co');
    const { parseLedger } = await import('../../../packages/core/src/index.js');
    const { reconcileRevenueByDimension } = await import('../../../packages/core/test/known.js');
    const report = reconcileRevenueByDimension({
      period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, aggregation: 'sum', detectedAt: new Date().toISOString(),
      dimension: { key: 'model', plans: { 'model-l': { name: 'large', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } } } },
      usage: parseLedger('customer,quantity,model,timestamp\ncus_a,50,model-l,2026-01-10T00:00:00Z', 'l'), providerTotals: { 'model-l': { cus_a: '20' } },
    });
    const res = await app.request(`${BASE}/api/v1/reports`, { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify(report) });
    expect(res.status).toBe(201);
    const list = await owner.get(`${org.base}/discrepancies`);
    expect(list.text).toContain('model=model-l');
    const csv = await owner.get(`${org.base}/discrepancies.csv`);
    expect(csv.text).toContain(',cus_a,model=model-l,provider_shortfall,missing_usage,');
  });
});

describe('causes, bulk decisions and recovered revenue', () => {
  let owner: Browser;
  let org: Awaited<ReturnType<Browser['setUp']>>;
  const TUT = join(__dirname, '../../../examples/revenue-assurance');
  beforeAll(async () => {
    owner = new Browser(); await owner.signIn('ops@causes.test'); org = await owner.setUp('Causes Co');
    await assure(org.token, ['--ledger', join(TUT, 'ledger.csv'), '--recording', join(TUT, 'recording.jsonl'), '--provider-usage', join(TUT, 'provider-usage.csv'), '--invoices', join(TUT, 'invoices.json'), '--fail-on', 'never']);
  });

  it('lists open findings by cause, with advice, on the overview and the list', async () => {
    const overview = await owner.get(org.base);
    expect(overview.text).toContain('Top causes');
    expect(overview.text).toContain('1 event arrived too old for the provider to accept (cus_cove)');
    const list = await owner.get(`${org.base}/discrepancies?active=1&view=causes`);
    expect(list.text).toContain('Open issues by cause');
    expect(list.text).toContain('Retries must reuse the original identifier');
  });

  it('records how a finding was resolved and what it recovered, exactly', async () => {
    const [d] = await db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where cause = 'never_sent'"));
    const { res } = await owner.post(`${org.base}/discrepancies/${d!.id}/status`, { status: 'resolved', resolution: 'invoiced', recovered: '99.99', note: 'invoice item added', reference: 'ii_1Qx9999' });
    expect(res.status).toBe(303);
    const [row] = await db.tenant(org.orgId, (tx) => tx.query<{ recovered_minor: string }>('select recovered_minor from discrepancies where id = $1', [d!.id]));
    expect(String(row!.recovered_minor)).toBe('9999');
    expect((await owner.get(`${org.base}/reports`)).text).toContain('99.99 USD');
    expect((await owner.post(`${org.base}/discrepancies/${d!.id}/status`, { status: 'resolved', resolution: 'invoiced', recovered: '1.234' })).res.status).toBe(400);
    expect((await owner.post(`${org.base}/discrepancies/${d!.id}/status`, { status: 'resolved' })).res.status).toBe(400); // how?
  });

  it('decides for a whole cause at once, without overwriting earlier decisions', async () => {
    const [g] = await db.tenant(org.orgId, (tx) => tx.query<{ group_id: string }>("select group_id from discrepancies where cause = 'retry_new_identifier'"));
    const { res } = await owner.post(`${org.base}/discrepancies/bulk`, { group: g!.group_id, status: 'resolved', resolution: 'credited', note: 'refunded', reference: 'cn_1QxGroup' });
    expect(res.status).toBe(303);
    const rows = await db.tenant(org.orgId, (tx) => tx.query<{ status: string; resolution: string; recovered_minor: string; impact_minor: string }>('select status, resolution, recovered_minor, impact_minor from discrepancies where group_id = $1', [g!.group_id]));
    expect(rows.every((r) => r.status === 'resolved' && r.resolution === 'credited' && String(r.recovered_minor) === String(Math.abs(Number(r.impact_minor))))).toBe(true);
    expect((await owner.get(`${org.base}/reports`)).text).toContain('180.00 USD credited back');
    // An earlier decision stays: the never_sent finding keeps its own recovered amount.
    await owner.post(`${org.base}/discrepancies/bulk`, { group: (await db.tenant(org.orgId, (tx) => tx.query<{ group_id: string }>("select group_id from discrepancies where cause = 'never_sent'")))[0]!.group_id, status: 'ignored' });
    const [ns] = await db.tenant(org.orgId, (tx) => tx.query<{ status: string }>("select status from discrepancies where cause = 'never_sent'"));
    expect(ns!.status).toBe('resolved');
  });

  it('decides for ticked findings', async () => {
    const open = await db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where status = 'open' order by id"));
    expect(open.length).toBe(2);
    const body = new URLSearchParams();
    for (const o of open) body.append('id', o.id);
    body.set('status', 'investigating');
    body.set('csrf', /name="csrf" value="([0-9a-f]{32})"/.exec((await owner.get('/onboarding')).text)![1]!);
    const res = await app.request(`${BASE}${org.base}/discrepancies/bulk`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE, Cookie: owner.cookie } });
    expect(res.status).toBe(303);
    expect(await db.tenant(org.orgId, (tx) => tx.query("select id from discrepancies where status = 'investigating'"))).toHaveLength(2);
  });

  it('carries resolutions back to the CLI', async () => {
    const res = await app.request(`${BASE}/api/v1/statuses?start=2026-01-01T00:00:00Z&end=2026-02-01T00:00:00Z`, { headers: { Authorization: `Bearer ${org.token}` } });
    const body = (await res.json()) as { discrepancies: { status: string; resolution?: { kind: string; recoveredMinor?: number } }[] };
    const resolved = body.discrepancies.filter((d) => d.status === 'resolved');
    expect(resolved.map((d) => d.resolution?.kind).sort()).toEqual(['credited', 'invoiced']);
    expect(resolved.find((d) => d.resolution?.kind === 'invoiced')!.resolution!.recoveredMinor).toBe(9999);
    // Under investigation still fails a run: someone is on it, but the money is not back yet.
    const r = await assure(org.token, ['--ledger', join(TUT, 'ledger.csv'), '--recording', join(TUT, 'recording.jsonl'), '--provider-usage', join(TUT, 'provider-usage.csv'), '--invoices', join(TUT, 'invoices.json'), '--fail-on', 'confirmed']);
    expect(r.code).toBe(1);
  });
});
