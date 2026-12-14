/**
 * Chargebee (Product Catalog 2.0), read-only. From Chargebee's OpenAPI specification (chargebee/openapi,
 * chargebee_api_v2_pc_v2_spec, read 2026-12-01).
 *
 *   - The site address says whether data is live: `https://<site>-test.chargebee.com` is a test site and needs
 *     no consent; any other site is live and needs it. The API key is sent with Basic auth, as Chargebee asks.
 *   - Customers are Chargebee customer IDs: Chargebee lets you set them to your own IDs, which most integrations do.
 *     Otherwise use a customer map.
 *   - Usage: metered item prices record usage per subscription (`GET /usages`, filtered by subscription, item
 *     price and usage date). Quantities are decimal strings.
 *   - Invoices: `GET /invoices` per customer, with line items. Metered lines of the plan's item price carry the
 *     quantity (`quantity_in_decimal` when set) and amount in the currency's minor unit; service dates are
 *     date_from/date_to (Unix seconds). Discounts are per line.
 */
import { Decimal } from 'decimal.js';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { ReadOnlyClient, type ClientOptions, subscriptionOf } from './http.js';
import { addMinor, exactMinor } from '@kirbege/core';

export const chargebeeClient = (key: string | undefined, site: string | undefined, opts: ClientOptions = {}) => {
  const base = opts.baseUrl ?? (site ? `https://${site}.chargebee.com/api/v2` : undefined);
  if (!base) throw new Error('Which Chargebee site? Set CHARGEBEE_SITE (for example "acme" or "acme-test").');
  const test = /^https:\/\/[a-z0-9-]+-test\.chargebee\.com\//i.test(`${base.replace(/\/+$/, '')}/`);
  return new ReadOnlyClient('Chargebee', key, 'CHARGEBEE_API_KEY', base, { ...opts, baseUrl: base, basicAuth: true, testData: test });
};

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

export async function fetchChargebeeUsage(
  client: ReadOnlyClient,
  itemPrice: string,
  customers: string[],
  period: { start: string; end: string },
): Promise<{ totals: Record<string, string>; byValue: Record<string, Record<string, string>>; warnings: string[]; unread: Record<string, string> }> {
  const totals: Record<string, string> = {};
  const warnings: string[] = [];
  const unread: Record<string, string> = {};
  // usage_date[between] is inclusive at both ends: stop one second before the period's end.
  const between = `[${secs(period.start)},${secs(period.end) - 1}]`;
  for (const customer of customers) {
    const subs = await list<{ id: string; status: string }>(client, '/subscriptions', 'subscription', { 'customer_id[is]': customer });
    if (subs.length === 0) {
      // Unknown, not zero: no subscription is as often a wrong customer ID as usage nobody bills.
      warnings.push(`${customer} has no Chargebee subscription: their usage is not compared (check the customer ID; if it is right, nothing bills their usage).`);
      unread[customer] = 'no Chargebee subscription';
      continue;
    }
    let sum = new Decimal(0);
    for (const s of subs) {
      const usages = await list<{ quantity: string; item_price_id: string }>(client, '/usages', 'usage', { 'subscription_id[is]': s.id, 'item_price_id[is]': itemPrice, 'usage_date[between]': between });
      for (const u of usages) if (u.item_price_id === itemPrice) sum = sum.plus(u.quantity);
    }
    totals[customer] = sum.toString();
  }
  return { totals, byValue: {}, warnings, unread };
}

interface LineItem {
  id: string; date_from: number; date_to: number; quantity?: number; quantity_in_decimal?: string; amount: number; metered?: boolean;
  discount_amount?: number; item_level_discount_amount?: number; entity_type: string; entity_id?: string; description?: string;
}
interface Invoice { id: string; status: string; currency_code: string; subscription_id?: string | null; line_items?: LineItem[] }

export async function fetchChargebeeInvoices(
  client: ReadOnlyClient,
  customers: string[],
  period: { start: string; end: string },
  links: ChargebeePlanLink[],
): Promise<{ invoices: NormalizedInvoice[]; customerPlans: Record<string, string>; warnings: string[] }> {
  const invoices: NormalizedInvoice[] = [];
  const customerPlans: Record<string, string> = {};
  const warnings: string[] = [];
  const planOf = new Map(links.map((l) => [l.itemPrice, l.plan]));
  const start = secs(period.start);
  const end = secs(period.end);
  for (const customer of customers) {
    const list_ = await list<Invoice>(client, '/invoices', 'invoice', { 'customer_id[is]': customer, 'date[between]': `[${start},${end + 45 * 86_400}]` });
    for (const inv of list_) {
      if (inv.status === 'voided') continue;
      // A service period ending at 23:59:59 is read as ending at the next midnight.
      const items = (inv.line_items ?? []).filter((l) => l.date_from >= start && (l.date_to % 60 === 59 ? l.date_to + 1 : l.date_to) <= end);
      if (items.length === 0) continue;
      if (inv.status === 'pending') { warnings.push(`Chargebee invoice ${inv.id} for ${customer} is still pending; it is not compared until it is closed.`); continue; }
      const lines: NormalizedInvoiceLine[] = [];
      for (const l of items) {
        const linePeriod = { period: { start: new Date(l.date_from * 1000).toISOString().replace('.000Z', 'Z'), end: new Date((l.date_to % 60 === 59 ? l.date_to + 1 : l.date_to) * 1000).toISOString().replace('.000Z', 'Z') } };
        const plan = l.entity_id ? planOf.get(l.entity_id) : undefined;
        if (plan) {
          customerPlans[customer] ??= plan;
          lines.push({ id: l.id, kind: 'usage', description: l.description ?? l.entity_id!, quantity: new Decimal(l.quantity_in_decimal ?? String(l.quantity ?? 0)).toString(), amountMinor: exactMinor(l.amount, `Chargebee invoice ${inv.id} line ${l.id}`), priceRef: l.entity_id!, ...linePeriod });
        } else {
          lines.push({ id: l.id, kind: l.entity_type === 'plan_item_price' ? 'base_fee' : 'other', description: l.description ?? l.entity_id ?? l.entity_type, amountMinor: exactMinor(l.amount, `Chargebee invoice ${inv.id} line ${l.id}`), ...linePeriod });
        }
        const off = addMinor(exactMinor(l.discount_amount ?? 0, `Chargebee invoice ${inv.id} line ${l.id} discount`), exactMinor(l.item_level_discount_amount ?? 0, `Chargebee invoice ${inv.id} line ${l.id} discount`));
        if (off) lines.push({ id: `${l.id}#discount`, kind: 'discount', description: `${l.description ?? 'line'}: discount`, amountMinor: -off });
      }
      invoices.push({ id: inv.id, customer, period, currency: inv.currency_code.toLowerCase(), status: inv.status, ...subscriptionOf([inv.subscription_id]), lines, totalMinor: lines.reduce((s, x) => addMinor(s, x.amountMinor), 0), source: 'chargebee' });
    }
  }
  return { invoices, customerPlans, warnings };
}
