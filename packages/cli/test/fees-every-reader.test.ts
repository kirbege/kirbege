/**
 * The same four invoices as each provider writes them, read by its reader and reconciled with a plan of 49.00 a month
 * and 0.10 a unit. A plan names one fee, so an invoice for three seats, or with a second fee on it, is not proof of a
 * wrong price: only one fee, at another price, is.
 */
import { describe, expect, it } from 'vitest';
import { parseLedger, type NormalizedInvoice } from '@kirbege/core';
import {
  chargebeeClient, fetchChargebeeInvoices, fetchLagoInvoices, fetchOpenMeterInvoices, fetchOrbInvoices, fetchThreescaleInvoices, lagoClient, openmeterClient, orbClient, threescaleClient,
  type FetchLike,
} from '@kirbege/providers';
import { fetchStripeInvoices, StripeClient } from '@kirbege/stripe';
import { reconcileRevenue } from '../../core/test/known.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const J = Date.parse(JAN.start) / 1000;
const F = Date.parse(JAN.end) / 1000;
/** One fee line: the price of one, in cents, and how many. */
interface Fee { each: number; quantity: number }
const total = (f: Fee) => f.each * f.quantity;
const major = (cents: number) => (cents / 100).toFixed(2);

const answer = (routes: [RegExp, unknown][]): FetchLike => async (url, init) => {
  if (init.method !== 'GET') throw new Error(`non-GET request: ${init.method}`);
  const path = decodeURIComponent(new URL(url).pathname);
  const r = routes.find(([p]) => p.test(path));
  return { status: r ? 200 : 404, text: async () => JSON.stringify(r ? r[1] : { error: { message: 'not found' } }) };
};

/** `paid`: where the reader takes the two apart. */
const READERS: Record<string, (fees: Fee[], paid?: boolean) => Promise<NormalizedInvoice[]>> = {
  stripe: async (fees) => {
    const line = (id: string, price: string, amount: number, quantity: number) => ({
      id, object: 'line_item', amount, currency: 'usd', description: id, quantity, quantity_decimal: String(quantity), period: { start: J, end: F },
      pricing: { type: 'price_details', price_details: { price, product: 'prod_1' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } },
    });
    const lines = [line('il_usage', 'price_usage', 100, 10), ...fees.map((f, i) => line(`il_fee${i}`, 'price_base', total(f), f.quantity))];
    const fetch = answer([[/^\/v1\/invoices$/, { data: [{
      id: 'in_1', customer: 'acme', currency: 'usd', status: 'paid', total: lines.reduce((s, l) => s + l.amount, 0), period_start: J, period_end: F, created: F, lines: { data: lines, has_more: false },
    }], has_more: false }],
    [/^\/v1\/balance_transactions$/, { data: [], has_more: false }], [/^\/v1\/invoice_payments$/, { data: [{ id: 'inpay_1', invoice: 'in_1', status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_1' } }], has_more: false }]]);
    return (await fetchStripeInvoices(new StripeClient('sk_test_51FakeKeyForUnitTests0000000000', { fetch }), ['acme'], JAN, [{ plan: 'pro', usagePrice: 'price_usage', basePrice: 'price_base' }])).invoices;
  },
  chargebee: async (fees, paid) => {
    const at = { date_from: J, date_to: F - 1 };
    const fetch = answer([[/\/invoices$/, { list: [{ invoice: { id: 'cb_1', status: paid ? 'paid' : 'payment_due', currency_code: 'USD', line_items: [
      { id: 'li_u', ...at, quantity_in_decimal: '10', amount: 100, metered: true, entity_type: 'addon_item_price', entity_id: 'tokens-USD' },
      ...fees.map((f, i) => ({ id: `li_${i}`, ...at, quantity: f.quantity, unit_amount: f.each, amount: total(f), entity_type: 'plan_item_price', entity_id: 'pro-USD' })),
    ] } }] }]]);
    return (await fetchChargebeeInvoices(chargebeeClient('cb_key', 'acme-test', { fetch }), ['acme'], JAN, [{ plan: 'pro', itemPrice: 'tokens-USD' }])).invoices;
  },
  orb: async (fees, paid) => {
    const line = (id: string, type: string, cents: number, quantity: number) => ({
      id, name: id, quantity, subtotal: major(cents), amount: major(cents), adjusted_subtotal: major(cents), start_date: '2026-01-01T00:00:00+00:00', end_date: '2026-02-01T00:00:00+00:00', grouping: null, adjustments: [],
      price: { id: `p_${id}`, price_type: type, billable_metric: type === 'usage_price' ? { id: 'bm' } : null },
    });
    const fetch = answer([[/\/invoices$/, { data: [{ id: 'inv_1', invoice_number: 'ORB-1', currency: 'USD', status: paid ? 'paid' : 'issued', invoice_source: 'subscription',
      line_items: [line('usage', 'usage_price', 100, 10), ...fees.map((f, i) => line(`fee${i}`, 'fixed_price', total(f), f.quantity))] }], pagination_metadata: { has_more: false, next_cursor: null } }]]);
    return (await fetchOrbInvoices(orbClient('orb_key', { fetch, allowLiveRead: true }), ['acme'], JAN, [{ plan: 'pro', billableMetric: 'bm' }])).invoices;
  },
  openmeter: async (fees) => {
    const at = { period: { from: JAN.start, to: JAN.end }, managedBy: 'subscription' };
    const fetch = answer([[/\/customers$/, { items: [{ id: '01H', key: 'acme' }] }], [/\/billing\/invoices$/, { totalCount: 1, page: 1, pageSize: 100, items: [{ id: '01I', number: 'OM-1', currency: 'USD', status: 'paid', lines: [
      { id: 'l_u', name: 'Tokens', type: 'usage_based', featureKey: 'tokens', meteredQuantity: '10', quantity: '10', totals: { amount: '1.00' }, ...at },
      ...fees.map((f, i) => ({ id: `l_${i}`, name: `Fee ${i}`, type: 'flat_fee', quantity: String(f.quantity), totals: { amount: major(total(f)) }, ...at })),
    ] }] }]]);
    return (await fetchOpenMeterInvoices(openmeterClient('om_key', { fetch, allowLiveRead: true }), ['acme'], JAN, [{ plan: 'pro', meter: 'tokens' }])).invoices;
  },
  lago: async (fees) => {
    const at = { from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z', invoiceable: true };
    const meta = { current_page: 1, next_page: null, prev_page: null, total_pages: 1, total_count: 1 };
    const fetch = answer([[/\/invoices$/, { invoices: [{ lago_id: 'inv', status: 'finalized', invoice_type: 'subscription' }], meta }], [/\/invoices\/inv$/, { invoice: {
      lago_id: 'inv', number: 'LAG-1', issuing_date: '2026-02-01', currency: 'USD', status: 'finalized', invoice_type: 'subscription', coupons_amount_cents: 0, credit_notes_amount_cents: 0, taxes_amount_cents: 0, total_amount_cents: 0,
      fees: [
        { lago_id: 'f_u', amount_cents: 100, units: '10.0', ...at, item: { type: 'charge', code: 'tokens', name: 'Tokens' } },
        ...fees.map((f, i) => ({ lago_id: `f_${i}`, amount_cents: total(f), units: `${f.quantity}.0`, ...at, item: { type: 'subscription', code: 'pro', name: 'Pro' } })),
      ],
    } }], [/\/subscriptions$/, { subscriptions: [{ external_id: 'sub', status: 'active', plan_code: 'pro' }], meta }]]);
    return (await fetchLagoInvoices(lagoClient('lago_key', { fetch, allowLiveRead: true, baseUrl: 'http://localhost:3000/api/v1' }), ['acme'], JAN, [{ plan: 'pro', billableMetric: 'tokens' }])).invoices;
  },
  threescale: async (fees) => {
    let page = 0;
    const base = answer([
      [/\/applications\.json$/, { applications: [{ application: { id: 101, state: 'live', created_at: '2025-03-01T00:00:00Z', plan_id: 4, plan_name: 'Pro', service_id: 1, account_id: 7 } }] }],
      [/\/application_plans\/4\.json$/, { application_plan: { id: 4, trial_period_days: 0 } }],
      [/\/services\.json$/, { services: [{ service: { id: 1, system_name: 'api' } }] }],
      [/\/metrics\.json$/, { metrics: [{ metric: { id: 5, system_name: 'hits' } }] }],
      [/\/line_items\.json$/, { line_items: [
        { line_item: { id: 1, name: 'Hits', type: 'LineItem::VariableCost', cost: 1, quantity: 10, metric_id: 5, contract_id: 101 } },
        ...fees.map((f, i) => ({ line_item: { id: 10 + i, name: 'Fixed fee', type: 'LineItem::PlanCost', cost: total(f) / 100, quantity: f.quantity, contract_id: 101 } })),
      ] }],
    ]);
    const fetch: FetchLike = async (url, init) => (/\/invoices\.json$/.test(new URL(url).pathname)
      ? { status: 200, text: async () => JSON.stringify({ invoices: page++ === 0 ? [{ invoice: { id: 900, friendly_id: '2026-01-1', state: 'paid', currency: 'USD', period: '2026-01' } }] : [] }) }
      : base(url, init));
    return (await fetchThreescaleInvoices(threescaleClient('tok', 'https://acme-admin.3scale.net', { fetch, allowLiveRead: true }), ['acme'], JAN, [{ plan: 'pro', metric: 'hits' }])).invoices;
  },
};

const findings = (invoices: NormalizedInvoice[]) => reconcileRevenue({
  period: JAN, aggregation: 'sum', plan: { name: 'pro', model: { currency: 'usd', baseFee: '49.00', usage: { type: 'per_unit', unitPrice: '0.10' } } },
  usage: parseLedger('id,customer,quantity,timestamp\ne1,acme,10,2026-01-10T00:00:00Z\n'), providerTotals: { acme: '10' }, invoices,
}).discrepancies.map((d) => [d.confidence, d.category, d.impact.amountMinor]);

describe.each(Object.keys(READERS))('fees on a %s invoice', (provider) => {
  const run = async (...fees: Fee[]) => {
    const invoices = await READERS[provider]!(fees);
    expect(invoices).toHaveLength(1);
    expect(invoices[0]!.lines.filter((l) => l.kind === 'base_fee').map((l) => [l.amountMinor, Number(l.quantity)])).toEqual(fees.map((f) => [total(f), f.quantity]));
    return findings(invoices);
  };

  it('three seats at the plan\'s price are no difference', async () => {
    expect(await run({ each: 4900, quantity: 3 })).toEqual([]);
  });
  it('three seats at another price, or a second fee, are to investigate', async () => {
    expect((await run({ each: 5900, quantity: 3 })).map(([c]) => c)).toEqual(['investigate']);
    expect((await run({ each: 4900, quantity: 1 }, { each: 2000, quantity: 1 })).map(([c]) => c)).toEqual(['investigate']);
  });
  it('one fee at another price is confirmed, with its amount, where credit notes are read', async () => {
    const read = !['lago', 'openmeter', 'threescale', 'metronome'].includes(provider);
    expect(await run({ each: 5900, quantity: 1 })).toEqual([[read ? 'confirmed' : 'potential', 'pricing', -1000]]);
    // Charged less than the plan: no credit note makes that less of a loss.
    expect((await run({ each: 3900, quantity: 1 }))[0]!.slice(1)).toEqual(['pricing', 1000]);
  });
});

describe.each(['chargebee', 'orb'])('a fee charged too high on a %s invoice', (provider) => {
  it('that was paid may have been refunded where the payment was taken, which the provider does not show: potential', async () => {
    const of = async (each: number, paid: boolean) => {
      const invoices = await READERS[provider]!([{ each, quantity: 1 }], paid);
      return [invoices[0]!.refundsUnread, findings(invoices)];
    };
    expect(await of(5900, true)).toEqual([expect.stringContaining('does not show a refund made where the payment was taken'), [['potential', 'pricing', -1000]]]);
    expect(await of(5900, false)).toEqual([undefined, [['confirmed', 'pricing', -1000]]]);
    // Charged too little: no refund makes that less of a loss.
    expect((await of(3900, true))[1]).toEqual([['confirmed', 'pricing', 1000]]);
  });
});
