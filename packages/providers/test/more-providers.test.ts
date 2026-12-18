import { describe, expect, it } from 'vitest';
import { buildCorrections, parseLedger } from '@kirbege/core';
import {
  chargebeeClient, fetchChargebeeInvoices, fetchChargebeeUsage, fetchOpenMeterInvoices, fetchOpenMeterUsage, fetchOrbInvoices, fetchPolarInvoices, fetchPolarUsage,
  openmeterClient, orbClient, polarClient, POLAR_SANDBOX, type FetchLike,
} from '../src/index.js';
import { reconcileRevenue } from '../../core/test/known.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };

/** A fake API that records requests and checks the Authorization header. */
function api(routes: Record<string, (q: URLSearchParams) => unknown>, auth: string) {
  const calls: { method: string; path: string; query: URLSearchParams; auth?: string }[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, query: u.searchParams, auth: init.headers.Authorization });
    if (init.headers.Authorization !== auth) return { status: 401, text: async () => '{"message":"unauthorized"}' };
    const r = Object.keys(routes).find((k) => new RegExp(`^${k}$`).test(u.pathname));
    return r ? { status: 200, text: async () => JSON.stringify(routes[r]!(u.searchParams)) } : { status: 404, text: async () => '{"message":"not found"}' };
  };
  return { fetch, calls };
}

describe('OpenMeter reader', () => {
  const om = api({
    '/api/v1/meters/tokens': () => ({ slug: 'tokens', aggregation: 'SUM' }),
    '/api/v1/meters/tokens/query': () => ({ data: [
      { value: 1500.25, windowStart: '2026-01-02T00:00:00Z', windowEnd: '2026-01-03T00:00:00Z', subject: 'acme', groupBy: { model: 'small' } },
      { value: 500, windowStart: '2026-01-31T00:00:00Z', windowEnd: '2026-02-01T00:00:00Z', subject: 'acme', groupBy: { model: 'large' } },
      { value: 99, windowStart: '2026-02-01T00:00:00Z', windowEnd: '2026-02-02T00:00:00Z', subject: 'acme', groupBy: {} }, // the inclusive `to`
    ] }),
    '/api/v1/customers': (q) => ({ items: q.get('key') === 'acme' ? [{ id: '01HCUST', key: 'acme' }] : [] }),
    '/api/v1/billing/invoices': () => ({ totalCount: 1, page: 1, pageSize: 100, items: [{ id: '01HINV', number: 'OM-1', currency: 'USD', status: 'issued', lines: [
      { id: 'l1', name: 'Tokens', type: 'usage_based', featureKey: 'tokens', meteredQuantity: '2000.25', quantity: '2000.25', totals: { amount: '40.01', discountsTotal: '5' }, period: { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' },
        // As OpenMeter's rating writes it: a commitment's money is in chargesTotal, its amount is zero.
        children: [{ id: 'c1', name: 'Minimum spend', category: 'commitment', totals: { amount: '0', chargesTotal: '9.99' } }, { id: 'c2', name: 'Tier 1', category: 'regular', totals: { amount: '40.01' } }] },
    ] }] }),
  }, 'Bearer om_key');
  const client = () => openmeterClient('om_key', { fetch: om.fetch, allowLiveRead: true });

  it('sums whole UTC days inside the period, per subject and per dimension value', async () => {
    const r = await fetchOpenMeterUsage(client(), 'tokens', ['acme', 'ghost'], JAN, { dimensionKey: 'model' });
    // A subject with no row is unknown (unused, or not a subject): never read as zero.
    expect(r.totals).toEqual({ acme: '2000.25' });
    expect(r.unread).toEqual({ ghost: 'OpenMeter returned no usage for this subject' });
    expect(r.byValue).toEqual({ small: { acme: '1500.25' }, large: { acme: '500' } });
    const q = om.calls.find((c) => c.path.endsWith('/query'))!.query;
    expect([q.get('windowSize'), q.getAll('groupBy'), q.getAll('subject')]).toEqual(['DAY', ['subject', 'model'], ['acme', 'ghost']]);
  });

  it('reads usage-based lines with their metered quantity, discounts and commitment top-ups', async () => {
    const r = await fetchOpenMeterInvoices(client(), ['acme', 'ghost'], JAN, [{ plan: 'pro', meter: 'tokens' }]);
    expect(r.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([['usage', '2000.25', 4001], ['minimum', undefined, 999], ['discount', undefined, -500]]);
    expect(r.warnings).toEqual(['OpenMeter has no customer with key "ghost"; their invoices could not be read.']);
  });
});

describe('Polar reader', () => {
  const polar = api({
    '/v1/meters/m1': () => ({ id: 'm1', aggregation: { func: 'sum', property: 'tokens' } }),
    '/v1/meters/m1/quantities': (q) => ({ total: 0, quantities: q.get('external_customer_id') === 'acme' ? [{ timestamp: '2026-01-05T00:00:00Z', quantity: 700 }, { timestamp: '2026-01-06T00:00:00Z', quantity: 300.5 }, { timestamp: '2026-02-01T00:00:00Z', quantity: 9 }] : [] }),
    '/v1/orders/': () => ({ pagination: { total_count: 1, max_page: 1 }, items: [{ id: 'o1', status: 'paid', product_id: 'prod_1', currency: 'usd', invoice_number: 'POL-1', billing_reason: 'subscription_cycle', discount_amount: 0, subtotal_amount: 0, items: [
      { id: 'i1', label: 'Tokens (metered)', amount: 1500, proration: false, product_price_id: 'price_metered', start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-02-01T00:00:00Z' },
      { id: 'i2', label: 'Pro plan', amount: 2900, proration: false, product_price_id: 'price_base', start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-02-01T00:00:00Z' },
    ] }] }),
    '/v1/products/prod_1': () => ({ id: 'prod_1', prices: [{ id: 'price_metered', amount_type: 'metered_unit', meter_id: 'm1' }, { id: 'price_base', amount_type: 'fixed' }] }),
  }, 'Bearer polar_oat');

  it('needs no consent for the sandbox, and does for production', () => {
    expect(polarClient('polar_oat', { baseUrl: POLAR_SANDBOX }).mode).toBe('test');
    expect(() => polarClient('polar_oat')).toThrow(/explicit consent/);
  });

  it('prices order items without quantities at what the meter counted', async () => {
    const c = polarClient('polar_oat', { baseUrl: POLAR_SANDBOX, fetch: polar.fetch });
    const usage = await fetchPolarUsage(c, 'm1', ['acme'], JAN);
    expect(usage.totals).toEqual({ acme: '1000.5' });
    const inv = await fetchPolarInvoices(c, ['acme'], JAN, [{ plan: 'pro', meter: 'm1', price: 'price_metered' }]);
    expect(inv.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([['usage', undefined, 1500], ['base_fee', undefined, 2900]]);
    // The plan charges 2¢ per token: 1,000.5 tokens are 20.01, the order charges 15.00.
    const r = reconcileRevenue({
      period: JAN, aggregation: 'sum', usage: parseLedger('customer,quantity\nacme,1000.5', 'l'), usageSource: 'l',
      plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.02' } } },
      providerTotals: usage.totals, providerSource: 'Polar', invoices: inv.invoices, invoicesSource: 'Polar orders',
    });
    expect(r.discrepancies.map((d) => [d.category, d.confidence, d.impact.amount])).toEqual([['pricing', 'confirmed', '5.01']]);
    expect(r.discrepancies[0]!.impact.method).toContain('what the provider counted (1000.5; the invoice shows no quantity)');
    expect(r.notChecked.join(' ')).toContain('the invoices show usage amounts without quantities');
  });
});

/** The item price the tests link, whose item counts the sum of its usage records. */
const CB_ITEM = {
  '/api/v2/item_prices/tokens-USD': () => ({ item_price: { id: 'tokens-USD', item_id: 'tokens' } }),
  '/api/v2/items/tokens': () => ({ item: { id: 'tokens', metered: true, usage_calculation: 'sum_of_usages' } }),
};

describe('Chargebee reader', () => {
  const basic = `Basic ${Buffer.from('cb_key:').toString('base64')}`;
  const cb = api({
    ...CB_ITEM,
    '/api/v2/subscriptions': () => ({ list: [{ subscription: { id: 'sub_1', status: 'active' } }] }),
    '/api/v2/usages': (q) => q.get('offset') === 'p2'
      ? { list: [{ usage: { quantity: '0.5', item_price_id: 'tokens-USD' } }] }
      : { list: [{ usage: { quantity: '1200', item_price_id: 'tokens-USD' } }], next_offset: 'p2' },
    '/api/v2/invoices': () => ({ list: [{ invoice: { id: 'cb_inv_1', status: 'paid', currency_code: 'USD', line_items: [
      { id: 'li1', date_from: 1767225600, date_to: 1769903999, quantity_in_decimal: '1200.5', amount: 2401, metered: true, entity_type: 'addon_item_price', entity_id: 'tokens-USD', discount_amount: 100 },
      { id: 'li2', date_from: 1767225600, date_to: 1769904000, quantity: 1, amount: 4900, entity_type: 'plan_item_price', entity_id: 'pro-USD-monthly' },
    ] } }] }),
  }, basic);

  it('treats a -test site as test data and any other site as live', () => {
    expect(chargebeeClient('cb_key', 'acme-test').mode).toBe('test');
    expect(() => chargebeeClient('cb_key', 'acme')).toThrow(/explicit consent/);
    expect(() => chargebeeClient('cb_key', undefined)).toThrow(/CHARGEBEE_SITE/);
  });

  it('sums metered usage across pages and reads metered lines with Basic auth', async () => {
    const c = chargebeeClient('cb_key', 'acme-test', { fetch: cb.fetch });
    expect((await fetchChargebeeUsage(c, 'tokens-USD', ['acme'], JAN)).totals).toEqual({ acme: '1200.5' });
    const u = cb.calls.find((x) => x.path === '/api/v2/usages')!.query;
    expect(u.get('usage_date[between]')).toBe('[1767225600,1769903999]');
    const r = await fetchChargebeeInvoices(c, ['acme'], JAN, [{ plan: 'pro', itemPrice: 'tokens-USD' }]);
    expect(r.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([['usage', '1200.5', 2401], ['discount', undefined, -100], ['base_fee', '1', 4900]]);
    expect(r.invoices[0]!.lines[0]!.period).toEqual({ start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' });
    expect(cb.calls.every((x) => x.method === 'GET' && x.auth === basic)).toBe(true);
  });
});

// Prepaid credit pays for usage after the usage's own discounts: one off the fee is told apart.
describe('a discount says whether it is off the usage or off the fee', () => {
  it.each([
    ['Orb', async () => fetchOrbInvoices(orbClient('k', { allowLiveRead: true, fetch: api({ '/v1/invoices': () => ({ data: [{ id: 'i', invoice_number: 'O-1', currency: 'USD', status: 'paid', invoice_source: 'subscription', line_items:
      [['usage_price', 'bm'], ['fixed_price', null]].map(([type, metric], i) => ({ id: `l${i}`, name: `l${i}`, quantity: 1, subtotal: '10.00', start_date: JAN.start, end_date: JAN.end, grouping: null, adjustments: [{ adjustment_type: 'amount_discount', amount: '1.00' }], price: { id: 'p', price_type: type, billable_metric: metric ? { id: metric } : null } })) }],
    pagination_metadata: { has_more: false, next_cursor: null } }) }, 'Bearer k').fetch }), ['acme'], JAN, [{ plan: 'pro', billableMetric: 'bm' }])],
    ['OpenMeter', async () => fetchOpenMeterInvoices(openmeterClient('k', { allowLiveRead: true, fetch: api({ '/api/v1/customers': () => ({ items: [{ id: 'c', key: 'acme' }] }), '/api/v1/billing/invoices': () => ({ totalCount: 1, page: 1, pageSize: 100, items: [{ id: 'i', number: 'OM', currency: 'USD', status: 'paid', lines:
      [{ type: 'usage_based', featureKey: 'tokens', meteredQuantity: '1' }, { type: 'flat_fee' }].map((l, i) => ({ id: `l${i}`, name: `l${i}`, ...l, totals: { amount: '10.00', discountsTotal: '1.00' }, period: { from: JAN.start, to: JAN.end } })) }] }) }, 'Bearer k').fetch }), ['acme'], JAN, [{ plan: 'pro', meter: 'tokens' }])],
    ['Chargebee', async () => fetchChargebeeInvoices(chargebeeClient('k', 'acme-test', { fetch: api({ '/api/v2/invoices': () => ({ list: [{ invoice: { id: 'i', status: 'paid', currency_code: 'USD', line_items:
      [{ metered: true, entity_type: 'addon_item_price', entity_id: 'tokens-USD', quantity_in_decimal: '1' }, { entity_type: 'plan_item_price', entity_id: 'pro', quantity: 1 }].map((l, i) => ({ id: `l${i}`, date_from: 1767225600, date_to: 1769903999, amount: 1000, discount_amount: 100, ...l })) } }] }) }, `Basic ${Buffer.from('k:').toString('base64')}`).fetch }), ['acme'], JAN, [{ plan: 'pro', itemPrice: 'tokens-USD' }])],
  ] as const)('%s', async (_name, read) => {
    const lines = (await read()).invoices[0]!.lines;
    expect(lines.map((l) => [l.kind, l.amountMinor, l.discountOn])).toEqual([['usage', 1000, undefined], ['discount', -100, 'usage'], ['base_fee', 1000, undefined], ['discount', -100, 'other']]);
  });
});

// Chargebee's specification: discount_amount is "Total discounts for this line", the item-level discount in it.
describe('Chargebee reader: discounts', () => {
  it('a line whose discount is an item-level one is discounted once', async () => {
    const cb = api({ '/api/v2/invoices': () => ({ list: [{ invoice: { id: 'cb_inv', status: 'paid', currency_code: 'USD', line_items: [
      { id: 'li1', date_from: 1767225600, date_to: 1769903999, quantity_in_decimal: '1200', amount: 2400, metered: true, entity_type: 'addon_item_price', entity_id: 'tokens-USD', discount_amount: 240, item_level_discount_amount: 240 },
      { id: 'li2', date_from: 1767225600, date_to: 1769903999, quantity_in_decimal: '10', amount: 1000, metered: true, entity_type: 'addon_item_price', entity_id: 'tokens-USD', discount_amount: 300, item_level_discount_amount: 100 },
    ] } }] }) }, `Basic ${Buffer.from('cb_key:').toString('base64')}`);
    const r = await fetchChargebeeInvoices(chargebeeClient('cb_key', 'acme-test', { fetch: cb.fetch }), ['acme'], JAN, [{ plan: 'pro', itemPrice: 'tokens-USD' }]);
    expect(r.invoices[0]!.lines.filter((l) => l.kind === 'discount').map((l) => l.amountMinor)).toEqual([-240, -300]);
    expect(r.invoices[0]!.totalMinor).toBe(3400 - 540);
  });
});

describe('Chargebee reader: what it does not compare', () => {
  const basic = `Basic ${Buffer.from('cb_key:').toString('base64')}`;
  const line = (id: string, from: number, to: number, amount: number) => ({ id, date_from: from, date_to: to, quantity_in_decimal: '10', amount, metered: true, entity_type: 'addon_item_price', entity_id: 'tokens-USD' });
  const JAN_S = 1767225600;
  const FEB_S = 1769904000;
  const cb = api({
    ...CB_ITEM,
    '/api/v2/subscriptions': (q) => ({ list: q.get('customer_id[is]') === 'ghost' ? [] : [{ subscription: { id: 'sub_1', status: 'active' } }] }),
    '/api/v2/usages': () => ({ list: [{ usage: { quantity: '10', item_price_id: 'tokens-USD' } }, { usage: { quantity: '99', item_price_id: 'other-USD' } }] }),
    '/api/v2/invoices': () => ({ list: [
      { invoice: { id: 'cb_void', status: 'voided', currency_code: 'USD', line_items: [line('v1', JAN_S, FEB_S - 1, 100)] } },
      { invoice: { id: 'cb_pending', status: 'pending', currency_code: 'USD', line_items: [line('p1', JAN_S, FEB_S - 1, 100)] } },
      // December's line on a January invoice: outside the period, so the invoice is not this period's.
      { invoice: { id: 'cb_dec', status: 'paid', currency_code: 'USD', line_items: [line('d1', JAN_S - 31 * 86_400, JAN_S - 1, 100)] } },
      { invoice: { id: 'cb_jan', status: 'paid', currency_code: 'USD', line_items: [line('j1', JAN_S, FEB_S - 1, 100), line('feb', FEB_S, FEB_S + 86_400, 5)] } },
    ] }),
  }, basic);
  const c = () => chargebeeClient('cb_key', 'acme-test', { fetch: cb.fetch });

  it('a customer with no subscription is unknown, never zero; other item prices are not summed', async () => {
    const r = await fetchChargebeeUsage(c(), 'tokens-USD', ['acme', 'ghost'], JAN);
    expect(r.totals).toEqual({ acme: '10' });
    expect(r.unread).toEqual({ ghost: 'no Chargebee subscription' });
    expect(r.warnings).toEqual([expect.stringContaining('ghost has no Chargebee subscription')]);
  });

  it('skips voided invoices, holds back pending ones, and keeps only lines inside the period', async () => {
    const r = await fetchChargebeeInvoices(c(), ['acme'], JAN, [{ plan: 'pro', itemPrice: 'tokens-USD' }]);
    expect(r.invoices.map((i) => [i.id, i.lines.map((l) => l.id)])).toEqual([['cb_jan', ['j1']]]);
    expect(r.warnings).toEqual(['Chargebee invoice cb_pending for acme is still pending; it is not compared until it is closed.']);
    expect(r.customerPlans).toEqual({ acme: 'pro' });
  });
});

describe('Polar reader: what it does not compare', () => {
  const order = (id: string, status: string, priceId = 'price_metered') => ({ id, status, currency: 'usd', invoice_number: null, billing_reason: 'subscription_cycle', discount_amount: id === 'o_paid2' ? 100 : 0, subtotal_amount: 0, items: [
    { id: `${id}_i`, label: 'Tokens', amount: 500, proration: false, product_price_id: priceId, start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-02-01T00:00:00Z' },
  ] });
  const pagesRead: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (init.headers.Authorization !== 'Bearer polar_oat') return { status: 401, text: async () => '{}' };
    if (u.pathname === '/v1/meters/m1') return { status: 200, text: async () => JSON.stringify({ id: 'm1', aggregation: { func: 'count' } }) };
    if (u.pathname === '/v1/meters/m1/quantities') {
      return u.searchParams.get('external_customer_id') === 'ghost'
        ? { status: 404, text: async () => JSON.stringify({ error: 'ResourceNotFound', detail: 'Not found' }) }
        : { status: 200, text: async () => JSON.stringify({ quantities: [{ timestamp: '2026-01-02T00:00:00Z', quantity: 7 }] }) };
    }
    if (u.pathname === '/v1/orders/') {
      const page = u.searchParams.get('page')!;
      pagesRead.push(page);
      const items = page === '1' ? [order('o_void', 'void'), order('o_draft', 'draft')] : [order('o_paid2', 'paid')];
      return { status: 200, text: async () => JSON.stringify({ items, pagination: { total_count: 3, max_page: 2 } }) };
    }
    return { status: 404, text: async () => '{}' };
  };
  const c = () => polarClient('polar_oat', { baseUrl: POLAR_SANDBOX, fetch });

  it('a customer Polar does not know is unknown, never zero', async () => {
    const r = await fetchPolarUsage(c(), 'm1', ['acme', 'ghost'], JAN);
    expect(r.totals).toEqual({ acme: '7' });
    expect(r.unread).toEqual({ ghost: 'no such Polar customer' });
  });

  it('reads every page of orders, skips void ones, holds back drafts, and takes order-wide discounts', async () => {
    const r = await fetchPolarInvoices(c(), ['acme'], JAN, [{ plan: 'pro', meter: 'm1', price: 'price_metered' }]);
    expect(pagesRead).toEqual(['1', '2']);
    expect(r.invoices.map((i) => [i.id, i.lines.map((l) => [l.kind, l.amountMinor])])).toEqual([['o_paid2', [['usage', 500], ['discount', -100]]]]);
    expect(r.warnings).toEqual(['Polar order o_draft for acme is still a draft; it is not compared.']);
  });

  it('warns when no plan names its metered price: an item whose price cannot be read may be usage, and is never read as a base fee', async () => {
    const r = await fetchPolarInvoices(c(), ['acme'], JAN, [{ plan: 'pro', meter: 'm1' }]);
    expect(r.warnings[0]).toContain('No Polar plan names its metered price');
    expect(r.invoices[0]!.lines.map((l) => [l.kind, l.unmatchedUsage])).toEqual([['other', 'unknown'], ['discount', undefined]]);
  });
});

describe('OpenMeter reader: what it does not compare', () => {
  const inv = (id: string, status: string) => ({ id, number: id, currency: 'USD', status, lines: [
    { id: `${id}_l`, name: 'Tokens', type: 'usage_based', featureKey: 'tokens', meteredQuantity: '5', totals: { amount: '0.05' }, period: { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' } },
  ] });
  const invoicePages: string[] = [];
  const om = api({
    // The 15 January day is whole; 31 January to 1 February (a period ending mid-day) is not.
    '/api/v1/meters/tokens': () => ({ slug: 'tokens', aggregation: 'SUM' }),
    '/api/v1/meters/tokens/query': () => ({ data: [
      { value: 3, windowStart: '2026-01-15T00:00:00Z', windowEnd: '2026-01-16T00:00:00Z', subject: 'acme', groupBy: {} },
      { value: 4, windowStart: '2026-01-31T00:00:00Z', windowEnd: '2026-02-01T00:00:00Z', subject: 'bolt', groupBy: {} },
    ] }),
    '/api/v1/customers': (q) => ({ items: [{ id: `c_${q.get('key')}`, key: q.get('key') }] }),
    '/api/v1/billing/invoices': (q) => {
      invoicePages.push(q.get('page')!);
      return q.get('page') === '1'
        ? { totalCount: 3, page: 1, pageSize: 2, items: [inv('OM-void', 'voided'), inv('OM-draft', 'draft')] }
        : { totalCount: 3, page: 2, pageSize: 2, items: [inv('OM-1', 'issued')] };
    },
  }, 'Bearer om_key');
  const c = () => openmeterClient('om_key', { fetch: om.fetch, allowLiveRead: true });

  it('a day only partly inside the period makes that customer unknown, not short', async () => {
    const r = await fetchOpenMeterUsage(c(), 'tokens', ['acme', 'bolt'], { start: '2026-01-01T00:00:00Z', end: '2026-01-31T12:00:00Z' });
    expect(r.totals).toEqual({ acme: '3' });
    expect(r.unread.bolt).toContain('whole UTC days');
  });

  it('reads every page of invoices, skips voided ones and holds back drafts', async () => {
    const r = await fetchOpenMeterInvoices(c(), ['acme'], JAN, [{ plan: 'pro', meter: 'tokens' }]);
    expect(invoicePages).toEqual(['1', '2']);
    expect(r.invoices.map((i) => i.id)).toEqual(['OM-1']);
    expect(r.warnings).toEqual(['OpenMeter invoice OM-draft for acme is still draft; it is not compared until it is issued.']);
  });
});

describe('OpenMeter reader: whose invoices', () => {
  // OpenMeter's API specification (read 2026-12-16): "Filter customers by key. Case-insensitive partial match."
  const read = async (key: string, customers: { id: string; key?: string }[]) => {
    const asked: string[] = [];
    const om = api({
      '/api/v1/customers': (q) => {
        const hits = customers.filter((c) => (c.key ?? '').toLowerCase().includes(q.get('key')!.toLowerCase()) || c.key === undefined);
        const size = Number(q.get('pageSize'));
        return { totalCount: hits.length, page: Number(q.get('page')), pageSize: size, items: hits.slice((Number(q.get('page')) - 1) * size, Number(q.get('page')) * size) };
      },
      '/api/v1/billing/invoices': (q) => { asked.push(q.get('customers')!); return { totalCount: 0, page: 1, pageSize: 100, items: [] }; },
    }, 'Bearer om_key');
    const r = await fetchOpenMeterInvoices(openmeterClient('om_key', { fetch: om.fetch, allowLiveRead: true }), [key], JAN, [{ plan: 'pro', meter: 'tokens' }]);
    return { asked, held: r.heldBack[key] };
  };
  it('are read only for the customer with exactly this key, never for the one other it matches in part', async () => {
    for (const other of [{ id: '01H10', key: 'cus_10' }, { id: '01HUP', key: 'CUS_1' }, { id: '01HNO' }]) {
      expect(await read('cus_1', [other]), other.key).toEqual({ asked: [], held: 'OpenMeter has no customer with this key, so no invoice of theirs was read' });
    }
    // The one asked for comes after a full page of others.
    const many = [...Array.from({ length: 130 }, (_, i) => ({ id: `01H${i}`, key: `cus_1${i}` })), { id: '01HME', key: 'cus_1' }];
    expect((await read('cus_1', many)).asked).toEqual(['01HME']);
  });
});

describe('OpenMeter reader: manual lines', () => {
  it('reads a manual flat-fee line as a one-off charge, not the plan\'s base fee; subscription lines keep their kind', async () => {
    const om = api({
      '/api/v1/customers': () => ({ items: [{ id: '01HCUST', key: 'acme' }] }),
      '/api/v1/billing/invoices': () => ({ totalCount: 1, page: 1, pageSize: 100, items: [{ id: '01HINV', number: 'OM-2', currency: 'USD', status: 'paid', lines: [
        { id: 'l1', name: 'Tokens', type: 'usage_based', featureKey: 'tokens', meteredQuantity: '10', totals: { amount: '1.00' }, period: { from: JAN.start, to: JAN.end }, managedBy: 'subscription' },
        { id: 'l2', name: 'Platform fee', type: 'flat_fee', totals: { amount: '49.00' }, period: { from: JAN.start, to: JAN.end }, managedBy: 'subscription' },
        { id: 'l3', name: 'Priority support', type: 'flat_fee', totals: { amount: '25.00' }, period: { from: JAN.start, to: JAN.end }, managedBy: 'manual' },
        { id: 'l4', name: 'Older line', type: 'flat_fee', totals: { amount: '1.00' }, period: { from: JAN.start, to: JAN.end } },
      ] }] }),
    }, 'Bearer om_key');
    const r = await fetchOpenMeterInvoices(openmeterClient('om_key', { fetch: om.fetch, allowLiveRead: true }), ['acme'], JAN, [{ plan: 'pro', meter: 'tokens' }]);
    expect(r.invoices[0]!.lines.map((l) => [l.id, l.kind, l.origin])).toEqual([['l1', 'usage', 'subscription'], ['l2', 'base_fee', 'subscription'], ['l3', 'other', 'one_off'], ['l4', 'base_fee', undefined]]);
  });
});

/** The same three customers on a meter of each kind: what the provider's own aggregation says of the period, beside its days. */
describe('a meter whose days do not add up to the period (2026-12-16 review)', () => {
  const days = [['2026-01-05T00:00:00Z', 40], ['2026-01-06T00:00:00Z', 70], ['2026-01-20T00:00:00Z', 70]] as const;
  const dayAfter = (t: string) => new Date(Date.parse(t) + 86_400_000).toISOString();

  const openmeter = (aggregation: string | undefined, whole: number) => api({
    '/api/v1/meters/m': () => ({ slug: 'm', ...(aggregation ? { aggregation } : {}) }),
    '/api/v1/meters/m/query': (q) => {
      const by = q.getAll('groupBy').includes('region');
      if (q.get('windowSize') === 'DAY') return { data: days.map(([windowStart, value]) => ({ value, windowStart, windowEnd: dayAfter(windowStart), subject: 'acme', groupBy: by ? { region: 'eu' } : {} })) };
      // As OpenMeter writes it without windows: from the first event's minute to the last one's.
      const row = (value: number, groupBy: object) => ({ value, windowStart: '2026-01-05T10:00:00Z', windowEnd: '2026-01-20T09:01:00Z', subject: 'acme', groupBy });
      return { data: by ? [row(whole, { region: 'eu' }), row(whole - 10, { region: 'us' })] : [row(whole, {})] };
    },
  }, 'Bearer om_key');
  const om = (a: ReturnType<typeof api>) => openmeterClient('om_key', { fetch: a.fetch, allowLiveRead: true });

  it.each([['MAX', 70], ['MIN', 40], ['LATEST', 70], ['AVG', 60], ['UNIQUE_COUNT', 90], [undefined, 70]])('OpenMeter %s: one figure for the period', async (aggregation, whole) => {
    const a = openmeter(aggregation, whole);
    expect((await fetchOpenMeterUsage(om(a), 'm', ['acme', 'ghost'], JAN))).toMatchObject({ totals: { acme: String(whole) }, unread: { ghost: 'OpenMeter returned no usage for this subject' } });
    const q = a.calls.find((c) => c.path.endsWith('/query'))!.query;
    expect([q.get('windowSize'), q.get('from'), q.get('to')]).toEqual([null, JAN.start, JAN.end]);
  });

  it.each(['SUM', 'COUNT'])('OpenMeter %s: its days', async (aggregation) => {
    expect((await fetchOpenMeterUsage(om(openmeter(aggregation, 1)), 'm', ['acme'], JAN)).totals).toEqual({ acme: '180' });
  });

  it('OpenMeter by a dimension: each value\'s own figure, and the customer\'s is not their sum', async () => {
    const r = await fetchOpenMeterUsage(om(openmeter('MAX', 70)), 'm', ['acme'], JAN, { dimensionKey: 'region' });
    expect([r.totals, r.byValue]).toEqual([{ acme: '70' }, { eu: { acme: '70' }, us: { acme: '60' } }]);
  });

  const polar = (func: string | undefined, total: number | undefined) => api({
    '/v1/meters/m': () => ({ id: 'm', aggregation: func ? { func, property: 'p' } : undefined }),
    '/v1/meters/m/quantities': (q) => ({ ...(total === undefined ? {} : { total }), quantities: q.get('external_customer_id') === 'silent' ? [] : days.map(([timestamp, quantity]) => ({ timestamp, quantity })) }),
  }, 'Bearer polar_oat');
  const pc = (a: ReturnType<typeof api>) => polarClient('polar_oat', { baseUrl: POLAR_SANDBOX, fetch: a.fetch });

  it.each([['max', 70], ['min', 40], ['avg', 60], ['unique', 90], [undefined, 70]])('Polar %s: its total, with nothing of the instant the period ends at', async (func, total) => {
    const a = polar(func, total);
    expect(await fetchPolarUsage(pc(a), 'm', ['acme', 'silent'], JAN)).toMatchObject({ totals: { acme: String(total) }, unread: { silent: expect.stringContaining('Polar returned nothing') } });
    expect(a.calls.find((c) => c.path.endsWith('/quantities'))!.query.get('end_timestamp')).toBe('2026-01-31T23:59:59.999Z');
  });

  it('Polar without the total it should give: not known', async () => {
    expect(await fetchPolarUsage(pc(polar('max', undefined)), 'm', ['acme'], JAN)).toMatchObject({ totals: {}, unread: { acme: expect.any(String) } });
  });

  it.each(['sum', 'count'])('Polar %s: its days', async (func) => {
    const a = polar(func, 1);
    expect((await fetchPolarUsage(pc(a), 'm', ['acme'], JAN)).totals).toEqual({ acme: '180' });
    expect(a.calls.at(-1)!.query.get('end_timestamp')).toBe(JAN.end);
  });

  it('Polar\'s days are whole ones: usage of a period that starts or ends inside one is not known, unless it is worked out from the events', async () => {
    for (const period of [{ start: '2026-01-01T12:00:00Z', end: JAN.end }, { start: JAN.start, end: '2026-01-31T12:00:00Z' }]) {
      for (const func of ['sum', 'max']) {
        const r = await fetchPolarUsage(pc(polar(func, 70)), 'm', ['acme', 'bolt'], period);
        expect([r.totals, Object.keys(r.unread ?? {}), r.warnings.length], func).toEqual([{}, ['acme', 'bolt'], 1]);
        expect(r.warnings[0]).toContain('whole UTC days');
      }
      for (const func of ['avg', 'unique']) expect((await fetchPolarUsage(pc(polar(func, 70)), 'm', ['acme'], period)).totals, func).toEqual({ acme: '70' });
    }
  });
});

describe('credit notes on an invoice: given back since, and not one of its lines (2026-12-16 review)', () => {
  const orb = (credit_notes: object[] | undefined, status = 'paid') => orbClient('k', { allowLiveRead: true, fetch: api({ '/v1/invoices': () => ({ data: [{ id: 'i', invoice_number: 'O-1', currency: 'USD', status, invoice_source: 'subscription', ...(credit_notes ? { credit_notes } : {}), line_items: [
    { id: 'l', name: 'Tokens', quantity: 1500, subtotal: '15.00', start_date: JAN.start, end_date: JAN.end, price: { id: 'p', price_type: 'usage_price', billable_metric: { id: 'bm' } } },
  ] }], pagination_metadata: { has_more: false, next_cursor: null } }) }, 'Bearer k').fetch });
  const read = async (notes: object[] | undefined, status?: string) => (await fetchOrbInvoices(orb(notes, status), ['acme'], JAN, [{ plan: 'p', billableMetric: 'bm' }]));

  it('Orb: what was not voided, added up', async () => {
    const { invoices: [i] } = await read([{ total: '3.00', voided_at: null }, { total: '1.50', voided_at: null }, { total: '9.00', voided_at: '2026-02-03T00:00:00Z' }]);
    expect([i!.creditNotesMinor, i!.totalMinor, i!.lines.length]).toEqual([450, 1500, 1]);
    for (const none of [undefined, [], [{ total: '9.00', voided_at: '2026-02-03T00:00:00Z' }]]) expect((await read(none)).invoices[0]).not.toHaveProperty('creditNotesMinor');
    // Finer than a cent: the invoice is not read as if it were exact.
    expect(await read([{ total: '0.005', voided_at: null }])).toMatchObject({ invoices: [], heldBack: { acme: expect.stringContaining('could not be read exactly') } });
  });

  const chargebee = async (notes: object) => (await fetchChargebeeInvoices(chargebeeClient('cb_key', 'acme-test', { fetch: api({ ...CB_ITEM, '/api/v2/invoices': () => ({ list: [{ invoice: { id: 'cb_1', status: 'paid', currency_code: 'USD', ...notes, line_items: [
    { id: 'l', date_from: 1767225600, date_to: 1769903999, quantity_in_decimal: '1500', amount: 1500, metered: true, entity_type: 'addon_item_price', entity_id: 'tokens-USD' },
  ] } }] }) }, `Basic ${Buffer.from('cb_key:').toString('base64')}`).fetch }), ['acme'], JAN, [{ plan: 'pro', itemPrice: 'tokens-USD' }])).invoices[0]!;

  it('Polar: what was refunded of an order, the part for this period\'s items', async () => {
    const item = (id: string, amount: number, start: string, end: string) => ({ id, label: id, amount, proration: false, product_price_id: id === 'use' ? 'pr' : null, start_timestamp: start, end_timestamp: end });
    const order = async (more: object, ...items: object[]) => {
      const get = async (path: string) => (path.startsWith('/v1/products') ? { prices: [] } : { items: [{ id: 'o', invoice_number: 'P-1', status: 'partially_refunded', currency: 'usd', discount_amount: 0, items, ...more }], pagination: { max_page: 1 } });
      return (await fetchPolarInvoices({ get } as unknown as ReadOnlyClient, ['acme'], JAN, [{ plan: 'p', meter: 'm', price: 'pr' }])).invoices[0]!;
    };
    const use = item('use', 1200, JAN.start, JAN.end);
    expect(await order({ refunded_amount: 200, refunded_tax_amount: 16 }, use)).toMatchObject({ creditNotesMinor: 200, totalMinor: 1200 });
    // Half of the order is the next month's fee.
    expect(await order({ refunded_amount: 200 }, use, item('fee', 1200, JAN.end, '2026-03-01T00:00:00Z'))).toMatchObject({ creditNotesMinor: 100 });
    for (const none of [{}, { refunded_amount: 0 }, { refunded_amount: null }]) expect(await order(none, use)).not.toHaveProperty('creditNotesMinor');
  });

  it('Chargebee: adjustments and refundable credit, but nothing voided or written off', async () => {
    const i = await chargebee({
      adjustment_credit_notes: [{ cn_total: 200, cn_status: 'adjusted', cn_reason_code: 'waiver' }, { cn_total: 1000, cn_status: 'adjusted', cn_reason_code: 'write_off' }, { cn_total: 1000, cn_status: 'adjusted', cn_create_reason_code: 'Write Off' }],
      issued_credit_notes: [{ cn_total: 300, cn_status: 'refunded', cn_create_reason_code: 'Other' }, { cn_total: 400, cn_status: 'voided' }],
    });
    expect([i.creditNotesMinor, i.totalMinor]).toEqual([500, 1500]);
    expect(await chargebee({})).not.toHaveProperty('creditNotesMinor');
  });

  it('an over-billing already credited is not proposed as a credit again', async () => {
    const run = async (notes: object[] | undefined) => reconcileRevenue({
      period: JAN, aggregation: 'sum', usage: parseLedger('customer,quantity\nacme,1000', 'l'), usageSource: 'l', plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.01' } } },
      providerTotals: { acme: '1000' }, providerSource: 'Orb', invoices: (await read(notes, 'issued')).invoices, invoicesSource: 'Orb',
    });
    const files = (r: Awaited<ReturnType<typeof run>>) => buildCorrections(r, { usage: parseLedger('customer,quantity\nacme,1000', 'l'), provider: 'orb', eventName: 'api' });
    expect(files(await run(undefined)).charges).toMatchObject([{ customer: 'acme', kind: 'credit', amount: '5.00' }]);
    const credited = await run([{ total: '5.00', voided_at: null }]);
    expect(credited.discrepancies.map((d) => [d.cause, d.impact.amountMinor])).toContainEqual(['credit_note', 500]);
    const left = files(credited);
    expect([left.charges, left.toConfirm.map((m) => m.why)]).toEqual([[], [expect.stringContaining('credit notes of 5.00 USD were already issued on this customer\'s invoices (O-1)')]]);
  });
});
