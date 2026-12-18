import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { digestWeekStart, sendWeeklyDigests } from '../src/digest.js';
import { silentLogger } from '../src/log.js';
import { noticeHtml } from '../src/notify.js';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);

describe('sample data', () => {
  it('is the example\'s own files', () => {
    const source = readFileSync(join(__dirname, '../src/sample.ts'), 'utf8');
    for (const f of ['ledger.csv', 'recording.jsonl', 'provider-usage.csv', 'invoices.json', 'kirbege.yml']) {
      expect(source.includes(JSON.stringify(readFileSync(join(__dirname, '../../../examples/revenue-assurance', f), 'utf8'))), f).toBe(true);
    }
  });
  it('fills an empty project in one click, says so, and goes away in one click', async () => {
    const b = await new hub.Browser().signIn('new@sample.test');
    const org = await b.setUp('Sample Co');
    expect((await b.get(org.base)).text).toContain('Load sample data');
    expect((await b.post(`${org.base}/sample`, {})).res.status).toBe(303);
    const overview = await b.get(org.base);
    expect(overview.text).toContain('You are looking at sample data');
    expect(overview.text).toContain('300.00 USD');
    expect((await b.get(`${org.base}/reports`)).text).toContain('Found and recovered, per billing period');
    const list = await b.get(`${org.base}/discrepancies?active=1`);
    expect(list.text).toContain('Acme Robotics'); // customer names from the sample
    expect((await b.post(`${org.base}/sample/remove`, {})).res.status).toBe(303);
    expect((await b.get(org.base)).text).toContain('Set up revenue assurance');
    expect(await hub.db.tenant(org.orgId, (tx) => tx.query('select id from discrepancies'))).toEqual([]);
  });
});

describe('customer page and recovery advice', () => {
  it('shows a customer across periods with every finding and how to recover it', async () => {
    const b = await new hub.Browser().signIn('fin@cust.test');
    const org = await b.setUp('Cust Co');
    await b.post(`${org.base}/sample`, {});
    const page = await b.get(`${org.base}/customers/cus_acme`);
    expect(page.res.status).toBe(200);
    expect(page.text).toContain('<h1>Acme Robotics</h1>');
    expect(page.text).toContain('January 2026');
    expect(page.text).toContain('Bill 100.00 USD by hand, as an invoice item');
    expect((await b.get(`${org.base}/customers/nobody`)).res.status).toBe(404);
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where cause = 'never_sent'"));
    const detail = await b.get(`${org.base}/discrepancies/${d!.id}`);
    expect(detail.text).toContain('Recommended action');
  });
});

describe('HTML email', () => {
  it('escapes everything and keeps lists as lists', () => {
    const h = noticeHtml({ subject: 'Alert <b>', text: 'Intro line\n\n- cus_<script>: lost\n- cus_b: fine', url: 'https://hub.test/x?a=1&b=2' }, 'footer');
    expect(h).toContain('Alert &lt;b&gt;');
    expect(h).toContain('<li style="margin:2px 0">cus_&lt;script&gt;: lost</li>');
    expect(h).toContain('href="https://hub.test/x?a=1&amp;b=2"');
    expect(h).not.toContain('<script>');
  });

  it('alerts carry an HTML version', async () => {
    const b = await new hub.Browser().signIn('html@alerts.test');
    const org = await b.setUp('Html Co');
    hub.mailer.sent.length = 0;
    await hub.assure(org.token);
    const alert = hub.mailer.sent.find((m) => m.subject.includes('new confirmed'))!;
    expect(alert.html).toContain('<h1');
    expect(alert.text).toContain('Not billed:');
  });
});

describe('weekly digest', () => {
  it('starts weeks on Monday 08:00 UTC', () => {
    expect(digestWeekStart(new Date('2026-03-04T12:00:00Z')).toISOString()).toBe('2026-03-02T08:00:00.000Z'); // Wednesday
    expect(digestWeekStart(new Date('2026-03-02T07:59:00Z')).toISOString()).toBe('2026-02-23T08:00:00.000Z'); // Monday, before 8
    expect(digestWeekStart(new Date('2026-03-02T08:00:00Z')).toISOString()).toBe('2026-03-02T08:00:00.000Z');
  });

  it('sends once a week to members who want it, with totals and this week\'s deadlines', async () => {
    const b = await new hub.Browser().signIn('cfo@digest.test');
    const org = await b.setUp('Digest Co');
    await b.post(`/o/${org.orgId}/settings/members`, { email: 'eng@digest.test', role: 'member' });
    await b.post(`${org.base}/sample`, {});
    const eng = await new hub.Browser().signIn('eng@digest.test');
    const [u] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from users where email = 'eng@digest.test'"));
    await eng.post(`/o/${org.orgId}/settings/members/${u!.id}`, { digest: 'off' });
    // A deadline in the coming week on one finding.
    const monday = new Date('2026-03-02T09:00:00Z');
    await hub.db.tenant(org.orgId, (tx) => tx.query("update discrepancies set recovery_deadline = $1, recovery_action = 'resend' where cause = 'never_sent'", [new Date('2026-03-05T00:00:00Z')]));
    hub.mailer.sent.length = 0;
    const n = await sendWeeklyDigests(hub.db, hub.mailer, silentLogger, 'http://hub.test', monday);
    const mine = hub.mailer.sent.filter((m) => m.subject === 'Kirbege weekly: Digest Co');
    expect(mine.map((m) => m.to)).toEqual(['cfo@digest.test']);
    expect(n).toBeGreaterThanOrEqual(1);
    expect(mine[0]!.text).toContain('- Still open, confirmed: 300.00 USD not billed, 120.00 USD over-billed');
    expect(mine[0]!.text).toContain('- 2026-03-05: Acme Robotics (cus_acme), send the usage (100.00 USD not billed)');
    expect(mine[0]!.html).toContain('Act this week');
    // The same amount, where it is only potential, says so: it may not be owed.
    for (const [confidence, label] of [['potential', 'potential'], ['investigate', 'to investigate']] as const) {
      await hub.db.tenant(org.orgId, (tx) => tx.query("update discrepancies set confidence = $1 where cause = 'never_sent'", [confidence]));
      await hub.db.system((tx) => tx.query('update organizations set last_digest_at = null where id = $1', [org.orgId]));
      hub.mailer.sent.length = 0;
      await sendWeeklyDigests(hub.db, hub.mailer, silentLogger, 'http://hub.test', monday);
      expect(hub.mailer.sent.find((m) => m.subject === 'Kirbege weekly: Digest Co')!.text).toContain(`Acme Robotics (cus_acme), send the usage (100.00 USD not billed, ${label})`);
    }
    hub.mailer.sent.length = 0;
    await sendWeeklyDigests(hub.db, hub.mailer, silentLogger, 'http://hub.test', new Date('2026-03-04T09:00:00Z'));
    expect(hub.mailer.sent.filter((m) => m.subject === 'Kirbege weekly: Digest Co')).toEqual([]); // once a week
  });

  it('one organization whose digest fails does not cost the others theirs, and is tried again at the next check', async () => {
    const own = await startHub();
    const orgs = [];
    for (const name of ['Broken Co', 'Fine Co', 'Also Fine Co']) {
      const b = await new own.Browser().signIn(`cfo@${name.split(' ')[0]!.toLowerCase()}${orgs.length}.test`);
      const org = await b.setUp(name);
      await b.post(`${org.base}/sample`, {});
      orgs.push(org);
    }
    const broken = orgs[0]!.orgId;
    let failing = true;
    const db = { ...own.db, tenant: (<T>(orgId: string, fn: (tx: never) => Promise<T>, ...rest: never[]) =>
      failing && orgId === broken ? Promise.reject(new Error('canceling statement due to statement timeout')) : own.db.tenant(orgId, fn as never, ...rest)) as typeof own.db.tenant };
    const errors: string[] = [];
    const log = { ...silentLogger, error: (msg: string) => { errors.push(msg); } };
    const monday = new Date('2026-03-02T09:00:00Z');
    const subjects = () => own.mailer.sent.filter((m) => m.subject.startsWith('Kirbege weekly')).map((m) => m.subject).sort();
    own.mailer.sent.length = 0;
    expect(await sendWeeklyDigests(db, own.mailer, log, 'http://hub.test', monday)).toBe(2);
    expect(subjects()).toEqual(['Kirbege weekly: Also Fine Co', 'Kirbege weekly: Fine Co']);
    expect(errors).toEqual(['digest failed']);
    // Handed back: the next hourly check sends it, and only it.
    failing = false;
    own.mailer.sent.length = 0;
    expect(await sendWeeklyDigests(db, own.mailer, log, 'http://hub.test', new Date('2026-03-02T10:00:00Z'))).toBe(1);
    expect(subjects()).toEqual(['Kirbege weekly: Broken Co']);
    own.mailer.sent.length = 0;
    expect(await sendWeeklyDigests(db, own.mailer, log, 'http://hub.test', new Date('2026-03-02T11:00:00Z'))).toBe(0);
  }, 60_000);
});
