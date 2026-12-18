/**
 * Prepaid credit on each provider's invoices, against a balance (`--credits`): 30.00 held, 100.00 of usage. Read as none
 * where the invoice used it, the customer is said to have paid for usage their credit covered (2026-12-16 review).
 * Shaped from each provider's documentation or source; not run against accounts with credit.
 */
import { describe, expect, it } from 'vitest';
import { reconcileRevenue } from '../../core/test/known.js';
import { fetchChargebeeInvoices, fetchLagoInvoices, fetchOpenMeterInvoices, fetchOrbInvoices, fetchPolarInvoices, fetchThreescaleInvoices, type InvoiceRead, type ReadOnlyClient } from '../src/index.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const client = (get: (path: string, q: Record<string, unknown>) => unknown) => ({ get: async (p: string, q: Record<string, unknown> = {}) => get(p, q) }) as unknown as ReadOnlyClient;
const unix = { date_from: Date.parse(JAN.start) / 1000, date_to: Date.parse(JAN.end) / 1000 - 1 };

/** What the credit check says of these invoices. */
function check(read: InvoiceRead, balance = '30') {
  const r = reconcileRevenue({
    period: JAN, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', plan: { name: 'pro', model: { currency: 'usd', baseFee: '50.00', usage: { type: 'per_unit', unitPrice: '0.10' } } },
    usage: [{ id: 'e1', customer: 'acme', quantity: '1000', timestamp: '2026-01-10T00:00:00Z' }], providerTotals: { acme: '1000' }, invoices: read.invoices, creditBalances: { acme: { balance } },
  });
  return { found: r.discrepancies.filter((d) => d.cause.startsWith('credit')).map((d) => [d.confidence, d.cause, d.impact.amountMinor]), said: r.notChecked.filter((n) => n.startsWith('Prepaid credit for')).join() };
}
const credits = (read: InvoiceRead) => read.invoices[0]!.lines.filter((l) => l.kind === 'credit').map((l) => [l.amountMinor, l.discountOn]);
const NONE = { found: [], said: '' };
const PAID_CASH = { found: [['potential', 'credit_not_applied', -3000]], said: '' };

describe('Lago', () => {
  const fee = (type: string, code: string, units: string, cents: number, more: object = {}) => ({ lago_id: code, amount_cents: cents, units, invoiceable: true, from_date: JAN.start, to_date: '2026-01-31T23:59:59Z', item: { type, code, name: code }, ...more });
  const usage = fee('charge', 'api', '1000.0', 10000);
  const read = (over: object, fees: object[] = [usage]) => {
    const inv = { lago_id: 'i', number: 'LAG-1', issuing_date: '2026-02-01', currency: 'USD', status: 'finalized', invoice_type: 'subscription', coupons_amount_cents: 0, credit_notes_amount_cents: 0, taxes_amount_cents: 0, prepaid_credit_amount_cents: 0, fees, ...over };
    return fetchLagoInvoices(client((p) => (p === '/invoices' ? { invoices: [inv], meta: {} } : { invoice: inv })), ['acme'], JAN, [{ plan: 'pro', billableMetric: 'api' }]);
  };

  it('the wallet paid for 30.00 of the usage: nothing to say; it paid for none: the customer did', async () => {
    const used = await read({ prepaid_credit_amount_cents: 3000 });
    expect([credits(used), used.invoices[0]!.totalMinor, check(used)]).toEqual([[[-3000, undefined]], 7000, NONE]);
    expect(check(await read({}))).toEqual(PAID_CASH);
  });

  it('where the wallet may have paid for the fee, the tax or another month, the invoice does not say: not compared', async () => {
    for (const other of [{ fees: [usage, fee('subscription', 'pro', '1', 5000)] }, { taxes_amount_cents: 2000 }, { fees: [usage, fee('subscription', 'pro', '1', 5000, { from_date: '2026-02-01T00:00:00Z', to_date: '2026-02-28T23:59:59Z' })] }, { progressive_billing_credit_amount_cents: 1 }]) {
      const c = check(await read({ prepaid_credit_amount_cents: 1000, ...other }));
      expect(c.found).toEqual([]);
      expect(c.said).toMatch(/acme: Lago does not say what its prepaid credits paid for.*LAG-1.*not compared/);
    }
  });

  it('credit notes used on the invoice are not prepaid credit', async () => {
    const c = check(await read({ credit_notes_amount_cents: 3000 }));
    expect(c.found).toEqual([]);
    expect(c.said).toContain('credit notes paid for part of it');
  });
});

describe('Orb', () => {
  const line = (id: string, type: string, quantity: number, subtotal: string, credits_applied: string) => ({ id, name: id, quantity, subtotal, credits_applied, start_date: JAN.start, end_date: JAN.end, adjustments: [], price: { id: `p_${id}`, price_type: type, currency: 'USD', billable_metric: type === 'usage_price' ? { id: 'm' } : null } });
  const read = (...line_items: object[]) => fetchOrbInvoices(client(() => ({ data: [{ id: 'i', invoice_number: 'ORB-1', currency: 'USD', status: 'paid', invoice_source: 'subscription', line_items }] })), ['acme'], JAN, [{ plan: 'pro', billableMetric: 'm' }]);

  it('says on each line what credit paid for: 30.00 of the usage, none of it, or the fee', async () => {
    const used = await read(line('u', 'usage_price', 1000, '100.00', '30.00'), line('f', 'fixed_price', 1, '50.00', '0.00'));
    expect([credits(used), check(used)]).toEqual([[[-3000, 'usage']], NONE]);
    expect(check(await read(line('u', 'usage_price', 1000, '100.00', '0.00')))).toEqual(PAID_CASH);
    // All of it went to the fee, so there was none left for the usage.
    const fee = await read(line('u', 'usage_price', 1000, '100.00', '0.00'), line('f', 'fixed_price', 1, '50.00', '30.00'));
    expect([credits(fee), check(fee)]).toEqual([[[-3000, 'other']], NONE]);
  });
});

describe('OpenMeter', () => {
  const read = (onUsage: string, onFee: string) => fetchOpenMeterInvoices(client((p) => (p === '/api/v1/customers' ? { items: [{ id: 'c', key: 'acme' }] } : { totalCount: 1, page: 1, pageSize: 100, items: [{ id: 'i', number: 'OM-1', currency: 'USD', status: 'paid', lines: [
    { id: 'u', name: 'Usage', type: 'usage_based', featureKey: 'api', meteredQuantity: '1000', totals: { amount: '100', creditsTotal: onUsage }, period: { from: JAN.start, to: JAN.end } },
    { id: 'f', name: 'Fee', type: 'flat_fee', totals: { amount: '50', creditsTotal: onFee }, period: { from: JAN.start, to: JAN.end } },
  ] }] })), ['acme'], JAN, [{ plan: 'pro', meter: 'api' }]);

  it('says on each line what credit paid for', async () => {
    const used = await read('30', '0');
    expect([credits(used), used.invoices[0]!.totalMinor, check(used)]).toEqual([[[-3000, 'usage']], 12000, NONE]);
    expect(check(await read('0', '0'))).toEqual(PAID_CASH);
    expect(check(await read('0', '30'))).toEqual(NONE);
  });
});

describe('Chargebee', () => {
  const li = (id: string, metered: boolean, amount: number, discount_amount = 0) => ({ id, ...unix, quantity: metered ? 1000 : 1, amount, discount_amount, metered, entity_type: metered ? 'addon_item_price' : 'plan_item_price', entity_id: metered ? 'api-USD' : 'pro-USD' });
  const off = (line_item_id: string, discount_type: string, discount_amount: number) => ({ line_item_id, discount_type, discount_amount });
  const read = (line_items: object[], more: object = {}) => fetchChargebeeInvoices(client(() => ({ list: [{ invoice: { id: 'cb_1', status: 'paid', currency_code: 'USD', line_items, ...more } }] })), ['acme'], JAN, [{ plan: 'pro', itemPrice: 'api-USD' }]);

  it('promotional credits are credit, told apart from the discounts of the same line', async () => {
    const r = await read([li('u', true, 10000, 4000), li('f', false, 5000)], { line_item_discounts: [off('u', 'document_level_coupon', 1000), off('u', 'promotional_credits', 3000)] });
    expect(r.invoices[0]!.lines.map((l) => [l.kind, l.amountMinor, l.discountOn])).toEqual([['usage', 10000, undefined], ['discount', -1000, 'usage'], ['credit', -3000, 'usage'], ['base_fee', 5000, undefined]]);
    expect(check(r)).toEqual(NONE);
    expect(check(await read([li('u', true, 10000)]))).toEqual(PAID_CASH);
    expect(check(await read([li('u', true, 10000), li('f', false, 5000, 3000)], { line_item_discounts: [off('f', 'promotional_credits', 3000)] }))).toEqual(NONE);
  });

  it('refundable credits applied to the invoice come from credit notes: not compared with a balance', async () => {
    const c = check(await read([li('u', true, 10000)], { credits_applied: 3000 }));
    expect(c.found).toEqual([]);
    expect(c.said).toContain('credit from credit notes paid for part of it');
  });
});

describe('providers whose invoices do not show it', () => {
  it('Polar: the customer\'s balance was used, and the order does not say on what', async () => {
    const read = (more: object) => fetchPolarInvoices(client((p) => (p.startsWith('/v1/products') ? { prices: [] } : { items: [{ id: 'o', invoice_number: 'POL-1', status: 'paid', currency: 'usd', discount_amount: 0, items: [{ id: 'i', label: 'Usage', amount: 10000, proration: false, product_price_id: 'pr', start_timestamp: JAN.start, end_timestamp: JAN.end }], ...more }], pagination: { max_page: 1 } })), ['acme'], JAN, [{ plan: 'pro', meter: 'm', price: 'pr' }]);
    const c = check(await read({ applied_balance_amount: -3000 }));
    expect(c.found).toEqual([]);
    expect(c.said).toContain('the customer\'s balance was applied to it');
    expect(check(await read({ applied_balance_amount: 0 }))).toEqual(PAID_CASH);
  });

  it('3scale: its line items never mark credit', async () => {
    const usage = { line_item: { id: 1, name: 'Hits', type: 'LineItem::VariableCost', metric_id: 7, quantity: 1000, cost: '100.00', contract_id: 1 } };
    const api = (path: string) => (path === '/admin/api/services.json' ? { services: [{ service: { id: 3 } }] } : path.endsWith('/metrics.json') ? { metrics: [{ metric: { id: 7, system_name: 'hits' } }] }
      : path.endsWith('/applications.json') ? { applications: [{ application: { id: 1, state: 'live', created_at: '2025-03-01T00:00:00Z', plan_id: 4, service_id: 3 } }] } : path.endsWith('/application_plans/4.json') ? { application_plan: { trial_period_days: 0 } } : path.endsWith('/line_items.json') ? { line_items: [usage] } : { invoices: [{ invoice: { id: 9, friendly_id: '2026-1', state: 'paid', currency: 'USD' } }] });
    const c = check(await fetchThreescaleInvoices(client(api), ['acme'], JAN, [{ plan: 'pro', metric: 'hits' }]));
    expect(c.found).toEqual([]);
    expect(c.said).toContain('3scale does not show prepaid credit on its invoices');
  });
});
