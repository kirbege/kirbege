/**
 * Dimensional pricing: one meter priced differently per value of a field (per model, per image type, per
 * region). Each value is reconciled on its own with its own plan, provider totals and invoice lines, and the
 * results are merged into one report. Findings carry the value, and it is part of their IDs.
 *
 * Each value's plan is applied independently: allowances and tiers do not carry across values, and base fees are not
 * compared per value (put a base fee on one plan only, or leave it out). A minimum charge may be the customer's, over
 * every value, or each value's: the plans do not say, so the invoice does (checkMinimum, engine/invoices.ts).
 *
 * A value with no plan (a model added since the config was written) does not stop the run: its usage is reported
 * as findings to investigate, never priced, and the other values are reconciled as usual.
 */
import { missingWords, nothingKnown } from './proof.js';
import type { Decimal } from './decimal.js';
import { defaultMinorUnitDigits, type PricingModel } from '@kirbege/pricing-engine';
import { ConfigError } from './config.js';
import { invoicesInDigits } from './invoice-digits.js';
import { addMinor } from './minor.js';
import {
  buildGroups, findingTotals, reconcileInvoiceTerms, reconcileRevenue,
  type AfterBillingEnded, type AppUsageRecord, type AssuranceInput, type AssuranceReport, type Discrepancy, type Evidence, type FixedCharges, type NormalizedInvoice, type Period, type SentAs, type SentFor, type SubmittedEvent,
} from './assurance.js';
import { createContext, D, ledgerTime, pushTo, type EngineContext } from './engine/context.js';
import { deducted } from './engine/deducted.js';
import { fieldKey } from './engine/events.js';
import { fits, minimumOf, subscribedFor, type MinimumReading } from './engine/invoices.js';
import { readLedger } from './engine/ledger.js';
import { priceFindings } from './engine/pricing.js';
import { findRepeats, invoicesInPeriod, invoicesOnce, pricedElsewhere, repeatWarnings, type InvoiceRepeat } from './engine/repeats.js';
import { parseTimestamp } from './meter.js';
import { formatMinor } from './migration.js';
import { PRICE_SEGMENT_KEY } from './price-changes.js';
import { NO_VALUE } from './reconcile.js';

export interface DimensionAssuranceInput extends Omit<AssuranceInput, 'plan' | 'customerPlans' | 'usage' | 'submitted' | 'providerTotals' | 'providerAfterBillingEnded' | 'invoices' | 'ledgerDuplicates' | 'scope'> {
  dimension: { key: string; plans: Record<string, { name: string; model: PricingModel }> };
  usage: AppUsageRecord[];
  /** With `dimension` set on each event (submittedFromRecording with dimensionKey). */
  submitted?: SubmittedEvent[];
  /** Rows a compact read found repeating another exactly (AssuranceInput): per value, per customer. */
  ledgerDuplicates?: Record<string, NonNullable<AssuranceInput['ledgerDuplicates']>>;
  /**
   * What the provider counted: per value, per customer. A customer under some value and not another used none of the
   * other; a customer under no value at all is unknown, not zero (one who was read and used nothing is given as '0').
   */
  providerTotals?: Record<string, Record<string, string>>;
  /**
   * One meter counted every value. Where one value's totals then agree with the records, all of them count in one unit.
   * (Meters of their own may each count in another: tokens for one model, thousands of them for the next.)
   */
  oneMeter?: boolean;
  /** What it counted after a customer's billing ended inside the period (AssuranceInput): per value, per customer. */
  providerAfterBillingEnded?: Record<string, Record<string, AfterBillingEnded>>;
  /** Usage lines carry `dimension`; other lines are not compared per value. */
  invoices?: NormalizedInvoice[];
}

const NONE = NO_VALUE;

/** The digits each value's run counts in (engine/context.ts): the plan's own, or its currency's default. */
const digitsOf = (m: PricingModel) => m.minorUnitDigits ?? defaultMinorUnitDigits(m.currency);

export function ledgerDimension(r: AppUsageRecord, key: string): string {
  return r.fields?.[key]?.trim() || NONE;
}

export function reconcileRevenueByDimension(given: DimensionAssuranceInput): AssuranceReport {
  const { key, plans } = given.dimension;
  const model = Object.values(plans)[0]?.model;
  const once = given.invoices ? invoicesOnce(given.invoices) : undefined;
  const asGiven: DimensionAssuranceInput = model && once ? { ...given, invoices: invoicesInDigits(once.invoices, model.currency, digitsOf(model)) } : given;
  const { submitted: log, moved } = model ? sentElsewhere(asGiven) : { submitted: given.submitted, moved: [] };
  const read: DimensionAssuranceInput = log ? { ...asGiven, submitted: log } : asGiven;
  const input: DimensionAssuranceInput = model ? { ...read, priceUnknown: pricedElsewhere(read, model.currency) } : read;
  if (input.usage.length > 0 && input.usage.every((r) => r.fields?.[key] === undefined)) {
    throw new ConfigError(`The ledger has no "${key}" column, so usage cannot be split by ${key}`);
  }
  const values = new Set<string>();
  for (const r of input.usage) if (r.billable !== false) values.add(ledgerDimension(r, key));
  for (const e of input.submitted ?? []) values.add(e.dimension?.trim() || NONE);
  for (const v of Object.keys(input.providerTotals ?? {})) values.add(v);
  for (const inv of input.invoices ?? []) for (const l of inv.lines) if (l.kind === 'usage' && l.dimension) values.add(l.dimension);

  const named = Object.keys(plans).sort();
  if (named.length === 0) throw new ConfigError(`dimension.plans is empty: give each ${key} its plan`);
  // A value with no plan is never priced with another value's: it is reported, and the rest of the run goes on.
  const unpriced = [...values].filter((v) => !plans[v]).sort().map((value) => unpricedUsage(input, value)).filter((u) => u.discrepancies.length > 0);
  const currencies = new Set(Object.values(plans).map((p) => `${p.model.currency}/${digitsOf(p.model)}`));
  if (currencies.size > 1) throw new ConfigError('Every plan in dimension.plans must use the same currency');

  const unlabeled = (input.invoices ?? []).flatMap((i) => i.lines.filter((l) => l.kind === 'usage' && !l.dimension).map((l) => `${i.id}/${l.id}`));
  // When each customer's usage is billed, over every value: a value's own lines that stop early while another is billed
  // on are a price that was removed, and one that starts late with the others a subscription that started then. A line
  // that starts at a price change was cut there, or takes over from a price whose usage was never billed (Stripe with
  // proration_behavior "none"): either way the customer was a customer before it.
  const changes = key === PRICE_SEGMENT_KEY ? new Set(Object.keys(plans).map((v) => parseTimestamp(v)).filter((t) => t !== null)) : new Set<number>();
  const usageBilledFor: Record<string, Period[]> = {};
  for (const inv of input.invoices ?? []) {
    for (const l of inv.lines) {
      if (l.kind !== 'usage') continue;
      const p = l.period ?? inv.period;
      (usageBilledFor[inv.customer] ??= []).push(changes.has(parseTimestamp(p.start) ?? Number.NaN) ? { start: input.period.start, end: p.end } : p);
    }
  }
  // A usage line that names no value may bill any of them, and so may one no plan was matched to: each value's part
  // holds these as usage it cannot place, never as nothing (unmatchedUsage). With no amount and no origin, so nothing
  // is added up or reported once per value; the invoices as a whole are checked below.
  const unplaced = (l: NormalizedInvoice['lines'][number]): NormalizedInvoice['lines'] => {
    if (!(l.unmatchedUsage || (l.kind === 'usage' && !l.dimension))) return [];
    const { origin: _o, quantity: _q, ...line } = l;
    return [{ ...line, kind: 'other', amountMinor: 0, unmatchedUsage: l.unmatchedUsage ?? 'unknown' }];
  };
  const customersInRecords = [...new Set(input.usage.map((r) => r.customer))];
  const customersSent = [...new Set((input.submitted ?? []).map((e) => e.customer))];
  // Customers the provider gave a count for, under any value.
  const counted = new Set(Object.values(input.providerTotals ?? {}).flatMap((t) => Object.keys(t)));
  // Each part is priced on its usage alone: with the base fee and the minimum charge in it, they would be counted once per
  // value. They are applied to the parts together below.
  const fixed = fixedCharges(plans);
  // Which invoices repeat another is decided here, on the whole of them: a value's part of two different invoices can be
  // the same, and the part that is not is another value's.
  const repeats = input.invoices ? repeatsByValue(input) : new Map<string, InvoiceRepeat[]>();
  const invoiceRepeats = Object.fromEntries(repeats);
  const run = createContext({ ...input, plan: Object.values(plans)[0]!, usage: [], submitted: [], providerTotals: {}, providerAfterBillingEnded: {}, ledgerDuplicates: {} });
  const subscribed = Object.fromEntries(subscribedFor(invoicesInPeriod(input.invoices ?? [], run.start, run.end)));
  let unitShown = input.unitShown ?? false;
  const runPart = (value: string, amountsInTotal?: AssuranceInput['amountsInTotal']) => {
    const { baseFee: _b, minimumCharge: _m, ...usageOnly } = plans[value]!.model;
    const plan = { ...plans[value]!, model: usageOnly };
    const { dimension: _d, usage: _u, submitted: _s, providerTotals: _p, providerAfterBillingEnded: _a, invoices: _i, ledgerDuplicates: _l, previousUsage: _pu, oneMeter: _o, ...common } = input;
    const part: AssuranceInput = {
      ...common,
      ...(unitShown ? { unitShown } : {}),
      ...(amountsInTotal ? { amountsInTotal } : {}),
      ...(input.ledgerDuplicates?.[value] ? { ledgerDuplicates: input.ledgerDuplicates[value] } : {}),
      plan,
      scope: { key, value },
      ...(moved.length ? { sentAs: new Map(moved.filter((x) => x.from === value).map((x) => [x.row.id!, x.sentAs])), sentFor: new Map(moved.filter((x) => x.to === value).map((x) => [x.sentAs.event, x.sentFor])) } : {}),
      customersInRecords,
      customersSent,
      usage: input.usage.filter((r) => ledgerDimension(r, key) === value),
      ...(input.submitted ? { submitted: input.submitted.filter((e) => (e.dimension?.trim() || NONE) === value) } : {}),
      // Grouped totals list only the values a customer used: a read customer missing from a value used none of it.
      // (Customers the provider could not be read for are in providerUnread and stay unknown, and so does one it gave
      // no count for under any value: a wrong customer ID would otherwise read as everything they used being lost.)
      ...(input.providerTotals ? { providerTotals: {
        ...Object.fromEntries([
          ...input.usage.filter((r) => ledgerDimension(r, key) === value).map((r) => r.customer),
          ...(input.invoices ?? []).filter((i) => i.lines.some((l) => l.kind === 'usage' && l.dimension === value)).map((i) => i.customer),
        ].filter((c) => counted.has(c) && !input.providerUnread?.[c]).map((c) => [c, '0'])),
        ...(input.providerTotals[value] ?? {}),
      } } : {}),
      ...(input.providerAfterBillingEnded?.[value] ? { providerAfterBillingEnded: input.providerAfterBillingEnded[value] } : {}),
      ...(input.invoices ? { invoices: input.invoices.map((inv) => ({ ...inv, offWhole: deducted(inv.lines), lines: inv.lines.flatMap((l) => (l.kind === 'usage' && l.dimension === value ? [l] : unplaced(l))) })), usageBilledFor, invoiceRepeats, subscribedFor: subscribed } : {}),
    };
    return { value, report: reconcileRevenue(part) };
  };
  let reports = [...values].filter((v) => plans[v]).sort().map((value) => runPart(value));
  if (input.oneMeter && !unitShown) {
    const noTime = new Set(input.usage.filter((r) => r.timestamp === undefined).map((r) => r.customer));
    unitShown = reports.some((p) => p.report.customers.some((c) => c.billedSource === 'provider' && !noTime.has(c.customer) && new D(c.ledgerUsage).greaterThan(0) && new D(c.ledgerUsage).equals(c.billedUsage ?? 0)));
    if (unitShown) reports = reports.map((r) => (r.report.discrepancies.some((d) => d.notKnown?.includes('unit')) ? runPart(r.value) : r));
  }
  // The invoices as issued, once: discounts, credits, credit notes and commitments belong to no single value, and a
  // value's part (usage lines only) cannot check them. Without this, each part would repeat them or get them wrong.
  let terms: ReturnType<typeof reconcileInvoiceTerms> | undefined;
  if (input.invoices) {
    const { dimension: _d, usage: _u, submitted: _s, providerTotals: _p, providerAfterBillingEnded: _a, invoices: _i, ledgerDuplicates: _l, ...common } = input;
    terms = reconcileInvoiceTerms({ ...common, plan: Object.values(plans)[0]!, usage: [], invoices: input.invoices, invoiceRepeats }, { ...fixed, values: chargesByValue(reports, fixed) }, new Set([
      ...reports.flatMap((p) => p.report.customers.filter((c) => !new D(c.ledgerUsage).isZero()).map((c) => c.customer)),
      ...unpriced.flatMap((u) => u.discrepancies.filter((d) => d.units !== undefined).map((d) => d.customer)),
    ]));
  }
  const underMinimum = amountsUnderMinimum(reports, fixed, terms?.minimums ?? new Map());
  const { amounts, otherSide } = amountsOfMoved(reports, moved, underMinimum ?? {}, digitsOf(Object.values(plans)[0]!.model));
  if (Object.keys(amounts).length > 0) reports = reports.map((r) => (r.report.discrepancies.some((d) => amounts[d.id]) ? runPart(r.value, amounts) : r));
  if (otherSide.size > 0) reports = reports.map(({ value, report }) => ({ value, report: { ...report, discrepancies: report.discrepancies.filter((d) => !otherSide.has(d.id)) } }));
  // Unless nothing in the period is priced. Then the config does not fit this data (a wrong key, plan names spelled
  // differently from the values), which is not a value added since: a run that compares nothing must not pass for
  // a clean one. "In the period" is the engine's own reading: a value seen only in rows of other periods has none.
  const inPeriod = (r: AssuranceReport) => r.summary.ledgerRecords > 0 || r.customers.length > 0 || r.discrepancies.length > 0;
  if (unpriced.length > 0 && !reports.some((p) => inPeriod(p.report))) {
    const list = (xs: string[]) => `${xs.slice(0, 5).map((v) => `"${v}"`).join(', ')}${xs.length > 5 ? ', ...' : ''}`;
    throw new ConfigError(`No ${key} in this period's data has a plan: the data has ${list(unpriced.map((u) => u.value))} and dimension.plans names ${list(named)}. Check dimension.key, and that each name in dimension.plans is a value exactly as the data writes it`);
  }
  return mergeReports(reports, input, unlabeled, unpriced, fixed, [...(once?.warnings ?? []), ...repeatWarnings(repeats), ...(terms?.warnings ?? [])], terms);
}

/**
 * The invoices that repeat another (engine/repeats.ts), where each value is priced on its own: two of them are two charges
 * when, value by value, they bill no more than was used. Usage is read per value only for a customer who has any.
 */
function repeatsByValue(input: DimensionAssuranceInput): Map<string, InvoiceRepeat[]> {
  const { dimension: { key, plans }, usage, submitted: _s, providerTotals, providerAfterBillingEnded: _a, invoices, ledgerDuplicates: _l, ...common } = input;
  const plan = Object.values(plans)[0]!;
  const { start, end } = createContext({ ...common, plan, usage: [] });
  const used = new Map<string, Map<string, Decimal>>();
  const usedOf = (value: string, customer: string) => {
    if (!used.has(value)) used.set(value, readLedger(createContext({ ...common, plan, usage: usage.filter((r) => ledgerDimension(r, key) === value) })).ledger);
    return D.max(used.get(value)!.get(customer) ?? 0, input.providerUnread?.[customer] ? 0 : providerTotals?.[value]?.[customer] ?? 0);
  };
  return findRepeats(invoicesInPeriod(invoices!, start, end), (customer, invs) => {
    const values = new Set(invs.flatMap((i) => i.lines.filter((l) => l.kind === 'usage').map((l) => l.dimension)));
    return [...values].every((value) => {
      if (value === undefined || !plans[value]) return false;
      const ctx = createContext({ ...common, plan: plans[value]!, usage: [] });
      const part = invs.map((i) => ({ ...i, lines: i.lines.filter((l) => l.kind === 'usage' && l.dimension === value) }));
      return fits(part, usedOf(value, customer), input.priceUnknown?.[customer] || ctx.apart.has(customer) ? null : (q) => ctx.price(customer, q), ctx.tol);
    });
  });
}

/** What the plans charge beside usage. A plan that leaves one out does not contradict the others: it may be set on one only. */
interface PlansFixed extends Pick<FixedCharges, 'minimum' | 'fee' | 'plan'> { minimumOfValue: Map<string, number> }
type Part = { value: string; report: AssuranceReport };

function fixedCharges(plans: DimensionAssuranceInput['dimension']['plans']): PlansFixed {
  const minimumOfValue = new Map(Object.entries(plans).map(([v, p]) => [v, minimumOf(p.model)]));
  const only = (amounts: number[]) => { const set = [...new Set(amounts.filter((x) => x !== 0))]; return set.length > 1 ? null : (set[0] ?? 0); };
  return {
    minimum: only([...minimumOfValue.values()]), fee: only(Object.values(plans).map((p) => minimumOf({ ...p.model, minimumCharge: p.model.baseFee ?? '0' }))),
    plan: [...new Set(Object.values(plans).map((p) => p.name))].join(', '), minimumOfValue,
  };
}

/** For each customer, what each value they used charges on the invoices, and what of it is on none. */
function chargesByValue(parts: Part[], fixed: PlansFixed): FixedCharges['values'] {
  const out: FixedCharges['values'] = new Map();
  for (const { value, report } of parts) {
    for (const c of report.customers) {
      const missing = report.discrepancies.filter((d) => d.customer === c.customer && d.cause === 'missing_invoice').reduce((s, d) => addMinor(s, d.impact.amountMinor ?? 0), 0);
      out.set(c.customer, [...(out.get(c.customer) ?? []), { minimum: fixed.minimumOfValue.get(value) ?? 0, invoiced: c.invoicedTotalMinor || null, missing }]);
    }
  }
  return out;
}

/**
 * Under a minimum charge, what a finding is worth is what it changes in the customer's total: usage that went unbilled
 * below the minimum is owed by nobody. Each part is priced without it, and a customer's findings are then taken one
 * after another, the surest first, from what was charged to what should have been. The invoice says whether the minimum
 * is due on every value's charges together or on each value's (checkMinimum); where it does not, both are worked out,
 * and where they differ the smaller is taken, as potential. By finding ID, those this changes; null when there are none.
 */
function amountsUnderMinimum(parts: Part[], fixed: PlansFixed, readings: Map<string, MinimumReading>): NonNullable<AssuranceInput['amountsInTotal']> | null {
  if (fixed.minimum === 0) return null;
  const CERTAINTY = { confirmed: 0, potential: 1, investigate: 2 };
  const out: NonNullable<AssuranceInput['amountsInTotal']> = {};
  type Charges = Map<string, number>;
  const sum = (x: Charges) => [...x.values()].reduce((s, v) => addMinor(s, v), 0);
  const each = (x: Charges) => [...x].reduce((s, [v, charge]) => addMinor(s, Math.max(charge, fixed.minimumOfValue.get(v) ?? 0)), 0);
  for (const customer of new Set(parts.flatMap((p) => p.report.customers.map((c) => c.customer)))) {
    const reading = readings.get(customer) ?? null;
    const together = (beside: number) => (x: Charges) => Math.max(addMinor(sum(x), beside), fixed.minimum ?? 0);
    const totals = reading === 'each' ? [each] : reading !== null ? [together(reading.beside)] : [...(fixed.minimum === null ? [] : [together(fixed.fee ?? 0)]), each];
    const findings = parts.flatMap(({ value, report }) => report.discrepancies.map((d) => ({ value, d })))
      .filter(({ d }) => d.customer === customer && d.impact.amountMinor !== null && d.cause !== 'missing_invoice' && d.cause !== 'duplicate_invoice')
      .sort((a, b) => CERTAINTY[a.d.confidence] - CERTAINTY[b.d.confidence]);
    let at: Charges = new Map(parts.flatMap(({ value, report }) => {
      const c = report.customers.find((x) => x.customer === customer);
      return c ? [[value, findings.filter((f) => f.value === value).reduce((s, f) => addMinor(s, -f.d.impact.amountMinor!), c.expectedChargeMinor)] as const] : [];
    }));
    for (const { value, d } of findings) {
      const alone = d.impact.amountMinor!;
      const next = new Map(at).set(value, addMinor(at.get(value) ?? 0, alone));
      const changes = totals.map((total) => addMinor(total(next), -total(at)));
      at = next;
      if (changes.every((x) => x === alone)) continue;
      const amountMinor = changes.reduce((least, x) => (Math.abs(x) < Math.abs(least) ? x : least));
      const unsure = changes.some((x) => x !== amountMinor) ? 'nothing read says whether the minimum is due on every value\'s charges together or on each value\'s, and the amount is the smaller of the two' : undefined;
      out[d.id] = {
        amountMinor, ...(unsure ? { unsure } : {}),
        note: `The plan's minimum charge covers ${amountMinor === 0 ? 'all' : 'part'} of this either way: ${amountMinor === 0 ? 'it changes nothing in the total' : 'the amount is what it changes in the total'}.`,
      };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** An event the records hold under one value (`from`) and that was sent with another (`to`). */
interface Moved { row: AppUsageRecord; from: string; to: string; sentAs: SentAs; sentFor: SentFor }

/**
 * Events sent with another value than the records hold. Each value is reconciled on its own, so the value that holds the
 * event sees no send, and the one it was sent with a send of an event it lacks: the first read as never sent, at its full
 * price, though the event was billed once (2026-12-16 review). They are found here, over every value, by identifier; and
 * where nothing at all was sent under it, by customer, quantity and time, as within one value (engine/events.ts).
 * A send no value counted is given to the value that holds its event: that is where its reason belongs.
 */
function sentElsewhere(input: DimensionAssuranceInput): { submitted: SubmittedEvent[] | undefined; moved: Moved[] } {
  const { submitted, dimension: { key, plans } } = input;
  const none = { submitted, moved: [] };
  if (!submitted || input.aggregation === 'last') return none;
  const { dimension: _d, usage, submitted: _s, providerTotals: _p, providerAfterBillingEnded: _a, invoices: _i, ledgerDuplicates: _l, ...common } = input;
  const ctx: EngineContext = createContext({ ...common, plan: Object.values(plans)[0]!, usage: [] });
  const unmapped = new Set(input.unmapped?.customers ?? []);
  const known = new Set<string>(); // every identifier the records hold, of any time
  const rows = new Map<string, AppUsageRecord[]>();
  for (const r of usage) {
    if (!r.id) continue;
    known.add(r.id);
    const t = r.timestamp === undefined ? null : ledgerTime(r.timestamp);
    if (r.billable !== false && r.count !== 0 && !unmapped.has(r.customer) && (t === null || (t >= ctx.start && t < ctx.end))) pushTo(rows, r.id, r);
  }
  const sentValue = (e: SubmittedEvent) => e.dimension?.trim() || NONE;
  const sends = new Map<string, SubmittedEvent[]>();
  const strays = new Map<string, SubmittedEvent[]>();
  for (const e of submitted) {
    if (e.status === 'adjustment') continue;
    if (known.has(e.id)) pushTo(sends, e.id, e);
    else if (e.status === 'counted') pushTo(strays, fieldKey(e.customer, e.quantity, parseTimestamp(e.timestamp)), e);
  }
  const late = input.rules?.lateEvents ?? 'not_counted';
  const given = new Map<SubmittedEvent, string>(); // sends that go to the value their event is recorded under
  const moved: Moved[] = [];
  const used = new Set<SubmittedEvent>();
  const move = (row: AppUsageRecord, from: string, event: SubmittedEvent, certain: boolean) => {
    const to = sentValue(event);
    const priced = plans[to] !== undefined;
    const say = (v: string) => (v === NONE ? `no ${key}` : `${key} "${v}"`);
    const other = row.customer !== event.customer;
    const dated = key === PRICE_SEGMENT_KEY;
    const title = (other ? `Event ${row.id} belongs to ${row.customer} but was billed to ${event.customer}${dated ? '' : `, with ${say(to)}`}`
      : dated ? `Event ${row.id} happened on ${row.timestamp} and was sent dated ${event.timestamp}, when another price was in force`
        : `Event ${row.id} has ${say(from)} in your records and was sent with ${say(to)}`)
      + (certain ? '' : `, under identifier ${event.id}`)
      + (event.status === 'late' ? ', after this period\'s invoice was finalized: it is on no invoice' : priced ? '' : ', which has no plan here');
    const back = other ? `${event.customer} was billed for event ${row.id}, which belongs to ${row.customer}`
      : dated ? `Event ${row.id} was billed at the price in force on ${event.timestamp}; it happened on ${row.timestamp}, when another was`
        : `Event ${row.id} was billed with ${say(to)}; your records have it with ${say(from)}`;
    used.add(event);
    moved.push({ row, from, to, sentAs: { event, title, certain, priced: priced || event.status === 'late' }, sentFor: { row, title: back, certain } });
  };
  for (const [id, of] of rows) {
    const values = new Set(of.map((r) => ledgerDimension(r, key)));
    if (values.size > 1) continue; // one identifier for several values: each value's own sends say which is which
    const [value] = values as unknown as [string];
    const all = sends.get(id) ?? [];
    const elsewhere = all.filter((e) => sentValue(e) !== value);
    if (all.some((e) => e.status === 'counted' && sentValue(e) === value)) continue;
    if (all.length === 0) {
      const r = of[0]!;
      // With no identifier in common at all, the run compares totals (engine/events.ts): nothing is paired here either.
      if (!r.timestamp || sends.size === 0) continue;
      const same = (strays.get(fieldKey(r.customer, r.quantity, ledgerTime(r.timestamp))) ?? []).filter((e) => !used.has(e));
      if (same.length > 0 && !same.some((e) => sentValue(e) === value)) move(r, value, same[0]!, false);
      continue;
    }
    if (elsewhere.length === 0) continue;
    const taken = elsewhere.filter((e) => e.status === 'counted' || (e.status === 'late' && late === 'counted_not_billed')).sort((a, b) => Number(b.status === 'counted') - Number(a.status === 'counted'));
    const event = taken.find((e) => of.some((r) => r.customer === e.customer)) ?? taken[0];
    if (event) move(of.find((r) => r.customer === event.customer) ?? of[0]!, value, event, true);
    else for (const e of elsewhere) given.set(e, value);
  }
  return given.size === 0 ? { ...none, moved } : { submitted: submitted.map((e) => (given.has(e) ? { ...e, dimension: given.get(e)! } : e)), moved };
}

/**
 * What an event sent with another value is owed: its price there less what it was billed at. Found as two findings, one
 * under each value; the one under the value the records hold takes the difference, and the other is left out. Where the
 * provider's count refuted one of them, the other stands as it is.
 */
function amountsOfMoved(parts: Part[], moved: Moved[], set: NonNullable<AssuranceInput['amountsInTotal']>, digits: number): { amounts: NonNullable<AssuranceInput['amountsInTotal']>; otherSide: Set<string> } {
  const amounts = { ...set };
  const otherSide = new Set<string>();
  const of = (value: string, id: string) => parts.find((p) => p.value === value)?.report.discrepancies.find((d) => d.cause === 'wrong_value' && d.evidence[0]?.ref === id);
  for (const { row, from, to, sentAs } of moved) {
    const here = of(from, row.id!);
    const there = of(to, row.id!);
    if (!here || !there) continue;
    const worth = (d: Discrepancy) => (d.impact.amountMinor === null ? null : set[d.id] ? set[d.id]!.amountMinor : d.impact.amountMinor);
    const [a, b] = [worth(here), worth(there)];
    const charged = b === null ? null : Math.abs(b);
    const unsure = set[here.id]?.unsure ?? set[there.id]?.unsure ?? (there.confidence === 'confirmed' ? undefined : `what was charged for it as "${to}" is not certain${there.notKnown ? ` (${missingWords(there.notKnown)})` : ''}`);
    amounts[here.id] = {
      amountMinor: a === null || b === null ? null : addMinor(a, b),
      ...(unsure === undefined ? {} : { unsure }),
      note: `${set[here.id] ? `${set[here.id]!.note} ` : ''}${charged === null ? 'What was charged for it is not known, so the difference is not either.' : `That is ${b! > 0 ? 'and' : 'less'} ${formatMinor(charged, digits)} charged for it as "${to}"${sentAs.certain ? '' : `, under identifier ${sentAs.event.id}`}: the event was billed once, at another price.`}`,
    };
    otherSide.add(there.id);
  }
  return { amounts, otherSide };
}

interface UnpricedUsage { value: string; discrepancies: Discrepancy[]; units: Decimal }

/**
 * What the run knows about a value that has no plan, per customer: the usage recorded in the period, and what the
 * provider counted, the invoices bill and the send log holds under that value. One finding a customer, to
 * investigate and not priced: there is no price to apply, and the config may simply be behind the billing provider,
 * so nothing here says the usage went unbilled. A value seen only outside the period (ledger rows and requests of
 * other periods) gives no finding.
 */
function unpricedUsage(input: DimensionAssuranceInput, value: string): UnpricedUsage {
  const { key, plans } = input.dimension;
  const { dimension: _d, usage, submitted, providerTotals, providerAfterBillingEnded: _a, invoices, ledgerDuplicates: _l, unmapped: _m, priceUnknown: _p, ...common } = input;
  // The first plan only gives the currency: nothing here is priced.
  const ctx = createContext({ ...common, plan: Object.values(plans)[0]!, scope: { key, value }, usage: usage.filter((r) => ledgerDimension(r, key) === value) });
  const { ledger, ledgerRows } = readLedger(ctx);
  const { fmt } = ctx;
  const counted = providerTotals?.[value] ?? {};
  // Usage lines of this period only, by the engine's rule (engine/invoices.ts): a line with its own period counts
  // when that period overlaps the run's, and a line without one when its invoice's does.
  const overlaps = (p: { start: string; end: string }) => {
    const s = parseTimestamp(p.start);
    const e = parseTimestamp(p.end);
    return s !== null && e !== null && s < ctx.end && e > ctx.start;
  };
  const lines = new Map<string, string[]>();
  for (const inv of invoices ?? []) {
    for (const l of inv.lines) if (l.kind === 'usage' && l.dimension === value && overlaps(l.period ?? inv.period)) lines.set(inv.customer, [...(lines.get(inv.customer) ?? []), `${inv.id}/${l.id}`]);
  }
  const sends = new Map<string, number>();
  for (const e of submitted ?? []) {
    const t = parseTimestamp(e.timestamp);
    if ((e.dimension?.trim() || NONE) === value && t !== null && t >= ctx.start && t < ctx.end) sends.set(e.customer, (sends.get(e.customer) ?? 0) + 1);
  }
  const rows = new Map<string, number>();
  for (const r of ledgerRows) rows.set(r.customer, (rows.get(r.customer) ?? 0) + (r.count ?? 1));
  const what = `${key} "${value}"`;
  const provider = input.providerSource ?? 'The provider';
  const priced = Object.keys(plans).sort();
  const customers = [...new Set([
    ...[...ledger].filter(([, u]) => !u.isZero()).map(([c]) => c),
    ...Object.entries(counted).filter(([, v]) => !new D(v).isZero()).map(([c]) => c),
    ...lines.keys(), ...sends.keys(),
  ])].sort();
  let units = new D(0);
  for (const c of customers) {
    const u = ledger.get(c) ?? new D(0);
    const p = counted[c] === undefined ? null : new D(counted[c]);
    const billedOn = lines.get(c) ?? [];
    const sent = sends.get(c) ?? 0;
    units = units.plus(u);
    const title = !u.isZero() ? `${c} has ${fmt(u)} units of ${what}, which has no plan in dimension.plans: not priced, and not compared with what was billed`
      : p && !p.isZero() ? `${provider} counted ${fmt(p)} units of ${what} for ${c}, which has no plan in dimension.plans: not priced or compared`
        : billedOn.length ? `${c} is invoiced for ${what}, which has no plan in dimension.plans: not compared`
          : `${sent} ${sent === 1 ? 'request' : 'requests'} sent for ${c} ${sent === 1 ? 'carries' : 'carry'} ${what}, which has no plan in dimension.plans: not priced or compared`;
    const evidence: Evidence[] = [
      ...(rows.has(c) ? [{ kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${rows.get(c)} ${rows.get(c) === 1 ? 'row' : 'rows'}, ${fmt(u)} units of ${what} in the period` }] : []),
      ...(sent ? [{ kind: 'submitted', ref: input.submittedSource ?? 'send log', detail: `${c}: ${sent} ${sent === 1 ? 'request' : 'requests'} with ${what}` }] : []),
      ...(p ? [{ kind: 'provider_total', ref: provider, detail: `${c}: ${fmt(p)} counted for ${what}` }] : []),
      ...(billedOn.length ? [{ kind: 'invoice', ref: billedOn.slice(0, 3).join(', '), detail: `${billedOn.length} usage ${billedOn.length === 1 ? 'line' : 'lines'} for ${what}` }] : []),
      { kind: 'model', ref: 'dimension.plans', detail: `no plan for ${what}; plans are set for ${priced.slice(0, 10).map((v) => `"${v}"`).join(', ')}${priced.length > 10 ? ', ...' : ''}` },
    ];
    ctx.drafts.push({
      category: 'unpriced_usage', confidence: 'investigate', customer: c, key: 'unpriced', cause: 'unpriced_value',
      title, expected: fmt(u), actual: p ? fmt(p) : 'unknown', measure: 'units', ...(u.isZero() ? {} : { units: u }), amountMinor: null,
      method: `Not priced: no plan is set for ${what}, so there is no price to apply. Add it to dimension.plans and run again.`,
      evidence,
    });
  }
  const { discrepancies } = priceFindings(ctx, nothingKnown, customers, new Map(), null, new Map(), new Set());
  return { value, discrepancies, units };
}

function mergeReports(parts: { value: string; report: AssuranceReport }[], input: DimensionAssuranceInput, unlabeled: string[], unpriced: UnpricedUsage[], fixed: PlansFixed, warnings: string[], terms?: { discrepancies: Discrepancy[]; notChecked: string[] }): AssuranceReport {
  const { key, plans } = input.dimension;
  const first = parts[0]?.report;
  const sum = (f: (r: AssuranceReport) => number) => parts.reduce((s, p) => addMinor(s, f(p.report)), 0);
  const dsum = (f: (r: AssuranceReport) => string | null) => parts.reduce((s, p) => s.plus(f(p.report) ?? '0'), new D(0)).toString();
  const discrepancies = [...parts.flatMap((p) => p.report.discrepancies), ...unpriced.flatMap((u) => u.discrepancies), ...(terms?.discrepancies ?? [])];
  const anyModel = Object.values(plans)[0]!.model;
  // A customer with usage under a value that has no plan is not checked in full: what an earlier run found for that value is
  // not looked at again, which is not the same as gone.
  const partlyChecked = [...new Set([...parts.flatMap((p) => p.report.partlyChecked ?? []), ...unpriced.flatMap((u) => u.discrepancies.map((d) => d.customer))])].sort();
  const notChecked = [...new Set([...parts.flatMap((p) => p.report.notChecked), ...(terms?.notChecked ?? [])].filter((n) => !n.startsWith('Plans per customer')))];
  notChecked.push(`Pricing by ${key}: each value's plan is applied on its own (allowances and tiers do not carry across values), and base fees are not compared per value.${fixed.minimum === 0 ? '' : ' A minimum charge is compared over the whole invoice, on all the charges together or on each value\'s, whichever the invoice follows.'}`);
  if (unlabeled.length) notChecked.push(`Invoice usage lines that name no ${key} (${unlabeled.slice(0, 5).join(', ')}${unlabeled.length > 5 ? ', ...' : ''}) are not compared.`);
  if (unpriced.length) {
    const total = unpriced.reduce((s, u) => s.plus(u.units), new D(0));
    const several = unpriced.length > 1;
    const left = total.isZero() ? `What was sent, counted or invoiced for ${several ? 'them' : 'it'} is` : `${total.toString()} ${input.unit?.trim() || 'units'} of usage are`;
    notChecked.push(`Usage with no plan: ${key} ${unpriced.slice(0, 5).map((u) => `"${u.value}"`).join(', ')}${unpriced.length > 5 ? ', ...' : ''} ${several ? 'have' : 'has'} no plan in dimension.plans. ${left} not priced or compared, and not in this report's totals; each customer has a finding to investigate.`);
  }
  return {
    version: 1,
    generatedAt: input.detectedAt,
    period: { ...input.period },
    plan: `by ${key}: ${parts.map((p) => `${p.value} → ${plans[p.value]!.name}`).join(', ')}`,
    currency: anyModel.currency,
    minorUnitDigits: digitsOf(anyModel),
    sources: first?.sources ?? { usage: input.usageSource ?? 'ledger' },
    summary: {
      customers: new Set(parts.flatMap((p) => p.report.customers.map((c) => c.customer))).size,
      ledgerRecords: sum((r) => r.summary.ledgerRecords),
      ledgerUnits: dsum((r) => r.summary.ledgerUnits),
      billedUnits: parts.some((p) => p.report.summary.billedUnits !== null) ? dsum((r) => r.summary.billedUnits) : null,
      ...findingTotals(discrepancies),
    },
    customers: parts.flatMap((p) => p.report.customers),
    discrepancies,
    groups: buildGroups(discrepancies),
    compared: [...new Set(parts.flatMap((p) => p.report.compared))],
    ...(input.unit ? { unit: input.unit } : {}),
    ...(partlyChecked.length ? { partlyChecked } : {}),
    noLongerDetected: [],
    newSincePrevious: [],
    warnings: [...warnings, ...parts.flatMap((p) => p.report.warnings.map((w) => `${key}=${p.value}: ${w}`))],
    notChecked,
  };
}
