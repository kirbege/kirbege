/**
 * An invoice often bills more than the period compared: usage in arrears beside the next period's fee. What is taken off
 * all of it, and which plan it names, is then this period's only in part (2026-12-16 review).
 */
import { describe, expect, it } from 'vitest';
import type { NormalizedInvoice } from '@kirbege/core';
import { fetchLagoInvoices, fetchOrbInvoices, fetchPolarInvoices, lagoClient, orbClient, polarClient, POLAR_SANDBOX } from '../src/index.js';
import { fakeApi } from './fake.js';
import { reconcileRevenue } from '../../core/test/known.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const FEB = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
const KEY = 'secret_key_123';
const meta = { current_page: 1, next_page: null, prev_page: null, total_pages: 1, total_count: 1 };
const total = (invoices: NormalizedInvoice[]) => invoices.reduce((s, i) => s + i.totalMinor, 0);
const kinds = (i: NormalizedInvoice) => i.lines.map((l) => [l.kind, l.amountMinor]);

describe('Lago', () => {
  const month = (m: 'jan' | 'feb') => (m === 'jan' ? { from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z' } : { from_date: '2026-02-01T00:00:00Z', to_date: '2026-02-28T23:59:59Z' });
  const usage = (m: 'jan' | 'feb', cents: number, more: object = {}) => ({ lago_id: `u_${m}`, amount_cents: cents, units: String(cents / 10), invoiceable: true, ...month(m), item: { type: 'charge', code: 'tokens', name: 'Tokens' }, ...more });
  const fee = (m: 'jan' | 'feb', cents: number, more: object = {}) => ({ lago_id: `f_${m}`, amount_cents: cents, units: '1', invoiceable: true, ...month(m), item: { type: 'subscription', code: 'pro', name: 'Pro' }, ...more });
  const read = (invoice: object, period = JAN, links: { plan: string; billableMetric: string; planCode?: string }[] = [{ plan: 'pro', billableMetric: 'tokens' }]) => {
    const inv = { lago_id: 'inv', number: 'LAG-1', issuing_date: '2026-02-01', currency: 'USD', status: 'finalized', invoice_type: 'subscription', coupons_amount_cents: 0, credit_notes_amount_cents: 0, ...invoice };
    const a = fakeApi({ '/invoices': () => ({ invoices: [{ lago_id: 'inv', status: 'finalized', invoice_type: 'subscription' }], meta }), '/invoices/inv': () => ({ invoice: inv }) }, KEY);
    return fetchLagoInvoices(lagoClient(KEY, { fetch: a.fetch, allowLiveRead: true, baseUrl: 'http://localhost:3000/api/v1' }), ['acme'], period, links);
  };

  it('a 10% coupon on January\'s usage and February\'s fee is each month\'s own 10%, as Lago spread it', async () => {
    // 100.00 of usage and a fee of 50.00, 15.00 off: 10.00 and 5.00.
    const inv = { coupons_amount_cents: 1500, fees: [usage('jan', 10000, { precise_coupons_amount_cents: '1000.0' }), fee('feb', 5000, { precise_coupons_amount_cents: '500.0' })] };
    const jan = await read(inv);
    const feb = await read(inv, FEB);
    expect([kinds(jan.invoices[0]!), kinds(feb.invoices[0]!)]).toEqual([[['usage', 10000], ['discount', -1000]], [['base_fee', 5000], ['discount', -500]]]);
    expect(total([...jan.invoices, ...feb.invoices])).toBe(13500);
    // So an agreed 10% is what each of them took off.
    const agreed = (invoices: NormalizedInvoice[]) => reconcileRevenue({ period: JAN, aggregation: 'sum', plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, usage: [{ id: 'e1', customer: 'acme', quantity: '1000', timestamp: '2026-01-10T00:00:00Z' }], invoices, customerTerms: { acme: { discountPercent: '10' } } });
    expect(agreed(jan.invoices).discrepancies).toEqual([]);
  });

  it('a coupon on one fee only is that fee\'s, and where Lago does not say, it goes by the amounts', async () => {
    const one = await read({ coupons_amount_cents: 500, fees: [usage('jan', 10000, { precise_coupons_amount_cents: 0 }), fee('feb', 5000, { precise_coupons_amount_cents: 500 })] });
    expect(kinds(one.invoices[0]!)).toEqual([['usage', 10000]]);
    const unsaid = await read({ coupons_amount_cents: 1500, credit_notes_amount_cents: 300, fees: [usage('jan', 10000), fee('feb', 5000)] });
    expect(kinds(unsaid.invoices[0]!)).toEqual([['usage', 10000], ['discount', -1000], ['credit', -200]]);
  });

  it('what December\'s invoice took off for usage billed ahead is not January\'s, though it bills January\'s fee', async () => {
    const december = { from_date: '2025-12-01T00:00:00Z', to_date: '2025-12-31T23:59:59Z' };
    const r = await read({ issuing_date: '2026-01-01', progressive_billing_credit_amount_cents: 6000, fees: [usage('jan', 9000, december), fee('jan', 5000)] });
    expect(r.heldBack).toEqual({});
    expect(kinds(r.invoices[0]!)).toEqual([['base_fee', 5000]]);

    // Nor does it settle what was billed ahead of January, which January's own invoice takes off: 30.00 and 30.00.
    const bill = (id: string, more: object) => ({ lago_id: id, number: id, issuing_date: '2026-02-01', currency: 'USD', status: 'finalized', invoice_type: 'subscription', coupons_amount_cents: 0, credit_notes_amount_cents: 0, ...more });
    const three = [
      bill('dec', { issuing_date: '2026-01-01', progressive_billing_credit_amount_cents: 6000, fees: [usage('jan', 9000, december), fee('jan', 5000)] }),
      bill('ahead', { issuing_date: '2026-01-20', invoice_type: 'progressive_billing', fees: [usage('jan', 3000)] }),
      bill('jan', { progressive_billing_credit_amount_cents: 3000, fees: [usage('jan', 10000)] }),
    ];
    const a = fakeApi({ '/invoices': () => ({ invoices: three.map(({ lago_id, invoice_type }) => ({ lago_id, status: 'finalized', invoice_type })), meta }), ...Object.fromEntries(three.map((invoice) => [`/invoices/${invoice.lago_id}`, () => ({ invoice })])) }, KEY);
    const all = await fetchLagoInvoices(lagoClient(KEY, { fetch: a.fetch, allowLiveRead: true, baseUrl: 'http://localhost:3000/api/v1' }), ['acme'], JAN, [{ plan: 'pro', billableMetric: 'tokens' }]);
    expect([all.heldBack, all.warnings]).toEqual([{}, []]);
    expect(all.invoices.map(kinds)).toEqual([[['base_fee', 5000]], [['usage', 10000]]]);
  });

  it('the plan is the one the fee\'s own subscription is on', async () => {
    const links = [{ plan: 'pro', billableMetric: 'tokens', planCode: 'pro_code' }, { plan: 'basic', billableMetric: 'tokens', planCode: 'basic_code' }];
    const subscriptions = [{ lago_id: 'l1', external_id: 'sub', plan_code: 'pro_code' }, { lago_id: 'l2', external_id: 'sub', plan_code: 'basic_code' }];
    const on = async (more: object, linked = links) => { const r = await read({ subscriptions, fees: [usage('jan', 100, more)] }, JAN, linked); return r.customerPlans.acme ?? r.priceUnknown!.acme; };
    expect(await on({ lago_subscription_id: 'l2', external_subscription_id: 'sub' })).toBe('basic');
    expect(await on({ lago_subscription_id: 'l1', external_subscription_id: 'sub' })).toBe('pro');
    // Which of the two it was is not said: both fit.
    expect(await on({ external_subscription_id: 'sub' })).toContain('plans pro, basic are billed under the same Lago reference');
    expect(await on({ lago_subscription_id: 'l2' }, [links[0]!])).toBe('Lago bills them on plan basic_code, which no plan in the config is linked to');
  });
});

describe('Orb', () => {
  const read = (adjustments: object[]) => {
    const a = fakeApi({ '/invoices': () => ({ data: [{ id: 'inv', invoice_number: 'ORB-1', currency: 'USD', status: 'paid', invoice_source: 'subscription', subscription: { id: 'sub_1' }, line_items: [{
      id: 'u', name: 'Tokens', quantity: 5000, subtotal: '500.00', amount: '300.00', adjusted_subtotal: '300.00', grouping: null, adjustments, start_date: '2026-01-01T00:00:00+00:00', end_date: '2026-02-01T00:00:00+00:00',
      price: { id: 'p', price_type: 'usage_price', billable_metric: { id: 'bm' } },
    }] }], pagination_metadata: { has_more: false, next_cursor: null } }) }, KEY);
    return fetchOrbInvoices(orbClient(KEY, { fetch: a.fetch, allowLiveRead: true }), ['acme'], JAN, [{ plan: 'pro', billableMetric: 'bm' }]);
  };
  it.each(['200.00', '-200.00'])('a maximum takes off what is over it, whichever sign it is written with (%s)', async (amount) => {
    const r = await read([{ adjustment_type: 'maximum', amount }]);
    expect(kinds(r.invoices[0]!)).toEqual([['usage', 50000], ['discount', -20000]]);
    expect(r.invoices[0]!.totalMinor).toBe(30000);
  });
  it('an adjustment of a kind Kirbege does not know leaves the invoice out, and says so', async () => {
    const r = await read([{ adjustment_type: 'surcharge', amount: '10.00' }]);
    expect(r.invoices).toEqual([]);
    expect(r.heldBack.acme).toContain('an adjustment Kirbege does not know (surcharge)');
    expect(r.warnings.join()).toContain('it is not compared');
  });
});

describe('Polar', () => {
  it('a discount on an order for January\'s usage and February\'s fee is split by their amounts', async () => {
    const order = { id: 'o', status: 'paid', currency: 'usd', invoice_number: 'POL-1', billing_reason: 'subscription_cycle', discount_amount: 1500, items: [
      { id: 'u', label: 'Tokens', amount: 10000, proration: false, product_price_id: 'price_1', start_timestamp: JAN.start, end_timestamp: JAN.end },
      { id: 'f', label: 'Fee', amount: 5000, proration: false, product_price_id: null, start_timestamp: FEB.start, end_timestamp: FEB.end },
    ] };
    const a = fakeApi({ '/orders/': () => ({ items: [order], pagination: { total_count: 1, max_page: 1 } }) }, KEY);
    const read = async (period: typeof JAN) => (await fetchPolarInvoices(polarClient(KEY, { fetch: a.fetch, baseUrl: POLAR_SANDBOX }), ['acme'], period, [{ plan: 'pro', meter: 'm', price: 'price_1' }])).invoices;
    expect([kinds((await read(JAN))[0]!), kinds((await read(FEB))[0]!)]).toEqual([[['usage', 10000], ['discount', -1000]], [['base_fee', 5000], ['discount', -500]]]);
  });
});
