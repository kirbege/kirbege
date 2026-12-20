import { beforeAll, describe, expect, it } from 'vitest';
import { reconcileRevenue } from '../../../packages/core/test/known.js';
import { compareUsage } from '../src/anomalies.js';
import { BASE, startHub } from './helpers.js';
import { causeTitle } from '../src/views/parts.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);

describe('Connect page', () => {
  it('walks through config, token and a daily job with this hub filled in', async () => {
    const b = await new hub.Browser().signIn('connect@x.test');
    const org = await b.setUp('Connect Co'); // creates its token through the Connect page
    expect(org.token).toMatch(/^kbk_/);
    const page = await b.get(`${org.base}/connect`);
    expect(page.res.status).toBe(200);
    expect(page.text).toContain('hubUrl: http://hub.test');
    expect(page.text).toContain('npx --yes kirbege assure');
    expect(page.text).toContain('${{ secrets.KIRBEGE_HUB_TOKEN }}');
    expect(page.text).toContain('npx kirbege ledger check');
  });

  it('viewers can read it but not create tokens', async () => {
    const owner = await new hub.Browser().signIn('owner@cv.test');
    const org = await owner.setUp('CV');
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'viewer@cv.test', role: 'viewer' });
    const v = await new hub.Browser().signIn('viewer@cv.test');
    expect((await v.get(`${org.base}/connect`)).text).toContain('Ask an admin');
    expect((await v.post(`${org.base}/connect/token`, { name: 'x' })).res.status).toBe(403);
  });
});

describe('read API', () => {
  let org: { orgId: string; base: string; token: string };
  beforeAll(async () => {
    const b = await new hub.Browser().signIn('api@read.test');
    org = await b.setUp('Read Co');
    await hub.assure(org.token);
  });

  it('lists runs, one run, findings and causes for the token\'s project', async () => {
    const runs = (await (await hub.api(org.token, '/api/v1/runs')).json()) as { data: { id: string; summary: { discrepancies: number } }[] };
    expect(runs.data).toHaveLength(1);
    expect(runs.data[0]!.summary.discrepancies).toBe(4);
    const run = (await (await hub.api(org.token, `/api/v1/runs/${runs.data[0]!.id}`)).json()) as { notChecked: string[]; customers: unknown[] };
    expect(run.customers).toHaveLength(3);
    const confirmed = (await (await hub.api(org.token, '/api/v1/discrepancies?confidence=confirmed')).json()) as { data: { impactMinor: number; cause: string; group: string }[] };
    expect(confirmed.data.map((d) => d.impactMinor).sort((a, b) => a - b)).toEqual([-12000, 10000, 20000]);
    expect(confirmed.data.every((d) => d.cause && /^grp_/.test(d.group))).toBe(true);
    const causes = (await (await hub.api(org.token, '/api/v1/causes')).json()) as { data: { title: string; advice: string; confirmedUnderMinor: number }[] };
    expect(causes.data[0]).toMatchObject({ title: '1 event arrived too old for the provider to accept (cus_cove)', confirmedUnderMinor: 20000 });
  });

  it('needs a valid token and stays inside its project', async () => {
    expect((await hub.api('nope', '/api/v1/runs')).status).toBe(401);
    const other = await new hub.Browser().signIn('other@read.test');
    const o = await other.setUp('Other Read');
    const theirs = (await (await hub.api(o.token, '/api/v1/discrepancies')).json()) as { data: unknown[] };
    expect(theirs.data).toEqual([]);
    const runs = (await (await hub.api(org.token, '/api/v1/runs')).json()) as { data: { id: string }[] };
    expect((await hub.api(o.token, `/api/v1/runs/${runs.data[0]!.id}`)).status).toBe(404);
  });
});

describe('unusual usage', () => {
  it('flags customers that stopped, fell by more than half, or tripled; ignores small ones', () => {
    const prev = [{ customer: 'a', ledgerUsage: '1000' }, { customer: 'b', ledgerUsage: '1000' }, { customer: 'c', ledgerUsage: '1000' }, { customer: 'd', ledgerUsage: '1000' }, { customer: 'tiny', ledgerUsage: '5' }];
    const cur = [{ customer: 'b', ledgerUsage: '400' }, { customer: 'c', ledgerUsage: '3500' }, { customer: 'd', ledgerUsage: '900' }, { customer: 'tiny', ledgerUsage: '0' }];
    expect(compareUsage(prev, cur)).toEqual([
      { customer: 'a', kind: 'stopped', previous: '1000', current: '0', changePct: -100 },
      { customer: 'b', kind: 'dropped', previous: '1000', current: '400', changePct: -60 },
      { customer: 'c', kind: 'spiked', previous: '1000', current: '3500', changePct: 250 },
    ]);
  });

  it('compares a finished period with the one before, alerts once, and shows it', async () => {
    const b = await new hub.Browser().signIn('ops@usage.test');
    const org = await b.setUp('Usage Co');
    // December: everyone used a lot. January (the example): cus_cove's usage is gone from the ledger.
    const { parseLedger } = await import('../../../packages/core/src/index.js');
    const upload = async (period: { start: string; end: string }, csv: string) => {
      const r = reconcileRevenue({ period, aggregation: 'sum', detectedAt: new Date().toISOString(), plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.01' } } }, usage: parseLedger(csv, 'l') });
      return hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify(r) });
    };
    const dec = { start: '2025-12-01T00:00:00Z', end: '2026-01-01T00:00:00Z' };
    const jan = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
    expect((await upload(dec, 'customer,quantity\ncus_a,1000\ncus_b,1000\ncus_c,1000')).status).toBe(201);
    hub.mailer.sent.length = 0;
    const res = await upload(jan, 'customer,quantity\ncus_a,1000\ncus_b,300');
    expect(((await res.json()) as { unusualUsage: number }).unusualUsage).toBe(2);
    const alert = hub.mailer.sent.find((m) => m.subject.startsWith('Unusual usage'))!;
    expect(alert.subject).toBe('Unusual usage in Production billing: 2 customers');
    expect(alert.text).toContain('- cus_b: fell by 70% (1000 → 300)');
    expect(alert.text).toContain('- cus_c: stopped (1000 → 0)');
    hub.mailer.sent.length = 0;
    await upload(jan, 'customer,quantity\ncus_a,1000\ncus_b,301'); // a later run of the same period
    expect(hub.mailer.sent.filter((m) => m.subject.startsWith('Unusual usage'))).toEqual([]);
    const overview = await b.get(org.base);
    expect(overview.text).toContain('Unusual usage, January 2026');
    // A period still in progress is never judged.
    const now = new Date();
    const thisMonth = { start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(), end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString() };
    const res2 = await upload(thisMonth, 'customer,quantity\ncus_a,1');
    expect(((await res2.json()) as { unusualUsage: number }).unusualUsage).toBe(0);
  });
});

describe('unusual usage against the usual, reviewed by a person', () => {
  it('the usual is each customer\'s median of up to six earlier periods: one odd month does not set off the next', async () => {
    const { baselineOf } = await import('../src/anomalies.js');
    const runs = [[1000, 0], [1100, 0], [5000, 0]].map(([a, p]) => [{ customer: 'a', ledgerUsage: String(a) }, ...(p ? [{ customer: 'p', ledgerUsage: String(p) }] : [])]);
    expect(baselineOf(runs)).toEqual([{ customer: 'a', ledgerUsage: '1100' }]);
    expect(baselineOf([[{ customer: 'a', ledgerUsage: '10' }], [{ customer: 'a', ledgerUsage: '20' }]])).toEqual([{ customer: 'a', ledgerUsage: '15' }]);
    // Against the usual (1100), 1200 is normal, though 1200 is far below last month's 5000.
    expect(compareUsage(baselineOf(runs), [{ customer: 'a', ledgerUsage: '1200' }])).toEqual([]);
    expect(compareUsage(runs[2]!, [{ customer: 'a', ledgerUsage: '1200' }])).toEqual([{ customer: 'a', kind: 'dropped', previous: '5000', current: '1200', changePct: -76 }]);
    // Provider counts are kept only when every run has them.
    const withProvider = (n: string) => [{ customer: 'a', ledgerUsage: n, billedUsage: n, billedSource: 'provider' }];
    expect(baselineOf([withProvider('10'), withProvider('30')])).toEqual([{ customer: 'a', ledgerUsage: '20', billedUsage: '20', billedSource: 'provider' }]);
    expect(baselineOf([withProvider('10'), [{ customer: 'a', ledgerUsage: '30' }]])).toEqual([{ customer: 'a', ledgerUsage: '20' }]);
  });

  it('uses the project\'s thresholds, and a member reviews each flag once, with a reason, in the audit log', async () => {
    const b = await new hub.Browser().signIn('ops@review.test');
    const org = await b.setUp('Review Co');
    const { parseLedger } = await import('../../../packages/core/src/index.js');
    const upload = async (period: { start: string; end: string }, csv: string) => {
      const r = reconcileRevenue({ period, aggregation: 'sum', detectedAt: new Date().toISOString(), plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.01' } } }, usage: parseLedger(csv, 'l') });
      return (await (await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify(r) })).json()) as { unusualUsage: number };
    };
    const month = (y: number, m: number) => ({ start: new Date(Date.UTC(y, m, 1)).toISOString(), end: new Date(Date.UTC(y, m + 1, 1)).toISOString() });
    for (const [m, n] of [[8, 1000], [9, 1000], [10, 4000]] as const) await upload(month(2025, m), `customer,quantity\ncus_a,${n}\ncus_b,1000`);
    // November's 4000 set no baseline on its own: December's 1100 is usual against the median (1000).
    expect((await upload(month(2025, 11), 'customer,quantity\ncus_a,1100\ncus_b,1000')).unusualUsage).toBe(0);
    // Tighter thresholds: a fall below 90% of usual is flagged.
    const [{ id: projectId }] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects')) as [{ id: string }];
    expect((await b.post(`/o/${org.orgId}/settings/projects/${projectId}/anomaly-thresholds`, { drop_pct: '150', spike: '3' })).text).toContain('Enter a whole percent from 1 to 99');
    expect((await b.post(`/o/${org.orgId}/settings/projects/${projectId}/anomaly-thresholds`, { drop_pct: '90', spike: '1' })).text).toContain('Enter a multiple above 1');
    await b.post(`/o/${org.orgId}/settings/projects/${projectId}/anomaly-thresholds`, { drop_pct: '90', spike: '2.5' });
    expect((await b.get(`/o/${org.orgId}/settings/alerts`)).text).toContain('value="90"');
    expect((await upload(month(2026, 0), 'customer,quantity\ncus_a,1000\ncus_b,850')).unusualUsage).toBe(1);
    const overview = (await b.get(org.base)).text;
    expect(overview).toContain('the median of up to six earlier periods (here 4)');
    expect(overview).toContain('name="review" value="problem"');
    const key = { customer: 'cus_b', kind: 'dropped', period_start: month(2026, 0).start, period_end: month(2026, 0).end };
    await b.post(`${org.base}/anomalies/review`, { ...key, review: 'expected', note: 'Customer paused a project' });
    expect((await b.post(`${org.base}/anomalies/review`, { ...key, review: 'problem' })).text).toContain('Already reviewed');
    const after = (await b.get(org.base)).text;
    expect(after).toContain('Expected');
    expect(after).toContain('Customer paused a project');
    expect(after).not.toContain('name="review" value="problem"');
    const [entry] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ detail: { review: string; note: string } }>("select detail from audit_log where action = 'anomaly.reviewed'"));
    expect(entry!.detail).toMatchObject({ customer: 'cus_b', review: 'expected', note: 'Customer paused a project' });
    expect((await b.post(`${org.base}/anomalies/review`, { ...key, review: 'maybe' })).text).toContain('Choose a problem or expected');
  });
});

describe('assignment', () => {
  it('assigns a finding, emails the assignee, and filters by "assigned to me"', async () => {
    const owner = await new hub.Browser().signIn('lead@assign.test');
    const org = await owner.setUp('Assign Co');
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'analyst@assign.test', role: 'member' });
    await hub.assure(org.token);
    const analyst = await new hub.Browser().signIn('analyst@assign.test');
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where cause = 'never_sent'"));
    const [u] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from users where email = 'analyst@assign.test'"));
    hub.mailer.sent.length = 0;
    expect((await owner.post(`${org.base}/discrepancies/${d!.id}/assign`, { assignee: u!.id })).res.status).toBe(303);
    expect(hub.mailer.sent.map((m) => [m.to, m.subject])).toEqual([['analyst@assign.test', 'lead@assign.test assigned you a billing issue in Production billing']]);
    const mine = await analyst.get(`${org.base}/discrepancies?assignee=me`);
    expect(mine.text).toContain('Event evt_3 was never sent to the provider');
    expect(mine.text).not.toContain('retry-9f2c');
    expect((await owner.post(`${org.base}/discrepancies/${d!.id}/assign`, { assignee: '00000000-0000-4000-8000-000000000000' })).res.status).toBe(400);
  });
});

describe('comments', () => {
  it('members comment on a finding, followers get a link (not the text), viewers read only, another org sees nothing', async () => {
    const owner = await new hub.Browser().signIn('lead@comments.test');
    const org = await owner.setUp('Comments Co');
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'analyst@comments.test', role: 'member' });
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'viewer@comments.test', role: 'viewer' });
    await hub.assure(org.token);
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where cause = 'never_sent'"));
    const [u] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from users where email = 'analyst@comments.test'"));
    await owner.post(`${org.base}/discrepancies/${d!.id}/assign`, { assignee: u!.id });
    hub.mailer.sent.length = 0;
    const res = await owner.post(`${org.base}/discrepancies/${d!.id}/comments`, { body: 'The worker crashed at 21:30 <script>x</script>' });
    expect(res.res.status).toBe(303);
    expect(hub.mailer.sent.map((m) => m.to)).toEqual(['analyst@comments.test']);
    expect(hub.mailer.sent[0]!.text).not.toContain('worker crashed');
    const analyst = await new hub.Browser().signIn('analyst@comments.test');
    const page = (await analyst.get(`${org.base}/discrepancies/${d!.id}`)).text;
    expect(page).toContain('The worker crashed at 21:30 &lt;script&gt;');
    expect(page).toContain('lead@comments.test');
    hub.mailer.sent.length = 0;
    await analyst.post(`${org.base}/discrepancies/${d!.id}/comments`, { body: 'Resent by hand.' });
    expect(hub.mailer.sent.map((m) => m.to)).toEqual(['lead@comments.test']);
    const viewer = await new hub.Browser().signIn('viewer@comments.test');
    expect((await viewer.get(`${org.base}/discrepancies/${d!.id}`)).text).toContain('Resent by hand.');
    expect((await viewer.post(`${org.base}/discrepancies/${d!.id}/comments`, { body: 'x' })).res.status).toBe(403);
    expect((await owner.post(`${org.base}/discrepancies/${d!.id}/comments`, { body: '   ' })).res.status).toBe(400);
    const other = await new hub.Browser().signIn('other@comments.test');
    const otherOrg = await other.setUp('Other Co');
    expect(await hub.db.tenant(otherOrg.orgId, (tx) => tx.query('select * from finding_comments'))).toEqual([]);
    const exported = JSON.parse((await owner.get(`/o/${org.orgId}/settings/export`)).text) as { findingComments: { body: string }[] };
    expect(exported.findingComments.map((k) => k.body)).toEqual(['The worker crashed at 21:30 <script>x</script>', 'Resent by hand.']);
  });
});

describe('one-click actions on a finding', () => {
  it('?do=acknowledge and ?do=assign-me ask to confirm (nothing changes on GET); viewers see no form', async () => {
    const owner = await new hub.Browser().signIn('lead@quick.test');
    const org = await owner.setUp('Quick Co');
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'viewer@quick.test', role: 'viewer' });
    await hub.assure(org.token);
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where cause = 'never_sent'"));
    const url = `${org.base}/discrepancies/${d!.id}`;
    expect((await owner.get(`${url}?do=acknowledge`)).text).toContain('Mark this issue as acknowledged?');
    const [still] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ status: string }>('select status from discrepancies where id = $1', [d!.id]));
    expect(still!.status).toBe('open');
    expect((await owner.post(`${url}/status`, { status: 'acknowledged', note: '' })).res.status).toBe(303);
    const [now] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ status: string }>('select status from discrepancies where id = $1', [d!.id]));
    expect(now!.status).toBe('acknowledged');
    expect((await owner.get(`${url}?do=assign-me`)).text).toContain('Assign this issue to yourself?');
    const viewer = await new hub.Browser().signIn('viewer@quick.test');
    expect((await viewer.get(`${url}?do=acknowledge`)).text).not.toContain('Mark this issue as acknowledged?');
  });
});

describe('export and deletion', () => {
  it('an owner exports everything, and deletes the organization for good', async () => {
    const owner = await new hub.Browser().signIn('owner@gdpr.test');
    const org = await owner.setUp('GDPR Co');
    await hub.assure(org.token);
    const exp = await owner.get(`/o/${org.orgId}/settings/export`);
    expect(exp.res.headers.get('content-disposition')).toContain('attachment');
    const data = JSON.parse(exp.text) as { organization: { name: string }; discrepancies: unknown[]; apiTokens: { prefix: string }[]; members: { email: string }[] };
    expect(data.organization.name).toBe('GDPR Co');
    expect(data.discrepancies).toHaveLength(4);
    expect(JSON.stringify(data)).not.toContain(org.token); // tokens are exported by prefix only
    expect(data.members.map((m) => m.email)).toEqual(['owner@gdpr.test']);

    expect((await owner.post(`/o/${org.orgId}/settings/delete`, { confirm: 'wrong name' })).res.status).toBe(400);
    expect((await owner.post(`/o/${org.orgId}/settings/delete`, { confirm: 'GDPR Co' })).res.status).toBe(303);
    const left = await hub.db.system((tx) => tx.query('select 1 from discrepancies where org_id = $1 union all select 1 from runs where org_id = $1 union all select 1 from api_tokens where org_id = $1', [org.orgId]));
    expect(left).toEqual([]);
    expect((await hub.api(org.token, '/api/v1/runs')).status).toBe(401);
    expect((await owner.get('/')).res.headers.get('location')).toBe('/onboarding');
  });

  it('only the owner can', async () => {
    const owner = await new hub.Browser().signIn('o2@gdpr.test');
    const org = await owner.setUp('GDPR 2');
    await owner.post(`/o/${org.orgId}/settings/members`, { email: 'admin@gdpr.test', role: 'admin' });
    const admin = await new hub.Browser().signIn('admin@gdpr.test');
    expect((await admin.get(`/o/${org.orgId}/settings/export`)).res.status).toBe(403);
    expect((await admin.post(`/o/${org.orgId}/settings/delete`, { confirm: 'GDPR 2' })).res.status).toBe(403);
  });
});

describe('fixes that did not take', () => {
  it('reopens a finding marked "usage corrected" when the provider still bills the old amount, and says so once', async () => {
    const b = await new hub.Browser().signIn('fix@reopen.test');
    const org = await b.setUp('Reopen Co');
    await hub.assure(org.token);
    const list = (await (await hub.api(org.token, '/api/v1/discrepancies?limit=100')).json()) as { data: { id: string; customer: string; category: string; status: string }[] };
    const missing = list.data.find((d) => d.customer === 'cus_acme' && d.category === 'missing_usage')!;
    await b.post(`${org.base}/discrepancies/${missing.id}/status`, { status: 'resolved', resolution: 'usage_corrected', note: 'resent evt_3' });
    // A document and an approval on the resolution (an uploaded report can carry a document for any resolution).
    const settled = () => hub.db.tenant(org.orgId, (tx) => tx.query<{ recovered_ref: string | null; recovered_minor: string | null; status_by: string | null; approved_by: string | null; approved_at: Date | null }>(
      'select recovered_ref, recovered_minor, status_by, approved_by, approved_at from discrepancies where id = $1', [missing.id]));
    await hub.db.system((tx) => tx.query("update discrepancies set recovered_ref = 'INV-0042', approved_by = status_by, approved_at = now() where id = $1", [missing.id]));
    expect((await settled())[0]).toMatchObject({ recovered_ref: 'INV-0042', status_by: expect.any(String), approved_by: expect.any(String) });
    hub.mailer.sent.length = 0;
    // The next run: the example's provider usage still lacks evt_3's 500 units.
    const second = await hub.assure(org.token);
    expect(second.err).toMatch(/1 reopened: marked fixed, but the bill is still wrong/);
    expect(second.out).toMatch(/Marked fixed, but the bill is still wrong \(1\):\n {2}cus_acme · 100\.00 USD not billed · Marked resolved \(usage corrected\), but the provider still counts 1300 API requests against 1800/);
    const all = (await (await hub.api(org.token, '/api/v1/discrepancies?limit=100')).json()) as { data: { id: string; status: string; note: string; resolution: string | null }[] };
    const after = all.data.find((d) => d.id === missing.id)!;
    expect(after).toMatchObject({ status: 'open', resolution: null, note: expect.stringMatching(/has not reached the bill/) });
    // Nothing of the resolution is left: no recovered amount or document, and nobody named as having settled or approved it.
    expect((await settled())[0]).toEqual({ recovered_ref: null, recovered_minor: null, status_by: null, approved_by: null, approved_at: null });
    const page = (await b.get(`${org.base}/discrepancies/${missing.id}`)).text;
    expect(page).not.toContain('INV-0042');
    expect(page).not.toMatch(/Set to New[^<]*by /);
    const mail = hub.mailer.sent.find((m) => m.subject.includes('did not take'))!;
    expect(mail.subject).toBe('1 billing fix did not take in Production billing');
    expect(mail.text).toContain('- cus_acme (100.00 USD not billed): Marked resolved (usage corrected)');
    // Reopened, it is an ordinary open finding: a third run does not reopen or alert again.
    hub.mailer.sent.length = 0;
    expect((await hub.assure(org.token)).err).not.toMatch(/reopened/);
    expect(hub.mailer.sent.filter((m) => m.subject.includes('did not take'))).toEqual([]);
  });
});

describe('charges to bill', () => {
  it('downloads the open, confirmed findings to bill or credit by hand, in the CLI\'s format', async () => {
    const b = await new hub.Browser().signIn('finance@charges.test');
    const org = await b.setUp('Charges Co');
    await hub.assure(org.token);
    expect((await b.get(`${org.base}/discrepancies`)).text).toContain('Charges to bill (CSV)');
    const { res, text } = await b.get(`${org.base}/charges.csv?preamble=0`);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="charges-production-billing.csv"');
    const rows = text.trim().split('\n');
    expect(rows[0]).toBe('finding,customer,provider_customer,customer_name,kind,amount,currency,reason,period');
    expect(rows.slice(1).map((r) => r.split(',').slice(1, 7).join(',')).sort()).toEqual([
      'cus_acme,,,charge,100.00,USD', 'cus_bolt,,,credit,120.00,USD', 'cus_cove,,,charge,200.00,USD',
    ]);
    expect(rows.every((r) => r.endsWith('2026-01-01..2026-02-01') || r.startsWith('finding'))).toBe(true);
    // Once a finding is resolved, finance no longer sees it to bill.
    const acme = rows.find((r) => r.includes(',cus_acme,'))!.split(',')[0]!;
    await b.post(`${org.base}/discrepancies/${acme}/status`, { status: 'resolved', resolution: 'invoiced', reference: 'ii_1QxAcme' });
    expect((await b.get(`${org.base}/charges.csv`)).text).not.toContain(acme);
  });

  it('a credit is left out, and the customer named, while credit notes already issued to them are undecided', async () => {
    const b = await new hub.Browser().signIn('credited@charges.test');
    const org = await b.setUp('Credited Co');
    await hub.assure(org.token);
    const bolt = async () => (await b.get(`${org.base}/charges.csv?preamble=0`)).text.includes(',cus_bolt,');
    expect(await bolt()).toBe(true);
    // Their invoice was credited after it was issued: the finding assure makes of it (apart from the over-billing).
    const cols = (await hub.db.tenant(org.orgId, (tx) => tx.query<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'discrepancies' and is_generated = 'NEVER'"))).map((c) => c.column_name);
    const same = cols.filter((c) => !['id', 'cause', 'confidence', 'customer', 'recovery_action'].includes(c)).join(', ');
    await hub.db.tenant(org.orgId, (tx) => tx.query(`insert into discrepancies (id, cause, confidence, customer, recovery_action, ${same}) select 'disc_' || left(md5('credit' || id), 16), 'credit_note', 'investigate', customer, 'investigate', ${same} from discrepancies where customer in ('cus_bolt', 'cus_cove')`));
    // Before: the file asked for a second credit of 120.00.
    expect(await bolt()).toBe(false);
    const full = (await b.get(`${org.base}/charges.csv`)).text;
    expect(full).toContain('Credits left out for 1 customer (cus_bolt): credit notes were already issued on their invoices');
    expect(full).toContain(',cus_cove,,,charge,200.00,USD'); // usage not billed is not what a credit note gave back
    // Decided (they were for something else): the credit is listed again.
    await hub.db.tenant(org.orgId, (tx) => tx.query("update discrepancies set status = 'resolved', resolution = 'not_an_issue' where cause = 'credit_note' and customer = 'cus_bolt'"));
    expect(await bolt()).toBe(true);
  });
});

describe('before the invoice closes', () => {
  it('the alert names what was not billed and what was billed too much, each apart', async () => {
    const { alertClosing } = await import('../src/alerts.js');
    let lines: string[] = [];
    const told = async (...amounts: [number, string][]) => {
      let text = '';
      await alertClosing({ send: async (_org: string, m: { text: string }) => { text = m.text; } } as never, { orgId: 'o', projectName: 'P', url: 'u', currency: 'usd', digits: 2 }, {
        duplicate: false, closing: { closesAt: '2026-03-01T01:00:00Z', provider: 'stripe', fixable: amounts.map(([amountMinor, confidence], i) => ({ id: `d${i}`, customer: 'c', action: amountMinor < 0 ? 'cancel' : 'resend', deadline: '2026-03-01T01:00:00Z', confidence, amountMinor })) },
      } as never);
      lines = text.split('\n').filter((l) => l.startsWith('- '));
      return /normal way(.*?); after it/.exec(text)![1];
    };
    expect(await told([5000, 'confirmed'], [-1200, 'confirmed'], [-900, 'potential'])).toBe(' (50.00 USD not billed and 12.00 USD over-billed, confirmed)');
    expect(await told([-1200, 'confirmed'])).toBe(' (12.00 USD over-billed, confirmed)');
    expect(await told([-900, 'potential'])).toBe('');
    // Less than a cent: no amount, and above all none that reads as over-billing (2026-12-16 review).
    expect(await told([0, 'confirmed'])).toBe('');
    expect(lines).toEqual(['- by 2026-03-01 01:00 UTC: c, send the usage']);
  });

  it('alerts once per finding that can still be fixed the normal way, and shows it on the overview and the run', async () => {
    const { closeWindow, parseLedger } = await import('@kirbege/core');
    const at = '2026-03-01T00:20:00Z';
    const closing = await startHub({ now: () => new Date(at) });
    const rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
    const sent = (id: string, timestamp: string) => ({ id, customer: 'acme', quantity: '100', timestamp, receivedAt: timestamp.replace(':00Z', ':03Z'), status: 'counted' as const, message: 'counted' });
    const report = (ledger: string, generatedAt = at) => {
      const submitted = [sent('e1', '2026-02-10T10:00:00Z')];
      const r = reconcileRevenue({
        period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } },
        aggregation: 'sum', usage: parseLedger(`id,customer,quantity,timestamp\n${ledger}`, 'ledger.csv'), submitted, submittedSource: 'send.jsonl', providerTotals: { acme: '100' }, providerSource: 'stripe', detectedAt: generatedAt, rules,
      });
      r.close = closeWindow(r, { rules, submitted, now: new Date(at) });
      return JSON.stringify(r);
    };
    const b = await new closing.Browser().signIn('close@window.test');
    const org = await b.setUp('Close Co');
    const upload = (body: string) => closing.app.request(`${BASE}/api/v1/reports`, { method: 'POST', body, headers: { Authorization: `Bearer ${org.token}`, 'Content-Type': 'application/json' } });
    closing.mailer.sent.length = 0;
    expect((await upload(report('e1,acme,100,2026-02-10T10:00:00Z\ne2,acme,500,2026-02-11T10:00:00Z\n'))).status).toBe(201);
    const mail = closing.mailer.sent.find((m) => m.subject.startsWith('Fix before'))!;
    expect(mail.subject).toBe('Fix before 2026-03-01 01:00 UTC: 1 billing issue in Production billing');
    expect(mail.text).toContain("Stripe closes this period's invoice at 2026-03-01 01:00 UTC. Until then, this issue can be fixed the normal way (50.00 USD not billed, confirmed); after it, only by hand.");
    expect(mail.text).toContain('- by 2026-03-01 01:00 UTC: acme, send the usage (50.00 USD)');
    // The banner, and the run page with what to send.
    expect((await b.get(org.base)).text).toContain('Stripe closes the invoice for February 2026 at 2026-03-01 01:00 UTC.');
    const runs = (await (await closing.api(org.token, '/api/v1/runs')).json()) as { data: { id: string }[] };
    const run = (await b.get(`${org.base}/runs/${runs.data[0]!.id}`)).text;
    expect(run).toContain('<h2>Invoice close</h2>');
    expect(run).toContain('Send the usage');
    expect(run).toMatch(/Delivery to Stripe: 1 event · median 3s/);
    // The next run finds the same finding plus a new one: only the new one is alerted.
    closing.mailer.sent.length = 0;
    await upload(report('e1,acme,100,2026-02-10T10:00:00Z\ne2,acme,500,2026-02-11T10:00:00Z\ne3,acme,200,2026-02-12T10:00:00Z\n'));
    const again = closing.mailer.sent.filter((m) => m.subject.startsWith('Fix before'));
    expect(again).toHaveLength(1);
    expect(again[0]!.subject).toContain('1 billing issue');
    expect(again[0]!.text).toContain('(20.00 USD)');
    // A report made before those, uploaded after them: what it lists may be fixed since, and nothing is alerted (2026-12-16 review).
    closing.mailer.sent.length = 0;
    const late = report('e1,acme,100,2026-02-10T10:00:00Z\ne4,acme,300,2026-02-13T10:00:00Z\n', '2026-03-01T00:10:00Z');
    expect(JSON.parse(late).close.fixable).toHaveLength(1);
    expect((await upload(late)).status).toBe(201);
    expect(closing.mailer.sent.filter((m) => m.subject.startsWith('Fix before'))).toEqual([]);
  });

  it('says whether the billed units are the provider\'s own or a prediction from what was sent', async () => {
    const { closeWindow, coverageOf, parseLedger } = await import('@kirbege/core');
    const at = '2026-03-01T00:20:00Z';
    const hub = await startHub({ now: () => new Date(at) });
    const rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
    const submitted = [{ id: 'e1', customer: 'acme', quantity: '100', timestamp: '2026-02-10T10:00:00Z', receivedAt: '2026-02-10T10:00:03Z', status: 'counted' as const, message: 'counted' }];
    const report = (provider: boolean) => {
      const r = reconcileRevenue({
        period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } },
        aggregation: 'sum', usage: parseLedger('id,customer,quantity,timestamp\ne1,acme,100,2026-02-10T10:00:00Z\n', 'ledger.csv'), submitted, submittedSource: 'send.jsonl', detectedAt: at, rules,
        ...(provider ? { providerTotals: { acme: '100' }, providerSource: 'stripe' } : {}),
      });
      r.close = closeWindow(r, { rules, submitted, now: new Date(at) });
      r.coverage = coverageOf(r); // as `kirbege assure` does before it uploads
      return JSON.stringify(r);
    };
    // One organization per report: both are for the same period at the same moment, so one project would show either.
    const reportsPageFor = async (email: string, name: string, provider: boolean) => {
      const b = await new hub.Browser().signIn(email);
      const org = await b.setUp(name);
      const res = await hub.app.request(`${BASE}/api/v1/reports`, { method: 'POST', body: report(provider), headers: { Authorization: `Bearer ${org.token}`, 'Content-Type': 'application/json' } });
      expect(res.status).toBe(201);
      return (await b.get(`${org.base}/reports`)).text;
    };
    // From a send log alone, the count is Kirbege's prediction, and the page must not call it the provider's.
    const predicted = await reportsPageFor('predicted@window.test', 'Predicted Co', false);
    expect(predicted).toContain('Predicted for Stripe');
    expect(predicted).toContain('units billed, predicted from what was sent: not read from the provider');
    expect(predicted).not.toMatch(/from the provider(&#39;|')s totals/);
    // With the provider's totals read, it is the provider's count.
    const counted = await reportsPageFor('counted@window.test', 'Counted Co', true);
    expect(counted).toContain('Counted by Stripe');
    expect(counted).toMatch(/units billed, from the provider(&#39;|')s totals/);
  });
});

describe('a cause\'s title', () => {
  const row = (cause: string) => ({ group_id: 'grp_1', cause, findings: 24, customers: 3, confirmed: 0, potential: 2675, investigate: 0, confirmed_under: 0, confirmed_over: 0, potential_under: 2675, potential_over: 0, one_customer: null, dimension_values: 1 });
  it('counts events for a cause that has one issue per event, late usage included', () => {
    expect(causeTitle(row('late_not_invoiced'))).toBe('24 events reached the provider after the invoice was finalized: counted, but not billed across 3 customers');
    expect(causeTitle(row('never_sent'))).toMatch(/^24 /);
  });
  it('counts customers for a cause that has one issue per customer', () => {
    expect(causeTitle(row('missing_invoice'))).toMatch(/^3 customers /);
  });
  it('does not repeat the number of customers after counting them', () => {
    expect(causeTitle(row('unexplained'))).toBe('3 customers\' totals differ and no event explains it');
    expect(causeTitle({ ...row('unexplained'), customers: 1, one_customer: 'cus_1' })).toBe('1 customer\'s total differs and no event explains it (cus_1)');
  });
});
