/**
 * Month-end close and materiality: the numbers finance signs off, the sign-off itself, and folding small findings.
 * The example (examples/revenue-assurance) has one period, three customers, invoices read, and four findings:
 * +100.00 and +200.00 confirmed not billed, −120.00 confirmed over-billed, −180.00 potential over-billed.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { basisPoints, parsePeriod, percent } from '../src/close.js';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);

const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
const periodOf = (html: string) => /value="(\d{4}-\d{2}-\d{2}T[^"/]+\/[^"]+)"/.exec(html)![1]!;

describe('close arithmetic', () => {
  it('shares of revenue are integer basis points, rounded half up, with no denominator → null', () => {
    expect(basisPoints(30_000, 56_700)).toBe(5291); // 52.9100...%
    expect(basisPoints(1, 3)).toBe(3333);
    expect(basisPoints(1, 8)).toBe(1250);
    expect(basisPoints(1, 80_000)).toBe(0); // 0.125 bp rounds down
    expect(basisPoints(1, 20_000)).toBe(1); // 0.5 bp rounds up
    expect(basisPoints(5, 0)).toBeNull();
    expect(basisPoints(5, null)).toBeNull();
    expect(basisPoints(333_333_333_333, 999_999_999_999)).toBe(3333); // large amounts, integer arithmetic
    expect(percent(5291)).toBe('52.91%');
    expect(percent(5)).toBe('0.05%');
    expect(percent(10_000)).toBe('100.00%');
  });

  it('a period parameter must be two valid instants, end after start', () => {
    expect(parsePeriod('2026-01-01T00:00:00.000Z/2026-02-01T00:00:00.000Z')).toEqual({ start: new Date('2026-01-01T00:00:00Z'), end: new Date('2026-02-01T00:00:00Z') });
    expect(parsePeriod('2026-02-01T00:00:00.000Z/2026-01-01T00:00:00.000Z')).toBeNull();
    expect(parsePeriod('2026-01-01T00:00:00.000Z/not-a-date')).toBeNull();
    expect(parsePeriod("2026-01-01T00:00:00Z'; drop table runs;--/2026-02-01T00:00:00Z")).toBeNull();
    expect(parsePeriod(undefined)).toBeNull();
  });
});

describe('Close page', () => {
  let org: { orgId: string; base: string; token: string };
  let b: InstanceType<typeof hub.Browser>;
  beforeAll(async () => {
    b = await new hub.Browser().signIn('controller@close.test');
    org = await b.setUp('Close Co');
    await hub.assure(org.token);
  });

  it('shows invoiced against expected, and confirmed money found as a share of invoiced', async () => {
    const page = await b.get(`${org.base}/close`);
    expect(page.res.status).toBe(200);
    const t = text(page.text);
    expect(t).toContain('Month-end close: January 2026');
    expect(t).toContain('Not signed off yet');
    expect(t).toMatch(/Invoiced 607\.00 USD what Stripe charged/);
    expect(t).toMatch(/Expected from your records 607\.00 USD/);
    expect(t).toMatch(/Confirmed, not billed 300\.00 USD found this period, 49\.42% of invoiced/);
    expect(t).toContain('Over-billed, found 120.00 USD (19.77% of invoiced)');
    // Potential is shown apart and never added to confirmed amounts.
    expect(t).toContain('Not counted above: potential issues , not yet confirmed: 180.00 USD over-billed.');
  });

  it('never nets customers against each other: a total difference of zero still names who was billed less and more', async () => {
    const t = text((await b.get(`${org.base}/close`)).text);
    expect(t).toContain('invoiced less by 300.00 USD for 2 customers; more by 300.00 USD for 1 customer');
  });

  it('lists customers with expected, invoiced and the difference, and a total', async () => {
    const t = text((await b.get(`${org.base}/close`)).text);
    expect(t).toMatch(/cus_cove 289\.00 89\.00 200\.00 less 200\.00/);
    // Less and more are each named in the total: a net of zero would hide both.
    expect(t).toMatch(/Total, USD 607\.00 607\.00 300\.00 less ?300\.00 more 300\.00 120\.00/);
    expect(t).not.toMatch(/[−+]\d/);
  });

  it('downloads a CSV per customer with a total row, potential split by direction', async () => {
    const p = periodOf((await b.get(`${org.base}/close`)).text);
    const res = await b.get(`${org.base}/close.csv?period=${encodeURIComponent(p)}&preamble=0`);
    expect(res.res.headers.get('content-type')).toContain('text/csv');
    const lines = res.text.trim().split('\n');
    expect(lines[0]).toBe('period_start,period_end,currency,customer,customer_name,expected,invoiced,invoiced_below_expected,invoiced_above_expected,open_findings,confirmed_not_billed_open,confirmed_over_billed_open,potential_not_billed_open,potential_over_billed_open');
    expect(lines).toContain('2026-01-01,2026-02-01,USD,cus_bolt,,109.00,409.00,0.00,300.00,2,0.00,120.00,0.00,180.00');
    expect(lines.at(-1)).toBe('2026-01-01,2026-02-01,USD,TOTAL,,607.00,607.00,300.00,300.00,4,300.00,120.00,0.00,180.00');
    expect((await b.get(`${org.base}/close.csv?period=nope`)).res.status).toBe(400);
  });

  it('a sign-off needs a note while confirmed findings are open, then records who, when and the numbers', async () => {
    const p = periodOf((await b.get(`${org.base}/close`)).text);
    const refused = await b.post(`${org.base}/close/sign-off`, { period: p, note: '' });
    expect(refused.res.status).toBe(400);
    expect(text(refused.text)).toContain('3 confirmed issues are still open for this period: add a note');
    const ok = await b.post(`${org.base}/close/sign-off`, { period: p, note: 'Billing cus_cove and cus_acme by hand; FIN-12' });
    expect(ok.res.status).toBe(303);
    const t = text((await b.get(`${org.base}/close`)).text);
    expect(t).toContain('Signed off');
    expect(t).toContain('controller@close.test');
    expect(t).toContain('Billing cus_cove and cus_acme by hand; FIN-12');
    const [row] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ snapshot: Record<string, unknown> }>('select snapshot from period_signoffs'));
    expect(row!.snapshot).toMatchObject({ invoicedMinor: 60_700, expectedMinor: 60_700, confirmedUnderOpenMinor: 30_000, confirmedOverOpenMinor: 12_000, potentialUnderOpenMinor: 0, potentialOverOpenMinor: 18_000, openCount: 4 });
    const log = await hub.db.tenant(org.orgId, (tx) => tx.query<{ action: string }>("select action from audit_log where action = 'period.signed_off'"));
    expect(log).toHaveLength(1);
  });

  it('a later change shows as "changed since sign-off", naming what moved', async () => {
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where cause = 'never_sent'"));
    await b.post(`${org.base}/discrepancies/${d!.id}/status`, { status: 'recovered', resolution: 'invoiced', reference: 'ii_1QxCloseTest', note: '' });
    const t = text((await b.get(`${org.base}/close`)).text);
    expect(t).toContain('Changed since sign-off');
    expect(t).toContain('confirmed, not billed, open issues, recovered');
    expect(t).toMatch(/Billed after , with the provider's invoice 100\.00 USD/);
  });

  it('potential amounts that moved by as much in both directions are a change, though they cancel out', async () => {
    const rows = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; confidence: string; impact_minor: string }>('select id, confidence, impact_minor from discrepancies'));
    const over = rows.find((r) => r.confidence === 'potential' && Number(r.impact_minor) < 0)!;
    const under = rows.find((r) => r.confidence === 'confirmed' && Number(r.impact_minor) > 0)!;
    const set = (id: string, confidence: string, impact: number) => hub.db.tenant(org.orgId, (tx) => tx.query('update discrepancies set confidence = $2, impact_minor = $3, status = $4 where id = $1', [id, confidence, impact, 'open']));
    const status = await hub.db.tenant(org.orgId, (tx) => tx.query<{ status: string }>('select status from discrepancies where id = $1', [under.id]));
    // 70.00 more potentially not billed and 70.00 more potentially over-billed: the net figure would not move.
    await set(under.id, 'potential', 7_000);
    await set(over.id, 'potential', Number(over.impact_minor) - 7_000);
    const t = text((await b.get(`${org.base}/close`)).text);
    expect(t).toContain('potential, not billed, potential, over-billed');
    await set(over.id, 'potential', Number(over.impact_minor));
    await hub.db.tenant(org.orgId, (tx) => tx.query('update discrepancies set confidence = $2, impact_minor = $3, status = $4 where id = $1', [under.id, under.confidence, under.impact_minor, status[0]!.status]));
  });

  it('viewers can read the close but not sign it off; other organizations cannot see it', async () => {
    await b.post(`/o/${org.orgId}/settings/members`, { email: 'auditor@close.test', role: 'viewer' });
    const v = await new hub.Browser().signIn('auditor@close.test');
    const page = await v.get(`${org.base}/close`);
    expect(page.res.status).toBe(200);
    expect(page.text).not.toContain('action="' + `${org.base}/close/sign-off`);
    const p = periodOf(page.text);
    expect((await v.post(`${org.base}/close/sign-off`, { period: p, note: 'x' })).res.status).toBe(403);
    const other = await new hub.Browser().signIn('other@close.test');
    await other.setUp('Other Close');
    expect((await other.get(`${org.base}/close`)).res.status).toBe(404);
    expect((await other.get(`${org.base}/close.csv?period=${encodeURIComponent(p)}`)).res.status).toBe(404);
    expect((await other.post(`${org.base}/close/sign-off`, { period: p, note: 'x' })).res.status).toBe(404);
  });

  it('is in the navigation, and a project with no runs says so', async () => {
    const n = await new hub.Browser().signIn('new@close.test');
    const o = await n.setUp('Empty Close');
    const page = await n.get(`${o.base}/close`);
    expect(page.text).toContain(`href="${o.base}/close" aria-current="page">Month-end close</a>`);
    expect(page.text).toContain('No reconciliations yet');
  });
});

describe('materiality', () => {
  // With 150.00 USD: +100.00 (never sent, cus_acme) and −120.00 (wrong price, cus_bolt) are small; +200.00 and −180.00 are not.
  let org: { orgId: string; base: string; token: string };
  let b: InstanceType<typeof hub.Browser>;
  let projectId: string;
  beforeAll(async () => {
    b = await new hub.Browser().signIn('owner@material.test');
    org = await b.setUp('Material Co');
    await hub.assure(org.token);
    projectId = (await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects')))[0]!.id;
  });

  it('folds nothing until a threshold is set', async () => {
    const t = text((await b.get(`${org.base}/discrepancies`)).text);
    expect(t).not.toContain('under 150.00 USD each');
    expect(t).toContain('100.00 USD not billed');
  });

  it('an admin sets it in Settings; amounts are checked; viewers cannot', async () => {
    expect((await b.post(`/o/${org.orgId}/settings/projects/${projectId}/materiality`, { amount: '1.005' })).res.status).toBe(400);
    expect((await b.post(`/o/${org.orgId}/settings/projects/${projectId}/materiality`, { amount: '-1' })).res.status).toBe(400);
    expect((await b.post(`/o/${org.orgId}/settings/projects/${projectId}/materiality`, { amount: '150' })).res.status).toBe(303);
    const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ materiality_minor: string }>('select materiality_minor from projects'));
    expect(Number(p!.materiality_minor)).toBe(15_000);
    expect((await b.get(`/o/${org.orgId}/settings/rules`)).text).toContain('value="150.00"');
    await b.post(`/o/${org.orgId}/settings/members`, { email: 'viewer@material.test', role: 'viewer' });
    const v = await new hub.Browser().signIn('viewer@material.test');
    expect((await v.post(`/o/${org.orgId}/settings/projects/${projectId}/materiality`, { amount: '0' })).res.status).toBe(403);
    const log = await hub.db.tenant(org.orgId, (tx) => tx.query("select 1 from audit_log where action = 'project.materiality_changed'"));
    expect(log).toHaveLength(1);
  });

  it('folds small open findings into one line in the list, with a link to show them; material ones stay', async () => {
    const t = text((await b.get(`${org.base}/discrepancies`)).text);
    expect(t).toContain('2 open issues under 150.00 USD each. Show them');
    // Causes are their own view of the list.
    expect(text((await b.get(`${org.base}/discrepancies?active=1&view=causes`)).text)).toContain('2 smaller causes under 150.00 USD each.');
    expect(t).toContain('200.00 USD not billed');
    expect(t).toContain('180.00 USD over-billed');
    expect(t).not.toContain('Event evt_3 was never sent');
    const all = text((await b.get(`${org.base}/discrepancies?small=1`)).text);
    expect(all).toContain('Event evt_3 was never sent');
    expect(all).toContain('Fold the small ones');
  });

  it('never folds them out of exports', async () => {
    const csv = (await b.get(`${org.base}/discrepancies.csv?preamble=0`)).text.trim().split('\n');
    expect(csv.length - 1).toBe(4);
  });

  it('folds small causes on the overview and small findings on the customer page', async () => {
    const overview = text((await b.get(org.base)).text);
    expect(overview).toContain('2 smaller causes under 150.00 USD each.');
    expect(overview).not.toContain('1 event was never sent to the provider');
    const cust = text((await b.get(`${org.base}/customers/cus_acme`)).text);
    expect(cust).toContain('1 open issue under 150.00 USD each. Show it');
    expect(text((await b.get(`${org.base}/customers/cus_acme?small=1`)).text)).toContain('Event evt_3 was never sent');
  });

  it('the close page counts what is folded, and the sign-off note is required only for material confirmed findings', async () => {
    const page = await b.get(`${org.base}/close`);
    expect(text(page.text)).toContain('2 open issues are below your materiality threshold of 150.00 USD. They are folded');
    // One is 100.00 not billed and the other 120.00 over-billed: added up, they are no figure anyone can sign.
    expect(text(page.text)).not.toContain('220.00 USD');
    const refused = await b.post(`${org.base}/close/sign-off`, { period: periodOf(page.text), note: '' });
    expect(text(refused.text)).toContain('1 confirmed issue is still open for this period');
  });
});

describe('plain language for finance', () => {
  it('a finding says what it should have been, what it was and how sure it is, with the formula under technical detail', async () => {
    const b = await new hub.Browser().signIn('fin@plain.test');
    const org = await b.setUp('Plain Co');
    await hub.assure(org.token);
    const [d] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where category = 'delayed_usage'"));
    const page = await b.get(`${org.base}/discrepancies/${d!.id}`);
    const t = text(page.text);
    expect(t).toContain('Type Late usage');
    expect(t).toContain('Should have been 1000 units, was 0 units. The difference is priced with your plan, at the tier where those units fall: 200.00 USD not billed.');
    expect(t).toContain('Confirmed. Your data proves this difference.');
    expect(t).toContain('Technical detail');
    expect(t).toContain('Your usage records');
    expect(t).not.toMatch(/<span class="chip neutral">ledger<\/span>/);
    const over = (await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where category = 'pricing'")))[0]!;
    expect(text((await b.get(`${org.base}/discrepancies/${over.id}`)).text)).toContain('120.00 USD billed too much');
    const list = text((await b.get(`${org.base}/discrepancies`)).text);
    expect(list).toContain('Late usage');
    expect(list).not.toMatch(/ delayed_usage /);
  });

  it('the trend shows a table while there are fewer than three periods, with over-billing included', async () => {
    const b = await new hub.Browser().signIn('fin@trend.test');
    const org = await b.setUp('Trend Co');
    await hub.assure(org.token);
    const page = (await b.get(`${org.base}/reports`)).text;
    expect(page).not.toContain('<svg viewBox');
    const t = text(page);
    expect(t).toContain('Billing period Confirmed, not billed Confirmed, over-billed Recovered 2026-01 300.00 120.00 0.00');
    expect(t).toContain('A chart appears once there are three billing periods');
  });
});
