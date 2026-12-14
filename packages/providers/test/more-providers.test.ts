import { describe, expect, it } from 'vitest';
import { parseLedger, reconcileRevenue } from '@kirbege/core';
import {
  chargebeeClient, fetchChargebeeInvoices, fetchChargebeeUsage, fetchOpenMeterInvoices, fetchOpenMeterUsage, fetchPolarInvoices, fetchPolarUsage,
  openmeterClient, polarClient, POLAR_SANDBOX, type FetchLike,
} from '../src/index.js';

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
    const q = om.calls[0]!.query;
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
    '/v1/meters/m1/quantities': (q) => ({ total: 0, quantities: q.get('external_customer_id') === 'acme' ? [{ timestamp: '2026-01-05T00:00:00Z', quantity: 700 }, { timestamp: '2026-01-06T00:00:00Z', quantity: 300.5 }, { timestamp: '2026-02-01T00:00:00Z', quantity: 9 }] : [] }),
    '/v1/orders/': () => ({ pagination: { total_count: 1, max_page: 1 }, items: [{ id: 'o1', status: 'paid', currency: 'usd', invoice_number: 'POL-1', billing_reason: 'subscription_cycle', discount_amount: 0, subtotal_amount: 0, items: [
      { id: 'i1', label: 'Tokens (metered)', amount: 1500, proration: false, product_price_id: 'price_metered', start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-02-01T00:00:00Z' },
      { id: 'i2', label: 'Pro plan', amount: 2900, proration: false, product_price_id: 'price_base', start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-02-01T00:00:00Z' },
    ] }] }),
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

describe('Chargebee reader', () => {
  const basic = `Basic ${Buffer.from('cb_key:').toString('base64')}`;
  const cb = api({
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
    expect(r.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([['usage', '1200.5', 2401], ['discount', undefined, -100], ['base_fee', undefined, 4900]]);
    expect(r.invoices[0]!.lines[0]!.period).toEqual({ start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' });
    expect(cb.calls.every((x) => x.method === 'GET' && x.auth === basic)).toBe(true);
  });
});

describe('Chargebee reader: what it does not compare', () => {
  const basic = `Basic ${Buffer.from('cb_key:').toString('base64')}`;
  const line = (id: string, from: number, to: number, amount: number) => ({ id, date_from: from, date_to: to, quantity_in_decimal: '10', amount, metered: true, entity_type: 'addon_item_price', entity_id: 'tokens-USD' });
  const JAN_S = 1767225600;
  const FEB_S = 1769904000;
  const cb = api({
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

  it('warns when no plan names its metered price: usage charges cannot be told from other items', async () => {
    const r = await fetchPolarInvoices(c(), ['acme'], JAN, [{ plan: 'pro', meter: 'm1' }]);
    expect(r.warnings[0]).toContain('No Polar plan names its metered price');
    expect(r.invoices[0]!.lines.map((l) => l.kind)).toEqual(['base_fee', 'discount']);
  });
});

describe('OpenMeter reader: what it does not compare', () => {
  const inv = (id: string, status: string) => ({ id, number: id, currency: 'USD', status, lines: [
    { id: `${id}_l`, name: 'Tokens', type: 'usage_based', featureKey: 'tokens', meteredQuantity: '5', totals: { amount: '0.05' }, period: { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' } },
  ] });
  const invoicePages: string[] = [];
  const om = api({
    // The 15 January day is whole; 31 January to 1 February (a period ending mid-day) is not.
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
