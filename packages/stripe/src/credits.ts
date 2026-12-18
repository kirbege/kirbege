/**
 * Billing credits, read-only: what a customer's credit grants held when the period's invoices were finalized.
 *
 * Two lists per customer, both GET: /v1/billing/credit_grants (the grants) and
 * /v1/billing/credit_balance_transactions (each grant's ledger: granted, applied to an invoice line, expired, voided,
 * reinstated when an invoice is voided). Nothing is created, changed or voided.
 *
 * Read from Stripe's documentation and API reference on 2026-12-14, with the field shapes of its published type
 * definitions (stripe-node 17.7.0), and run against a test-mode account on 2026-12-15
 * (scripts/verify/stripe-credit-grants.mjs; docs/stripe-verification.md, "Billing credits"). The reading still
 * checks itself against the invoice: the credit the grants' ledger says the invoices used must be the credit on the
 * invoices, and where the two differ nothing is compared for that customer.
 *
 * Stripe's rules, as documented, and as measured in that run:
 *   - credits apply to an invoice only when it is finalized, after discounts and before tax, and only to
 *     subscription items with metered prices that report through a meter;
 *   - a grant applies when the invoice's period ends on or after the grant's effective_at and before its
 *     expires_at, the currencies match, and the grant has a balance at finalization. Both dates are compared with
 *     the period's end, not with the finalization an hour later: a grant that takes effect in that hour is not
 *     used, and one that expires in it is;
 *   - a grant may be limited to some prices (applicability_config.scope.prices).
 * The ledger, as measured: a grant's first entry (credits_granted) is written when the grant takes effect, not when
 * it is made; a void and an expiry through the API each write an entry; a grant that expires by its date writes none.
 * The order grants are used in (priority, expiry, category, effective_at, created) does not change how much credit
 * an invoice uses in total when no grant is limited to part of its prices, and such a customer is not compared.
 */
import { maxOf } from '@kirbege/core';
import type { StripeClient } from './client.js';

type Ref = string | { id: string };
interface Amount { monetary?: { currency: string; value: number } | null; type?: string }

export interface StripeCreditGrant {
  id: string;
  amount: Amount;
  applicability_config?: { scope?: { price_type?: string; prices?: { id: string | null }[] | null } | null } | null;
  category?: string;
  created: number;
  customer: Ref;
  effective_at: number | null;
  expires_at: number | null;
  name?: string | null;
  priority?: number | null;
  voided_at: number | null;
}

export interface StripeCreditTransaction {
  id: string;
  created: number;
  effective_at: number;
  type: 'credit' | 'debit' | null;
  credit_grant: Ref;
  /** credits_granted, or credits_application_invoice_voided (credit given back when an invoice is voided). */
  credit?: { amount: Amount; type: string; credits_application_invoice_voided?: { invoice: Ref } | null } | null;
  /** credits_applied (to an invoice line), credits_expired or credits_voided. */
  debit?: { amount: Amount; type: string; credits_applied?: { invoice: Ref; invoice_line_item?: string } | null } | null;
}

/** What the credit check needs of one invoice of the period. */
export interface CreditInvoice {
  id: string;
  currency: string;
  status?: string;
  /** ISO time the invoice's period ends: what a grant's effective and expiry dates are compared with. */
  periodEnd: string;
  /** ISO time Stripe finalized it; absent for a draft. */
  finalizedAt?: string;
  /** The price of each usage line (a grant may be limited to some prices). */
  usagePrices: string[];
  /** Billing credit on the invoice, minor units, positive. */
  creditMinor: number;
}

export interface StripeCreditPosition {
  currency: string;
  /** What the grants Stripe's rules allow on these invoices held when they were finalized, before these invoices used any. Minor units. */
  availableMinor: number;
  /**
   * What grants in the invoices' currency held that Stripe's rules keep from these invoices (a later effective date,
   * other prices). Minor units of that currency: a grant in another currency is never added in.
   */
  heldMinor: number;
  /** The currencies (upper case) of grants with a balance that are not in the invoices' currency; absent when none. */
  heldOtherCurrencies?: string[];
  /**
   * One line per grant with a balance, for a finding's evidence. Amounts are in minor units of the grant's own
   * currency, which is the invoices' unless `currency` says otherwise; formatted by the caller.
   */
  grants: { id: string; name?: string; grantedMinor: number; leftMinor: number; rule?: string; currency?: string }[];
}

export interface StripeCreditsResult {
  positions: Record<string, StripeCreditPosition>;
  /** Customers with grants whose credit is not compared, each with the reason. */
  notChecked: string[];
  warnings: string[];
}

const idOf = (v: Ref | null | undefined): string => (v == null ? '' : typeof v === 'string' ? v : v.id);
const day = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);

/**
 * One customer's position from their grants and the grants' ledger: a position, or the reason nothing is compared.
 * Pure: the caller reads Stripe.
 */
export function creditPosition(invoices: CreditInvoice[], grants: StripeCreditGrant[], ledger: StripeCreditTransaction[]): StripeCreditPosition | string {
  const live = invoices.filter((i) => i.status !== 'void');
  if (live.length === 0) return 'no invoice of the period to compare with';
  if (live.some((i) => i.status === 'draft' || !i.finalizedAt)) return 'an invoice is not finalized yet, and Stripe applies credits when it finalizes the invoice';
  const currency = live[0]!.currency;
  if (live.some((i) => i.currency !== currency)) return 'the invoices are in more than one currency';
  const ends = new Set(live.map((i) => i.periodEnd));
  if (ends.size > 1) return 'the invoices cover different periods, and which grants each could use is not computed';
  const periodEnd = Math.floor(Date.parse(live[0]!.periodEnd) / 1000);
  const finalized = maxOf(live.map((i) => Math.floor(Date.parse(i.finalizedAt!) / 1000)));
  if (!Number.isFinite(periodEnd) || !Number.isFinite(finalized)) return 'an invoice has a time that cannot be read';
  const own = new Set(live.map((i) => i.id));
  const usagePrices = [...new Set(live.flatMap((i) => i.usagePrices))];

  // The reading checks itself: what the ledger says these invoices used must be the credit on the invoices.
  let ledgerApplied = 0;
  for (const t of ledger) {
    const applied = t.debit?.type === 'credits_applied' ? idOf(t.debit.credits_applied?.invoice) : '';
    if (!applied || !own.has(applied)) continue;
    const v = t.debit!.amount.monetary?.value;
    if (typeof v !== 'number' || !Number.isSafeInteger(v)) return `a ledger entry (${t.id}) has no whole monetary amount`;
    ledgerApplied += v;
  }
  const onInvoices = live.reduce((s, i) => s + i.creditMinor, 0);
  if (ledgerApplied !== onInvoices) {
    return `the grants' ledger shows ${ledgerApplied} applied to the period's invoices and the invoices show ${onInvoices} (minor units): Kirbege's reading of one of them is off, so nothing is compared`;
  }

  const position: StripeCreditPosition = { currency, availableMinor: 0, heldMinor: 0, grants: [] };
  const other = new Set<string>();
  for (const g of grants) {
    const money = g.amount.monetary;
    if (!money || typeof money.value !== 'number' || !Number.isSafeInteger(money.value)) return `grant ${g.id} is not a whole monetary amount`;
    // What the grant held when the invoices were finalized, before they used any: its ledger up to then, without
    // the entries that apply it to these invoices.
    let granted = 0;
    let used = 0;
    let entries = 0;
    for (const t of ledger) {
      if (idOf(t.credit_grant) !== g.id || t.created > finalized) continue;
      entries++;
      const v = (t.credit ?? t.debit)?.amount.monetary?.value;
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) return `a ledger entry (${t.id}) has no whole monetary amount`;
      if (t.type === 'credit' && t.credit) granted += v;
      else if (t.type === 'debit' && t.debit) { if (!(t.debit.type === 'credits_applied' && own.has(idOf(t.debit.credits_applied?.invoice)))) used += v; }
      else return `a ledger entry (${t.id}) is neither a credit nor a debit`;
    }
    if (g.created > finalized) continue; // made after the invoices were finalized: it could not have applied
    const effective = g.effective_at ?? g.created;
    if (entries === 0) {
      // Stripe writes a grant's first ledger entry when the grant takes effect, not when it is made (measured in test
      // mode, 2026-12-15). A grant not yet in effect when the invoices were finalized has no entry up to then: it
      // held its whole amount, unless it had been voided by then.
      if (effective <= finalized) return `grant ${g.id} has no ledger entry up to the invoices' finalization`;
      if (g.voided_at != null && g.voided_at <= finalized) continue;
      granted = money.value;
    }
    const left = granted - used;
    if (left <= 0) continue;
    const row = { id: g.id, ...(g.name ? { name: g.name } : {}), grantedMinor: money.value, leftMinor: left };
    const scoped = (g.applicability_config?.scope?.prices ?? []).map((p) => p.id).filter((p): p is string => typeof p === 'string' && p !== '');
    let rule: string | undefined;
    const otherCurrency = money.currency.toLowerCase() !== currency.toLowerCase();
    if (otherCurrency) rule = `it is in ${money.currency.toUpperCase()} and the invoice in ${currency.toUpperCase()}`;
    else if (effective > periodEnd) rule = `it takes effect on ${day(effective)}, after the invoice's period ends (${day(periodEnd)}): Stripe uses a grant on invoices whose period ends on or after its effective date`;
    else if (g.expires_at != null && g.expires_at <= periodEnd) continue; // expired before the period ended: lost, not held back from this invoice
    else if (scoped.length > 0) {
      if (usagePrices.length === 0) return `grant ${g.id} is limited to some prices, and the invoices' usage lines name no price`;
      const covered = usagePrices.filter((p) => scoped.includes(p));
      if (covered.length === 0) rule = `it is limited to ${scoped.length === 1 ? 'price' : 'prices'} ${scoped.join(', ')}, and the usage is billed on ${usagePrices.join(', ')}`;
      else if (covered.length < usagePrices.length) return `grant ${g.id} is limited to some of the prices the invoices bill usage on, and how its credit splits across the lines is not computed`;
    }
    if (otherCurrency) {
      // Held, but not money in the invoices' currency: named with its own currency, and added to no amount.
      other.add(money.currency.toUpperCase());
      position.grants.push({ ...row, rule: rule!, currency: money.currency.toLowerCase() });
    } else if (rule) { position.heldMinor += left; position.grants.push({ ...row, rule }); } else { position.availableMinor += left; position.grants.push(row); }
  }
  if (other.size > 0) position.heldOtherCurrencies = [...other].sort();
  if (!Number.isSafeInteger(position.availableMinor) || !Number.isSafeInteger(position.heldMinor)) return 'the grants add up to more than can be read exactly';
  return position;
}

async function listAll<T extends { id: string }>(client: StripeClient, path: string, params: Record<string, string | number>): Promise<T[]> {
  const out: T[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await client.request<{ data: T[]; has_more?: boolean }>('GET', path, { ...params, limit: 100, ...(after ? { starting_after: after } : {}) });
    out.push(...page.data);
    if (!page.has_more || page.data.length === 0) return out;
    after = page.data.at(-1)!.id;
  }
}

/**
 * Reads the credit grants of each customer who has invoices in the period, and the grants' ledger for those who have
 * any. A customer with no grant gets no position: there is nothing to compare. If Stripe refuses a read (a
 * restricted key without access to billing credits), nothing is compared for anyone and the result says so.
 */
export async function fetchStripeCredits(client: StripeClient, invoices: Record<string, CreditInvoice[]>): Promise<StripeCreditsResult> {
  const result: StripeCreditsResult = { positions: {}, notChecked: [], warnings: [] };
  for (const [customer, own] of Object.entries(invoices)) {
    if (own.length === 0) continue;
    let grants: StripeCreditGrant[];
    let ledger: StripeCreditTransaction[] = [];
    try {
      grants = await listAll<StripeCreditGrant>(client, '/v1/billing/credit_grants', { customer });
      if (grants.length > 0) ledger = await listAll<StripeCreditTransaction>(client, '/v1/billing/credit_balance_transactions', { customer });
    } catch (err) {
      // A gap in what was compared, not a fault in the run: said with the other things not compared.
      return { positions: {}, warnings: [], notChecked: [`Stripe credit grants could not be read (${(err as Error).message}): credit on invoices is not compared with the grants. A restricted key needs read access to billing credits.`] };
    }
    if (grants.length === 0) continue;
    const p = creditPosition(own, grants, ledger);
    if (typeof p === 'string') result.notChecked.push(`Credit grants for ${customer}: ${p}.`);
    else if (p.grants.length > 0) result.positions[customer] = p;
  }
  return result;
}
