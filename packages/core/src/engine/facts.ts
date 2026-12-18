/**
 * What this run knows of each customer (proof.ts says which of it a finding needs). Everything here is worked out from
 * what was read, and said to be known only where something shows it: a source that looked and found none says so
 * (AssuranceInput.says), and one that did not look is a reason, not a "none".
 */
import type { SourceSays } from '../assurance.js';
import type { Decimal } from '../decimal.js';
import { pricedByVolume, type Facts, type Proof } from '../proof.js';
import { addMinor } from '../minor.js';
import { deducted } from './deducted.js';
import { D, inAnotherCurrency, type Draft, type EngineContext } from './context.js';
import { usageCharge, type BilledSource, type InvoiceLayer } from './invoices.js';
import { isOpen, openState } from './repeats.js';

export interface FactLayers {
  /** The run is one part of a split one, or looks at the invoices of one as a whole. */
  split: boolean;
  ledger: Map<string, Decimal>;
  billedSource: BilledSource;
  billed: Map<string, Decimal>;
  inv: InvoiceLayer;
  unread: Map<string, string>;
  undated: Set<string>;
  /** Customers with an event sent with the quantity recorded. */
  sentAsRecorded: Set<string>;
  /** Why a customer's totals are in doubt as a whole (one ratio for most customers, three totals that disagree). */
  unclear: Map<string, string>;
}

/** What is known for a finding. (`times`: one about single events is judged by when they were, in engine/settle.ts.) */
export type FactsOf = (d: Pick<Draft, 'customer' | 'times' | 'category' | 'key'> & { proof: Proof }) => Facts;

export function factsOf(ctx: EngineContext, layers: FactLayers): FactsOf {
  const { input, aggregation, tol } = ctx;
  const money = (minor: Decimal) => ctx.toMajor(minor.abs().toNumber());
  const { split, ledger, billedSource, billed, inv, unread, undated, sentAsRecorded, unclear } = layers;
  const inRecords = new Set([...(input.customersInRecords ?? []), ...input.usage.map((r) => r.customer)]);
  const elsewhere = new Set([...billed.keys(), ...inv.invoicesFor.keys(), ...(input.customersSent ?? []), ...(input.submitted ?? []).map((e) => e.customer)]);

  // One customer whose two totals are the same, or one event sent as it was recorded, shows that both sides count alike.
  const agree = (other: Map<string, Decimal>) => [...ledger].filter(([c, l]) => !undated.has(c) && l.greaterThan(tol) && other.has(c) && other.get(c)!.minus(l).abs().lessThanOrEqualTo(tol)).map(([c]) => c);
  // Customers counted by another meter may be counted in another unit (tokens on one plan, thousands of them on the next).
  const meterOf = (c: string) => input.countedBy?.[c] ?? '';
  // (An invoice that bills the quantity of the records says nothing of a count beside it: the count may be in tens.)
  const alike = new Set([...sentAsRecorded, ...(billedSource === 'provider' || billedSource === 'invoice' ? agree(billed) : agree(inv.invoicedUsage))].map(meterOf));
  const oneUnit = (c: string) => input.unitShown || aggregation === 'count' || alike.has(meterOf(c));
  const countUnit = (c: string): string | null => input.unitUnknown?.[c]
    ?? (oneUnit(c) ? null : `no customer's two totals agree${input.countedBy ? ' on the meter that counts them' : ''}, and no event was sent with the quantity recorded`);

  // An invoice may count in a unit of its own (a price that divides the quantity), and what is compared with it is worth
  // the plan's price for one of the records'. A quantity charged the plan's price for it shows that it does not, where
  // half as many would cost less and twice as many more; so does one that is the records', or a count's in their unit.
  const same = (a: Decimal | undefined, b: Decimal | undefined) => Boolean(a && b && a.greaterThan(tol) && a.minus(b).abs().lessThanOrEqualTo(tol));
  const atPlan = (c: string, q: Decimal) => {
    const cost = (units: Decimal) => usageCharge(ctx.planFor(c).model, units);
    const charged = (inv.invoicesFor.get(c) ?? []).flatMap((i) => (i.currency === ctx.currency ? i.lines : [])).reduce((s, l) => (l.kind === 'usage' ? addMinor(s, l.amountMinor) : s), 0);
    return cost(q) === charged && cost(q.times(2)) > charged && cost(q.div(2)) < charged;
  };
  const metersWhere = (shows: (c: string, q: Decimal) => boolean) => new Set([...inv.invoicedUsage].filter(([c, q]) => q.greaterThan(tol) && shows(c, q)).map(([c]) => meterOf(c)));
  const countOf = (c: string) => (billedSource === 'provider' ? billed.get(c) : undefined);
  const pricedRight = metersWhere(atPlan);
  const billsTheCount = metersWhere((c, q) => same(q, countOf(c)));
  const billsTheRecords = metersWhere((c, q) => same(q, ledger.get(c)));
  const invoiceUnit = (c: string): string | null => {
    const [q, meter, count] = [inv.invoicedUsage.get(c), meterOf(c), countUnit(c)];
    // Nothing billed is nothing in any unit: what is missing is what was counted.
    if (input.unitShown || !q?.greaterThan(0)) return input.unitShown ? null : count;
    if (pricedRight.has(meter) || same(q, ledger.get(c)) || (count === null && (billsTheCount.has(meter) || billsTheRecords.has(meter)))) return null;
    return count ?? 'no invoice bills the quantity of the records or of the count, or charges the plan\'s price for its own';
  };
  /** For the count against the invoice, the two have to count alike as well. */
  const bothUnits = (c: string): string | null => invoiceUnit(c) ?? (billsTheCount.has(meterOf(c)) || same(countOf(c), ledger.get(c)) ? null : countUnit(c));

  // What the run was given of a customer's terms holds whatever their invoices show: an agreed discount the invoice left
  // out is still off what they owe, and credit they hold would still have paid for usage.
  const agreed = (c: string) => (Number(input.customerTerms?.[c]?.discountPercent ?? 0) > 0 ? `a discount of ${input.customerTerms![c]!.discountPercent}% is agreed with them` : null);
  const holds = (c: string) => (new D(input.creditBalances?.[c]?.balance ?? 0).greaterThan(0) ? `they hold ${input.creditBalances![c]!.balance} of prepaid credit, which may pay for it` : null);

  /** The first source that looked, or why none did: the invoices' reason first, where they were read. */
  const says = (what: keyof SourceSays, none: string): string | null => {
    const answers = [input.says?.invoices?.[what], input.says?.usage?.[what]];
    return answers.includes(true) ? null : answers.find((x): x is string => typeof x === 'string') ?? none;
  };
  const noSubscriptionTimes = says('subscriptions', 'nothing read says when their subscription was billed: a free trial, or a time before it began or after it ended, is nobody\'s to pay');
  const noCreditNotes = says('givenBack', 'credit notes and refunds were not read');
  /** Invoices show what came off a charge by making one: where they are the source that looked, `shown` is why they could not. */
  const cameOff = (what: 'credit' | 'discounts', none: string) => (shown: string | null) => (input.says?.usage?.[what] === true ? null : says(what, none) ?? shown);
  const noCredit = cameOff('credit', 'whether prepaid credit paid for usage was not read');
  const noDiscounts = cameOff('discounts', 'discounts were not read');

  // Every reader of the run has to have run against a real account, and not only one of them.
  const reader = input.says ? [input.says.usage?.tried, input.says.invoices?.tried].find((x): x is string => typeof x === 'string') ?? null : 'nothing says what read the provider\'s data';
  const pricing = (c: string): string | null => {
    if (input.pricingShown) return null;
    if (split) return 'the run is split by a property or at a price change, and what is found in a part is not confirmed';
    return pricedByVolume(ctx.planFor(c).model) ? 'the plan prices by volume: more units can cost less' : null;
  };

  const notInFull = (c: string): string | null => inv.held.get(c) ?? (inv.unplaced.has(c) ? `usage on line ${inv.unplaced.get(c)} is matched to no plan` : inv.unsure.get(c) ?? null);

  return ({ customer: c, times, proof }) => {
    const invoices = inv.invoicesFor.get(c) ?? [];
    const foreign = invoices.find((i) => i.currency !== ctx.currency);
    // Usage charged in a unit that is not money (credits, a Metronome custom pricing unit): what a difference costs them
    // is not known, so nothing of theirs is confirmed (Kevin, 2026-12-18).
    const inUnit = invoices.flatMap((i) => i.lines).find((l) => l.kind === 'usage' && l.amountUnit)?.amountUnit;
    const time = inv.billedTime.get(c);
    const usageLines = invoices.some((i) => i.lines.some((l) => l.kind === 'usage'));
    // Billed for a part of the period: an event is judged by its time, and a total only where all of their usage was in it.
    const subscribed = time ? (time.holdsUsage || times?.length || usageLines ? null : `they were billed for ${time.time}`) : usageLines ? null : noSubscriptionTimes;
    const lines = invoices.flatMap((i) => i.lines);
    const took = invoices.map((i) => i.offWhole ?? deducted(i.lines));
    const paid = took.reduce((s, t) => s.plus(t.creditMinor), new D(0));
    const off = took.reduce((s, t) => s.plus(t.discountMinor), new D(0));
    // What would have come off a charge is on an invoice that makes one: for a price, any; for usage, one for usage.
    const ofPrice = proof === 'price_under' || proof === 'price_over';
    const shown = lines.some((l) => l.amountMinor > 0 && (ofPrice || l.kind === 'usage')) ? null : `no invoice read charges them for ${ofPrice ? 'anything' : 'usage'}, which would show it`;
    const creditUnknown = invoices.find((i) => i.creditUnknown)?.creditUnknown;
    const notes = invoices.reduce((s, i) => s + (i.creditNotesMinor ?? 0), 0);
    const refunded = invoices.reduce((s, i) => s + (i.refundedMinor ?? 0), 0);
    return {
      customer: input.customersMapped || (inRecords.has(c) && elsewhere.has(c)) ? null : inRecords.has(c) ? 'nothing on the provider\'s side names them, and no customer map was given' : 'your records have no row for them, and no customer map was given',
      unit: proof.startsWith('usage') ? countUnit(c) : proof.startsWith('price') ? invoiceUnit(c) : bothUnits(c),
      time: undated.has(c) ? 'some of their records have no time, and may be another period\'s' : null,
      subscribed,
      // Against an invoice, what it may lack is what was "counted".
      counted: unread.get(c) ?? unclear.get(c) ?? (billedSource === 'invoice' ? notInFull(c) : null),
      elsewhere: inv.elsewhere.get(c) ?? null,
      charged: usageLines ? null : inv.awaiting(c) === 'open' ? 'the invoice for their usage is not made yet' : inv.held.get(c) ?? (invoices.length > 0 ? 'their invoice has no usage line' : 'no invoice of theirs was read'),
      invoiced: notInFull(c),
      final: inv.awaiting(c) === 'open' ? 'the period\'s invoices are not all made' : invoices.some(isOpen) ? `an invoice is still ${openState(invoices.find(isOpen)!)}` : invoices.length === 0 ? 'no invoice of theirs was read' : null,
      plan: input.priceUnknown?.[c] ?? null,
      discount: off.isZero() ? agreed(c) ?? noDiscounts(shown) : `${money(off)} was taken off their invoices`,
      credit: paid.isZero() ? creditUnknown ?? holds(c) ?? noCredit(shown) : `prepaid credit of ${money(paid)} paid for their invoices`,
      // Nothing is charged before the period's invoices are made, so there is nothing yet to give back.
      given_back: invoices.length === 0 && inv.awaiting(c) === 'open' ? null : notes > 0 ? `${ctx.toMajor(notes)} was credited or refunded since` : refunded > 0 ? `${ctx.toMajor(refunded)} was refunded on their payments since`
        : invoices.find((i) => i.refundsUnread)?.refundsUnread ?? (invoices.some((i) => i.creditNotesUnread) ? 'credit notes and refunds on their invoices were not read'
        // Said of each of their invoices, or by the reader of all of them.
        : invoices.length > 0 && invoices.every((i) => i.creditNotesMinor !== undefined) ? null : noCreditNotes),
      // Told once the findings have their amounts (engine/pricing.ts).
      whole: null,
      reader,
      pricing: foreign ? inAnotherCurrency(foreign, ctx.currency) : inUnit ? `their usage is charged in "${inUnit}", not in money` : pricing(c),
    };
  };
}
