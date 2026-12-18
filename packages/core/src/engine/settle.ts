/**
 * Which totals a customer is judged on, when there are three: what your records hold, what the provider counted and
 * what the invoice bills. Money is owed for the difference between the records and the invoice. The count stands
 * between the two in time and is not always between them in size, and then comparing it with each in turn finds the
 * same units twice, in opposite directions: records of 150, a count of 100 and an invoice for 150 would be 50 units
 * lost and 50 units billed too many, on a bill that is right.
 *
 * So the middle one of the three is what both sides are compared with:
 *   the count      records → count → invoice: each step is a finding, and the two add up;
 *   the invoice    the records against the invoice is the finding, and the count is only said to differ;
 *   the records    the invoice against the records is the finding (none when they agree), and so for the count.
 * The events the count or the send log speak of explain the count, not the bill: where the count is not the middle one
 * they are named in the note about it, and claim no money of their own.
 *
 * An invoice that may not hold all of the period's usage yet is at least what it bills: it can show that usage was
 * billed, never that it was not. And a customer no invoice was read for has been charged nothing, so nothing is
 * confirmed as over-billed for them, however often the provider counted it.
 */
import { calculateInvoice } from '@kirbege/pricing-engine';
import type { Decimal } from '../decimal.js';
import type { Evidence } from '../assurance.js';
import { addMinor } from '../minor.js';
import { D, proven, unproven, type Draft, type EngineContext } from './context.js';
import { insidePeriod, type BilledSource, type InvoiceLayer } from './invoices.js';
import type { RepeatedRows } from './ledger.js';
import type { CommonRatio } from './totals.js';

/** A customer whose count is not between their records and their invoice. */
export interface SettledCount {
  /** The middle one: what the other two are compared with. */
  by: 'records' | 'invoice';
  recorded: Decimal;
  counted: Decimal;
  /** Units on the invoice; null where it shows a charge without a quantity (Polar). */
  invoiced: Decimal | null;
  /** The event-level findings that explain the count, and not the bill. */
  events: Draft[];
}

export interface Settlement {
  /** What each customer's records and invoice are compared with, and what their findings are priced from. */
  billed: Map<string, Decimal>;
  counts: Map<string, SettledCount>;
  /** Counted above the records, where the invoice does not show it billed: never confirmed, with why. */
  overUnshown: Map<string, string>;
  /** The records may not hold what they seem to, so an invoice above the count is not confirmed, with why. */
  recordsUnsure: Map<string, string>;
  /** Counted below the records, where those units may be billed all the same (a line nobody could place, an invoice set aside as a duplicate): never confirmed, with why. */
  underElsewhere: Map<string, string>;
  /**
   * Counted above the records, and after the customer's billing ended: on no invoice, so charged to nobody. These units
   * are no over-billing, whatever the send log says of them; that they were counted is said once, to investigate.
   */
  uncharged: Map<string, Decimal>;
  /** The three disagree and nothing says which two to compare: neither side is confirmed, with why. */
  unclear: Map<string, string>;
}

export interface SettleLayers {
  ledger: Map<string, Decimal>;
  billedSource: BilledSource;
  billed: Map<string, Decimal>;
  inv: InvoiceLayer;
  unread: Map<string, string>;
  undated: Set<string>;
  repeated: RepeatedRows;
  common: CommonRatio | null;
  explained: Map<string, Decimal>;
  /** The event-level findings by what they rest on (engine/events.ts): emptied for the customers settled here. */
  eventFindings: Map<string, Draft[]>[];
  /** Counted, and on no invoice: these explain the invoice and stay. */
  lateNotInvoiced: Map<string, Draft[]>;
}

export const nothingSettled = (billed: Map<string, Decimal>): Settlement => ({ billed, counts: new Map(), overUnshown: new Map(), underElsewhere: new Map(), recordsUnsure: new Map(), uncharged: new Map(), unclear: new Map() });

export function settleCounts(ctx: EngineContext, layers: SettleLayers): Settlement {
  const { input, currency, tol, fmt, toMajor, planFor } = ctx;
  const { ledger, billedSource, billed, inv, unread, undated, repeated, common } = layers;
  const out = nothingSettled(new Map(billed));
  if (!input.invoices || (billedSource !== 'provider' && billedSource !== 'model')) return out;
  const near = (a: Decimal, b: Decimal) => a.minus(b).abs().lessThanOrEqualTo(tol);
  const says = billedSource === 'provider' ? 'the provider counted' : 'the requests sent predict';
  const knownToLedger = new Set([...(input.customersInRecords ?? []), ...input.usage.map((r) => r.customer)]);
  // An invoice whose lines say how much of this period's usage they bill (none, on one that bills only fees).
  const quantityOf = (c: string) => (inv.quantityUnknown.has(c) || inv.invoicedOutside.has(c) ? null : inv.invoicedUsage.get(c) ?? null);

  // Most customers counted at one ratio of their records, and invoiced on that count: the records are in another unit,
  // and the invoice can only be checked against the count. (Invoiced on the records, it is the count that is.)
  const atRatio = [...(common?.customers ?? [])].map((c) => ({ i: quantityOf(c), b: billed.get(c)!, l: ledger.get(c)! })).filter((x) => x.i !== null);
  const recordsInAnotherUnit = atRatio.filter((x) => near(x.i!, x.b)).length > atRatio.filter((x) => near(x.i!, x.l)).length;

  for (const [c, invs] of inv.invoicesFor) {
    // Records with no row for the customer at all say nothing about them, and nor does a count that was not read.
    if (invs.length === 0 || unread.has(c) || !knownToLedger.has(c)) continue;
    if (recordsInAnotherUnit && common!.ratios.has(c)) continue;
    const recorded = ledger.get(c) ?? new D(0);
    const counted = billed.get(c) ?? new D(0);
    if (near(recorded, counted)) continue;
    const above = counted.greaterThan(recorded);
    // Usage on a line that is matched to no plan, or names no value of the dimension, may be the units the count lacks,
    // and so may an invoice set aside as a duplicate.
    if (!above && inv.elsewhere.has(c)) out.underElsewhere.set(c, inv.elsewhere.get(c)!);

    // What was counted after the last usage line ended is on no invoice by design (providerAfterBillingEnded).
    const after = new D(input.providerAfterBillingEnded?.[c]?.units ?? 0);
    if (above && after.greaterThan(tol)) out.uncharged.set(c, D.min(after, counted.minus(recorded)));
    const quantity = quantityOf(c);
    const invoiced = quantity?.plus(after.greaterThan(tol) ? after : 0) ?? null;
    const charge = invoiced === null ? chargeFor(c) : null;
    let opposite: boolean;
    if (invoiced !== null) opposite = above ? invoiced.lessThan(counted.minus(tol)) : invoiced.greaterThan(counted.plus(tol));
    else if (charge) opposite = above ? charge.actual < charge.ofCount - charge.rounding : charge.actual > charge.ofCount + charge.rounding;
    else continue;
    if (!opposite) continue;

    // Records above the count because of rows that may not be usage of this period, or may be one row exported twice:
    // without them the count may be right, and the invoice too high.
    const rows = above ? undefined : repeated.get(c);
    const surely = above ? recorded : undated.has(c) ? new D(0) : recorded.minus(rows?.units ?? 0);
    if (!above && surely.lessThanOrEqualTo(counted.plus(tol))) {
      out.recordsUnsure.set(c, `your records hold ${fmt(recorded)} units, more than was counted, though ${undated.has(c) ? 'some of their rows have no time' : `${rows!.rows === 1 ? '1 of their rows repeats' : `${rows!.rows} of their rows repeat`} another exactly`}: if they are all usage of this period, the invoice does not bill too much`);
      continue;
    }
    // An invoice for less than was counted shows that the rest was not billed only once it is complete.
    const part = inv.partBilled.get(c);
    if (above && (inv.awaiting(c) !== null || inv.unsure.has(c) || (part && !part.holdsUsage))) {
      if (inv.awaiting(c) !== 'open' && inv.awaiting(c) !== 'held') {
        out.overUnshown.set(c, `the invoice does not show these units billed: ${invoiced !== null ? `it bills ${fmt(quantity!)} units` : `it charges ${toMajor(charge!.actual)} for usage`}, less than the ${fmt(counted)} ${billedSource === 'provider' ? 'counted' : 'predicted'}, and it may not be complete`);
      }
      continue;
    }

    // What was counted after billing ended may be in the records or not (a subscription that ended, or an app that knew):
    // the two readings differ by those units, so neither total is the one to compare.
    if (after.greaterThan(tol)) {
      out.unclear.set(c, `${says} ${fmt(counted)} units, ${fmt(after)} of them after the last usage line on the invoice ended, and your records hold ${fmt(recorded)}: whether those are in your records as well is not known, so what is owed for the time that was billed is not either`);
      continue;
    }

    let by: SettledCount['by'];
    if (invoiced !== null) by = (above ? invoiced.greaterThan(recorded.plus(tol)) : invoiced.lessThan(recorded.minus(tol))) ? 'invoice' : 'records';
    else if (above ? charge!.actual > charge!.ofRecords + charge!.rounding : charge!.actual < charge!.ofRecords - charge!.rounding) {
      out.unclear.set(c, `${says} ${fmt(counted)} units and your records hold ${fmt(recorded)}, and the invoice, which shows no quantity, charges ${toMajor(charge!.actual)}: more than the price of the one (${toMajor(Math.min(charge!.ofCount, charge!.ofRecords))}) and less than the price of the other (${toMajor(Math.max(charge!.ofCount, charge!.ofRecords))}). Only the difference between the records and the invoice is owed, and how many units it bills is not known`);
      continue;
    } else by = 'records';
    out.billed.set(c, by === 'invoice' ? invoiced! : recorded);
    out.counts.set(c, { by, recorded, counted, invoiced, events: [] });
  }

  if (out.counts.size > 0) {
    const late = new Set([...layers.lateNotInvoiced.values()].flat());
    let kept = 0;
    for (const d of ctx.drafts) {
      const at = out.counts.get(d.customer);
      if (at && d.units !== undefined && !late.has(d)) at.events.push(d);
      else ctx.drafts[kept++] = d;
    }
    ctx.drafts.length = kept;
    for (const c of out.counts.keys()) {
      layers.explained.delete(c);
      for (const m of layers.eventFindings) m.delete(c);
    }
  }
  return out;

  /** For an invoice that shows no quantity: what it charges for usage, and the plan's price for each of the two totals. */
  function chargeFor(c: string): { actual: number; ofCount: number; ofRecords: number; rounding: number } | null {
    // (A customer whose price the plan may not describe: the charge is not comparable with its prices.)
    if (!inv.quantityUnknown.has(c) || input.priceUnknown?.[c] || ctx.apart.has(c)) return null;
    const invs = inv.invoicesFor.get(c)!;
    const lines = invs.flatMap((i) => i.lines.filter((l) => l.kind === 'usage').map((l) => ({ ...l, span: l.period ?? i.period })));
    if (invs.some((i) => i.currency !== currency) || lines.some((l) => l.amountUnit || !insidePeriod(l.span, ctx))) return null;
    const usage = (q: Decimal) => calculateInvoice(planFor(c).model, { usage: D.max(q, 0).toString() }).lines.filter((l) => l.kind === 'usage' || l.kind === 'tier_flat_fee');
    const ofCount = usage(billed.get(c) ?? new D(0));
    const ofRecords = usage(ledger.get(c) ?? new D(0));
    const sum = (ls: { amountMinor: number }[]) => ls.reduce((s, l) => addMinor(s, l.amountMinor), 0);
    const x = { actual: sum(lines), ofCount: sum(ofCount), ofRecords: sum(ofRecords), rounding: Math.max(1, ofCount.length, ofRecords.length, lines.length) };
    // The same price either way (inside an allowance): the two totals differ, and no money does.
    return Math.abs(addMinor(x.ofCount, -x.ofRecords)) <= x.rounding ? null : x;
  }
}

/** After the totals: what no invoice shows was charged is not confirmed as over-billed, and three totals that cannot be read together confirm neither side. */
export function holdUnshown(ctx: EngineContext, settlement: Settlement, inv: InvoiceLayer): void {
  for (const d of ctx.drafts) {
    if (!proven(d) || d.units === undefined || d.units.isZero()) continue;
    const c = d.customer;
    const unclear = settlement.unclear.get(c);
    const unshown = !d.units.isNegative() ? settlement.underElsewhere.get(c) : settlement.overUnshown.get(c)
      ?? (ctx.input.invoices && !inv.invoicesFor.has(c) && inv.awaiting(c) === null ? `no invoice for the period was read for ${c}, so nothing shows that they were charged for these units` : undefined);
    const why = unclear ?? unshown;
    if (why === undefined) continue;
    unproven(d);
    d.evidence.push({ kind: 'invoice', ref: ctx.input.invoicesSource ?? 'invoice', detail: `potential, not confirmed: ${why}` });
  }
}

/**
 * Last of all: usage dated outside the time the customer was billed for (before the subscription started, after it
 * ended) may be nobody's to pay. Whatever shows that it was not counted, nothing here shows that it was owed.
 */
export function holdOutsideBilledTime(ctx: EngineContext, inv: InvoiceLayer): void {
  for (const d of ctx.drafts) {
    const time = inv.billedTime.get(d.customer);
    if (!time || !d.times?.length || d.confidence === 'investigate' || !d.units?.greaterThan(0)) continue;
    const outside = d.times.filter((t) => !time.holds(t)).length;
    if (outside === 0) continue;
    unproven(d);
    if (outside === d.times.length) d.confidence = 'investigate';
    const invoices = time.by === 'invoices';
    d.evidence.push({ kind: invoices ? 'invoice' : 'provider_total', ref: (invoices ? ctx.input.invoicesSource : ctx.input.providerSource) ?? (invoices ? 'invoice' : 'provider'), detail: `${d.confidence === 'investigate' ? 'to investigate' : 'potential'}, not confirmed: ${invoices ? `the invoices charge ${d.customer}` : `${d.customer}'s subscription is billed`} for ${time.time === 'none of it' ? 'none of the period' : `part of the period only (${time.time})`}, and ${d.times.length === 1 ? 'this event is' : `${outside} of these ${d.times.length} events ${outside === 1 ? 'is' : 'are'}`} dated outside it: usage from a trial, or after a cancellation, may not be billable` });
  }
}

/** One note for each customer whose count neither their records nor their invoice bear out: worth a look, and no money. */
export function noteCounts(ctx: EngineContext, settlement: Settlement, inv: InvoiceLayer, billedSource: BilledSource): void {
  const { input, tol, fmt, toMajor } = ctx;
  const provider = billedSource === 'provider';
  for (const [c, at] of settlement.counts) {
    const says = `${provider ? 'The provider counted' : 'The requests sent predict'} ${fmt(at.counted)} units for ${c}`;
    const lines = (inv.invoicesFor.get(c) ?? []).flatMap((i) => i.lines.filter((l) => l.kind === 'usage').map((l) => ({ ...l, invoice: i })));
    const charged = toMajor(lines.reduce((s, l) => addMinor(s, l.amountMinor), 0));
    const agree = at.by === 'records' && (at.invoiced === null || at.invoiced.minus(at.recorded).abs().lessThanOrEqualTo(tol));
    const title = at.invoiced === null
      ? `${says}; your records hold ${fmt(at.recorded)}, and the invoice, which charges ${charged} for usage, is compared with those`
      : agree
        ? `${says}; your records and the invoice agree on ${fmt(at.recorded)}`
        : `${says}; your records hold ${fmt(at.recorded)} and the invoice bills ${fmt(at.invoiced)}, and those two are compared with each other`;
    const evidence: Evidence[] = [
      { kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${fmt(at.recorded)} billable units in the period` },
      { kind: provider ? 'provider_total' : 'model', ref: (provider ? input.providerSource : input.submittedSource) ?? billedSource ?? 'provider', detail: `${c}: ${fmt(at.counted)} units ${provider ? 'counted' : 'predicted from the requests sent'}` },
      ...lines.slice(0, 5).map((l): Evidence => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'usage'}: quantity ${l.quantity ?? '?'}, ${ctx.amountOn(l.invoice, l.amountMinor)}` })),
      ...(!provider && at.counted.lessThan(at.recorded) ? [{ kind: 'model', ref: 'send log', detail: 'the invoice bills usage the send log does not show as counted: the send log has a gap (a crash or a failed write between sending and logging), or the usage reached the provider another way' } satisfies Evidence] : []),
      ...at.events.slice(0, 5).map((d): Evidence => ({ kind: 'model', ref: 'events', detail: `explains the count, not the bill, so it is not claimed: ${d.title}` })),
      ...(at.events.length > 5 ? [{ kind: 'model', ref: 'events', detail: `and ${at.events.length - 5} more like these` } satisfies Evidence] : []),
    ];
    ctx.drafts.push({
      category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'provider-count',
      cause: 'count_disagrees', title, expected: fmt(at.recorded), actual: fmt(at.counted), measure: 'units', amountMinor: null,
      method: 'Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.',
      evidence,
    });
  }
}
