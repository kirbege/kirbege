/**
 * Layer 2: what was sent, matched event by event to the ledger when the IDs allow it. Every finding here has a
 * cause (never sent, dropped by the provider's rules, sent twice, sent to the wrong customer…), and the units each
 * explains are recorded, so the totals layer only reports what nothing explains.
 *
 * matchEvents outlines the layer. Each ledger identifier is one case, and each case has its own function below:
 *   sentUnderAnotherId   no submission with this ID, but one with the same customer, quantity and time
 *   neverSent            no submission at all
 *   sharedIdentifier     several ledger events under one ID (the provider keeps one)
 *   wrongCustomer        counted, for somebody else
 *   notCounted           sent, and dropped or late
 *   countedForOwner      counted for the right customer: too often, or with another quantity
 * Which counted send is which ledger event is settled first, for all of them together (pairSends): by what each holds,
 * never by the order they come in.
 * and, once every ledger event is placed, wrongQuantities reads the quantities that differ together (one ratio for
 * nearly all of them is a unit, not many faults), and unknownToLedger reports the counted events the ledger does not have.
 */
import { providerName as providerWord } from '../labels.js';
import type { AppUsageRecord, AssuranceInput, Evidence, SentAs, SentFor, SubmittedEvent } from '../assurance.js';
import { parseTimestamp } from '../meter.js';
import { isoSeconds } from '../time.js';
import { ANSWER_UNSETTLED, claim, D, groupByCustomer, ledgerTime, proven, pushTo, unproven, usageProof, type Draft, type EngineContext } from './context.js';
import type { Decimal } from '../decimal.js';
import { usualUnit } from './totals.js';

const iso = isoSeconds;
/** "3h 20m", "45s": for wording only. */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.round(h / 24)} days`;
}

type LateMode = NonNullable<NonNullable<AssuranceInput['rules']>['lateEvents']>;

/** Where the send log's evidence stops, and what may still be on its way. */
interface SendLogWindow {
  /** The last arrival the log recorded, or null when it has no arrival times. */
  sendLogEnd: number | null;
  /** The slowest delivery in the log (at least an hour). */
  slowest: number;
  /** The last arrival, else the newest event, else (an empty log) nowhere. */
  evidenceEnd: number;
  /** Newer than everything in the log and younger than the slowest delivery: it may still arrive. */
  inFlight(t: number): boolean;
}

/** What the cases share while one run's events are matched. */
interface Matching {
  ctx: EngineContext;
  lateMode: LateMode;
  window: SendLogWindow;
  /** Submissions whose identifier is not in the ledger, by customer|quantity|time. */
  strays: Map<string, SubmittedEvent[]>;
  /** Strays already paired with a ledger event. */
  consumed: Set<SubmittedEvent>;
  /** Ledger IDs whose usage was counted at least once. */
  countedFor: Set<string>;
  /** Records units of (ledger − billed) that an event-level finding explains. */
  explain(customer: string, u: Decimal): void;
  /** Potential findings a provider total may confirm. */
  modelDropped: Map<string, Draft[]>;
  /** Late events the provider's total counts and its invoice does not: the invoice check confirms them. */
  lateNotInvoiced: Map<string, Draft[]>;
  /** Events missing from the send log and dated after its end: potential until the provider's count shows them missing. */
  afterLog: Map<string, Draft[]>;
  /**
   * Events missing from the send log inside the time it covers. Confirmed on the log's word; where the provider's
   * count or an invoice is read, it must show the shortfall too, or the gap is in the log and not in the billing.
   * With them, events the log holds with an answer that does not say whether they were counted (a 503): potential
   * until the count or the invoice shows them missing.
   */
  absentFromLog: Map<string, Draft[]>;
  /**
   * Sends the model reads as counted beyond the ledger: a repeat of an event, an event the ledger lacks, marks as
   * not billable or dates in the period before. "Counted" is a prediction from the send log, so where the provider's
   * count was read, it must show the excess too (engine/totals.ts).
   */
  modelExcess: Map<string, Draft[]>;
  /**
   * Findings read straight from the send log and the ledger side by side (another quantity, another customer, refused in
   * the provider's error report). Confirmed on that, unless what the provider counted says otherwise: a difference put
   * right since is in its count and not always in the log (engine/totals.ts).
   */
  sentWrong: Map<string, Draft[]>;
  /** How many ledger events had their quantity compared with the one sent, and those that differ: judged together. */
  quantities: { compared: number; /** Customers with an event sent with the quantity recorded. */ same: Set<string>; wrong: { r: AppUsageRecord; e: SubmittedEvent; q: Decimal; sent: Decimal; /** Whether this is the send of this event, and not of another under its identifier. */ sure: boolean }[] };
  /** Late events the provider bills on the next invoice: not lost, so not findings. */
  billedNext: number;
  /** Whether a customer the records name and one the send log names are known to be two, and not one under two IDs. */
  areTwo(recorded: string, sent: string): boolean;
  otherIds: Map<string, OtherId>;
}

/** Events sent in another quantity than recorded, in a way that a unit or a multiplier would give. */
export interface UnitsDiffer {
  /** Nearly all events at one ratio; otherwise too few events to show one, and it may be. */
  common: boolean;
  why: string;
  /** Customers whose events were sent as recorded: theirs are in one unit. */
  same: Set<string>;
}

/** A customer whose events were sent under a customer ID the records do not have: maybe the same customer, unmapped. */
export interface OtherId {
  /** Units sent under each of those IDs, for events of this customer's. */
  sentAs: Map<string, Decimal>;
  /** Their events sent so, and what the records hold for them. */
  events: number;
  units: Decimal;
  evidence: Evidence[];
}

/** customer|quantity|time: how an event is recognised when its identifier is not. */
export const fieldKey = (customer: string, quantity: string, t: number | null) => `${customer}|${new D(quantity).toString()}|${t}`;
const rowTime = (r: AppUsageRecord) => (r.timestamp ? ledgerTime(r.timestamp) : null);
const rowEv = (x: AppUsageRecord): Evidence => ({ kind: 'ledger', ref: x.id!, detail: `${x.customer}: ${x.quantity}${x.timestamp ? ` at ${x.timestamp}` : ''}` });
const sentEv = (e: SubmittedEvent): Evidence => ({ kind: 'submitted', ref: e.ref ?? e.id, detail: `${e.customer}: ${e.quantity} at ${e.timestamp} → ${e.status}: ${e.message}` });
const MODEL_PREDICTED: Evidence = { kind: 'model', ref: 'meter model', detail: 'outcome predicted by Kirbege\'s model of the provider\'s rules' };
/** The provider's answer, in words: "HTTP 503", or its own code for the error. */
const answer = (e: SubmittedEvent) => e.reason?.replace(/^stripe:/, '').replace(/^http:/, 'HTTP ').replace(/^send:failed$/, 'no answer') ?? e.status;
const statusWords = (e: SubmittedEvent) => `${e.status}${e.reason ? `: ${e.reason}` : ''}`;
const droppedCause = (e: SubmittedEvent) => `dropped:${e.status}${e.reason ? `:${e.reason}` : ''}`;

/**
 * Rows that repeat one another exactly (same ID, customer, quantity and time): an export that repeats rows or
 * distinct usage under an ID that repeats. Neither the ledger nor the provider's count can tell which.
 */
const identical = (rs: AppUsageRecord[]) => rs.length > 1 && rs.every((x) => x.customer === rs[0]!.customer && new D(x.quantity).equals(new D(rs[0]!.quantity)) && rowTime(x) === rowTime(rs[0]!));

/** Which send is which ledger event, for one identifier. */
interface Pairing {
  /** The send counted for each ledger event that has one. */
  sendOf: Map<AppUsageRecord, SubmittedEvent>;
  /** Sends beyond the ledger events there are: a repeat, or another customer's. */
  spare: SubmittedEvent[];
}

/**
 * Pairs the sends of one identifier with its ledger events. An identifier used once has one of each. Where an ID
 * generator repeated itself, what each send holds says which event it is: customer, quantity and time first, then less
 * and less. Taken in the order they come instead, a send of 7 read against an event of 5 looks like a wrong quantity.
 */
function pairSends(rows: AppUsageRecord[], sends: SubmittedEvent[]): Pairing {
  const sendOf = new Map<AppUsageRecord, SubmittedEvent>();
  let spare = sends;
  const customer = (r: AppUsageRecord, e: SubmittedEvent) => r.customer === e.customer;
  const quantity = (r: AppUsageRecord, e: SubmittedEvent) => new D(r.quantity).equals(new D(e.quantity));
  const time = (r: AppUsageRecord, e: SubmittedEvent) => rowTime(r) !== null && rowTime(r) === parseTimestamp(e.timestamp);
  const passes: ((r: AppUsageRecord, e: SubmittedEvent) => boolean)[] = [
    (r, e) => customer(r, e) && quantity(r, e) && time(r, e),
    (r, e) => customer(r, e) && quantity(r, e),
    (r, e) => customer(r, e) && time(r, e),
    customer,
  ];
  for (const same of passes) {
    const left: SubmittedEvent[] = [];
    for (const e of spare) {
      const r = rows.find((x) => !sendOf.has(x) && same(x, e));
      if (r) sendOf.set(r, e); else left.push(e);
    }
    spare = left;
  }
  return { sendOf, spare };
}

/** The event of these that a send for another customer is most likely of: by quantity and time, then by quantity. */
const likeliest = (rows: AppUsageRecord[], e: SubmittedEvent): AppUsageRecord | undefined => {
  const quantity = rows.filter((r) => new D(r.quantity).equals(new D(e.quantity)));
  return quantity.find((r) => rowTime(r) === parseTimestamp(e.timestamp)) ?? quantity[0] ?? rows[0];
};

export function matchEvents(ctx: EngineContext, ledgerRows: AppUsageRecord[]) {
  const { input, aggregation, warnings, notChecked } = ctx;
  const explained = new Map<string, Decimal>(); // units of (ledger − billed) explained per customer, by event-level findings
  const lateMode: LateMode = input.rules?.lateEvents ?? 'not_counted';
  const otherIds = new Map<string, OtherId>();
  const totalsOnly = { sentAsRecorded: new Set<string>(), otherIds, unitsDiffer: null as UnitsDiffer | null, resets: new Map<string, TotalReset[]>(), grown: new Map<string, GrownResend[]>(), explained, modelTotals: new Map<string, Decimal>(), modelDropped: new Map<string, Draft[]>(), lateNotInvoiced: new Map<string, Draft[]>(), afterLog: new Map<string, Draft[]>(), absentFromLog: new Map<string, Draft[]>(), modelExcess: new Map<string, Draft[]>(), sentWrong: new Map<string, Draft[]>(), eventLevel: false };
  if (!input.submitted) return totalsOnly;

  const usageEvents = input.submitted.filter((e) => e.status !== 'adjustment');
  const modelTotals = modelTotalsOf(ctx, usageEvents, lateMode);

  // Read from the send log alone, so it is there to explain a difference in totals when no ledger ID matches.
  if (aggregation === 'sum') totalsOnly.grown = grownResendsOf(ctx, usageEvents, lateMode);
  const withId = ledgerRows.filter((r) => r.id !== undefined);
  const sentIds = new Set(usageEvents.map((e) => e.id));
  const matched = withId.filter((r) => sentIds.has(r.id!) || input.sentAs?.has(r.id!)).length + usageEvents.filter((e) => input.sentFor?.has(e)).length;
  if (aggregation === 'last') {
    notChecked.push('Event-by-event matching (the meter keeps only the last value, so totals are compared instead).');
    return { ...totalsOnly, modelTotals, resets: resetsOf(usageEvents, lateMode) };
  }
  // Every event went out with no identifier (the recording names such an event "auto:…"; the provider makes its own):
  // there is nothing for a ledger ID to match, and asking for the ledger's "id" column would send the reader the wrong way.
  const sentWithoutIds = usageEvents.length > 0 && usageEvents.every((e) => e.id.startsWith('auto:'));
  const noIdentifierSent = `The usage events were sent to ${providerWord(input.rules?.provider)} without an identifier, so they could not be matched one by one; only totals were compared. Without an identifier a repeated send can be counted twice: send one with each event, and export it as the ledger's "id" column.`;
  if (withId.length === 0 && matched === 0) {
    warnings.push(sentWithoutIds ? noIdentifierSent : 'The ledger has no event IDs, so events could not be matched one by one; only totals were compared. Export the identifier your app sends to the provider as an "id" column.');
    return { ...totalsOnly, modelTotals };
  }
  if (matched === 0 && usageEvents.length > 0) {
    warnings.push(sentWithoutIds ? noIdentifierSent : 'No ledger ID matches an identifier sent to the provider, so events could not be matched one by one; only totals were compared. Is the ledger "id" the same value your app sends as the provider identifier?');
    return { ...totalsOnly, modelTotals };
  }
  if (withId.length < ledgerRows.length) warnings.push(`${ledgerRows.length - withId.length} ledger rows have no ID and are compared only through totals.`);

  const byId = new Map<string, SubmittedEvent[]>();
  for (const e of usageEvents) pushTo(byId, e.id, e);
  // Several ledger events can share one identifier: an ID generator that repeats itself. The provider keeps
  // one of them per identifier and drops the rest as duplicates.
  const groups = new Map<string, AppUsageRecord[]>();
  // (A caller can pass one row object twice: sends are paired with rows by object, so the second is a row of its own.)
  const taken = new Set<AppUsageRecord>();
  for (const r of withId) {
    pushTo(groups, r.id!, taken.has(r) ? { ...r } : r);
    taken.add(r);
  }
  // A ledger event with no submission of its own may have been sent under another identifier (a retry that made a
  // new one): those submissions are found by customer, quantity and time.
  const strays = new Map<string, SubmittedEvent[]>();
  for (const e of usageEvents) {
    if (!groups.has(e.id)) pushTo(strays, fieldKey(e.customer, e.quantity, parseTimestamp(e.timestamp)), e);
  }
  const m: Matching = {
    ctx, lateMode, window: sendLogWindow(ctx, usageEvents), strays, consumed: new Set(), countedFor: new Set(),
    explain: (customer, u) => explained.set(customer, (explained.get(customer) ?? new D(0)).plus(u)),
    modelDropped: totalsOnly.modelDropped, lateNotInvoiced: totalsOnly.lateNotInvoiced, afterLog: totalsOnly.afterLog, absentFromLog: totalsOnly.absentFromLog, modelExcess: totalsOnly.modelExcess, sentWrong: totalsOnly.sentWrong, quantities: { compared: 0, same: new Set(), wrong: [] }, billedNext: 0,
    areTwo: twoCustomers(ctx, ledgerRows, usageEvents), otherIds,
  };
  warnAboutEventsAfterTheLog(m, withId, sentIds);

  for (const rows of groups.values()) {
    const r = rows[0]!;
    const subs = byId.get(r.id!) ?? [];
    const counted = subs.filter((e) => e.status === 'counted');
    const elsewhere = input.sentAs?.get(r.id!);
    if (elsewhere && counted.length === 0) {
      sentWithAnotherValue(m, repeatedOnce(m, rows), elsewhere);
      continue;
    }
    if (subs.length === 0) {
      if (!sentUnderAnotherId(m, rows, [])) neverSent(m, rows);
      continue;
    }
    if (counted.length === 0) {
      if (sentUnderAnotherId(m, rows, subs)) continue;
      // The provider would have kept the first: that event is the one the reason is given for, the rest share its ID.
      // A send taken late is the one it kept, so its reason is the event's (a refused one first said "rejected", 2026-12-18).
      const kept = subs.find((e) => e.status === 'late') ?? subs[0]!;
      const one = [...pairSends(rows, [kept]).sendOf.keys()][0] ?? r;
      if (rows.length > 1) sharedIdentifier(m, rows, rows.filter((x) => x !== one), subs);
      notCounted(m, one, [kept, ...subs.filter((e) => e !== kept)]);
      continue;
    }
    m.countedFor.add(r.id!);
    const { sendOf, spare } = pairSends(rows, counted);
    // Counted for a customer with no event under this ID: somebody else's, billed to them. Each stands for one of the
    // events no send was counted for, as long as there is one.
    const uncounted = rows.filter((x) => !sendOf.has(x));
    const strangers = spare.filter((e) => !rows.some((x) => x.customer === e.customer));
    const misbilled = strangers.map((e) => {
      const of = likeliest(uncounted, e);
      if (of) uncounted.splice(uncounted.indexOf(of), 1);
      return { e, of };
    });
    if (uncounted.length > 0) sharedIdentifier(m, rows, uncounted, subs);
    for (const { e, of } of misbilled) wrongCustomer(m, of ?? likeliest(rows, e)!, e, of !== undefined, rows.length);
    for (const c of new Set(rows.map((x) => x.customer))) {
      const own = rows.filter((x) => x.customer === c);
      const right = counted.filter((e) => e.customer === c);
      if (right.length > 0) countedForOwner(m, own, right, sendOf, spare.filter((e) => e.customer === c), rows.length);
    }
  }
  const unitsDiffer = wrongQuantities(m);
  // Events the ledger holds but marks as not billable (a failed job, internal traffic): billing one is a finding of its
  // own, not usage "missing from your records".
  const nonBillable = new Map<string, AppUsageRecord>();
  for (const r of input.usage) if (r.billable === false && r.id && !groups.has(r.id) && !nonBillable.has(r.id)) nonBillable.set(r.id, r);
  unknownToLedger(m, usageEvents, withId, groups, nonBillable);

  if (m.billedNext > 0) {
    const n = m.billedNext;
    notChecked.push(`${n} ${n === 1 ? 'event' : 'events'} reached ${providerWord(input.rules?.provider)} after this period's invoice: it bills ${n === 1 ? 'it' : 'them'} on the next invoice, so ${n === 1 ? 'it is' : 'they are'} not reported as lost. Check the next invoice.`);
  }
  return { otherIds, unitsDiffer, sentAsRecorded: m.quantities.same, resets: totalsOnly.resets, grown: new Map<string, GrownResend[]>(), explained, modelTotals, modelDropped: m.modelDropped, lateNotInvoiced: m.lateNotInvoiced, afterLog: m.afterLog, absentFromLog: m.absentFromLog, modelExcess: m.modelExcess, sentWrong: m.sentWrong, eventLevel: true };
}

/** What was counted for a customer under this ID, or invoiced where no count names them; undefined when neither does. */
function billedUnder(input: EngineContext['input'], customer: string): Decimal | undefined {
  const counted = input.providerTotals?.[customer];
  if (counted !== undefined) return new D(counted);
  const invoices = (input.invoices ?? []).filter((i) => i.customer === customer);
  if (invoices.length === 0) return undefined;
  return invoices.flatMap((i) => i.lines).reduce((t, l) => (l.kind === 'usage' ? t.plus(l.quantity ?? 0) : t), new D(0));
}

/**
 * Two IDs on one event are two customers where the records have rows for the customer it was sent for, or the send log has
 * other sends for the customer the records give it to, or that customer's count (or invoice) lacks what was sent under
 * other IDs. Otherwise the records and the provider may simply name one customer in two ways ("acct_42", "cus_A"), and
 * every event would read as billed to the wrong one. A customer map says which names are the same, so with one, two names
 * are two.
 */
function twoCustomers(ctx: EngineContext, ledgerRows: AppUsageRecord[], usageEvents: SubmittedEvent[]): Matching['areTwo'] {
  const { input, rowUnits, tol } = ctx;
  if (input.customersMapped) return () => true;
  const recorded = new Set([...(input.customersInRecords ?? []), ...input.usage.map((r) => r.customer)]);
  const sent = new Set([...(input.customersSent ?? []), ...usageEvents.map((e) => e.customer)]);
  const sentIds = new Set(usageEvents.map((e) => e.id));
  const held = new Map<string, Decimal>(); // what a count would hold if what was sent under another ID is not in it
  for (const r of ledgerRows) if (!sent.has(r.customer) && !(r.id !== undefined && sentIds.has(r.id))) held.set(r.customer, (held.get(r.customer) ?? new D(0)).plus(rowUnits(r)));
  return (owner, to) => recorded.has(to) || sent.has(owner) || (billedUnder(input, owner)?.lessThanOrEqualTo((held.get(owner) ?? new D(0)).plus(tol)) ?? false);
}

/** Notes an event sent under an ID that may be its customer's own: nothing about it is claimed (reportOtherIds). */
function underOtherId(m: Matching, r: AppUsageRecord, e: SubmittedEvent, own: Decimal | null, sent: Decimal): void {
  const x = m.otherIds.get(r.customer) ?? { sentAs: new Map<string, Decimal>(), events: 0, units: new D(0), evidence: [] as Evidence[] };
  x.sentAs.set(e.customer, (x.sentAs.get(e.customer) ?? new D(0)).plus(sent));
  if (own) {
    x.events++;
    x.units = x.units.plus(own);
    if (x.evidence.length < 6) x.evidence.push(rowEv(r), sentEv(e));
  }
  m.otherIds.set(r.customer, x);
}

/**
 * One finding for each customer whose events were sent under an ID the records do not have, to investigate. Their usage is
 * then compared with nothing, on either side: what was counted is under the other ID. Where the count, or the invoice, is
 * under the records' own, it is what they are compared with, and only the send log names them otherwise.
 */
export function reportOtherIds(ctx: EngineContext, otherIds: Map<string, OtherId>, explained: Map<string, Decimal>): void {
  const { drafts, warnings, fmt, input, underOtherId } = ctx;
  let answered = 0;
  for (const [c, x] of otherIds) {
    if (billedUnder(input, c)) { answered++; continue; }
    underOtherId.add(c);
    explained.set(c, (explained.get(c) ?? new D(0)).plus(x.units));
    for (const [id, u] of x.sentAs) explained.set(id, (explained.get(id) ?? new D(0)).minus(u));
    if (x.events === 0) continue;
    const ids = [...x.sentAs.keys()].sort();
    const many = ids.length > 1;
    drafts.push({
      category: 'unmapped_customer', confidence: 'investigate', customer: c, key: 'other-id',
      cause: 'other_customer_id',
      title: `${x.events} ${x.events === 1 ? 'event' : 'events'} of ${c} (${fmt(x.units)} units) ${x.events === 1 ? 'was' : 'were'} sent for ${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ` and ${ids.length - 3} more` : ''}, ${many ? 'customers' : 'a customer'} your records do not have: ${many ? 'they' : 'it'} may be ${c} under another ID, or this usage went to the wrong customer`,
      expected: fmt(x.units), actual: `${fmt([...x.sentAs.values()].reduce((t, u) => t.plus(u), new D(0)))} under another ID`, measure: 'units', amountMinor: null,
      method: 'Not priced: nothing read says whether these two IDs are one customer. Map your customer IDs to the provider\'s and run again.',
      evidence: [...x.evidence, { kind: 'model', ref: 'customer IDs', detail: `nothing in the send log was sent for ${c}, your records have no row for ${ids.slice(0, 3).join(', ')}, the provider's count and invoices do not name them either, and no customer map was given` }],
    });
  }
  if (answered > 0) warnings.push(`The send log names ${answered} ${answered === 1 ? 'customer' : 'customers'} by an ID your records do not have, and what was counted or invoiced is under yours: their totals are compared, their events are not, one by one. A customer map would match them.`);
  // What the log alone says of them is not tested by a count that is under another ID.
  if (input.providerTotals && underOtherId.size > 0) {
    for (const d of drafts) {
      if (!proven(d) || !underOtherId.has(d.customer)) continue;
      unproven(d);
      d.evidence.push({ kind: 'provider_total', ref: input.providerSource ?? 'provider', detail: `potential, not confirmed: the provider's count for ${d.customer} may be under another ID (${[...otherIds.get(d.customer)!.sentAs.keys()].slice(0, 3).join(', ')}), so it does not show this` });
    }
  }
}

/** Whether the provider counts an event sent to it, by the model's reading of its rules. */
const countedBy = (lateMode: LateMode) => (e: { status: string }) => e.status === 'counted' || (e.status === 'late' && lateMode !== 'not_counted');

/** A value sent to a meter that keeps the last one, lower than the value sent before it. */
export interface TotalReset { at: string; from: Decimal; to: Decimal }

/**
 * Where a running total fell from one counted event to the next, per customer. A meter that keeps the last value
 * bills the value after the fall; what was counted before it is on no bill. An application that starts its count
 * again before the provider's billing period ends does this.
 */
function resetsOf(usageEvents: SubmittedEvent[], lateMode: LateMode): Map<string, TotalReset[]> {
  const inTotal = countedBy(lateMode);
  const byCustomer = new Map<string, { t: number; e: SubmittedEvent }[]>();
  for (const e of usageEvents) if (inTotal(e)) pushTo(byCustomer, e.customer, { t: parseTimestamp(e.timestamp) ?? 0, e });
  const resets = new Map<string, TotalReset[]>();
  for (const [c, list] of byCustomer) {
    list.sort((a, b) => a.t - b.t); // stable: events at the same instant keep the order they were sent in
    for (let i = 1; i < list.length; i += 1) {
      const from = new D(list[i - 1]!.e.quantity);
      const to = new D(list[i]!.e.quantity);
      if (to.lessThan(from)) pushTo(resets, c, { at: list[i]!.e.timestamp, from, to });
    }
  }
  return resets;
}

/** A send that repeated an identifier the provider had already counted, carrying more units than the counted one. */
export interface GrownResend { id: string; counted: Decimal; resent: Decimal; at: string; ref: string }

/**
 * Sends the provider did not count because their identifier was already used, although they carried more than the
 * event it had counted: per customer, the largest such send for each identifier. A provider keeps the first event
 * under an identifier whatever a later one holds, so an application that sends a difference again after it has grown
 * (the first send was never confirmed to it) loses the growth. Identifiers the provider made up are left out.
 */
function grownResendsOf(ctx: EngineContext, usageEvents: SubmittedEvent[], lateMode: LateMode): Map<string, GrownResend[]> {
  const inTotal = countedBy(lateMode);
  const first = new Map<string, SubmittedEvent>();
  for (const e of usageEvents) if (inTotal(e) && !e.id.startsWith('auto:') && !first.has(e.id)) first.set(e.id, e);
  const largest = new Map<string, SubmittedEvent>();
  for (const e of usageEvents) {
    const counted = first.get(e.id);
    if (!counted || e === counted || e.customer !== counted.customer || inTotal(e)) continue;
    if (e.status !== 'duplicate' && !(e.status === 'rejected' && e.refusedOnSend)) continue;
    const q = ctx.units(e.quantity);
    if (!q.greaterThan(ctx.units(counted.quantity))) continue;
    const prev = largest.get(e.id);
    if (!prev || q.greaterThan(ctx.units(prev.quantity))) largest.set(e.id, e);
  }
  const out = new Map<string, GrownResend[]>();
  for (const [id, e] of largest) pushTo(out, e.customer, { id, counted: ctx.units(first.get(id)!.quantity), resent: ctx.units(e.quantity), at: e.timestamp, ref: e.reportedBy ?? e.ref ?? id });
  return out;
}

/** The model's view of layer 3: what the provider would count from what was sent. */
function modelTotalsOf(ctx: EngineContext, usageEvents: SubmittedEvent[], lateMode: LateMode): Map<string, Decimal> {
  const inTotal = countedBy(lateMode);
  const totals = new Map<string, Decimal>();
  if (ctx.aggregation === 'last') {
    const last = new Map<string, { t: number; q: Decimal }>();
    for (const e of usageEvents) {
      if (!inTotal(e)) continue;
      const t = parseTimestamp(e.timestamp) ?? 0;
      const prev = last.get(e.customer);
      if (!prev || t >= prev.t) last.set(e.customer, { t, q: new D(e.quantity) });
    }
    for (const [c, v] of last) totals.set(c, v.q);
    return totals;
  }
  for (const e of usageEvents) if (inTotal(e)) totals.set(e.customer, (totals.get(e.customer) ?? new D(0)).plus(ctx.units(e.quantity)));
  return totals;
}

/**
 * When the send log ends, and the slowest delivery in it: an event newer than the log's end and younger (at this
 * run) than the slowest delivery may still be on its way, so it is not called "never sent".
 */
function sendLogWindow(ctx: EngineContext, usageEvents: SubmittedEvent[]): SendLogWindow {
  const { input } = ctx;
  const arrivals = input.submitted!.filter((e) => !e.arrivalAssumed && e.receivedAt).map((e) => ({ at: parseTimestamp(e.receivedAt!), t: parseTimestamp(e.timestamp) }));
  // Loops, not Math.max(...list): spreading hundreds of thousands of arguments overflows the stack.
  const sendLogEnd = arrivals.reduce<number | null>((m, a) => (a.at !== null && (m === null || a.at > m) ? a.at : m), null);
  const slowest = arrivals.reduce((m, a) => (a.at !== null && a.t !== null && a.at - a.t > m ? a.at - a.t : m), 3_600_000);
  const now = parseTimestamp(input.detectedAt) ?? Date.now();
  const logTimes = usageEvents.map((e) => parseTimestamp(e.timestamp)).filter((t): t is number => t !== null);
  return {
    sendLogEnd, slowest,
    evidenceEnd: sendLogEnd ?? logTimes.reduce((m, t) => Math.max(m, t), Number.NEGATIVE_INFINITY),
    inFlight: (t) => sendLogEnd !== null && t > sendLogEnd && now - t <= slowest,
  };
}

function warnAboutEventsAfterTheLog(m: Matching, withId: AppUsageRecord[], sentIds: Set<string>): void {
  const { sendLogEnd, inFlight } = m.window;
  if (sendLogEnd === null) return;
  const after = withId.filter((r) => { const t = rowTime(r); return t !== null && t > sendLogEnd && !inFlight(t) && !sentIds.has(r.id!); });
  if (after.length > 0) m.ctx.warnings.push(`The send log ends at ${iso(sendLogEnd)}, but the ledger has ${after.length} later event${after.length === 1 ? '' : 's'} that ${after.length === 1 ? 'is' : 'are'} not in it. They are potential, not confirmed, unless what the provider counted shows them missing. If the send log was copied before the ledger, copy both at the same time; if not, sending stopped at ${iso(sendLogEnd)}.`);
}

/**
 * No submission under this identifier was counted (`own`: what became of those there are), but one carries the same
 * customer, quantity and time: sent, under another identifier. Not a loss when it was counted; never called "never
 * sent". False when there is no such submission.
 */
function sentUnderAnotherId(m: Matching, rows: AppUsageRecord[], own: SubmittedEvent[]): boolean {
  const { drafts, units, fmt } = m.ctx;
  const r = rows[0]!;
  if ((rows.length !== 1 && !identical(rows)) || !r.timestamp) return false;
  // One that arrived late was taken, and has a finding of its own (notCounted).
  if (own.some((e) => countedBy(m.lateMode)(e))) return false;
  const twins = (m.strays.get(fieldKey(r.customer, r.quantity, ledgerTime(r.timestamp))) ?? []).filter((e) => !m.consumed.has(e));
  const twin = twins.find((e) => e.status === 'counted') ?? (own.length === 0 ? twins[0] : undefined);
  if (!twin) return false;
  m.consumed.add(twin);
  repeatedOnce(m, rows);
  const q = units(r.quantity);
  const twinEv: Evidence = { kind: 'submitted', ref: twin.ref ?? twin.id, detail: `${twin.customer}: ${twin.quantity} at ${twin.timestamp}, identifier ${twin.id} → ${twin.status}: ${twin.message}` };
  if (twin.status === 'counted') {
    m.countedFor.add(r.id!);
    drafts.push({
      category: 'identifier_mismatch', confidence: 'investigate', customer: r.customer, key: r.id!,
      cause: 'identifier_mismatch',
      title: own.length === 0
        ? `Event ${r.id} was sent under identifier ${twin.id} instead (same customer, quantity and time); it was billed, but retries made with a new identifier can bill it twice`
        : `Event ${r.id} was not accepted (${answer(own[0]!)}) and was sent again under identifier ${twin.id} (same customer, quantity and time); it was billed, but retries made with a new identifier can bill it twice`,
      expected: fmt(q), actual: fmt(units(twin.quantity)), measure: 'units', units: new D(0),
      evidence: [rowEv(r), ...own.map(sentEv), twinEv],
    });
    return true;
  }
  const d: Draft = {
    category: 'missing_usage', confidence: 'potential', customer: r.customer, key: r.id!,
    cause: droppedCause(twin),
    title: `Event ${r.id} was sent under identifier ${twin.id} and the provider would not count it (${statusWords(twin)})`,
    expected: fmt(q), actual: '0', measure: 'units', units: q, times: [rowTime(r)],
    evidence: [rowEv(r), twinEv, MODEL_PREDICTED],
  };
  drafts.push(d);
  pushTo(m.modelDropped, r.customer, d);
  m.explain(r.customer, q);
  return true;
}

/**
 * The event that rows repeating one another exactly stand for. The others may be the export repeating the row, or distinct
 * usage under one ID: potential, whatever became of the one. (Rows that differ come back as they are.)
 */
function repeatedOnce(m: Matching, rows: AppUsageRecord[], either = ''): AppUsageRecord[] {
  if (!identical(rows)) return rows;
  const { drafts, units, fmt } = m.ctx;
  const r = rows[0]!;
  const rest = rows.slice(1);
  const extra = rest.reduce((t, x) => t.plus(units(x.quantity)), new D(0));
  drafts.push({
    category: 'missing_usage', confidence: 'potential', customer: r.customer, key: `${r.id}:repeated`,
    cause: 'ledger_duplicate',
    title: `${rest.length} more ${rest.length === 1 ? 'row repeats' : 'rows repeat'} event ${r.id} exactly (same quantity and time) and ${rest.length === 1 ? 'was' : 'were'} not sent${either}: repeated export rows, or distinct usage under one ID`,
    expected: fmt(extra), actual: '0', measure: 'units', units: extra, times: rest.map(rowTime),
    evidence: rest.map(rowEv),
  });
  m.explain(r.customer, extra);
  return [r];
}

/**
 * Where one run holds one value of the field that prices usage: an event of its records that went out with another
 * value (dimensions.ts finds them). Here it was not billed; there it was, at that value's price, and the two are put
 * together as one finding once both are priced. Never "never sent": sent again, it would be billed twice.
 */
function sentWithAnotherValue(m: Matching, rows: AppUsageRecord[], { event: e, title, certain, priced }: SentAs): void {
  const { drafts, units, fmt } = m.ctx;
  const r = likeliest(rows, e)!;
  if (rows.length > 1) sharedIdentifier(m, rows, rows.filter((x) => x !== r), [e]);
  const q = units(r.quantity);
  const other = r.customer !== e.customer;
  if (other && !m.areTwo(r.customer, e.customer)) { underOtherId(m, r, e, q, new D(0)); return; }
  const d: Draft = {
    category: other ? 'customer_attribution' : 'pricing', ...(other ? { shows: ['customer' as const] } : {}), ...(priced ? claim(certain ? 'usage_under' : null) : { confidence: 'investigate' as const }), customer: r.customer,
    key: other ? `${r.id}:${e.ref ?? ''}:from` : `${r.id}:value`,
    cause: other ? 'wrong_customer' : 'wrong_value',
    title, expected: fmt(q), actual: '0', measure: 'units', units: q, times: [rowTime(r)],
    // (Not priced, it is to investigate, and the evidence says so: "potential" there read as a second confidence, 2026-12-18.)
    evidence: [rowEv(r), sentEv(e), ...(certain ? [] : [priced ? SAME_BUT_FOR_THE_ID : { ...SAME_BUT_FOR_THE_ID, detail: SAME_BUT_FOR_THE_ID.detail.replace(/^potential/, 'to investigate') }])],
  };
  drafts.push(d);
  pushTo(m.sentWrong, r.customer, d);
  m.explain(r.customer, q);
}

const SAME_BUT_FOR_THE_ID: Evidence = { kind: 'model', ref: 'identifier', detail: 'potential, not confirmed: the send has the customer, quantity and time of this event, and another identifier' };

/** The other side: a send counted here, with this value, of an event the records hold under another one. */
function sentForAnotherValue(m: Matching, e: SubmittedEvent, { row: r, title, certain }: SentFor): void {
  const { drafts, units, fmt } = m.ctx;
  const q = units(e.quantity);
  const other = r.customer !== e.customer;
  if (other && !m.areTwo(r.customer, e.customer)) { underOtherId(m, r, e, null, q); return; }
  m.explain(e.customer, q.neg());
  if (e.status === 'late') return; // counted, and on no invoice: there is nothing here to take back
  const d: Draft = {
    category: other ? 'customer_attribution' : 'pricing', ...(other ? { shows: ['customer' as const] } : {}), ...claim(certain ? 'usage_over' : null), customer: e.customer,
    key: other ? `${r.id}:${e.ref ?? ''}:to` : `${r.id}:value`,
    cause: other ? 'wrong_customer' : 'wrong_value',
    title, expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
    evidence: [rowEv(r), sentEv(e), ...(certain ? [] : [SAME_BUT_FOR_THE_ID])],
  };
  drafts.push(d);
  pushTo(m.sentWrong, e.customer, d);
}

/** Nothing was sent for this identifier: still on its way, potential (after the log's end, undated, repeated rows) or confirmed. */
function neverSent(m: Matching, rows: AppUsageRecord[]): void {
  const { drafts, units, fmt } = m.ctx;
  const { sendLogEnd, slowest, evidenceEnd, inFlight } = m.window;
  const r = rows[0]!;
  for (const [cust, rs] of groupByCustomer(rows)) {
    const u = rs.reduce((t, x) => t.plus(units(x.quantity)), new D(0));
    const t = rowTime(r);
    if (t !== null && inFlight(t)) {
      // Newer than everything in the send log, and younger than the slowest delivery seen: it may still be
      // on its way. Never a confirmed loss.
      drafts.push({
        category: 'delayed_usage', confidence: 'potential', customer: cust, key: r.id!,
        cause: 'not_yet_sent',
        title: `Event ${r.id} is not in the send log yet: it happened after the log's last event (${iso(sendLogEnd!)})`,
        expected: fmt(u), actual: '0', measure: 'units', units: u, times: rs.map(rowTime),
        evidence: [...rs.map(rowEv), { kind: 'submitted', ref: r.id!, detail: `the send log ends at ${iso(sendLogEnd!)}; events take up to ${duration(slowest)} to arrive` }],
      });
      m.explain(cust, u);
      continue;
    }
    const pastLog = t !== null && t > evidenceEnd;
    // An undated event may belong to another period, which this send log does not cover: not proof.
    const undated = !r.timestamp;
    // Exact repeats: one of them is certainly unsent; the others may be the export repeating the row.
    const repeats = identical(rs) ? rs.length - 1 : 0;
    const one = repeats ? units(rs[0]!.quantity) : u;
    if (repeats) repeatedOnce(m, rs, ' either');
    const d: Draft = {
      category: 'missing_usage', ...claim(pastLog || undated ? null : usageProof(one)), customer: cust, key: r.id!,
      cause: 'never_sent',
      title: rows.length === 1 || repeats ? `Event ${r.id} was never sent to the provider` : `${rs.length} events with identifier ${r.id} were never sent to the provider`,
      expected: fmt(one), actual: '0', measure: 'units', units: one, times: rs.map(rowTime),
      evidence: [...rs.map(rowEv), pastLog
        ? { kind: 'submitted', ref: r.id!, detail: Number.isFinite(evidenceEnd) ? `not in the send log, which ends at ${iso(evidenceEnd)}, before this event` : 'not in the send log, which is empty' }
        : { kind: 'submitted', ref: r.id!, detail: 'no request with this identifier was sent' }],
    };
    drafts.push(d);
    if (pastLog) pushTo(m.afterLog, cust, d);
    else if (!undated) pushTo(m.absentFromLog, cust, d);
    m.explain(cust, one);
  }
}

/**
 * Several ledger events share the identifier, and these are the ones no counted send stands for: dropped as
 * duplicates. (Each send counted, the later ones after the dedupe window, covers one event.)
 */
function sharedIdentifier(m: Matching, rows: AppUsageRecord[], lost: AppUsageRecord[], subs: SubmittedEvent[]): void {
  const { drafts, units, fmt } = m.ctx;
  const r = rows[0]!;
  const kept = rows.length - lost.length;
  const repeatedRows = identical(rows);
  const total = (rs: AppUsageRecord[]) => rs.reduce((t, x) => t.plus(units(x.quantity)), new D(0));
  for (const [cust, rs] of groupByCustomer(lost)) {
    // A lost row that repeats another exactly may be the export's doing, even among events that differ.
    const repeats = repeatedRows ? [] : rs.filter((x) => rows.some((y) => y !== x && identical([x, y]) && (!rs.includes(y) || rs.indexOf(y) < rs.indexOf(x))));
    const distinct = rs.filter((x) => !repeats.includes(x));
    const all = total(rows.filter((x) => x.customer === cust));
    if (repeats.length > 0) {
      const u = total(repeats);
      drafts.push({
        category: 'missing_usage', confidence: 'potential', customer: cust, key: `${r.id}:repeated`,
        cause: 'ledger_duplicate',
        title: `${repeats.length} ledger ${repeats.length === 1 ? 'row repeats' : 'rows repeat'} another of event ${r.id} exactly (same quantity and time), and the provider did not count ${repeats.length === 1 ? 'it' : 'them'}: repeated export rows, or distinct usage under one ID that the provider dropped`,
        expected: fmt(all), actual: fmt(all.minus(u)), measure: 'units', units: u, times: repeats.map(rowTime),
        evidence: [...rows.map(rowEv), ...subs.map(sentEv)],
      });
      m.explain(cust, u);
    }
    if (distinct.length === 0) continue;
    const u = total(distinct);
    const d: Draft = {
      category: 'missing_usage', confidence: 'potential', customer: cust, key: `${r.id}:shared`,
      cause: repeatedRows ? 'ledger_duplicate' : 'shared_identifier',
      title: repeatedRows
        ? `${rows.length} ledger rows repeat event ${r.id} exactly (same quantity and time); the provider counted ${kept}: repeated export rows, or distinct usage under one ID that the provider dropped`
        : `${rows.length} usage events share identifier ${r.id}; the provider keeps ${kept} and drops ${lost.length} as duplicates`,
      expected: fmt(all),
      actual: fmt(all.minus(u)),
      measure: 'units', units: u, times: distinct.map(rowTime),
      evidence: [...rows.map(rowEv), ...subs.map(sentEv), { kind: 'model', ref: 'meter model', detail: 'the provider deduplicates by identifier: distinct events need distinct identifiers' }],
    };
    drafts.push(d);
    // A provider total cannot confirm exact repeats: it is short by the same units either way.
    if (!repeatedRows) pushTo(m.modelDropped, cust, d);
    m.explain(cust, u);
  }
}

/**
 * Counted for another customer. The rightful customer lost the event only when no submission to them was counted,
 * and at most once: a second copy billed to someone else is over-billing for them, not a second loss for the owner.
 * Under an identifier several events share, a send whose quantity is none of theirs does not say whose event it was:
 * both sides are then potential.
 */
function wrongCustomer(m: Matching, r: AppUsageRecord, e: SubmittedEvent, ownerLostIt: boolean, sharing: number): void {
  const { drafts, units, fmt } = m.ctx;
  const q = units(r.quantity);
  const eq = units(e.quantity);
  if (!m.areTwo(r.customer, e.customer)) { underOtherId(m, r, e, ownerLostIt ? q : null, eq); return; }
  const sure = sharing === 1 || new D(r.quantity).equals(new D(e.quantity));
  if (ownerLostIt) {
    const from: Draft = {
      category: 'customer_attribution', shows: ['customer'], ...claim(sure ? usageProof(q) : null), customer: r.customer, key: `${r.id}:${e.ref ?? ''}:from`,
      cause: 'wrong_customer',
      title: `Event ${r.id} belongs to ${r.customer} but was billed to ${e.customer}`,
      expected: fmt(q), actual: '0', measure: 'units', units: q, times: [rowTime(r)],
      evidence: [rowEv(r), sentEv(e)],
    };
    drafts.push(from);
    pushTo(m.sentWrong, r.customer, from);
    m.explain(r.customer, q);
  }
  const to: Draft = {
    category: 'customer_attribution', shows: ['customer'], ...claim(sure ? usageProof(eq.neg()) : null), customer: e.customer, key: `${r.id}:${e.ref ?? ''}:to`,
    cause: 'wrong_customer',
    title: `${e.customer} was billed for event ${r.id}, which belongs to ${r.customer}`,
    expected: '0', actual: fmt(eq), measure: 'units', units: eq.neg(),
    evidence: [rowEv(r), sentEv(e)],
  };
  drafts.push(to);
  pushTo(m.sentWrong, e.customer, to);
  m.explain(e.customer, eq.neg());
}

/**
 * Sent but not counted. The reason comes from the meter model, so it is potential until provider totals confirm it,
 * unless the provider itself rejected every attempt (its error report, or its answer in the send log).
 */
function notCounted(m: Matching, r: AppUsageRecord, subs: SubmittedEvent[]): void {
  const { input, drafts, units, fmt } = m.ctx;
  const q = units(r.quantity);
  // An attempt the provider may have counted although it answered with an error (a 503 after it took the event): a
  // refusal of the next one under the same identifier may then say that it holds it. Neither answer settles it.
  const unsettled = subs.filter((e) => e.outcomeUnknown);
  const dropped = [...unsettled, ...subs].find((e) => e.customer === r.customer) ?? unsettled[0] ?? subs[0]!;
  const delayed = dropped.status === 'late' || dropped.status === 'outside_period' || dropped.reason === 'too_old' || dropped.reason === 'stripe:timestamp_too_far_in_past';
  // Rejected by the provider's own error report: evidence, not a prediction.
  // Every attempt must be in the report: a resend after it may have been accepted.
  const reported = subs.length > 0 && subs.every((e) => e.reportedBy);
  // One attempt taken late is the event, however often it was tried: the others were refused, or dropped as its repeats.
  const takenLate = subs.some((e) => e.status === 'late') && subs.every((e) => e.status === 'late' || e.status === 'duplicate' || e.status === 'rejected');
  if (!reported && m.lateMode !== 'not_counted' && takenLate) {
    if (m.lateMode === 'billed_next_period') { m.billedNext++; return; }
    // Counted by the provider (by its timestamp), on no invoice. Not explained against the provider's total,
    // which includes it; the invoice check confirms it.
    const provider = providerWord(input.rules?.provider);
    const d: Draft = {
      category: 'delayed_usage', confidence: 'potential', customer: r.customer, key: r.id!,
      cause: 'late_not_invoiced',
      title: `Event ${r.id} reached ${provider} after this period's invoice was finalized: counted, but not billed`,
      expected: fmt(q), actual: '0', measure: 'units', units: q, times: [rowTime(r)],
      evidence: [rowEv(r), ...subs.map(sentEv), { kind: 'model', ref: 'meter model', detail: `${provider} counts events that arrive after the invoice is finalized in its usage totals, but bills them on no invoice` }],
    };
    drafts.push(d);
    pushTo(m.lateNotInvoiced, r.customer, d);
    return;
  }
  // Dated in the next period and otherwise accepted: the provider bills it there. The next period's report names
  // the same event from its side (unknownToLedger), so the two read as one shift and not as a loss and a surplus.
  const shifted = !reported && dropped.status === 'outside_period' && dropped.reason === 'after_period';
  const d: Draft = {
    category: delayed ? 'delayed_usage' : 'missing_usage', ...claim(reported && unsettled.length === 0 ? usageProof(q) : null), customer: r.customer, key: r.id!,
    cause: shifted ? 'billed_next_period' : droppedCause(dropped),
    title: shifted
      ? `Event ${r.id} happened in this period (${r.timestamp ?? 'undated'}) and was sent dated ${dropped.timestamp}, in the next: ${providerWord(input.rules?.provider)} bills it there, not here`
      : reported && unsettled.length > 0
      ? dropped.reason === 'send:failed'
        ? `Event ${r.id} was sent, and no answer came${subs.length > 1 ? ` (${subs.length} attempts, none accepted)` : ''}`
        : `Event ${r.id} was sent, and the provider answered with an error (${answer(dropped)}${subs.length > 1 ? `; ${subs.length} attempts, none accepted` : ''})`
      : delayed
      ? `Event ${r.id} was sent but arrived outside the window the provider bills this period from (${statusWords(dropped)})`
      : reported
        ? `Event ${r.id} was sent but the provider rejected it (${answer(dropped)})`
        : `Event ${r.id} was sent but the provider would not count it (${statusWords(dropped)})`,
    expected: fmt(q), actual: '0', measure: 'units', units: q, times: [rowTime(r)],
    evidence: [rowEv(r), ...subs.map(sentEv), reported
      ? { kind: 'provider_rejected', ref: dropped.reportedBy!, detail: !dropped.refusedOnSend ? 'the provider\'s own error report lists this identifier as invalid' : dropped.reason === 'send:failed' ? 'the request got no answer, as the send log records' : `the provider answered the request with an error: ${dropped.message}` }
      : MODEL_PREDICTED,
    ...(reported && unsettled.length > 0 ? [{ kind: 'model', ref: 'send log', detail: ANSWER_UNSETTLED } satisfies Evidence] : [])],
  };
  drafts.push(d);
  // A shifted event is missing from this period's count by design, so a provider shortfall does not make it a loss.
  // One whose answer settles nothing is judged as an event the log lacks: the count shows it missing, or it does not.
  if (reported) pushTo(unsettled.length > 0 ? m.absentFromLog : m.sentWrong, r.customer, d);
  else if (!shifted) pushTo(m.modelDropped, r.customer, d);
  m.explain(r.customer, q);
}

/** Counted for the right customer: more often than the ledger has events for the ID, or with another quantity. */
function countedForOwner(m: Matching, rows: AppUsageRecord[], right: SubmittedEvent[], sendOf: Pairing['sendOf'], repeats: SubmittedEvent[], sharing: number): void {
  const { drafts, units, fmt } = m.ctx;
  const r = rows[0]!;
  const total = (es: SubmittedEvent[]) => es.reduce((s, e) => s.plus(units(e.quantity)), new D(0));
  if (repeats.length > 0) {
    // Same identifier counted more often than the ledger has events for it: resent after the dedupe window.
    const extra = total(repeats);
    const d: Draft = {
      category: 'duplicate_usage', confidence: 'potential', customer: r.customer, key: `${r.id}:same-id`,
      cause: 'resent_after_window',
      title: `Event ${r.id} was counted ${right.length} times for ${rows.length} ledger event${rows.length === 1 ? '' : 's'} (resent after the provider's duplicate window)`,
      expected: fmt(rows.reduce((t, x) => t.plus(units(x.quantity)), new D(0))), actual: fmt(total(right)), measure: 'units', units: extra.neg(),
      evidence: [...rows.map(rowEv), ...right.map(sentEv)],
    };
    drafts.push(d);
    pushTo(m.modelExcess, r.customer, d);
    m.explain(r.customer, extra.neg());
  }
  for (const x of rows) {
    const e = sendOf.get(x);
    if (!e) continue;
    const q = units(x.quantity);
    const sent = units(e.quantity);
    m.quantities.compared++;
    if (sent.equals(q)) m.quantities.same.add(r.customer);
    else m.quantities.wrong.push({ r: x, e, q, sent, sure: sharing === 1 });
  }
}

/** Sent quantities within this share of one ratio to the recorded ones are at that ratio (as engine/totals.ts reads totals). */
const QUANTITY_RATIO_TOLERANCE = '0.001';
/** Fewer events than this show no pattern. */
const QUANTITY_RATIO_MIN_EVENTS = 3;
/** The share of the compared events that must show the ratio: faults in single events never reach it. */
const QUANTITY_RATIO_MIN_SHARE = '0.8';

/** The one ratio (sent to recorded) that most compared events share, or null. */
function commonQuantityRatio({ compared, wrong }: Matching['quantities']): { ratio: Decimal; events: number } | null {
  const ratios = wrong.filter((x) => x.q.greaterThan(0) && x.sent.greaterThan(0)).map((x) => x.sent.div(x.q)).sort((a, b) => a.comparedTo(b));
  if (ratios.length < QUANTITY_RATIO_MIN_EVENTS) return null;
  const ratio = ratios[Math.floor(ratios.length / 2)]!;
  const events = ratios.filter((x) => x.minus(ratio).abs().lessThanOrEqualTo(ratio.times(QUANTITY_RATIO_TOLERANCE))).length;
  return events >= QUANTITY_RATIO_MIN_EVENTS && new D(events).greaterThanOrEqualTo(new D(compared).times(QUANTITY_RATIO_MIN_SHARE)) ? { ratio, events } : null;
}

/**
 * Events counted with another quantity than the ledger records. One by one they are faults, each confirmed (potential
 * where several events share the identifier: the send may be of one the ledger holds under another). When nearly
 * every event was sent at one ratio of its record (seconds recorded, minutes sent), the two sides do not count the same
 * thing: no event is wrong by its difference, and the customer is told once, to investigate, with no amount claimed.
 */
function wrongQuantities(m: Matching): UnitsDiffer | null {
  const { drafts, fmt } = m.ctx;
  const common = commonQuantityRatio(m.quantities);
  const { same } = m.quantities;
  if (!common) {
    const keys = new Map<string, number>();
    for (const { r, e, q, sent, sure } of m.quantities.wrong) {
      // One finding an event: the second and later ones under a shared identifier need a key of their own.
      const n = (keys.get(r.id!) ?? 0) + 1;
      keys.set(r.id!, n);
      const d: Draft = {
        category: 'quantity_mismatch', ...claim(sure ? usageProof(q.minus(sent)) : null), customer: r.customer, key: `${r.id}:quantity${n > 1 ? `#${n}` : ''}`,
        cause: 'wrong_quantity',
        title: `Event ${r.id} was sent with quantity ${e.quantity}; the ledger says ${r.quantity}`,
        expected: fmt(q), actual: fmt(sent), measure: 'units', units: q.minus(sent), times: [rowTime(r)],
        evidence: [rowEv(r), sentEv(e), ...(sure ? [] : [{ kind: 'model' as const, ref: 'identifier', detail: `potential, not confirmed: several events share identifier ${r.id}, so this send may not be of this one` }])],
      };
      drafts.push(d);
      pushTo(m.sentWrong, r.customer, d);
      m.explain(r.customer, q.minus(sent));
    }
    const { wrong, compared } = m.quantities;
    // Too few events to show one ratio, and none sent as recorded: a unit gives the same.
    return compared < QUANTITY_RATIO_MIN_EVENTS && same.size === 0 && wrong.length > 0 && wrong.every((x) => usualUnit(x.q, x.sent))
      ? { common: false, same, why: `${compared === 1 ? 'the one event compared was' : 'the two events compared were'} sent with another quantity than recorded, by the size of a usual unit, and no event was sent as recorded: seconds against minutes, or tokens against thousands, look like this too` } : null;
  }
  const times = new D(common.ratio.toSignificantDigits(4)).toString();
  const byCustomer = new Map<string, Matching['quantities']['wrong']>();
  for (const x of m.quantities.wrong) pushTo(byCustomer, x.r.customer, x);
  for (const [c, xs] of byCustomer) {
    const recorded = xs.reduce((t, x) => t.plus(x.q), new D(0));
    const sent = xs.reduce((t, x) => t.plus(x.sent), new D(0));
    const d: Draft = {
      category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'sent-ratio',
      cause: 'systematic_difference',
      title: `${xs.length} ${xs.length === 1 ? 'event' : 'events'} for ${c} ${xs.length === 1 ? 'was' : 'were'} sent with another quantity than the ledger records, and nearly every event in the run was sent at ${times} times its record: the two sides may not count the same thing`,
      expected: fmt(recorded), actual: fmt(sent), measure: 'units', units: recorded.minus(sent),
      evidence: [
        ...xs.slice(0, 3).flatMap((x) => [rowEv(x.r), sentEv(x.e)]),
        { kind: 'model', ref: 'all events', detail: `${common.events} of the ${m.quantities.compared} events compared were sent with ${times} times the quantity recorded, each within 0.1% of that ratio: a unit or a multiplier, not ${common.events} separate faults` },
      ],
    };
    drafts.push(d);
    pushTo(m.sentWrong, c, d);
    m.explain(c, d.units!);
  }
  m.ctx.warnings.push(`${common.events} of the ${m.quantities.compared} events compared were sent with ${times} times the quantity your records hold, each within 0.1% of that ratio. The two sides most likely count different things (seconds against minutes, tokens against thousands): their differences are reported to investigate and no amount is claimed.`);
  return { common: true, why: `${common.events} of the ${m.quantities.compared} events compared were sent with ${times} times the quantity recorded, so the two sides may not count the same thing`, same: new Set([...same].filter((c) => !byCustomer.has(c))) };
}

/** Counted events the ledger does not know: retries under a new identifier, or usage the ledger missed. */
function unknownToLedger(m: Matching, usageEvents: SubmittedEvent[], withId: AppUsageRecord[], ledgerIds: Map<string, AppUsageRecord[]>, nonBillable: Map<string, AppUsageRecord>): void {
  const { drafts, units, fmt } = m.ctx;
  // Ledger events dated before this period: one of them counted here was sent dated in this period, and is the
  // other side of the shift the period before reports as "billed in the next period".
  const earlier = new Map<string, AppUsageRecord>();
  for (const r of m.ctx.input.usage) {
    if (r.id === undefined || r.billable === false || r.timestamp === undefined || ledgerIds.has(r.id)) continue;
    const t = ledgerTime(r.timestamp);
    if (t !== null && t < m.ctx.start && !earlier.has(r.id)) earlier.set(r.id, r);
  }
  const ledgerKey = new Map<string, string>(); // customer|quantity|time → ledger id
  for (const r of withId) {
    if (!r.timestamp || !m.countedFor.has(r.id!)) continue;
    const k = fieldKey(r.customer, r.quantity, ledgerTime(r.timestamp));
    if (!ledgerKey.has(k)) ledgerKey.set(k, r.id!);
  }
  // One finding a send: the second and later ones counted under one identifier need a key of their own, or they would
  // all be one finding, with one ID and the amounts of several.
  const sends = new Map<string, number>();
  for (const e of usageEvents) {
    const of = m.ctx.input.sentFor?.get(e);
    if (of) { sentForAnotherValue(m, e, of); continue; }
    if (e.status !== 'counted' || ledgerIds.has(e.id) || m.consumed.has(e)) continue;
    const q = units(e.quantity);
    const whose = JSON.stringify([e.customer, e.id]);
    const n = (sends.get(whose) ?? 0) + 1;
    sends.set(whose, n);
    const key = n > 1 ? `${e.id}:again#${n}` : e.id;
    const twin = ledgerKey.get(fieldKey(e.customer, e.quantity, parseTimestamp(e.timestamp)));
    const ev: Evidence = { kind: 'submitted', ref: e.ref ?? e.id, detail: `${e.customer}: ${e.quantity} at ${e.timestamp}, identifier ${e.id} → counted` };
    const free = nonBillable.get(e.id);
    let d: Draft;
    if (free) {
      // Provable from the inputs: the ledger holds this identifier with billable = false, and it was sent and counted.
      d = {
        category: 'non_billable_usage', shows: ['customer'], ...claim(usageProof(q.neg())), customer: e.customer, key,
        cause: 'billed_non_billable',
        title: `Event ${e.id} was billed, but your records mark it as not billable`,
        expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
        evidence: [{ kind: 'ledger', ref: free.id!, detail: `${free.customer}: ${free.quantity}${free.timestamp ? ` at ${free.timestamp}` : ''}, billable = false` }, ev],
      };
    } else if (earlier.get(e.id)?.customer === e.customer) {
      const was = earlier.get(e.id)!;
      d = {
        category: 'delayed_usage', confidence: 'investigate', customer: e.customer, key,
        cause: 'billed_from_previous_period',
        title: `Event ${e.id} is billed in this period, and your ledger dates it ${was.timestamp}, in the period before: the same usage, billed a period late`,
        expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
        evidence: [{ kind: 'ledger', ref: was.id!, detail: `${was.customer}: ${was.quantity} at ${was.timestamp}, before this period` }, ev],
      };
    } else if (twin !== undefined) {
      d = {
        category: 'duplicate_usage', confidence: 'potential', customer: e.customer, key,
        cause: 'retry_new_identifier',
        title: `Event ${e.id} repeats ledger event ${twin} (same customer, quantity and time) under a new identifier, so it was counted twice`,
        expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
        evidence: [{ kind: 'ledger', ref: twin, detail: 'the original, already counted' }, ev],
      };
    } else {
      d = {
        category: 'not_in_ledger', confidence: 'investigate', customer: e.customer, key,
        cause: 'not_in_ledger',
        title: `Event ${e.id} was billed but is not in the ledger`,
        expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
        evidence: [ev],
      };
    }
    drafts.push(d);
    pushTo(m.modelExcess, e.customer, d);
    m.explain(e.customer, q.neg());
  }
}
