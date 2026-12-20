/**
 * Layer 4: the invoices. First the lines that belong to the period, per customer; then the checks against the
 * plan: quantities, usage prices, minimum charges, base fees, missing invoices.
 */
import { calculateInvoice, type PricingModel } from '@kirbege/pricing-engine';
import type { CustomerSummary, Evidence, NormalizedInvoice, NormalizedInvoiceLine, Period } from '../assurance.js';
import { parseTimestamp } from '../meter.js';
import type { Proof } from '../proof.js';
import { claim, D, pushTo, shownBy, stands, type Draft, type EngineContext } from './context.js';
import type { Decimal } from '../decimal.js';
import { addMinor, exactMinor } from '../minor.js';
import { findRepeats, invoicesInPeriod, isOpen, openState, repeatWarnings, type DuplicateBasis, type OpenState } from './repeats.js';
import type { Settlement } from './settle.js';

export type BilledSource = CustomerSummary['billedSource'];
/** The part of the period a customer's usage lines bill, where that is not all of it. */
export interface PartBilled {
  /** The stretches billed, for a sentence. */
  time: string;
  /** Whether every usage record of the customer falls in those stretches: what is missing from the invoice is then not usage from outside them. */
  holdsUsage: boolean;
}

/** When a customer was billed for something, where that is not all of the period (subscribedFor, providerSubscribedFor). */
export interface BilledTime {
  /** The stretches billed, for a sentence. */
  time: string;
  /** What says so: the customer's invoices, or the dates of their subscription at the provider. */
  by: 'invoices' | 'subscription';
  /** Whether every usage record of the customer falls in them. */
  holdsUsage: boolean;
  /** Whether this instant does; null (a record with no time) never does for certain. */
  holds(t: number | null): boolean;
}

/** Ends written as 23:59:59 are the next midnight: a gap of a second between two stretches is none. */
const SECOND = 1000;

/** The invoice lines in the period, per customer, and what they invoiced. */
export function collectInvoices(ctx: EngineContext, billedSource: BilledSource, usageSpan: Map<string, { first: number; last: number } | null> = new Map(), usedAtMost: (customer: string) => Decimal = () => new D(0)) {
  const { input, start, end, tol, warnings, notChecked, price, planFor } = ctx;
  const contained = (p: Period) => parseTimestamp(p.start)! >= start && parseTimestamp(p.end)! <= end;
  const invoicesFor = invoicesInPeriod(input.invoices ?? [], start, end);
  for (const inv of [...invoicesFor.values()].flat()) {
    for (const l of inv.lines) {
      if (l.kind === 'usage' && l.period && !contained(l.period)) warnings.push(`Invoice ${inv.id} line ${l.id} covers ${l.period.start} – ${l.period.end}, which is not inside the reconciliation period; compare the same billing periods.`);
    }
  }
  // The same finalized invoice twice: one bills the usage, the other is set aside, reported on its own and left out of
  // every other comparison, so it is not counted twice (engine/repeats.ts).
  const repeats = input.invoiceRepeats ? new Map(Object.entries(input.invoiceRepeats)) : findRepeats(invoicesFor, (c, invs) => fits(invs, usedAtMost(c), input.priceUnknown?.[c] || ctx.apart.has(c) ? null : (q) => price(c, q), tol));
  if (!input.invoiceRepeats) warnings.push(...repeatWarnings(repeats));
  const duplicateInvoices = new Map<string, { inv: NormalizedInvoice; of: NormalizedInvoice; basis: DuplicateBasis }[]>();
  for (const [c, rs] of repeats) {
    const invs = invoicesFor.get(c) ?? [];
    const aside = new Set<NormalizedInvoice>();
    for (const r of rs) {
      const i = invs.find((x) => x.id === r.id);
      const of = invs.find((x) => x.id === r.of);
      if (r.bothStand || !i || !of) continue;
      aside.add(i);
      // A value's part of an invoice that bills none of that value has nothing to report here.
      if (i.lines.some((l) => l.kind === 'usage')) pushTo(duplicateInvoices, c, { inv: i, of, basis: r.basis });
    }
    if (aside.size > 0) invoicesFor.set(c, invs.filter((i) => !aside.has(i)));
  }
  // Customers whose usage for the period is already on a finalized invoice: usage sent now is not billed on it.
  // Statuses compared without case: Metronome writes DRAFT, the others draft.
  const invoiceClosed = new Set([...invoicesFor].filter(([, invs]) => invs.some((i) => !isOpen(i) && i.lines.some((l) => l.kind === 'usage' || l.unmatchedUsage))).map(([c]) => c));
  const invoicedUsage = new Map<string, Decimal>();
  // Some providers (Polar) show usage charges without their quantity: those invoices are priced at what the
  // provider counted, and their quantity is not compared.
  const quantityUnknown = new Set<string>();
  for (const [c, invs] of invoicesFor) {
    const usageLines = invs.flatMap((i) => i.lines).filter((l) => l.kind === 'usage');
    if (usageLines.some((l) => l.quantity === undefined)) quantityUnknown.add(c);
    invoicedUsage.set(c, usageLines.reduce((s, l) => s.plus(l.quantity ?? '0'), new D(0)));
  }
  // Customers whose invoices state the period's usage as a quantity: at least one usage line, every one with a
  // quantity, none reaching outside the period. Only then can the invoiced quantity stand in for the provider's count
  // as evidence about single events: a month-to-date draft read for one day, or a line without a quantity (summed as
  // 0), says nothing about whether this period's events arrived.
  const invoicedUsageExact = new Set<string>();
  for (const [c, invs] of invoicesFor) {
    const usageLines = invs.flatMap((i) => i.lines.filter((l) => l.kind === 'usage').map((l) => ({ ...l, span: l.period ?? i.period })));
    if (usageLines.length > 0 && usageLines.every((l) => l.quantity !== undefined && parseTimestamp(l.span.start) !== null && parseTimestamp(l.span.end) !== null && contained(l.span))) invoicedUsageExact.add(c);
  }
  // Customers whose invoiced usage reaches outside the period (a subscription billed from the 15th, a run for the
  // calendar month) or states no quantity: their invoice and this period's usage are different things, so a difference
  // between the two proves nothing. With no usage line at all, the invoice's own lines say which period it bills.
  const invoicedOutside = new Set<string>();
  for (const [c, invs] of invoicesFor) {
    if (invs.length === 0 || invoicedUsageExact.has(c)) continue;
    const all = invs.flatMap((i) => (i.lines.length ? i.lines.map((l) => ({ kind: l.kind, span: l.period ?? i.period })) : [{ kind: 'other', span: i.period }]));
    if (all.some((l) => l.kind === 'usage') || !all.every((l) => contained(l.span))) invoicedOutside.add(c);
  }
  // Where the invoices read may not hold all of the period's usage yet, usage missing from them is not a finding. Fees
  // are billed in advance and usage in arrears, so a customer can have a paid invoice for the period (its fee) while the
  // one that bills their usage does not exist, or is a draft a reader left out: that is not an invoice for 0 units.
  //   open: the period has not ended, or it has and the provider has not closed its invoices (the grace period);
  //   held: an invoice for the period was not read as final, or could not be read (invoicesHeldBack, with why).
  const closes = end + (input.rules?.lateArrivalGraceSeconds ?? 0) * 1000;
  const open = (parseTimestamp(input.detectedAt) ?? Date.now()) < closes;
  //   unplaced: a line bills usage under a price, metric or product no plan names (unmatchedUsage), and either no other
  //         line bills usage or the provider says that one bills this meter. The period's usage may be on it.
  const held = new Map(Object.entries(input.invoicesHeldBack ?? {}));
  const unplaced = new Map<string, string>();
  // Customers whose invoices are compared, but where a smaller quantity is not proof of a loss, with why: a draft among
  // the invoices read (its lines can still change), or a usage line nobody could place beside one that was.
  const unsure = new Map<string, string>();
  // Where the missing units may be billed all the same, with why: on a usage line nobody could place, or on an invoice
  // set aside as a possible duplicate.
  const elsewhere = new Map<string, string>();
  for (const [c, invs] of invoicesFor) {
    const repeated = duplicateInvoices.get(c);
    if (repeated) {
      const why = `invoice ${repeated.map((r) => r.inv.id).join(', ')} is set aside as a possible duplicate, and bills more of these units if it is a charge of its own`;
      unsure.set(c, why);
      elsewhere.set(c, why);
    }
    const open = invs.flatMap((i) => i.lines.filter((l) => l.unmatchedUsage).map((l) => ({ ...l, ref: `${i.id}/${l.id}` })));
    const named = (ls: typeof open) => `${ls.slice(0, 3).map((l) => `${l.ref}${l.description ? ` "${l.description}"` : ''}${l.priceRef ? ` (${l.priceRef})` : ''}`).join(', ')}${ls.length > 3 ? ', …' : ''}`;
    if (open.length > 0) {
      const same = open.filter((l) => l.unmatchedUsage === 'same_meter');
      const unknown = open.filter((l) => l.unmatchedUsage === 'unknown');
      const says = (ls: typeof open) => `the invoice also bills usage that ${input.scope ? `names no ${input.scope.key} or ` : ''}is matched to no plan, on line ${named(ls)}, and the missing units may be there`;
      if (same.length > 0 || !invs.some((i) => i.lines.some((l) => l.kind === 'usage'))) {
        unplaced.set(c, named(same.length ? same : open));
        elsewhere.set(c, says(same.length ? same : open));
      } else if (unknown.length > 0) {
        unsure.set(c, says(unknown));
        elsewhere.set(c, says(unknown));
      }
    }
    const notFinal = invs.find(isOpen);
    if (notFinal) unsure.set(c, `an invoice is still ${openState(notFinal)}, and its lines can change until it is final`);
  }
  // A subscription whose usage costs nothing on its own (inside its allowance) may have no line on the invoice (a
  // provider may write none). What it counted is then not missing; where that is not known, a smaller quantity is not proof.
  const free = new Map<string, Decimal>();
  for (const [c, { parts, counted }] of ctx.apart) {
    if (!invoicesFor.get(c)?.length) continue;
    const billedOn = invoicesFor.get(c)!.flatMap((i) => i.lines.filter((l) => l.kind === 'usage'));
    const named = new Set(billedOn.map((l) => l.subscription));
    const silent = parts.filter((id) => !named.has(id));
    // Lines that name no subscription may be any of them.
    if (silent.length === 0 || (named.has(undefined) && billedOn.length >= parts.length)) continue;
    if (counted && !named.has(undefined) && !input.priceUnknown?.[c]) free.set(c, silent.map((id) => counted.get(id)!).filter((q) => usageCharge(planFor(c).model, q) === 0).reduce((s, q) => s.plus(q), new D(0)));
    else {
      // Lines that name none were said to be "for 0" of them (2026-12-17).
      const has = !named.has(undefined) ? `a usage line for ${parts.length - silent.length}`
        : billedOn.length === 1 ? '1 usage line, which names no subscription' : `${billedOn.length} usage lines, not every one naming its subscription`;
      const why = `${c} is billed on ${parts.length} subscriptions and the invoice has ${has}: usage that costs nothing on its own (inside an allowance) may have none`;
      if (!unsure.has(c)) unsure.set(c, why);
    }
  }
  // No usage line at all may be usage that costs nothing: on a plan that is not known, or by the plan's own price.
  for (const [c, invs] of invoicesFor) {
    if (invs.length === 0 || unsure.has(c) || invs.some((i) => i.lines.some((l) => l.kind === 'usage'))) continue;
    if (!input.priceUnknown?.[c] && usageCharge(planFor(c).model, usedAtMost(c)) !== 0) continue;
    const why = input.priceUnknown?.[c] ? 'the invoice has no usage line, and on a plan that charges nothing for this usage it would have none' : 'the plan charges nothing for this usage, and an invoice may then have no line for it';
    unsure.set(c, why);
  }
  const awaiting = (c: string): 'open' | 'held' | 'unplaced' | null => (open ? 'open' : held.has(c) ? 'held' : unplaced.has(c) ? 'unplaced' : null);
  // The customers whose missing usage was left out for that reason: said once, at the end of checkInvoices.
  const awaited = new Set<string>();
  // Customers billed for part of the period only (a subscription that started on the 10th): usage dated outside that
  // time may be nobody's to pay, or on an invoice of its own, so an invoice short of the whole period's count proves
  // nothing until that is ruled out. Where the meter was read again after billing ended (providerAfterBillingEnded),
  // what came after is known and taken off on its own, so that time counts as covered.
  const partBilled = new Map<string, PartBilled>();
  const billedFor = new Map<string, Period[]>(Object.entries(input.usageBilledFor ?? {}));
  if (!input.usageBilledFor) for (const [c, invs] of invoicesFor) billedFor.set(c, invs.flatMap((i) => i.lines.filter((l) => l.kind === 'usage').map((l) => l.period ?? i.period)));
  type Span = { s: number; e: number };
  /** The stretches these spans cover inside the period, in order and joined; null when together they cover all of it. */
  const stretchesOf = (spans: Span[]): Span[] | null => {
    const out: Span[] = [];
    for (const x of spans.filter((y) => y.s < end && y.e > start).sort((a, b) => a.s - b.s)) {
      const last = out.at(-1);
      if (last && x.s <= last.e + SECOND) last.e = Math.max(last.e, x.e);
      else out.push({ s: Math.max(x.s, start), e: x.e });
    }
    return out.some((x) => x.s <= start + SECOND && x.e >= end - SECOND) ? null : out;
  };
  const timeOf = (stretches: Span[]) => {
    const at = (t: number) => new Date(Math.min(t, end)).toISOString().replace('.000Z', 'Z');
    return stretches.length ? stretches.map((x) => `${at(x.s)} to ${at(x.e)}`).join(', ') : 'none of it';
  };
  const holdsUsage = (c: string, stretches: Span[]) => { const used = usageSpan.get(c); return Boolean(used) && stretches.some((x) => used!.first >= x.s && used!.last <= x.e); };
  for (const [c, periods] of billedFor) {
    const after = parseTimestamp(input.providerAfterBillingEnded?.[c]?.from ?? '');
    const stretches = stretchesOf([...periods.map(spanOf).filter((x) => x !== null), ...(after === null ? [] : [{ s: after, e: end }])]);
    if (stretches === null || periods.length === 0 || (stretches.length === 0 && !input.usageBilledFor)) continue;
    partBilled.set(c, { time: timeOf(stretches), holdsUsage: holdsUsage(c, stretches) });
  }
  // When each customer was billed for something at all: the time their usage, metered usage nobody could place, and fees
  // are charged for (a fee for the next cycle says that the subscription went on). Usage dated outside it (a trial before
  // the start, what came after a cancellation) may be nobody's to pay, so usage missing from the provider's count is a
  // loss for certain only inside it. While an invoice is still to come, the time after the last one read is its to bill.
  const billedTime = new Map<string, BilledTime>();
  const subscribed = input.subscribedFor ? new Map(Object.entries(input.subscribedFor)) : subscribedFor(invoicesFor);
  // The provider's own dates for the subscription say the same with no invoice, and where both do, only the time both
  // give is sure.
  const ran = new Map(Object.entries(input.providerSubscribedFor ?? {}));
  for (const c of new Set([...subscribed.keys(), ...ran.keys()])) {
    const spans = (subscribed.get(c) ?? []).map(spanOf).filter((x) => x !== null);
    const byInvoices = spans.length === 0 ? null : stretchesOf([...spans, ...(awaiting(c) === null ? [] : [{ s: spans.reduce((m, x) => Math.max(m, x.e), 0), e: end }])]);
    const invoiced = byInvoices?.length ? byInvoices : null;
    const own = ran.has(c) ? stretchesOf(ran.get(c)!.map(spanOf).filter((x) => x !== null)) : null;
    const stretches = invoiced && own
      ? invoiced.flatMap((x) => own.map((y) => ({ s: Math.max(x.s, y.s), e: Math.min(x.e, y.e) }))).filter((x) => x.e > x.s)
      : invoiced ?? own;
    if (!stretches) continue;
    billedTime.set(c, { time: timeOf(stretches), by: own ? 'subscription' : 'invoices', holdsUsage: holdsUsage(c, stretches), holds: (t) => t !== null && stretches.some((x) => t >= x.s && t < x.e) });
  }
  if (quantityUnknown.size > 0) {
    notChecked.push(`Invoice quantities for ${quantityUnknown.size} customer${quantityUnknown.size === 1 ? '' : 's'}: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.`);
  }
  if (!billedSource && input.invoices && quantityUnknown.size > 0 && !input.submitted) {
    notChecked.push('Usage charges on invoices without quantities need what the provider counted (its usage totals) to be checked.');
  }
  return { invoicesFor, invoiceClosed, invoicedUsage, invoicedUsageExact, invoicedOutside, quantityUnknown, duplicateInvoices, awaiting, awaited, unsure, elsewhere, partBilled, billedTime, held, unplaced, free, closes };
}

/** Charged less than the plan says, or more. */
const priceProof = (missingMinor: number): Proof => (missingMinor > 0 ? 'price_under' : 'price_over');

/** What a plan charges for usage alone, without its fee and its minimum. */
const usagePart = (e: ReturnType<typeof calculateInvoice>) => e.lines.filter((l) => l.kind === 'usage' || l.kind === 'tier_flat_fee');
export const usageCharge = (model: PricingModel, q: Decimal) => usagePart(calculateInvoice(model, { usage: D.max(q, 0).toString() })).reduce((s, l) => addMinor(s, l.amountMinor), 0);

/** The time each customer's invoices charge them for: usage, usage no plan was matched to, and fees. */
export function subscribedFor(invoicesFor: Map<string, NormalizedInvoice[]>): Map<string, Period[]> {
  const out = new Map<string, Period[]>();
  for (const [c, invs] of invoicesFor) {
    // Without a usage line the invoices do not say when usage was billed.
    if (!invs.some((i) => i.lines.some((l) => l.kind === 'usage'))) continue;
    out.set(c, invs.flatMap((i) => i.lines.filter((l) => l.kind === 'usage' || l.unmatchedUsage || l.kind === 'base_fee').map((l) => l.period ?? i.period)));
  }
  return out;
}

/** Whether these invoices together bill no more usage than `used`: in units, or where a line shows none, in what they charge against the plan's price. */
export function fits(invs: NormalizedInvoice[], used: Decimal, priceOf: ((units: Decimal) => number) | null, tol: Decimal): boolean {
  const lines = invs.flatMap((i) => i.lines.filter((l) => l.kind === 'usage'));
  if (lines.every((l) => l.quantity !== undefined)) return lines.reduce((s, l) => s.plus(l.quantity!), new D(0)).lessThanOrEqualTo(used.plus(tol));
  return priceOf !== null && used.greaterThan(0) && lines.reduce((s, l) => addMinor(s, l.amountMinor), 0) <= priceOf(used);
}

export const insidePeriod = (p: Period, run: { start: number; end: number }) => {
  const x = spanOf(p);
  return x !== null && x.s >= run.start && x.e <= run.end;
};

const spanOf = (p: Period) => {
  const s = parseTimestamp(p.start);
  const e = parseTimestamp(p.end);
  return s === null || e === null || e <= s ? null : { s, e };
};

/** Whether two instants are whole calendar months apart (UTC), month ends included: 31 January to 28 February is one. */
function wholeMonths(s: number, e: number): boolean {
  const a = new Date(s);
  const b = new Date(e);
  const months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth();
  if (months < 1 || s % DAY !== e % DAY) return false;
  const lastDay = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth() + 1, 0)).getUTCDate();
  return b.getUTCDate() === a.getUTCDate() || (b.getUTCDate() === lastDay && a.getUTCDate() > lastDay);
}
const DAY = 86_400_000;

/**
 * Whether a line covers only part of a billing cycle: shorter than the run's period, and not a number of whole months
 * (February's fee on a run of 31 days is a full one).
 */
function partOfCycle(line: Period, run: Period): boolean {
  const l = spanOf(line);
  const r = spanOf(run);
  return l !== null && r !== null && l.e - l.s < r.e - r.s && !wholeMonths(l.s, l.e);
}

/** Whether a line covers a longer time than the run's period, by more than months differ in length. */
function longerThan(line: Period, run: Period): boolean {
  const l = spanOf(line);
  const r = spanOf(run);
  return l !== null && r !== null && l.e - l.s > r.e - r.s + 4 * DAY;
}

/** The plan's fee for the share of the run's period a prorated line covers, in minor units. */
function shareOfFee(feeMinor: number, line: Period, run: Period): number {
  const l = spanOf(line)!;
  const r = spanOf(run)!;
  return exactMinor(new D(feeMinor).times(l.e - l.s).div(r.e - r.s).toDecimalPlaces(0, D.ROUND_HALF_UP).toNumber(), 'prorated base fee');
}

type FeeLine = NormalizedInvoiceLine & { invoice: NormalizedInvoice };

/**
 * Whose a fixed charge (a fee, a top-up to a minimum) is, by the subscription it is of: this plan's, where that one bills
 * this plan's usage, or where nothing says otherwise and it is on the invoice that does; another's, where every usage line
 * is of a subscription and none of this one; and not known where nothing ties it to the plan's usage.
 */
function whose(l: FeeLine, usage: FeeLine[]): 'plan' | 'other' | 'unknown' {
  const of = (x: FeeLine) => x.subscription ?? x.invoice.subscription;
  const own = of(l);
  if (own !== undefined && usage.some((u) => of(u) === own)) return 'plan';
  // An invoice of several names them all, and then not which of them a line is of.
  const parts = new Set(own?.split('+'));
  if (usage.some((u) => of(u)?.split('+').some((x) => parts.has(x)))) return 'unknown';
  if (own !== undefined && usage.length > 0 && usage.every((u) => of(u) !== undefined)) return 'other';
  return usage.some((u) => u.invoice.id === l.invoice.id) ? 'plan' : 'unknown';
}

/** The lines a plan's fixed charges are compared with: all but the fees and top-ups of another subscription than its usage's. */
export function linesOfPlan<T extends FeeLine>(lines: T[]): T[] {
  const usage = lines.filter((l) => l.kind === 'usage');
  return lines.filter((l) => (l.kind !== 'base_fee' && l.kind !== 'minimum') || whose(l, usage) !== 'other');
}

/** Why one of these fixed charges may not be this plan's, where nothing on its invoice says that it is. */
const notTied = (charges: FeeLine[], usage: FeeLine[]): string | undefined => {
  const l = charges.find((x) => whose(x, usage) !== 'plan');
  return l && `nothing on invoice ${l.invoice.id} says that its ${l.kind === 'minimum' ? 'top-up' : 'fee'} is for the plan whose usage is billed`;
};

/** Whether any of these lines is on an invoice that is not final yet (a draft, or pending), and how to say so. */
const draftState = (lines: FeeLine[]): OpenState | undefined => {
  const l = lines.find((x) => isOpen(x.invoice));
  return l && openState(l.invoice);
};
/** Why a difference on these lines is not money anybody is owed yet. */
const onDraft = (lines: FeeLine[]): string | undefined => {
  const state = draftState(lines);
  return state && `the invoice is still ${state}, and can be corrected before it is final`;
};

/** How many of the fee a line bills: its quantity, where it gives a whole one (three seats); one otherwise. */
const seatsOf = (l: NormalizedInvoiceLine): number => {
  const q = new D(l.quantity ?? 1);
  return q.isInteger() && q.greaterThanOrEqualTo(1) && q.lessThan(1e9) ? q.toNumber() : 1;
};

/**
 * What the plan's base fee comes to for the fee lines of a customer's invoices: one fee for each invoice that charges it
 * in full (two subscriptions bill two), times the quantity where that is what was billed (seats), and for a prorated line
 * the share of the cycle it covers. The plan names one fee, so some lines cannot be held against it, and a difference is
 * then not proof of a wrong one, with why (`doubt`):
 *   a quantity                     the plan does not say what several cost;
 *   several lines on one invoice   one of them may be another fee (support, a second product), which no plan describes;
 *   a multiple of the fee          and no quantity on the line: the provider may have billed that many;
 *   a longer time than the run's   a year paid at once;
 *   several invoices               the subscriptions they bill may be on different plans, each with a fee of its own;
 *   an invoice of its own          where nothing on it says that it is for the plan whose usage is billed.
 */
function expectedFees(fee: number, lines: FeeLine[], prorated: FeeLine[], run: Period, usage: FeeLine[]): { expected: number; seats: number; doubt?: string } {
  const full = lines.filter((l) => !prorated.includes(l));
  const byInvoice = new Map<string, FeeLine[]>();
  for (const l of full) pushTo(byInvoice, l.invoice.id, l);
  // Nearer to which of the two the line was billed: one fee, or one for each of its quantity.
  const times = (l: FeeLine, one: number) => {
    const n = seatsOf(l);
    const several = one * n;
    return Number.isSafeInteger(several) && Math.abs(l.amountMinor - several) < Math.abs(l.amountMinor - one) ? { n, minor: several } : { n: 1, minor: one };
  };
  let expected = 0;
  let seats = 1;
  for (const l of prorated) {
    const x = times(l, shareOfFee(fee, l.period ?? l.invoice.period, run));
    expected = addMinor(expected, x.minor);
    seats = Math.max(seats, x.n);
  }
  let doubt: string | undefined;
  for (const ls of byInvoice.values()) {
    const each = ls.map((l) => times(l, fee));
    const billed = ls.reduce((s, l) => addMinor(s, l.amountMinor), 0);
    // One fee in several lines (a part each) comes to the fee; one fee a line comes to one each. Whichever it is, that is
    // no difference. Otherwise the line nearest to the fee is taken as the plan's, and the rest as something else.
    const sum = each.reduce((s, x) => addMinor(s, x.minor), 0);
    const one = Math.max(...each.map((x) => x.minor));
    expected = addMinor(expected, ls.length > 1 && billed === sum ? sum : one);
    seats = each.reduce((n, x) => Math.max(n, x.n), seats);
    const alone = ls[0]!;
    if (ls.length > 1) doubt ??= `it has ${ls.length} fee lines, of which the plan describes one: the others may be charges of their own`;
    else if (seatsOf(alone) > 1) doubt ??= `it bills ${alone.quantity} of it, and the plan does not say what several cost`;
    else if (alone.quantity === undefined && fee > 0 && alone.amountMinor > fee && alone.amountMinor % fee === 0) doubt ??= `it is exactly ${alone.amountMinor / fee} times the plan's, and the line gives no quantity: that many may have been billed`;
    if (ls.some((l) => longerThan(l.period ?? l.invoice.period, run))) doubt ??= 'the line covers a longer time than the period compared';
  }
  doubt ??= notTied(lines, usage);
  if (byInvoice.size > 1) doubt ??= `it is the fees of ${byInvoice.size} invoices, and one of them may be another plan's`;
  if (lines.length === 0) expected = fee;
  return { expected, seats, ...(doubt ? { doubt } : {}) };
}

export type InvoiceLayer = ReturnType<typeof collectInvoices>;

/**
 * One finding for each invoice that repeats another, over all of its lines: the fees it charges again too. In a run that
 * is split by value this is made on the whole invoices (assurance.ts, reconcileInvoiceTerms), where a value's part would
 * see its own usage lines and no more.
 */
export function reportDuplicates(ctx: EngineContext, customers: string[], inv: Pick<InvoiceLayer, 'duplicateInvoices'>): void {
  const { currency, toMajor, amountOn } = ctx;
  for (const c of customers) {
    for (const { inv: dup, of, basis } of inv.duplicateInvoices.get(c) ?? []) {
      // What prepaid credit paid of it was taken from the customer as well, and is theirs again when it is voided.
      const byCredit = -dup.lines.reduce((t, l) => (l.kind === 'credit' ? addMinor(t, l.amountMinor) : t), 0);
      const total = dup.lines.reduce((t, l) => addMinor(t, l.amountMinor), byCredit);
      // In another currency than the run's it is shown in its own, and never priced: the report adds up one currency.
      const foreign = dup.currency !== currency;
      ctx.drafts.push({
        category: 'duplicate_invoice', confidence: 'potential', customer: c, key: `duplicate:${dup.id}`,
        cause: 'duplicate_invoice',
        title: `Invoice ${dup.id} repeats invoice ${of.id} for ${c}: the same lines for the same period, ${amountOn(dup, total)}`,
        expected: '0', actual: foreign ? amountOn(dup, total) : String(total), measure: 'amount_minor', amountMinor: foreign ? null : -total,
        method: `${foreign ? `Not priced: different currencies (the duplicate is in ${dup.currency.toUpperCase()}, the run in ${currency.toUpperCase()});` : `the duplicate invoice's lines in the period (${toMajor(total)}${byCredit ? `, ${toMajor(byCredit)} of it paid with prepaid credit` : ''});`} ${basis === 'identity' ? 'matched on subscription, prices, quantities, amounts and periods' : 'matched on quantities, amounts and periods only (the invoices name no subscription or price)'}; potential until the provider shows both invoices stand (not voided, not two subscriptions billed on purpose)`,
        // Each invoice's usage lines, and its other lines as one amount where it has any: the finding's amount is the
        // whole duplicate, so the parts shown must add up to it.
        evidence: [of, dup].map((i) => {
          const show = (minor: number) => (foreign ? amountOn(i, minor) : toMajor(minor));
          const rest = i.lines.filter((l) => l.kind !== 'usage' && l.kind !== 'credit').reduce((t, l) => addMinor(t, l.amountMinor), 0);
          const usage = i.lines.filter((l) => l.kind === 'usage').map((l) => `quantity ${l.quantity ?? '?'}, ${show(l.amountMinor)}`).join('; ');
          return { kind: 'invoice', ref: i.id, detail: `${i.status ?? 'finalized'}: ${usage}${rest ? `${usage ? '; ' : ''}other lines ${show(rest)}` : ''}` };
        }),
      });
    }
  }
}

/** Checks each customer's invoices against the plan. Returns what each customer was invoiced in total. */
export function checkInvoices(ctx: EngineContext, customers: string[], ledger: Map<string, Decimal>, billedSource: BilledSource, billed: Map<string, Decimal>, inv: InvoiceLayer, lateNotInvoiced: Map<string, Draft[]> = new Map(), unread: Map<string, string> = new Map(), settlement?: Settlement) {
  const { input, end, drafts, notChecked, currency, tol, fmt, toMajor, amountOn, planFor, price } = ctx;
  const { invoicesFor, invoicedUsage, quantityUnknown } = inv;
  /**
   * Why a smaller quantity on the customer's invoice may be usage from a time it does not bill; null when it cannot be.
   * It cannot where all their recorded usage is inside the time billed and the records account for the whole count.
   */
  const outsideBilled = (c: string, count: Decimal): string | null => {
    const part = inv.partBilled.get(c);
    if (!part || (part.holdsUsage && count.lessThanOrEqualTo((ledger.get(c) ?? new D(0)).plus(tol)))) return null;
    return part.time === 'none of it' ? 'the customer\'s usage lines bill none of this time' : `the invoice bills usage for part of the period only (${part.time})`;
  };
  const invoiceTotals = new Map<string, number>();
  const otherCurrencies = new Map<string, string[]>();
  {
    // Before the period's invoices are final, its usage may not be invoiced yet: a missing invoice is expected then.
    const { awaiting, awaited } = inv;
    // Customers whose usage is charged in a unit that is not money, with the units.
    const unitPriced = new Map<string, string[]>();
    // Customers topped up to a minimum their plan does not have, with the amount.
    const unplannedMinimum = new Map<string, number>();
    // Customers charged another price than the plan's, where its minimum makes the total the same.
    const coveredByMinimum = new Map<string, string[]>();
    // Customers with events that came after their invoice was closed, by the send log, and are on it all the same.
    const lateBilled = new Map<string, number>();
    const unitsOf = (of: Draft[]) => of.reduce((s, d) => s.plus(d.units!), new D(0));
    const onTheInvoice = (c: string, late: Draft[]) => {
      const gone = new Set<Draft>(late);
      let kept = 0;
      for (const d of drafts) if (!gone.has(d)) drafts[kept++] = d;
      drafts.length = kept;
      lateBilled.set(c, late.length);
    };
    // Customers billed the base fee more than once over (seats), by the quantity on the invoice.
    const feeSeats = new Map<string, number>();
    // Customers whose plan has a base fee that no invoice read charges.
    const feeless: string[] = [];
    if (!input.scope) reportDuplicates(ctx, customers, inv);
    for (const c of customers) {
      const invs = invoicesFor.get(c) ?? [];
      const expectedUsage = ledger.get(c) ?? new D(0);
      if (invs.length === 0) {
        // Sent for under another ID: their invoice is likely under it too, and their own finding says so.
        if (ctx.underOtherId.has(c)) continue;
        // What the provider counted is what its invoice would bill; units it did not count are their own finding
        // (provider_shortfall), so they are not priced here again.
        const counted = billedSource === 'provider' && billed.has(c) ? D.min(expectedUsage, billed.get(c)!) : expectedUsage;
        // Billed on several subscriptions, what each counted is what its own charge is for.
        const apart = ctx.apart.get(c);
        const ofParts = apart?.counted ? [...apart.counted.values()].reduce((s, q) => addMinor(s, price(c, q)), 0) : null;
        // Nor are units that came too late for an invoice: their own finding prices them, as the last units of the count.
        // (On several subscriptions it carries no amount, and they stay in here.)
        const late = ofParts === null ? unitsOf(lateNotInvoiced.get(c) ?? []) : new D(0);
        const basis = D.max(counted.minus(late), 0);
        const expectedMinor = ofParts ?? price(c, basis);
        // The provider billed their subscription for part of the period or none of it (a free trial), and no count says how
        // much was used in that time: there may be nothing to invoice.
        const time = inv.billedTime.get(c);
        const free = time?.by === 'subscription' && !time.holdsUsage && !(billedSource === 'provider' && billed.has(c));
        if ((ofParts ?? price(c, counted)) > 0 && awaiting(c)) awaited.add(c);
        else if (expectedMinor > 0 && free) {
          if (!unread.has(c)) {
            drafts.push({
              category: 'missing_invoice', confidence: 'investigate', customer: c, key: 'invoice', cause: 'missing_invoice',
              title: `No invoice for ${c} covers the period, and their subscription is billed for ${time.time === 'none of it' ? 'none of it' : `part of it only (${time.time})`}: some or all of their usage may be nobody's to pay`,
              expected: `${fmt(expectedUsage)} units`, actual: 'no invoice', measure: 'units', amountMinor: null,
              method: 'Not priced: how much of this usage is from the time their subscription was billed is not known.',
              evidence: [{ kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${fmt(expectedUsage)} units` }],
            });
          }
        }
        else if (expectedMinor > 0) {
          drafts.push({
            // Potential, priced at the plan: the money is known, the cause is not (the invoice may be issued later,
            // or sit in another period's file). Unpriced, it never showed in revenue at risk.
            category: 'missing_invoice', confidence: apart && ofParts === null ? 'investigate' : 'potential', customer: c, key: 'invoice',
            cause: 'missing_invoice',
            // Billed apart with no count of each: what one plan would charge for all of it is not what they owe.
            title: apart && ofParts === null ? `No invoice for ${c} covers the period, but the plan charges for its usage (${fmt(expectedUsage)} units)`
              : `No invoice for ${c} covers the period, but the plan charges ${toMajor(expectedMinor)} ${currency.toUpperCase()} for its usage`,
            expected: String(expectedMinor), actual: '0', measure: 'amount_minor', amountMinor: expectedMinor,
            method: ofParts !== null ? `The plan's charge for what the provider counted on each of their ${apart!.parts.length} subscriptions, which no invoice for the period bills. Potential: the invoice may be issued later, or be in another period's file.` : `The plan's charge for ${fmt(basis)} units${counted.equals(expectedUsage) ? '' : ` (what the provider counted; the rest of the ${fmt(expectedUsage)} in the ledger is its own finding)`}${late.isZero() ? '' : ` (without ${fmt(late)} that came too late for an invoice, which have a finding of their own)`}, which no invoice for the period bills. Potential: the invoice may not be issued yet.`,
            evidence: [{ kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${fmt(expectedUsage)} units` }],
          });
        }
        continue;
      }
      // In the run's currency only: amounts in another currency are a different unit, never added in. A customer with no
      // invoice in it was not invoiced 0: the total is left out, and the currencies they were invoiced in are named.
      const ours = invs.filter((i) => i.currency === currency);
      if (ours.length < invs.length) otherCurrencies.set(c, [...new Set(invs.filter((i) => i.currency !== currency).map((i) => i.currency))].sort());
      if (ours.length > 0) invoiceTotals.set(c, ours.reduce((s, i) => addMinor(s, i.lines.reduce((t, l) => addMinor(t, l.amountMinor), 0)), 0));
      const lines = invs.flatMap((i) => i.lines.map((l) => ({ ...l, invoice: i })));
      const usageLines = lines.filter((l) => l.kind === 'usage');
      if (!input.scope && !input.priceUnknown?.[c] && new D(planFor(c).model.baseFee ?? 0).gt(0) && !lines.some((l) => l.kind === 'base_fee')) feeless.push(c);
      // A one-off charge (a Stripe invoice item, an OpenMeter manual line) on an invoice that bills this plan's usage:
      // no plan prices it, so nothing else compares it. It may have been agreed (a setup fee, services), so it is shown
      // to investigate, with its size, and never counted as exposure. In the run's currency only: an invoice in another
      // currency is its own finding below ("not priced"), and its amounts are a different unit, never read as this one.
      for (const l of lines) {
        if (l.invoice.currency !== currency) continue;
        if (l.origin !== 'one_off' || l.kind !== 'other' || l.amountMinor <= 0 || !l.invoice.lines.some((x) => x.kind === 'usage')) continue;
        drafts.push({
          category: 'unexpected_charge', confidence: 'investigate', customer: c, key: `one-off:${l.invoice.id}:${l.id}`,
          cause: 'one_off_charge',
          title: `Invoice ${l.invoice.id} carries a one-off charge of ${toMajor(l.amountMinor)} ${l.invoice.currency.toUpperCase()}${l.description ? ` ("${l.description}")` : ''} that no plan describes`,
          expected: '0', actual: String(l.amountMinor), measure: 'amount_minor', amountMinor: -l.amountMinor,
          method: 'the line\'s own amount: a charge added outside the subscription, which no plan prices',
          evidence: [{ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'one-off charge'}: ${toMajor(l.amountMinor)} ${l.invoice.currency.toUpperCase()}, not from the subscription` }],
        });
      }
      const noQty = quantityUnknown.has(c);
      const samePeriod = !inv.invoicedOutside.has(c);
      const invoicedUnits = invoicedUsage.get(c) ?? new D(0);
      if (unread.has(c) && expectedUsage.abs().lessThanOrEqualTo(tol) && (noQty || invoicedUnits.abs().greaterThan(tol))) {
        // Invoiced, and nothing else is known of them: no usage in the ledger, and no count from the provider. Not a
        // count of 0: a customer left out of an export reads the same way. (With usage in the ledger, compareTotals
        // has said the count is missing.)
        const provider = input.providerSource ?? 'the provider';
        drafts.push({
          category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'invoice-unread',
          cause: 'provider_unread',
          title: `The invoice bills ${noQty ? 'usage' : `${fmt(invoicedUnits)} units`} to ${c}, and ${provider} gave no usage to compare for them (${unread.get(c)}): the two could not be compared`,
          expected: 'unknown', actual: noQty ? 'unknown' : fmt(invoicedUnits), measure: 'units', amountMinor: null,
          method: 'Not priced: what the provider counted for this customer is not known, so nothing shows the invoice is wrong.',
          evidence: [
            ...usageLines.map((l): Evidence => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'usage'}: quantity ${l.quantity ?? '?'}, ${amountOn(l.invoice, l.amountMinor)}` })),
            { kind: 'provider_total', ref: provider, detail: `${c}: ${unread.get(c)}` },
          ],
        });
      }
      if (noQty && (billedSource === 'invoice' || !billedSource || unread.has(c))) continue;
      let invQty = noQty ? (billed.get(c) ?? new D(0)) : (invoicedUsage.get(c) ?? new D(0));
      // Events the provider counted too late for an invoice, where the invoice shows its charge and no quantity. Where the
      // charge is short by all of what they cost, their own finding prices them and it is held against the rest. Where it is
      // short by less, it bills some of them, and what it lacks is its own finding (as with quantities, below).
      const lateUnits = noQty && !ctx.apart.has(c) ? unitsOf(lateNotInvoiced.get(c) ?? []) : new D(0);
      if (!lateUnits.isZero()) {
        const charge = total(usageLines);
        const ofAll = usageCharge(planFor(c).model, D.max(invQty, 0));
        const ofThem = addMinor(ofAll, -usageCharge(planFor(c).model, D.max(invQty.minus(lateUnits), 0)));
        if (addMinor(ofAll, -charge) * Math.sign(ofThem) < Math.abs(ofThem) - Math.max(1, usageLines.length)) onTheInvoice(c, lateNotInvoiced.get(c)!);
        else invQty = invQty.minus(lateUnits);
      }
      // A customer whose count is not between their records and their invoice: `billed` is then the middle one (engine/settle.ts).
      const settled = settlement?.counts.get(c);
      const recordsUnsure = settlement?.recordsUnsure.get(c);
      // The invoices read bill less than was counted, and the rest may be on an invoice that is not final.
      let incomplete = false;
      const invEvidence: Evidence[] = usageLines.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'usage'}: quantity ${l.quantity ?? '?'}, ${amountOn(l.invoice, l.amountMinor)}` }));
      const wrongCurrency = invs.filter((i) => i.currency !== currency);
      if (wrongCurrency.length > 0) {
        drafts.push({
          category: 'pricing', confidence: 'investigate', customer: c, key: 'currency',
          cause: 'currency',
          title: `Invoice ${wrongCurrency.map((i) => i.id).join(', ')} is in ${wrongCurrency[0]!.currency.toUpperCase()}, the plan is in ${currency.toUpperCase()}`,
          expected: currency, actual: wrongCurrency[0]!.currency, measure: 'amount_minor', amountMinor: null, method: 'Not priced: different currencies.',
          evidence: invEvidence,
        });
        continue;
      }
      // Invoice quantity vs what the provider counted (when layer 3 is not the invoice itself).
      // An invoice cannot be checked against a provider count that was not read.
      if (!noQty && (billedSource === 'provider' || billedSource === 'model') && !unread.has(c)) {
        incomplete = awaiting(c) !== null && (billed.get(c) ?? new D(0)).minus(invQty).greaterThan(tol);
        if (incomplete) awaited.add(c);
      }
      if (!noQty && !incomplete && (billedSource === 'provider' || billedSource === 'model') && !unread.has(c)) {
        let b = billed.get(c) ?? new D(0);
        // Counted on a subscription whose usage costs nothing on its own: on no line, and not missing from one.
        // (On one subscription: an invoice with no usage line, for usage the plan charges nothing for.)
        const uncharged = usageLines.length === 0 && !ctx.apart.has(c) && !input.priceUnknown?.[c] && usageCharge(planFor(c).model, b) === 0 ? b : inv.free.get(c) ?? new D(0);
        const free = D.min(uncharged, D.max(b.minus(invQty), 0));
        if (free.greaterThan(0)) {
          b = b.minus(free);
          invEvidence.push({ kind: 'provider_total', ref: input.providerSource ?? 'provider', detail: `${fmt(free)} more units were counted and have no line on the invoice: the plan charges nothing for them, so they are not compared` });
        }
        const outside = b.greaterThan(invQty) ? outsideBilled(c, b) : null;
        // Late events the provider counted but bills on no invoice explain the invoice being short by their units.
        // When they cover the shortfall, the invoice and the provider's count together confirm them (one finding each,
        // instead of a separate invoice-quantity finding for the same units).
        // Where the invoice is short by less, it bills some of them, and what it lacks is the invoice's own finding: they
        // are named there, and claim no money beside it. Short by nothing, it bills them all.
        const late = lateNotInvoiced.get(c) ?? [];
        const lateEvidence: Evidence[] = [];
        // Usage and units given back, each by its size and in its own direction: a late refund the invoice lacks makes it
        // too high, and one it holds changes nothing.
        const shown = shownBy(b.minus(invQty), late, tol);
        if (shown.covered.length > 0) {
          for (const d of shown.covered) {
            if (billedSource === 'provider' && samePeriod && !inv.unsure.has(c) && outside === null) stands(d);
            d.evidence.push({ kind: 'invoice', ref: usageLines.map((l) => `${l.invoice.id}/${l.id}`).join(', ') || 'invoice', detail: `the invoice bills ${fmt(invQty)} units; the ${billedSource === 'provider' ? 'provider' : 'model'} counted ${fmt(settled?.counted ?? b)}, which includes this event` });
          }
          b = b.minus(unitsOf(shown.covered));
        }
        const onInvoice = [...shown.refuted, ...shown.part];
        if (onInvoice.length > 0 && samePeriod) {
          onTheInvoice(c, onInvoice);
          const units = unitsOf(onInvoice);
          lateEvidence.push({ kind: 'model', ref: 'events', detail: `${onInvoice.length} event${onInvoice.length === 1 ? '' : 's'} (${fmt(units)} units) arrived after the invoice was closed, by the send log: that may be why it ${units.isNegative() ? 'bills more than was counted' : 'is short'}` });
        }
        // The last usage line ends inside the period: what the provider counted after it is not a shortfall of this
        // invoice. It is said on its own, to investigate, because the lines cannot say which of two things it is: a
        // subscription that ended (usage nobody may owe, or a customer still using what they stopped paying for), or
        // one that renews on that day, whose next invoice bills it.
        const after = input.providerAfterBillingEnded?.[c];
        const afterUnits = after ? new D(after.units) : new D(0);
        if (after && afterUnits.greaterThan(tol)) {
          b = b.minus(afterUnits);
          drafts.push({
            category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'after-billing-ended',
            cause: 'usage_after_billing_ended',
            title: `${fmt(afterUnits)} units were counted for ${c} after its last billed usage line ended (${after.from}), and no invoice read bills them: the subscription ended, or it renewed then and its next invoice bills them`,
            expected: '0', actual: fmt(afterUnits), measure: 'units', units: afterUnits,
            evidence: [
              { kind: 'provider_total', ref: input.providerSource ?? 'provider', detail: `counted ${fmt(afterUnits)} units from ${after.counted ? `${after.counted.start} to ${after.counted.end}` : `${after.from} to the period's end`}` },
              ...usageLines.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'usage'}: quantity ${l.quantity ?? '?'}${l.period ? `, ${l.period.start} to ${l.period.end}` : ''}` })),
            ],
          });
        }
        if (!invQty.minus(b).abs().lessThanOrEqualTo(tol)) {
          const amount = addMinor(price(c, b), -price(c, invQty));
          // A draft can change either way. The other doubts are only about a shortfall: an invoice that bills more than
          // was counted bills too much, whatever else is on it.
          const short = b.greaterThan(invQty);
          const part = samePeriod && short ? outside : null;
          const doubt = (short || invs.some(isOpen) ? inv.unsure.get(c) : undefined) ?? settlement?.unclear.get(c) ?? (short ? undefined : recordsUnsure);
          const counter = billedSource === 'provider' ? 'provider' : 'model';
          const against = settled ? `your records hold ${fmt(b)}, and the ${counter} counted ${fmt(settled.counted)}` : `the ${counter} counted ${fmt(b)}`;
          drafts.push({
            category: 'invoice_quantity', ...(!samePeriod || part ? { confidence: 'investigate' as const } : claim(billedSource === 'provider' && !doubt ? (short ? 'quantity_under' : 'quantity_over') : null)), customer: c, key: 'invoice-quantity',
            cause: samePeriod && !part ? 'invoice_quantity' : 'other_period_invoice',
            title: `The invoice bills ${fmt(invQty)} units; ${against}${part ? ` in the whole period, and ${part}: the two cannot be compared` : samePeriod ? '' : ` in this period, and the invoice's usage is not this period's alone: the two cannot be compared`}`,
            expected: fmt(b), actual: fmt(invQty), measure: 'units', amountMinor: amount,
            method: `price(${fmt(b)}) − price(${fmt(invQty)}) with plan ${planFor(c).name}${doubt && !part && samePeriod ? `; potential: ${doubt}` : ''}`,
            evidence: settled ? [{ kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${fmt(b)} billable units in the period, nearer to the invoice than the ${fmt(settled.counted)} counted` }, ...invEvidence, ...lateEvidence] : [...invEvidence, ...lateEvidence],
          });
        }
      }
      // Pricing: re-price the invoice's own quantity with the plan. Tiers, allowances and minimums apply per invoice, or
      // across invoices (threshold invoices): whichever matches better is compared.
      const expected = calculateInvoice(planFor(c).model, { usage: D.max(invQty, 0).toString() });
      const expectedAggMinor = usagePart(expected).reduce((s, l) => addMinor(s, l.amountMinor), 0);
      const usageInvoices = invs.filter((i) => i.lines.some((l) => l.kind === 'usage'));
      // What the same units come to where they are priced in groups: each invoice's, each subscription's, or both.
      const subscriptions = new Set(usageLines.map((l) => l.subscription));
      // Every line names its subscription, and there are several: the plan never prices their units together.
      const eachOnItsOwn = !noQty && subscriptions.size > 1 && !subscriptions.has(undefined);
      const groupings = noQty ? [] : [
        ...(eachOnItsOwn ? [] : [{ by: (l: (typeof usageLines)[number]) => l.invoice.id, what: (n: number) => `each invoice's own quantity (${n} invoices)` }]),
        ...(subscriptions.size > 1 || !subscriptions.has(undefined) ? [
          { by: (l: (typeof usageLines)[number]) => l.subscription ?? '', what: (n: number) => `each subscription's own quantity (${n} subscriptions)` },
          { by: (l: (typeof usageLines)[number]) => `${l.invoice.id}\u0000${l.subscription ?? ''}`, what: (n: number) => `each subscription's own quantity on each invoice (${n})` },
        ] : []),
      ];
      const actualUsageMinor = usageLines.reduce((s, l) => addMinor(s, l.amountMinor), 0);
      const off = (x: number) => Math.abs(addMinor(x, -actualUsageMinor));
      let expectedUsageMinor = expectedAggMinor;
      let wholeRuledOut = eachOnItsOwn;
      let pricedAs: string | undefined;
      // The plan's lines for what is compared, as the method states them: those of the grouping it was priced in.
      let pricedLines = usagePart(expected);
      let priceLines = pricedLines.length;
      for (const { by, what } of groupings) {
        const units = new Map<string, Decimal>();
        for (const l of usageLines) units.set(by(l), (units.get(by(l)) ?? new D(0)).plus(l.quantity ?? '0'));
        if (units.size < 2) continue;
        const each = [...units.values()].map((q) => usagePart(calculateInvoice(planFor(c).model, { usage: D.max(q, 0).toString() })));
        const total = each.flat().reduce((s, l) => addMinor(s, l.amountMinor), 0);
        if (wholeRuledOut || off(total) < off(expectedUsageMinor)) {
          wholeRuledOut = false;
          expectedUsageMinor = total;
          pricedAs = what(units.size);
          pricedLines = each.flat();
          priceLines = pricedLines.length;
        }
      }
      // The plan's base fee for what the invoice covers, and what it charges. A fee line for less than a billing cycle is
      // a proration (a customer who joined, left or changed plan inside the period): the plan's fee for the days it
      // covers. One fee for each invoice that charges one in full (two subscriptions bill two).
      const fee = expected.lines.filter((l) => l.kind === 'base_fee').reduce((s, l) => addMinor(s, l.amountMinor), 0);
      // Another subscription's fee, or its top-up to a minimum, is not this plan's to compare.
      const planLines = linesOfPlan(lines);
      const baseLines = planLines.filter((l) => l.kind === 'base_fee');
      const prorated = baseLines.filter((l) => partOfCycle(l.period ?? l.invoice.period, input.period));
      const { expected: expectedBase, seats, doubt: feeDoubt } = expectedFees(fee, baseLines, prorated, input.period, usageLines);
      if (seats > 1) feeSeats.set(c, seats);
      const actualBase = baseLines.reduce((s, l) => addMinor(s, l.amountMinor), 0);
      // Usage charged in a unit that is not money (a Metronome custom pricing unit): the quantity above is compared,
      // and the charge is not: the plan prices in the run's currency, and the line's amount is in another unit.
      const otherUnits = [...new Set(usageLines.map((l) => l.amountUnit).filter((u): u is string => Boolean(u)))];
      // What each difference changes in the total, the minimum charge included. (Worked out from the usage charge: one in
      // a unit that is not money gives nothing to work it out from.)
      const rawUsage = addMinor(expectedUsageMinor, -actualUsageMinor);
      // A minor unit a line is how a proration is rounded: each prorated line on its own.
      const feeDiff = planFor(c).model.baseFee !== undefined && baseLines.length > 0 ? addMinor(expectedBase, -actualBase) : 0;
      const rawBase = Math.abs(feeDiff) > prorated.length ? feeDiff : 0;
      const minimum = otherUnits.length > 0 ? 0 : minimumOf(planFor(c).model);
      const unplanned = minimum === 0 && !input.scope ? total(planLines.filter((l) => l.kind === 'minimum')) : 0;
      if (unplanned !== 0) unplannedMinimum.set(c, unplanned);
      const split = underMinimum({ lines: planLines, period: input.period, minimum, fee, expectedUsage: expectedUsageMinor, rawUsage, rawBase, awaited: awaiting(c) !== null });
      const covered = (was: string, now: string) => coveredByMinimum.set(c, [...(coveredByMinimum.get(c) ?? []), `${was}, where plan ${planFor(c).name} says ${now}`]);
      const lessMinimum = (raw: number, diff: number) => (split.pending ? `; potential: the plan's minimum charge of ${toMajor(minimum)} is worked out when the rest of the period is billed, and may cover this either way` : diff === raw ? '' : ` (${toMajor(raw)}), less the part the plan's minimum charge of ${toMajor(minimum)} covers either way`);
      if (otherUnits.length > 0) {
        unitPriced.set(c, otherUnits);
      } else if (noQty && awaiting(c) && expectedUsageMinor > actualUsageMinor) {
        // Priced at everything the provider counted, against invoices that may bill only part of it so far.
        awaited.add(c);
      } else if (expectedUsageMinor !== actualUsageMinor) {
        const raw = rawUsage;
        const diff = split.usage;
        const overage = actualUsageMinor === 0 && expectedUsageMinor > 0;
        // A minor unit per price line is a rounding convention (per line, per tier, on the total), not a wrong price.
        const rounding = !overage && Math.abs(raw) <= Math.max(1, usagePart(expected).length, priceLines, usageLines.length);
        // Several invoices, or lines for several parts of the period: a price change or a second subscription can
        // explain a different amount, which one plan for the whole period cannot see.
        const parts = new Set(usageLines.map((l) => (l.period ? `${l.period.start}|${l.period.end}` : '')));
        const billedOn = [...subscriptions].filter((x) => x !== undefined).length;
        // Billed on several subscriptions, each priced on its own, by lines that do not say which they are on: priced
        // together, as here, the units may cost more or less than they do (two halves inside a first tier, not one whole).
        const apart = ctx.apart.get(c);
        const unsaid = apart !== undefined && subscriptions.has(undefined);
        const ambiguity = usageInvoices.length > 1 ? `billed on ${usageInvoices.length} invoices: a price change or a second subscription may explain it`
          : billedOn > 1 ? `billed on ${billedOn} subscriptions: one of them on another plan may explain it`
            : parts.size > 1 ? `billed on ${parts.size} lines for different parts of the period: a price change or a second subscription may explain it`
              : unsaid ? `billed on ${apart.parts.length} subscriptions, each priced on its own, and the invoice does not say which of them these units are on: priced on each, they may cost more or less`
                : null;
        const ambiguous = ambiguity !== null;
        // An invoice set aside as a possible duplicate may be the other part of one charge, with the plan's tiers run
        // across the two: the difference is sure only if it is there, and no smaller, with both of them counted.
        const aside = (inv.duplicateInvoices.get(c) ?? []).flatMap((x) => x.inv.lines.filter((l) => l.kind === 'usage'));
        const both = aside.length === 0 ? raw : addMinor(
          usagePart(calculateInvoice(planFor(c).model, { usage: D.max(noQty ? invQty : aside.reduce((q, l) => q.plus(l.quantity ?? '0'), invQty), 0).toString() })).reduce((s, l) => addMinor(s, l.amountMinor), 0),
          -aside.reduce((s, l) => addMinor(s, l.amountMinor), actualUsageMinor));
        const ofOneCharge = Math.sign(both) !== Math.sign(raw) || Math.abs(both) < Math.abs(raw)
          ? `invoice ${inv.duplicateInvoices.get(c)!.map((x) => x.inv.id).join(', ')} is set aside as a possible duplicate, and the two may be parts of one charge` : undefined;
        // With no quantity on the invoice, its charge is compared with the price of everything counted in the period. One
        // that bills another stretch of time, or usage nobody could place, charges less for that reason alone, and one that
        // bills another period's usage beside this one's charges more.
        const other = !noQty ? null : raw > 0 && inv.partBilled.has(c) ? outsideBilled(c, invQty)
          : usageLines.some((l) => !insidePeriod(l.period ?? l.invoice.period, ctx)) ? 'the invoice\'s usage is not this period\'s alone' : null;
        const doubt = ofOneCharge ?? (noQty && raw > 0 ? inv.unsure.get(c) : undefined) ?? (noQty ? settlement?.unclear.get(c) ?? (raw < 0 ? recordsUnsure : undefined) : undefined) ?? onDraft(usageLines);
        // How the plan's amount arises, where it is one line of the plan (a rate, or a single tier): the reader checks
        // the rate and the allowance without opening the plan. Several tiers are in the finding's method.
        // Units above the plan's limit (maxBillableUnits) are not charged either, and are not an allowance: each is
        // named as what it is, from the pricing itself.
        const allowance = new D(expected.includedUnitsUsed);
        const overLimit = new D(expected.unitsOverLimit);
        const inParens = (parts: string[]) => (parts.some(Boolean) ? ` (${parts.filter(Boolean).join('; ')})` : '');
        const howPriced = noQty || pricedAs || pricedLines.length !== 1 || /[()]/.test(pricedLines[0]!.description) ? ''
          : `${pricedLines[0]!.description}${allowance.greaterThan(0) ? `, after ${fmt(allowance)} included` : ''}${overLimit.greaterThan(0) ? `, with ${fmt(overLimit)} above the plan's limit of ${fmt(new D(expected.cappedUsage))} not charged` : ''}`;
        if (diff === 0) {
          if (!rounding) covered(`charges ${toMajor(actualUsageMinor)} for ${fmt(invQty)} units`, toMajor(expectedUsageMinor));
        } else drafts.push({
          category: overage ? 'unbilled_overage' : 'pricing', ...(other ? { confidence: 'investigate' as const } : claim(rounding || ambiguous || doubt || split.pending ? null : priceProof(diff))), customer: c, key: 'usage-amount',
          cause: overage ? 'unbilled_overage' : rounding ? 'rounding' : 'usage_price',
          title: (overage
            ? `${c} used ${fmt(invQty)} units (${expected.billableUnits} above the allowance) but the invoice has no usage charge`
            : `The invoice charges ${toMajor(actualUsageMinor)} for ${fmt(invQty)} units; plan ${planFor(c).name} prices them at ${toMajor(expectedUsageMinor)}`)
            + (overage ? (rounding ? ' (a rounding difference)' : ambiguity ? ` (${ambiguity})` : '') : inParens([howPriced, rounding ? 'a rounding difference' : ambiguity ?? '']))
            + (other ? `, and ${other}: the two cannot be compared` : ''),
          expected: String(expectedUsageMinor), actual: String(actualUsageMinor), measure: 'amount_minor', amountMinor: diff,
          method: `plan ${planFor(c).name} applied to ${noQty ? `what ${settled ? 'your records hold' : billedSource === 'provider' ? 'the provider counted' : 'the requests sent predict'} (${fmt(invQty)}; the invoice shows no quantity)` : pricedAs ? pricedAs : `the invoice's own quantity (${fmt(invQty)})`}: ${pricedLines.map((l) => `${l.description} = ${l.amount}`).join(' + ') || '0'}; minus the invoiced usage amount${lessMinimum(raw, diff)}${doubt && !other ? `; potential: ${doubt}` : ''}`, ...(!other && !rounding && draftState(usageLines) ? { stillDraft: draftState(usageLines)! } : {}),
          evidence: invEvidence,
        });
      }
      if (split.minimum !== 0) {
        minimumDraft(ctx, c, { lines: planLines, plan: planFor(c).name, severalInvoices: usageInvoices.length > 1, fallback: invEvidence, expected: split.expectedMinimum, amountMinor: split.minimum, doubt: split.unclear ? COUNTS_TOWARDS : undefined, from: `plan minimum charge ${toMajor(minimum)} minus the charges before it` });
      }
      // Where what was charged for the part of a cycle is the plan's fee for it, there is nothing to report; where it is
      // not, how the provider prorates is not known here, so the difference is only to investigate.
      if (rawBase !== 0) {
        const diff = split.base;
        const draft = prorated.length || feeDoubt ? undefined : onDraft(baseLines);
        if (diff === 0) covered(`charges a base fee of ${toMajor(actualBase)}`, toMajor(expectedBase));
        else drafts.push({
          category: 'pricing', ...(prorated.length || feeDoubt ? { confidence: 'investigate' as const } : claim(split.pending || draft ? null : priceProof(diff))), customer: c, key: 'base-fee',
          cause: 'base_fee',
          title: `The invoice charges a base fee of ${toMajor(actualBase)}; plan ${planFor(c).name} says ${toMajor(expectedBase)}${seats > 1 ? ` for the ${seats} it bills` : ''}${prorated.length ? ' for the part of the period it covers: a proration, which providers work out in their own ways' : feeDoubt ? `, and ${feeDoubt}` : ''}`,
          expected: String(expectedBase), actual: String(actualBase), measure: 'amount_minor', amountMinor: diff,
          method: `${prorated.length ? 'plan base fee, by the share of the billing cycle each line covers, minus invoiced base fee lines' : `plan base fee${seats > 1 ? ' times the quantity on the invoice' : ''} minus invoiced base fee lines`}${lessMinimum(rawBase, diff)}${draft ? `; potential: ${draft}` : ''}`, ...(draft ? { stillDraft: draftState(baseLines)! } : {}),
          evidence: baseLines.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'base fee'}: ${l.quantity !== undefined && seatsOf(l) !== 1 ? `quantity ${l.quantity}, ` : ''}${toMajor(l.amountMinor)}` })),
        });
      }
    }
    sayFeeless(ctx, feeless);
    if (feeSeats.size > 0) {
      const list = [...feeSeats].map(([c, n]) => `${c}: ${n}`);
      notChecked.push(`How many base fees a customer owes: ${feeSeats.size === 1 ? 'one is' : `${feeSeats.size} are`} billed for several (seats, or units of the fee: ${list.slice(0, 5).join(', ')}${list.length > 5 ? ', …' : ''}). The price of each is compared with the plan; the number is taken from the invoice.`);
    }
    if (lateBilled.size > 0) {
      const list = [...lateBilled].map(([c, n]) => `${c}: ${n}`);
      ctx.warnings.push(`The send log shows usage that arrived after the invoice was closed, and the invoice bills it, in part or in full (events by customer: ${list.slice(0, 5).join(', ')}${list.length > 5 ? ', …' : ''}). Nothing is reported as unbilled for the events themselves: what an invoice lacks is said of the invoice.`);
    }
    if (coveredByMinimum.size > 0) {
      const list = [...coveredByMinimum].map(([c, what]) => `${c}: the invoice ${what.join('; ')}`);
      ctx.warnings.push(`${coveredByMinimum.size} ${coveredByMinimum.size === 1 ? 'customer is' : 'customers are'} charged another price than the plan's (${list.slice(0, 5).join(' / ')}${list.length > 5 ? ' / …' : ''}). The minimum charge makes up for it here, so nothing is reported as owed for it. Correct the price: it will be wrong on an invoice above the minimum.`);
    }
    sayUnplannedMinimums(ctx, unplannedMinimum);
    if (unitPriced.size > 0) {
      const units = [...new Set([...unitPriced.values()].flat())];
      notChecked.push(`Usage charged in ${units.map((u) => `"${u}"`).join(', ')} (not money) for ${unitPriced.size} customer${unitPriced.size === 1 ? '' : 's'}: the invoiced quantity is compared; the charge, and how prepaid amounts in that unit were drawn down or converted to money, are not, and neither are ${unitPriced.size === 1 ? "that customer's" : "those customers'"} minimum charge, agreed discount, prepaid credit and commitments, which are worked out from the usage charge.`);
    }
    const count = (n: number) => `Invoices for ${n} customer${n === 1 ? '' : 's'}`;
    const early = [...awaited].filter((c) => awaiting(c) === 'open');
    const heldBack = [...awaited].filter((c) => awaiting(c) === 'held').sort();
    if (early.length) {
      notChecked.push((parseTimestamp(input.detectedAt) ?? Date.now()) < end
        ? `${count(early.length)}: the period has not ended, so their usage is not invoiced yet.`
        : `${count(early.length)}: the period's invoices are not final until ${new Date(inv.closes).toISOString().replace('.000Z', 'Z')}, so usage missing from them is not reported as unbilled yet.`);
    }
    if (heldBack.length) {
      notChecked.push(`${count(heldBack.length)}: one is not final, could not be read, or bills usage across the period's edge, so usage missing from the others is not reported as unbilled (${heldBack.slice(0, 5).map((c) => `${c}: ${inv.held.get(c)}`).join('; ')}${heldBack.length > 5 ? '; …' : ''}). Run again when it is final, or on the period it bills (--customer-periods).`);
    }
    const unplaced = [...awaited].filter((c) => awaiting(c) === 'unplaced').sort();
    if (unplaced.length) {
      notChecked.push(`${count(unplaced.length)}: they bill usage on a line that is matched to no plan${input.scope ? ` or names no ${input.scope.key}` : ''}, so usage missing from their other lines is not reported as unbilled (${unplaced.slice(0, 5).map((c) => `${c}: ${inv.unplaced.get(c)}`).join('; ')}${unplaced.length > 5 ? '; …' : ''}). ${input.scope ? `Give the line its ${input.scope.key}, or link` : 'Link'} its price, metric or product to a plan, and run again.`);
    }
    // The checks on an invoice as a whole (discounts, credits, credit notes, commitments). One value of a split
    // (pricing by dimension, a price change in the period) holds only that value's usage lines, so a split runs
    // them once, over the whole invoices (reconcileInvoiceTerms).
    if (!input.scope) checkInvoiceTerms(ctx, customers, invoicesFor, awaiting);
  }
  return { invoiceTotals, otherCurrencies };
}

/** A plan's minimum charge, in minor units (0: it has none). */
export const minimumOf = (model: PricingModel): number => (model.minimumCharge === undefined ? 0
  : calculateInvoice({ currency: model.currency, ...(model.minorUnitDigits === undefined ? {} : { minorUnitDigits: model.minorUnitDigits }), ...(model.rounding ? { rounding: model.rounding } : {}), minimumCharge: model.minimumCharge, usage: { type: 'per_unit', unitPrice: '0' } }, { usage: '0' }).totalMinor);

type Line = NormalizedInvoiceLine & { invoice: NormalizedInvoice };
const total = (ls: { amountMinor: number }[]) => ls.reduce((s, l) => addMinor(s, l.amountMinor), 0);
const topUpTo = (minimum: number, charges: number) => Math.max(0, addMinor(minimum, -charges));

/** Every top-up here is of the usage charge alone: the fee does not count towards it. */
const onUsageAlone = (lines: Line[]): boolean => lines.some((l) => l.kind === 'minimum') && lines.every((l) => l.kind !== 'minimum' || l.minimumOn === 'usage');
const COUNTS_TOWARDS = 'nothing read says which of the other charges count towards the minimum';

/**
 * What an invoice may count towards the minimum beside its usage charge: its base fee (the plan's, where these invoices
 * carry none: it may be on another, or not be counted; either, where they carry part of one), with or without usage on
 * lines no plan is matched to. A fee the plan does not name, and one billed on another invoice than the usage and the
 * top-up (in advance, say), may count or not.
 */
function besideUsage(lines: Line[], fee: number, period: Period): number[] {
  const baseLines = lines.filter((l) => l.kind === 'base_fee');
  const unplaced = total(lines.filter((l) => l.unmatchedUsage));
  // A charge's own minimum is on its usage, whatever the fee.
  const alone = lines.some((l) => l.kind === 'minimum' && l.minimumOn === 'usage') ? [0] : [];
  const here = new Set(lines.filter((l) => l.kind === 'usage' || l.kind === 'minimum').map((l) => l.invoice.id));
  const all = total(baseLines);
  const fees = baseLines.length === 0 ? [fee, 0] : [...new Set([all, ...(hasPart(baseLines, period) ? [fee] : []), ...(fee === 0 ? [0] : []), total(baseLines.filter((l) => here.has(l.invoice.id)))])];
  return [...alone, ...fees.flatMap((x) => [x, addMinor(x, unplaced)])];
}
const hasPart = (lines: Line[], period: Period) => lines.some((l) => partOfCycle(l.period ?? l.invoice.period, period));

interface UnderMinimum {
  usage: number; base: number; minimum: number;
  /** The top-up the plan calls for. */
  expectedMinimum: number;
  /** The top-up is still to come, and could change what the differences are worth. */
  pending: boolean;
  /** What counts towards the minimum can be read in more than one way, and the top-up fits none of them. */
  unclear?: boolean;
}

/**
 * A wrong price, a wrong base fee and the top-up to a plan's minimum, each as what it changes in the customer's total.
 * The total is never below the minimum, so a charge that is wrong below it moves the top-up the other way: compared each
 * on its own, the two read as money owed in both directions where none is owed at all. The three add up to the plan's
 * total minus the invoice's.
 */
function underMinimum(o: { lines: Line[]; period: Period; minimum: number; fee: number; expectedUsage: number; rawUsage: number; rawBase: number; awaited: boolean }): UnderMinimum {
  if (o.minimum === 0) return { usage: o.rawUsage, base: o.rawBase, minimum: 0, expectedMinimum: 0, pending: false };
  const minLines = o.lines.filter((l) => l.kind === 'minimum');
  const toppedUp = total(minLines);
  const charged = addMinor(o.expectedUsage, -o.rawUsage);
  const beside = besideUsage(o.lines, o.fee, o.period);
  const atLeast = (charges: number) => Math.max(charges, o.minimum);
  const changes = (x: number) => {
    const usageRight = atLeast(addMinor(o.expectedUsage, x));
    return {
      usage: addMinor(usageRight, -atLeast(addMinor(charged, x))),
      base: addMinor(atLeast(addMinor(addMinor(o.expectedUsage, x), o.rawBase)), -usageRight),
    };
  };
  // Still to come, with the period's other charges: those may pass the minimum, or not.
  if (minLines.length === 0 && o.awaited) {
    const now = changes(beside[0]!);
    return { usage: o.rawUsage, base: o.rawBase, minimum: 0, expectedMinimum: 0, pending: now.usage !== o.rawUsage || now.base !== o.rawBase };
  }
  const follows = beside.find((x) => topUpTo(o.minimum, addMinor(charged, x)) === toppedUp);
  if (follows !== undefined) return { ...changes(follows), minimum: 0, expectedMinimum: toppedUp, pending: false };
  // It does not: it is compared with the plan's. What each is off by is set against what another is off by the other way:
  // the top-up against the charges before it, and, where the plan comes to no more than the minimum, the usage against
  // the base fee too (the minimum is then all that is due, whatever the lines before it say).
  const planned = beside.map((x) => addMinor(addMinor(o.expectedUsage, x), o.rawBase));
  const right = planned.find((x) => topUpTo(o.minimum, x) === toppedUp) ?? planned[0]!;
  const expectedMinimum = topUpTo(o.minimum, right);
  const diffs = { usage: o.rawUsage, base: o.rawBase, minimum: addMinor(expectedMinimum, -toppedUp) };
  const offset = (a: keyof typeof diffs, b: keyof typeof diffs) => {
    if (Math.sign(diffs[a]) * Math.sign(diffs[b]) >= 0) return;
    const by = Math.sign(diffs[a]) * Math.min(Math.abs(diffs[a]), Math.abs(diffs[b]));
    diffs[a] -= by;
    diffs[b] += by;
  };
  offset('usage', 'minimum');
  offset('base', 'minimum');
  if (right <= o.minimum) offset('usage', 'base');
  return { ...diffs, expectedMinimum, pending: false, unclear: !onUsageAlone(o.lines) && new Set(planned.map((x) => topUpTo(o.minimum, x))).size > 1 };
}

/** Customers whose plan has a base fee, and whose invoices have no line for one: said once, since nothing compares it. */
export function sayFeeless(ctx: EngineContext, customers: string[]): void {
  if (customers.length === 0) return;
  ctx.notChecked.push(`The base fee of ${customers.length} customer${customers.length === 1 ? '' : 's'} (${customers.slice(0, 5).join(', ')}${customers.length > 5 ? ', …' : ''}): their plan has one, and no invoice read for the period charges it. It may be on an invoice of its own, billed in advance, or it may be missing: look for it there.`);
}

/** Customers the invoices top up to a minimum their plan does not have: said once, since nothing compares it. */
export function sayUnplannedMinimums(ctx: EngineContext, toppedUp: Map<string, number>): void {
  if (toppedUp.size === 0) return;
  const list = [...toppedUp].map(([c, minor]) => `${c}: ${ctx.toMajor(minor)}`);
  ctx.notChecked.push(`A minimum charge on the invoices of ${toppedUp.size} customer${toppedUp.size === 1 ? '' : 's'} (${list.slice(0, 5).join(', ')}${list.length > 5 ? ', …' : ''}): their plan here has no minimumCharge, so the top-up is not compared with anything.`);
}

/** A top-up to the minimum that is not the plan's. */
function minimumDraft(ctx: EngineContext, c: string, o: {
  lines: Line[]; plan: string; severalInvoices: boolean; fallback: Evidence[]; expected: number; amountMinor: number;
  /** How the top-up was worked out. */
  from: string;
  /** Why it is not proven, where something beside the invoice's own lines says so. */
  doubt?: string;
}): void {
  const { drafts, toMajor, input } = ctx;
  const minLines = o.lines.filter((l) => l.kind === 'minimum');
  const actual = total(minLines);
  // No minimum line at all may be a provider that charges minimums another way: potential, not confirmed. So is one that
  // may count usage on a line no plan is matched to.
  const shown = minLines.length > 0;
  const unplaced = o.lines.some((l) => l.unmatchedUsage);
  // A minimum for part of a cycle is prorated like a base fee: the plan's full minimum is not what it should be. With a
  // prorated fee on the invoice, how the provider works out the top-up is not known either.
  // One for a longer time than the run's (a quarter's) is for other months as well.
  const charged = o.lines.filter((l) => l.kind === 'minimum' || l.kind === 'base_fee');
  const otherTime = hasPart(charged, input.period) || charged.some((l) => longerThan(l.period ?? l.invoice.period, input.period));
  const beside = addMinor(addMinor(o.expected, -actual), -o.amountMinor);
  const usage = o.lines.filter((l) => l.kind === 'usage');
  const draft = onDraft([...minLines, ...usage]);
  const doubt = o.doubt ?? notTied(minLines, usage) ?? draft;
  drafts.push({
    category: 'pricing', ...(otherTime ? { confidence: 'investigate' as const } : claim(shown && !o.severalInvoices && !unplaced && !doubt ? priceProof(o.amountMinor) : null)), customer: c, key: 'minimum',
    cause: 'minimum',
    title: shown
      ? `The invoice tops up to the minimum by ${toMajor(actual)}; plan ${o.plan} calls for ${toMajor(o.expected)}`
      : `Plan ${o.plan} calls for a minimum top-up of ${toMajor(o.expected)} and the invoice has no minimum line`,
    expected: String(o.expected), actual: String(actual), measure: 'amount_minor', amountMinor: o.amountMinor,
    method: `${o.from}; minus the invoice's minimum lines${beside === 0 ? '' : `; less ${toMajor(Math.abs(beside))} that the invoice's other charges are off by the other way`}${doubt && !otherTime ? `; potential: ${doubt}` : ''}`, ...(draft && !otherTime ? { stillDraft: draftState([...minLines, ...usage])! } : {}),
    evidence: minLines.length ? minLines.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'minimum'}: ${toMajor(l.amountMinor)}` })) : o.fallback,
  });
}

/**
 * How an invoice for usage priced value by value applies the minimum: on all the charges together (with what it counts
 * beside the usage), or on each value's. Null where it shows neither.
 */
export type MinimumReading = { beside: number } | 'each' | null;

/**
 * The top-up on an invoice for usage priced value by value (dimensions.ts), against what the invoice charges before it:
 * a wrong price is a finding of its value. A plan for each value does not say whether its minimum is the customer's, once,
 * or that value's (Orb has both): the invoice does, when its top-up is what one of them comes to. When it is neither,
 * the nearer one is taken, and potential.
 */
export function checkMinimum(ctx: EngineContext, c: string, o: {
  lines: Line[]; plan: string; fee: number; severalInvoices: boolean; awaited: boolean; fallback: Evidence[];
  /** The one minimum the plans have; null when they have several. */
  minimum: number | null;
  /** Each value's own minimum, with its usage charge on the invoice (null: none). */
  values: { minimum: number; invoiced: number | null }[];
}): MinimumReading {
  const minLines = o.lines.filter((l) => l.kind === 'minimum');
  if (minLines.length === 0 && o.awaited) return null;
  const toppedUp = total(minLines);
  const usage = total(o.lines.filter((l) => l.kind === 'usage'));
  const beside = besideUsage(o.lines, o.fee, ctx.input.period);
  const { minimum } = o;
  const together = minimum === null ? undefined : beside.find((x) => topUpTo(minimum, addMinor(usage, x)) === toppedUp);
  if (together !== undefined) return { beside: together };
  const each = [o.values.filter((v) => v.invoiced !== null), o.values].map((vs) => vs.reduce((s, v) => addMinor(s, topUpTo(v.minimum, v.invoiced ?? 0)), 0));
  if (each.includes(toppedUp)) return 'each';
  const off = (x: number) => Math.abs(addMinor(x, -toppedUp));
  const expected = [...(minimum === null ? [] : [topUpTo(minimum, addMinor(usage, beside[0]!))]), ...each].reduce((best, x) => (off(x) < off(best) ? x : best));
  minimumDraft(ctx, c, {
    ...o, expected, amountMinor: addMinor(expected, -toppedUp),
    from: 'the minimum charge minus the charges before it, on all of them together or on each value\'s, whichever is nearer to the invoice',
    doubt: 'the plans do not say which of the two applies',
  });
  return null;
}

/**
 * What the invoices' discounts took off their usage charges (negative or 0), or null when they do not say: a discount on
 * the fee does not change how much usage prepaid credit can pay for.
 */
function discountOnUsage(invs: NormalizedInvoice[]): number | null {
  let off = 0;
  for (const i of invs) {
    const usage = i.lines.some((l) => l.kind === 'usage' && l.amountMinor !== 0);
    const onlyUsage = i.lines.every((l) => l.amountMinor === 0 || l.kind === 'usage' || l.kind === 'discount' || l.kind === 'credit' || l.kind === 'tax');
    for (const l of i.lines) {
      if (l.kind !== 'discount' || l.amountMinor === 0 || !usage) continue;
      const on = l.discountOn ?? (onlyUsage ? 'usage' : 'unknown');
      if (on === 'unknown') return null;
      if (on === 'usage') off = addMinor(off, l.amountMinor);
    }
  }
  return off;
}

/** What the invoices' prepaid credit paid for: their usage, and anything else (both positive or 0). */
function creditsUsed(invs: NormalizedInvoice[]): { usage: number; elsewhere: number } {
  const lines = invs.flatMap((i) => i.lines.filter((l) => l.kind === 'credit'));
  const of = (ls: NormalizedInvoiceLine[]) => 0 - ls.reduce((s, l) => addMinor(s, l.amountMinor), 0);
  return { usage: of(lines.filter((l) => l.discountOn !== 'other')), elsewhere: of(lines.filter((l) => l.discountOn === 'other')) };
}

/**
 * The checks that read an invoice as a whole, not one plan's usage on it: agreed discounts, prepaid credit, credit
 * notes and postpaid commitments. They need every line of the customer's invoices, so they run once per run, never
 * once per value of a split.
 */
export function checkInvoiceTerms(ctx: EngineContext, customers: string[], invoicesFor: Map<string, NormalizedInvoice[]>, awaiting: InvoiceLayer['awaiting'] = () => null): void {
  const { input, end, drafts, notChecked, currency, toMajor, digits } = ctx;
  // Discounts and credits have no model in the plan: say how much they took off, so nobody has to guess.
  const allLines = [...invoicesFor.values()].flat().flatMap((i) => (i.currency === currency ? i.lines : []));
  const off = (k: string) => allLines.filter((l) => l.kind === k).reduce((s, l) => addMinor(s, l.amountMinor), 0);
  const discounts = off('discount');
  const credits = off('credit');
  // Agreed discounts (customer terms): the discount each invoice should carry, from its own charges. Potential,
  // not confirmed: a coupon may apply to some lines only, or round differently.
  const terms = input.customerTerms ?? {};
  // Usage charged in a unit that is not money (a Metronome custom pricing unit) has no usage charge in the run's
  // currency: an agreed discount, prepaid credit and a commitment are all worked out from that charge, so none of
  // them is checked for such a customer. checkInvoices says so, once.
  const unitCharged = (c: string) => (invoicesFor.get(c) ?? []).some((i) => i.lines.some((l) => l.kind === 'usage' && l.amountUnit));
  let discountsChecked = 0;
  for (const c of customers) {
    const invs = (invoicesFor.get(c) ?? []).filter((i) => i.currency === currency);
    if (invs.length === 0 || unitCharged(c)) continue;
    const lines = invs.flatMap((i) => i.lines.map((l) => ({ ...l, invoice: i })));
    const charged = lines.filter((l) => l.kind === 'usage' || l.kind === 'base_fee' || l.kind === 'minimum').reduce((s, l) => addMinor(s, l.amountMinor), 0);
    const actual = -lines.filter((l) => l.kind === 'discount').reduce((s, l) => addMinor(s, l.amountMinor), 0);
    const pct = terms[c]?.discountPercent;
    if (pct === undefined) continue;
    discountsChecked++;
    const expected = exactMinor(new D(charged).times(pct).div(100).toDecimalPlaces(0, D.ROUND_HALF_UP).toFixed(), 'expected discount');
    if (Math.abs(addMinor(expected, -actual)) <= 1) continue; // a provider may round a discount per line
    drafts.push({
      category: 'pricing', confidence: 'potential', customer: c, key: 'discount',
      cause: 'wrong_discount',
      title: actual > expected
        ? `The invoices discount ${toMajor(actual)}; ${c}'s agreed ${pct}% of ${toMajor(charged)} is ${toMajor(expected)}`
        : `The invoices discount ${toMajor(actual)}; ${c}'s agreed ${pct}% of ${toMajor(charged)} is ${toMajor(expected)}: more was billed than agreed`,
      expected: String(expected), actual: String(actual), measure: 'amount_minor', amountMinor: addMinor(actual, -expected),
      method: `agreed discount (${pct}% of the usage, base fee and minimum lines, rounded half up) minus the invoices' discount lines; potential: the coupon may cover some lines only`,
      evidence: [
        { kind: 'model', ref: input.customerTermsSource ?? 'customer terms', detail: `${c}: ${pct}% discount` },
        ...invs.map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `charges ${toMajor(i.lines.filter((l) => l.kind === 'usage' || l.kind === 'base_fee' || l.kind === 'minimum').reduce((s, l) => addMinor(s, l.amountMinor), 0))}, discount ${toMajor(-i.lines.filter((l) => l.kind === 'discount').reduce((s, l) => addMinor(s, l.amountMinor), 0))}` })),
      ],
    });
  }
  // Prepaid credits (--credits): an invoice should use the customer's balance on its usage, up to the balance.
  // More than that is revenue given away; less, and the customer paid cash for usage their credit covered. Potential:
  // credits granted during the period, or credits limited to some prices, can explain either.
  const balances = input.creditBalances ?? {};
  let creditsChecked = 0;
  let creditsFromProvider = 0;
  const startMs = parseTimestamp(input.period.start) ?? 0;
  for (const c of customers) {
    const b = balances[c];
    if (!b) continue;
    const invs = (invoicesFor.get(c) ?? []).filter((i) => i.currency === currency);
    if (invs.length === 0 || unitCharged(c)) continue;
    const discountsOff = discountOnUsage(invs);
    if (discountsOff === null) {
      notChecked.push(`Prepaid credit for ${c}: the invoices take a discount off, and do not say how much of it is off the usage, so how much usage the credit could pay for is not known; not compared.`);
      continue;
    }
    const unsaid = invs.find((i) => i.creditUnknown);
    if (unsaid) {
      notChecked.push(`Prepaid credit for ${c}: ${unsaid.creditUnknown} (invoice ${unsaid.id}), so how much of it paid for usage is not known; not compared.`);
      continue;
    }
    const used = creditsUsed(invs);
    if (b.asOfInvoices) {
      // Read from the provider as of these invoices (Stripe credit grants), by the provider's own rules. The provider
      // cannot use more than the grants hold, so only one direction is a finding: usage paid for while credit was
      // there. Anything else means Kirbege's reading of the grants is off for this customer, and it is said, not
      // reported.
      creditsFromProvider++;
      const minor = (v: string) => exactMinor(new D(v).times(new D(10).pow(digits)).toDecimalPlaces(0, D.ROUND_HALF_UP).toFixed(), 'credit balance');
      const available = minor(b.balance);
      const held = b.held ? minor(b.held) : 0;
      const elsewhere = b.heldOtherCurrencies ?? [];
      const lines = invs.flatMap((i) => i.lines);
      const usageCharges = lines.filter((l) => l.kind === 'usage').reduce((s, l) => addMinor(s, l.amountMinor), 0);
      const applicable = Math.max(0, usageCharges + discountsOff);
      const applied = used.usage;
      const expected = Math.min(available, applicable);
      const source = input.creditBalancesSource ?? 'credit balances';
      const invoiceEvidence = invs.map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `usage ${toMajor(i.lines.filter((l) => l.kind === 'usage').reduce((s, l) => addMinor(s, l.amountMinor), 0))}, credit applied ${toMajor(-i.lines.filter((l) => l.kind === 'credit').reduce((s, l) => addMinor(s, l.amountMinor), 0))}` }));
      const grantEvidence = (b.grants ?? []).map((g) => ({ kind: 'model' as const, ref: g.ref, detail: g.detail }));
      if (applied > expected + 1) {
        creditsFromProvider--;
        notChecked.push(`Prepaid credit for ${c}: the invoices use ${toMajor(applied)} of credit, more than the ${toMajor(expected)} Kirbege reads from ${source} for ${toMajor(applicable)} of this plan's usage (credit on other charges, or a rule Kirbege does not read): not compared.`);
        continue;
      }
      const paid = Math.max(0, addMinor(applicable, -applied));
      if (applied < expected - 1) {
        drafts.push({
          category: 'pricing', confidence: 'potential', customer: c, key: 'credit',
          cause: 'credit_not_applied',
          title: `${c} had ${toMajor(available)} of prepaid credit the invoice could use, and the invoices use ${toMajor(applied)} for ${toMajor(applicable)} of usage: ${toMajor(addMinor(expected, -applied))} was billed that the credit covered`,
          expected: String(expected), actual: String(applied), measure: 'amount_minor', amountMinor: addMinor(applied, -expected),
          method: `the smaller of what the customer's credit held when the invoices were finalized (${source}, by the provider's rules as Kirbege reads them) and the usage charges after discounts, minus the invoices' credit lines; potential: it rests on Kirbege's reading of those rules`,
          evidence: [...grantEvidence, ...invoiceEvidence],
        });
      } else if ((held > 0 || elsewhere.length > 0) && paid > 1) {
        // Credit the customer holds, which the provider's rules kept from this invoice (another currency, a later
        // effective date, other prices), while they paid for usage. It may be meant that way: to investigate.
        // Credit in another currency is named and never priced: its amount is not money in this run's currency.
        const size = held > 0 ? Math.min(held, paid) : null;
        const inOther = `credit in ${elsewhere.join(', ')}`;
        drafts.push({
          category: 'pricing', confidence: 'investigate', customer: c, key: 'credit-held',
          cause: 'credit_held_back',
          title: held > 0
            ? `${c} paid ${toMajor(paid)} for usage while holding ${toMajor(held)} of prepaid credit${elsewhere.length ? ` (and ${inOther})` : ''} that the provider's rules kept from this invoice`
            : `${c} paid ${toMajor(paid)} for usage while holding prepaid ${inOther}, which the provider's rules kept from this invoice in ${currency.toUpperCase()}`,
          expected: size === null ? currency : String(size), actual: size === null ? elsewhere.join(', ').toLowerCase() : '0', measure: 'amount_minor', amountMinor: size === null ? null : -size,
          method: size === null
            ? `Not priced: the credit held is in another currency (${elsewhere.join(', ')}). To investigate: the grant may be meant for other invoices, or made in the wrong currency`
            : `the smaller of the credit held in grants the provider did not use on these invoices and the usage the customer paid for${elsewhere.length ? `; ${inOther} is not added in` : ''}; to investigate: the grant may be meant for another period, currency or price`,
          evidence: [...grantEvidence, ...invoiceEvidence],
        });
      }
      continue;
    }
    const exp = b.expiresAt ? parseTimestamp(b.expiresAt) : null;
    if (exp !== null && exp < end) {
      if (exp > startMs) notChecked.push(`Prepaid credit for ${c}: it expires inside the period, so how much the invoice could use is not checked.`);
      else creditsChecked++; // expired before the period: nothing is available
      if (exp > startMs) continue;
    } else creditsChecked++;
    const available = exp !== null && exp <= startMs ? 0 : exactMinor(new D(b.balance).times(new D(10).pow(digits)).toDecimalPlaces(0, D.ROUND_HALF_UP).toFixed(), 'credit balance');
    const lines = invs.flatMap((i) => i.lines);
    const usageCharges = lines.filter((l) => l.kind === 'usage').reduce((s, l) => addMinor(s, l.amountMinor), 0);
    const applicable = Math.max(0, usageCharges + discountsOff);
    const applied = used.usage;
    // What the credit paid for besides usage is spent: the usage could not use it any more.
    const expected = Math.min(Math.max(0, addMinor(available, -used.elsewhere)), applicable);
    if (Math.abs(addMinor(applied, -expected)) <= 1) continue;
    const over = applied > expected;
    const had = `${toMajor(available)}${used.elsewhere ? ` (${toMajor(used.elsewhere)} of it went to other charges)` : ''}`;
    drafts.push({
      category: 'pricing', confidence: 'potential', customer: c, key: 'credit',
      cause: over ? 'credit_overapplied' : 'credit_not_applied',
      title: over
        ? `The invoices use ${toMajor(applied)} of prepaid credit; ${c} had ${had} for ${toMajor(applicable)} of usage, so at most ${toMajor(expected)} applies`
        : `The invoices use ${toMajor(applied)} of prepaid credit${used.elsewhere ? ' for it' : ''}; ${c} had ${had} for ${toMajor(applicable)} of usage, so ${toMajor(expected)} should apply: the customer paid for usage their credit covered`,
      expected: String(expected), actual: String(applied), measure: 'amount_minor', amountMinor: addMinor(applied, -expected),
      method: `the smaller of the credit balance at the start of the period and the usage charges after discounts, minus the invoices' credit lines; potential: credits granted during the period, or limited to some prices, can explain it`,
      evidence: [
        { kind: 'model', ref: input.creditBalancesSource ?? 'credit balances', detail: `${c}: ${toMajor(available)} ${currency.toUpperCase()} of prepaid credit at the start of the period${b.expiresAt ? `, expiring ${b.expiresAt}` : ''}` },
        ...invs.map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `usage ${toMajor(i.lines.filter((l) => l.kind === 'usage').reduce((s, l) => addMinor(s, l.amountMinor), 0))}, credit applied ${toMajor(-i.lines.filter((l) => l.kind === 'credit').reduce((s, l) => addMinor(s, l.amountMinor), 0))}` })),
      ],
    });
  }
  // Credit notes (Stripe, Orb, Chargebee) and refunds (Polar): money given back after an invoice was issued. To investigate, with its size: it may
  // correct an over-billing this report also finds (those findings say so), be goodwill, or give revenue away.
  for (const c of customers) {
    const credited = (invoicesFor.get(c) ?? []).filter((i) => i.currency === currency && (i.creditNotesMinor ?? 0) > 0);
    if (credited.length === 0) continue;
    const total = credited.reduce((s, i) => addMinor(s, i.creditNotesMinor!), 0);
    drafts.push({
      category: 'pricing', confidence: 'investigate', customer: c, key: 'credit-notes',
      cause: 'credit_note',
      title: `${credited.length === 1 ? `Invoice ${credited[0]!.id} was` : `${credited.length} invoices were`} credited ${toMajor(total)} ${currency.toUpperCase()}${credited.every((i) => i.source === 'polar') ? ' in refunds' : ' on credit notes'} after being issued`,
      expected: '0', actual: String(total), measure: 'amount_minor', amountMinor: total,
      method: 'the credit notes on the invoices: money given back after they were issued, which no plan prices',
      evidence: credited.map((i) => ({ kind: 'invoice', ref: i.id, detail: `credit notes ${toMajor(i.creditNotesMinor!)} on an invoice of ${toMajor(i.totalMinor)}` })),
    });
  }
  const unreadNotes = customers.filter((c) => invoicesFor.get(c)?.some((i) => i.creditNotesUnread));
  if (unreadNotes.length > 0) notChecked.push(`Credit notes and refunds made on the invoices of ${unreadNotes.length === 1 ? unreadNotes[0] : `${unreadNotes.length} customers`}: they were not read. What this report finds over-billed may have been given back already, so look for one before you credit it.`);
  // Postpaid commitments ending in the period: the true-up should be the commitment less everything used in its
  // term (earlier periods, from the provider's ledger; this period, the usage charges on these invoices). Potential:
  // the earlier periods' use is the provider's own figure, and a commitment may count spend this check does not see.
  // Only usage inside the term counts, and only on the commitment's own product when it names one: a line for
  // another product, or for usage after the term ended, is not spend against it. A line that runs across the term's
  // end is partly both, and how much is not known, so that commitment is not checked.
  let commitmentsChecked = 0;
  const nowMs = parseTimestamp(input.detectedAt) ?? Date.now();
  for (const c of customers) {
    if (unitCharged(c)) continue;
    for (const k of input.commitments?.[c] ?? []) {
      const termEnd = parseTimestamp(k.termEnd) ?? 0;
      if (termEnd > nowMs) { notChecked.push(`Commitment "${k.name}" for ${c}: its term ends ${k.termEnd.slice(0, 10)}, after this run, so its true-up is not due yet.`); continue; }
      // Usage under a price no plan names may be spend against the commitment too, unless both name a product and they differ.
      const loose = (invoicesFor.get(c) ?? []).flatMap((i) => i.lines.filter((l) => l.unmatchedUsage && (k.priceRef === undefined || l.priceRef === undefined || l.priceRef === k.priceRef)).map((l) => `${i.id}/${l.id}`));
      if (loose.length > 0) {
        notChecked.push(`Commitment "${k.name}" for ${c}: invoice line ${loose[0]} bills usage that is matched to no plan, so what was used in its term is not known and its true-up is not checked.`);
        continue;
      }
      if (awaiting(c)) {
        notChecked.push(`Commitment "${k.name}" for ${c}: the period's invoices are not final, so what was used in its term is not known yet and its true-up is not checked.`);
        continue;
      }
      const invs = (invoicesFor.get(c) ?? []).filter((i) => i.currency === currency);
      const counted = invs.flatMap((i) => i.lines.filter((l) => l.kind === 'usage' && (k.priceRef === undefined || l.priceRef === undefined || l.priceRef === k.priceRef)).map((l) => ({ ...l, invoice: i, span: l.period ?? i.period })));
      const startOf = (l: (typeof counted)[number]) => parseTimestamp(l.span.start) ?? 0;
      const endOf = (l: (typeof counted)[number]) => parseTimestamp(l.span.end) ?? 0;
      const across = counted.filter((l) => startOf(l) < termEnd && endOf(l) > termEnd);
      if (across.length) {
        notChecked.push(`Commitment "${k.name}" for ${c}: its term ends ${k.termEnd}, inside the time invoice ${across[0]!.invoice.id} bills usage for (${across[0]!.span.start} – ${across[0]!.span.end}), so how much of that usage falls in the term is not known and its true-up is not checked.`);
        continue;
      }
      const inTerm = counted.filter((l) => endOf(l) <= termEnd);
      const usedNow = inTerm.reduce((s, l) => addMinor(s, l.amountMinor), 0);
      const used = addMinor(k.usedBeforeMinor, usedNow);
      const expected = Math.max(0, addMinor(k.amountMinor, -used));
      const actual = k.trueUpMinor ?? 0;
      commitmentsChecked++;
      if (Math.abs(addMinor(expected, -actual)) <= 1) continue;
      const usageOn = (i: NormalizedInvoice) => inTerm.filter((l) => l.invoice === i).reduce((s, l) => addMinor(s, l.amountMinor), 0);
      drafts.push({
        category: 'pricing', confidence: 'potential', customer: c, key: `commitment:${k.id}`,
        cause: 'commitment_shortfall',
        title: k.trueUpMinor === null
          ? `Commitment "${k.name}" of ${toMajor(k.amountMinor)} ended with ${toMajor(expected)} unused, and no true-up was billed`
          : `The true-up for commitment "${k.name}" is ${toMajor(actual)}; ${toMajor(k.amountMinor)} committed less ${toMajor(used)} used is ${toMajor(expected)}`,
        expected: String(expected), actual: String(actual), measure: 'amount_minor', amountMinor: addMinor(expected, -actual),
        method: `the commitment less what its term used (${toMajor(k.usedBeforeMinor)} on earlier invoices, from ${k.source}, and ${toMajor(usedNow)} of usage in the term on this period's), minus the true-up billed; potential: the earlier use is the provider's own figure`,
        evidence: [
          { kind: 'model', ref: k.source, detail: `commitment "${k.name}" (${k.id}): ${toMajor(k.amountMinor)} ${currency.toUpperCase()}, term ending ${k.termEnd}` },
          ...invs.map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `usage in the term ${toMajor(usageOn(i))}` })),
          { kind: 'invoice', ref: k.trueUpInvoice ?? 'no true-up invoice', detail: k.trueUpMinor === null ? 'no true-up recorded' : `true-up ${toMajor(k.trueUpMinor)}` },
        ],
      });
    }
  }
  if (commitmentsChecked) notChecked.push(`Commitments ending in the period: ${commitmentsChecked} ${commitmentsChecked === 1 ? 'is' : 'are'} checked, the true-up against the commitment less the usage charges in its term.`);
  if (creditsFromProvider) notChecked.push(`Prepaid credit is checked for ${creditsFromProvider} customer${creditsFromProvider === 1 ? '' : 's'} against ${input.creditBalancesSource ?? 'the provider\'s credit records'}, as of the invoices' finalization and on usage charges only: it shows usage billed while credit was there to use, and nothing about whether a grant's amount is the one you agreed.`);
  if (creditsChecked) notChecked.push(`Prepaid credit is checked against the balance at the start of the period for ${creditsChecked} customer${creditsChecked === 1 ? '' : 's'}, on usage charges only: credit granted during the period is not known.`);
  const extras = [discounts ? `discounts ${toMajor(Math.abs(discounts))}` : '', credits ? `credits ${toMajor(Math.abs(credits))}` : ''].filter(Boolean);
  notChecked.push(`${discountsChecked ? `Discounts are checked against the agreed terms for ${discountsChecked} customer${discountsChecked === 1 ? '' : 's'}; other discounts, credits` : 'Discounts, credits'}, proration and tax on invoices are not compared with the plan${extras.length ? ` (these invoices carry ${extras.join(' and ')} ${currency.toUpperCase()})` : ''}.`);
}
