import { describe, expect, it } from 'vitest';
import { Decimal } from 'decimal.js';
import { chargeMinor, formatScan, scanAdvice, scanCoverage, scanToReports, scanStripe, silentMeters, StripeClient, StripeSafetyError, type FetchLike, type ScanResult } from '../src/index.js';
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
const line = (id: string, price: string, quantity: number, period: [number, number]) => ({
  id, amount: 0, quantity, period: { start: period[0], end: period[1] },
  pricing: { price_details: { price } }, parent: { subscription_item_details: { proration: false } },
});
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
  { id: 'in_d', customer: 'cus_d', currency: 'usd', status: 'paid', created: FEB, lines: { data: [line('il_d', 'price_pack', 3, [JAN, FEB])], has_more: false } },
  { id: 'in_clock', customer: 'cus_clock_1', currency: 'usd', status: 'open', created: FEB, lines: { data: [line('il_k', 'price_metered', 40, [JAN, FEB])], has_more: false } },
  { id: 'in_draft', customer: 'cus_e', currency: 'usd', status: 'draft', created: FEB, lines: { data: [], has_more: false } },
];
const counted: Record<string, number> = { 'mtr_1|cus_a': 1300, 'mtr_2|cus_b': 1500, 'mtr_2|cus_c': 1200 };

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
    if (m) return reply(prices[m[1]!]);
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
      totals: { kwd: { confirmedUnderMinor: 15360, potentialUnderMinor: 0, overMinor: 0 } },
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
    expect(r.totals.usd).toEqual({ confirmedUnderMinor: 1000, potentialUnderMinor: 1000, overMinor: 0 });
    expect(r.skipped.join('\n')).toContain('transforms the quantity');
    expect(r.skipped.join('\n')).toContain('1 draft invoice was left out');
    // in_a, in_b and in_c compared; in_d's package price not.
    expect([r.lines, r.compared, r.notCompared]).toEqual([4, 3, 1]);
    const text = formatScan(r);
    expect(text).toContain('Counted by Stripe but not billed, confirmed: 10.00 USD');
    expect(text).toContain('potential: 10.00 USD (not added to the confirmed amount)');
    expect(text).toContain('Usage your app never sent, or that Stripe rejected, is invisible to it');
  });

  it('compares a metered proration line (the usage before a price change) over its own dates, and finds usage that arrived after the change', async () => {
    // Shaped like the test-mode check of 2026-12-05: 100 units billed before the change on 10 January, 200 after;
    // 40 more units for the part before the change reached the meter after it. The fee's proration is not metered.
    const CHANGE = JAN + 9 * 86_400;
    const pro = (l: ReturnType<typeof line>) => ({ ...l, parent: { subscription_item_details: { proration: true } } });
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

  it('links each invoice to the Stripe Dashboard, in the mode it was read in', async () => {
    const r = await scanStripe(new StripeClient(KEY, { fetch: fake().fetch }), { now: NOW });
    expect(r.findings[0]!.invoiceUrl).toBe('https://dashboard.stripe.com/test/invoices/in_a');
    expect(formatScan(r)).toContain('https://dashboard.stripe.com/test/invoices/in_a');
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
    expect(r.totals.usd ?? { confirmedUnderMinor: 0, potentialUnderMinor: 0, overMinor: 0 }).toEqual({ confirmedUnderMinor: 0, potentialUnderMinor: 0, overMinor: 0 });
    const text = formatScan(r);
    expect(text).toContain('Every metered line billed what its meter counted.');
    expect(text).toContain('Meters that went silent, to investigate (not money: nothing was counted to price): 1');
    const report = scanToReports(r, NOW.toISOString())[0]! as { discrepancies: unknown[]; summary: unknown };
    expect(report.discrepancies).toEqual([expect.objectContaining({ category: 'missing_usage', confidence: 'investigate', cause: 'usage_stopped', impact: expect.objectContaining({ amountMinor: null }) })]);
    expect(report.summary).toMatchObject({ byConfidence: { confirmed: 0, potential: 0, investigate: 1 }, byCategory: { missing_usage: 1 }, confirmedUnderBilledMinor: 0 });
    // One period with usage before the silence is not a pattern; nor is a meter that still counts.
    expect(silentMeters([{ g: { customer: 'c', meter: 'm', invoice: 'i', currency: 'usd', start: 0, end: 1, invoiced: new Decimal(0) }, counted: new Decimal(5) },
      { g: { customer: 'c', meter: 'm', invoice: 'i2', currency: 'usd', start: 1, end: 2, invoiced: new Decimal(0) }, counted: new Decimal(0) }], 'test')).toEqual([]);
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

  it('prices it may not read: those lines are counted as not compared', async () => {
    const fetch = withReplies((p) => (p === '/v1/prices/price_tiered' ? denied : undefined));
    const r = await scanStripe(new StripeClient(KEY, { fetch, retry: { retries: 0 } }), { now: NOW });
    expect([r.compared, r.notCompared]).toEqual([1, 3]);
    expect(r.skipped.join('\n')).toContain('price price_tiered could not be read');
  });

  it('some lines compared and agreeing, others not: it says how many of each', () => {
    const r: ScanResult = { scannedFrom: '', scannedTo: '', invoices: 2, lines: 3, compared: 2, notCompared: 1, findings: [], totals: {}, skipped: ['x'], requests: 1, mode: 'test' };
    expect(scanCoverage(r)).toBe('The 2 metered lines compared billed what the meter counted; 1 metered line could not be compared (see the lines not compared, and why).');
    expect(scanCoverage({ ...r, lines: 0, compared: 0, notCompared: 0 })).toBe('No metered lines were found on these invoices, so nothing was compared.');
    expect(scanCoverage({ ...r, notCompared: 0 })).toBe('Every metered line billed what its meter counted.');
  });

  it('a live object in a test-mode scan stops the scan, even when it comes back from a price read', async () => {
    const fetch = withReplies((p) => (p === '/v1/prices/price_metered' ? { status: 200, text: async () => JSON.stringify({ id: 'price_metered', livemode: true }) } : undefined));
    await expect(scanStripe(new StripeClient(KEY, { fetch }), { now: NOW })).rejects.toBeInstanceOf(StripeSafetyError);
  });

  it('advises billing a shortfall by hand only when there is one', () => {
    const r = (over: number, under: number): ScanResult => ({ scannedFrom: '', scannedTo: '', invoices: 1, lines: 1, compared: 1, notCompared: 0, findings: [], totals: { usd: { confirmedUnderMinor: under, potentialUnderMinor: 0, overMinor: over } }, skipped: [], requests: 1, mode: 'test' });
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
