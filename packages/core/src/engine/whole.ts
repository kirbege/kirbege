/**
 * What a customer owes in all, as a bound on what is confirmed for them. Each finding is judged on its own proof, and two
 * that are both right about their own part can come to more together than the customer owes, or to the wrong side of it: 70
 * units too many at 0.10 are 7.00, and the invoice that bills them charged 0.05 for each. So what is confirmed for a
 * customer, with what is confirmed the other way taken off, is at most what the plan charges for their records less what
 * they were invoiced, or will be (the fact `whole`, proof.ts). It was one reason at a time before, for each pair somebody had met.
 */
import { calculateInvoice, type PricingModel } from '@kirbege/pricing-engine';
import { addMinor, exactMinor } from '../minor.js';
import type { AppUsageRecord } from '../assurance.js';
import { D, groupByCustomer, ledgerTime, type EngineContext } from './context.js';
import { linesOfPlan, type InvoiceLayer } from './invoices.js';
import type { Decimal } from '../decimal.js';

/**
 * In minor units: above 0 they owe it, below 0 they are owed it. From `least` to `most`, where some of their usage is from
 * a time they were not billed for, and may be nobody's to pay. `give`: what rounding and the run's tolerance can come to.
 */
export interface Whole { least: number; most: number; give: number; charged: number }

/** Null: not worked out, and nothing is held to it. */
export type WholeOf = (customer: string) => Whole | null;

export function wholeOf(ctx: EngineContext, ledger: Map<string, Decimal>, rows: AppUsageRecord[], inv: Pick<InvoiceLayer, 'invoicesFor' | 'billedTime' | 'awaiting'>, counted: Map<string, Decimal>): WholeOf {
  const { input, currency, tol, planFor, toMajor, drafts, rowUnits, aggregation, digits } = ctx;
  // The fee that is due: what a finding says it should be, or what they were charged where none does (part of a month,
  // several seats, or none on any invoice read: the report says that apart).
  // One that is only to investigate (a proration) says no more than that it is one of the two.
  const feeFound = new Map(drafts.filter((d) => d.key === 'base-fee').map((d) => [d.customer, d]));
  let byCustomer: Map<string, AppUsageRecord[]> | undefined;
  const inTime = (c: string, all: Decimal): Decimal => {
    // The count was read again for the time after their billing ended: the records are taken to hold the same.
    const after = input.providerAfterBillingEnded?.[c];
    if (after) return all.minus(after.units);
    const time = inv.billedTime.get(c);
    if (!time || time.holdsUsage) return all;
    if (aggregation !== 'sum' && aggregation !== 'count') return new D(0);
    const at = (t: string | undefined) => time.holds(t === undefined ? null : ledgerTime(t));
    byCustomer ??= groupByCustomer(rows);
    // A row may be the sum of several, from its first time to its last.
    return (byCustomer.get(c) ?? []).reduce((s, r) => (at(r.timestamp) && ((r.count ?? 1) === 1 || at(r.firstTimestamp)) ? s.plus(rowUnits(r)) : s), new D(0));
  };
  return (c) => {
    const invoices = inv.invoicesFor.get(c) ?? [];
    // Asked only of a customer with a confirmed amount. So their usage is priced by one plan, in money, over the whole
    // invoice: where no plan's price is known, several subscriptions each have their own, a run is split by a property,
    // or the invoice charges in credits, there is no amount or it is not confirmed.
    const lines = linesOfPlan(invoices.flatMap((i) => (i.currency === currency ? i.lines.map((l) => ({ ...l, invoice: i })) : [])));
    const of = (...kinds: string[]) => lines.filter((l) => kinds.includes(l.kind)).reduce((s, l) => addMinor(s, l.amountMinor), 0);
    const { model } = planFor(c);
    const finding = feeFound.get(c);
    const fees = invoices.length === 0 ? [model.baseFee] : [...(finding ? [exactMinor(finding.expected)] : []), ...(finding?.proof ? [] : [of('base_fee')])].map((x) => toMajor(Math.max(0, x)));
    const priced = (units: Decimal, baseFee: PricingModel['baseFee']) => calculateInvoice({ ...model, ...(baseFee === undefined ? {} : { baseFee }) }, { usage: D.max(units, 0).toString() }).totalMinor;
    // A minimum on the usage alone (Lago's, of one charge) is not for the fee to make up.
    const apart = lines.some((l) => l.kind === 'minimum' && l.minimumOn === 'usage');
    const at = (units: Decimal) => fees.map((fee) => (apart ? addMinor(priced(units, '0'), exactMinor(new D(fee ?? 0).times(new D(10).pow(digits)).toFixed())) : priced(units, fee)));
    const used = ledger.get(c) ?? new D(0);
    // While invoices are still to come, they will charge what was counted, or more if these do already.
    const toCome = inv.awaiting(c) !== null && counted.has(c) ? at(counted.get(c)!) : [];
    const charged = Math.max(of('usage', 'base_fee', 'minimum'), ...toCome);
    const all = at(used);
    const expected = [...all, ...at(inTime(c, used))];
    const give = lines.length + (tol.isZero() ? 0 : Math.max(...[used.plus(tol), used.minus(tol)].flatMap((u) => at(u).map((x, i) => Math.abs(x - all[i]!)))));
    return { least: addMinor(Math.min(...expected), -charged), most: addMinor(Math.max(...expected), -charged), give, charged };
  };
}
