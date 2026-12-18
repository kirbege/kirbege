/**
 * Whose a minimum and a fee are, as each provider says it. Orb's minimum on a usage price and OpenMeter's commitment on a
 * feature top up that usage alone: read as the plan's minimum, the base fee counted towards them, and a right invoice was
 * a confirmed over-billing. One on another metric was this plan's, or left out (2026-12-16 review). Shaped from the
 * providers' API references; not run against an account with such minimums.
 */
import { describe, expect, it } from 'vitest';
import type { NormalizedInvoice, PricingModel } from '@kirbege/core';
import { fetchChargebeeInvoices, fetchLagoInvoices, fetchOpenMeterInvoices, fetchOrbInvoices, type ReadOnlyClient } from '../src/index.js';
import { reconcileRevenue } from '../../core/test/known.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const client = (routes: (path: string) => unknown) => ({ get: async (p: string) => routes(p) }) as unknown as ReadOnlyClient;
const report = (read: { invoices: NormalizedInvoice[]; heldBack: Record<string, string> }, units: number, model: Partial<PricingModel>) => reconcileRevenue({
  period: JAN, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' }, ...model } },
  usage: [{ id: 'e1', customer: 'acme', quantity: String(units), timestamp: '2026-01-10T00:00:00Z' }], providerTotals: { acme: String(units) }, invoices: read.invoices, invoicesHeldBack: read.heldBack,
}).discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]);

describe('Orb', () => {
  const min = (amount: string, is_invoice_level?: boolean) => ({ adjustment_type: 'minimum', amount, ...(is_invoice_level === undefined ? {} : { is_invoice_level }) });
  const line = (id: string, price_type: string, metric: string | null, quantity: number, subtotal: string, adjustments: object[] = []) =>
    ({ id, name: id, quantity, subtotal, start_date: JAN.start, end_date: JAN.end, adjustments, price: { id: `p_${id}`, price_type, currency: 'USD', billable_metric: metric ? { id: metric } : null } });
  const inv = (number: string, subscription: string, ...line_items: object[]) => ({ id: number, invoice_number: number, currency: 'USD', status: 'issued', invoice_source: 'subscription', subscription: { id: subscription }, line_items });
  const read = (...data: object[]) => fetchOrbInvoices(client(() => ({ data })), ['acme'], JAN, [{ plan: 'p', billableMetric: 'm' }]);
  const fee = (amount: string, adjustments: object[] = []) => line('fee', 'fixed_price', null, 1, amount, adjustments);

  it('a minimum on the usage price alone: the fee does not count towards it', async () => {
    for (const level of [false, undefined]) {
      const i = await read(inv('O1', 's', line('use', 'usage_price', 'm', 400, '40.00', [min('60.00', level)]), fee('25.00')));
      expect(i.invoices[0]!.lines.map((l) => [l.kind, l.amountMinor, l.minimumOn])).toEqual([['usage', 4000, undefined], ['minimum', 6000, 'usage'], ['base_fee', 2500, undefined]]);
      expect(report(i, 400, { baseFee: '25.00', minimumCharge: '100.00' }), String(level)).toEqual([]);
      expect(report(i, 400, { baseFee: '25.00', minimumCharge: '120.00' }), String(level)).toEqual([['confirmed', 'minimum', 2000]]);
    }
  });

  it('one over the usage and the fee has a part on each line: together they are the plan\'s top-up', async () => {
    const i = await read(inv('O1', 's', line('use', 'usage_price', 'm', 400, '40.00', [min('17.50', true)]), fee('25.00', [min('17.50', true)])));
    expect(i.invoices[0]!.lines.filter((l) => l.kind === 'minimum').map((l) => [l.amountMinor, l.minimumOn])).toEqual([[1750, undefined], [1750, undefined]]);
    expect(report(i, 400, { baseFee: '25.00', minimumCharge: '100.00' })).toEqual([]);
    expect(report(i, 400, { baseFee: '25.00', minimumCharge: '110.00' })).toEqual([['confirmed', 'minimum', 1000]]);
  });

  it('a minimum of another metric, or of the fee alone, is another charge\'s', async () => {
    const api = line('use', 'usage_price', 'm', 1200, '120.00');
    for (const [units, subtotal] of [[0, '0.00'], [10, '10.00']] as const) {
      const i = await read(inv('O1', 's', api, line('storage', 'usage_price', 'storage', units, subtotal, [min('50.00', false)])));
      expect(i.invoices[0]!.lines.at(-1)).toMatchObject({ kind: 'other', amountMinor: 5000 });
      expect(report(i, 1200, { minimumCharge: '100.00' }), subtotal).toEqual([]);
    }
    // A field left out, and no part on the plan's usage: the same.
    expect((await read(inv('O1', 's', api, fee('5.00', [min('45.00')])))).invoices[0]!.lines.at(-1)).toMatchObject({ kind: 'other', amountMinor: 4500 });
    // Its own minimum beside the fee's own.
    const each = await read(inv('O1', 's', line('use', 'usage_price', 'm', 400, '40.00', [min('60.00', false)]), fee('5.00', [min('45.00', false)])));
    const minimums = (i: typeof each) => i.invoices[0]!.lines.filter((l) => l.id.includes('#')).map((l) => [l.kind, l.amountMinor, l.minimumOn]);
    expect(minimums(each)).toEqual([['minimum', 6000, 'usage'], ['other', 4500, undefined]]);
    // Its own beside one over the fee and another metric; and one over all of its prices beside another metric's own.
    const over = await read(inv('O1', 's', line('use', 'usage_price', 'm', 400, '40.00', [min('60.00', false)]), fee('5.00', [min('20.00', true)]), line('storage', 'usage_price', 'storage', 10, '1.00', [min('20.00', true)])));
    expect(minimums(over)).toEqual([['minimum', 6000, 'usage'], ['other', 2000, undefined], ['other', 2000, undefined]]);
    const all = await read(inv('O1', 's', line('use', 'usage_price', 'm', 400, '40.00', [min('17.50', true)]), fee('25.00', [min('17.50', true)]), line('storage', 'usage_price', 'storage', 10, '1.00', [min('49.00', false)])));
    expect(minimums(all)).toEqual([['minimum', 1750, undefined], ['minimum', 1750, undefined], ['other', 4900, undefined]]);
  });

  it('another subscription\'s fee, on an invoice of its own, is not this plan\'s', async () => {
    const i = await read(inv('O1', 's', line('use', 'usage_price', 'm', 100, '10.00'), fee('20.00')), inv('O2', 's2', fee('50.00')));
    expect(report(i, 100, { baseFee: '20.00' })).toEqual([]);
  });
});

describe('OpenMeter', () => {
  const at = { period: { from: JAN.start, to: JAN.end } };
  const use = (id: string, featureKey: string, units: string, amount: string, commitment?: string) => ({ id, name: id, type: 'usage_based', featureKey, meteredQuantity: units, totals: { amount }, ...at,
    ...(commitment ? { children: [{ id: `${id}_c`, name: 'Minimum spend', category: 'commitment', totals: { amount: '0', chargesTotal: commitment } }] } : {}) });
  const read = (...lines: object[]) => fetchOpenMeterInvoices(client((p) => (p.endsWith('/customers') ? { items: [{ id: 'c', key: 'acme' }] } : { totalCount: 1, pageSize: 100, items: [{ id: 'OM', number: 'OM', currency: 'USD', status: 'issued', lines }] })), ['acme'], JAN, [{ plan: 'p', meter: 'api' }]);

  it('a commitment is on its feature\'s usage alone: the fee does not count towards it', async () => {
    const i = await read(use('u', 'api', '400', '40.00', '60.00'), { id: 'f', name: 'fee', type: 'flat_fee', quantity: '1', totals: { amount: '25.00' }, managedBy: 'subscription', ...at });
    expect(i.invoices[0]!.lines.map((l) => [l.kind, l.amountMinor, l.minimumOn])).toEqual([['usage', 4000, undefined], ['minimum', 6000, 'usage'], ['base_fee', 2500, undefined]]);
    expect(report(i, 400, { baseFee: '25.00', minimumCharge: '100.00' })).toEqual([]);
    expect(report(i, 400, { baseFee: '25.00', minimumCharge: '120.00' })).toEqual([['confirmed', 'minimum', 2000]]);
  });

  it('that of a feature no plan names is on the invoice, and is no minimum of this plan', async () => {
    const i = await read(use('u', 'api', '400', '40.00'), use('s', 'storage', '100', '10.00', '40.00'));
    expect([i.invoices[0]!.totalMinor, i.invoices[0]!.lines.map((l) => l.kind)]).toEqual([9000, ['usage', 'other', 'other']]);
    expect(report(i, 400, {})).toEqual([]);
  });
});

describe('one invoice for a customer\'s several subscriptions', () => {
  it('Lago: each fee and each commitment is its own subscription\'s', async () => {
    const time = { from_date: JAN.start, to_date: '2026-01-31T23:59:59Z' };
    const f = (lago_id: string, type: string, amount_cents: number, units: string, external_subscription_id: string) => ({ lago_id, amount_cents, units, external_subscription_id, ...time, item: { type, code: type === 'charge' ? 'api' : type, name: type } });
    const inv = { lago_id: 'i', number: 'LAG-1', issuing_date: '2026-02-01', currency: 'USD', status: 'finalized', invoice_type: 'subscription', subscriptions: [{ external_id: 's1', plan_code: 'p' }, { external_id: 's2', plan_code: 'support' }],
      fees: [f('a', 'charge', 4000, '400', 's1'), f('b', 'commitment', 6000, '1', 's1'), f('c', 'subscription', 5000, '1', 's2')] };
    const read = await fetchLagoInvoices(client((p) => (p === '/invoices' ? { invoices: [inv], meta: {} } : p === '/invoices/i' ? { invoice: inv } : { plan: { code: 'p', amount_cents: 0, amount_currency: 'USD', charges: [] } })), ['acme'], JAN, [{ plan: 'p', billableMetric: 'api' }]);
    expect(read.invoices[0]!.lines.map((l) => [l.kind, l.subscription])).toEqual([['usage', 's1'], ['minimum', 's1'], ['base_fee', 's2']]);
    expect(report(read, 400, { minimumCharge: '100.00' })).toEqual([]);
  });

  it('Chargebee: each plan fee is its own subscription\'s', async () => {
    const l = (id: string, entity_type: string, entity_id: string, amount: number, quantity: number, metered: boolean, subscription_id: string) => ({ id, date_from: 1767225600, date_to: 1769903999, quantity, amount, metered, entity_type, entity_id, subscription_id });
    const invoice = { id: 'C1', status: 'paid', currency_code: 'USD', line_items: [l('a', 'addon_item_price', 'api', 1000, 100, true, 's1'), l('b', 'plan_item_price', 'pro', 2000, 1, false, 's1'), l('c', 'plan_item_price', 'support', 5000, 1, false, 's2')] };
    const read = await fetchChargebeeInvoices(client(() => ({ list: [{ invoice }] })), ['acme'], JAN, [{ plan: 'p', itemPrice: 'api' }]);
    expect(read.invoices[0]!.lines.map((x) => [x.kind, x.subscription])).toEqual([['usage', 's1'], ['base_fee', 's1'], ['base_fee', 's2']]);
    expect(report(read, 100, { baseFee: '20.00' })).toEqual([]);
    expect(report(read, 100, { baseFee: '30.00' })).toEqual([['confirmed', 'base_fee', 1000]]);
  });
});
