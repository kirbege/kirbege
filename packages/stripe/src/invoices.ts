/**
 * Stripe invoices → NormalizedInvoice, for revenue assurance. GET only, test mode (as every Kirbege Stripe call).
 *
 * Field paths follow the current Stripe API (price at `pricing.price_details.price`, `quantity_decimal`,
 * proration under `parent`), with fallbacks for older API versions (top-level `price`, `proration`).
 * Lines are classified against the plans' `stripe` links: the linked usage price → usage, the linked base
 * price → base_fee, anything else → other. A line under a metered price no plan links is usage all the same: the
 * price is read (GET), and the line says whether it bills the meter a plan bills (`unmatchedUsage`). Invoice-level
 * discounts, credits and taxes become their own lines, so the normalized lines add up to the invoice total.
 */
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { StripeApiError, type StripeClient } from './client.js';
import { fetchPrice } from './drift.js';
import { StripeReconcileError } from './reconcile.js';
import { isoFromUnix } from '@kirbege/core';
import { calculateInvoice } from '@kirbege/pricing-engine';
import { refundReader, wasPaid } from './refunds.js';
import { overlap, trialReader } from './trials.js';
import { LONGEST_BILLING_PERIOD_DAYS, addMinor, exactMinor, plansBilled } from '@kirbege/core';

export interface StripePlanLink {
  plan: string;
  usagePrice: string;
  basePrice?: string;
  /** The meter the usage price bills. */
  meter?: string;
  /** Whether the plan charges anything for this many units. */
  charges?: (quantity: string) => boolean;
}

interface AmountEntry { amount?: number; type?: string; tax_behavior?: string | null }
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
  /** What the invoice's discounts take off this line. */
  discount_amounts?: AmountEntry[] | null;
  /** Older API versions: `subscription` or `invoiceitem`. */
  type?: string;
  /** Older API versions, where `parent` is empty. */
  subscription?: string | { id: string } | null;
  parent?: {
    type?: string;
    subscription_item_details?: { proration?: boolean; subscription?: string | null } | null;
    invoice_item_details?: { proration?: boolean } | null;
  } | null;
}
/** The subscription a line bills, on any API version. */
const subscriptionOf = (l: StripeLine): string | undefined => l.parent?.subscription_item_details?.subscription || (l.parent?.type ? undefined : ref(l.subscription)) || undefined;

export interface StripeInvoice {
  id: string;
  customer: string | { id: string };
  currency: string;
  status: string | null;
  total: number;
  period_start: number;
  period_end: number;
  created?: number;
  /** When Stripe finalized the invoice (unix seconds); null on a draft. Billing credits apply at that moment. */
  status_transitions?: { finalized_at?: number | null } | null;
  lines: { data: StripeLine[]; has_more: boolean };
  total_discount_amounts?: AmountEntry[] | null;
  total_pretax_credit_amounts?: AmountEntry[] | null;
  total_taxes?: AmountEntry[] | null;
  /** Older API versions. */
  tax?: number | null;
  /** The same, by tax rate, on those versions: `inclusive` where it is inside the prices. */
  total_tax_amounts?: { amount?: number; inclusive?: boolean }[] | null;
  /**
   * Credit notes issued on the invoice, before and after it was paid (minor units). From Stripe's API reference;
   * checked in test mode on 2026-12-09 (scripts/verify/stripe-credit-notes.mjs). Read from the invoice itself: Kirbege never calls the credit notes API.
   */
  pre_payment_credit_notes_amount?: number | null;
  post_payment_credit_notes_amount?: number | null;
  /** What was paid on it: a payment can be refunded, with a credit note or without one (refunds.ts). */
  amount_paid?: number | null;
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
    links.push({ plan, usagePrice: price.id, ...(p.stripe.basePrice ? { basePrice: p.stripe.basePrice } : {}), ...(price.recurring?.meter ? { meter: price.recurring.meter } : {}),
      charges: (quantity) => calculateInvoice(p, { usage: quantity }).lines.some((l) => (l.kind === 'usage' || l.kind === 'tier_flat_fee') && l.amountMinor !== 0) });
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

type UnmatchedUsage = NonNullable<NormalizedInvoiceLine['unmatchedUsage']>;

/**
 * Which of an invoice's lines bill metered usage under a price no plan links (an old price before a plan change, a new
 * one the config does not name yet), by price ID. Read from the price, once each. A one-off invoice item is never
 * metered, and has a price of its own each time: it is not looked up. A proration may be (Stripe bills the usage
 * before a price change on one).
 */
async function unmatchedUsagePrices(client: StripeClient, lines: StripeLine[], links: StripePlanLink[], known: Map<string, UnmatchedUsage | null>): Promise<void> {
  for (const l of lines) {
    const id = ref(l.pricing?.price_details?.price) ?? ref(l.price);
    if (!id || known.has(id) || links.some((k) => k.usagePrice === id || k.basePrice === id)) continue;
    const proration = l.parent?.subscription_item_details?.proration ?? l.parent?.invoice_item_details?.proration ?? l.proration ?? false;
    if (!proration && (l.parent?.type === 'invoice_item_details' || l.type === 'invoiceitem')) continue;
    const price = await fetchPrice(client, { price: id });
    if (typeof price === 'string') { known.set(id, 'unknown'); continue; }
    const meter = price.recurring?.meter;
    known.set(id, price.recurring?.usage_type !== 'metered' ? null
      : !meter ? 'unknown'
      : links.some((k) => k.meter === meter) ? 'same_meter'
      : links.every((k) => k.meter) ? 'other_meter' : 'unknown');
  }
}

export function normalizeStripeInvoice(inv: StripeInvoice, lines: StripeLine[], links: StripePlanLink[], unmatched: ReadonlyMap<string, UnmatchedUsage | null> = new Map()): NormalizedStripeInvoice {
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
    // A line of 0 units bills none of the usage, whatever its price.
    const usageUnder = !usage && price && !(quantity !== undefined && Number(quantity) === 0) ? unmatched.get(price) : undefined;
    // A subscription's line, or a one-off invoice item (added by hand or by API): the engine checks one-off charges.
    // A proration is the subscription's own doing, though Stripe bills it as an invoice item (a plan change mid-period
    // adds "Remaining time on ..." lines): never a one-off charge.
    const parentType = l.parent?.type ?? (l.type === 'invoiceitem' ? 'invoice_item_details' : l.type === 'subscription' ? 'subscription_item_details' : undefined);
    const origin = proration || parentType === 'subscription_item_details' ? 'subscription' as const : parentType === 'invoice_item_details' ? 'one_off' as const : undefined;
    return {
      id: l.id,
      kind,
      ...(l.description ? { description: proration ? `proration: ${l.description}` : l.description } : {}),
      ...(quantity !== undefined && (kind === 'usage' || kind === 'base_fee') ? { quantity } : {}),
      amountMinor: exactMinor(l.amount, `Stripe invoice ${inv.id} line ${l.id}`),
      ...(l.period ? { period: { start: iso(l.period.start), end: iso(l.period.end) } } : {}),
      ...(price ? { priceRef: price } : {}),
      ...(origin ? { origin } : {}),
      ...(usageUnder ? { unmatchedUsage: usageUnder } : {}),
    };
  });
  const discounts = sum(inv.total_discount_amounts);
  // Stripe says what they take off each line: an invoice bills a month's usage beside the next month's fee, and each
  // month's part is its own, and what is off the usage apart from what is off the fee. One part alone has its time too:
  // the first invoice bills the fee in advance, and its own period is over when that month starts.
  type Part = { off: number; on: 'usage' | 'other'; period?: { start: string; end: string } };
  const parts = new Map<string, Part>();
  for (const [i, l] of lines.entries()) {
    const off = sum(l.discount_amounts);
    if (!off) continue;
    const on = out[i]!.kind === 'usage' ? 'usage' as const : 'other' as const;
    const key = `${on}|${l.period ? `${l.period.start}-${l.period.end}` : ''}`;
    const at: Part = parts.get(key) ?? { off: 0, on, ...(l.period ? { period: { start: iso(l.period.start), end: iso(l.period.end) } } : {}) };
    parts.set(key, { ...at, off: addMinor(at.off, off) });
  }
  const said = [...parts.values()].reduce((s, x) => addMinor(s, x.off), 0) === discounts;
  const onlyUsage = out.every((l) => l.kind === 'usage' || l.amountMinor === 0);
  if (discounts && said) {
    const several = parts.size > 1;
    [...parts.values()].forEach((x, i) => {
      out.push({ id: several ? `total_discount_amounts#${i + 1}` : 'total_discount_amounts', kind: 'discount', description: several ? 'invoice discounts, the part for these charges' : 'invoice discounts', amountMinor: -x.off, ...(x.period ? { period: x.period } : {}), discountOn: x.on });
    });
  } else if (discounts) out.push({ id: 'total_discount_amounts', kind: 'discount', description: 'invoice discounts', amountMinor: -discounts, discountOn: onlyUsage ? 'usage' : 'unknown' });
  // Pretax credits include discounts; only the other kinds (credit grants, balance) are added here.
  const credits = sum((inv.total_pretax_credit_amounts ?? []).filter((c) => c.type !== 'discount'));
  if (credits) out.push({ id: 'total_pretax_credit_amounts', kind: 'credit', description: 'pretax credits', amountMinor: -credits });
  // Tax inside the prices (tax_behavior "inclusive") is already in the lines' amounts and in the total.
  // Before API version 2025-03-31 the two are told apart on total_tax_amounts, and `tax` is both together.
  const tax = inv.total_taxes ? sum(inv.total_taxes.filter((t) => t.tax_behavior !== 'inclusive'))
    : inv.total_tax_amounts ? sum(inv.total_tax_amounts.filter((t) => !t.inclusive)) : (inv.tax ?? 0);
  if (tax) out.push({ id: 'total_taxes', kind: 'tax', description: 'tax', amountMinor: tax });
  const subscriptions = [...new Set(lines.map(subscriptionOf).filter((s) => s !== undefined))].sort();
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
      // Never 0, which says that nothing was given back in any way: Stripe gives money back in ways this does not read.
      ...(creditNotes > 0 ? { creditNotesMinor: creditNotes } : {}),
      source: 'stripe',
    },
    plans: [...plans],
    warnings,
  };
}

export interface StripeInvoicesResult {
  invoices: NormalizedInvoice[];
  /** Plan per customer, from the usage prices and fees their invoices bill for the period (only when they say one). */
  customerPlans: Record<string, string>;
  /** Customers whose plan the invoices do not settle, and why (AssuranceInput.priceUnknown). */
  priceUnknown: Record<string, string>;
  warnings: string[];
  /** Customers whose invoices could not be read, and why (AssuranceInput.invoicesHeldBack). Every invoice of the others is in `invoices`, drafts too. */
  heldBack: Record<string, string>;
  /** The part of the period outside their free trial, for customers who had one in it (AssuranceInput.providerSubscribedFor). */
  subscribed?: Record<string, { start: string; end: string }[]>;
  /** When each invoice was finalized (ISO), by invoice ID; a draft has none. The credit check reads grants as of then. */
  finalized: Record<string, string>;
}

/** The warning for customer IDs Stripe does not know (400 resource_missing, "No such customer"). */
export const unknownStripeCustomer = (ids: string[]) => `Stripe has no customer ${ids.join(', ')}: usage sent to ${ids.length === 1 ? 'it' : 'them'} was never counted. Check your customer mapping.`;

/** After the period's end, the invoices of this many days are read whatever they bill: its own are among them. */
const NEAR_DAYS = 45;

/**
 * Lists each customer's invoices with all their lines, void ones left out: those created from the period's start until
 * NEAR_DAYS after its end (usage is invoiced in arrears), and later ones that bill any of the period's time, or that
 * charge something by hand (those lines alone: AssuranceInput.invoices, engine/by-hand.ts in core). Usage billed
 * by the quarter or the year is invoiced long after the month it is of.
 */
export async function fetchStripeInvoices(
  client: StripeClient,
  customers: string[],
  period: { start: string; end: string },
  links: StripePlanLink[],
  opts: { dimensions?: boolean; classifyPrices?: boolean } = {},
): Promise<StripeInvoicesResult> {
  const startMs = Date.parse(period.start);
  const endMs = Date.parse(period.end);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) throw new StripeReconcileError('--start and --end must be ISO-8601 times');
  const createdFrom = Math.floor(startMs / 1000);
  const nearTo = Math.floor(endMs / 1000) + NEAR_DAYS * 86_400;
  const createdTo = Math.floor(endMs / 1000) + LONGEST_BILLING_PERIOD_DAYS * 86_400;
  const invoices: NormalizedInvoice[] = [];
  const warnings: string[] = [];
  const heldBack: Record<string, string> = {};
  const finalized: Record<string, string> = {};
  const classified = new Set<string>();
  const unmatched = new Map<string, UnmatchedUsage | null>();
  const trialOf = trialReader(client);
  const subscribed: Record<string, { start: string; end: string }[]> = {};
  const inTrial = new Set<string>();
  let oldest = createdFrom;
  const refundsOf = refundReader(client, () => oldest);
  const paid: NormalizedInvoice[] = [];
  links = [...links];
  for (const customer of customers) {
    let startingAfter: string | undefined;
    for (;;) {
      let page: { data: StripeInvoice[]; has_more?: boolean };
      try {
        page = await client.request<{ data: StripeInvoice[]; has_more?: boolean }>('GET', '/v1/invoices', {
          customer, limit: 100, created: { gte: createdFrom, lt: createdTo }, ...(startingAfter ? { starting_after: startingAfter } : {}),
        });
      } catch (err) {
        // A customer Stripe doesn't know (a wrong ID in the send log) has invoices nobody read, not none; the rest are still read.
        if (err instanceof StripeApiError && err.code === 'resource_missing' && /no such customer/i.test(err.message)) {
          warnings.push(unknownStripeCustomer([customer]));
          heldBack[customer] = 'no such Stripe customer, so no invoice of theirs was read';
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
        if ((inv.created ?? 0) >= nearTo && !lines.some((l) => l.period && l.period.start * 1000 < endMs && l.period.end * 1000 > startMs)) {
          // It bills nothing of the period. What it charges by hand may be for usage the period's invoice lacks, and is kept.
          const { invoice } = normalizeStripeInvoice(inv, lines, links);
          const byHand = invoice.lines.filter((l) => l.origin === 'one_off' && l.amountMinor > 0);
          if (byHand.length && !opts.classifyPrices) invoices.push({ ...invoice, lines: byHand, totalMinor: byHand.reduce((s, l) => addMinor(s, l.amountMinor), 0) });
          continue;
        }
        if (opts.classifyPrices) await classifyLinePrices(client, lines, links, classified);
        else await unmatchedUsagePrices(client, lines, links, unmatched);
        const n = normalizeStripeInvoice(inv, lines, links, unmatched);
        invoices.push(n.invoice);
        oldest = Math.min(oldest, inv.created ?? oldest);
        if (!opts.classifyPrices && wasPaid(inv)) paid.push(n.invoice);
        // (A migration check compares the two providers' invoices as they are.)
        for (const l of opts.classifyPrices ? [] : lines) {
          const price = ref(l.pricing?.price_details?.price) ?? ref(l.price);
          // (The fee is free in a trial too: an invoice may have that line alone.)
          const link = links.find((k) => k.usagePrice === price) ?? links.find((k) => k.basePrice === price);
          const subscription = subscriptionOf(l);
          if (!link || !subscription || !l.period || l.amount !== 0 || l.period.start * 1000 >= endMs || l.period.end * 1000 <= startMs) continue;
          const quantity = l.quantity_decimal ?? String(l.quantity ?? 0);
          const none = Number(quantity) === 0;
          const fee = link.usagePrice !== price;
          // Units the plan gives free are looked up too: what came later may take the count past them, and a trial does
          // not bill that either (2026-12-16 review).
          const trial = await trialOf(inv.id, subscription);
          if (trial === 'unread') {
            if (fee) continue;
            heldBack[customer] = `invoice ${inv.id} charges nothing for usage, and whether that is a free trial could not be read (the key needs Read on Subscriptions)`;
            if (!none && link.charges?.(quantity)) inTrial.add(customer);
          } else if (trial && overlap(trial, l.period)) {
            heldBack[customer] = `they were in a free trial from ${iso(trial.start)} to ${iso(trial.end)}, and Stripe does not bill usage recorded in one`;
            inTrial.add(customer);
            const paid = [{ start: startMs, end: Math.min(trial.start * 1000, endMs) }, { start: Math.max(trial.end * 1000, startMs), end: endMs }].filter((x) => x.end > x.start);
            subscribed[customer] = paid.map((x) => ({ start: new Date(x.start).toISOString(), end: new Date(x.end).toISOString() }));
          }
        }
        if (typeof inv.status_transitions?.finalized_at === 'number') finalized[inv.id] = iso(inv.status_transitions.finalized_at);
        // Reconciling by dimension or across a price change, one invoice is expected to bill several plans.
        warnings.push(...(opts.dimensions ? n.warnings.filter((w) => !w.includes('bills usage prices of several plans')) : n.warnings));
        if (inv.status === 'draft') warnings.push(`Invoice ${inv.id} for ${customer} is still a draft; its amounts may change.`);
      }
      if (!page.has_more || page.data.length === 0) break;
      startingAfter = page.data.at(-1)!.id;
    }
  }
  for (const inv of paid) {
    if (inTrial.has(inv.customer)) continue;
    const refunded = await refundsOf(inv.id);
    if (refunded) inv.refundedMinor = refunded;
  }
  for (const c of inTrial) warnings.push(`${c}: ${heldBack[c]}; their invoices are not compared.`);
  for (let i = invoices.length - 1; i >= 0; i--) if (inTrial.has(invoices[i]!.customer)) invoices.splice(i, 1);
  // From the lines that bill the period's time, and no others: the next period's invoice, made inside the days read, may
  // already bill the plan a customer changed to since.
  const plans = plansBilled('Stripe', links.filter((l) => l.usagePrice).map((l) => ({ plan: l.plan, usage: l.usagePrice, ...(l.basePrice ? { fee: l.basePrice } : {}) })));
  const invoiced = new Set<string>();
  for (const inv of invoices) {
    for (const l of inv.lines) {
      const span = l.period ?? inv.period;
      if (Date.parse(span.start) >= endMs || Date.parse(span.end) <= startMs) continue;
      invoiced.add(inv.customer);
      if (!l.priceRef) continue;
      if (l.kind === 'usage' && plans.has(l.priceRef)) plans.bills(inv.customer, l.priceRef, { quantity: l.quantity ?? null });
      else if (l.kind === 'base_fee') plans.billsFee(inv.customer, l.priceRef);
    }
  }
  return { invoices, ...plans.settle(invoiced), warnings, heldBack, ...(Object.keys(subscribed).length ? { subscribed } : {}), finalized };
}
