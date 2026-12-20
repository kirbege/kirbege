/**
 * Orb, read-only: what a billable metric counted per customer, and the invoices. From Orb's API as described by
 * its official Node SDK (orbcorp/orb-node, read 2026-12-01).
 *
 *   - Customers are Orb's `external_customer_id`: the IDs your app uses.
 *   - Usage: `GET /subscriptions/{id}/usage` with the billable metric and the period. Asked for with no granularity, Orb
 *     gives one figure for all of the time, which is right for every metric; its days add up to it only where the metric
 *     is a sum or a count ("decomposable", docs.withorb.com/api-reference/subscription/fetch-subscription-usage, read
 *     2026-12-17). Orb does not say which a metric is, so the days are read too, and compared with the one figure. Orb
 *     returns quantities as JSON numbers; they are read as decimal strings.
 *   - Invoices: `GET /invoices?external_customer_id=…`, cursor-paginated, with line items. Lines are matched to
 *     the period by their own start/end dates. Amounts are decimal strings in major units; a line amount that
 *     does not fit the currency's minor unit stops that invoice from being compared.
 *   - Line `subtotal` is before adjustments: usage and fixed prices are compared on it, and each line's
 *     adjustments become discount or minimum lines. A minimum is of one price, or of several, with an even part on each
 *     line it applies to (docs.withorb.com, how invoices are calculated, read 2026-12-16): it is this plan's where it is on
 *     the plan's usage, and the fee counts towards it only where the fee's line has a part of it too. Prepaid credit spent on a line (`credits_applied`) is a credit line.
 *   - Threshold invoices (`invoice_source` partial) bill the subscription's usage so far, each time it reaches an amount;
 *     the period's own invoice bills all of it and takes off what they billed (`partially_invoiced_amount`). That one is
 *     compared (docs.withorb.com/invoicing/threshold-invoicing, read 2026-12-16; not run against an account with them).
 *   - A price can be in a currency of the account's own (credits): its quantity is compared, its amount is not money.
 */
import { Decimal, isZero } from '@kirbege/core';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { ReadOnlyClient, billedAhead, creditLine, currencyDigits, billsUnits, crossesEdge, heldInvoices, leftOutUsage, ms, toMinor, type ClientOptions, type InvoiceRead, subscriptionOf, type UsageRead, refundedElsewhere, usageTally } from './http.js';
import { LONGEST_BILLING_PERIOD_DAYS, addMinor, exactMinor, plansBilled } from '@kirbege/core';

export const orbClient = (key: string | undefined, opts: ClientOptions = {}) =>
  new ReadOnlyClient('Orb', key, 'ORB_API_KEY', 'https://api.withorb.com/v1', opts);

interface Paged<T> { data: T[]; pagination_metadata?: { has_more: boolean; next_cursor: string | null } }
interface OrbSubscription {
  id: string; status: 'active' | 'ended' | 'upcoming'; customer?: { external_customer_id?: string | null };
  /** When Orb starts and stops billing for it (its API reference, read 2026-12-16). */
  start_date?: string | null; end_date?: string | null;
}

export interface OrbPlanLink { plan: string; billableMetric: string }

export function orbPlanLinks(file: TestFile): OrbPlanLink[] {
  return Object.entries(file.plans).flatMap(([plan, p]) => (p.orb?.billableMetric ? [{ plan, billableMetric: p.orb.billableMetric }] : []));
}

async function all<T>(client: ReadOnlyClient, path: string, query: Record<string, string | number | string[]>): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  do {
    const page: Paged<T> = await client.get<Paged<T>>(path, { ...query, limit: 100, ...(cursor ? { cursor } : {}) });
    out.push(...page.data);
    cursor = page.pagination_metadata?.has_more ? page.pagination_metadata.next_cursor : null;
  } while (cursor);
  return out;
}

interface OrbSeries { billable_metric: { id: string }; metric_group?: { property_key: string; property_value: string }; usage: { quantity: number; timeframe_start: string; timeframe_end: string }[] }

const inside = (from: string, to: string, period: { start: string; end: string }) => ms(from) >= ms(period.start) && ms(to) <= ms(period.end);

export async function fetchOrbUsage(
  client: ReadOnlyClient,
  billableMetric: string,
  customers: string[],
  period: { start: string; end: string },
  opts: { dimensionKey?: string } = {},
): Promise<UsageRead> {
  const tally = usageTally('Orb', customers);
  /** Whether days add up to the whole: undefined until one subscription with usage on several days shows it. */
  let addsUp: boolean | undefined;
  for (const customer of customers) {
    const subs = (await all<OrbSubscription>(client, '/subscriptions', { 'external_customer_id[]': [customer] })).filter((s) => s.status !== 'upcoming');
    if (subs.length === 0) {
      tally.unknown(customer, 'no Orb subscription', `${customer} has no Orb subscription: their usage is not compared (check the customer ID; if it is right, nothing bills their usage).`);
      continue;
    }
    // The time each was billed for inside the period: what one that ended before it counts is nothing, and no loss.
    const ran = subs.map((sub) => ({ sub, from: Math.max(ms(period.start), sub.start_date ? ms(sub.start_date) : ms(period.start)), to: Math.min(ms(period.end), sub.end_date ? ms(sub.end_date) : ms(period.end)) })).filter((s) => s.to > s.from);
    if (ran.length === 0) {
      tally.unknown(customer, 'no Orb subscription in this period', `${customer} has no Orb subscription in this period: their usage is not compared (Orb bills none of it).`);
      continue;
    }
    tally.ran(customer, ran, period);
    for (const { sub } of ran) {
      tally.part(customer, sub.id);
      const query = {
        billable_metric_id: billableMetric, timeframe_start: period.start, timeframe_end: period.end, view_mode: 'periodic',
        ...(opts.dimensionKey ? { group_by: opts.dimensionKey } : {}),
      };
      const read = async (windows: Record<string, string>) => (await client.get<{ data: OrbSeries[] }>(`/subscriptions/${encodeURIComponent(sub.id)}/usage`, { ...query, ...windows })).data.filter((s) => s.billable_metric.id === billableMetric);
      const ours = await read({});
      const daily = await read({ granularity: 'day' });
      // Orb cuts the first and the last day to the times asked for, so for an account in another time zone no day
      // should cross the period's edge. (Its example: asked from 05:00, with
      // days that start at 08:00, the first is 05:00 to 08:00. docs.withorb.com/api-reference/subscription/
      // fetch-subscription-usage, read 2026-12-15; not tried on a live account.)
      const within = (series: OrbSeries) => series.usage.filter((u) => inside(u.timeframe_start, u.timeframe_end, period));
      const total = (series: OrbSeries) => within(series).reduce((t, u) => t.plus(String(u.quantity)), new Decimal(0));
      for (const series of ours) tally.add(customer, total(series), opts.dimensionKey ? series.metric_group?.property_value : undefined, sub.id);
      for (const series of [...ours, ...daily]) {
        // Should a day, or all of the time, come uncut all the same, what it counted cannot be split.
        const edge = series.usage.find((u) => u.quantity !== 0 && crossesEdge(ms(u.timeframe_start), ms(u.timeframe_end), period));
        if (edge) tally.unknown(customer, 'Orb counts their days across the period\'s edge', `Orb counts usage for ${customer} from ${edge.timeframe_start} to ${edge.timeframe_end}, across the period's edge: it cannot be split, and their usage is not compared.`);
        if (edge || !daily.includes(series) || within(series).filter((u) => u.quantity !== 0).length < 2) continue;
        const whole = ours.find((x) => x.metric_group?.property_value === series.metric_group?.property_value);
        // (JSON numbers: a sum made in Orb and one made here may differ in the last of their digits.)
        if (whole) addsUp = addsUp !== false && total(series).minus(total(whole)).abs().lessThanOrEqualTo(Decimal.max(1, total(whole).abs()).times('1e-9'));
      }
      // Asked for one metric, Orb answers with its series. Grouped, it names the groups that have usage: none is no usage.
      if (ours.length > 0 || opts.dimensionKey) tally.read(customer);
    }
  }
  if (addsUp !== undefined) tally.counts(addsUp ? { kind: 'total', words: 'adds its days up' } : { kind: 'other', words: 'does not add its days up (it takes a largest or a last value, or counts unique ones)' });
  return tally.done();
}

interface OrbAdjustment {
  adjustment_type: string; amount: string;
  /** False where it applies to one price alone (Orb's API reference, read 2026-12-16). */
  is_invoice_level?: boolean;
}
interface OrbLine {
  id: string; name: string; quantity: number; subtotal: string; adjusted_subtotal?: string | null; start_date: string; end_date: string; grouping?: string | null;
  adjustments?: OrbAdjustment[];
  /** Prepaid credit spent on this line, taken off after the adjustments. */
  credits_applied?: string | null;
  /** What threshold invoices billed of this line before this invoice. */
  partially_invoiced_amount?: string | null;
  price: { id: string; currency?: string | null; external_price_id?: string | null; price_type: 'usage_price' | 'fixed_price' | 'composite_price'; billable_metric: { id: string } | null } | null;
}
interface OrbInvoice { id: string; invoice_number: string; currency: string; status: 'issued' | 'paid' | 'synced' | 'void' | 'draft'; invoice_source: string; subscription?: { id?: string | null } | null; line_items: OrbLine[]; credit_notes?: { total: string; voided_at: string | null }[] | null }

export async function fetchOrbInvoices(
  client: ReadOnlyClient,
  customers: string[],
  period: { start: string; end: string },
  links: OrbPlanLink[],
): Promise<InvoiceRead> {
  const invoices: NormalizedInvoice[] = [];
  const warnings: string[] = [];
  const { heldBack, hold } = heldInvoices();
  const plans = plansBilled('Orb', links.map((l) => ({ plan: l.plan, usage: l.billableMetric })));
  // Usage billed by the quarter or the year is invoiced long after the month it is of.
  const until = new Date(ms(period.end) + LONGEST_BILLING_PERIOD_DAYS * 86_400_000).toISOString();
  for (const customer of customers) {
    const list = await all<OrbInvoice>(client, '/invoices', { external_customer_id: customer, 'invoice_date[gte]': period.start, 'invoice_date[lt]': until, 'status[]': ['issued', 'paid', 'synced', 'draft'] });
    const leftOut = leftOutUsage('Orb', customer, period);
    const ahead = billedAhead('Orb', customer, 'threshold invoices');
    // Orb rounds each line; and credit spent on a threshold invoice is not on the period's own.
    let roundings = 0;
    let creditAhead = false;
    for (const inv of list) {
      const items = inv.line_items.filter((l) => inside(l.start_date, l.end_date, period));
      for (const l of inv.line_items) {
        if (items.includes(l) || (l.price?.price_type !== 'usage_price' && l.price?.price_type !== 'composite_price') || !billsUnits(l.quantity)) continue;
        leftOut.note(inv.invoice_number || inv.id, ms(l.start_date), ms(l.end_date), plans.has(l.price.billable_metric?.id));
      }
      if (items.length === 0) continue;
      if (inv.status === 'draft') { warnings.push(`Orb invoice ${inv.invoice_number || inv.id} for ${customer} is still a draft; it is not compared until it is issued.`); hold(customer, `invoice ${inv.invoice_number || inv.id} is a draft`); continue; }
      const digits = currencyDigits(inv.currency);
      const lines: NormalizedInvoiceLine[] = [];
      let exact = true;
      const unknown = new Set<string>();
      const minor = (amount: string) => { const m = toMinor(amount, digits); if (m === null) exact = false; return m ?? 0; };
      const name = inv.invoice_number || inv.id;
      if (inv.invoice_source === 'partial') {
        // The subscription's usage so far, less what the threshold invoices before it billed. Whether the period's own
        // invoice takes that off before or after this one's prepaid credit is not documented: either will do.
        const billed = (credit: boolean) => exactMinor(items.reduce((sum, l) => sum.plus(l.adjusted_subtotal ?? l.subtotal).minus(l.partially_invoiced_amount ?? 0).minus(credit ? l.credits_applied ?? 0 : 0), new Decimal(0))
          .times(new Decimal(10).pow(digits)).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(), `Orb invoice ${name}`);
        ahead.invoice(name, billed(false), billed(true));
        creditAhead ||= items.some((l) => !isZero(l.credits_applied ?? 0));
        roundings += items.length;
        continue;
      }
      let takenOff = 0;
      const units = new Set<string>();
      const planUsage = (l: OrbLine) => l.price?.price_type === 'usage_price' && plans.has(l.price.billable_metric?.id);
      // A minimum over several prices has a part on each of their lines.
      const shared = (l: OrbLine) => (l.adjustments ?? []).some((a) => a.adjustment_type === 'minimum' && a.is_invoice_level !== false);
      const usageShares = items.some((l) => planUsage(l) && shared(l));
      const feeShares = items.some((l) => l.price?.price_type === 'fixed_price' && shared(l));
      for (const l of items) {
        const metric = l.price?.billable_metric?.id;
        // Priced in a currency of the account's own (credits): its amounts, and what adjusts them, are not money.
        const unit = l.price?.currency && l.price.currency.toLowerCase() !== inv.currency.toLowerCase() ? l.price.currency : undefined;
        const amounts = { amountMinor: unit ? 0 : minor(l.subtotal), ...(unit ? { amountUnit: unit } : {}) };
        takenOff = addMinor(takenOff, minor(l.partially_invoiced_amount ?? '0'));
        const linePeriod = { period: { start: l.start_date, end: l.end_date } };
        if (l.price?.price_type === 'usage_price' && metric && plans.has(metric)) {
          plans.bills(customer, metric, { quantity: l.quantity });
          lines.push({ id: l.id, kind: 'usage', description: l.name, quantity: new Decimal(String(l.quantity)).toString(), ...amounts, priceRef: metric, ...linePeriod, ...(inv.subscription?.id ? { subscription: inv.subscription.id } : {}), ...(l.grouping ? { dimension: l.grouping } : {}) });
        } else {
          // Usage on a metric no plan names is another metric's; a composite price may hold any, and Orb names none for it.
          const type = l.price?.price_type;
          const unmatched = (type === 'usage_price' || type === 'composite_price') && billsUnits(l.quantity) ? { ...(metric ? { priceRef: metric } : {}), unmatchedUsage: type === 'usage_price' && metric ? 'other_meter' as const : 'unknown' as const } : {};
          lines.push({ id: l.id, kind: type === 'fixed_price' ? 'base_fee' : 'other', description: l.name, ...(type === 'fixed_price' && l.quantity != null ? { quantity: new Decimal(String(l.quantity)).toString() } : {}), ...amounts, ...linePeriod, ...unmatched });
        }
        if (unit) { units.add(unit); continue; }
        const own = lines.at(-1)!;
        const discountOn = own.kind === 'usage' ? 'usage' as const : 'other' as const;
        for (const [i, a] of (l.adjustments ?? []).entries()) {
          // A maximum is a cap on the price: what was over it is taken off, as a discount is.
          // A minimum of another price than the plan's usage is another charge's.
          const several = a.is_invoice_level !== false && usageShares;
          const kind = a.adjustment_type === 'minimum' ? (planUsage(l) || several ? 'minimum' : 'other') : a.adjustment_type === 'maximum' || a.adjustment_type.endsWith('discount') ? 'discount' : null;
          // One of another kind may add or take off: the invoice is not compared, rather than read the wrong way round.
          if (kind === null) { unknown.add(a.adjustment_type); continue; }
          // Orb does not document the sign: a minimum is a top-up and the others take off, whatever the sign.
          const amount = Math.abs(minor(a.amount));
          lines.push({ id: `${l.id}#adj${i}`, kind, description: `${l.name}: ${a.adjustment_type.replace(/_/g, ' ')}`, amountMinor: kind === 'discount' ? -amount : amount, ...(kind === 'discount' ? { discountOn } : {}), ...(kind === 'minimum' && !(several && feeShares) ? { minimumOn: 'usage' as const } : {}) });
        }
        lines.push(...creditLine(own, minor(l.credits_applied ?? '0')));
      }
      // Given back since: never one of the invoice's lines.
      const credited = (inv.credit_notes ?? []).filter((n) => !n.voided_at).reduce((s, n) => addMinor(s, Math.abs(minor(n.total))), 0);
      if (!exact) { warnings.push(`Orb invoice ${inv.invoice_number || inv.id} has amounts finer than the ${inv.currency.toUpperCase()} minor unit; it is not compared.`); hold(customer, `invoice ${inv.invoice_number || inv.id} could not be read exactly`); continue; }
      if (unknown.size > 0) {
        const kinds = [...unknown].join(', ');
        warnings.push(`Orb invoice ${inv.invoice_number || inv.id} for ${customer} has an adjustment Kirbege does not know (${kinds}): it is not compared.`);
        hold(customer, `invoice ${inv.invoice_number || inv.id} has an adjustment Kirbege does not know (${kinds})`);
        continue;
      }
      if (units.size > 0) warnings.push(`Orb invoice ${name} has lines priced in ${[...units].map((u) => `"${u}"`).join(', ')}, not in ${inv.currency.toUpperCase()}: their quantities are compared, their amounts are not.`);
      ahead.takes(takenOff);
      invoices.push({ id: name, customer, period, currency: inv.currency.toLowerCase(), status: inv.status, ...(inv.status === 'issued' ? {} : { refundsUnread: refundedElsewhere('Orb') }), ...subscriptionOf([inv.subscription?.id]), minorUnitDigits: digits, lines, totalMinor: lines.reduce((s, x) => addMinor(s, x.amountMinor), 0), ...(credited ? { creditNotesMinor: credited } : {}), source: 'orb' });
    }
    ahead.settle(invoices, hold, warnings, roundings);
    if (creditAhead) for (const i of invoices) if (i.customer === customer) i.creditUnknown = 'threshold invoices billed part of its usage before it and used credit of their own';
    leftOut.settle(invoices.some((i) => i.customer === customer && i.lines.some((l) => l.kind === 'usage')), hold, warnings);
  }
  return { invoices, ...plans.settle(invoices.map((i) => i.customer)), warnings, heldBack };
}
