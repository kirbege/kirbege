/**
 * Orb, read-only: what a billable metric counted per customer, and the invoices. From Orb's API as described by
 * its official Node SDK (orbcorp/orb-node, read 2026-12-01).
 *
 *   - Customers are Orb's `external_customer_id`: the IDs your app uses.
 *   - Usage: `GET /subscriptions/{id}/usage` with the billable metric and the period, daily and periodic, summing
 *     the days inside the period. Orb returns quantities as JSON numbers; they are read as decimal strings.
 *   - Invoices: `GET /invoices?external_customer_id=…`, cursor-paginated, with line items. Lines are matched to
 *     the period by their own start/end dates. Amounts are decimal strings in major units; a line amount that
 *     does not fit the currency's minor unit stops that invoice from being compared.
 *   - Line `subtotal` is before adjustments: usage and fixed prices are compared on it, and each line's
 *     adjustments become discount or minimum lines.
 */
import { Decimal } from 'decimal.js';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { ReadOnlyClient, currencyDigits, ms, toMinor, type ClientOptions, subscriptionOf } from './http.js';
import { addMinor } from '@kirbege/core';

export const orbClient = (key: string | undefined, opts: ClientOptions = {}) =>
  new ReadOnlyClient('Orb', key, 'ORB_API_KEY', 'https://api.withorb.com/v1', opts);

interface Paged<T> { data: T[]; pagination_metadata?: { has_more: boolean; next_cursor: string | null } }
interface OrbSubscription { id: string; status: 'active' | 'ended' | 'upcoming'; customer?: { external_customer_id?: string | null } }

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

const inside = (from: string, to: string, period: { start: string; end: string }) => ms(from) >= ms(period.start) && ms(to) <= ms(period.end);

export async function fetchOrbUsage(
  client: ReadOnlyClient,
  billableMetric: string,
  customers: string[],
  period: { start: string; end: string },
  opts: { dimensionKey?: string } = {},
): Promise<{ totals: Record<string, string>; byValue: Record<string, Record<string, string>>; warnings: string[]; unread: Record<string, string> }> {
  const totals: Record<string, string> = {};
  const byValue: Record<string, Record<string, string>> = {};
  const warnings: string[] = [];
  const unread: Record<string, string> = {};
  for (const customer of customers) {
    const subs = (await all<OrbSubscription>(client, '/subscriptions', { 'external_customer_id[]': [customer] })).filter((s) => s.status !== 'upcoming');
    if (subs.length === 0) {
      warnings.push(`${customer} has no Orb subscription: their usage is not compared (check the customer ID; if it is right, nothing bills their usage).`);
      unread[customer] = 'no Orb subscription';
      continue;
    }
    let sum = new Decimal(0);
    for (const sub of subs) {
      const query = {
        billable_metric_id: billableMetric, timeframe_start: period.start, timeframe_end: period.end, granularity: 'day', view_mode: 'periodic',
        ...(opts.dimensionKey ? { group_by: opts.dimensionKey } : {}),
      };
      const usage = await client.get<{ data: { billable_metric: { id: string }; metric_group?: { property_key: string; property_value: string }; usage: { quantity: number; timeframe_start: string; timeframe_end: string }[] }[] }>(`/subscriptions/${encodeURIComponent(sub.id)}/usage`, query);
      for (const series of usage.data) {
        if (series.billable_metric.id !== billableMetric) continue;
        const s = series.usage.filter((u) => inside(u.timeframe_start, u.timeframe_end, period)).reduce((t, u) => t.plus(String(u.quantity)), new Decimal(0));
        if (opts.dimensionKey && series.metric_group) {
          const v = series.metric_group.property_value;
          byValue[v] ??= {};
          byValue[v][customer] = new Decimal(byValue[v][customer] ?? 0).plus(s).toString();
        }
        sum = sum.plus(s);
      }
    }
    totals[customer] = sum.toString();
  }
  return { totals, byValue, warnings, unread };
}

interface OrbAdjustment { adjustment_type: string; amount: string }
interface OrbLine {
  id: string; name: string; quantity: number; subtotal: string; start_date: string; end_date: string; grouping?: string | null;
  adjustments?: OrbAdjustment[];
  price: { id: string; external_price_id?: string | null; price_type: 'usage_price' | 'fixed_price' | 'composite_price'; billable_metric: { id: string } | null } | null;
}
interface OrbInvoice { id: string; invoice_number: string; currency: string; status: 'issued' | 'paid' | 'synced' | 'void' | 'draft'; invoice_source: string; subscription?: { id?: string | null } | null; line_items: OrbLine[] }

export async function fetchOrbInvoices(
  client: ReadOnlyClient,
  customers: string[],
  period: { start: string; end: string },
  links: OrbPlanLink[],
): Promise<{ invoices: NormalizedInvoice[]; customerPlans: Record<string, string>; warnings: string[] }> {
  const invoices: NormalizedInvoice[] = [];
  const customerPlans: Record<string, string> = {};
  const warnings: string[] = [];
  const planOfMetric = new Map(links.map((l) => [l.billableMetric, l.plan]));
  const until = new Date(ms(period.end) + 45 * 86_400_000).toISOString();
  for (const customer of customers) {
    const list = await all<OrbInvoice>(client, '/invoices', { external_customer_id: customer, 'invoice_date[gte]': period.start, 'invoice_date[lt]': until, 'status[]': ['issued', 'paid', 'synced', 'draft'] });
    for (const inv of list) {
      const items = inv.line_items.filter((l) => inside(l.start_date, l.end_date, period));
      if (items.length === 0) continue;
      if (inv.status === 'draft') { warnings.push(`Orb invoice ${inv.invoice_number || inv.id} for ${customer} is still a draft; it is not compared until it is issued.`); continue; }
      const digits = currencyDigits(inv.currency);
      const lines: NormalizedInvoiceLine[] = [];
      let exact = true;
      const minor = (amount: string) => { const m = toMinor(amount, digits); if (m === null) exact = false; return m ?? 0; };
      for (const l of items) {
        const metric = l.price?.billable_metric?.id;
        const linePeriod = { period: { start: l.start_date, end: l.end_date } };
        if (l.price?.price_type === 'usage_price' && metric && planOfMetric.has(metric)) {
          customerPlans[customer] ??= planOfMetric.get(metric)!;
          lines.push({ id: l.id, kind: 'usage', description: l.name, quantity: new Decimal(String(l.quantity)).toString(), amountMinor: minor(l.subtotal), priceRef: metric, ...linePeriod, ...(l.grouping ? { dimension: l.grouping } : {}) });
        } else {
          lines.push({ id: l.id, kind: l.price?.price_type === 'fixed_price' ? 'base_fee' : 'other', description: l.name, amountMinor: minor(l.subtotal), ...linePeriod });
        }
        for (const [i, a] of (l.adjustments ?? []).entries()) {
          const kind = a.adjustment_type === 'minimum' ? 'minimum' : a.adjustment_type.endsWith('discount') ? 'discount' : 'other';
          // Orb does not document the sign: a minimum is a top-up and a discount takes off, whatever the sign.
          const amount = Math.abs(minor(a.amount));
          lines.push({ id: `${l.id}#adj${i}`, kind, description: `${l.name}: ${a.adjustment_type.replace(/_/g, ' ')}`, amountMinor: kind === 'discount' ? -amount : amount });
        }
      }
      if (!exact) { warnings.push(`Orb invoice ${inv.invoice_number || inv.id} has amounts finer than the ${inv.currency.toUpperCase()} minor unit; it is not compared.`); continue; }
      invoices.push({ id: inv.invoice_number || inv.id, customer, period, currency: inv.currency.toLowerCase(), status: inv.status, ...subscriptionOf([inv.subscription?.id]), lines, totalMinor: lines.reduce((s, x) => addMinor(s, x.amountMinor), 0), source: 'orb' });
    }
  }
  return { invoices, customerPlans, warnings };
}
