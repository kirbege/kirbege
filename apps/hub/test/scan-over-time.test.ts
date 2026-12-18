/**
 * Scans of a moving window, one after another, beside reconciliations of one month. What a scan did not compare is not
 * fixed, what it cites beside the lines it compared ties nothing together, and the newest scan of a line has the last word
 * on it, in whatever order they arrive (2026-12-16 review). The reports are made by the code that makes the real ones.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { parseLedger, restId } from '@kirbege/core';
import { reconcileRevenue } from '../../../packages/core/test/known.js';
import { scanStripe, scanToReports, StripeClient, type FetchLike } from '@kirbege/stripe';
import { customerDetail, overview } from '../src/queries.js';
import { ingestReport } from '../src/reports.js';
import { startHub } from './helpers.js';

const DAY = 86_400;
const JAN = 1767225600, FEB = 1769904000, MAR = 1772323200;
const NOW = new Date('2026-03-20T00:00:00Z');
const text = (page: string) => page.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');

/** An invoice of `cus_a`: usage lines at 0.10 a unit, or one-off charges. */
const usage = (id: string, quantity: number, from: number, to: number) => ({ id, amount: quantity * 10, quantity, period: { start: from, end: to }, pricing: { price_details: { price: 'price_u' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } } });
const fee = (id: string, amount: number) => ({ id, amount, quantity: 1, description: 'Setup fee', period: { start: MAR, end: MAR }, pricing: { price_details: { price: 'price_item' } }, parent: { type: 'invoice_item_details', invoice_item_details: { proration: false } } });
const inv = (id: string, at: number, lines: object[], over: object = {}) => ({ id, customer: 'cus_a', currency: 'usd', status: 'paid', created: at, livemode: false, status_transitions: { finalized_at: at }, lines: { data: lines, has_more: false }, ...over });

/** The report of a scan made at `at`, looking back `days`. `counted`: what the meter says, by the start asked for. */
async function scan(at: number, counted: Record<number, number>, invoices: ReturnType<typeof inv>[], days = 95): Promise<string> {
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });
    if (u.pathname === '/v1/invoices') return reply({ data: invoices.filter((i) => i.created >= Number(u.searchParams.get('created[gte]') ?? 0) && i.created < at), has_more: false });
    if (u.pathname === '/v1/prices/price_u') return reply({ id: 'price_u', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '10', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } });
    if (u.pathname.startsWith('/v1/prices/')) return reply({ id: 'price_item', active: false, currency: 'usd', type: 'one_time', billing_scheme: 'per_unit', unit_amount_decimal: '4000', recurring: null });
    if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: counted[Number(u.searchParams.get('start_time'))] ?? 0 }], has_more: false });
    return reply({ id: 'mtr_1', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
  };
  const now = new Date(at * 1000);
  const reports = scanToReports(await scanStripe(new StripeClient('rk_test_51FakeRestrictedKeyForHubTests0000000000abcd', { fetch }), { now, days }), now.toISOString());
  expect(reports).toHaveLength(1);
  return JSON.stringify(reports[0]);
}

/** A reconciliation of January: `recorded` units used and counted, `billed` on line il_jan of in_jan. */
const assure = (recorded: number, billed: number) => JSON.stringify(reconcileRevenue({
  period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan: { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum',
  usage: parseLedger(`id,customer,quantity,timestamp\ne1,cus_a,${recorded},2026-01-10T12:00:00Z`, 'usage.csv'), detectedAt: '2026-02-05T00:00:00Z',
  providerTotals: { cus_a: String(recorded) }, providerSource: 'Stripe meters', invoicesSource: 'Stripe invoices',
  invoices: [{ id: 'in_jan', customer: 'cus_a', status: 'paid', period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, currency: 'usd', totalMinor: billed * 10, source: 'Stripe invoices', lines: [{ id: 'il_jan', kind: 'usage', quantity: String(billed), amountMinor: billed * 10 }] }],
}));

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ now: () => NOW }); }, 60_000);

async function company(name: string) {
  const b = await new hub.Browser().signIn(`owner@${name}.test`);
  const org = await b.setUp(name);
  const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
  // Each arrives a minute after the one before, whatever it is dated.
  let minute = 0;
  type Row = { id: string; from_scan: boolean; minor: number; counted: number; status: string; still_detected: boolean; counted_in: string | null; day: string };
  return {
    b, org,
    upload: (body: string) => ingestReport(hub.db, { orgId: org.orgId, projectId: p!.id }, body, { now: new Date(NOW.getTime() + minute++ * 60_000) }),
    /** Each finding by its line's month (and `own` for the reconciliation's): the amount counted there, while it is open. */
    open: async () => Object.fromEntries((await hub.db.tenant(org.orgId, (tx) => tx.query<Row>(`select id, from_scan, impact_minor::int as minor, amount_minor::int as counted, status, still_detected, counted_in, to_char(period_start at time zone 'UTC', 'MM') as day
      from discrepancies where status = 'open' and still_detected and counted_in is null order by from_scan, period_start`))).map((r) => [`${r.from_scan ? 'scan' : 'own'} ${r.day}`, r.counted])),
    home: () => hub.db.tenant(org.orgId, async (tx) => ({ home: await overview(tx, p!.id), customer: await customerDetail(tx, p!.id, 'cus_a') })),
    settle: async (fromScan: boolean, month: string) => {
      const [r] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where from_scan = $1 and to_char(period_start at time zone 'UTC', 'MM') = $2 and status = 'open'", [fromScan, month]));
      expect((await b.post(`${org.base}/discrepancies/${r!.id}/status`, { status: 'recovered', resolution: 'invoiced', reference: 'in_hand', note: '' })).res.status).toBe(303);
      return r!.id;
    },
    charges: async () => (await b.get(`${org.base}/charges.csv?preamble=0`)).text.trim().split('\n').slice(1).map((l) => l.split(',').filter((x) => /^\d+\.\d\d$/.test(x))[0]),
    page: async (path: string) => text((await b.get(`${org.base}${path}`)).text),
  };
}

const jan = (billed: number) => inv('in_jan', FEB + 3600, [usage('il_jan', billed, JAN, FEB)]);
const feb = (billed: number) => inv('in_feb', MAR + 3600, [usage('il_feb', billed, FEB, MAR)]);

describe('two short months and a setup fee charged since', () => {
  const invoices = [jan(1000), feb(1000), inv('in_fee', MAR + DAY, [fee('il_fee', 4_000)])];
  /** January 100.00 short and February 150.00. */
  const scanned = () => scan(MAR + 5 * DAY, { [JAN]: 2000, [FEB]: 2500 }, invoices);

  it('are two amounts: the fee both findings name does not tie them together', async () => {
    const c = await company('fee-open');
    await c.upload(assure(2200, 1000)); // January, 120.00 by the records
    await c.upload(await scanned());
    expect(await c.open()).toEqual({ 'own 01': 12_000, 'scan 02': 15_000 });
    expect((await c.home()).home.confirmedUnderMinor).toBe(27_000);
  });

  it('January billed already stays billed, and February is to bill in full', async () => {
    const c = await company('fee-settled');
    await c.upload(assure(2000, 1000));
    await c.settle(false, '01');
    await c.upload(await scanned());
    expect(await c.open()).toEqual({ 'scan 02': 15_000 });
    expect(await c.charges()).toEqual(['150.00']);
  });
});

describe('a line the newest scan did not compare', () => {
  const short = { [JAN]: 1000, [FEB]: 1000 };

  it('keeps its finding open, and Home does not call billing accounted for', async () => {
    const c = await company('skipped');
    await c.upload(await scan(FEB + 2 * DAY, short, [jan(900)]));
    expect(await c.open()).toEqual({ 'scan 01': 1_000 });
    // A second invoice for January's usage was found: neither line can be compared alone any more.
    const both = [jan(900), inv('in_thr', FEB + 2 * DAY, [usage('il_thr', 50, JAN, JAN + 9 * DAY)], { billing_reason: 'subscription_threshold' })];
    const r = await c.upload(await scan(FEB + 4 * DAY, short, both));
    expect([r.noLongerDetected, await c.open()]).toEqual([0, { 'scan 01': 1_000 }]);
    // Compared again, and right: gone.
    const fixed = await c.upload(await scan(FEB + 6 * DAY, { [JAN]: 900 }, [jan(900)]));
    expect([fixed.noLongerDetected, await c.open()]).toEqual([1, {}]);
    expect(await c.page('')).toContain('Billing is accounted for');
    await c.upload(await scan(FEB + 7 * DAY, { [JAN]: 900 }, both));
    expect(await c.page('')).toContain('No open issue was found, but 1 customer could not be checked in full.');
  });

  it('a threshold reached in February leaves January compared as ever', async () => {
    const c = await company('next-month');
    await c.upload(await scan(FEB + 2 * DAY, short, [jan(900)]));
    const thr = inv('in_thr', FEB + 5 * DAY, [usage('il_thr', 1000, FEB, FEB + 5 * DAY)], { billing_reason: 'subscription_threshold' });
    const r = JSON.parse(await scan(FEB + 6 * DAY, short, [jan(900), thr])) as { discrepancies: unknown[] };
    expect(r.discrepancies).toHaveLength(1);
    await c.upload(JSON.stringify(r));
    expect(await c.open()).toEqual({ 'scan 01': 1_000 });
  });

  it('the rest of a settled one stays open too', async () => {
    const c = await company('skipped-rest');
    await c.upload(await scan(FEB + 2 * DAY, short, [jan(900)]));
    const id = await c.settle(true, '01');
    await c.upload(await scan(FEB + 3 * DAY, { [JAN]: 1050 }, [jan(900)]));
    expect(await c.open()).toEqual({ 'scan 01': 500 });
    await c.upload(await scan(FEB + 4 * DAY, { [JAN]: 1050 }, [jan(900), inv('in_thr', FEB + 2 * DAY, [usage('il_thr', 50, JAN, JAN + 9 * DAY)], { billing_reason: 'subscription_threshold' })]));
    expect(await c.open()).toEqual({ 'scan 01': 500 });
    expect((await c.b.get(`${c.org.base}/discrepancies/${restId(id)}`)).res.status).toBe(200);
  });
});

describe('scans that arrive out of order', () => {
  it('an older one, of another window, changes nothing a newer one looked at', async () => {
    const c = await company('late-scan');
    await c.upload(await scan(FEB + 3 * DAY, { [JAN]: 1100 }, [jan(1000)]));
    expect(await c.open()).toEqual({ 'scan 01': 1_000 });
    // Monday's, found clean, and Sunday's, found at another amount: both retried after Tuesday's.
    expect(await c.upload(await scan(FEB + 2 * DAY, { [JAN]: 1000 }, [jan(1000)]))).toMatchObject({ noLongerDetected: 0, newConfirmed: [] });
    await c.upload(await scan(FEB + DAY, { [JAN]: 1030 }, [jan(1000)]));
    expect(await c.open()).toEqual({ 'scan 01': 1_000 });
  });

  it('what only an older one has: gone where the newer looked, news where it did not', async () => {
    const c = await company('late-news');
    const both = { [JAN]: 1100, [FEB]: 1200 };
    // Tuesday's reads 20 days back, February's line alone, and finds it right by then.
    await c.upload(await scan(MAR + 3 * DAY, { [FEB]: 1000 }, [jan(1000), feb(1000)], 20));
    const late = await c.upload(await scan(MAR + 2 * DAY, both, [jan(1000), feb(1000)]));
    expect(await c.open()).toEqual({ 'scan 01': 1_000 });
    expect([late.newIds.length, late.newConfirmed.map((d) => d.impactMinor)]).toEqual([2, [1_000]]);
  });

  it('a newer scan of the same window as a reconciliation decides nothing for it', async () => {
    const c = await company('kinds');
    const body = JSON.parse(await scan(FEB + 3 * DAY, { [JAN]: 1000 }, [jan(1000)])) as { period: object };
    await c.upload(JSON.stringify({ ...body, period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' } }));
    const own = JSON.parse(assure(1200, 1000)) as object;
    await c.upload(JSON.stringify({ ...own, generatedAt: '2026-02-02T00:00:00Z' }));
    expect(await c.open()).toEqual({ 'own 01': 2_000 });
  });
});

describe('a shortfall that was billed, and grew', () => {
  it('what came since is open, to bill, and alerted once; what was billed stays billed', async () => {
    const c = await company('grew');
    await c.upload(await scan(FEB + 2 * DAY, { [JAN]: 2000 }, [jan(1000)]));
    const id = await c.settle(true, '01');
    const r = await c.upload(await scan(FEB + 3 * DAY, { [JAN]: 2500 }, [jan(1000)]));
    expect(r.newConfirmed.map((d) => [d.id, d.impactMinor])).toEqual([[restId(id), 5_000]]);
    expect(await c.open()).toEqual({ 'scan 01': 5_000 });
    expect(await c.charges()).toEqual(['50.00']);
    const { home, customer } = await c.home();
    expect([home.confirmedUnderMinor, home.recoveredMinor, customer.confirmedUnderMinor]).toEqual([5_000, 10_000, 5_000]);
    expect(await c.page(`/discrepancies/${restId(id)}`)).toContain('Bill 50 USD by hand.');
    // The next day's scan says the same: nothing new.
    expect((await c.upload(await scan(FEB + 4 * DAY, { [JAN]: 2500 }, [jan(1000)]))).newConfirmed).toEqual([]);
    // Billed as well, and grown again.
    await c.settle(true, '01');
    expect((await c.home()).home).toMatchObject({ confirmedUnderMinor: 0, recoveredMinor: 15_000 });
    await c.upload(await scan(FEB + 5 * DAY, { [JAN]: 2600 }, [jan(1000)]));
    expect([await c.open(), await c.charges()]).toEqual([{ 'scan 01': 1_000 }, ['10.00']]);
    // And found right after all: nothing is open, and what was billed is still known.
    await c.upload(await scan(FEB + 6 * DAY, { [JAN]: 1000 }, [jan(1000)]));
    expect([await c.open(), (await c.home()).home.recoveredMinor]).toEqual([{}, 15_000]);
  });

  it('one a reconciliation has too is counted once: billed at 100.00 there, 150.00 in both', async () => {
    const c = await company('grew-both');
    await c.upload(assure(2000, 1000));
    await c.upload(await scan(FEB + 5 * DAY, { [JAN]: 2000 }, [jan(1000)]));
    await c.settle(false, '01');
    expect(await c.open()).toEqual({});
    await c.upload(await scan(FEB + 6 * DAY, { [JAN]: 2500 }, [jan(1000)]));
    expect((await c.home()).home.confirmedUnderMinor).toBe(5_000);
    const own = JSON.parse(assure(2500, 1000)) as object;
    await c.upload(JSON.stringify({ ...own, generatedAt: '2026-02-08T00:00:00Z' }));
    expect((await c.home()).home.confirmedUnderMinor).toBe(5_000);
  });

  it('settled together with others, or settled before the hub knew it: the amount is kept the same', async () => {
    const c = await company('grew-bulk');
    await c.upload(assure(2000, 1000));
    const [f] = await hub.db.tenant(c.org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies'));
    expect((await c.b.post(`${c.org.base}/discrepancies/bulk`, { id: f!.id, status: 'accepted_risk', note: 'small' })).res.status).toBe(303);
    const later = (recorded: number, day: string, over: object = {}) => JSON.stringify({ ...JSON.parse(assure(recorded, 1000)) as object, generatedAt: `2026-02-${day}T00:00:00Z`, ...over });
    await c.upload(later(2500, '08'));
    expect(await c.open()).toEqual({ 'own 01': 5_000 });

    // The command line's own previous report says 100.00 was billed; it is worth 80.00 in the first run the hub gets.
    const d = await company('grew-carried');
    const own = JSON.parse(assure(1800, 1000)) as { discrepancies: object[] };
    await d.upload(JSON.stringify({ ...own, discrepancies: own.discrepancies.map((x) => ({ ...x, status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: 8_000, settledMinor: 10_000, reference: 'in_hand' } })) }));
    await d.upload(later(1900, '08'));
    expect(await d.open()).toEqual({});
    await d.upload(later(2100, '09'));
    expect(await d.open()).toEqual({ 'own 01': 1_000 });
  });

  it('one settled while it was worth nothing is settled at nothing, whatever its report says, and asks for approval once it is', async () => {
    const c = await company('grew-from-zero');
    await c.b.post(`/o/${c.org.orgId}/settings/second-approval`, { on: '1' });
    const own = JSON.parse(assure(1400, 1000)) as { discrepancies: { impact: object }[] };
    await c.upload(JSON.stringify({ ...own, discrepancies: own.discrepancies.map((x) => ({ ...x, impact: { ...x.impact, amountMinor: 0, amount: '0', direction: 'none' }, status: 'resolved', resolution: { kind: 'written_off', settledMinor: 1_000_000 } })) }));
    expect(await c.open()).toEqual({});
    await c.upload(JSON.stringify({ ...own, generatedAt: '2026-02-08T00:00:00Z' }));
    expect(await c.open()).toEqual({ 'own 01': 4_000 });
  });

  it('the command line is told the settled amount, and its report, in two already, is taken as it is', async () => {
    const c = await company('grew-cli');
    await c.upload(assure(2000, 1000));
    const id = await c.settle(false, '01');
    const statuses = (await (await hub.api(c.org.token, '/api/v1/statuses?start=2026-01-01T00:00:00Z&end=2026-02-01T00:00:00Z')).json()) as Parameters<typeof import('@kirbege/core').applyPreviousReport>[1];
    expect(statuses.discrepancies.map((d) => d.resolution)).toEqual([{ kind: 'invoiced', recoveredMinor: 10_000, settledMinor: 10_000, minorUnitDigits: 2, reference: 'in_hand' }]);
    const { applyPreviousReport } = await import('@kirbege/core');
    const told = applyPreviousReport(JSON.parse(assure(2500, 1000)) as typeof statuses, statuses);
    expect(told.discrepancies.map((d) => [d.id, d.status, d.impact.amountMinor])).toEqual([[id, 'resolved', 10_000], [restId(id), 'open', 5_000]]);
    await c.upload(JSON.stringify({ ...told, generatedAt: '2026-02-08T00:00:00Z' }));
    expect(await c.open()).toEqual({ 'own 01': 5_000 });
  });
});
