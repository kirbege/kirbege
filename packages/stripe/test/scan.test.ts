import { describe, expect, it } from 'vitest';
import { Decimal } from 'decimal.js';
import { reportSchema } from '@kirbege/core';
import { chargeMinor, formatScan, scanAdvice, scanAmounts, scanCoverage, scanToReports, scanStripe, silentMeters, uncoveredWindows, StripeClient, StripeSafetyError, type FetchLike, type ScanResult } from '../src/index.js';
import { KEY } from './fake-catalog.js';

const JAN = 1767225600; // 2026-01-01T00:00:00Z
const FEB = 1769904000; // 2026-02-01T00:00:00Z
const NOW = new Date('2026-02-10T00:00:00Z');

const prices: Record<string, unknown> = {
  price_metered: { id: 'price_metered', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '20', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } },
  price_tiered: { id: 'price_tiered', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'tiered', tiers_mode: 'graduated',
    tiers: [{ up_to: 1000, unit_amount_decimal: '0', flat_amount_decimal: null }, { up_to: null, unit_amount_decimal: '10', flat_amount_decimal: null }], recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_2' } },
  price_pack: { id: 'price_pack', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '500', transform_quantity: { divide_by: 1000, round: 'up' }, recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } },
  price_base: { id: 'price_base', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '4900', recurring: { interval: 'month', usage_type: 'licensed' } },
};
const line = (id: string, price: string, quantity: number, period: [number, number], subscription = 'sub_1') => ({
  id, amount: quantity, quantity, period: { start: period[0], end: period[1] },
  pricing: { price_details: { price } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription } },
});
/** A subscription's proration, as Stripe writes it: an invoice item. */
const pro = (l: ReturnType<typeof line>) => ({ ...l, parent: { type: 'invoice_item_details', invoice_item_details: { proration: true, subscription: 'sub_1' } } });
const invoices = [
  // Counted 1,300, billed 1,250: 50 events arrived after finalization. 50 × 20¢ = 10.00 USD.
  { id: 'in_a', customer: 'cus_a', currency: 'usd', status: 'paid', created: FEB + 3600, status_transitions: { finalized_at: FEB + 3600 },
    lines: { data: [line('il_a', 'price_metered', 1250, [JAN, FEB]), line('il_base', 'price_base', 1, [FEB, FEB + 2_419_200])], has_more: false } },
  // Tiered and in agreement: nothing to report.
  { id: 'in_b', customer: 'cus_b', currency: 'usd', status: 'open', created: FEB + 3600, status_transitions: { finalized_at: FEB + 3600 },
    lines: { data: [line('il_b', 'price_tiered', 1500, [JAN, FEB])], has_more: false } },
  // A period that does not start on a whole minute: boundary minutes are shared, so potential only.
  { id: 'in_c', customer: 'cus_c', currency: 'usd', status: 'paid', created: FEB + 7200, status_transitions: { finalized_at: FEB + 7200 },
    lines: { data: [line('il_c', 'price_tiered', 1100, [JAN + 17, FEB + 17])], has_more: false } },
  { id: 'in_d', customer: 'cus_d', currency: 'usd', status: 'paid', created: FEB, lines: { data: [line('il_d', 'price_pack', 2500, [JAN, FEB])], has_more: false } },
  { id: 'in_clock', customer: 'cus_clock_1', currency: 'usd', status: 'open', created: FEB, lines: { data: [line('il_k', 'price_metered', 40, [JAN, FEB])], has_more: false } },
  { id: 'in_draft', customer: 'cus_e', currency: 'usd', status: 'draft', created: FEB, lines: { data: [], has_more: false } },
];
const counted: Record<string, number> = { 'mtr_1|cus_a': 1300, 'mtr_2|cus_b': 1500, 'mtr_2|cus_c': 1200, 'mtr_1|cus_d': 2500 };

function fake(): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    const u = new URL(url);
    const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
    if (u.pathname === '/v1/invoices') {
      // Like Stripe: test-clock invoices only appear when the list is filtered by customer.
      const c = u.searchParams.get('customer');
      return reply({ data: c ? invoices.filter((i) => i.customer === c) : invoices.filter((i) => !i.customer.startsWith('cus_clock')), has_more: false });
    }
    if (u.pathname === '/v1/test_helpers/test_clocks/clock_1') return reply({ id: 'clock_1', frozen_time: Math.floor(NOW.getTime() / 1000) - 86_400 });
    if (u.pathname === '/v1/customers') {
      expect(u.searchParams.get('test_clock')).toBe('clock_1');
      return reply({ data: [{ id: 'cus_clock_1' }], has_more: false });
    }
    let m = /^\/v1\/prices\/(.+)$/.exec(u.pathname);
    if (m) {
      // Like Stripe: a tiered price comes without its tiers unless they are asked for (read in test mode, 2026-12-16).
      const { tiers, ...price } = prices[m[1]!] as { tiers?: unknown };
      return reply(tiers && u.searchParams.get('expand[0]') === 'tiers' ? { ...price, tiers } : price);
    }
    m = /^\/v1\/billing\/meters\/([^/]+)\/event_summaries$/.exec(u.pathname);
    if (m) {
      expect(Number(u.searchParams.get('start_time')) % 60).toBe(0);
      expect(Number(u.searchParams.get('end_time')) % 60).toBe(0);
      return reply({ data: [{ id: 'sum_1', aggregated_value: counted[`${m[1]}|${u.searchParams.get('customer')}`] ?? 0 }], has_more: false });
    }
    m = /^\/v1\/billing\/meters\/([^/]+)$/.exec(u.pathname);
    if (m) return reply({ id: m[1], event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
    return { status: 404, text: async () => JSON.stringify({ error: { message: 'no' } }) } as never;
  };
  return { fetch, calls };
}

describe('kirbege scan (Stripe, read-only)', () => {
  it('prices with the line\'s own Stripe price, in integer minor units', () => {
    expect(chargeMinor(prices.price_metered as never, '50')).toBe(1000);
    expect(chargeMinor(prices.price_tiered as never, '1200')).toBe(2000);
    expect(chargeMinor(prices.price_tiered as never, '1100')).toBe(1000);
  });

  it('prices in the currency\'s own Stripe scale: thousandths for KWD, whole units for JPY, hundredths for UGX', () => {
    const p = (currency: string, unit: string) => ({ id: 'p', active: true, currency, type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: unit, recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } }) as never;
    expect(chargeMinor(p('kwd', '5120'), '3')).toBe(15360); // 3 × 5.120 KWD = 15.360 KWD
    expect(chargeMinor(p('kwd', '0.5'), '3')).toBe(2);      // 3 × 0.0005 KWD = 0.0015, rounded to the fils: 0.002
    expect(chargeMinor(p('jpy', '20'), '3')).toBe(60);
    expect(chargeMinor(p('ugx', '500'), '3')).toBe(1500);   // 3 × 5.00 UGX, as Stripe writes it
  });

  it('prints and reports a three-decimal amount with three decimals', () => {
    const r = { scannedFrom: '2026-01-01T00:00:00Z', scannedTo: '2026-02-01T00:00:00Z', invoices: 1, lines: 1, compared: 1, notCompared: 0, skipped: [], requests: 3, mode: 'test' as const,
      currencies: ['kwd'], totals: { kwd: { confirmedUnderMinor: 15360, potentialUnderMinor: 0, confirmedOverMinor: 0, potentialOverMinor: 0 } },
      findings: [{ confidence: 'confirmed', customer: 'cus_1', invoice: 'in_1', invoiceUrl: '', meter: 'mtr_1', period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, counted: '3', invoiced: '0', amountMinor: 15360, currency: 'kwd', why: 'counted, not billed' }] } satisfies ScanResult;
    expect(formatScan(r)).toContain('15.360 KWD');
    expect(formatScan(r)).not.toContain('153.60');
    const [report] = scanToReports(r, '2026-02-10T00:00:00Z') as { minorUnitDigits: number; currency: string }[];
    expect(report).toMatchObject({ currency: 'kwd', minorUnitDigits: 3 });
  });

  it('finds usage the meter counted but the invoice did not bill, and keeps confirmed and potential apart', async () => {
    const { fetch, calls } = fake();
    const r = await scanStripe(new StripeClient(KEY, { fetch }), { now: NOW });
    expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
    expect(r.invoices).toBe(4);
    expect(r.findings.map((f) => [f.customer, f.confidence, f.counted, f.invoiced, f.amountMinor])).toEqual([
      ['cus_a', 'confirmed', '1300', '1250', 1000],
      ['cus_c', 'potential', '1200', '1100', 1000],
    ]);
    expect(r.totals.usd).toEqual({ confirmedUnderMinor: 1000, potentialUnderMinor: 1000, confirmedOverMinor: 0, potentialOverMinor: 0 });
    expect(r.skipped.join('\n')).toContain('1 draft invoice was left out');
    expect([r.lines, r.compared, r.notCompared]).toEqual([4, 4, 0]);
    const text = formatScan(r);
    expect(text).toContain('Counted by Stripe but not billed, confirmed: 10.00 USD');
    expect(text).toContain('potential: 10.00 USD (not added to the confirmed amount)');
    expect(text).toContain('usage your app never sent, or that Stripe rejected, is invisible to it');
    // The way of each amount is in words, and the scan says what it does not check.
    expect(text).toContain('counted 1300, billed 1250 · not billed 10.00 USD · in_a');
    expect(text).toContain('The price itself is not checked');
  });

  it('compares a metered proration line (the usage before a price change) over its own dates, and finds usage that arrived after the change', async () => {
    // Shaped like the test-mode check of 2026-12-05: 100 units billed before the change on 10 January, 200 after;
    // 40 more units for the part before the change reached the meter after it. The fee's proration is not metered.
    const CHANGE = JAN + 9 * 86_400;
    const inv = { id: 'in_p', customer: 'cus_p', currency: 'usd', status: 'open', created: FEB + 3600, status_transitions: { finalized_at: FEB + 3600 },
      lines: { data: [pro(line('il_before', 'price_metered', 100, [JAN, CHANGE])), line('il_after', 'price_metered', 200, [CHANGE, FEB]), pro(line('il_fee', 'price_base', 1, [JAN, CHANGE]))], has_more: false } };
    const base = fake().fetch;
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
      if (u.pathname === '/v1/invoices') return reply({ data: [inv], has_more: false });
      if (u.pathname === '/v1/billing/meters/mtr_1/event_summaries') return reply({ data: [{ id: 's', aggregated_value: Number(u.searchParams.get('start_time')) === JAN ? 140 : 200 }], has_more: false });
      return base(url, init);
    };
    const r = await scanStripe(new StripeClient(KEY, { fetch }), { now: NOW });
    expect(r.findings.map((f) => [f.confidence, f.period.end, f.counted, f.invoiced, f.amountMinor])).toEqual([['confirmed', '2026-01-10T00:00:00Z', '140', '100', 800]]);
    expect(r.findings[0]!.why).toContain('This line bills the usage before a price change, priced when the change was made');
  });

  it('usage on a meter no line bills any more: after a move to a price on another meter, to investigate, never money', async () => {
    // Shaped like the test-mode run W5 of 2026-12-14: the item moved from a price on mtr_1 to one on mtr_2 on 10
    // January; 100 units on mtr_1 before (a proration line), 30 on mtr_2 after, and 50 more sent to mtr_1 after the move.
    const CHANGE = JAN + 9 * 86_400;
    const inv = { id: 'in_m', customer: 'cus_m', currency: 'usd', status: 'open', created: FEB + 3600, status_transitions: { finalized_at: FEB + 3600 },
      lines: { data: [pro(line('il_old', 'price_metered', 100, [JAN, CHANGE])), line('il_new', 'price_tiered', 30, [CHANGE, FEB])], has_more: false } };
    const reads: string[] = [];
    const base = fake().fetch;
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
      if (u.pathname === '/v1/invoices') return reply({ data: [inv], has_more: false });
      const m = /^\/v1\/billing\/meters\/([^/]+)\/event_summaries$/.exec(u.pathname);
      if (m) {
        const from = Number(u.searchParams.get('start_time'));
        reads.push(`${m[1]} ${new Date(from * 1000).toISOString().slice(0, 10)}`);
        const value = m[1] === 'mtr_1' ? (from === JAN ? 100 : 50) : from === CHANGE ? 30 : 0;
        return reply({ data: [{ id: 's', aggregated_value: value }], has_more: false });
      }
      return base(url, init);
    };
    const r = await scanStripe(new StripeClient(KEY, { fetch }), { now: NOW });
    expect(r.findings.map((f) => [f.kind, f.confidence, f.meter, f.period.start, f.period.end, f.counted, f.invoiced, f.amountMinor])).toEqual([
      ['unbilled', 'investigate', 'mtr_1', '2026-01-10T00:00:00Z', '2026-02-01T00:00:00Z', '50', '0', null],
    ]);
    // Each line compared over its own dates, then each meter over the window its own lines do not cover.
    expect(reads.sort()).toEqual(['mtr_1 2026-01-01', 'mtr_1 2026-01-10', 'mtr_2 2026-01-01', 'mtr_2 2026-01-10']);
    expect(r.totals.usd).toEqual({ confirmedUnderMinor: 0, potentialUnderMinor: 0, confirmedOverMinor: 0, potentialOverMinor: 0 });
    // Not a difference between a line and its meter: the clean-result wording stays, and the meter is listed apart.
    expect(scanCoverage(r)).toBe('Every metered line billed what its meter counted.');
    const text = formatScan(r);
    expect(text).toContain('Usage on a meter no invoice line bills, to investigate');
    expect(text).toContain('cus_m · meter mtr_1 · counted 50 2026-01-10 to 2026-02-01, billed on no line · in_m');
    const [report] = scanToReports(r, '2026-02-10T00:00:00Z') as { discrepancies: { confidence: string; cause: string; impact: { amountMinor: number | null } }[]; summary: { confirmedUnderBilledMinor: number } }[];
    expect(report!.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual([['investigate', 'meter_not_billed', null]]);
    expect(report!.summary.confirmedUnderBilledMinor).toBe(0);
  });

  it('a report says what happened from the units and what to do about money from the amount', () => {
    const at = (counted: string, invoiced: string, amountMinor: number | null) => {
      const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
      const f = { confidence: 'confirmed' as const, customer: 'cus_1', invoice: 'in_1', invoiceUrl: '', meter: 'mtr_1', period, counted, invoiced, amountMinor, currency: 'usd', why: 'w' };
      const result: ScanResult = { mode: 'test', scannedFrom: period.start, scannedTo: period.end, invoices: 1, lines: 1, compared: 1, notCompared: 0, requests: 1, findings: [f], currencies: ['usd'], totals: {}, skipped: [] };
      const [report] = scanToReports(result, '2026-02-10T00:00:00Z');
      return reportSchema.parse(JSON.parse(JSON.stringify(report))).discrepancies[0]!;
    };
    // 150 counted and 100 billed, on a line with two prices: no amount. Before: "the meter counted only 150", and "Credit the difference".
    const unpriced = at('150', '100', null);
    expect([unpriced.title, unpriced.cause, unpriced.recovery!.action, unpriced.impact.direction]).toEqual(['The invoice bills 100 units; the meter counted 150', 'late_units_not_invoiced', 'investigate', 'unknown']);
    expect(unpriced.recovery!.text).toContain('Work out what the difference is worth');
    expect(unpriced.impact.method).toContain('Not priced');
    // Inside an allowance: no money either way. Before: "Credit 0 USD".
    const free = at('150', '100', 0);
    expect([free.cause, free.recovery!.action, free.recovery!.text]).toEqual(['late_units_not_invoiced', 'none', expect.stringContaining('No money to bill or credit')]);
    // Priced, as before: billed by hand, or credited.
    expect(at('150', '100', 500)).toMatchObject({ cause: 'late_units_not_invoiced', recovery: { action: 'invoice_item', text: expect.stringContaining('Bill 5 USD by hand') } });
    expect(at('100', '150', -500)).toMatchObject({ title: 'The invoice bills 150 units; the meter counted only 100', cause: 'invoice_quantity', recovery: { action: 'credit', text: expect.stringContaining('Credit 5 USD') } });
    // Volume pricing: 150 units cost less than 100, so the customer is owed money for being billed too few.
    expect(at('150', '100', -200)).toMatchObject({ cause: 'late_units_not_invoiced', impact: { direction: 'over_billed' }, recovery: { action: 'credit', text: expect.stringContaining('at this price more units cost less') } });
  });

  it('uncovered windows: only for customers on more than one meter, minus each meter\'s own lines, on whole minutes', () => {
    const g = (meter: string, start: number, end: number, customer = 'c') => ({ customer, meter, invoice: `in_${meter}`, currency: 'usd', start, end, subscription: 's', every: '1 month' });
    // One meter only: nothing to read.
    expect(uncoveredWindows([g('m1', JAN, FEB)])).toEqual([]);
    // Both meters billed over the whole period: nothing to read.
    expect(uncoveredWindows([g('m1', JAN, FEB), g('m2', JAN, FEB)])).toEqual([]);
    // m1 stops on the 10th, m2 runs all month: m1 is read from the 10th; m2 has no gap.
    const TEN = JAN + 9 * 86_400;
    expect(uncoveredWindows([g('m1', JAN, TEN), g('m2', JAN, FEB)])).toEqual([{ customer: 'c', meter: 'm1', invoice: 'in_m2', currency: 'usd', start: TEN, end: FEB }]);
    // Another customer's lines never make a window; a window under a minute is not read; a mid-minute edge is rounded inwards.
    expect(uncoveredWindows([g('m1', JAN, TEN, 'a'), g('m2', JAN, FEB, 'b')])).toEqual([]);
    expect(uncoveredWindows([g('m1', JAN, FEB - 30), g('m2', JAN, FEB)])).toEqual([]);
    expect(uncoveredWindows([g('m1', JAN, TEN + 30), g('m2', JAN, FEB)])).toEqual([{ customer: 'c', meter: 'm1', invoice: 'in_m2', currency: 'usd', start: TEN + 60, end: FEB }]);
  });

  it('uncovered windows: only where an invoice of the meter\'s own subscription passed it over (2026-12-16 review)', () => {
    const DAY = 86_400;
    const g = (meter: string, start: number, end: number, subscription: string | undefined, every = '1 month') => ({ customer: 'c', meter, invoice: `in_${meter}_${start}`, currency: 'usd', start, end, ...(subscription ? { subscription } : {}), every });
    const windows = (...groups: ReturnType<typeof g>[]) => uncoveredWindows(groups).map((w) => [w.meter, w.start, w.end]);
    // Two subscriptions, billed on the 1st and on the 15th: the one's next invoice has the rest.
    expect(windows(g('m1', JAN, FEB, 's1'), g('m2', JAN - 17 * DAY, JAN + 14 * DAY, 's2'))).toEqual([]);
    // One meter on two subscriptions: passed over only where both did.
    expect(windows(g('m1', JAN, JAN + 10 * DAY, 's1'), g('m2', JAN, FEB, 's1'), g('m1', JAN - 17 * DAY, JAN, 's2'))).toEqual([]);
    expect(windows(g('m1', JAN, JAN + 10 * DAY, 's1'), g('m2', JAN, FEB, 's1'), g('m1', JAN - 17 * DAY, JAN, 's2'), g('m2', JAN + 5 * DAY, JAN + 20 * DAY, 's2'))).toEqual([['m1', JAN + 10 * DAY, JAN + 20 * DAY]]);
    // One subscription with a price billed each quarter beside one billed each month: the quarter's line is to come.
    expect(windows(g('m1', JAN - 92 * DAY, JAN, 's1', '3 month'), g('m2', JAN, FEB, 's1'))).toEqual([]);
    // Nobody says whose the line is: nothing is said of it.
    expect(windows(g('m1', JAN, JAN + 10 * DAY, undefined), g('m2', JAN, FEB, undefined))).toEqual([]);
  });

  /** One customer's invoices, with `counted` units on every meter over any window. */
  const scanOf = (invs: unknown[], counted: (meter: string, from: number, to: number) => number, now: number, days?: number) => {
    const base = fake().fetch;
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
      if (u.pathname === '/v1/invoices') return reply({ data: invs, has_more: false });
      const m = /^\/v1\/billing\/meters\/([^/]+)\/event_summaries$/.exec(u.pathname);
      if (m) return reply({ data: [{ id: 's', aggregated_value: counted(m[1]!, Number(u.searchParams.get('start_time')), Number(u.searchParams.get('end_time'))) }], has_more: false });
      return base(url, init);
    };
    return scanStripe(new StripeClient(KEY, { fetch }), { now: new Date(now * 1000), ...(days ? { days } : {}) });
  };
  const bill = (id: string, at: number, lines: unknown[], more: object = {}) => ({ id, customer: 'cus_s', currency: 'usd', status: 'paid', created: at, status_transitions: { finalized_at: at }, lines: { data: lines, has_more: false }, ...more });

  it('two subscriptions billed on different days: what the next invoice bills, or one before the scan billed, is not called billed nowhere (2026-12-16 review)', async () => {
    const DAY = 86_400;
    const [DEC1, DEC15, JAN15] = [JAN - 31 * DAY, JAN - 17 * DAY, JAN + 14 * DAY];
    const invs = [
      bill('in_feb1', FEB, [line('a', 'price_metered', 400, [JAN, FEB], 'sub_1')]), bill('in_jan15', JAN15, [line('b', 'price_tiered', 400, [DEC15, JAN15], 'sub_15')]),
      bill('in_jan1', JAN, [line('c', 'price_metered', 400, [DEC1, JAN], 'sub_1')]),
    ];
    const year = await scanOf(invs, () => 400, FEB + 9 * DAY);
    expect(year.findings).toEqual([]);
    expect(year.skipped.join('\n')).toContain('For 1 customer (cus_s), a meter has no line for part of the time another of their meters was billed');
    const month = await scanOf(invs, () => 400, FEB + 9 * DAY, 35);
    expect([month.invoices, month.findings]).toEqual([2, []]);
  });

  it('several invoices for one period (a billing threshold): not compared, rather than each with the whole count (FIN-P3)', async () => {
    const TEN = JAN + 9 * 86_400;
    // 1,500 counted, 1,000 of them billed when the threshold was reached and 500 at the end. Each way Stripe could date the lines.
    for (const [first, last] of [[[JAN, FEB], [JAN, FEB]], [[JAN, TEN], [JAN, FEB]], [[JAN, TEN], [TEN, FEB]]] as [number, number][][]) {
      const r = await scanOf([bill('in_end', FEB, [line('b', 'price_tiered', 500, first === undefined ? [JAN, FEB] : last!)], { billing_reason: 'subscription_cycle' }), bill('in_thr', TEN, [line('a', 'price_tiered', 1000, first!)], { billing_reason: 'subscription_threshold' })],
        (_m, from, to) => (from === JAN && to === TEN ? 1000 : from === TEN ? 540 : 1540), FEB + 86_400);
      expect([r.findings, r.compared, r.notCompared], String(first)).toEqual([[], 0, 2]);
      expect(r.skipped.join('\n')).toContain('a billing threshold');
    }
    // Two invoices of one subscription over the same time, whatever made them; the next month is compared as ever.
    const MAR = FEB + 2_419_200;
    const two = await scanOf([bill('in_mar', MAR, [line('c', 'price_metered', 100, [FEB, MAR])]), bill('in_2', FEB, [line('b', 'price_metered', 500, [JAN, FEB])]), bill('in_1', FEB, [line('a', 'price_metered', 1000, [JAN, FEB])])], (_m, from) => (from === JAN ? 1500 : 130), MAR + 86_400);
    expect([two.findings.map((f) => [f.invoice, f.amountMinor]), two.compared, two.notCompared]).toEqual([[['in_mar', 600]], 1, 2]);
    // Two subscriptions that each bill the customer's count are two lines of their own.
    const apart = await scanOf([bill('in_2', FEB, [line('b', 'price_metered', 1500, [JAN, FEB], 'sub_2')]), bill('in_1', FEB, [line('a', 'price_metered', 1500, [JAN, FEB])])], () => 1500, FEB + 86_400);
    expect([apart.findings, apart.compared]).toEqual([[], 2]);
  });

  it('a total below zero, which Stripe bills as zero, stops nothing: the others are compared as ever (2026-12-16 review)', async () => {
    expect(chargeMinor(prices.price_metered as never, '-5')).toBe(0);
    const of = (customer: string, billed: number) => ({ ...bill(`in_${customer}`, FEB, [line(`il_${customer}`, 'price_metered', billed, [JAN, FEB])]), customer });
    const base = fake().fetch;
    const counted: Record<string, number> = { cus_minus: -5, cus_back: -5, cus_short: 1050 };
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
      if (u.pathname === '/v1/invoices') return reply({ data: [of('cus_minus', 0), of('cus_back', 10), of('cus_short', 1000)], has_more: false });
      if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: counted[u.searchParams.get('customer')!] }], has_more: false });
      return base(url, init);
    };
    const r = await scanStripe(new StripeClient(KEY, { fetch }), { now: new Date((FEB + 86_400) * 1000) });
    expect(r.findings.map((f) => [f.customer, f.confidence, f.amountMinor])).toEqual([['cus_short', 'confirmed', 1000], ['cus_back', 'potential', -200]]);
    expect([r.compared, r.notCompared]).toEqual([3, 0]);
    // On a meter no line bills: nothing to bill either.
    const TEN = JAN + 9 * 86_400;
    const moved = (n: number) => scanOf([bill('in_1', FEB, [line('a', 'price_metered', 100, [JAN, TEN]), line('b', 'price_tiered', 100, [JAN, FEB])])], (_m, from) => (from === TEN ? n : 100), FEB + 86_400);
    expect((await moved(40)).findings.map((f) => f.kind)).toEqual(['unbilled']);
    expect((await moved(-40)).findings).toEqual([]);
  });

  it('amounts are at list price, and a line with a discount is not a confirmed amount (2026-12-16 review)', async () => {
    const off = (l: object) => ({ ...l, discount_amounts: [{ amount: 4000, discount: 'di_1' }] });
    const one = (l: object, more: object = {}) => scanOf([bill('in_1', FEB, [l], more)], () => 1050, FEB + 86_400);
    const plain = await one(line('a', 'price_metered', 1000, [JAN, FEB]));
    expect(plain.findings.map((f) => [f.confidence, f.amountMinor])).toEqual([['confirmed', 1000]]);
    expect(formatScan(plain)).toContain('Amounts are at the price on the line, before discounts, billing credit and tax.');
    expect(scanToReports(plain, '2026-02-10T00:00:00Z')[0]!.notChecked!.join('\n')).toContain('billing credit paid for part of it');
    for (const r of [await one(off(line('a', 'price_metered', 1000, [JAN, FEB]))), await one(line('a', 'price_metered', 1000, [JAN, FEB]), { total_discount_amounts: [{ amount: 4000 }] })]) {
      expect(r.findings.map((f) => [f.confidence, f.amountMinor])).toEqual([['potential', 1000]]);
      expect(r.findings[0]!.why).toContain('The invoice takes a discount off');
    }
    // A discount on the fee's line only leaves the usage's amount as it is.
    const fee = await scanOf([bill('in_1', FEB, [line('a', 'price_metered', 1000, [JAN, FEB]), off(line('f', 'price_base', 1, [FEB, FEB + 2_419_200]))], { total_discount_amounts: [{ amount: 4000 }] })], () => 1050, FEB + 86_400);
    expect(fee.findings.map((f) => f.confidence)).toEqual(['confirmed']);
  });

  it('an invoice the customer\'s billing credit paid: a difference is potential, and the balance is checked first (2026-12-16 review)', async () => {
    const one = (counted: number, credits: object[] | null, lines = [line('a', 'price_metered', 900, [JAN, FEB])]) => scanOf([bill('in_1', FEB, lines, { total_pretax_credit_amounts: credits })], () => counted, FEB + 86_400);
    const grant = { amount: 9000, type: 'credit_balance_transaction', credit_balance_transaction: 'cbtxn_1' };
    const short = await one(1000, [grant]);
    expect(short.findings.map((f) => [f.confidence, f.amountMinor, f.creditUsedMinor])).toEqual([['potential', 2000, 9000]]);
    expect(short.findings[0]!.why).toContain('billing credit paid 90.00 USD of this invoice');
    expect(formatScan(short)).toContain('billing credit paid 90.00 USD of in_1: check what is left of it first');
    const advice = scanToReports(short, '2026-02-10T00:00:00Z')[0]!.discrepancies[0]!.recovery!.text;
    expect(advice).toMatch(/Check their billing credit first: it paid 90 USD of invoice in_1, and credit does not pay for an invoice item\..*Otherwise: Bill 20 USD by hand/);
    const over = await one(800, [grant]);
    expect(over.findings.map((f) => [f.confidence, f.amountMinor, f.creditUsedMinor])).toEqual([['potential', -2000, 9000]]);
    expect(scanToReports(over, '2026-02-10T00:00:00Z')[0]!.discrepancies[0]!.recovery!.text).toContain('goes back to it, not to the customer as money');
    // A discount is listed there as well, and is not credit: one on the fee alone says nothing of the usage.
    const fee = { ...line('f', 'price_base', 1, [FEB, FEB + 2_419_200]), discount_amounts: [{ amount: 500, discount: 'di_1' }] };
    for (const none of [null, [], [{ amount: 500, type: 'discount', discount: 'di_1' }]]) {
      const r = await one(1000, none, [line('a', 'price_metered', 900, [JAN, FEB]), fee]);
      expect(r.findings.map((f) => [f.confidence, f.amountMinor, f.creditUsedMinor])).toEqual([['confirmed', 2000, undefined]]);
    }
  });

  it('links each invoice to the Stripe Dashboard, in the mode it was read in', async () => {
    const r = await scanStripe(new StripeClient(KEY, { fetch: fake().fetch }), { now: NOW });
    expect(r.findings[0]!.invoiceUrl).toBe('https://dashboard.stripe.com/test/invoices/in_a');
    expect(formatScan(r)).toContain('https://dashboard.stripe.com/test/invoices/in_a');
  });

  it('names the price on the lines of each finding: the scan does not check it, and the ID is what reads it', async () => {
    const r = await scanStripe(new StripeClient(KEY, { fetch: fake().fetch }), { now: NOW });
    expect(r.findings[0]!.price).toMatch(/^price_/);
  });

  it('a meter that went silent: nothing counted or billed in the latest period, after two periods with usage; to investigate, never money', async () => {
    const MONTH = 2_678_400;
    const periods = [[JAN - 2 * MONTH, JAN - MONTH, 500], [JAN - MONTH, JAN, 700], [JAN, FEB, 0]] as const;
    const invs = periods.map(([s, e, q], i) => ({ id: `in_s${i}`, customer: 'cus_s', currency: 'usd', status: 'paid', created: e + 3600, status_transitions: { finalized_at: e + 3600 },
      lines: { data: [line(`il_s${i}`, 'price_metered', q, [s, e])], has_more: false } }));
    const base = fake().fetch;
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
      if (u.pathname === '/v1/invoices') return reply({ data: invs, has_more: false });
      if (u.pathname === '/v1/billing/meters/mtr_1/event_summaries') return reply({ data: [{ id: 's', aggregated_value: periods.find(([s]) => s === Number(u.searchParams.get('start_time')))![2] }], has_more: false });
      return base(url, init);
    };
    const r = await scanStripe(new StripeClient(KEY, { fetch }), { now: NOW });
    expect(r.findings).toEqual([expect.objectContaining({ kind: 'silent', confidence: 'investigate', customer: 'cus_s', meter: 'mtr_1', invoice: 'in_s2', amountMinor: null, counted: '0',
      why: expect.stringContaining('it counted 600 on average in the 2 earlier periods scanned') })]);
    expect(r.totals.usd ?? { confirmedUnderMinor: 0, potentialUnderMinor: 0, confirmedOverMinor: 0, potentialOverMinor: 0 }).toEqual({ confirmedUnderMinor: 0, potentialUnderMinor: 0, confirmedOverMinor: 0, potentialOverMinor: 0 });
    const text = formatScan(r);
    expect(text).toContain('Every metered line billed what its meter counted.');
    expect(text).toContain('Meters that went silent, to investigate (not money: nothing was counted to price): 1');
    const report = scanToReports(r, NOW.toISOString())[0]!;
    // A scan's report is a Kirbege report like any other: it fits the one schema (core), as a compile-time type and as data.
    expect(reportSchema.parse(JSON.parse(JSON.stringify(report)))).toMatchObject({ version: 1, sources: { provider: expect.stringContaining('Stripe meters and invoices') } });
    expect(report.discrepancies).toEqual([expect.objectContaining({ category: 'missing_usage', confidence: 'investigate', cause: 'usage_stopped', impact: expect.objectContaining({ amountMinor: null }) })]);
    expect(report.summary).toMatchObject({ byConfidence: { confirmed: 0, potential: 0, investigate: 1 }, byCategory: { missing_usage: 1 }, confirmedUnderBilledMinor: 0 });
    // One period with usage before the silence is not a pattern; nor is a meter that still counts.
    expect(silentMeters([{ g: { customer: 'c', meter: 'm', invoice: 'i', currency: 'usd', start: 0, end: 1, invoiced: new Decimal(0) }, counted: new Decimal(5) },
      { g: { customer: 'c', meter: 'm', invoice: 'i2', currency: 'usd', start: 1, end: 2, invoiced: new Decimal(0) }, counted: new Decimal(0) }], 'test')).toEqual([]);
  });

  it('a meter the customer never used did not go silent, however many periods it was on the invoice', () => {
    const at = (i: number, counted: number) => ({ g: { customer: 'c', meter: 'm', invoice: `in_${i}`, currency: 'usd', start: JAN + i * 86_400, end: JAN + (i + 1) * 86_400, invoiced: new Decimal(0) }, counted: new Decimal(counted) });
    expect(silentMeters([at(1, 0), at(2, 0), at(3, 0), at(4, 0)], 'test')).toEqual([]);
    // One period with usage among empty ones is still one: not a pattern.
    expect(silentMeters([at(1, 0), at(2, 7), at(3, 0)], 'test')).toEqual([]);
    expect(silentMeters([at(1, 5), at(2, 0), at(3, 7), at(4, 0)], 'test')).toEqual([expect.objectContaining({ kind: 'silent', invoice: 'in_4', why: expect.stringContaining('it counted 6 on average in the 2 earlier periods scanned') })]);
  });

  it('reads every invoice in the window, page after page, with no default limit; --max-invoices still sets one', async () => {
    // 2,500 invoices over 25 pages: one metered line each, 1 unit short on every 250th.
    const many = Array.from({ length: 2500 }, (_, i) => ({ id: `in_${String(i).padStart(5, '0')}`, customer: `cus_${i}`, currency: 'usd', status: 'paid', created: FEB + 3600, status_transitions: { finalized_at: FEB + 3600 },
      lines: { data: [line(`il_${i}`, 'price_metered', i % 250 === 0 ? 9 : 10, [JAN, FEB])], has_more: false } }));
    const base = fake().fetch;
    let pages = 0;
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
      if (u.pathname === '/v1/invoices') {
        pages++;
        const after = u.searchParams.get('starting_after');
        const from = after ? many.findIndex((x) => x.id === after) + 1 : 0;
        return reply({ data: many.slice(from, from + 100), has_more: from + 100 < many.length });
      }
      if (u.pathname === '/v1/billing/meters/mtr_1/event_summaries') return reply({ data: [{ id: 's', aggregated_value: 10 }], has_more: false });
      return base(url, init);
    };
    const all = await scanStripe(new StripeClient(KEY, { fetch }), { now: NOW });
    expect([all.invoices, all.lines, pages, all.findings.length]).toEqual([2500, 2500, 25, 10]);
    expect(all.totals.usd!.confirmedUnderMinor).toBe(10 * 20);
    expect(all.skipped.join('\n')).not.toContain('Stopped at');
    const some = await scanStripe(new StripeClient(KEY, { fetch }), { now: NOW, maxInvoices: 150 });
    expect(some.invoices).toBe(150);
    expect(some.skipped.join('\n')).toContain('Stopped at 150 invoices (--max-invoices)');
  });

  it('reads an invoice\'s lines and a meter\'s totals past their first page', async () => {
    // in_a's 1,250 billed units come on three pages of lines (Stripe embeds the first page only); the meter's 1,300
    // on two pages of summaries. Read in full, the finding is the same 50 units (10.00 USD) as on one page.
    const pages = [
      [line('il_a1', 'price_metered', 600, [JAN, FEB])],
      [line('il_a2', 'price_metered', 400, [JAN, FEB]), line('il_a3', 'price_metered', 250, [JAN, FEB])],
      [line('il_base', 'price_base', 1, [FEB, FEB + 2_419_200])],
    ];
    const split = invoices.map((i) => (i.id === 'in_a' ? { ...i, lines: { data: pages[0]!, has_more: true } } : i));
    const base = fake().fetch;
    const lineReads: (string | null)[] = [];
    const summaryReads: (string | null)[] = [];
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
      if (u.pathname === '/v1/invoices') {
        const c = u.searchParams.get('customer');
        return reply({ data: split.filter((i) => (c ? i.customer === c : !i.customer.startsWith('cus_clock'))), has_more: false });
      }
      if (u.pathname === '/v1/invoices/in_a/lines') {
        const after = u.searchParams.get('starting_after');
        lineReads.push(after);
        const n = after === 'il_a1' ? 1 : 2;
        return reply({ data: pages[n], has_more: n === 1 });
      }
      if (u.pathname === '/v1/billing/meters/mtr_1/event_summaries' && u.searchParams.get('customer') === 'cus_a') {
        const after = u.searchParams.get('starting_after');
        summaryReads.push(after);
        return reply(after ? { data: [{ id: 'sum_2', aggregated_value: 500 }], has_more: false } : { data: [{ id: 'sum_1', aggregated_value: 800 }], has_more: true });
      }
      return base(url, init);
    };
    const r = await scanStripe(new StripeClient(KEY, { fetch }), { now: NOW });
    expect(lineReads).toEqual(['il_a1', 'il_a3']);
    expect(summaryReads).toEqual([null, 'sum_1']);
    expect(r.findings.filter((f) => f.customer === 'cus_a').map((f) => [f.confidence, f.counted, f.invoiced, f.amountMinor])).toEqual([['confirmed', '1300', '1250', 1000]]);
  });

  it('reads meter totals a few at a time, and the result does not depend on which read finishes first', async () => {
    const base = fake().fetch;
    let inFlight = 0;
    let most = 0;
    const slow: FetchLike = async (url, init) => {
      if (!url.includes('/event_summaries')) return base(url, init);
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 15)));
      inFlight--;
      return base(url, init);
    };
    const first = await scanStripe(new StripeClient(KEY, { fetch: slow }), { now: NOW, concurrency: 2 });
    const again = await scanStripe(new StripeClient(KEY, { fetch: slow }), { now: NOW, concurrency: 2 });
    const serial = await scanStripe(new StripeClient(KEY, { fetch: fake().fetch }), { now: NOW, concurrency: 1 });
    expect(most).toBeLessThanOrEqual(2);
    expect(first.findings).toEqual(again.findings);
    expect(first.findings).toEqual(serial.findings);
  });

  it('refuses a live secret key, and needs consent for a restricted live key', () => {
    expect(() => new StripeClient('sk_live_abc', { fetch: fake().fetch })).toThrow(/Refusing a LIVE/);
    expect(() => new StripeClient('rk_live_abc', { fetch: fake().fetch })).toThrow(/--allow-live-read/);
  });
});

describe('kirbege scan: what it did not check is never a clean result', () => {
  /** The fake account, with some reads answered otherwise. */
  const withReplies = (answer: (path: string) => unknown) => {
    const { fetch: base } = fake();
    const fetch: FetchLike = async (url, init) => {
      const a = answer(new URL(url).pathname);
      return a === undefined ? base(url, init) : (a as never);
    };
    return fetch;
  };
  const denied = { status: 403, text: async () => JSON.stringify({ error: { message: 'The app lacks permission billing_meter_read', type: 'invalid_request_error' } }) };

  it('meters it may not read: no line compared, and the report does not say every line billed what it counted', async () => {
    const fetch = withReplies((p) => (/^\/v1\/billing\/meters\/[^/]+$/.test(p) ? denied : undefined));
    const r = await scanStripe(new StripeClient(KEY, { fetch, retry: { retries: 0 } }), { now: NOW });
    expect(r.findings).toEqual([]);
    expect([r.compared, r.notCompared]).toEqual([0, 4]);
    expect(scanCoverage(r)).toBe('No metered line could be compared with its meter: see the lines not compared, and why.');
    expect(formatScan(r)).not.toContain('Every metered line billed');
  });

  it('compares a package price\'s line, which carries units, and prices the difference by whole packages', async () => {
    // Shaped like the test-mode run of 2026-12-16: 2,500 units billed as 3 packages of 1,000 at 5.00 USD.
    const scanned = (units: number) => scanStripe(new StripeClient(KEY, { fetch: withReplies((p) => (p === '/v1/billing/meters/mtr_1/event_summaries'
      ? { status: 200, text: async () => JSON.stringify({ data: [{ id: 's', aggregated_value: units }], has_more: false }) } : undefined)) }), { now: NOW });
    const on = async (units: number) => (await scanned(units)).findings.filter((f) => f.customer === 'cus_d').map((f) => [f.counted, f.invoiced, f.amountMinor]);
    expect(await on(2_500)).toEqual([]);
    expect(await on(3_100)).toEqual([['3100', '2500', 500]]);
    expect(await on(2_800)).toEqual([['2800', '2500', 0]]);
  });

  it('prices it may not read: those lines are counted as not compared', async () => {
    const fetch = withReplies((p) => (p === '/v1/prices/price_tiered' ? denied : undefined));
    const r = await scanStripe(new StripeClient(KEY, { fetch, retry: { retries: 0 } }), { now: NOW });
    expect([r.compared, r.notCompared]).toEqual([2, 2]);
    expect(r.skipped.join('\n')).toContain('price price_tiered could not be read');
  });

  it('some lines compared and agreeing, others not: it says how many of each', () => {
    const r: ScanResult = { scannedFrom: '', scannedTo: '', invoices: 2, lines: 3, compared: 2, notCompared: 1, findings: [], currencies: ['usd'], totals: {}, skipped: ['x'], requests: 1, mode: 'test' };
    expect(scanCoverage(r)).toBe('The 2 metered lines compared billed what the meter counted; 1 metered line could not be compared (see the lines not compared, and why).');
    expect(scanCoverage({ ...r, lines: 0, compared: 0, notCompared: 0 })).toBe('No metered lines were found on these invoices, so nothing was compared.');
    expect(scanCoverage({ ...r, notCompared: 0 })).toBe('Every metered line billed what its meter counted.');
  });

  it('a live object in a test-mode scan stops the scan, even when it comes back from a price read', async () => {
    const fetch = withReplies((p) => (p === '/v1/prices/price_metered' ? { status: 200, text: async () => JSON.stringify({ id: 'price_metered', livemode: true }) } : undefined));
    await expect(scanStripe(new StripeClient(KEY, { fetch }), { now: NOW })).rejects.toBeInstanceOf(StripeSafetyError);
  });

  it('advises billing a shortfall by hand only when there is one', () => {
    const r = (over: number, under: number): ScanResult => ({ scannedFrom: '', scannedTo: '', invoices: 1, lines: 1, compared: 1, notCompared: 0, findings: [], currencies: ['usd'], totals: { usd: { confirmedUnderMinor: under, potentialUnderMinor: 0, confirmedOverMinor: 0, potentialOverMinor: over } }, skipped: [], requests: 1, mode: 'test' });
    expect(scanAdvice(r(0, 100))).toContain('bill the shortfall by hand');
    expect(scanAdvice(r(100, 0))).not.toContain('bill the shortfall');
    expect(scanAdvice(r(100, 0))).toContain('check each difference before acting');
  });
});

describe('kirbege scan with a test clock', () => {
  it('Stripe leaves test-clock invoices out of its list: without --test-clock they are not scanned, and the report says how', async () => {
    const r = await scanStripe(new StripeClient(KEY, { fetch: fake().fetch }), { now: NOW });
    expect(r.invoices).toBe(4);
    expect(r.skipped.join('\n')).toContain('--test-clock');
  });
  it('with it, scans the clock\'s customers at the clock\'s time, read-only', async () => {
    const { fetch, calls } = fake();
    const r = await scanStripe(new StripeClient(KEY, { fetch }), { now: NOW, testClock: 'clock_1' });
    expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
    expect(r.invoices).toBe(1);
    expect(calls.some((c) => c.includes('customer=cus_clock_1'))).toBe(true);
    expect(r.skipped.join('\n')).toContain('Test clock clock_1: 1 customer');
  });
});

/**
 * What the scan could not read is not known, in either direction: a line whose price or meter fails to load may bill
 * what another line seems to miss, and an earlier finding on it has not gone away.
 */
describe('a line the scan cannot read', () => {
  /** One customer with two lines on one invoice for January; `broken` is the price or meter that answers 403. */
  async function scan(broken: string | null, opts: { second?: string; period?: [number, number]; counted?: number } = {}) {
    const inv = { id: 'in_u', customer: 'cus_u', currency: 'eur', status: 'paid', created: FEB + 3600, status_transitions: { finalized_at: FEB + 3600 },
      lines: { data: [line('il_1', 'price_metered', 1000, [JAN, FEB]), line('il_2', opts.second ?? 'price_second', 500, opts.period ?? [JAN, FEB])], has_more: false } };
    const base = fake().fetch;
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown, status = 200) => ({ status, text: async () => JSON.stringify(body) }) as never;
      if (broken && u.pathname.endsWith(`/${broken}`)) return reply({ error: { type: 'invalid_request_error', message: 'no permission' } }, 403);
      if (u.pathname === '/v1/invoices') return reply({ data: [inv], has_more: false });
      if (u.pathname === '/v1/prices/price_metered') return reply({ ...(prices.price_metered as object), currency: 'eur' });
      if (u.pathname === '/v1/prices/price_second') return reply({ ...(prices.price_metered as object), id: 'price_second', currency: 'eur', unit_amount_decimal: '15' });
      if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: opts.counted ?? 1500 }], has_more: false });
      return base(url, init);
    };
    return scanStripe(new StripeClient(KEY, { fetch }), { now: NOW });
  }

  it('may bill the rest of the meter\'s count: no shortfall is claimed on the line beside it', async () => {
    // Both read: 1,000 and 500 billed, 1,500 counted.
    const whole = await scan(null);
    expect([whole.findings, whole.compared, whole.notCompared, whole.partlyChecked]).toEqual([[], 2, 0, undefined]);
    // The second price fails to load: the 500 it bills are not a loss of 100.00.
    const r = await scan('price_second');
    expect(r.findings).toEqual([]);
    expect(r.totals).toEqual({});
    expect([r.compared, r.notCompared]).toEqual([0, 2]);
    expect(r.skipped.join('\n')).toContain('counted 1500 and the lines that could be read bill 1000, but another line for the same time has a price that could not be read and may bill the rest');
    expect(scanCoverage(r)).toBe('No metered line could be compared with its meter: see the lines not compared, and why.');
  });

  it('a line for another time does not stand in the way, and neither does a count that agrees or is lower', async () => {
    const next = await scan('price_second', { period: [FEB, FEB + 2_419_200] });
    expect(next.findings.map((f) => [f.confidence, f.counted, f.invoiced, f.amountMinor])).toEqual([['confirmed', '1500', '1000', 10_000]]);
    expect((await scan('price_second', { counted: 1000 })).findings).toEqual([]);
    expect((await scan('price_second', { counted: 900 })).findings.map((f) => [f.confidence, f.amountMinor])).toEqual([['potential', -2000]]);
  });

  it.each(['price_second', 'mtr_2'])('is named in the report with its customer, in the invoice\'s currency (%s)', async (broken) => {
    const r = await scan(broken, broken === 'mtr_2' ? { second: 'price_tiered', counted: 1000 } : {});
    expect(r.partlyChecked).toEqual({ eur: ['cus_u'] });
    expect(r.currencies).toContain('eur');
    const reports = scanToReports(r, '2026-02-10T00:00:00Z');
    expect(reports.map((x) => [x.currency, x.partlyChecked])).toEqual([['eur', ['cus_u']]]);
    expect(reportSchema.safeParse(reports[0]).success).toBe(true);
  });

  it('when nothing could be read, the report is in the invoice\'s currency and still names the customer', async () => {
    const r = await scan('price_metered', { second: 'price_metered' });
    expect(scanToReports(r, '2026-02-10T00:00:00Z').map((x) => [x.currency, x.partlyChecked, x.discrepancies.length])).toEqual([['eur', ['cus_u'], 0]]);
  });

  it('may be the line that bills a meter no other line bills: no usage is called billed nowhere', async () => {
    // January bills both meters. In February the second meter's line has a price that cannot be read.
    const MAR = FEB + 2_419_200;
    const inv = (id: string, at: number, lines: unknown[]) => ({ id, customer: 'cus_w', currency: 'usd', status: 'paid', created: at, status_transitions: { finalized_at: at }, lines: { data: lines, has_more: false } });
    const run = (february: unknown[]) => {
      const base = fake().fetch;
      const fetch: FetchLike = async (url, init) => {
        const u = new URL(url);
        const reply = (body: unknown, status = 200) => ({ status, text: async () => JSON.stringify(body) }) as never;
        if (u.pathname === '/v1/prices/price_gone') return reply({ error: { message: 'no permission' } }, 403);
        if (u.pathname === '/v1/invoices') return reply({ data: [inv('in_f', MAR, february), inv('in_j', FEB, [line('a', 'price_metered', 100, [JAN, FEB]), line('b', 'price_tiered', 100, [JAN, FEB])])], has_more: false });
        if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: 100 }], has_more: false });
        return base(url, init);
      };
      return scanStripe(new StripeClient(KEY, { fetch }), { now: new Date((MAR + 86_400) * 1000) });
    };
    expect((await run([line('c', 'price_metered', 100, [FEB, MAR])])).findings.map((f) => f.kind)).toEqual(['unbilled']);
    expect((await run([line('c', 'price_metered', 100, [FEB, MAR]), line('d', 'price_gone', 100, [FEB, MAR])])).findings).toEqual([]);
  });
});

/**
 * A price holds amounts of its own in each currency it is sold in, which are no conversion of its default ones. Shaped
 * like the answers read in test mode on 2026-12-16: the options and their tiers only when asked for by name.
 */
describe('a price sold in several currencies', () => {
  const metered = { interval: 'month', usage_type: 'metered', meter: 'mtr_1' };
  const multi = { id: 'price_multi', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '20', recurring: metered,
    currency_options: { usd: { unit_amount_decimal: '20' }, jpy: { unit_amount_decimal: '30' }, eur: { unit_amount_decimal: '18' } } };
  const tiered = { ...multi, id: 'price_multi', billing_scheme: 'tiered', tiers_mode: 'graduated', unit_amount_decimal: null, tiers: [{ up_to: null, unit_amount_decimal: '20', flat_amount_decimal: null }],
    currency_options: { usd: { unit_amount_decimal: null, tiers: [{ up_to: null, unit_amount_decimal: '20', flat_amount_decimal: null }] }, eur: { unit_amount_decimal: null, tiers: [{ up_to: 1270, unit_amount_decimal: '18', flat_amount_decimal: null }, { up_to: null, unit_amount_decimal: '10', flat_amount_decimal: null }] } } };
  type Option = { tiers?: unknown };
  async function scan(currency: string, price: { tiers?: unknown; currency_options: Record<string, Option | undefined> } = multi) {
    const calls: string[] = [];
    const inv = { id: 'in_m', customer: 'cus_m', currency, status: 'paid', created: FEB + 3600, status_transitions: { finalized_at: FEB + 3600 }, lines: { data: [line('il_m', 'price_multi', 1250, [JAN, FEB])], has_more: false } };
    const base = fake().fetch;
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
      if (u.pathname === '/v1/invoices') return reply({ data: [inv], has_more: false });
      if (u.pathname === '/v1/prices/price_multi') {
        calls.push(url);
        const asked = [...u.searchParams.entries()].filter(([k]) => k.startsWith('expand')).map(([, v]) => v);
        const { tiers, currency_options, ...plain } = price;
        const named = asked.find((e) => e.startsWith('currency_options.'))?.split('.')[1];
        return reply({ ...plain, ...(asked.includes('tiers') && tiers ? { tiers } : {}),
          ...(named ? { currency_options: Object.fromEntries(Object.entries(currency_options).map(([c, o]) => [c, c === named ? o : { ...o, tiers: undefined }])) } : {}) });
      }
      if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: 1300 }], has_more: false });
      return base(url, init);
    };
    const r = await scanStripe(new StripeClient(KEY, { fetch }), { now: NOW });
    expect(calls).toHaveLength(1);
    return r.findings.map((f) => [f.confidence, f.currency, f.amountMinor]);
  }

  it('is priced at its amount in the invoice\'s currency: 50 units at 30 yen, at 18 euro cents, at 20 US cents', async () => {
    // Before: 1,000 JPY and 10.00 EUR, both confirmed, from the 20 US cents.
    expect(await scan('jpy')).toEqual([['confirmed', 'jpy', 1500]]);
    expect(await scan('eur')).toEqual([['confirmed', 'eur', 900]]);
    expect(await scan('usd')).toEqual([['confirmed', 'usd', 1000]]);
  });
  it('tiers too: 20 units in the first euro tier and 30 in the second', async () => {
    expect(await scan('eur', tiered)).toEqual([['confirmed', 'eur', 660]]);
    expect(await scan('usd', tiered)).toEqual([['confirmed', 'usd', 1000]]);
  });
  it('with no amount in the invoice\'s currency, the units are reported and no amount is', async () => {
    expect(await scan('gbp')).toEqual([['confirmed', 'gbp', null]]);
    expect(await scan('gbp', tiered)).toEqual([['confirmed', 'gbp', null]]);
  });
});

describe('the scan\'s amounts in text', () => {
  const at = (confidence: 'confirmed' | 'potential', counted: string, invoiced: string, amountMinor: number) => ({
    confidence, customer: 'cus_1', invoice: 'in_1', invoiceUrl: '', meter: 'mtr_1', period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, counted, invoiced, amountMinor, currency: 'usd', why: 'w' });

  it('an over-charge where more units cost less, and one where fewer were counted: words that fit both', async () => {
    // Volume price: 10 cents up to 1,000 units, 5 above. 990 billed for 99.00, 1,010 counted cost 50.50: 48.50 too much.
    // Another customer was billed 500 at 10 cents, and the meter now counts 400: 10.00, if those events were cancelled.
    const volume = { id: 'price_volume', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'tiered', tiers_mode: 'volume', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' },
      tiers: [{ up_to: 1000, unit_amount_decimal: '10', flat_amount_decimal: null }, { up_to: null, unit_amount_decimal: '5', flat_amount_decimal: null }] };
    const inv = (id: string, customer: string, units: number) => ({ id, customer, currency: 'usd', status: 'paid', created: FEB + 3600, status_transitions: { finalized_at: FEB + 3600 }, lines: { data: [line(`il_${id}`, 'price_volume', units, [JAN, FEB])], has_more: false } });
    const base = fake().fetch;
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
      if (u.pathname === '/v1/invoices') return reply({ data: [inv('in_1', 'cus_1', 990), inv('in_2', 'cus_2', 500)], has_more: false });
      if (u.pathname === '/v1/prices/price_volume') return reply(volume);
      if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: u.searchParams.get('customer') === 'cus_1' ? 1010 : 400 }], has_more: false });
      return base(url, init);
    };
    const r = await scanStripe(new StripeClient(KEY, { fetch }), { now: NOW });
    expect(r.totals.usd).toEqual({ confirmedUnderMinor: 0, potentialUnderMinor: 0, confirmedOverMinor: 0, potentialOverMinor: 5850 });
    const text = formatScan(r);
    // Before: "Billed more than the meter now counts: 58.50 USD", when for 48.50 of it the meter counts more.
    expect(text).not.toContain('Billed more than the meter now counts');
    expect(text).toContain('Charged more than the counted usage costs, potential: 58.50 USD (check before crediting)');
  });

  it('a count that fell and costs more is no usage left unbilled', () => {
    const r: ScanResult = { scannedFrom: '', scannedTo: '', invoices: 1, lines: 1, compared: 1, notCompared: 0, findings: [at('potential', '990', '1010', 4850)], currencies: ['usd'], skipped: [], requests: 1, mode: 'test',
      totals: { usd: { confirmedUnderMinor: 0, potentialUnderMinor: 4850, confirmedOverMinor: 0, potentialOverMinor: 0 } } };
    expect(scanAmounts(r).map((a) => a.label)).toEqual(['Charged less than the counted usage costs']);
    expect(scanAmounts({ ...r, findings: [at('potential', '1010', '990', 100)] }).map((a) => a.label)).toEqual(['Counted by Stripe but not billed']);
  });
});
