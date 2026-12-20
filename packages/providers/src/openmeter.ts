/**
 * OpenMeter (open source, or OpenMeter Cloud), read-only. From OpenMeter's OpenAPI specification
 * (openmeterio/openmeter api/openapi.yaml, read 2026-12-01).
 *
 *   - Usage: `GET /api/v1/meters/{meter}/query`, per subject (the customer key your app sends as the event's
 *     `subject`), in daily windows. Only windows wholly inside the period are summed: the API's `to` is
 *     inclusive, and summing whole UTC days avoids counting an event at midnight in two periods.
 *   - A meter that takes the largest, the smallest, the latest, the average or the unique values is one number for the
 *     period, not a sum of its days (`aggregation` on `GET /api/v1/meters/{meter}`): it is asked for without windows, which
 *     "returns a single usage aggregate for the entirety of the specified period for each subject and group".
 *   - Invoices: OpenMeter Billing, `GET /api/v1/billing/invoices?customers=…&expand=lines`. Customers are found
 *     by their key (`GET /api/v1/customers?key=…`). Usage-based lines carry the metered quantity, the amount
 *     before discounts and commitments, and their discounts; "commitment" detail lines are minimum top-ups.
 *   - Credit spent on a line is in its totals (`creditsTotal`): a credit line.
 *   - Amounts are decimal strings in major units; values are read as decimal strings, never as floats.
 *   - Self-hosted OpenMeter often has no API key: pass any value, or put the key in OPENMETER_API_KEY.
 *
 * Checked against OpenMeter's own source (openmeterio/openmeter, commit 9c8ecdc, 2026-12-01):
 *   - The query filters `time >= from AND time < to` (streaming/clickhouse/meter_query.go, timeWhere): `to` is
 *     exclusive, although the specification says inclusive. Summing whole days inside the period is right either way.
 *   - Daily windows are ClickHouse tumbleStart(time, 1 day, timezone): with windowTimeZone=UTC they are UTC days.
 *   - A commitment detail line puts its money in totals.chargesTotal and leaves totals.amount at zero
 *     (billing/rating/service/detailedline.go; stdinvoice/sanity/amounts.go rejects anything else).
 */
import { Decimal, isZero } from '@kirbege/core';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { ReadOnlyClient, creditLine, currencyDigits, billsUnits, heldInvoices, leftOutUsage, ms, toMinor, type ClientOptions, type InvoiceRead, type UsageRead, usageTally, meterKind, type MeterKind } from './http.js';
import { LONGEST_BILLING_PERIOD_DAYS, addMinor, plansBilled } from '@kirbege/core';

export const openmeterClient = (key: string | undefined, opts: ClientOptions = {}) =>
  new ReadOnlyClient('OpenMeter', key, 'OPENMETER_API_KEY', 'https://openmeter.cloud', opts);

export interface OpenMeterPlanLink { plan: string; meter: string; feature?: string }

export function openmeterPlanLinks(file: TestFile): OpenMeterPlanLink[] {
  return Object.entries(file.plans).flatMap(([plan, p]) => (p.openmeter?.meter ? [{ plan, meter: p.openmeter.meter, ...(p.openmeter.feature ? { feature: p.openmeter.feature } : {}) }] : []));
}

/** The aggregations whose days, and whose values of a dimension, add up to the period's count. */
const ADDS_UP = new Set(['SUM', 'COUNT']);

interface Row { value: number; windowStart: string; windowEnd: string; subject?: string | null; customerId?: string; groupBy?: Record<string, string | null> }

const meterPath = (meter: string) => `/api/v1/meters/${encodeURIComponent(meter)}`;
const aggregationOf = async (client: ReadOnlyClient, meter: string) => (await client.get<{ aggregation?: string }>(meterPath(meter))).aggregation;
/** How a meter counts ("SUM", "MAX", "UNIQUE_COUNT"…). */
export const fetchOpenMeterMeterKind = async (client: ReadOnlyClient, meter: string): Promise<MeterKind | undefined> => meterKind(await aggregationOf(client, meter));

export async function fetchOpenMeterUsage(
  client: ReadOnlyClient,
  meter: string,
  customers: string[],
  period: { start: string; end: string },
  opts: { dimensionKey?: string } = {},
): Promise<UsageRead> {
  const tally = usageTally('OpenMeter', customers);
  const asked = new Set(customers);
  // The meter query answers only for subjects it knows, and says nothing about the others: a subject with no row is
  // either unused or not a subject at all (a key that differs from your customer ID). Unknown, not zero.
  const seen = new Set<string>();
  const short = new Set<string>();
  const path = meterPath(meter);
  const aggregation = await aggregationOf(client, meter);
  tally.counts(meterKind(aggregation));
  // One that is not said is read as a maximum would be: asked for whole, which is right for a sum too.
  const addsUp = ADDS_UP.has((aggregation ?? '').toUpperCase());
  for (let i = 0; i < customers.length; i += 50) {
    const query = (windows: Record<string, string>, key?: string) => client.get<{ data: Row[] }>(`${path}/query`, {
      from: period.start, to: period.end, ...windows, subject: customers.slice(i, i + 50), groupBy: ['subject', ...(key ? [key] : [])],
    });
    if (!addsUp) {
      for (const r of (await query({})).data) {
        const who = r.subject ?? '';
        if (!asked.has(who)) continue;
        seen.add(who);
        tally.read(who);
        tally.add(who, r.value);
      }
      const key = opts.dimensionKey;
      if (key) for (const r of (await query({}, key)).data) if (r.groupBy?.[key]) tally.under(r.subject ?? '', r.value, r.groupBy[key]);
      continue;
    }
    const res = await query({ windowSize: 'DAY', windowTimeZone: 'UTC' }, opts.dimensionKey);
    for (const r of res.data) {
      const who = r.subject ?? '';
      if (!asked.has(who)) continue;
      seen.add(who);
      tally.read(who);
      if (ms(r.windowStart) < ms(period.start) || ms(r.windowEnd) > ms(period.end)) {
        // A day that only partly falls in the period: its usage cannot be split, so the total would be short.
        const straddles = ms(r.windowStart) < ms(period.end) && ms(r.windowEnd) > ms(period.start);
        if (straddles && !isZero(r.value)) tally.unknown(who, 'the period does not start and end on whole UTC days, which OpenMeter\'s daily windows need', short.has(who) ? undefined : `OpenMeter counts ${who}'s usage in whole UTC days, and one crosses the period's edge: not compared.`);
        if (straddles) short.add(who);
        continue;
      }
      tally.add(who, r.value, (opts.dimensionKey ? r.groupBy?.[opts.dimensionKey] : undefined) || undefined);
    }
  }
  const none = customers.filter((c) => !seen.has(c));
  const said = none.length ? `OpenMeter returned no usage for ${none.length} customer${none.length === 1 ? '' : 's'} (${none.slice(0, 5).join(', ')}${none.length > 5 ? ', ...' : ''}): unused, or not an OpenMeter subject. Not compared.` : undefined;
  none.forEach((c, n) => tally.unknown(c, 'OpenMeter returned no usage for this subject', n === 0 ? said : undefined));
  return tally.done();
}

interface Totals { amount: string; chargesTotal?: string; discountsTotal?: string; creditsTotal?: string }
interface Line {
  id: string; name: string; type?: string; featureKey?: string; quantity?: string; meteredQuantity?: string; totals: Totals;
  period?: { from: string; to: string }; rateCard?: { featureKey?: string }; category?: 'regular' | 'commitment';
  /** Who manages the line: its subscription, OpenMeter itself, or a person or API call (a one-off charge). */
  managedBy?: 'subscription' | 'system' | 'manual';
  children?: Line[];
}
interface Invoice { id: string; number?: string; currency: string; status: string; lines?: Line[] }

export async function fetchOpenMeterInvoices(
  client: ReadOnlyClient,
  customers: string[],
  period: { start: string; end: string },
  links: OpenMeterPlanLink[],
): Promise<InvoiceRead> {
  const invoices: NormalizedInvoice[] = [];
  const warnings: string[] = [];
  const { heldBack, hold } = heldInvoices();
  const plans = plansBilled('OpenMeter', links.map((l) => ({ plan: l.plan, usage: l.feature ?? l.meter })));
  // OpenMeter lists invoices by when their period starts. One billed by the quarter or the year starts long before the
  // run's period and holds usage of it: not listed, the run would say that no invoice bills that usage.
  const since = new Date(ms(period.start) - LONGEST_BILLING_PERIOD_DAYS * 86_400_000).toISOString();
  for (const key of customers) {
    // The filter matches a part of the key, in any case (OpenMeter's API specification): only the customer with exactly
    // this key is theirs. Asked for `cus_1`, the one answer can be `cus_10`.
    let customer: { id: string } | undefined;
    for (let page = 1; !customer; page++) {
      const found = await client.get<{ items: { id: string; key?: string }[]; totalCount?: number }>('/api/v1/customers', { key, page, pageSize: 100 });
      customer = found.items.find((c) => c.key === key);
      if (found.items.length === 0 || page * 100 >= (found.totalCount ?? 0)) break;
    }
    if (!customer) { warnings.push(`OpenMeter has no customer with key "${key}"; their invoices could not be read.`); hold(key, 'OpenMeter has no customer with this key, so no invoice of theirs was read'); continue; }
    const leftOut = leftOutUsage('OpenMeter', key, period);
    for (let page = 1; ; page++) {
      const res = await client.get<{ items: Invoice[]; totalCount: number; pageSize: number }>('/api/v1/billing/invoices', {
        customers: customer.id, expand: 'lines', periodStartAfter: since, periodStartBefore: period.end, page, pageSize: 100,
      });
      for (const inv of res.items) {
        if (inv.status === 'voided') continue;
        const items = (inv.lines ?? []).filter((l) => l.period && ms(l.period.from) >= ms(period.start) && ms(l.period.to) <= ms(period.end));
        for (const l of inv.lines ?? []) {
          if (items.includes(l) || l.type !== 'usage_based' || !billsUnits(l.meteredQuantity ?? l.quantity)) continue;
          leftOut.note(inv.number ?? inv.id, l.period ? ms(l.period.from) : null, l.period ? ms(l.period.to) : null, plans.has(l.featureKey ?? l.rateCard?.featureKey));
        }
        if (items.length === 0) continue;
        // A gathering invoice collects lines until it is cut into a draft: what it holds is not on an issued invoice.
        if (inv.status === 'draft' || inv.status === 'issuing' || inv.status === 'gathering') { warnings.push(`OpenMeter invoice ${inv.number ?? inv.id} for ${key} is still ${inv.status}; it is not compared until it is issued.`); hold(key, `invoice ${inv.number ?? inv.id} is ${inv.status}`); continue; }
        const digits = currencyDigits(inv.currency);
        let exact = true;
        const minor = (amount: string | undefined) => { const m = toMinor(amount ?? '0', digits); if (m === null) exact = false; return m ?? 0; };
        const lines: NormalizedInvoiceLine[] = [];
        for (const l of items) {
          const feature = l.featureKey ?? l.rateCard?.featureKey;
          const linePeriod = l.period ? { period: { start: l.period.from, end: l.period.to } } : {};
          const origin = l.managedBy === 'manual' ? { origin: 'one_off' as const } : l.managedBy === 'subscription' ? { origin: 'subscription' as const } : {};
          if (l.type === 'usage_based' && feature && plans.has(feature)) {
            plans.bills(key, feature, { quantity: l.meteredQuantity ?? l.quantity ?? '0' });
            lines.push({ id: l.id, kind: 'usage', description: l.name, quantity: new Decimal(l.meteredQuantity ?? l.quantity ?? '0').toString(), amountMinor: minor(l.totals.amount), priceRef: feature, ...linePeriod, ...origin });
          } else {
            // Usage of a feature no plan names: the line does not say which meter the feature reads.
            const unmatched = l.type === 'usage_based' && billsUnits(l.meteredQuantity ?? l.quantity) ? { ...(feature ? { priceRef: feature } : {}), unmatchedUsage: 'unknown' as const } : {};
            // A manual line is a one-off charge, not the plan's base fee: it is checked as one (engine/invoices.ts).
            const fee = l.type !== 'usage_based' && l.managedBy !== 'manual';
            lines.push({ id: l.id, kind: fee ? 'base_fee' : 'other', description: l.name, ...(fee && l.quantity ? { quantity: new Decimal(l.quantity).toString() } : {}), amountMinor: minor(l.totals.amount), ...linePeriod, ...origin, ...unmatched });
          }
          const own = lines.find((x) => x.id === l.id)!;
          for (const child of l.children ?? []) {
            // A commitment is of this line's usage alone, and another feature's is no minimum of this plan. Its money is in
            // chargesTotal; its amount is always zero (OpenMeter's own sanity check).
            if (child.category === 'commitment') lines.push({ id: child.id, kind: own.kind === 'usage' ? 'minimum' : 'other', description: child.name, amountMinor: minor(child.totals.chargesTotal ?? child.totals.amount), ...linePeriod, ...(own.kind === 'usage' ? { minimumOn: 'usage' as const } : {}) });
          }
          if (l.totals.discountsTotal && new Decimal(l.totals.discountsTotal).gt(0)) lines.push({ id: `${l.id}#discounts`, kind: 'discount', description: `${l.name}: discounts`, amountMinor: -minor(l.totals.discountsTotal), discountOn: l.type === 'usage_based' && feature && plans.has(feature) ? 'usage' : 'other' });
          lines.push(...creditLine(own, minor(l.totals.creditsTotal)));
        }
        if (!exact) { warnings.push(`OpenMeter invoice ${inv.number ?? inv.id} has amounts finer than the ${inv.currency} minor unit; it is not compared.`); hold(key, `invoice ${inv.number ?? inv.id} could not be read exactly`); continue; }
        invoices.push({ id: inv.number ?? inv.id, customer: key, period, currency: inv.currency.toLowerCase(), status: inv.status, minorUnitDigits: digits, lines, totalMinor: lines.reduce((s, x) => addMinor(s, x.amountMinor), 0), creditNotesUnread: true, source: 'openmeter' });
      }
      if (page * (res.pageSize || 100) >= res.totalCount) break;
    }
    leftOut.settle(invoices.some((i) => i.customer === key && i.lines.some((l) => l.kind === 'usage')), hold, warnings);
  }
  return { invoices, ...plans.settle(invoices.map((i) => i.customer)), warnings, heldBack };
}
