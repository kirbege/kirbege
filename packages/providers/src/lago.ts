/**
 * Lago, read-only: what a billable metric counted per customer, and the invoices. From Lago's OpenAPI
 * specification (getlago/lago-openapi, read 2026-12-01).
 *
 *   - Customers are Lago's `external_customer_id`: the IDs your app already uses, so no mapping is needed.
 *   - Usage is per subscription: `GET /customers/{id}/past_usage` for closed periods, `current_usage` for the
 *     open one, summing `charges_usage[].units` of the billable metric. Lago reports a period's end inclusively
 *     (…T23:59:59Z); Kirbege periods end exclusively.
 *   - Invoices: listed with `GET /invoices?external_customer_id=…` and read one by one (`GET /invoices/{id}`)
 *     for their fees. Fees are matched to the period by their own from_date/to_date: Lago bills usage in arrears,
 *     so January's usage is on the invoice issued in February, beside February's subscription fee.
 *   - Amounts are integers in the currency's minor unit (`amount_cents`).
 *
 * Checked against Lago's own source (getlago/lago-api, commit 1833318, 2026-12-01):
 *   - past_usage is built from the charge fees of each invoiced period (PastUsageQuery, PastUsageSerializer),
 *     so for closed periods it is what Lago invoiced, not a separate count of events; current_usage is computed
 *     from events. The report says which one was used.
 *   - Fee dates come from DateTime#iso8601 ("…T23:59:59+00:00", end of day): read with inclusiveEnd.
 *   - Units are BigDecimals serialized as strings ("1200.0", "0.12e4"): read with decimal.js.
 *   - Fee types also include `product` and `credit_purchase`, newer than the specification: read as "other".
 */
import { Decimal } from 'decimal.js';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { ReadOnlyClient, inclusiveEnd, ms, type ClientOptions, subscriptionOf } from './http.js';
import { addMinor, exactMinor } from '@kirbege/core';

export const lagoClient = (key: string | undefined, opts: ClientOptions = {}) =>
  new ReadOnlyClient('Lago', key, 'LAGO_API_KEY', 'https://api.getlago.com/api/v1', opts);

interface Meta { next_page?: number | null }
interface LagoSubscription { external_id: string; status: string; plan_code: string; started_at?: string | null; terminated_at?: string | null }
interface ChargeUsage { units: string; amount_cents: number; billable_metric: { code: string }; grouped_usage?: { units: string; grouped_by: Record<string, string | null> }[]; filters?: { units: string; values: Record<string, string[]> | null }[] }
interface UsagePeriod { from_datetime: string; to_datetime: string; currency: string; charges_usage: ChargeUsage[] }

export interface LagoPlanLink { plan: string; billableMetric: string; planCode?: string }

/** Plans with a `lago:` link. */
export function lagoPlanLinks(file: TestFile): LagoPlanLink[] {
  return Object.entries(file.plans).flatMap(([plan, p]) => (p.lago?.billableMetric ? [{ plan, billableMetric: p.lago.billableMetric, ...(p.lago.plan ? { planCode: p.lago.plan } : {}) }] : []));
}

async function all<T>(client: ReadOnlyClient, path: string, key: string, query: Record<string, string | number | string[]> = {}): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; ) {
    const res = await client.get<Record<string, unknown> & { meta?: Meta }>(path, { ...query, page, per_page: 100 });
    out.push(...((res[key] as T[] | undefined) ?? []));
    if (!res.meta?.next_page) return out;
    page = res.meta.next_page;
  }
}

const inside = (from: string, to: string, period: { start: string; end: string }) => ms(from) >= ms(period.start) && inclusiveEnd(to) <= ms(period.end);
const overlaps = (from: string, to: string, period: { start: string; end: string }) => ms(from) < ms(period.end) && inclusiveEnd(to) > ms(period.start);

/**
 * What a billable metric counted for each customer in the period. A Lago billing period that only partly
 * overlaps the reconciliation period (anniversary billing, a mid-month start) is not summed: it is named in a
 * warning, because its units cannot be split by day.
 */
export async function fetchLagoUsage(
  client: ReadOnlyClient,
  billableMetric: string,
  customers: string[],
  period: { start: string; end: string },
  opts: { now?: Date; dimensionKey?: string } = {},
): Promise<{ totals: Record<string, string>; byValue: Record<string, Record<string, string>>; warnings: string[]; note?: string; unread: Record<string, string> }> {
  const totals: Record<string, string> = {};
  // Which kind of Lago usage was summed: past_usage (what Lago invoiced) or current_usage (live, from events).
  const used = { past: false, current: false };
  const byValue: Record<string, Record<string, string>> = {};
  const warnings: string[] = [];
  const unread: Record<string, string> = {};
  const now = (opts.now ?? new Date()).getTime();
  for (const customer of customers) {
    let subs: LagoSubscription[];
    try {
      subs = await all<LagoSubscription>(client, '/subscriptions', 'subscriptions', { external_customer_id: customer, 'status[]': ['active', 'terminated'] });
    } catch (err) {
      if ((err as { status?: number }).status === 404) { warnings.push(`Lago has no customer "${customer}"; their usage could not be read and is not compared.`); unread[customer] = 'no such Lago customer'; continue; }
      throw err;
    }
    let sum = new Decimal(0);
    // A billing period that only partly overlaps this run (anniversary billing) cannot be split: the total is unknown.
    let partial = false;
    for (const sub of subs) {
      const periods: (UsagePeriod & { current?: boolean })[] = [];
      const past = await all<UsagePeriod>(client, `/customers/${encodeURIComponent(customer)}/past_usage`, 'usage_periods', { external_subscription_id: sub.external_id, billable_metric_code: billableMetric, periods_count: 24 });
      periods.push(...past);
      if (sub.status === 'active' && ms(period.end) > now - 86_400_000 * 40) {
        try {
          const cur = await client.get<{ customer_usage: UsagePeriod }>(`/customers/${encodeURIComponent(customer)}/current_usage`, { external_subscription_id: sub.external_id });
          periods.push({ ...cur.customer_usage, current: true });
        } catch (err) {
          if ((err as { status?: number }).status !== 404) throw err;
        }
      }
      for (const p of periods) {
        if (!overlaps(p.from_datetime, p.to_datetime, period)) continue;
        if (!inside(p.from_datetime, p.to_datetime, period)) {
          warnings.push(`Lago bills ${customer} (subscription ${sub.external_id}) for ${p.from_datetime} – ${p.to_datetime}, which only partly overlaps the period: ${customer}'s usage is not compared. Reconcile the same billing periods.`);
          partial = true;
          continue;
        }
        for (const c of p.charges_usage ?? []) {
          if (c.billable_metric?.code !== billableMetric) continue;
          used[p.current ? 'current' : 'past'] = true;
          sum = sum.plus(c.units);
          if (opts.dimensionKey) {
            for (const g of c.grouped_usage ?? []) {
              const v = g.grouped_by?.[opts.dimensionKey];
              if (v === undefined || v === null) continue;
              byValue[v] ??= {};
              byValue[v][customer] = new Decimal(byValue[v][customer] ?? 0).plus(g.units).toString();
            }
          }
        }
      }
    }
    if (subs.length === 0) {
      warnings.push(`${customer} has no Lago subscription: their usage is not compared (check the customer ID; if it is right, nothing bills their usage).`);
      unread[customer] = 'no Lago subscription';
    } else if (partial) {
      unread[customer] = 'Lago\'s billing period does not line up with this run\'s period';
      for (const v of Object.values(byValue)) delete v[customer];
    } else totals[customer] = sum.toString();
  }
  const note = used.past && used.current ? 'invoiced periods as Lago invoiced them, the open period as Lago counts it now'
    : used.past ? 'closed periods as Lago invoiced them' : used.current ? 'the open period as Lago counts it now' : undefined;
  return { totals, byValue, warnings, unread, ...(note ? { note } : {}) };
}

interface LagoFee {
  lago_id?: string | null; amount_cents: number; units: string; from_date?: string | null; to_date?: string | null; description?: string | null;
  invoiceable?: boolean;
  item: { type: 'charge' | 'fixed_charge' | 'add_on' | 'subscription' | 'credit' | 'commitment'; code: string; name: string; invoice_display_name?: string; grouped_by?: Record<string, string | null> | null };
}
interface LagoInvoice {
  lago_id: string; number: string; issuing_date: string; currency: string; status: string; invoice_type: string;
  coupons_amount_cents: number; credit_notes_amount_cents: number; taxes_amount_cents: number; total_amount_cents: number;
  fees?: LagoFee[];
  /** The subscriptions this invoice bills (Lago's invoice object lists them). */
  subscriptions?: { external_id?: string | null }[] | null;
}

/**
 * The invoices carrying each customer's charges for the period, normalized. Draft invoices are listed in a
 * warning and not compared: their amounts can still change.
 */
export async function fetchLagoInvoices(
  client: ReadOnlyClient,
  customers: string[],
  period: { start: string; end: string },
  links: LagoPlanLink[],
  opts: { dimensionKey?: string } = {},
): Promise<{ invoices: NormalizedInvoice[]; customerPlans: Record<string, string>; warnings: string[] }> {
  const invoices: NormalizedInvoice[] = [];
  const customerPlans: Record<string, string> = {};
  const warnings: string[] = [];
  const planOfMetric = new Map(links.map((l) => [l.billableMetric, l.plan]));
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  // Arrears: a period's usage is invoiced when it closes, so look a little past its end.
  const from = day(ms(period.start));
  const to = day(ms(period.end) + 45 * 86_400_000);
  for (const customer of customers) {
    const list = await all<LagoInvoice>(client, '/invoices', 'invoices', { external_customer_id: customer, issuing_date_from: from, issuing_date_to: to });
    for (const summary of list) {
      if (summary.status === 'voided' || summary.status === 'deleted' || summary.status === 'failed') continue;
      if (summary.invoice_type === 'credit' || summary.invoice_type === 'add_on' || summary.invoice_type === 'one_off') continue;
      const { invoice: inv } = await client.get<{ invoice: LagoInvoice }>(`/invoices/${encodeURIComponent(summary.lago_id)}`);
      const fees = (inv.fees ?? []).filter((f) => f.invoiceable !== false && (f.from_date && f.to_date ? inside(f.from_date, f.to_date, period) : false));
      if (fees.length === 0) continue;
      if (inv.status === 'draft' || inv.status === 'pending') {
        warnings.push(`Lago invoice ${inv.number} for ${customer} is still ${inv.status}; it is not compared until it is finalized.`);
        continue;
      }
      const lines: NormalizedInvoiceLine[] = fees.map((f, i) => {
        const id = f.lago_id ?? `${inv.lago_id}#${i}`;
        const description = f.item.invoice_display_name || f.item.name || f.description || f.item.code;
        const z = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z');
        const linePeriod = f.from_date && f.to_date ? { period: { start: z(ms(f.from_date)), end: z(inclusiveEnd(f.to_date)) } } : {};
        if (f.item.type === 'charge' && planOfMetric.has(f.item.code)) {
          customerPlans[customer] ??= planOfMetric.get(f.item.code)!;
          const v = opts.dimensionKey ? f.item.grouped_by?.[opts.dimensionKey] : undefined;
          // Lago serializes units as Ruby BigDecimals ("1200.0", "0.12e4"): normalize them.
          return { id, kind: 'usage', description, quantity: new Decimal(f.units).toString(), amountMinor: exactMinor(f.amount_cents, `Lago invoice ${inv.number || inv.lago_id} fee ${id}`), priceRef: f.item.code, ...linePeriod, ...(v ? { dimension: v } : {}) };
        }
        const kind = f.item.type === 'subscription' ? 'base_fee' : f.item.type === 'commitment' ? 'minimum' : f.item.type === 'credit' ? 'credit' : 'other';
        return { id, kind, description, amountMinor: exactMinor(f.amount_cents, `Lago invoice ${inv.number || inv.lago_id} fee ${id}`), ...linePeriod };
      });
      // Coupons and credit notes are invoice-wide in Lago; the share of an invoice that is this period's.
      if (inv.coupons_amount_cents) lines.push({ id: `${inv.lago_id}#coupons`, kind: 'discount', description: 'Coupons', amountMinor: -exactMinor(inv.coupons_amount_cents, `Lago invoice ${inv.number || inv.lago_id} coupons`) });
      if (inv.credit_notes_amount_cents) lines.push({ id: `${inv.lago_id}#credit_notes`, kind: 'credit', description: 'Credit notes', amountMinor: -exactMinor(inv.credit_notes_amount_cents, `Lago invoice ${inv.number || inv.lago_id} credit notes`) });
      invoices.push({
        id: inv.number || inv.lago_id, customer, period, currency: inv.currency.toLowerCase(), status: inv.status, ...subscriptionOf((inv.subscriptions ?? []).map((s) => s.external_id)), lines,
        totalMinor: lines.reduce((s, l) => addMinor(s, l.amountMinor), 0), source: 'lago',
      });
    }
  }
  return { invoices, customerPlans, warnings };
}
