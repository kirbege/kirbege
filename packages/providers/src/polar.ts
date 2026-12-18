/**
 * Polar, read-only. From Polar's OpenAPI specification (api.polar.sh/openapi.json, version 2026-10).
 *
 *   - Customers are Polar's `external_customer_id`: your own IDs.
 *   - Usage: `GET /v1/meters/{id}/quantities` per customer, in daily buckets; buckets that start inside the
 *     period are summed. Quantities are JSON numbers; they are read as decimal strings.
 *   - A meter that takes the largest, the smallest, the average or the unique values (`aggregation.func` on
 *     `GET /v1/meters/{id}`) is one number for the period, not a sum of its days: its `total` is read instead.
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
 *   - Read again on 2026-12-16 (main): each bucket holds the whole of its UTC day, also where the period starts or ends
 *     inside that day. Such a period's usage is not known. `total` is the meter's own aggregation over all of the period:
 *     over the events from start to end for an average or unique values, over the days' figures for a largest or smallest.
 *     Both ends are included, so it is asked for up to the last millisecond of the period.
 *   - A metered order item bills consumed units minus the customer's meter credits (billing_entry/service.py):
 *     give the plan the same allowance as includedUnits, or the credits show up as a pricing difference.
 *   - An item does not say whether its price is a metered one. For a price no plan names, the order's product is read
 *     (`GET /v1/products/{id}`, API reference read 2026-12-15): its metered prices carry the meter they bill
 *     (`amount_type` metered_unit or metered_tiers, `meter_id`).
 */
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { ReadOnlyClient, heldInvoices, leftOutUsage, shareByAmount, ms, type ClientOptions, type InvoiceRead, subscriptionOf, type UsageRead, usageTally, meterKind, type MeterKind } from './http.js';
import { LONGEST_BILLING_PERIOD_DAYS, addMinor, exactMinor, plansBilled } from '@kirbege/core';

const DAY_MS = 86_400_000;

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

const meterPath = (meter: string) => `/v1/meters/${encodeURIComponent(meter)}`;
const funcOf = async (client: ReadOnlyClient, meter: string) => (await client.get<{ aggregation?: { func?: string } }>(meterPath(meter))).aggregation?.func;
/** How a meter counts ("sum", "count", "max", "unique"…). */
export const fetchPolarMeterKind = async (client: ReadOnlyClient, meter: string): Promise<MeterKind | undefined> => meterKind(await funcOf(client, meter));

export async function fetchPolarUsage(
  client: ReadOnlyClient,
  meter: string,
  customers: string[],
  period: { start: string; end: string },
): Promise<UsageRead> {
  const tally = usageTally('Polar', customers);
  const path = meterPath(meter);
  const func = await funcOf(client, meter);
  tally.counts(meterKind(func));
  const addsUp = func === 'sum' || func === 'count';
  const wholeDays = ms(period.start) % DAY_MS === 0 && ms(period.end) % DAY_MS === 0;
  // An average and unique values are worked out from the events themselves; everything else from whole days.
  if (!wholeDays && func !== 'avg' && func !== 'unique') {
    const why = 'the period does not start and end on whole UTC days, which Polar\'s daily figures need';
    customers.forEach((c, n) => tally.unknown(c, why, n === 0 ? `Polar counts usage in whole UTC days, and this period (${period.start} to ${period.end}) starts or ends inside one: usage is not compared.` : undefined));
    return tally.done();
  }
  const end = addsUp ? period.end : new Date(ms(period.end) - 1).toISOString();
  for (const customer of customers) {
    try {
      const res = await client.get<{ quantities: { timestamp: string; quantity: number }[]; total?: number }>(`${path}/quantities`, {
        start_timestamp: period.start, end_timestamp: end, interval: 'day', timezone: 'UTC', external_customer_id: customer,
      });
      if (!addsUp) {
        if (typeof res.total === 'number' && res.quantities.length > 0) { tally.add(customer, res.total); tally.read(customer); }
        continue;
      }
      for (const q of res.quantities) if (ms(q.timestamp) >= ms(period.start) && ms(q.timestamp) < ms(period.end)) tally.add(customer, q.quantity);
      // Polar lists every day asked for, with 0 for a day without usage: no day at all is no answer.
      if (res.quantities.length > 0) tally.read(customer);
    } catch (err) {
      if ((err as { status?: number }).status === 404) { tally.unknown(customer, 'no such Polar customer', `Polar has no customer "${customer}"; their usage could not be read and is not compared.`); continue; }
      throw err;
    }
  }
  return tally.done();
}

interface Item { id: string; label: string; amount: number; proration: boolean; product_price_id: string | null; start_timestamp: string | null; end_timestamp: string | null }
interface Order { id: string; status: string; product_id?: string | null; currency: string; invoice_number: string | null; billing_reason: string; subscription_id?: string | null; discount_amount: number; subtotal_amount: number; items: Item[]; /** Given back since, without the tax on it. */ refunded_amount?: number | null; /** The customer's balance used on it, or a debt of theirs added. */ applied_balance_amount?: number | null }

export async function fetchPolarInvoices(
  client: ReadOnlyClient,
  customers: string[],
  period: { start: string; end: string },
  links: PolarPlanLink[],
): Promise<InvoiceRead> {
  const invoices: NormalizedInvoice[] = [];
  const warnings: string[] = [];
  const { heldBack, hold } = heldInvoices();
  const meters = new Set(links.map((l) => l.meter));
  // What each price on a product bills, read once a product: a meter (its ID), or a fixed amount (null).
  const pricesOf = new Map<string, Map<string, string | null>>();
  let unreadable: string | undefined;
  /** Whether an item under a price no plan names is usage, and of which meter; undefined for a fixed fee. */
  const usageUnder = async (o: Order, price: string): Promise<NormalizedInvoiceLine['unmatchedUsage']> => {
    const product = o.product_id ?? undefined;
    if (product && !pricesOf.has(product)) {
      try {
        const p = await client.get<{ prices?: { id: string; amount_type: string; meter_id?: string }[] }>(`/v1/products/${encodeURIComponent(product)}`);
        pricesOf.set(product, new Map((p.prices ?? []).map((x) => [x.id, x.amount_type.startsWith('metered') ? x.meter_id ?? '' : null])));
      } catch (err) {
        // A token without products:read, or a product that is gone: what its prices bill stays unknown.
        unreadable ??= (err as Error).message;
        pricesOf.set(product, new Map());
      }
    }
    const meter = product ? pricesOf.get(product)!.get(price) : undefined;
    if (meter === null) return undefined;
    return meter ? (meters.has(meter) ? 'same_meter' : 'other_meter') : 'unknown';
  };
  const priced = links.filter((l) => l.price);
  const plans = plansBilled('Polar', priced.map((l) => ({ plan: l.plan, usage: l.price! })));
  if (priced.length === 0) warnings.push('No Polar plan names its metered price (plans.<name>.polar.price): usage charges on Polar orders cannot be told apart from other items.');
  // Usage billed by the quarter or the year is on an order made long after the month it is of.
  const until = new Date(ms(period.end) + LONGEST_BILLING_PERIOD_DAYS * 86_400_000).toISOString();
  for (const customer of customers) {
    const leftOut = leftOutUsage('Polar', customer, period);
    for (let page = 1; ; page++) {
      const res = await client.get<{ items: Order[]; pagination: { max_page: number } }>('/v1/orders/', {
        external_customer_id: customer, created_after: period.start, created_before: until, page, limit: 100,
      });
      for (const o of res.items) {
        if (o.status === 'void') continue;
        const items = o.items.filter((i) => i.start_timestamp && i.end_timestamp && ms(i.start_timestamp) >= ms(period.start) && ms(i.end_timestamp) <= ms(period.end));
        for (const i of o.items) {
          if (items.includes(i) || !i.product_price_id || !plans.has(i.product_price_id)) continue;
          leftOut.note(o.invoice_number ?? o.id, i.start_timestamp ? ms(i.start_timestamp) : null, i.end_timestamp ? ms(i.end_timestamp) : null, true);
        }
        if (items.length === 0) continue;
        if (o.status === 'draft') { warnings.push(`Polar order ${o.invoice_number ?? o.id} for ${customer} is still a draft; it is not compared.`); hold(customer, `order ${o.invoice_number ?? o.id} is a draft`); continue; }
        const unmatched = new Map<string, NormalizedInvoiceLine['unmatchedUsage']>();
        for (const i of items) if (i.product_price_id && !plans.has(i.product_price_id)) unmatched.set(i.id, await usageUnder(o, i.product_price_id));
        const lines: NormalizedInvoiceLine[] = items.map((i) => {
          const linePeriod = { period: { start: i.start_timestamp!, end: i.end_timestamp! } };
          if (i.product_price_id && plans.has(i.product_price_id)) {
            // Polar gives no quantity on an order's item: one that bills nothing is told by its amount.
            plans.bills(customer, i.product_price_id, { quantity: i.amount });
            return { id: i.id, kind: 'usage', description: i.label, amountMinor: exactMinor(i.amount, `Polar order ${o.invoice_number ?? o.id} item ${i.id}`), priceRef: i.product_price_id, ...linePeriod };
          }
          const usage = unmatched.get(i.id);
          return { id: i.id, kind: i.proration || usage ? 'other' : 'base_fee', description: i.label, amountMinor: exactMinor(i.amount, `Polar order ${o.invoice_number ?? o.id} item ${i.id}`), ...linePeriod, ...(usage ? { priceRef: i.product_price_id!, unmatchedUsage: usage } : {}) };
        });
        // Polar discounts are for the whole order, which can bill other time as well: the part that is this period's.
        const discount = exactMinor(o.discount_amount ?? 0, `Polar order ${o.invoice_number ?? o.id} discount`);
        const off = shareByAmount(discount, items.map((i) => i.amount), o.items.map((i) => i.amount), `Polar order ${o.invoice_number ?? o.id} discount`);
        if (off) lines.push({ id: `${o.id}#discount`, kind: 'discount', description: off === discount ? 'Discount' : 'Discount, the part for this period\'s items', amountMinor: -off });
        // And a refund, the same way.
        const back = shareByAmount(exactMinor(o.refunded_amount ?? 0, `Polar order ${o.invoice_number ?? o.id} refund`), items.map((i) => i.amount), o.items.map((i) => i.amount), `Polar order ${o.invoice_number ?? o.id} refund`);
        invoices.push({ id: o.invoice_number ?? o.id, customer, period, currency: o.currency.toLowerCase(), status: o.status, ...subscriptionOf([o.subscription_id]), ...(o.applied_balance_amount ? { creditUnknown: 'the customer\'s balance was applied to it, and Polar does not say to which of its items' } : {}), lines, totalMinor: lines.reduce((s, x) => addMinor(s, x.amountMinor), 0), ...(back > 0 ? { creditNotesMinor: back } : {}), source: 'polar' });
      }
      if (page >= (res.pagination?.max_page ?? 1)) break;
    }
    leftOut.settle(true, hold, warnings);
  }
  if (unreadable) warnings.push(`A Polar product could not be read (${unreadable}): whether an order item under a price no plan names is usage or a fixed fee is not known, so it is read as usage that may be this plan's. A token with products:read settles it.`);
  return { invoices, ...plans.settle(invoices.map((i) => i.customer)), warnings, heldBack };
}
