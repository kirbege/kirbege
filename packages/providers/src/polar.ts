/**
 * Polar, read-only. From Polar's OpenAPI specification (api.polar.sh/openapi.json, version 2026-10).
 *
 *   - Customers are Polar's `external_customer_id`: your own IDs.
 *   - Usage: `GET /v1/meters/{id}/quantities` per customer, in daily buckets; buckets that start inside the
 *     period are summed. Quantities are JSON numbers; they are read as decimal strings.
 *   - Invoices are Polar orders (`GET /v1/orders?external_customer_id=…`). Order items have an amount in the
 *     currency's minor unit, a price and a service period, but no quantity: usage charges are therefore priced
 *     at what the meter counted, and the report says so.
 *   - Polar's sandbox (sandbox-api.polar.sh) holds test data only: reading it needs no consent. The production
 *     API does.
 *
 * Checked against Polar's own source (polarsource/polar, commit 4dcc4ee, 2026-12-01):
 *   - Daily buckets come from generate_series(start, end, 1 day) and events are filtered with >= start and
 *     <= end (meter/service.py): the bucket stamped at the period's end holds only events at exactly that
 *     instant, so buckets are summed for [start, end).
 *   - A metered order item bills consumed units minus the customer's meter credits (billing_entry/service.py):
 *     give the plan the same allowance as includedUnits, or the credits show up as a pricing difference.
 */
import { Decimal } from 'decimal.js';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { ReadOnlyClient, ms, type ClientOptions, subscriptionOf } from './http.js';
import { addMinor, exactMinor } from '@kirbege/core';

export const POLAR_SANDBOX = 'https://sandbox-api.polar.sh';

export const polarClient = (key: string | undefined, opts: ClientOptions = {}) => {
  const base = opts.baseUrl ?? 'https://api.polar.sh';
  return new ReadOnlyClient('Polar', key, 'POLAR_ACCESS_TOKEN', base, { ...opts, baseUrl: base, testData: base.replace(/\/+$/, '') === POLAR_SANDBOX });
};

/** A Polar plan link: the meter (ID) and the metered price (ID) whose order items are this plan's usage charges. */
export interface PolarPlanLink { plan: string; meter: string; price?: string }

export function polarPlanLinks(file: TestFile): PolarPlanLink[] {
  return Object.entries(file.plans).flatMap(([plan, p]) => (p.polar?.meter ? [{ plan, meter: p.polar.meter, ...(p.polar.price ? { price: p.polar.price } : {}) }] : []));
}

export async function fetchPolarUsage(
  client: ReadOnlyClient,
  meter: string,
  customers: string[],
  period: { start: string; end: string },
): Promise<{ totals: Record<string, string>; byValue: Record<string, Record<string, string>>; warnings: string[]; unread: Record<string, string> }> {
  const totals: Record<string, string> = {};
  const warnings: string[] = [];
  const unread: Record<string, string> = {};
  for (const customer of customers) {
    try {
      const res = await client.get<{ quantities: { timestamp: string; quantity: number }[] }>(`/v1/meters/${encodeURIComponent(meter)}/quantities`, {
        start_timestamp: period.start, end_timestamp: period.end, interval: 'day', timezone: 'UTC', external_customer_id: customer,
      });
      totals[customer] = res.quantities.filter((q) => ms(q.timestamp) >= ms(period.start) && ms(q.timestamp) < ms(period.end))
        .reduce((s, q) => s.plus(String(q.quantity)), new Decimal(0)).toString();
    } catch (err) {
      if ((err as { status?: number }).status === 404) { warnings.push(`Polar has no customer "${customer}"; their usage could not be read and is not compared.`); unread[customer] = 'no such Polar customer'; continue; }
      throw err;
    }
  }
  return { totals, byValue: {}, warnings, unread };
}

interface Item { id: string; label: string; amount: number; proration: boolean; product_price_id: string | null; start_timestamp: string | null; end_timestamp: string | null }
interface Order { id: string; status: string; currency: string; invoice_number: string | null; billing_reason: string; subscription_id?: string | null; discount_amount: number; subtotal_amount: number; items: Item[] }

export async function fetchPolarInvoices(
  client: ReadOnlyClient,
  customers: string[],
  period: { start: string; end: string },
  links: PolarPlanLink[],
): Promise<{ invoices: NormalizedInvoice[]; customerPlans: Record<string, string>; warnings: string[] }> {
  const invoices: NormalizedInvoice[] = [];
  const customerPlans: Record<string, string> = {};
  const warnings: string[] = [];
  const planOfPrice = new Map(links.filter((l) => l.price).map((l) => [l.price!, l.plan]));
  if (planOfPrice.size === 0) warnings.push('No Polar plan names its metered price (plans.<name>.polar.price): usage charges on Polar orders cannot be told apart from other items.');
  for (const customer of customers) {
    for (let page = 1; ; page++) {
      const res = await client.get<{ items: Order[]; pagination: { max_page: number } }>('/v1/orders/', {
        external_customer_id: customer, created_after: period.start, created_before: new Date(ms(period.end) + 45 * 86_400_000).toISOString(), page, limit: 100,
      });
      for (const o of res.items) {
        if (o.status === 'void') continue;
        const items = o.items.filter((i) => i.start_timestamp && i.end_timestamp && ms(i.start_timestamp) >= ms(period.start) && ms(i.end_timestamp) <= ms(period.end));
        if (items.length === 0) continue;
        if (o.status === 'draft') { warnings.push(`Polar order ${o.invoice_number ?? o.id} for ${customer} is still a draft; it is not compared.`); continue; }
        const lines: NormalizedInvoiceLine[] = items.map((i) => {
          const linePeriod = { period: { start: i.start_timestamp!, end: i.end_timestamp! } };
          const plan = i.product_price_id ? planOfPrice.get(i.product_price_id) : undefined;
          if (plan) {
            customerPlans[customer] ??= plan;
            return { id: i.id, kind: 'usage', description: i.label, amountMinor: exactMinor(i.amount, `Polar order ${o.invoice_number ?? o.id} item ${i.id}`), priceRef: i.product_price_id!, ...linePeriod };
          }
          return { id: i.id, kind: i.proration ? 'other' : 'base_fee', description: i.label, amountMinor: exactMinor(i.amount, `Polar order ${o.invoice_number ?? o.id} item ${i.id}`), ...linePeriod };
        });
        // Polar discounts are order-wide.
        if (o.discount_amount) lines.push({ id: `${o.id}#discount`, kind: 'discount', description: 'Discount', amountMinor: -exactMinor(o.discount_amount, `Polar order ${o.invoice_number ?? o.id} discount`) });
        invoices.push({ id: o.invoice_number ?? o.id, customer, period, currency: o.currency.toLowerCase(), status: o.status, ...subscriptionOf([o.subscription_id]), lines, totalMinor: lines.reduce((s, x) => addMinor(s, x.amountMinor), 0), source: 'polar' });
      }
      if (page >= (res.pagination?.max_page ?? 1)) break;
    }
  }
  return { invoices, customerPlans, warnings };
}
