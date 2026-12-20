/**
 * Chargebee (Product Catalog 2.0), read-only. From Chargebee's OpenAPI specification (chargebee/openapi,
 * chargebee_api_v2_pc_v2_spec, read 2026-12-01).
 *
 *   - The site address says whether data is live: `https://<site>-test.chargebee.com` is a test site and needs
 *     no consent; any other site is live and needs it. The API key is sent with Basic auth, as Chargebee asks.
 *   - Customers are Chargebee customer IDs: Chargebee lets you set them to your own IDs, which most integrations do.
 *     Otherwise use a customer map.
 *   - Usage: metered item prices record usage per subscription (`GET /usages`, filtered by subscription, item
 *     price and usage date). Quantities are decimal strings. Two rules of the specification (read again 2026-12-16;
 *     not run against a Chargebee site): usage is billed only where its date falls in a time the subscription was
 *     `active` or `non_renewing`, and the item says what is billed of its records, their sum, the last or the largest
 *     (`usage_calculation`, read from the item price's item; where it is not said, the site's own setting applies, which
 *     the API does not show).
 *   - Invoices: `GET /invoices` per customer, with line items. Metered lines of the plan's item price carry the
 *     quantity (`quantity_in_decimal` when set) and amount in the currency's minor unit; service dates are
 *     date_from/date_to (Unix seconds). Discounts are per line, and promotional credits are among them
 *     (`line_item_discounts`): those are read as credit.
 */
import { Decimal, isZero } from '@kirbege/core';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { ReadOnlyClient, type ClientOptions, billsUnits, creditLine, heldInvoices, leftOutUsage, ms, subscriptionOf, type InvoiceRead, type Span, type UsageRead, refundedElsewhere, usageTally, meterKind, type MeterKind } from './http.js';
import { LONGEST_BILLING_PERIOD_DAYS, addMinor, exactMinor, plansBilled } from '@kirbege/core';

export const chargebeeClient = (key: string | undefined, site: string | undefined, opts: ClientOptions = {}) => {
  const base = opts.baseUrl ?? (site ? `https://${site}.chargebee.com/api/v2` : undefined);
  if (!base) throw new Error('Which Chargebee site? Set CHARGEBEE_SITE (for example "acme" or "acme-test").');
  const test = /^https:\/\/[a-z0-9-]+-test\.chargebee\.com\//i.test(`${base.replace(/\/+$/, '')}/`);
  return new ReadOnlyClient('Chargebee', key, 'CHARGEBEE_API_KEY', base, { ...opts, baseUrl: base, basicAuth: true, testData: test });
};

const CHARGEBEE_ZERO = new Set(['clp', 'isk', 'jpy', 'krw', 'mga', 'pyg', 'vnd', 'xaf', 'xof', 'xpf']);
/**
 * The decimals Chargebee's integer amounts have: none for the currencies its list marks as zero-decimal
 * (chargebee.com/docs/2.0/supported-currencies.html), and two for every other, the three-decimal ones included
 * (apidocs.chargebee.com/docs/api/currencies). Both read 2026-12-15.
 */
export const chargebeeDigits = (currency: string) => (CHARGEBEE_ZERO.has(currency.toLowerCase()) ? 0 : 2);

export interface ChargebeePlanLink { plan: string; itemPrice: string }

export function chargebeePlanLinks(file: TestFile): ChargebeePlanLink[] {
  return Object.entries(file.plans).flatMap(([plan, p]) => (p.chargebee?.itemPrice ? [{ plan, itemPrice: p.chargebee.itemPrice }] : []));
}

const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);

async function list<T>(client: ReadOnlyClient, path: string, key: string, query: Record<string, string | number>): Promise<T[]> {
  const out: T[] = [];
  let offset: string | undefined;
  do {
    const res = await client.get<{ list: Record<string, T>[]; next_offset?: string }>(path, { ...query, limit: 100, ...(offset ? { offset } : {}) });
    out.push(...res.list.map((e) => e[key]!));
    offset = res.next_offset;
  } while (offset);
  return out;
}

interface Subscription {
  id: string; status: string; started_at?: number | null; activated_at?: number | null; trial_end?: number | null;
  /** When it was cancelled, or is set to be. */
  cancelled_at?: number | null;
  /** When it was paused, or is set to be. */
  pause_date?: number | null;
}

/**
 * The time in the period Chargebee bills a subscription's usage of: null for none of it, 'unknown' where the dates it
 * gives do not say. They tell of the last change only: one that became active again inside the period was not before
 * that, for a time nobody can tell.
 */
function activeTime(s: Subscription, period: { start: string; end: string }): Span | null | 'unknown' {
  if (s.status === 'future') return null;
  const seconds = (t: number | null | undefined, otherwise: number) => (t === undefined || t === null ? otherwise : t * 1000);
  const [start, end] = [ms(period.start), ms(period.end)];
  const from = Math.max(start, seconds(s.started_at, start), seconds(s.trial_end, start));
  if (s.status === 'in_trial' && !s.trial_end) return null;
  if ((s.status === 'cancelled' && !s.cancelled_at) || s.status === 'transferred') return 'unknown';
  const to = Math.min(end, seconds(s.cancelled_at, end), s.status === 'paused' && !s.pause_date ? start : seconds(s.pause_date, end));
  if (to <= from) return null;
  // Active again: later than its start and its trial's end, by more than the time a change takes to go through.
  const again = seconds(s.activated_at, start);
  return again > from + 86_400_000 && again < to ? 'unknown' : { from, to };
}

type Calculation = 'sum_of_usages' | 'last_usage' | 'max_usage';

/** How Chargebee counts the records of this item price: undefined where the API does not say. A reason, where no record is billed under it. */
async function countedHow(client: ReadOnlyClient, itemPrice: string): Promise<{ item?: string; how?: Calculation; none?: string }> {
  const read = async <T>(path: string, key: string): Promise<T | undefined> => {
    try {
      return (await client.get<Record<string, T>>(path))[key];
    } catch (err) {
      if ((err as { status?: number }).status === 404) return undefined;
      throw err;
    }
  };
  const price = await read<{ item_id?: string }>(`/item_prices/${encodeURIComponent(itemPrice)}`, 'item_price');
  if (!price) return { none: `Chargebee does not show the item price ${itemPrice}` };
  const item = price.item_id ? await read<{ metered?: boolean; usage_calculation?: Calculation }>(`/items/${encodeURIComponent(price.item_id)}`, 'item') : undefined;
  if (item?.metered === false) return { none: `${itemPrice} is not a metered item price` };
  return { ...(price.item_id ? { item: price.item_id } : {}), ...(item?.usage_calculation ? { how: item.usage_calculation } : {}) };
}

/** How an item price's usage records are counted (its item's `usage_calculation`). */
export const fetchChargebeeMeterKind = async (client: ReadOnlyClient, itemPrice: string): Promise<MeterKind | undefined> => meterKind((await countedHow(client, itemPrice)).how);

interface Usage { quantity: string; item_price_id: string; usage_date?: number }

/** What these records of one subscription come to, counted this way; null where two last ones have the same time. */
function counted(usages: Usage[], how: Calculation): Decimal | null {
  const units = usages.map((u) => new Decimal(u.quantity));
  if (units.length === 0) return new Decimal(0);
  if (how === 'sum_of_usages') return units.reduce((s, q) => s.plus(q));
  if (how === 'max_usage') return Decimal.max(...units);
  const latest = Math.max(...usages.map((u) => u.usage_date ?? 0));
  const last = units.filter((_q, i) => (usages[i]!.usage_date ?? 0) === latest);
  return last.every((q) => q.eq(last[0]!)) ? last[0]! : null;
}

export async function fetchChargebeeUsage(
  client: ReadOnlyClient,
  itemPrice: string,
  customers: string[],
  period: { start: string; end: string },
): Promise<UsageRead> {
  const tally = usageTally('Chargebee', customers);
  // usage_date[between] is inclusive at both ends: stop one second before the period's end.
  const between = `[${secs(period.start)},${secs(period.end) - 1}]`;
  const { item, how, none } = await countedHow(client, itemPrice);
  tally.counts(meterKind(how));
  if (none) {
    customers.forEach((c, i) => tally.unknown(c, none, i === 0 ? `${none}: no usage record is billed under it, so no customer's usage is compared. Check the plan's chargebee.itemPrice.` : undefined));
    return tally.done();
  }
  let unsaid = false;
  for (const customer of customers) {
    const subs = await list<Subscription>(client, '/subscriptions', 'subscription', { 'customer_id[is]': customer });
    if (subs.length === 0) {
      // Unknown, not zero: no subscription is as often a wrong customer ID as usage nobody bills.
      tally.unknown(customer, 'no Chargebee subscription', `${customer} has no Chargebee subscription: their usage is not compared (check the customer ID; if it is right, nothing bills their usage).`);
      continue;
    }
    const spans: Span[] = [];
    for (const s of subs) {
      const active = activeTime(s, period);
      const all = (await list<Usage>(client, '/usages', 'usage', { 'subscription_id[is]': s.id, 'item_price_id[is]': itemPrice, 'usage_date[between]': between })).filter((u) => u.item_price_id === itemPrice);
      if (active === 'unknown') {
        // One that ended, nobody can tell when, and has no usage here is not one of this period's.
        if (all.length === 0 && s.status !== 'active' && s.status !== 'non_renewing') continue;
        tally.unknown(customer, 'Chargebee does not say when their subscription was active in this period', `Chargebee bills usage only of the time a subscription was active, and does not say when ${s.id} of ${customer} (${s.status}) was in this period: their usage is not compared.`);
        continue;
      }
      const billed = active ? all.filter((u) => u.usage_date === undefined || (u.usage_date * 1000 >= active.from && u.usage_date * 1000 < active.to)) : [];
      const outside = all.filter((u) => !billed.includes(u) && !isZero(u.quantity));
      for (const u of outside) tally.notBilled(customer, { units: new Decimal(u.quantity), at: { from: u.usage_date! * 1000, to: u.usage_date! * 1000 }, on: `subscription ${s.id}` });
      if (outside.length) tally.warn(`Chargebee holds ${outside.length === 1 ? 'a usage record' : `${outside.length} usage records`} for ${customer} (${outside.reduce((t, u) => t.plus(u.quantity), new Decimal(0)).toString()} units) dated when subscription ${s.id} was not active: it stores such records and does not bill them, so they are not counted.`);
      if (!active) continue;
      spans.push(active);
      tally.part(customer, s.id);
      const ways = (how ? [how] : ['sum_of_usages', 'last_usage', 'max_usage'] as const).map((w) => counted(billed, w));
      const units = ways[0];
      if (!units || ways.some((w) => !w?.eq(units))) {
        tally.unknown(customer, how ? 'Chargebee bills the last usage record, and two of them have the same time' : 'Chargebee does not say how it counts this item\'s usage records');
        unsaid ||= !how;
        continue;
      }
      tally.add(customer, units, undefined, s.id);
    }
    if (spans.length === 0) {
      tally.unknown(customer, 'no Chargebee subscription was active in this period', `${customer} has no Chargebee subscription that was active in this period: their usage is not compared (Chargebee bills none of it).`);
      tally.ran(customer, [], period);
      continue;
    }
    tally.ran(customer, spans, period);
    // A list of the usage records in the period, read to its last page: none is no usage.
    tally.read(customer);
  }
  if (unsaid) tally.warn(`Chargebee does not say how it counts the usage records of item ${item ?? itemPrice} (their sum, the last or the largest): the item has no usage calculation of its own, and the API does not show the site's. Customers with several records that differ are not compared. Set the item's usage calculation in Chargebee, or compare the invoices with your records instead.`);
  return tally.done();
}

interface LineItem {
  id: string; date_from: number; date_to: number; quantity?: number; quantity_in_decimal?: string; amount: number; metered?: boolean;
  subscription_id?: string | null; discount_amount?: number; item_level_discount_amount?: number; entity_type: string; entity_id?: string; description?: string;
}
interface Invoice {
  id: string; status: string; currency_code: string; amount_paid?: number; subscription_id?: string | null; line_items?: LineItem[];
  /** Every deduction, line by line: discounts and coupons, and credit spent on the line. */
  line_item_discounts?: { line_item_id: string; discount_type: string; discount_amount: number }[];
  /** Credit from credit notes, used on the whole invoice. */
  credits_applied?: number;
  /** Credit notes made for this invoice: taken off what is due on it, or given back once it was paid. */
  adjustment_credit_notes?: CreditNote[]; issued_credit_notes?: CreditNote[];
}
interface CreditNote { cn_total?: number; cn_status?: string; cn_reason_code?: string; cn_create_reason_code?: string }
/** Chargebee writes off an invoice nobody paid with a credit note too: nothing was given back, and the price was not corrected. */
const givenBack = (n: CreditNote) => n.cn_status !== 'voided' && ![n.cn_reason_code, n.cn_create_reason_code].some((r) => /^write[ _]?off$/i.test(r ?? ''));
/** The deductions that are credit the customer held, not a lower price. */
const CREDITS = new Set(['promotional_credits', 'prorated_credits']);

export async function fetchChargebeeInvoices(
  client: ReadOnlyClient,
  customers: string[],
  period: { start: string; end: string },
  links: ChargebeePlanLink[],
): Promise<InvoiceRead> {
  const invoices: NormalizedInvoice[] = [];
  const warnings: string[] = [];
  const { heldBack, hold } = heldInvoices();
  const plans = plansBilled('Chargebee', links.map((l) => ({ plan: l.plan, usage: l.itemPrice })));
  const start = secs(period.start);
  const end = secs(period.end);
  for (const customer of customers) {
    // Usage billed by the quarter or the year is invoiced long after the month it is of.
    const list_ = await list<Invoice>(client, '/invoices', 'invoice', { 'customer_id[is]': customer, 'date[between]': `[${start},${end + LONGEST_BILLING_PERIOD_DAYS * 86_400}]` });
    const leftOut = leftOutUsage('Chargebee', customer, period);
    for (const inv of list_) {
      if (inv.status === 'voided') continue;
      // A service period ending at 23:59:59 is read as ending at the next midnight.
      const until = (l: LineItem) => (l.date_to % 60 === 59 ? l.date_to + 1 : l.date_to);
      const items = (inv.line_items ?? []).filter((l) => l.date_from >= start && until(l) <= end);
      const units = (l: LineItem) => l.quantity_in_decimal ?? l.quantity;
      for (const l of inv.line_items ?? []) {
        const linked = plans.has(l.entity_id);
        if (items.includes(l) || !(linked || l.metered) || !billsUnits(units(l))) continue;
        leftOut.note(inv.id, l.date_from * 1000, until(l) * 1000, linked);
      }
      if (items.length === 0) continue;
      if (inv.status === 'pending') { warnings.push(`Chargebee invoice ${inv.id} for ${customer} is still pending; it is not compared until it is closed.`); hold(customer, `invoice ${inv.id} is pending`); continue; }
      const lines: NormalizedInvoiceLine[] = [];
      for (const l of items) {
        const linePeriod = { period: { start: new Date(l.date_from * 1000).toISOString().replace('.000Z', 'Z'), end: new Date(until(l) * 1000).toISOString().replace('.000Z', 'Z') } };
        // An invoice can hold several subscriptions (consolidated invoicing): the line names its own.
        const part = l.subscription_id ?? inv.subscription_id ?? undefined;
        if (l.entity_id && plans.has(l.entity_id)) {
          plans.bills(customer, l.entity_id, { quantity: units(l) ?? null });
          lines.push({ id: l.id, kind: 'usage', description: l.description ?? l.entity_id!, quantity: new Decimal(l.quantity_in_decimal ?? String(l.quantity ?? 0)).toString(), amountMinor: exactMinor(l.amount, `Chargebee invoice ${inv.id} line ${l.id}`), priceRef: l.entity_id, ...linePeriod, ...(part ? { subscription: part } : {}) });
        } else {
          // A metered item price no plan names: Chargebee does not say on the line what usage it counts.
          const unmatched = l.metered && billsUnits(units(l)) ? { ...(l.entity_id ? { priceRef: l.entity_id } : {}), unmatchedUsage: 'unknown' as const } : {};
          const fee = l.entity_type === 'plan_item_price' && !l.metered;
          const seats = fee ? units(l) : undefined;
          lines.push({ id: l.id, kind: fee ? 'base_fee' : 'other', description: l.description ?? l.entity_id ?? l.entity_type, ...(seats != null ? { quantity: new Decimal(String(seats)).toString() } : {}), amountMinor: exactMinor(l.amount, `Chargebee invoice ${inv.id} line ${l.id}`), ...linePeriod, ...(fee && part ? { subscription: part } : {}), ...unmatched });
        }
        // Promotional credits are among the line's deductions: they paid for it, and are no discount.
        const deductions = (inv.line_item_discounts ?? []).filter((d) => d.line_item_id === l.id);
        const sum = (ds: typeof deductions) => ds.reduce((s, d) => addMinor(s, exactMinor(d.discount_amount, `Chargebee invoice ${inv.id} line ${l.id} discount`)), 0);
        const spent = sum(deductions.filter((d) => CREDITS.has(d.discount_type)));
        // discount_amount is all that was taken off the line, the item-level discount in it included (Chargebee's
        // OpenAPI specification, read 2026-12-16: "Total discounts for this line").
        const off = spent ? addMinor(sum(deductions), -spent) : exactMinor(l.discount_amount ?? l.item_level_discount_amount ?? 0, `Chargebee invoice ${inv.id} line ${l.id} discount`);
        const own = lines.at(-1)!;
        if (off) lines.push({ id: `${l.id}#discount`, kind: 'discount', description: `${l.description ?? 'line'}: discount`, amountMinor: -off, discountOn: own.kind === 'usage' ? 'usage' : 'other' });
        lines.push(...creditLine(own, spent));
      }
      const credited = [...(inv.adjustment_credit_notes ?? []), ...(inv.issued_credit_notes ?? [])].filter(givenBack).reduce((s, n) => addMinor(s, exactMinor(n.cn_total ?? 0, `Chargebee invoice ${inv.id} credit note`)), 0);
      invoices.push({ id: inv.id, customer, period, currency: inv.currency_code.toLowerCase(), status: inv.status, ...((inv.amount_paid ?? (inv.status === 'paid' ? 1 : 0)) > 0 ? { refundsUnread: refundedElsewhere('Chargebee') } : {}), ...subscriptionOf([inv.subscription_id]), ...(inv.credits_applied ? { creditUnknown: 'credit from credit notes paid for part of it' } : {}), minorUnitDigits: chargebeeDigits(inv.currency_code), lines, totalMinor: lines.reduce((s, x) => addMinor(s, x.amountMinor), 0), ...(credited ? { creditNotesMinor: credited } : {}), source: 'chargebee' });
    }
    leftOut.settle(invoices.some((i) => i.customer === customer && i.lines.some((l) => l.kind === 'usage')), hold, warnings);
  }
  return { invoices, ...plans.settle(invoices.map((i) => i.customer)), warnings, heldBack };
}
