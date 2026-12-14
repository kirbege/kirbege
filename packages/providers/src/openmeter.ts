/**
 * OpenMeter (open source, or OpenMeter Cloud), read-only. From OpenMeter's OpenAPI specification
 * (openmeterio/openmeter api/openapi.yaml, read 2026-12-01).
 *
 *   - Usage: `GET /api/v1/meters/{meter}/query`, per subject (the customer key your app sends as the event's
 *     `subject`), in daily windows. Only windows wholly inside the period are summed: the API's `to` is
 *     inclusive, and summing whole UTC days avoids counting an event at midnight in two periods.
 *   - Invoices: OpenMeter Billing, `GET /api/v1/billing/invoices?customers=…&expand=lines`. Customers are found
 *     by their key (`GET /api/v1/customers?key=…`). Usage-based lines carry the metered quantity, the amount
 *     before discounts and commitments, and their discounts; "commitment" detail lines are minimum top-ups.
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
import { Decimal } from 'decimal.js';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { ReadOnlyClient, currencyDigits, ms, toMinor, type ClientOptions } from './http.js';
import { addMinor } from '@kirbege/core';

export const openmeterClient = (key: string | undefined, opts: ClientOptions = {}) =>
  new ReadOnlyClient('OpenMeter', key, 'OPENMETER_API_KEY', 'https://openmeter.cloud', opts);

export interface OpenMeterPlanLink { plan: string; meter: string; feature?: string }

export function openmeterPlanLinks(file: TestFile): OpenMeterPlanLink[] {
  return Object.entries(file.plans).flatMap(([plan, p]) => (p.openmeter?.meter ? [{ plan, meter: p.openmeter.meter, ...(p.openmeter.feature ? { feature: p.openmeter.feature } : {}) }] : []));
}

interface Row { value: number; windowStart: string; windowEnd: string; subject?: string | null; customerId?: string; groupBy?: Record<string, string | null> }

export async function fetchOpenMeterUsage(
  client: ReadOnlyClient,
  meter: string,
  customers: string[],
  period: { start: string; end: string },
  opts: { dimensionKey?: string } = {},
): Promise<{ totals: Record<string, string>; byValue: Record<string, Record<string, string>>; warnings: string[]; unread: Record<string, string> }> {
  const totals: Record<string, Decimal> = Object.fromEntries(customers.map((c) => [c, new Decimal(0)]));
  // The meter query answers only for subjects it knows, and says nothing about the others: a subject with no row is
  // either unused or not a subject at all (a key that differs from your customer ID). Unknown, not zero.
  const seen = new Set<string>();
  const partial = new Set<string>();
  const byValue: Record<string, Record<string, string>> = {};
  for (let i = 0; i < customers.length; i += 50) {
    const res = await client.get<{ data: Row[] }>(`/api/v1/meters/${encodeURIComponent(meter)}/query`, {
      from: period.start, to: period.end, windowSize: 'DAY', windowTimeZone: 'UTC',
      subject: customers.slice(i, i + 50), groupBy: ['subject', ...(opts.dimensionKey ? [opts.dimensionKey] : [])],
    });
    for (const r of res.data) {
      const who = r.subject ?? '';
      if (!(who in totals)) continue;
      seen.add(who);
      if (ms(r.windowStart) < ms(period.start) || ms(r.windowEnd) > ms(period.end)) {
        // A day that only partly falls in the period: its usage cannot be split, so the total would be short.
        const straddles = ms(r.windowStart) < ms(period.end) && ms(r.windowEnd) > ms(period.start);
        if (straddles && Number(r.value) !== 0) partial.add(who);
        continue;
      }
      const v = new Decimal(String(r.value));
      totals[who] = totals[who]!.plus(v);
      const g = opts.dimensionKey ? r.groupBy?.[opts.dimensionKey] : undefined;
      if (g) { byValue[g] ??= {}; byValue[g][who] = new Decimal(byValue[g][who] ?? 0).plus(v).toString(); }
    }
  }
  const unread: Record<string, string> = Object.fromEntries(customers.filter((c) => !seen.has(c)).map((c) => [c, 'OpenMeter returned no usage for this subject']));
  for (const c of partial) unread[c] = 'the period does not start and end on whole UTC days, which OpenMeter\'s daily windows need';
  const warnings = Object.keys(unread).length ? [`OpenMeter returned no usage for ${Object.keys(unread).length} customer${Object.keys(unread).length === 1 ? '' : 's'} (${Object.keys(unread).slice(0, 5).join(', ')}${Object.keys(unread).length > 5 ? ', ...' : ''}): unused, or not an OpenMeter subject. Not compared.`] : [];
  return { totals: Object.fromEntries(Object.entries(totals).filter(([c]) => seen.has(c) && !partial.has(c)).map(([c, v]) => [c, v.toString()])), byValue, warnings, unread };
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
): Promise<{ invoices: NormalizedInvoice[]; customerPlans: Record<string, string>; warnings: string[] }> {
  const invoices: NormalizedInvoice[] = [];
  const customerPlans: Record<string, string> = {};
  const warnings: string[] = [];
  const planOfFeature = new Map(links.flatMap((l) => [[l.feature ?? l.meter, l.plan] as const]));
  for (const key of customers) {
    const found = await client.get<{ items: { id: string; key?: string }[] }>('/api/v1/customers', { key, pageSize: 2 });
    const customer = found.items.find((c) => c.key === key) ?? (found.items.length === 1 ? found.items[0] : undefined);
    if (!customer) { warnings.push(`OpenMeter has no customer with key "${key}"; their invoices could not be read.`); continue; }
    for (let page = 1; ; page++) {
      const res = await client.get<{ items: Invoice[]; totalCount: number; pageSize: number }>('/api/v1/billing/invoices', {
        customers: customer.id, expand: 'lines', periodStartAfter: new Date(ms(period.start) - 40 * 86_400_000).toISOString(), periodStartBefore: period.end, page, pageSize: 100,
      });
      for (const inv of res.items) {
        if (['voided', 'gathering'].includes(inv.status)) continue;
        const items = (inv.lines ?? []).filter((l) => l.period && ms(l.period.from) >= ms(period.start) && ms(l.period.to) <= ms(period.end));
        if (items.length === 0) continue;
        if (inv.status === 'draft' || inv.status === 'issuing') { warnings.push(`OpenMeter invoice ${inv.number ?? inv.id} for ${key} is still ${inv.status}; it is not compared until it is issued.`); continue; }
        const digits = currencyDigits(inv.currency);
        let exact = true;
        const minor = (amount: string | undefined) => { const m = toMinor(amount ?? '0', digits); if (m === null) exact = false; return m ?? 0; };
        const lines: NormalizedInvoiceLine[] = [];
        for (const l of items) {
          const feature = l.featureKey ?? l.rateCard?.featureKey;
          const linePeriod = l.period ? { period: { start: l.period.from, end: l.period.to } } : {};
          const origin = l.managedBy === 'manual' ? { origin: 'one_off' as const } : l.managedBy === 'subscription' ? { origin: 'subscription' as const } : {};
          if (l.type === 'usage_based' && feature && planOfFeature.has(feature)) {
            customerPlans[key] ??= planOfFeature.get(feature)!;
            lines.push({ id: l.id, kind: 'usage', description: l.name, quantity: new Decimal(l.meteredQuantity ?? l.quantity ?? '0').toString(), amountMinor: minor(l.totals.amount), priceRef: feature, ...linePeriod, ...origin });
            for (const child of l.children ?? []) {
              // A commitment's money is in chargesTotal; its amount is always zero (OpenMeter's own sanity check).
              if (child.category === 'commitment') lines.push({ id: child.id, kind: 'minimum', description: child.name, amountMinor: minor(child.totals.chargesTotal ?? child.totals.amount) });
            }
          } else {
            // A manual line is a one-off charge, not the plan's base fee: it is checked as one (engine/invoices.ts).
            lines.push({ id: l.id, kind: l.type === 'usage_based' || l.managedBy === 'manual' ? 'other' : 'base_fee', description: l.name, amountMinor: minor(l.totals.amount), ...linePeriod, ...origin });
          }
          if (l.totals.discountsTotal && new Decimal(l.totals.discountsTotal).gt(0)) lines.push({ id: `${l.id}#discounts`, kind: 'discount', description: `${l.name}: discounts`, amountMinor: -minor(l.totals.discountsTotal) });
        }
        if (!exact) { warnings.push(`OpenMeter invoice ${inv.number ?? inv.id} has amounts finer than the ${inv.currency} minor unit; it is not compared.`); continue; }
        invoices.push({ id: inv.number ?? inv.id, customer: key, period, currency: inv.currency.toLowerCase(), status: inv.status, lines, totalMinor: lines.reduce((s, x) => addMinor(s, x.amountMinor), 0), source: 'openmeter' });
      }
      if (page * (res.pageSize || 100) >= res.totalCount) break;
    }
  }
  return { invoices, customerPlans, warnings };
}
