/**
 * `kirbege scan`: one command, no config, no ledger. Reads a Stripe account (GET only) and compares, for every
 * metered line on recently finalized invoices, what the meter counted over the line's period with the quantity the
 * invoice billed.
 *
 * What it catches: usage Stripe counted but did not bill. Stripe documents that events arriving after an invoice is
 * finalized are accepted into the meter's summaries but are not billed on that invoice or the next one. Also meter
 * events cancelled after finalization, and usage lines that do not match the meter.
 *
 * What it cannot see: usage your app never sent, or that Stripe rejected. Only your own records show that, which is
 * what `kirbege assure` with a ledger adds. The report says so, every time.
 *
 * Confidence: Stripe's own counts on both sides, so a shortfall over a period aligned to whole minutes is confirmed, if
 * nothing else is open (a free trial, a discount, billing credit, a charge made since: core proof.ts decides).
 * Meter summaries are queried by whole minutes; when a line's period is not minute-aligned, the boundary minutes
 * may hold events of the neighbouring period, so the difference is potential. Money is priced with the line's own
 * Stripe price, in the invoice's currency, exactly (decimal arithmetic, integer minor units). Lines whose price transforms the quantity, and
 * meters whose aggregation is `last`, are not compared and are listed.
 */
import { Decimal } from '@kirbege/core';
import { calculateInvoice } from '@kirbege/pricing-engine';
import { addMinor, decide, exactMinor, HttpAbortError, nothingKnown, stripeDashboardUrl, type Decision, type Facts } from '@kirbege/core';
import { StripeSafetyError, type StripeClient } from './client.js';
import { wasPaid } from './refunds.js';
import { overlap, trialReader } from './trials.js';
import { priceInCurrency, stripeMinorDigits, stripeUsagePrice, type StripeMeter, type StripePrice } from './drift.js';
import { isoFromUnix } from '@kirbege/core';

const D = Decimal;

interface ScanLine {
  id: string;
  quantity?: number | null;
  quantity_decimal?: string | null;
  amount?: number;
  description?: string | null;
  /** Older API versions: `invoiceitem` for an invoice item. */
  type?: string;
  period?: { start: number; end: number } | null;
  pricing?: { price_details?: { price?: string | { id: string } } | null } | null;
  price?: string | { id: string } | null;
  proration?: boolean;
  /** A subscription's own line, or an invoice item, which a subscription's proration is as well. */
  parent?: { subscription_item_details?: LineParent | null; invoice_item_details?: LineParent | null } | null;
  /** Older API versions. */
  subscription?: string | { id: string } | null;
  discount_amounts?: { amount: number }[] | null;
}
interface LineParent { proration?: boolean; subscription?: string | { id: string } | null }
interface ScanInvoice {
  id: string;
  customer: string | { id: string };
  currency: string;
  status: string | null;
  created: number;
  status_transitions?: { finalized_at?: number | null } | null;
  /** `subscription_threshold`: sent in the middle of a period, when the usage reached an amount. */
  billing_reason?: string | null;
  /** Credited by credit notes, before and after the invoice was paid. */
  pre_payment_credit_notes_amount?: number | null;
  post_payment_credit_notes_amount?: number | null;
  /** What was paid on it, which can be refunded without a credit note (refunds.ts). */
  amount_paid?: number | null;
  total_discount_amounts?: { amount: number }[] | null;
  /** Taken off before tax: discounts again, and the customer's billing credit. */
  total_pretax_credit_amounts?: { amount: number; type?: string }[] | null;
  lines: { data: ScanLine[]; has_more: boolean };
}

/** An amount in a currency's smallest unit, written out: 9000 is 90.00 USD. */
const amountText = (minor: number, currency: string) => `${new D(minor).div(new D(10).pow(stripeMinorDigits(currency))).toFixed(stripeMinorDigits(currency))} ${currency.toUpperCase()}`;

export interface ScanFinding {
  /** confirmed and potential: a gap between the meter and the invoice. investigate: a meter that went silent, or usage on a meter no line bills. */
  confidence: 'confirmed' | 'potential' | 'investigate';
  /**
   * gap (the default): counted and billed differ. silent: the meter stopped counting while the price is still invoiced.
   * unbilled: the meter counted usage in a window where the customer's invoices bill other meters but not this one (its
   * price was moved to another meter's, or removed): counted, on no line.
   */
  kind?: 'gap' | 'silent' | 'unbilled';
  customer: string;
  invoice: string;
  /** The invoice's lines that were compared (kind gap): what another report on the same lines is recognized by. */
  invoiceLines?: string[];
  /** The invoice in the Stripe Dashboard. */
  invoiceUrl: string;
  meter: string;
  /**
   * The ID of the price on the lines compared (kind gap, when one price bills them all). The scan does not check the
   * price; the ID is what reads it: `kirbege import --from stripe --plan <name>=<this> --dry-run`.
   */
  price?: string;
  period: { start: string; end: string };
  counted: string;
  invoiced: string;
  /** Positive: counted, not billed. Negative: billed more than counted. Null when it could not be priced. */
  amountMinor: number | null;
  currency: string;
  /**
   * One-off charges (invoice items) the customer was sent on a later invoice: one of them may have billed this shortfall
   * by hand, which changes neither the meter's count nor the line's quantity.
   */
  billedSince?: { invoice: string; line: string; amountMinor: number; description?: string; /** The invoice is a draft: nobody was sent it yet. */ draft?: true }[];
  /** The one of them that is exactly this amount, or that of all the customer's differences: the finding is then potential. */
  maybeBilled?: { invoice: string; line: string; amountMinor: number; description?: string; draft?: true };
  /** On over-billing: what credit notes on the invoice have given back already, whatever for. The finding is then potential. */
  creditedMinor?: number;
  /** What the customer's billing credit paid of the invoice: it may pay for the difference too. The finding is then potential. */
  creditUsedMinor?: number;
  /** What a confirmed finding needs and this one lacks, each with why (core proof.ts). */
  missing?: Decision['missing'];
  why: string;
}

export interface ScanResult {
  scannedFrom: string;
  scannedTo: string;
  invoices: number;
  /** Metered lines read (a line whose price could not be read is not known to be metered, and is not counted). */
  lines: number;
  /** Lines compared with their meter's count. */
  compared: number;
  /** Lines read but not compared, a price that could not be read included: each has its reason in `skipped`. */
  notCompared: number;
  findings: ScanFinding[];
  /**
   * The currencies this scan looked at, found in or not (a report is made for each): those with a metered line, and
   * those of voided invoices, whose findings are gone with them.
   */
  currencies: string[];
  /** Per currency: confirmed and potential, each way, never added together. */
  totals: Record<string, ScanTotals>;
  skipped: string[];
  /**
   * Per currency, the customers with a line whose price or meter could not be read. What they were billed is known only
   * in part, so an earlier finding of theirs that this scan does not repeat was not looked at again: it is not fixed.
   */
  partlyChecked?: Record<string, string[]>;
  /**
   * Per currency, the metered lines that were read and not compared with their meter (their usage is billed on several
   * invoices, or they cover less than a minute). An earlier finding on one of them was not looked at again either. Not
   * here: lines of a free trial, which the scan did look at, and which owe nothing.
   */
  linesNotCompared?: Record<string, { customer: string; invoice: string; meter: string; start: string }[]>;
  /**
   * The silent and unbilled findings an earlier scan may have made that this one did look at, and does not make: the
   * meter counted usage since, or what no line billed is billed now, or is gone. Each needs lines from before it to be
   * seen at all, which leave the window while the problem goes on: one that is neither found nor here was not looked at.
   */
  lookedAtAgain?: { kind: 'silent' | 'unbilled'; customer: string; meter: string; start: string }[];
  /** True when the scan stopped at its invoice limit: older invoices were not read, and scannedFrom is the last one that was. */
  capped?: boolean;
  requests: number;
  mode: 'test' | 'live-read';
}

/** Under: charged less than the counted usage costs. Over: charged more. */
export interface ScanTotals { confirmedUnderMinor: number; potentialUnderMinor: number; confirmedOverMinor: number; potentialOverMinor: number }

const ref = (v: string | { id: string } | null | undefined) => (v == null ? undefined : typeof v === 'string' ? v : v.id);
const iso = isoFromUnix;

/**
 * A read that failed for its own reasons (a missing permission, a deleted price) skips the line. A safety refusal or
 * a cancelled scan stops the whole scan: neither may be reported as a line that was merely not compared.
 */
const fatal = (err: unknown) => err instanceof StripeSafetyError || err instanceof HttpAbortError;

/** The charge for a quantity under a Stripe price, in integer minor units. Stripe bills a total below zero as zero. */
export function chargeMinor(price: StripePrice, quantity: string): number | null {
  const usage = stripeUsagePrice(price);
  if (typeof usage === 'string') return null;
  const digits = stripeMinorDigits(price.currency);
  const inv = calculateInvoice({ currency: price.currency, minorUnitDigits: digits, usage }, { usage: D.max(quantity, 0).toString() });
  return exactMinor(new D(inv.subtotal).times(new D(10).pow(digits)).toDecimalPlaces(0).toFixed(), 'charge');
}

/**
 * `testClock`: scan the customers on one Stripe test clock, at the clock's time. Stripe leaves test-clock invoices out
 * of the account-wide invoice list (verified 2026-12-03 in a sandbox: GET /v1/invoices returned none of them; with
 * customer= it did), so a test-mode scan without it never sees them.
 */
/** Meter reads in flight at once: well under Stripe's read limits (25/s in test mode, 100/s live). */
export const SCAN_CONCURRENCY = 8;

export async function scanStripe(client: StripeClient, opts: { now: Date; days?: number; maxInvoices?: number; testClock?: string; concurrency?: number }): Promise<ScanResult> {
  // A first look covers the past year by default; scheduled runs (the hub's hosted scan) pass a shorter window.
  const days = opts.days ?? 365;
  let customers: (string | undefined)[] = [undefined];
  let nowUnix = Math.floor(opts.now.getTime() / 1000);
  if (opts.testClock) {
    const clock = await client.request<{ id: string; frozen_time: number }>('GET', `/v1/test_helpers/test_clocks/${encodeURIComponent(opts.testClock)}`);
    nowUnix = clock.frozen_time + 1;
    customers = [];
    for (let after: string | undefined; ;) {
      const page = await client.request<{ data: { id: string }[]; has_more?: boolean }>('GET', '/v1/customers', { limit: 100, test_clock: clock.id, ...(after ? { starting_after: after } : {}) });
      customers.push(...page.data.map((c) => c.id));
      if (!page.has_more || page.data.length === 0) break;
      after = page.data.at(-1)!.id;
    }
  }
  const toUnix = nowUnix;
  const fromUnix = toUnix - days * 86_400;
  // No limit unless one is asked for: a year of a large account is read in full (rate limits are retried).
  const maxInvoices = opts.maxInvoices;
  const skipped: string[] = [];
  const prices = new Map<string, StripePrice | null>(); // by price and invoice currency
  const meters = new Map<string, StripeMeter | null>();
  const getPrice = async (id: string, currency: string) => {
    const key = `${id}|${currency}`;
    if (!prices.has(key)) {
      // Stripe leaves a tiered price's tiers out unless they are asked for, and without them nothing on it has an amount.
      // The same goes for its amounts in other currencies, and their tiers. A currency the price is not sold in is no
      // error: the answer has the others (measured in test mode, 2026-12-16; docs/stripe-verification.md).
      try { prices.set(key, await client.request<StripePrice>('GET', `/v1/prices/${encodeURIComponent(id)}`, { expand: { 0: 'tiers', 1: `currency_options.${currency}.tiers` } })); }
      catch (err) { if (fatal(err)) throw err; prices.set(key, null); }
    }
    return prices.get(key)!;
  };
  const getMeter = async (id: string) => {
    if (!meters.has(id)) {
      try { meters.set(id, await client.request<StripeMeter>('GET', `/v1/billing/meters/${encodeURIComponent(id)}`)); }
      catch (err) { if (fatal(err)) throw err; meters.set(id, null); }
    }
    return meters.get(id)!;
  };

  // Metered lines grouped by customer, meter and period: several prices on one meter bill one count. Each invoice is
  // grouped as soon as it is read and then dropped, so memory follows the number of metered lines, not invoices.
  interface Group { customer: string; invoice: string; meter: string; currency: string; start: number; end: number; invoiced: Decimal; price: StripePrice; samePrice: boolean; proration: boolean; /** The subscription it bills, and how often its price does ("1 month"). */ subscription?: string; every: string; threshold: boolean; created: number; discounted: boolean; lines: string[]; finalized: number; /** What its lines charge; null where one does not say. */ charged: number | null; /** What credit notes on the invoice gave back. */ credited: number; /** Whether anything was paid on it. */ paid: boolean; /** What the customer's billing credit paid of it. */ creditUsed: number }
  const groups = new Map<string, Group>();
  // Lines whose price or meter could not be read. Without its price, a line may bill any meter.
  const unread: { customer: string; invoice: string; currency: string; start: number; end: number; meter: string | null }[] = [];
  const currencies = new Set<string>();
  // What customers were charged with an invoice item of no subscription's: how a shortfall is billed by hand.
  const byHand: { customer: string; currency: string; finalized: number; charge: NonNullable<ScanFinding['billedSince']>[number] }[] = [];
  // The invoices read and compared, and the customers with a draft, which is neither.
  const read = new Set<string>();
  const withDraft = new Set<string>();
  const linesNotCompared: NonNullable<ScanResult['linesNotCompared']> = {};
  let lineCount = 0;
  let notCompared = 0;
  let compared = 0;
  const linesOf = async (inv: ScanInvoice): Promise<ScanLine[]> => {
    const lines = [...inv.lines.data];
    if (inv.lines.has_more) {
      let a = lines.at(-1)?.id;
      for (;;) {
        const more = await client.request<{ data: ScanLine[]; has_more?: boolean }>('GET', `/v1/invoices/${encodeURIComponent(inv.id)}/lines`, { limit: 100, ...(a ? { starting_after: a } : {}) });
        lines.push(...more.data);
        if (!more.has_more || more.data.length === 0) break;
        a = more.data.at(-1)!.id;
      }
    }
    return lines;
  };
  const subscriptionOf = (l: ScanLine) => ref(l.parent?.subscription_item_details?.subscription) ?? ref(l.parent?.invoice_item_details?.subscription) ?? ref(l.subscription);
  /** An invoice item of no subscription's, prorations left out. A draft's will be charged when it is sent, after every invoice read here. */
  const noteByHand = (inv: ScanInvoice, l: ScanLine, finalized: number) => {
    if (!(l.parent?.invoice_item_details || l.type === 'invoiceitem') || (l.parent?.invoice_item_details?.proration ?? l.proration) || (l.amount ?? 0) <= 0) return;
    byHand.push({ customer: ref(inv.customer)!, currency: inv.currency.toLowerCase(), finalized, charge: { invoice: inv.id, line: l.id, amountMinor: exactMinor(l.amount!, `Stripe invoice ${inv.id} line ${l.id}`), ...(l.description ? { description: l.description } : {}), ...(inv.status === 'draft' ? { draft: true as const } : {}) } });
  };
  const addInvoice = async (inv: ScanInvoice, finalized: number) => {
    read.add(inv.id);
    const lines = await linesOf(inv);
    const creditUsed = (inv.total_pretax_credit_amounts ?? []).filter((c) => c.type !== 'discount').reduce((s, c) => addMinor(s, exactMinor(c.amount, `Stripe invoice ${inv.id} billing credit`)), 0);
    const credited = addMinor(exactMinor(inv.pre_payment_credit_notes_amount ?? 0, `Stripe invoice ${inv.id} credit notes`), exactMinor(inv.post_payment_credit_notes_amount ?? 0, `Stripe invoice ${inv.id} credit notes`));
    const off = (l: ScanLine) => (l.discount_amounts ?? []).some((d) => d.amount);
    // Taken off the invoice, with no line that says it is off that one: it may be off any.
    const offAny = (inv.total_discount_amounts ?? []).some((d) => d.amount) && !lines.some(off);
    for (const l of lines) {
      noteByHand(inv, l, finalized);
      const priceId = ref(l.pricing?.price_details?.price) ?? ref(l.price);
      if (!priceId || !l.period) continue;
      // A metered price's proration line is the usage before a price change, billed when the change was made
      // (verified in test mode, 2026-12-05; docs/stripe-verification.md): it is compared over its own dates.
      // Prorations of other prices are fees, which are not metered, and are skipped below.
      const proration = Boolean(l.parent?.subscription_item_details?.proration ?? l.parent?.invoice_item_details?.proration ?? l.proration);
      const subscription = subscriptionOf(l);
      const customer = ref(inv.customer)!;
      const couldNotRead = (meter: string | null) => {
        notCompared++;
        currencies.add(inv.currency.toLowerCase());
        unread.push({ customer, invoice: inv.id, currency: inv.currency.toLowerCase(), start: l.period!.start, end: l.period!.end, meter });
      };
      const price = await getPrice(priceId, inv.currency.toLowerCase());
      if (!price) { couldNotRead(null); skipped.push(`Invoice ${inv.id} line ${l.id}: price ${priceId} could not be read.`); continue; }
      const meterId = price.recurring?.usage_type === 'metered' ? price.recurring.meter : null;
      if (!meterId) continue;
      lineCount++;
      currencies.add(inv.currency.toLowerCase());
      // A package price's line carries the units, not the packages (measured in test mode, 2026-12-16;
      // docs/stripe-verification.md), so it is compared like any other, and priced by whole packages.
      const meter = await getMeter(meterId);
      if (!meter) { couldNotRead(meterId); skipped.push(`Invoice ${inv.id} line ${l.id}: meter ${meterId} could not be read.`); continue; }
      if (meter.default_aggregation?.formula === 'last') { notCompared++; skipped.push(`Meter ${meterId} bills the last value in the period, which summaries cannot add up; not compared.`); continue; }
      const key = `${customer}|${meterId}|${l.period.start}|${l.period.end}|${inv.id}`;
      const q = new D(l.quantity_decimal ?? String(l.quantity ?? 0));
      const g = groups.get(key);
      if (g) { g.invoiced = g.invoiced.plus(q); g.lines.push(l.id); if (g.price.id !== price.id) g.samePrice = false; if (g.subscription !== subscription) delete g.subscription; g.discounted ||= offAny || off(l); g.charged = g.charged === null || l.amount === undefined ? null : addMinor(g.charged, exactMinor(l.amount, `Stripe invoice ${inv.id} line ${l.id}`)); }
      else groups.set(key, { customer, invoice: inv.id, meter: meterId, currency: inv.currency, start: l.period.start, end: l.period.end, invoiced: q, price, samePrice: true, proration, ...(subscription ? { subscription } : {}),
        every: `${price.recurring!.interval_count ?? 1} ${price.recurring!.interval}`, threshold: inv.billing_reason === 'subscription_threshold', created: inv.created, discounted: offAny || off(l), lines: [l.id], finalized, credited, paid: wasPaid(inv), creditUsed, charged: l.amount === undefined ? null : exactMinor(l.amount, `Stripe invoice ${inv.id} line ${l.id}`) });
    }
  };

  // Finalized invoices of the last `days` days (created in a slightly wider window, filtered by finalization). Every
  // page is read unless --max-invoices sets a limit.
  let invoiceCount = 0;
  let drafts = 0;
  let capped = false;
  let oldestRead = toUnix;
  outer: for (const customer of customers) {
    for (let after: string | undefined; ;) {
      const page = await client.request<{ data: ScanInvoice[]; has_more?: boolean }>('GET', '/v1/invoices', {
        limit: 100,
        // On a test clock, Stripe's created filter compares real creation time, not the clock's (seen 2026-12-03): filter
        // by finalization below instead, over the clock's few customers.
        ...(opts.testClock ? {} : { created: { gte: fromUnix - 3 * 86_400, lt: toUnix } }), ...(customer ? { customer } : {}), ...(after ? { starting_after: after } : {}),
      });
      for (const inv of page.data) {
        if (inv.status === 'draft') {
          drafts++;
          withDraft.add(ref(inv.customer)!);
          for (const l of await linesOf(inv)) noteByHand(inv, l, Number.POSITIVE_INFINITY);
          continue;
        }
        if (inv.status === 'void') currencies.add(inv.currency.toLowerCase());
        if (!inv.status || !['open', 'paid', 'uncollectible'].includes(inv.status)) continue;
        const finalized = inv.status_transitions?.finalized_at ?? inv.created;
        if (finalized < fromUnix || finalized >= toUnix) continue;
        if (maxInvoices !== undefined && invoiceCount >= maxInvoices) { capped = true; break outer; }
        invoiceCount++;
        oldestRead = Math.min(oldestRead, inv.created);
        await addInvoice(inv, finalized);
      }
      if (!page.has_more || page.data.length === 0) break;
      after = page.data.at(-1)!.id;
    }
  }
  if (opts.testClock) skipped.push(`Test clock ${opts.testClock}: ${customers.length} ${customers.length === 1 ? 'customer' : 'customers'}, scanned at the clock's time (${iso(nowUnix - 1)}).`);
  else if (client.mode === 'test') skipped.push('Invoices of customers on test clocks are not in Stripe\'s invoice list: scan them with --test-clock <id>.');
  if (capped) skipped.push(`Stopped at ${maxInvoices} invoices (--max-invoices); older ones in the window were not scanned.`);
  if (drafts) skipped.push(`${drafts} draft ${drafts === 1 ? 'invoice was' : 'invoices were'} left out: a draft's usage can still change until Stripe finalizes it.`);

  const findings: ScanFinding[] = [];
  // Every compared line, for the silent-meter check below.
  const observed: { g: Group; counted: Decimal }[] = [];
  const split = billedInParts([...groups.values()]);
  const trialOf = trialReader(client);
  const leftAlone = (g: Group) => {
    notCompared += g.lines.length;
    (linesNotCompared[g.currency.toLowerCase()] ??= []).push({ customer: g.customer, invoice: g.invoice, meter: g.meter, start: iso(g.start) });
  };
  // Every line of the customers with a difference that may be billed on an invoice this scan did not compare: one
  // finalized before its window, a draft, or one past --max-invoices. Read for those customers only, once each.
  type Part = Parameters<typeof billedInParts>[0][number];
  const elsewhere = new Map<string, Promise<Part[]>>();
  const unreadParts = async (customer: string): Promise<Part[]> => {
    const own = [...groups.values()].filter((g) => g.customer === customer);
    const since = own.reduce((t, g) => Math.min(t, g.start), toUnix);
    const out: Part[] = [];
    for (let after: string | undefined; ;) {
      const page = await client.request<{ data: ScanInvoice[]; has_more?: boolean }>('GET', '/v1/invoices', {
        customer, limit: 100, ...(opts.testClock ? {} : { created: { gte: since, lt: toUnix } }), ...(after ? { starting_after: after } : {}),
      });
      for (const inv of page.data) {
        if (read.has(inv.id) || ref(inv.customer) !== customer || !['draft', 'open', 'paid', 'uncollectible'].includes(inv.status ?? '')) continue;
        for (const l of await linesOf(inv)) {
          const priceId = ref(l.pricing?.price_details?.price) ?? ref(l.price);
          const subscription = subscriptionOf(l);
          if (!priceId || !l.period || !subscription) continue;
          const price = await getPrice(priceId, inv.currency.toLowerCase());
          // A price that cannot be read may bill any meter of theirs.
          const on = !price ? [...new Set(own.map((g) => g.meter))] : price.recurring?.usage_type === 'metered' && price.recurring.meter ? [price.recurring.meter] : [];
          for (const meter of on) out.push({ customer, meter, invoice: inv.id, start: l.period.start, end: l.period.end, subscription, threshold: inv.billing_reason === 'subscription_threshold', created: inv.created });
        }
      }
      if (!page.has_more || page.data.length === 0) break;
      after = page.data.at(-1)!.id;
    }
    return out;
  };
  const alsoBilled = async (g: Group): Promise<boolean> => {
    if (!capped && g.start >= fromUnix && !withDraft.has(g.customer)) return false;
    if (!elsewhere.has(g.customer)) elsewhere.set(g.customer, unreadParts(g.customer));
    const others = await elsewhere.get(g.customer)!;
    // The line may be of several subscriptions: any of theirs may be the one.
    return others.length > 0 && billedInParts([g, ...others.map((o) => (g.subscription ? o : { ...o, subscription: undefined }))]).has(g);
  };
  const compare = async (g: Group) => {
    if (split.has(g)) {
      leftAlone(g);
      skipped.push(`Invoice ${g.invoice}: the same subscription's usage on meter ${g.meter} around ${iso(g.start).slice(0, 10)} to ${iso(g.end).slice(0, 10)} is billed on more than one invoice (as with a billing threshold), and the meter's count is not known to be one line's; not compared.`);
      return;
    }
    const startMin = Math.floor(g.start / 60) * 60;
    const endMin = Math.floor(g.end / 60) * 60;
    if (endMin <= startMin) {
      leftAlone(g);
      skipped.push(`Invoice ${g.invoice}: meter ${g.meter}'s line covers less than a whole minute, and meter summaries count whole minutes; not compared.`);
      return;
    }
    const aligned = startMin === g.start && endMin === g.end;
    let counted = new D(0);
    let a: string | undefined;
    for (;;) {
      const page = await client.request<{ data: { id: string; aggregated_value: number | string }[]; has_more?: boolean }>(
        'GET', `/v1/billing/meters/${encodeURIComponent(g.meter)}/event_summaries`,
        { customer: g.customer, start_time: startMin, end_time: endMin, limit: 100, ...(a ? { starting_after: a } : {}) },
      );
      for (const s of page.data) counted = counted.plus(new D(String(s.aggregated_value)));
      if (!page.has_more || page.data.length === 0) break;
      a = page.data.at(-1)!.id;
    }
    // Corrections can take a meter's total below zero, which Stripe bills as zero (its page "Record usage with the API", read 2026-12-16): the same as none.
    const diff = D.max(counted, 0).minus(g.invoiced);
    if (!diff.isZero() && await alsoBilled(g)) {
      leftAlone(g);
      skipped.push(`Invoice ${g.invoice}: meter ${g.meter} counted ${counted} and it bills ${g.invoiced}, but the same subscription's usage for this time is also on an invoice this scan did not compare (a draft, one finalized before the scan's window, or one past --max-invoices); not compared.`);
      return;
    }
    // Counted above what the lines read bill, next to a line nobody could read: that line may bill the rest.
    if (diff.isPositive() && !diff.isZero() && unread.some((u) => u.meter === null && u.invoice === g.invoice && overlap(u, g))) {
      notCompared += g.lines.length;
      skipped.push(`Invoice ${g.invoice}: meter ${g.meter} counted ${counted} and the lines that could be read bill ${g.invoiced}, but another line for the same time has a price that could not be read and may bill the rest; not compared.`);
      return;
    }
    // Priced in the invoice's currency, which need not be the price's own; with no amount in it, the gap has none.
    const price = g.samePrice ? priceInCurrency(g.price, g.currency) : null;
    const priced = price ? [chargeMinor(price, counted.toString()), chargeMinor(price, g.invoiced.toString())] : [null, null];
    const amountMinor = priced[0] === null || priced[1] === null ? null : addMinor(priced[0]!, -priced[1]!);
    const under = diff.isPositive();
    // Counted, and charged nothing: what a free trial's line looks like. The subscription says whether it is one's.
    const trial = diff.isPositive() && !diff.isZero() && amountMinor !== 0 && g.subscription && (g.invoiced.isZero() || g.charged === 0) ? await trialOf(g.invoice, g.subscription) : null;
    if (trial && trial !== 'unread' && overlap(trial, g)) {
      notCompared += g.lines.length;
      skipped.push(`Invoice ${g.invoice}: meter ${g.meter} counted ${counted} for ${g.customer} in a free trial (${iso(trial.start).slice(0, 10)} to ${iso(trial.end).slice(0, 10)}), which Stripe does not bill; not compared.`);
      return;
    }
    const maybeTrial = trial === 'unread';
    observed.push({ g, counted });
    compared += g.lines.length;
    if (diff.isZero()) return;
    const billedSince = under && amountMinor !== 0 ? byHand.filter((b) => b.customer === g.customer && b.currency === g.currency.toLowerCase() && b.finalized > g.finalized).map((b) => b.charge) : [];
    const creditedMinor = amountMinor !== null && amountMinor < 0 ? g.credited : 0;
    const creditUsedMinor = amountMinor ? g.creditUsed : 0;
    // Billed too much on an invoice that was paid: a refund made without a credit note is not on it, and is not read here.
    const maybeRefunded = amountMinor !== null && amountMinor < 0 && g.paid;
    // A line that charges nothing shows nothing taken off it: a coupon or credit may have been there for this usage.
    const unseen = amountMinor && (g.invoiced.isZero() || g.charged === 0) ? 'the line charges nothing, so the invoice would not show it' : null;
    const facts: Facts = {
      ...nothingKnown(),
      // The count, the invoice and the price are all Stripe's, for one price: its quantity is the meter's.
      unit: null,
      subscribed: maybeTrial ? 'the line charges nothing, as in a free trial, and the key could not read the subscription' : null,
      counted: aligned ? null : 'the line\'s period does not start and end on whole minutes, as the meter is read',
      // Of finalized invoices only; what else may bill this usage was looked for above, and one-off charges are below.
      invoiced: null, final: null,
      discount: g.discounted && amountMinor ? 'the invoice takes one off' : unseen,
      credit: creditUsedMinor ? `billing credit paid ${amountText(creditUsedMinor, g.currency)} of the invoice` : unseen,
      given_back: creditedMinor ? `credit notes gave back ${amountText(creditedMinor, g.currency)}` : maybeRefunded ? 'it was paid, and refunds of its payments are not read' : null,
      whole: null, reader: null,
      pricing: g.price.tiers_mode === 'volume' ? 'its price is by volume: more units can cost less' : null,
    };
    // Billed above the count proves nothing here: events may have been cancelled since, or sit at the period's edge.
    const { confidence, missing } = decide(!under ? undefined : amountMinor !== null && amountMinor < 0 ? 'quantity_over' : 'quantity_under', facts);
    findings.push({
      ...(billedSince.length ? { billedSince } : {}),
      ...(creditedMinor ? { creditedMinor } : {}), ...(creditUsedMinor ? { creditUsedMinor } : {}),
      confidence, ...(missing.length ? { missing } : {}),
      customer: g.customer, invoice: g.invoice, invoiceLines: g.lines, invoiceUrl: stripeDashboardUrl(g.invoice, client.mode === 'live-read' ? 'live' : 'test') ?? '', meter: g.meter,
      ...(g.samePrice ? { price: g.price.id } : {}),
      period: { start: iso(g.start), end: iso(g.end) },
      counted: counted.toString(), invoiced: g.invoiced.toString(),
      amountMinor, currency: g.currency,
      why: (under
        ? `The meter counted ${counted} for this period; invoice ${g.invoice} billed ${g.invoiced}. ${g.proration ? 'This line bills the usage before a price change, priced when the change was made: usage for it that reached Stripe after the change is counted but not billed.' : 'Usage that reached Stripe after the invoice was finalized is counted but not billed.'}${aligned ? '' : ' The period does not start or end on a whole minute, so boundary events may belong to the neighbouring period.'}`
        : `Invoice ${g.invoice} billed ${g.invoiced}; the meter now counts ${counted} for the period. Events cancelled after the invoice was finalized, or a boundary effect; check before crediting.`)
        + (g.discounted && amountMinor ? ' The invoice takes a discount off, and the amount is before it: if the discount covers this usage too, the difference is worth less.' : '')
        + (creditUsedMinor ? ` The customer's billing credit paid ${amountText(creditUsedMinor, g.currency)} of this invoice: ${amountMinor! > 0 ? 'on time, this usage may have been paid from it as well, and nothing more be due' : 'what was billed too much may have come out of that credit, not out of their pocket'}.` : '')
        + (creditedMinor ? ` Credit notes on this invoice have given back ${amountText(creditedMinor, g.currency)} already, which may be for this.` : '')
        + (under && maybeRefunded && !creditedMinor ? ' The invoice was paid, and a refund of that does not show on it: check for one before crediting.' : '')
        + (unseen && !maybeTrial ? ' The line charges nothing, so a discount or billing credit that would have covered this usage does not show on the invoice.' : '')
        + (maybeTrial ? ' The line charges nothing, as in a free trial, which Stripe does not bill; whether this is one could not be read (the key needs Read on Subscriptions).' : ''),
    });
  };
  // A few meter reads at a time: a year of a large account is thousands of reads. Stripe's rate limits are retried
  // with backoff by the client; the order of the results does not depend on which read finishes first.
  const queue = [...groups.values()];
  const workers = Array.from({ length: Math.min(opts.concurrency ?? SCAN_CONCURRENCY, queue.length) }, async () => {
    for (let g = queue.shift(); g; g = queue.shift()) await compare(g);
  });
  await Promise.all(workers);
  // A one-off charge of exactly what one shortfall is worth, or all of the customer's together, may well be its bill.
  for (const f of findings) {
    if (!f.billedSince || !f.amountMinor) continue;
    const all = findings.filter((x) => x.customer === f.customer && x.currency === f.currency && (x.amountMinor ?? 0) > 0).reduce((s, x) => addMinor(s, x.amountMinor!), 0);
    const same = f.billedSince.find((b) => b.amountMinor === f.amountMinor) ?? f.billedSince.find((b) => b.amountMinor === all);
    if (!same) continue;
    f.confidence = 'potential';
    f.missing = [...(f.missing ?? []), { fact: 'invoiced', why: 'a one-off charge made since may be for this' }];
    f.maybeBilled = same;
    f.why += ` ${same.draft ? `Draft invoice ${same.invoice} will charge` : `Invoice ${same.invoice} has since charged`} the customer exactly ${same.amountMinor === f.amountMinor ? 'this amount' : 'what all their differences come to'} as a one-off${same.description ? ` ("${same.description}")` : ''}: it may be this usage, billed by hand.`;
  }
  findings.push(...silentMeters(observed, client.mode === 'live-read' ? 'live' : 'test'));
  const lookedAtAgain: NonNullable<ScanResult['lookedAtAgain']> = heardFrom(observed, findings);
  // A meter whose lines stop while the customer's invoices go on billing another meter: what it counted in the window
  // no line of its own covers is billed nowhere (measured in test mode, docs/stripe-verification.md, W5). Read only for
  // customers billed on more than one meter, and only over such windows: usually none. Where no invoice of the meter's own
  // subscription for that time was read, its usage may be billed on one still to come, or on one before the scan's
  // window: nothing is said of it but that it was not looked at.
  const all = [...groups.values()];
  const windows = uncoveredWindows(all);
  // Billed after all, on an invoice of its own, for time another of the customer's meters was billed for elsewhere.
  const byCustomer = new Map<string, Group[]>();
  for (const g of all) byCustomer.set(g.customer, [...(byCustomer.get(g.customer) ?? []), g]);
  for (const g of all) if (byCustomer.get(g.customer)!.some((h) => h.meter !== g.meter && h.invoice !== g.invoice && overlap(h, g))) lookedAtAgain.push({ kind: 'unbilled', customer: g.customer, meter: g.meter, start: iso(Math.ceil(g.start / 60) * 60) });
  const open = [...new Set(uncoveredWindows(all, true).filter((w) => !windows.some((x) => x.customer === w.customer && x.meter === w.meter && x.start <= w.start && x.end >= w.end)).map((w) => w.customer))].sort();
  if (open.length) skipped.push(`For ${open.length} ${open.length === 1 ? 'customer' : 'customers'} (${open.slice(0, 5).join(', ')}${open.length > 5 ? ', ...' : ''}), a meter has no line for part of the time another of their meters was billed, and no invoice of its own subscription for that time was read (not due yet, billed before this scan's window, or the subscription ended): usage on it there was not looked at.`);
  for (const w of windows) {
    // A line of theirs that could not be read may be the one that bills this meter.
    if (unread.some((u) => u.meter === null && u.customer === w.customer && overlap(u, w))) continue;
    let counted = new D(0);
    let a: string | undefined;
    for (;;) {
      const page = await client.request<{ data: { id: string; aggregated_value: number | string }[]; has_more?: boolean }>(
        'GET', `/v1/billing/meters/${encodeURIComponent(w.meter)}/event_summaries`,
        { customer: w.customer, start_time: w.start, end_time: w.end, limit: 100, ...(a ? { starting_after: a } : {}) },
      );
      for (const s of page.data) counted = counted.plus(new D(String(s.aggregated_value)));
      if (!page.has_more || page.data.length === 0) break;
      a = page.data.at(-1)!.id;
    }
    if (counted.lessThanOrEqualTo(0)) { lookedAtAgain.push({ kind: 'unbilled', customer: w.customer, meter: w.meter, start: iso(w.start) }); continue; }
    findings.push({
      confidence: 'investigate', kind: 'unbilled', customer: w.customer, invoice: w.invoice,
      invoiceUrl: stripeDashboardUrl(w.invoice, client.mode === 'live-read' ? 'live' : 'test') ?? '', meter: w.meter,
      period: { start: iso(w.start), end: iso(w.end) }, counted: counted.toString(), invoiced: '0', amountMinor: null, currency: w.currency,
      why: `Meter ${w.meter} counted ${counted} for ${w.customer} from ${iso(w.start)} to ${iso(w.end)}, when invoice ${w.invoice} bills the customer's other metered usage but no line bills this meter: its price was moved to another meter's, or removed. That usage is billed nowhere. Check that your app sends this usage to the meter the customer's price now uses; if it is billable under the customer's terms, bill it by hand.`,
    });
  }
  findings.sort((x, y) => (y.amountMinor ?? 0) - (x.amountMinor ?? 0) || x.customer.localeCompare(y.customer) || x.period.start.localeCompare(y.period.start) || x.invoice.localeCompare(y.invoice) || x.meter.localeCompare(y.meter));
  const totals: ScanResult['totals'] = {};
  for (const f of findings) {
    const t = (totals[f.currency] ??= { confirmedUnderMinor: 0, potentialUnderMinor: 0, confirmedOverMinor: 0, potentialOverMinor: 0 });
    const m = f.amountMinor ?? 0;
    if (m === 0) continue;
    const key = `${f.confidence === 'confirmed' ? 'confirmed' : 'potential'}${m > 0 ? 'Under' : 'Over'}Minor` as const;
    t[key] = addMinor(t[key], Math.abs(m));
  }
  // Stopped at its limit, the scan covers what it read (Stripe lists the newest first), not the window it was asked for:
  // a finding on an older invoice was not looked at, and must not read as fixed.
  const from = capped && !opts.testClock ? Math.max(fromUnix, oldestRead) : fromUnix;
  const partlyChecked: Record<string, string[]> = {};
  for (const u of unread) if (!(partlyChecked[u.currency] ??= []).includes(u.customer)) partlyChecked[u.currency]!.push(u.customer);
  return { scannedFrom: iso(from), scannedTo: iso(toUnix), invoices: invoiceCount, lines: lineCount, compared, notCompared, findings, currencies: [...currencies].sort(), totals, skipped, ...(lookedAtAgain.length ? { lookedAtAgain } : {}), ...(unread.length ? { partlyChecked } : {}), ...(Object.keys(linesNotCompared).length ? { linesNotCompared } : {}), ...(capped ? { capped: true } : {}), requests: client.requests, mode: client.mode };
}

/**
 * What the scan can say when it found no difference, or undefined when it found one. "Every line billed what its
 * meter counted" only when every metered line was compared: a scan that could not read a price or a meter has not
 * checked those lines, and must not read as a clean result.
 */
/** A difference between a line and its meter (the kinds with an amount), not a meter to investigate. */
export const isGap = (f: ScanFinding) => f.kind === undefined || f.kind === 'gap';

export function scanCoverage(r: ScanResult): string | undefined {
  if (r.findings.some(isGap)) return undefined;
  if (r.compared === 0) {
    return r.notCompared === 0 ? 'No metered lines were found on these invoices, so nothing was compared.' : 'No metered line could be compared with its meter: see the lines not compared, and why.';
  }
  if (r.notCompared === 0) return 'Every metered line billed what its meter counted.';
  const lines = (n: number) => `${n} metered ${n === 1 ? 'line' : 'lines'}`;
  return `The ${lines(r.compared)} compared billed what the meter counted; ${lines(r.notCompared)} could not be compared (see the lines not compared, and why).`;
}

export interface ScanAmount { currency: string; confidence: 'confirmed' | 'potential'; direction: 'under' | 'over'; minor: number; label: string; note: string }

/**
 * The scan's amounts, one for each currency, class and direction, in words that fit what is in it. Direction is money,
 * and the units mostly go the same way; under volume pricing they need not: a customer charged for 990 units at 10 cents
 * who used 1,010 at 5 was billed for fewer units than counted, and charged more than they cost.
 */
export function scanAmounts(r: ScanResult): ScanAmount[] {
  const out: ScanAmount[] = [];
  for (const currency of Object.keys(r.totals).sort()) {
    const t = r.totals[currency]!;
    for (const [direction, confidence, minor] of [['under', 'confirmed', t.confirmedUnderMinor], ['under', 'potential', t.potentialUnderMinor], ['over', 'confirmed', t.confirmedOverMinor], ['over', 'potential', t.potentialOverMinor]] as const) {
      if (minor === 0) continue;
      const under = direction === 'under';
      const usual = r.findings.filter((f) => f.currency === currency && (f.confidence === 'confirmed') === (confidence === 'confirmed') && (under ? (f.amountMinor ?? 0) > 0 : (f.amountMinor ?? 0) < 0))
        .every((f) => new D(f.counted).greaterThan(f.invoiced) === under);
      out.push({
        currency, confidence, direction, minor,
        label: usual ? (under ? 'Counted by Stripe but not billed' : 'Billed more than the meter now counts') : `Charged ${under ? 'less' : 'more'} than the counted usage costs`,
        // (Over-billing is never confirmed by a scan: more was billed than counted, or the price is by volume.)
        note: !under ? 'check before crediting' : confidence === 'confirmed' ? '' : 'not added to the confirmed amount',
      });
    }
  }
  return out;
}

/** Whether any difference is usage counted but not billed, with an amount: the case where billing it by hand applies. */
export function scanHasShortfall(r: ScanResult): boolean {
  return Object.values(r.totals).some((t) => t.confirmedUnderMinor > 0 || t.potentialUnderMinor > 0);
}

/** The advice under the differences: a shortfall can be billed by hand; billing more than counted is checked first. */
export function scanAdvice(r: ScanResult): string {
  return scanHasShortfall(r)
    ? 'The invoices are final: bill the shortfall by hand (an invoice item on the next invoice) if your terms allow. A shortfall you billed by hand is still a difference here, and the next scan lists it again: a one-off charge made since, on a later invoice or a draft, is named beside it. An invoice item that is on no invoice yet is not seen. Kirbege changes nothing.'
    : 'No priced amount was counted but not billed: check each difference before acting (billing more than the meter now counts can be events cancelled after the invoice was finalized). Kirbege changes nothing.';
}

const linesCompared = (r: ScanResult) => `${r.compared} metered ${r.compared === 1 ? 'line' : 'lines'}`;
/** What a scan compared, and what it did not, in one sentence. */
export const scanCompared = (r: ScanResult) =>
  `Stripe: ${r.invoices} finalized ${r.invoices === 1 ? 'invoice' : 'invoices'}, ${linesCompared(r)}, against what each meter counted${r.notCompared ? `; ${r.notCompared} more could not be compared` : ''}`;

export function formatScan(r: ScanResult): string {
  const money = amountText;
  const out: string[] = [];
  out.push(`Stripe scan · invoices finalized ${r.scannedFrom.slice(0, 10)} to ${r.scannedTo.slice(0, 10)} · ${r.mode === 'live-read' ? 'LIVE, read-only' : 'test mode'}`);
  out.push(`${r.invoices} ${r.invoices === 1 ? 'invoice' : 'invoices'}, ${linesCompared(r)} compared with what the meter counted${r.notCompared ? `, ${r.notCompared} not compared (the reasons are below)` : ''} (${r.requests} read requests).`);
  out.push('');
  const gaps = r.findings.filter(isGap);
  const silent = r.findings.filter((f) => f.kind === 'silent');
  const unbilled = r.findings.filter((f) => f.kind === 'unbilled');
  const coverage = scanCoverage(r);
  if (coverage) out.push(coverage);
  else {
    for (const a of scanAmounts(r)) out.push(`${a.label}, ${a.confidence}: ${money(a.minor, a.currency)}${a.note ? ` (${a.note})` : ''}`);
    if (scanAmounts(r).length) out.push('Amounts are at the price on the line, before discounts, billing credit and tax. The price itself is not checked: a scan has no plan to compare it with.');
    out.push('');
    for (const f of gaps.slice(0, 20)) {
      out.push(`  [${f.confidence}] ${f.customer} · ${f.period.start.slice(0, 10)} to ${f.period.end.slice(0, 10)} · counted ${f.counted}, billed ${f.invoiced}${f.amountMinor !== null ? ` · ${f.amountMinor >= 0 ? 'not billed' : 'over-billed'} ${money(Math.abs(f.amountMinor), f.currency)}` : ''} · ${f.invoice}${f.invoiceUrl ? `\n      ${f.invoiceUrl}` : ''}`);
      if (f.maybeBilled) out.push(`      may be billed already: a one-off charge of exactly ${money(f.maybeBilled.amountMinor, f.currency)} on ${f.maybeBilled.draft ? 'draft ' : ''}${f.maybeBilled.invoice}`);
      else if (f.creditedMinor) out.push(`      may be credited already: credit notes of ${money(f.creditedMinor, f.currency)} on ${f.invoice}`);
      else if (f.billedSince) out.push(`      one-off charges since: ${f.billedSince.slice(0, 3).map((b) => `${money(b.amountMinor, f.currency)} on ${b.draft ? 'draft ' : ''}${b.invoice}`).join(', ')}${f.billedSince.length > 3 ? ', ...' : ''}`);
      if (f.creditUsedMinor) out.push(`      billing credit paid ${money(f.creditUsedMinor, f.currency)} of ${f.invoice}: check what is left of it first`);
    }
    if (gaps.length > 20) out.push(`  …and ${gaps.length - 20} more (--json for all)`);
    out.push('', scanAdvice(r));
  }
  if (silent.length) {
    out.push('', `Meters that went silent, to investigate (not money: nothing was counted to price): ${silent.length}`);
    for (const f of silent.slice(0, 20)) out.push(`  ${f.customer} · meter ${f.meter} · nothing counted ${f.period.start.slice(0, 10)} to ${f.period.end.slice(0, 10)}, though still invoiced · ${f.invoice}${f.invoiceUrl ? `\n      ${f.invoiceUrl}` : ''}`);
    if (silent.length > 20) out.push(`  …and ${silent.length - 20} more (--json for all)`);
  }
  if (unbilled.length) {
    out.push('', `Usage on a meter no invoice line bills, to investigate (not priced: the customer has no price on that meter): ${unbilled.length}`);
    for (const f of unbilled.slice(0, 20)) out.push(`  ${f.customer} · meter ${f.meter} · counted ${f.counted} ${f.period.start.slice(0, 10)} to ${f.period.end.slice(0, 10)}, billed on no line · ${f.invoice}${f.invoiceUrl ? `\n      ${f.invoiceUrl}` : ''}`);
    if (unbilled.length > 20) out.push(`  …and ${unbilled.length - 20} more (--json for all)`);
  }
  if (r.skipped.length) out.push('', 'Not compared:', ...r.skipped.slice(0, 10).map((s) => `  - ${s}`), ...(r.skipped.length > 10 ? [`  …and ${r.skipped.length - 10} more`] : []));
  out.push('', 'This scan checks one link of the chain: what Stripe counted against what it invoiced. It does not check the price on a line, and usage your app never sent, or that Stripe rejected, is invisible to it; only your own records show that. To check the whole chain and the prices, run `kirbege assure` with your usage export and your plan (see /guides/).');
  return `${out.join('\n')}\n`;
}

/**
 * A meter that went silent: for a customer and meter, the latest finalized period counted and billed nothing while the
 * price is still on the invoice (the subscription still bills it), after at least two earlier periods that counted
 * usage. Usually a pipeline that stopped sending; sometimes a customer who stopped using the product. Not priced:
 * there is nothing counted to price, and a quiet month is possible, so it is a finding to investigate, never money.
 */
export function silentMeters(observed: Observed[], mode: 'test' | 'live'): ScanFinding[] {
  const out: ScanFinding[] = [];
  for (const { customer, meter, periods: sorted } of periodsOf(observed)) {
    const last = sorted.at(-1)!;
    const before = sorted.slice(0, -1).filter((p) => p.counted.greaterThan(0)); // isPositive() is true of 0
    if (!last.counted.isZero() || !last.invoiced.isZero() || before.length < 2) continue;
    const average = before.reduce((s, p) => s.plus(p.counted), new Decimal(0)).div(before.length);
    out.push({
      confidence: 'investigate', kind: 'silent', customer, invoice: last.invoice, invoiceUrl: stripeDashboardUrl(last.invoice, mode) ?? '', meter,
      period: { start: iso(last.start), end: iso(last.end) }, counted: '0', invoiced: '0', amountMinor: null, currency: last.currency,
      why: `Meter ${meter} counted nothing for ${customer} from ${iso(last.start).slice(0, 10)} to ${iso(last.end).slice(0, 10)}, though the price is still on invoice ${last.invoice}; it counted ${average.toDecimalPlaces(2).toString()} on average in the ${before.length} earlier periods scanned. Check that your app still sends this customer's usage: if it stopped, the usage is unbilled. The customer may also have stopped using the product.`,
    });
  }
  return out;
}

interface Observed { g: { customer: string; meter: string; invoice: string; currency: string; start: number; end: number; invoiced: Decimal }; counted: Decimal }

/** Each customer's meters with their periods, oldest first: several lines of one period are added up. */
function periodsOf(observed: Observed[]) {
  const byKey = new Map<string, Observed[]>();
  for (const o of observed) {
    const k = `${o.g.customer}|${o.g.meter}`;
    const list = byKey.get(k);
    if (list) list.push(o); else byKey.set(k, [o]);
  }
  return [...byKey.values()].map((list) => {
    const periods = new Map<number, { start: number; end: number; counted: Decimal; invoiced: Decimal; invoice: string; currency: string }>();
    for (const o of list) {
      const p = periods.get(o.g.end);
      if (p) { p.counted = p.counted.plus(o.counted); p.invoiced = p.invoiced.plus(o.g.invoiced); p.start = Math.min(p.start, o.g.start); }
      else periods.set(o.g.end, { start: o.g.start, end: o.g.end, counted: o.counted, invoiced: o.g.invoiced, invoice: o.g.invoice, currency: o.g.currency });
    }
    return { customer: list[0]!.g.customer, meter: list[0]!.g.meter, periods: [...periods.values()].sort((a, b) => a.end - b.end) };
  });
}

/**
 * The periods that billed nothing of which this scan can tell that the meter is not silent any more: it counted usage in
 * them after all, or since; or the meter's latest period is the one found silent now.
 */
function heardFrom(observed: Observed[], found: readonly ScanFinding[]): { kind: 'silent'; customer: string; meter: string; start: string }[] {
  const silent = new Set(found.filter((f) => f.kind === 'silent').map((f) => `${f.customer}|${f.meter}`));
  return periodsOf(observed).flatMap(({ customer, meter, periods }) => periods
    .filter((p, i) => p.invoiced.isZero() && (!p.counted.isZero() || (silent.has(`${customer}|${meter}`) && i < periods.length - 1) || periods.slice(i + 1).some((q) => !q.counted.isZero() || !q.invoiced.isZero())))
    .map((p) => ({ kind: 'silent' as const, customer, meter, start: iso(p.start) })));
}

/**
 * The lines whose meter count is not known to be theirs alone, because one subscription bills the meter on several
 * invoices for one time: two invoices' lines that overlap, or an invoice sent when the usage reached a billing threshold
 * and what follows it in the same period. Stripe carries a price's tiers over such invoices, and documents no more of how
 * it dates their lines; not measured. Each was compared with the whole count, which read as usage nobody had billed.
 *
 * Only that period's own lines: the one before ends where the threshold invoice's begins. The line that begins where it
 * ends is what follows in the same period when it was cut there, and the next period's when the invoice was sent before
 * that time came (its line then says the whole period). An hour is allowed between the two times.
 */
export function billedInParts<G extends { customer: string; meter: string; invoice: string; start: number; end: number; subscription?: string | undefined; threshold: boolean; /** When its invoice was made. */ created: number }>(groups: G[]): Set<G> {
  const out = new Set<G>();
  const bySub = new Map<string, G[]>();
  for (const g of groups) { const k = `${g.customer}|${g.meter}|${g.subscription ?? ''}`; const l = bySub.get(k); if (l) l.push(g); else bySub.set(k, [g]); }
  for (const list of bySub.values()) {
    for (const t of list) if (t.threshold) for (const g of list) if (g === t || (g.end > t.start && (g.start < t.end || (g.start === t.end && t.end <= t.created + 3600)))) out.add(g);
    const sorted = [...list].sort((a, b) => a.start - b.start);
    for (const [i, a] of sorted.entries()) {
      for (let j = i + 1; j < sorted.length && sorted[j]!.start < a.end; j++) if (sorted[j]!.invoice !== a.invoice) { out.add(a); out.add(sorted[j]!); }
    }
  }
  return out;
}

type Span = [number, number];
/** `from` less every span of `less`. */
const without = (from: Span, less: readonly Span[]): Span[] =>
  less.reduce<Span[]>((parts, [s, e]) => parts.flatMap(([a, b]): Span[] => (e <= a || s >= b ? [[a, b]] : [...(a < s ? [[a, s] as Span] : []), ...(e < b ? [[e, b] as Span] : [])])), [from]);

/**
 * For each customer billed on more than one meter: the windows in which one meter has no line while another meter's
 * line bills the customer (the window, the meter without a line, and the invoice of the line that covers it), on whole
 * minutes. Overlapping windows of one meter are merged. Only where an invoice of every subscription that bills the
 * meter covers the window, for a price billed as often, and has no line for it: that subscription passed it over. With
 * `any`, where any invoice of the customer does, which may be another subscription's, billed on another day.
 */
export function uncoveredWindows(groups: { customer: string; meter: string; invoice: string; currency: string; start: number; end: number; subscription?: string; every: string }[], any = false): { customer: string; meter: string; invoice: string; currency: string; start: number; end: number }[] {
  const byCustomer = new Map<string, typeof groups>();
  for (const g of groups) { const l = byCustomer.get(g.customer); if (l) l.push(g); else byCustomer.set(g.customer, [g]); }
  const out: ReturnType<typeof uncoveredWindows> = [];
  for (const [customer, list] of byCustomer) {
    const meters = [...new Set(list.map((g) => g.meter))].sort();
    if (meters.length < 2) continue;
    for (const meter of meters) {
      const lines = list.filter((g) => g.meter === meter);
      const own = lines.map((g): Span => [g.start, g.end]);
      const subscriptions = [...new Set(lines.map((g) => g.subscription))];
      if (!any && subscriptions.includes(undefined)) continue;
      const others = list.filter((g) => g.meter !== meter && (any || lines.every((l) => l.every === g.every)));
      let pieces: { start: number; end: number; invoice: string; currency: string }[] = [];
      for (const h of others.filter((g) => any || g.subscription === subscriptions[0])) {
        for (const [a, b] of without([h.start, h.end], own)) pieces.push({ start: a, end: b, invoice: h.invoice, currency: h.currency });
      }
      // Of those, what every other subscription that bills this meter passed over as well.
      if (!any) for (const s of subscriptions.slice(1)) {
        const covered = others.filter((g) => g.subscription === s).map((g): Span => [g.start, g.end]);
        pieces = pieces.flatMap((p) => without([p.start, p.end], without([p.start, p.end], covered)).map(([a, b]) => ({ ...p, start: a, end: b })));
      }
      pieces.sort((x, y) => x.start - y.start || x.end - y.end);
      const merged: typeof pieces = [];
      for (const p of pieces) {
        const last = merged.at(-1);
        if (last && p.start <= last.end) last.end = Math.max(last.end, p.end); else merged.push({ ...p });
      }
      for (const m of merged) {
        // Summaries count whole minutes: the minutes wholly inside the window.
        const start = Math.ceil(m.start / 60) * 60;
        const end = Math.floor(m.end / 60) * 60;
        if (end > start) out.push({ customer, meter, invoice: m.invoice, currency: m.currency, start, end });
      }
    }
  }
  return out;
}
