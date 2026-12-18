/**
 * An invoice a reader leaves out (a draft, a pending one, amounts it cannot read) is handed to the engine as left out.
 * The same month with every provider: 1,000 units counted at 0.10, an issued invoice for the 50.00 fee, and the invoice
 * for the usage (100.00) first not final, then issued. Before, the fee invoice was read as billing 0 units: 100.00
 * confirmed as not billed, beside a warning that the other invoice was not compared (AI financial review, 2026-12-15).
 */
import { describe, expect, it } from 'vitest';
import type { NormalizedInvoice } from '@kirbege/core';
import { fetchMetronomeInvoices } from '@kirbege/metronome';
import { fetchChargebeeInvoices, fetchLagoInvoices, fetchOpenMeterInvoices, fetchOrbInvoices, fetchPolarInvoices, fetchThreescaleInvoices, type ReadOnlyClient } from '../src/index.js';
import { reconcileRevenue } from '../../core/test/known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const S = Date.parse(period.start) / 1000;
const E = Date.parse(period.end) / 1000;
const USD = { id: 'ct', name: 'USD (cents)' };
type Read = { invoices: NormalizedInvoice[]; heldBack: Record<string, string>; warnings: string[] };
const client = (get: (path: string) => unknown) => ({ get: async (path: string) => get(path) }) as unknown as ReadOnlyClient;

/** Each provider's fee invoice, and its usage invoice in the given state. */
const PROVIDERS: Record<string, { final: string; open: string[]; read: (state: string) => Promise<Read> }> = {
  chargebee: { final: 'paid', open: ['pending'], read: (state) => {
    const inv = (id: string, status: string, entity_type: string, entity_id: string, amount: number, quantity: number) => ({ invoice: { id, status, currency_code: 'USD', line_items: [{ id: `l_${id}`, date_from: S, date_to: E - 1, amount, quantity, entity_type, entity_id }] } });
    return fetchChargebeeInvoices(client(() => ({ list: [inv('fee', 'paid', 'plan_item_price', 'pro', 5000, 1), inv('use', state, 'addon_item_price', 'api', 10000, 1000)] })), ['a'], period, [{ plan: 'p', itemPrice: 'api' }]);
  } },
  orb: { final: 'issued', open: ['draft', 'too-fine'], read: (state) => {
    const inv = (id: string, status: string, price_type: string, quantity: number, subtotal: string) => ({ id, invoice_number: id, currency: 'USD', status, line_items: [{ id: `l_${id}`, name: id, quantity, subtotal, start_date: period.start, end_date: period.end, adjustments: [], price: { price_type, billable_metric: price_type === 'usage_price' ? { id: 'bm' } : null } }] });
    const fine = state === 'too-fine';
    return fetchOrbInvoices(client(() => ({ data: [inv('fee', 'paid', 'fixed_price', 1, '50.00'), inv('use', fine ? 'issued' : state, 'usage_price', 1000, fine ? '100.001' : '100.00')], pagination_metadata: { has_more: false, next_cursor: null } })), ['a'], period, [{ plan: 'p', billableMetric: 'bm' }]);
  } },
  lago: { final: 'finalized', open: ['draft', 'pending', 'failed'], read: (state) => {
    const inv = (id: string, status: string, type: string, code: string, amount_cents: number, units: string) => ({ lago_id: id, number: id, currency: 'USD', status, invoice_type: 'subscription', fees: [{ lago_id: `f_${id}`, amount_cents, units, from_date: period.start, to_date: '2026-01-31T23:59:59Z', item: { type, code, name: code } }] });
    const all = [inv('fee', 'finalized', 'subscription', 'pro', 5000, '1'), inv('use', state, 'charge', 'api', 10000, '1000')];
    return fetchLagoInvoices(client((path) => (path === '/invoices' ? { invoices: all, meta: { next_page: null } } : { invoice: all.find((i) => path.endsWith(i.lago_id)) })), ['a'], period, [{ plan: 'p', billableMetric: 'api' }]);
  } },
  openmeter: { final: 'issued', open: ['draft', 'issuing', 'gathering', 'too-fine'], read: (state) => {
    const line = (id: string, type: string, amount: string, extra: object) => ({ id, name: id, type, totals: { amount }, period: { from: period.start, to: period.end }, ...extra });
    const fine = state === 'too-fine';
    return fetchOpenMeterInvoices(client((path) => (path.endsWith('/customers') ? { items: [{ id: 'c', key: 'a' }] } : { totalCount: 2, pageSize: 100, items: [
      { id: 'fee', number: 'fee', currency: 'USD', status: 'paid', lines: [line('f', 'flat_fee', '50', {})] },
      { id: 'use', number: 'use', currency: 'USD', status: fine ? 'issued' : state, lines: [line('u', 'usage_based', fine ? '100.001' : '100', { featureKey: 'api', meteredQuantity: '1000' })] },
    ] })), ['a'], period, [{ plan: 'p', meter: 'api' }]);
  } },
  polar: { final: 'paid', open: ['draft'], read: (state) => {
    const order = (id: string, status: string, amount: number, product_price_id: string) => ({ id, invoice_number: id, currency: 'usd', status, items: [{ id: `i_${id}`, label: id, amount, proration: false, product_price_id, start_timestamp: period.start, end_timestamp: period.end }] });
    return fetchPolarInvoices(client(() => ({ items: [order('fee', 'paid', 5000, 'pr_fee'), order('use', state, 10000, 'pr_api')], pagination: { max_page: 1 } })), ['a'], period, [{ plan: 'p', meter: 'm', price: 'pr_api' }]);
  } },
  threescale: { final: 'paid', open: ['open', 'finalized'], read: (state) => {
    const lines: Record<string, object> = { 1: { id: 11, name: 'fee', type: 'LineItem::PlanCost', quantity: 1, cost: 50 }, 2: { id: 22, name: 'use', type: 'LineItem::VariableCost', quantity: 1000, cost: 100, metric_id: 5 } };
    return fetchThreescaleInvoices(client((path) => {
      if (path.includes('/accounts/')) return { invoices: [{ invoice: { id: 1, friendly_id: 'fee', state: 'paid', currency: 'USD' } }, { invoice: { id: 2, friendly_id: 'use', state, currency: 'USD' } }] };
      if (path.endsWith('/services.json')) return { services: [{ service: { id: 1, system_name: 'api' } }] };
      if (path.endsWith('/metrics.json')) return { metrics: [{ metric: { id: 5, system_name: 'hits' } }] };
      return { line_items: [{ line_item: lines[/invoices\/(\d)/.exec(path)![1]!] }] };
    }), ['a'], period, [{ plan: 'p', metric: 'hits' }]);
  } },
  // Metronome's drafts are read, and compared as drafts; what it cannot read is left out.
  metronome: { final: 'FINALIZED', open: ['other-credit-type', 'fraction', 'prorated'], read: (state) => {
    const inv = (id: string, type: string, product_id: string, quantity: number, total: number, over: object = {}, line: object = {}) => ({ id, customer_id: 'u', status: 'FINALIZED', type: 'USAGE', total, credit_type: USD, start_timestamp: period.start, end_timestamp: period.end, line_items: [{ name: id, type, product_id, quantity, total, credit_type: USD, ...line }], ...over });
    const use = state === 'other-credit-type' ? inv('use', 'usage', 'api', 1000, 10000, { credit_type: { id: 'x', name: 'Tokens' } })
      : state === 'fraction' ? inv('use', 'usage', 'api', 1000, 10000.5)
        : inv('use', 'usage', 'api', 1000, 10000, {}, state === 'prorated' ? { is_prorated: true } : {});
    return fetchMetronomeInvoices(client(() => ({ data: [inv('fee', 'scheduled', 'pro', 1, 5000), use], next_page: null })) as never, { a: 'u' }, period, [{ plan: 'p', product: 'api' }]);
  } },
};

const found = (read: Read) => reconcileRevenue({
  period, aggregation: 'sum', detectedAt: '2026-02-02T00:00:00Z', plan: { name: 'p', model: { currency: 'usd', baseFee: '50.00', usage: { type: 'per_unit', unitPrice: '0.10' } } },
  usage: [{ id: 'e1', customer: 'a', quantity: '1000', timestamp: '2026-01-10T00:00:00Z' }], providerTotals: { a: '1000' }, invoices: read.invoices, invoicesHeldBack: read.heldBack,
});

describe('an invoice that is not final beside one that is', () => {
  for (const [name, p] of Object.entries(PROVIDERS)) {
    for (const state of p.open) {
      it(`${name}, ${state}: left out, said so, and nothing reported as unbilled`, async () => {
        const read = await p.read(state);
        expect(Object.keys(read.heldBack)).toEqual(['a']);
        expect(read.heldBack.a).toContain('use');
        expect(read.warnings.join('\n')).toContain('use');
        const r = found(read);
        expect(r.discrepancies).toEqual([]);
        expect(r.notChecked.join('\n')).toContain('usage missing from the others is not reported as unbilled (a: ');
      });
    }
    it(`${name}, ${p.final}: read and compared, nothing held`, async () => {
      const read = await p.read(p.final);
      expect(read.heldBack).toEqual({});
      expect(read.invoices.map((i) => i.id)).toEqual(['fee', 'use']);
      expect(found(read).discrepancies).toEqual([]);
    });
  }

  it('with the fee invoice alone, and nothing held, the usage is confirmed as not billed', async () => {
    const read = await PROVIDERS.chargebee!.read('voided');
    expect(read.heldBack).toEqual({});
    expect(found(read).discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual([['confirmed', 'invoice_quantity', 10000]]);
  });
});

/**
 * The second run of the review (90f84dc): the same month where the usage is on the invoice and the reader could not
 * place it. Each provider with the customer's usage line in three forms: on a price, metric or feature no plan is linked
 * to; across the period's edge (billed from the 10th to the 10th); and with a fee alone, the real fault beside them.
 */
type Form = 'unlinked' | 'crossing' | 'fee only' | 'linked';
const SPAN = { start: '2025-12-10T00:00:00Z', end: '2026-01-10T00:00:00Z' };
const FORMS: Record<string, { says: 'other_meter' | 'unknown' | 'same_meter'; crosses: boolean; read: (form: Form) => Promise<Read> }> = {
  chargebee: { says: 'unknown', crosses: true, read: (form) => {
    const [from, to] = form === 'crossing' ? [Date.parse(SPAN.start) / 1000, Date.parse(SPAN.end) / 1000] : [S, E];
    const fee = { id: 'l_fee', date_from: S, date_to: E - 1, amount: 5000, quantity: 1, entity_type: 'plan_item_price', entity_id: 'pro', metered: false };
    const use = { id: 'l_use', date_from: from, date_to: to! - 1, amount: 10000, quantity: 1000, entity_type: 'addon_item_price', entity_id: form === 'unlinked' ? 'api-v2' : 'api', metered: true };
    return fetchChargebeeInvoices(client(() => ({ list: [{ invoice: { id: 'inv', status: 'paid', currency_code: 'USD', line_items: form === 'fee only' ? [fee] : [fee, use] } }] })), ['a'], period, [{ plan: 'p', itemPrice: 'api' }]);
  } },
  orb: { says: 'other_meter', crosses: true, read: (form) => {
    const span = form === 'crossing' ? SPAN : period;
    const fee = { id: 'l_fee', name: 'fee', quantity: 1, subtotal: '50.00', start_date: period.start, end_date: period.end, adjustments: [], price: { price_type: 'fixed_price', billable_metric: null } };
    const use = { id: 'l_use', name: 'use', quantity: 1000, subtotal: '100.00', start_date: span.start, end_date: span.end, adjustments: [], price: { price_type: 'usage_price', billable_metric: { id: form === 'unlinked' ? 'bm_v2' : 'bm' } } };
    return fetchOrbInvoices(client(() => ({ data: [{ id: 'inv', invoice_number: 'inv', currency: 'USD', status: 'paid', line_items: form === 'fee only' ? [fee] : [fee, use] }], pagination_metadata: { has_more: false, next_cursor: null } })), ['a'], period, [{ plan: 'p', billableMetric: 'bm' }]);
  } },
  lago: { says: 'other_meter', crosses: true, read: (form) => {
    const span = form === 'crossing' ? { start: SPAN.start, end: '2026-01-09T23:59:59Z' } : { start: period.start, end: '2026-01-31T23:59:59Z' };
    const fee = { lago_id: 'f_fee', amount_cents: 5000, units: '1', from_date: period.start, to_date: '2026-01-31T23:59:59Z', item: { type: 'subscription', code: 'pro', name: 'pro' } };
    const use = { lago_id: 'f_use', amount_cents: 10000, units: '1000.0', from_date: span.start, to_date: span.end, item: { type: 'charge', code: form === 'unlinked' ? 'api_v2' : 'api', name: 'api' } };
    const inv = { lago_id: 'inv', number: 'inv', currency: 'USD', status: 'finalized', invoice_type: 'subscription', fees: form === 'fee only' ? [fee] : [fee, use] };
    return fetchLagoInvoices(client((path) => (path === '/invoices' ? { invoices: [inv], meta: { next_page: null } } : { invoice: inv })), ['a'], period, [{ plan: 'p', billableMetric: 'api' }]);
  } },
  openmeter: { says: 'unknown', crosses: true, read: (form) => {
    const span = form === 'crossing' ? SPAN : period;
    const fee = { id: 'fee', name: 'fee', type: 'flat_fee', totals: { amount: '50' }, period: { from: period.start, to: period.end } };
    const use = { id: 'use', name: 'use', type: 'usage_based', featureKey: form === 'unlinked' ? 'api_v2' : 'api', meteredQuantity: '1000', totals: { amount: '100' }, period: { from: span.start, to: span.end } };
    return fetchOpenMeterInvoices(client((path) => (path.endsWith('/customers') ? { items: [{ id: 'c', key: 'a' }] } : { totalCount: 1, pageSize: 100, items: [{ id: 'inv', number: 'inv', currency: 'USD', status: 'paid', lines: form === 'fee only' ? [fee] : [fee, use] }] })), ['a'], period, [{ plan: 'p', meter: 'api' }]);
  } },
  polar: { says: 'same_meter', crosses: true, read: (form) => {
    const span = form === 'crossing' ? SPAN : period;
    const fee = { id: 'fee', label: 'fee', amount: 5000, proration: false, product_price_id: 'pr_fee', start_timestamp: period.start, end_timestamp: period.end };
    const use = { id: 'use', label: 'use', amount: 10000, proration: false, product_price_id: form === 'unlinked' ? 'pr_api_v2' : 'pr_api', start_timestamp: span.start, end_timestamp: span.end };
    return fetchPolarInvoices(client((path) => (path.startsWith('/v1/products/')
      ? { id: 'prod', prices: [{ id: 'pr_fee', amount_type: 'fixed' }, { id: 'pr_api', amount_type: 'metered_unit', meter_id: 'm' }, { id: 'pr_api_v2', amount_type: 'metered_tiers', meter_id: 'm' }] }
      : { items: [{ id: 'inv', invoice_number: 'inv', product_id: 'prod', currency: 'usd', status: 'paid', items: form === 'fee only' ? [fee] : [fee, use] }], pagination: { max_page: 1 } })), ['a'], period, [{ plan: 'p', meter: 'm', price: 'pr_api' }]);
  } },
  // 3scale bills calendar months: a line never crosses one.
  threescale: { says: 'other_meter', crosses: false, read: (form) => fetchThreescaleInvoices(client((path) => {
    if (path.includes('/accounts/')) return { invoices: [{ invoice: { id: 1, friendly_id: 'inv', state: 'paid', currency: 'USD' } }] };
    if (path.endsWith('/services.json')) return { services: [{ service: { id: 1, system_name: 'api' } }] };
    if (path.endsWith('/metrics.json')) return { metrics: [{ metric: { id: 5, system_name: 'hits' } }, { metric: { id: 6, system_name: 'hits_v2' } }] };
    const fee = { line_item: { id: 11, name: 'fee', type: 'LineItem::PlanCost', quantity: 1, cost: 50 } };
    return { line_items: form === 'fee only' ? [fee] : [fee, { line_item: { id: 22, name: 'use', type: 'LineItem::VariableCost', quantity: 1000, cost: 100, metric_id: form === 'unlinked' ? 6 : 5 } }] };
  }), ['a'], period, [{ plan: 'p', metric: 'hits' }]) },
  // Metronome's lines are all read, whatever their time: the engine says when one is not the period's.
  metronome: { says: 'unknown', crosses: false, read: (form) => {
    const fee = { name: 'fee', type: 'scheduled', product_id: 'pro', quantity: 1, total: 5000, credit_type: USD };
    const use = { name: 'use', type: 'usage', product_id: form === 'unlinked' ? 'api_v2' : 'api', quantity: 1000, total: 10000, credit_type: USD };
    const inv = { id: 'inv', customer_id: 'u', status: 'FINALIZED', type: 'USAGE', total: form === 'fee only' ? 5000 : 15000, credit_type: USD, start_timestamp: period.start, end_timestamp: period.end, line_items: form === 'fee only' ? [fee] : [fee, use] };
    return fetchMetronomeInvoices(client(() => ({ data: [inv], next_page: null })) as never, { a: 'u' }, period, [{ plan: 'p', product: 'api' }]);
  } },
};

describe('usage on an invoice that a reader cannot place is not usage that was not billed', () => {
  for (const [name, p] of Object.entries(FORMS)) {
    it(`${name}: a usage line no plan is linked to is marked, named, and nothing is claimed`, async () => {
      const read = await p.read('unlinked');
      expect(read.invoices.flatMap((i) => i.lines.filter((l) => l.unmatchedUsage).map((l) => [l.kind, l.unmatchedUsage, l.amountMinor]))).toEqual([['other', p.says, 10000]]);
      const r = found(read);
      // Before: 100.00 confirmed as not billed, on an invoice that charges 100.00 for it.
      expect(r.discrepancies).toEqual([]);
      expect(r.notChecked.join('\n')).toMatch(/they bill usage on a line that is matched to no plan, .* \(a: inv\//);
    });
    if (p.crosses) it(`${name}: a usage line across the period's edge holds the customer back, with its time`, async () => {
      const read = await p.read('crossing');
      const why = "invoice inv bills usage from 2025-12-10T00:00:00Z to 2026-01-10T00:00:00Z, across the period's edge";
      expect(read.heldBack).toEqual({ a: why });
      expect(read.warnings.filter((w) => w.includes(why))).toHaveLength(1);
      expect(read.warnings.join('\n')).toContain('--customer-periods');
      const r = found(read);
      expect(r.discrepancies).toEqual([]);
      expect(r.notChecked.join('\n')).toContain(why);
    });
    it(`${name}: a fee and no usage line at all is usage not billed; with the line linked, all is right`, async () => {
      const bare = await p.read('fee only');
      expect(bare.heldBack).toEqual({});
      // 3scale does not say whether credit paid for usage: its customers' lost usage is never confirmed.
      const known = name !== 'threescale';
      expect(found(bare).discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor, d.notKnown])).toEqual([[known ? 'confirmed' : 'potential', 'invoice_quantity', 10000, known ? undefined : ['credit']]]);
      const linked = await p.read('linked');
      expect(linked.heldBack).toEqual({});
      expect(linked.invoices.flatMap((i) => i.lines).some((l) => l.unmatchedUsage)).toBe(false);
      expect(found(linked).discrepancies).toEqual([]);
    });
  }

  it('a fee that crosses the edge holds nobody back: fees are billed in advance, and for a year', async () => {
    const line = (id: string, price_type: string, start_date: string, end_date: string, quantity: number, subtotal: string) => ({ id, name: id, quantity, subtotal, start_date, end_date, adjustments: [], price: { price_type, billable_metric: price_type === 'usage_price' ? { id: 'bm' } : null } });
    const read = await fetchOrbInvoices(client(() => ({ data: [{ id: 'inv', invoice_number: 'inv', currency: 'USD', status: 'paid', line_items: [
      line('year', 'fixed_price', '2025-06-01T00:00:00Z', '2026-06-01T00:00:00Z', 1, '600.00'), line('use', 'usage_price', period.start, period.end, 900, '90.00'), line('zero', 'usage_price', SPAN.start, SPAN.end, 0, '0.00'),
    ] }], pagination_metadata: { has_more: false, next_cursor: null } })), ['a'], period, [{ plan: 'p', billableMetric: 'bm' }]);
    expect(read.heldBack).toEqual({});
    expect(found(read).discrepancies.map((d) => [d.confidence, d.impact.amountMinor])).toEqual([['confirmed', 1000]]);
  });
  it('OpenMeter: a customer it does not know has invoices nobody read, not none', async () => {
    const read = await fetchOpenMeterInvoices(client(() => ({ items: [] })), ['a'], period, [{ plan: 'p', meter: 'api' }]);
    expect(read.heldBack).toEqual({ a: 'OpenMeter has no customer with this key, so no invoice of theirs was read' });
    // Before: 150.00 potential, as an invoice that is missing.
    expect(found(read).discrepancies).toEqual([]);
  });
  it('Polar: when the product cannot be read, an item under a price no plan names may be usage', async () => {
    const order = { id: 'inv', invoice_number: 'inv', product_id: 'prod', currency: 'usd', status: 'paid', items: [{ id: 'x', label: 'x', amount: 5000, proration: false, product_price_id: 'pr_x', start_timestamp: period.start, end_timestamp: period.end }] };
    const read = await fetchPolarInvoices(client((path) => { if (path.startsWith('/v1/products/')) throw new Error('Polar 403'); return { items: [order, { ...order, id: 'inv2', invoice_number: 'inv2' }], pagination: { max_page: 1 } }; }), ['a'], period, [{ plan: 'p', meter: 'm', price: 'pr_api' }]);
    expect(read.warnings).toEqual([expect.stringContaining('A Polar product could not be read (Polar 403)')]);
    expect(found(read).discrepancies).toEqual([]);
  });
});
