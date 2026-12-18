/**
 * Usage billed by the quarter, reconciled a month at a time. The month's usage is on an invoice that began before it or
 * is issued long after it: each reader has to list that invoice, see that it crosses the month's edge, and hold the
 * customer back. An invoice that is not listed reads as no invoice, and the month's usage as confirmed not billed
 * (OpenMeter looked back 40 days: AI financial review, 2026-12-16; the others looked 45 days past the month's end).
 * The fakes filter by date, as the real APIs do.
 */
import { describe, expect, it } from 'vitest';
import type { NormalizedInvoice } from '@kirbege/core';
import { fetchStripeInvoices } from '@kirbege/stripe';
import { fetchChargebeeInvoices, fetchLagoInvoices, fetchOpenMeterInvoices, fetchOrbInvoices, fetchPolarInvoices, type ReadOnlyClient } from '../src/index.js';
import { reconcileRevenue } from '../../core/test/known.js';

type Read = { invoices: NormalizedInvoice[]; heldBack: Record<string, string> };
type Query = Record<string, string | number>;
type Span = { start: string; end: string };
const QUARTER = { start: '2026-01-01T00:00:00Z', end: '2026-04-01T00:00:00Z' };
const MONTHS = { January: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, February: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, March: { start: '2026-03-01T00:00:00Z', end: '2026-04-01T00:00:00Z' } };
const ms = (t: string | number) => Date.parse(String(t));
const secs = (t: string) => ms(t) / 1000;
const last = (t: string) => new Date(ms(t) - 1000).toISOString().replace('.000Z', 'Z');
const client = (get: (path: string, q: Query) => unknown) => ({ get: async (path: string, q: Query = {}) => get(path, q) }) as unknown as ReadOnlyClient;

/** Each provider's reader over two invoices: the month's fee, and the quarter's usage. Both are issued when they end. */
const READERS: Record<string, (month: Span) => Promise<Read>> = {
  lago: (month) => {
    const inv = (id: string, span: Span, type: string, code: string) => ({ lago_id: id, number: id, currency: 'USD', status: 'finalized', invoice_type: 'subscription', issuing_date: span.end.slice(0, 10), fees: [{ lago_id: `f_${id}`, amount_cents: 5000, units: '500', from_date: span.start, to_date: last(span.end), item: { type, code, name: code } }] });
    const all = [inv('fee', month, 'subscription', 'pro'), inv('use', QUARTER, 'charge', 'api')];
    return fetchLagoInvoices(client((path, q) => (path === '/invoices' ? { invoices: all.filter((i) => i.issuing_date >= String(q.issuing_date_from) && i.issuing_date <= String(q.issuing_date_to)), meta: {} } : { invoice: all.find((i) => path.endsWith(i.lago_id)) })), ['a'], month, [{ plan: 'p', billableMetric: 'api' }]);
  },
  orb: (month) => {
    const inv = (id: string, span: Span, price_type: string) => ({ id, invoice_number: id, currency: 'USD', status: 'issued', invoice_date: span.end, line_items: [{ id: `l_${id}`, name: id, quantity: 500, subtotal: '50.00', start_date: span.start, end_date: span.end, adjustments: [], price: { price_type, billable_metric: price_type === 'usage_price' ? { id: 'bm' } : null } }] });
    return fetchOrbInvoices(client((_path, q) => ({ data: [inv('fee', month, 'fixed_price'), inv('use', QUARTER, 'usage_price')].filter((i) => ms(i.invoice_date) >= ms(q['invoice_date[gte]']!) && ms(i.invoice_date) < ms(q['invoice_date[lt]']!)), pagination_metadata: { has_more: false, next_cursor: null } })), ['a'], month, [{ plan: 'p', billableMetric: 'bm' }]);
  },
  chargebee: (month) => {
    const inv = (id: string, span: Span, entity_type: string, entity_id: string) => ({ invoice: { id, status: 'paid', date: secs(span.end), currency_code: 'USD', line_items: [{ id: `l_${id}`, date_from: secs(span.start), date_to: secs(span.end) - 1, amount: 5000, quantity: 500, entity_type, entity_id }] } });
    return fetchChargebeeInvoices(client((_path, q) => { const [from, to] = JSON.parse(String(q['date[between]'])) as [number, number]; return { list: [inv('fee', month, 'plan_item_price', 'pro'), inv('use', QUARTER, 'addon_item_price', 'api')].filter((i) => i.invoice.date >= from && i.invoice.date <= to) }; }), ['a'], month, [{ plan: 'p', itemPrice: 'api' }]);
  },
  polar: (month) => {
    const order = (id: string, span: Span, product_price_id: string) => ({ id, invoice_number: id, product_id: 'prod', currency: 'usd', status: 'paid', created_at: span.end, items: [{ id: `i_${id}`, label: id, amount: 5000, proration: false, product_price_id, start_timestamp: span.start, end_timestamp: span.end }] });
    return fetchPolarInvoices(client((path, q) => (path.startsWith('/v1/products/') ? { prices: [{ id: 'pr_fee', amount_type: 'fixed' }] } : { items: [order('fee', month, 'pr_fee'), order('use', QUARTER, 'pr_api')].filter((o) => ms(o.created_at) >= ms(q.created_after!) && ms(o.created_at) < ms(q.created_before!)), pagination: { max_page: 1 } })), ['a'], month, [{ plan: 'p', meter: 'm', price: 'pr_api' }]);
  },
  openmeter: (month) => {
    const inv = (id: string, span: Span, type: string, extra: object) => ({ id, number: id, currency: 'USD', status: 'paid', period: span, lines: [{ id: `l_${id}`, name: id, type, totals: { amount: '50' }, period: { from: span.start, to: span.end }, ...extra }] });
    return fetchOpenMeterInvoices(client((path, q) => {
      if (path.endsWith('/customers')) return { items: [{ id: 'c', key: 'a' }] };
      const items = [inv('fee', month, 'flat_fee', {}), inv('use', QUARTER, 'usage_based', { featureKey: 'api', meteredQuantity: '500' })].filter((i) => ms(i.period.start) >= ms(q.periodStartAfter!) && ms(i.period.start) <= ms(q.periodStartBefore!));
      return { totalCount: items.length, pageSize: 100, items };
    }), ['a'], month, [{ plan: 'p', meter: 'api' }]);
  },
  stripe: (month) => {
    const inv = (id: string, span: Span, usage: boolean) => ({ id, customer: 'a', status: 'paid', currency: 'usd', created: secs(span.end), subtotal: 5000, total: 5000, period_start: secs(span.start), period_end: secs(span.end), status_transitions: { finalized_at: secs(span.end) }, lines: { has_more: false, data: [{ id: `il_${id}`, amount: 5000, currency: 'usd', quantity: 500, description: id, period: { start: secs(span.start), end: secs(span.end) }, pricing: { type: 'price_details', price_details: { price: usage ? 'price_api' : 'price_fee' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } } }] } });
    const request = async (_method: string, path: string, q: { created: { gte: number; lt: number } }) => (path === '/v1/invoices'
      ? { data: [inv('fee', month, false), inv('use', QUARTER, true)].filter((i) => i.created >= q.created.gte && i.created < q.created.lt), has_more: false }
      : { id: path.split('/').at(-1), active: true, currency: 'usd', recurring: path.endsWith('price_api') ? { usage_type: 'metered', meter: 'mtr' } : { usage_type: 'licensed' } });
    return fetchStripeInvoices({ mode: 'test', request } as never, ['a'], month, [{ plan: 'p', price: 'price_api' }] as never) as Promise<Read>;
  },
};

const confirmed = (period: Span, read: Read) => reconcileRevenue({
  period, plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum', detectedAt: '2026-04-05T00:00:00Z',
  usage: [{ id: 'e', customer: 'a', quantity: '500', timestamp: period.start }], providerTotals: { a: '500' }, invoices: read.invoices, invoicesHeldBack: read.heldBack,
}).discrepancies.filter((d) => d.confidence === 'confirmed').map((d) => [d.cause, d.impact.amountMinor]);

describe.each(Object.keys(READERS))('%s: usage billed by the quarter', (name) => {
  it.each(Object.keys(MONTHS) as (keyof typeof MONTHS)[])('%s: the quarter\'s invoice is seen, and the customer is held back', async (which) => {
    const period = MONTHS[which];
    const read = await READERS[name]!(period);
    // (Stripe's reader hands every invoice to the engine, which sees that the line crosses the edge.)
    if (name !== 'stripe') expect(read.heldBack.a).toContain('across the period\'s edge');
    expect(confirmed(period, read)).toEqual([]);
    // The same month with no such invoice: the usage is billed nowhere, and that is found.
    expect(confirmed(period, { invoices: read.invoices.filter((i) => i.id !== 'use'), heldBack: {} })).toEqual([['invoice_quantity', 5000]]);
  });
});
