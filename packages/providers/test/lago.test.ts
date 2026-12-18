import { describe, expect, it } from 'vitest';
import { reconcileRevenue } from '../../core/test/known.js';
import { fetchLagoInvoices, fetchLagoUsage, lagoClient } from '../src/index.js';
import { fakeApi } from './fake.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const KEY = 'secret_key_123';
const charge = (code: string, units: string, amount: number) => ({ units, total_aggregated_units: units, events_count: 3, amount_cents: amount, amount_currency: 'USD', charge: { lago_id: 'c1', code, charge_model: 'standard' }, billable_metric: { lago_id: 'bm1', name: code, code, aggregation_type: 'sum_agg' }, filters: [], grouped_usage: [] });
const usagePeriod = (from: string, to: string, units: string, invoice: string | null = 'inv_own') => ({ from_datetime: from, to_datetime: to, issuing_date: to.slice(0, 10), lago_invoice_id: invoice, currency: 'USD', amount_cents: 0, taxes_amount_cents: 0, total_amount_cents: 0, charges_usage: [charge('api_calls', units, 0), charge('storage', '99', 0)] });
const meta = { current_page: 1, next_page: null, prev_page: null, total_pages: 1, total_count: 1 };

/** The invoice a past usage entry comes from, as Lago says why it was made (the two fields the reader takes from it). */
const madeFor = (id: string, reason: string, type = 'subscription') => ({ [`/invoices/${id}`]: () => ({ invoice: { lago_id: id, number: id, currency: 'USD', status: 'finalized', invoice_type: type, billing_periods: [{ external_subscription_id: 'sub_acme', invoicing_reason: reason }] } }) });
const OWN = madeFor('inv_own', 'subscription_periodic');

const api = fakeApi({
  ...OWN,
  '/subscriptions': (q) => ({
    subscriptions: q.get('external_customer_id') === 'acme' ? [{ external_id: 'sub_acme', status: 'active', plan_code: 'startup' }]
      : q.get('external_customer_id') === 'bolt' ? [{ external_id: 'sub_bolt', status: 'active', plan_code: 'startup' }] : [],
    meta,
  }),
  '/customers/acme/past_usage': () => ({ usage_periods: [usagePeriod('2026-01-01T00:00:00Z', '2026-01-31T23:59:59Z', '0.12e4'), usagePeriod('2025-12-01T00:00:00Z', '2025-12-31T23:59:59Z', '5')], meta }),
  // Anniversary billing: a period from the 15th only partly overlaps January.
  '/customers/bolt/past_usage': () => ({ usage_periods: [usagePeriod('2026-01-15T00:00:00Z', '2026-02-14T23:59:59Z', '700')], meta }),
  '/invoices': (q) => ({ invoices: q.get('external_customer_id') === 'acme' ? [{ lago_id: 'inv_feb', status: 'finalized', invoice_type: 'subscription' }, { lago_id: 'inv_draft', status: 'draft', invoice_type: 'subscription' }] : [], meta }),
  '/invoices/inv_feb': () => ({ invoice: {
    lago_id: 'inv_feb', number: 'LAG-0002', issuing_date: '2026-02-01', currency: 'USD', status: 'finalized', invoice_type: 'subscription',
    coupons_amount_cents: 500, credit_notes_amount_cents: 0, taxes_amount_cents: 0, total_amount_cents: 0,
    fees: [
      // As Lago's FeeSerializer writes them: DateTime#iso8601 dates and BigDecimal units.
      { lago_id: 'fee_usage', amount_cents: 2400, units: '1200.0', from_date: '2026-01-01T00:00:00+00:00', to_date: '2026-01-31T23:59:59+00:00', invoiceable: true, item: { type: 'charge', code: 'api_calls', name: 'API calls' } },
      { lago_id: 'fee_min', amount_cents: 600, units: '1', from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z', invoiceable: true, item: { type: 'commitment', code: 'minimum_commitment', name: 'Minimum commitment' } },
      // February's subscription fee, billed in advance on the same invoice: not January's.
      { lago_id: 'fee_sub', amount_cents: 4900, units: '1', from_date: '2026-02-01T00:00:00Z', to_date: '2026-02-28T23:59:59Z', invoiceable: true, item: { type: 'subscription', code: 'startup', name: 'Startup' } },
    ],
  } }),
  '/invoices/inv_draft': () => ({ invoice: { lago_id: 'inv_draft', number: 'LAG-0003', issuing_date: '2026-02-02', currency: 'USD', status: 'draft', invoice_type: 'subscription', coupons_amount_cents: 0, credit_notes_amount_cents: 0, taxes_amount_cents: 0, total_amount_cents: 0,
    fees: [{ lago_id: 'f', amount_cents: 1, units: '1', from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z', item: { type: 'charge', code: 'api_calls', name: 'API calls' } }] } }),
}, KEY);
const client = () => lagoClient(KEY, { fetch: api.fetch, allowLiveRead: true, baseUrl: 'http://localhost:3000/api/v1' });

describe('Lago reader', () => {
  it('sums the billable metric over billing periods inside the period, and says when a period only partly overlaps', async () => {
    const r = await fetchLagoUsage(client(), 'api_calls', ['acme', 'bolt', 'nobody'], JAN, { now: new Date('2026-03-10T00:00:00Z') });
    // A period that does not line up, and a customer with no subscription, are unknown: never read as zero.
    expect(r.totals).toEqual({ acme: '1200' });
    expect(r.unread).toEqual({ bolt: 'Lago\'s billing period does not line up with this run\'s period', nobody: 'no Lago subscription' });
    expect(r.warnings.join('\n')).toContain('Lago bills bolt (subscription sub_bolt) for 2026-01-15T00:00:00Z – 2026-02-14T23:59:59Z, which only partly overlaps');
    expect(r.warnings.join('\n')).toContain('nobody has no Lago subscription');
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
    expect(api.calls.find((c) => c.path.endsWith('/past_usage'))!.query.get('billable_metric_code')).toBe('api_calls');
  });

  // A closed period is read from its invoice. Between its end and that invoice Lago has its usage in neither past_usage
  // nor current_usage, and 0 made the whole month a confirmed loss (2026-12-15; every release before it).
  describe('time Lago says nothing about', () => {
    const read = (subs: object[], past: unknown[], opts: { now?: Date; dimensionKey?: string } = {}) => {
      const a = fakeApi({ ...OWN, '/subscriptions': () => ({ subscriptions: subs, meta }), '/customers/acme/past_usage': () => ({ usage_periods: past, meta }), '/customers/acme/current_usage': () => ({ customer_usage: usagePeriod('2026-02-01T00:00:00Z', '2026-02-28T23:59:59Z', '3') }) }, KEY);
      return fetchLagoUsage(lagoClient(KEY, { fetch: a.fetch, allowLiveRead: true, baseUrl: 'http://localhost:3000/api/v1' }), 'api_calls', ['acme'], JAN, { now: new Date('2026-02-01T06:00:00Z'), ...opts });
    };
    const active = { external_id: 'sub_acme', status: 'active', plan_code: 'startup' };
    const january = usagePeriod('2026-01-01T00:00:00Z', '2026-01-31T23:59:59Z', '1200');

    it('a month that has ended and is not invoiced yet is not known, with the time that is missing', async () => {
      const r = await read([active], [usagePeriod('2025-12-01T00:00:00Z', '2025-12-31T23:59:59Z', '5')]);
      expect(r.totals).toEqual({});
      expect(r.unread).toEqual({ acme: 'Lago reports no usage for 2026-01-01T00:00:00Z to 2026-02-01T00:00:00Z' });
      expect(r.warnings.join()).toContain('read from its invoice, which may not exist yet or be further back than the 24 periods Kirbege reads');
    });

    it('weekly billing: one week missing makes the month not known, never short', async () => {
      const week = (d: number) => usagePeriod(`2026-01-${String(d).padStart(2, '0')}T00:00:00Z`, `2026-01-${String(d + 6).padStart(2, '0')}T23:59:59Z`, '100');
      expect((await read([active], [week(1), week(8), week(22)])).unread.acme).toBe('Lago reports no usage for 2026-01-15T00:00:00Z to 2026-01-22T00:00:00Z, 2026-01-29T00:00:00Z to 2026-02-01T00:00:00Z');
    });

    it('a subscription that started or ended inside the period needs an answer only for the time it ran', async () => {
      const part = usagePeriod('2026-01-10T00:00:00Z', '2026-01-19T23:59:59Z', '300');
      const ran = { ...active, status: 'terminated', started_at: '2026-01-10T00:00:00Z', terminated_at: '2026-01-20T00:00:00Z' };
      const r = await read([ran], [part]);
      expect([r.totals, r.subscribed]).toEqual([{ acme: '300' }, { acme: [{ start: '2026-01-10T00:00:00Z', end: '2026-01-20T00:00:00Z' }] }]);
      expect((await read([active], [january])).subscribed).toBeUndefined();
      const before = { ...ran, started_at: '2025-11-01T00:00:00Z', terminated_at: '2025-12-20T00:00:00Z' };
      expect((await read([before], [])).unread).toEqual({ acme: 'no Lago subscription in this period' });
    });

    it('two subscriptions under one external ID (a plan change) are asked about once, and counted once', async () => {
      const r = await read([{ ...active, status: 'terminated', started_at: '2025-06-01T00:00:00Z', terminated_at: '2026-01-15T00:00:00Z' }, { ...active, started_at: '2026-01-15T00:00:00Z' }], [january]);
      expect(r.totals).toEqual({ acme: '1200' });
    });

    it('grouped by a dimension: a customer who is not known is under no value', async () => {
      const grouped = (to: string) => ({ ...usagePeriod('2026-01-01T00:00:00Z', to, '10'), charges_usage: [{ units: '10', billable_metric: { code: 'api_calls' }, grouped_usage: [{ units: '7', grouped_by: { model: 'x' } }, { units: '3', grouped_by: { model: null } }] }] });
      expect(await read([active], [grouped('2026-01-31T23:59:59Z')], { dimensionKey: 'model' })).toMatchObject({ totals: { acme: '10' }, byValue: { x: { acme: '7' } }, unread: {} });
      expect(await read([active], [grouped('2026-01-14T23:59:59Z')], { dimensionKey: 'model' })).toMatchObject({ totals: {}, byValue: { x: {} } });
    });
  });

  it('takes the period\'s fees from the invoice that carries them, by their own dates', async () => {
    const r = await fetchLagoInvoices(client(), ['acme'], JAN, [{ plan: 'startup', billableMetric: 'api_calls' }]);
    expect(r.invoices).toHaveLength(1);
    expect(r.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([
      ['usage', '1200', 2400], ['minimum', undefined, 600],
      // 5.00 off an invoice of 79.00: the part for January's 30.00. The rest is for February's fee.
      ['discount', undefined, -190],
    ]);
    expect(r.invoices[0]!.lines[0]!.period).toEqual({ start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' });
    expect(r.customerPlans).toEqual({ acme: 'startup' });
    expect(r.warnings).toEqual(['Lago invoice LAG-0003 for acme is still draft; it is not compared until it is finalized.']);
  });

  it('needs consent, refuses plain http off this machine, and never shows the key', async () => {
    expect(() => lagoClient(KEY, { fetch: api.fetch })).toThrow(/explicit consent/);
    expect(() => lagoClient(KEY, { allowLiveRead: true, baseUrl: 'http://lago.example.com/api/v1' })).toThrow(/must use https/);
    const failing = lagoClient(KEY, { allowLiveRead: true, fetch: async () => { throw new Error(`connect failed for ${KEY}`); } });
    await expect(fetchLagoUsage(failing, 'api_calls', ['acme'], JAN)).rejects.toThrow(/\[REDACTED\]/);
  });
});

// Progressive billing: an invoice each time a usage threshold is reached, then the period's own for all of the usage,
// less what those billed. Adding them up read 600 + 1,000 units as 1,600 billed for 1,000 used (AI financial review,
// 2026-12-16). Shaped from Lago's documentation; not run against a Lago with thresholds.
describe('Lago reader: progressive billing', () => {
  const inv = (id: string, type: string, units: string, amount: number, credit = 0, status = 'finalized') => ({
    lago_id: id, number: id, issuing_date: '2026-02-01', currency: 'USD', status, invoice_type: type, progressive_billing_credit_amount_cents: credit,
    coupons_amount_cents: 0, credit_notes_amount_cents: 0, taxes_amount_cents: 0, total_amount_cents: amount - credit,
    fees: [{ lago_id: `f_${id}`, amount_cents: amount, units, from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z', item: { type: 'charge', code: 'api_calls', name: 'API calls' } }],
  });
  const run = async (...all: ReturnType<typeof inv>[]) => {
    const a = fakeApi({ '/invoices': () => ({ invoices: all, meta }), ...Object.fromEntries(all.map((i) => [`/invoices/${i.lago_id}`, () => ({ invoice: i })])) }, KEY);
    const read = await fetchLagoInvoices(lagoClient(KEY, { fetch: a.fetch, allowLiveRead: true, baseUrl: 'http://localhost:3000/api/v1' }), ['acme'], JAN, [{ plan: 'p', billableMetric: 'api_calls' }]);
    const report = reconcileRevenue({
      period: JAN, aggregation: 'sum', detectedAt: '2026-02-02T00:00:00Z', plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } },
      usage: [{ id: 'e1', customer: 'acme', quantity: '1000', timestamp: '2026-01-10T00:00:00Z' }], providerTotals: { acme: '1000' }, invoices: read.invoices, invoicesHeldBack: read.heldBack,
    });
    return { read, found: report.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]) };
  };
  const final = (credit: number, status?: string) => inv('LAG-3', 'subscription', '1000.0', 10000, credit, status);

  it('600 units billed ahead, then the month less 60.00: 1,000 units billed once, no finding', async () => {
    const r = await run(inv('LAG-1', 'progressive_billing', '600.0', 6000), final(6000));
    expect(r.read.invoices.map((i) => i.id)).toEqual(['LAG-3']);
    expect(r.read.heldBack).toEqual({});
    expect(r.found).toEqual([]);
  });

  it('two thresholds: the second takes off the first, and the month takes off both', async () => {
    const r = await run(inv('LAG-1', 'progressive_billing', '300.0', 3000), inv('LAG-2', 'progressive_billing', '600.0', 6000, 3000), final(6000));
    expect([r.read.heldBack, r.found]).toEqual([{}, []]);
  });

  it('the month short by 100 units is still found beside a progressive invoice', async () => {
    const r = await run(inv('LAG-1', 'progressive_billing', '600.0', 6000), inv('LAG-3', 'subscription', '900.0', 9000, 6000));
    expect(r.found).toEqual([['confirmed', 'invoice_quantity', 1000]]);
  });

  it('nothing is confirmed while the month\'s own invoice is missing, not final, or takes off another amount', async () => {
    const ahead = inv('LAG-1', 'progressive_billing', '600.0', 6000);
    for (const [others, says] of [[[], 'no invoice read takes that off yet'], [[final(6000, 'draft')], 'no invoice read takes that off yet'], [[final(5000)], 'takes off another amount than they billed']] as const) {
      const r = await run(ahead, ...others);
      expect(r.read.invoices).toEqual([]);
      expect(r.read.heldBack.acme).toBeDefined();
      expect(r.read.warnings.join('\n')).toContain(says);
      expect(r.found.filter(([confidence]) => confidence === 'confirmed')).toEqual([]);
    }
  });

  it('a progressive invoice that failed to generate billed nothing ahead: said, and held back', async () => {
    const r = await run(inv('LAG-1', 'progressive_billing', '600.0', 6000, 0, 'failed'), final(0));
    expect(r.read.heldBack.acme).toBe('invoice LAG-1 is failed');
    expect(r.read.warnings.join('\n')).not.toContain('billed acme for part');
    expect(r.found).toEqual([]);
  });

  it('one usage period listed twice in past_usage, each from an invoice for all of it: not known, never the two added up', async () => {
    const a = fakeApi({ ...OWN, '/subscriptions': () => ({ subscriptions: [{ external_id: 'sub_acme', status: 'active', plan_code: 'startup' }], meta }), '/customers/acme/past_usage': () => ({ usage_periods: [usagePeriod('2026-01-01T00:00:00Z', '2026-01-31T23:59:59Z', '1000'), usagePeriod('2026-01-01T00:00:00Z', '2026-01-31T23:59:59Z', '600')], meta }) }, KEY);
    const r = await fetchLagoUsage(lagoClient(KEY, { fetch: a.fetch, allowLiveRead: true, baseUrl: 'http://localhost:3000/api/v1' }), 'api_calls', ['acme'], JAN, { now: new Date('2026-03-10T00:00:00Z') });
    expect(r.totals).toEqual({});
    expect(r.unread).toEqual({ acme: 'Lago lists the same usage period more than once' });
  });
});

// past_usage has an entry for every invoice with usage dates, each carrying the dates of the whole period. A progressive
// invoice's entry was read as the month's count (40.00 confirmed not billed, wrongly), and added to the open period's
// (AI financial review, 2026-12-16). The invoice says what it is, as read in Lago v1.57.0's source.
describe('Lago: which invoice a past usage entry comes from', () => {
  const january = (units: string, invoice: string | null) => usagePeriod('2026-01-01T00:00:00Z', '2026-01-31T23:59:59Z', units, invoice);
  const AHEAD = madeFor('inv_ahead', 'progressive_billing', 'progressive_billing');
  const EVENT = madeFor('inv_event', 'in_advance_charge');
  const read = async (past: unknown[], now: string, current?: unknown) => {
    const a = fakeApi({ ...OWN, ...AHEAD, ...EVENT, '/subscriptions': () => ({ subscriptions: [{ external_id: 'sub_acme', status: 'active', plan_code: 'startup' }], meta }), '/customers/acme/past_usage': () => ({ usage_periods: past, meta }), '/customers/acme/current_usage': () => ({ customer_usage: current ?? usagePeriod('2026-02-01T00:00:00Z', '2026-02-28T23:59:59Z', '3') }) }, KEY);
    return fetchLagoUsage(lagoClient(KEY, { fetch: a.fetch, allowLiveRead: true, baseUrl: 'http://localhost:3000/api/v1' }), 'api_calls', ['acme'], JAN, { now: new Date(now) });
  };
  const DURING = '2026-01-20T00:00:00Z';
  const JUST_AFTER = '2026-02-01T06:00:00Z';
  const LATER = '2026-02-03T00:00:00Z';

  it('600 units billed ahead, and the month\'s own invoice not made yet: not known, never 600', async () => {
    const r = await read([january('600', 'inv_ahead')], JUST_AFTER);
    expect(r.totals).toEqual({});
    expect(r.unread).toEqual({ acme: 'Lago reports no usage for 2026-01-01T00:00:00Z to 2026-02-01T00:00:00Z' });
  });

  it('600 billed ahead of a month still open at 1,000: 1,000, never 1,600', async () => {
    const r = await read([january('600', 'inv_ahead')], DURING, january('1000', null));
    expect([r.totals, r.unread]).toEqual([{ acme: '1000' }, {}]);
  });

  it('the month\'s own invoice bills all 1,000: that one is read, in either order', async () => {
    for (const past of [[january('600', 'inv_ahead'), january('1000', 'inv_own')], [january('1000', 'inv_own'), january('300', 'inv_ahead'), january('600', 'inv_ahead')]]) {
      const r = await read(past, LATER);
      expect([r.totals, r.unread]).toEqual([{ acme: '1000' }, {}]);
    }
  });

  it('usage billed in advance is on an invoice for each event: not known once the month has ended, whole while it is open', async () => {
    const events = [january('1', 'inv_event'), january('2', 'inv_event')];
    const ended = await read([...events, { ...january('0', 'inv_own'), charges_usage: [] }], LATER);
    expect([ended.totals, ended.unread]).toEqual([{}, { acme: 'Lago bills this usage in advance, event by event' }]);
    expect(ended.warnings.filter((w) => w.includes('in advance, on an invoice for each event'))).toHaveLength(1);
    const open = await read(events, DURING, january('3', null));
    expect([open.totals, open.unread]).toEqual([{ acme: '3' }, {}]);
  });

  it('another metric\'s events billed in advance say nothing about this one', async () => {
    const other = { ...january('0', 'inv_event'), charges_usage: [charge('storage', '7', 0)] };
    const r = await read([other, january('1000', 'inv_own'), other], LATER);
    expect([r.totals, r.unread]).toEqual([{ acme: '1000' }, {}]);
  });

  it('an invoice Lago does not show, or does not name: not known', async () => {
    for (const invoice of ['inv_closed', null]) {
      const r = await read([january('0', invoice)], LATER);
      expect([r.totals, r.unread]).toEqual([{}, { acme: 'Lago does not show the invoice their usage was read from' }]);
    }
  });
});

describe('Lago reader: which usage it read', () => {
  // Shaped like a real Lago v1.57.0 response (captured 2026-12-01): units "1000.0", end …T23:59:59Z.
  const DEC = { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z' };
  const live = fakeApi({
    '/subscriptions': () => ({ subscriptions: [{ external_id: 'cora', status: 'active', plan_code: 'tokens' }], meta }),
    '/customers/cora/past_usage': () => ({ usage_periods: [], meta }),
    '/customers/cora/current_usage': () => ({ customer_usage: { ...usagePeriod('2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z', '1000.0'), charges_usage: [charge('litellm_tokens', '1000.0', 100)] } }),
  }, KEY);

  it('says when it read the open period live, not invoiced periods', async () => {
    const c = lagoClient(KEY, { fetch: live.fetch, allowLiveRead: true, baseUrl: 'http://localhost:3300/api/v1' });
    const r = await fetchLagoUsage(c, 'litellm_tokens', ['cora'], DEC, { now: new Date('2026-12-01T15:00:00Z') });
    expect(r.totals).toEqual({ cora: '1000' });
    expect(r.note).toBe('the open period as Lago counts it now');
  });

  it('says when it read closed periods, as Lago invoiced them', async () => {
    const r = await fetchLagoUsage(client(), 'api_calls', ['acme'], JAN, { now: new Date('2026-03-10T00:00:00Z') });
    expect(r.note).toBe('closed periods as Lago invoiced them');
  });
});
