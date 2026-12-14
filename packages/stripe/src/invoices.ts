/**
 * Stripe invoices → NormalizedInvoice, for revenue assurance. GET only, test mode (as every Kirbege Stripe call).
 *
 * Field paths follow the current Stripe API (price at `pricing.price_details.price`, `quantity_decimal`,
 * proration under `parent`), with fallbacks for older API versions (top-level `price`, `proration`).
 * Lines are classified against the plans' `stripe` links: the linked usage price → usage, the linked base
 * price → base_fee, anything else → other. Invoice-level discounts, credits and taxes become their own lines,
 * so the normalized lines add up to the invoice total.
 */
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { StripeApiError, type StripeClient } from './client.js';
import { fetchPrice } from './drift.js';
import { StripeReconcileError } from './reconcile.js';
import { isoFromUnix } from '@kirbege/core';
import { addMinor, exactMinor } from '@kirbege/core';

export interface StripePlanLink {
  plan: string;
  usagePrice: string;
  basePrice?: string;
}

interface AmountEntry { amount?: number; type?: string }
interface StripeLine {
  id: string;
  amount: number;
  currency?: string;
  description?: string | null;
  quantity?: number | null;
  quantity_decimal?: string | null;
  period?: { start: number; end: number } | null;
  pricing?: { price_details?: { price?: string | { id: string } } | null } | null;
  price?: string | { id: string } | null;
  proration?: boolean;
  /** Older API versions: `subscription` or `invoiceitem`. */
  type?: string;
  parent?: {
    type?: string;
    subscription_item_details?: { proration?: boolean; subscription?: string | null } | null;
    invoice_item_details?: { proration?: boolean } | null;
  } | null;
}
export interface StripeInvoice {
  id: string;
  customer: string | { id: string };
  currency: string;
  status: string | null;
  total: number;
  period_start: number;
  period_end: number;
  created?: number;
  lines: { data: StripeLine[]; has_more: boolean };
  total_discount_amounts?: AmountEntry[] | null;
  total_pretax_credit_amounts?: AmountEntry[] | null;
  total_taxes?: AmountEntry[] | null;
  /** Older API versions. */
  tax?: number | null;
  /**
   * Credit notes issued on the invoice, before and after it was paid (minor units). From Stripe's API reference;
   * checked in test mode on 2026-12-09 (scripts/verify/stripe-credit-notes.mjs). Read from the invoice itself: Kirbege never calls the credit notes API.
   */
  pre_payment_credit_notes_amount?: number | null;
  post_payment_credit_notes_amount?: number | null;
}

const iso = isoFromUnix;
const ref = (v: string | { id: string } | null | undefined) => (v == null ? undefined : typeof v === 'string' ? v : v.id);
const sum = (xs: AmountEntry[] | null | undefined) => (xs ?? []).reduce((s, x) => addMinor(s, x.amount ?? 0), 0);

/** Resolves each linked plan's price (ID or lookup key) to the price ID that appears on invoice lines. */
export async function resolvePlanLinks(client: StripeClient, file: TestFile): Promise<StripePlanLink[]> {
  const links: StripePlanLink[] = [];
  for (const [plan, p] of Object.entries(file.plans)) {
    if (!p.stripe) continue;
    const price = await fetchPrice(client, p.stripe);
    if (typeof price === 'string') throw new StripeReconcileError(`plan "${plan}": ${price}`);
    links.push({ plan, usagePrice: price.id, ...(p.stripe.basePrice ? { basePrice: p.stripe.basePrice } : {}) });
  }
  if (links.length === 0) throw new StripeReconcileError('no plan has a stripe link, so invoice lines cannot be matched to plans; add stripe: { price: ... } to the plans');
  return links;
}

export interface NormalizedStripeInvoice {
  invoice: NormalizedInvoice;
  /** The plan whose usage price the invoice bills, when exactly one. */
  plans: string[];
  warnings: string[];
}

/**
 * Without a config (a migration check), lines are classified from Stripe's own price objects: a metered recurring
 * price is usage, any other recurring price a base fee. Each price is read once (GET only); one Stripe price is its
 * own "plan" in the links this adds.
 */
async function classifyLinePrices(client: StripeClient, lines: StripeLine[], links: StripePlanLink[], seen: Set<string>): Promise<void> {
  for (const l of lines) {
    const id = ref(l.pricing?.price_details?.price) ?? ref(l.price);
    if (!id || seen.has(id) || links.some((k) => k.usagePrice === id || k.basePrice === id)) continue;
    seen.add(id);
    const price = await client.request<{ id: string; recurring?: { usage_type?: string } | null }>('GET', `/v1/prices/${encodeURIComponent(id)}`);
    if (price.recurring?.usage_type === 'metered') links.push({ plan: id, usagePrice: id });
    else if (price.recurring) links.push({ plan: id, usagePrice: '', basePrice: id });
  }
}

export function normalizeStripeInvoice(inv: StripeInvoice, lines: StripeLine[], links: StripePlanLink[]): NormalizedStripeInvoice {
  const warnings: string[] = [];
  const plans = new Set<string>();
  const out: NormalizedInvoiceLine[] = lines.map((l) => {
    const price = ref(l.pricing?.price_details?.price) ?? ref(l.price);
    const proration = l.parent?.subscription_item_details?.proration ?? l.parent?.invoice_item_details?.proration ?? l.proration ?? false;
    const usage = links.find((k) => k.usagePrice === price);
    const base = links.find((k) => k.basePrice === price);
    let kind: NormalizedInvoiceLine['kind'] = 'other';
    // A metered price's proration line is usage: when a subscription item's price changes, Stripe bills the usage
    // up to the change on a line marked as a proration, at the old price (verified in test mode, 2026-12-05;
    // docs/stripe-verification.md). Prorations of other prices (base fees) are not compared.
    if (usage) { kind = 'usage'; plans.add(usage.plan); }
    else if (proration) warnings.push(`Invoice ${inv.id} line ${l.id} is a proration; prorations are not compared.`);
    else if (base) kind = 'base_fee';
    const quantity = l.quantity_decimal ?? (l.quantity == null ? undefined : String(l.quantity));
    // A subscription's line, or a one-off invoice item (added by hand or by API): the engine checks one-off charges.
    // A proration is the subscription's own doing, though Stripe bills it as an invoice item (a plan change mid-period
    // adds "Remaining time on ..." lines): never a one-off charge.
    const parentType = l.parent?.type ?? (l.type === 'invoiceitem' ? 'invoice_item_details' : l.type === 'subscription' ? 'subscription_item_details' : undefined);
    const origin = proration || parentType === 'subscription_item_details' ? 'subscription' as const : parentType === 'invoice_item_details' ? 'one_off' as const : undefined;
    return {
      id: l.id,
      kind,
      ...(l.description ? { description: proration ? `proration: ${l.description}` : l.description } : {}),
      ...(quantity !== undefined && kind === 'usage' ? { quantity } : {}),
      amountMinor: exactMinor(l.amount, `Stripe invoice ${inv.id} line ${l.id}`),
      ...(l.period ? { period: { start: iso(l.period.start), end: iso(l.period.end) } } : {}),
      ...(price ? { priceRef: price } : {}),
      ...(origin ? { origin } : {}),
    };
  });
  const discounts = sum(inv.total_discount_amounts);
  if (discounts) out.push({ id: 'total_discount_amounts', kind: 'discount', description: 'invoice discounts', amountMinor: -discounts });
  // Pretax credits include discounts; only the other kinds (credit grants, balance) are added here.
  const credits = sum((inv.total_pretax_credit_amounts ?? []).filter((c) => c.type !== 'discount'));
  if (credits) out.push({ id: 'total_pretax_credit_amounts', kind: 'credit', description: 'pretax credits', amountMinor: -credits });
  const tax = inv.total_taxes ? sum(inv.total_taxes) : (inv.tax ?? 0);
  if (tax) out.push({ id: 'total_taxes', kind: 'tax', description: 'tax', amountMinor: tax });
  const subscriptions = [...new Set(lines.map((l) => l.parent?.subscription_item_details?.subscription).filter((s): s is string => typeof s === 'string' && s !== ''))].sort();
  const lineSum = out.reduce((s, l) => addMinor(s, l.amountMinor), 0);
  if (lineSum !== inv.total) warnings.push(`Invoice ${inv.id}: its lines add up to ${lineSum}, its total is ${inv.total} (minor units); the difference is not explained.`);
  const creditNotes = addMinor(exactMinor(inv.pre_payment_credit_notes_amount ?? 0, `Stripe invoice ${inv.id} credit notes`), exactMinor(inv.post_payment_credit_notes_amount ?? 0, `Stripe invoice ${inv.id} credit notes`));
  if (plans.size > 1) warnings.push(`Invoice ${inv.id} bills usage prices of several plans (${[...plans].join(', ')}).`);
  return {
    invoice: {
      id: inv.id,
      customer: ref(inv.customer)!,
      period: { start: iso(inv.period_start), end: iso(inv.period_end) },
      currency: inv.currency,
      ...(inv.status ? { status: inv.status } : {}),
      // The subscriptions its lines belong to: two invoices of different subscriptions are never duplicates.
      ...(subscriptions.length ? { subscription: subscriptions.join('+') } : {}),
      lines: out,
      totalMinor: exactMinor(inv.total, `Stripe invoice ${inv.id} total`),
      ...(creditNotes > 0 ? { creditNotesMinor: creditNotes } : {}),
      source: 'stripe',
    },
    plans: [...plans],
    warnings,
  };
}

export interface StripeInvoicesResult {
  invoices: NormalizedInvoice[];
  /** Plan per customer, from the usage price on their invoices (only when it is unambiguous). */
  customerPlans: Record<string, string>;
  warnings: string[];
}

/**
 * Lists each customer's invoices created from the period start until `graceDays` after its end (usage is
 * invoiced in arrears), with all their lines. Void invoices are skipped.
 */
/** The warning for customer IDs Stripe does not know (400 resource_missing, "No such customer"). */
export const unknownStripeCustomer = (ids: string[]) => `Stripe has no customer ${ids.join(', ')}: usage sent to ${ids.length === 1 ? 'it' : 'them'} was never counted. Check your customer mapping.`;

export async function fetchStripeInvoices(
  client: StripeClient,
  customers: string[],
  period: { start: string; end: string },
  links: StripePlanLink[],
  opts: { graceDays?: number; dimensions?: boolean; classifyPrices?: boolean } = {},
): Promise<StripeInvoicesResult> {
  const startMs = Date.parse(period.start);
  const endMs = Date.parse(period.end);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) throw new StripeReconcileError('--start and --end must be ISO-8601 times');
  const createdFrom = Math.floor(startMs / 1000);
  const createdTo = Math.floor(endMs / 1000) + (opts.graceDays ?? 45) * 86_400;
  const invoices: NormalizedInvoice[] = [];
  const warnings: string[] = [];
  const customerPlans: Record<string, string> = {};
  const classified = new Set<string>();
  links = [...links];
  for (const customer of customers) {
    const seenPlans = new Set<string>();
    let startingAfter: string | undefined;
    for (;;) {
      let page: { data: StripeInvoice[]; has_more?: boolean };
      try {
        page = await client.request<{ data: StripeInvoice[]; has_more?: boolean }>('GET', '/v1/invoices', {
          customer, limit: 100, created: { gte: createdFrom, lt: createdTo }, ...(startingAfter ? { starting_after: startingAfter } : {}),
        });
      } catch (err) {
        // A customer Stripe doesn't know (a wrong ID in the send log) has no invoices; the rest are still read.
        if (err instanceof StripeApiError && err.code === 'resource_missing' && /no such customer/i.test(err.message)) {
          warnings.push(unknownStripeCustomer([customer]));
          break;
        }
        throw err;
      }
      for (const inv of page.data) {
        if (inv.status === 'void') continue;
        const lines = [...inv.lines.data];
        if (inv.lines.has_more) {
          let after = lines.at(-1)?.id;
          for (;;) {
            const more = await client.request<{ data: StripeLine[]; has_more?: boolean }>('GET', `/v1/invoices/${encodeURIComponent(inv.id)}/lines`, { limit: 100, ...(after ? { starting_after: after } : {}) });
            lines.push(...more.data);
            if (!more.has_more || more.data.length === 0) break;
            after = more.data.at(-1)!.id;
          }
        }
        if (opts.classifyPrices) await classifyLinePrices(client, lines, links, classified);
        const n = normalizeStripeInvoice(inv, lines, links);
        invoices.push(n.invoice);
        // Reconciling by dimension or across a price change, one invoice is expected to bill several plans.
        warnings.push(...(opts.dimensions ? n.warnings.filter((w) => !w.includes('bills usage prices of several plans')) : n.warnings));
        n.plans.forEach((p) => seenPlans.add(p));
        if (inv.status === 'draft') warnings.push(`Invoice ${inv.id} for ${customer} is still a draft; its amounts may change.`);
      }
      if (!page.has_more || page.data.length === 0) break;
      startingAfter = page.data.at(-1)!.id;
    }
    if (seenPlans.size === 1) customerPlans[customer] = [...seenPlans][0]!;
    else if (seenPlans.size > 1 && !opts.dimensions) warnings.push(`${customer}'s invoices bill several plans (${[...seenPlans].join(', ')}); it is priced with the default plan. Map it with --customer-plans.`);
  }
  return { invoices, customerPlans, warnings };
}
