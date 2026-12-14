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
 * and, once every ledger event is placed, unknownToLedger reports the counted events the ledger does not have.
 */
import { providerName as providerWord } from '../labels.js';
import type { AppUsageRecord, AssuranceInput, Evidence, SubmittedEvent } from '../assurance.js';
import { parseTimestamp } from '../meter.js';
import { isoSeconds } from '../time.js';
import { D, groupByCustomer, ledgerTime, pushTo, type Draft, type EngineContext } from './context.js';
import type { Decimal } from 'decimal.js';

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
   */
  absentFromLog: Map<string, Draft[]>;
  /** Late events the provider bills on the next invoice: not lost, so not findings. */
  billedNext: number;
}

/** customer|quantity|time: how an event is recognised when its identifier is not. */
const fieldKey = (customer: string, quantity: string, t: number | null) => `${customer}|${new D(quantity).toString()}|${t}`;
const rowTime = (r: AppUsageRecord) => (r.timestamp ? ledgerTime(r.timestamp) : null);
const rowEv = (x: AppUsageRecord): Evidence => ({ kind: 'ledger', ref: x.id!, detail: `${x.customer}: ${x.quantity}${x.timestamp ? ` at ${x.timestamp}` : ''}` });
const sentEv = (e: SubmittedEvent): Evidence => ({ kind: 'submitted', ref: e.ref ?? e.id, detail: `${e.customer}: ${e.quantity} at ${e.timestamp} → ${e.status}: ${e.message}` });
const MODEL_PREDICTED: Evidence = { kind: 'model', ref: 'meter model', detail: 'outcome predicted by Kirbege\'s model of the provider\'s rules' };
const statusWords = (e: SubmittedEvent) => `${e.status}${e.reason ? `: ${e.reason}` : ''}`;
const droppedCause = (e: SubmittedEvent) => `dropped:${e.status}${e.reason ? `:${e.reason}` : ''}`;

/**
 * Rows that repeat one another exactly (same ID, customer, quantity and time): an export that repeats rows or
 * distinct usage under an ID that repeats. Neither the ledger nor the provider's count can tell which.
 */
const identical = (rs: AppUsageRecord[]) => rs.length > 1 && rs.every((x) => x.customer === rs[0]!.customer && new D(x.quantity).equals(new D(rs[0]!.quantity)) && rowTime(x) === rowTime(rs[0]!));

export function matchEvents(ctx: EngineContext, ledgerRows: AppUsageRecord[]) {
  const { input, aggregation, warnings, notChecked } = ctx;
  const explained = new Map<string, Decimal>(); // units of (ledger − billed) explained per customer, by event-level findings
  const lateMode: LateMode = input.rules?.lateEvents ?? 'not_counted';
  const totalsOnly = { resets: new Map<string, TotalReset[]>(), grown: new Map<string, GrownResend[]>(), explained, modelTotals: new Map<string, Decimal>(), modelDropped: new Map<string, Draft[]>(), lateNotInvoiced: new Map<string, Draft[]>(), afterLog: new Map<string, Draft[]>(), absentFromLog: new Map<string, Draft[]>(), eventLevel: false };
  if (!input.submitted) return totalsOnly;

  const usageEvents = input.submitted.filter((e) => e.status !== 'adjustment');
  const modelTotals = modelTotalsOf(ctx, usageEvents, lateMode);

  // Read from the send log alone, so it is there to explain a difference in totals when no ledger ID matches.
  if (aggregation === 'sum') totalsOnly.grown = grownResendsOf(ctx, usageEvents, lateMode);
  const withId = ledgerRows.filter((r) => r.id !== undefined);
  const sentIds = new Set(usageEvents.map((e) => e.id));
  const matched = withId.filter((r) => sentIds.has(r.id!)).length;
  if (aggregation === 'last') {
    notChecked.push('Event-by-event matching (the meter keeps only the last value, so totals are compared instead).');
    return { ...totalsOnly, modelTotals, resets: resetsOf(usageEvents, lateMode) };
  }
  // Every event went out with no identifier (the recording names such an event "auto:…"; the provider makes its own):
  // there is nothing for a ledger ID to match, and asking for the ledger's "id" column would send the reader the wrong way.
  const sentWithoutIds = usageEvents.length > 0 && usageEvents.every((e) => e.id.startsWith('auto:'));
  const noIdentifierSent = `The usage events were sent to ${providerWord(input.rules?.provider)} without an identifier, so they could not be matched one by one; only totals were compared. Without an identifier a repeated send can be counted twice: send one with each event, and export it as the ledger's "id" column.`;
  if (withId.length === 0) {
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
  for (const r of withId) pushTo(groups, r.id!, r);
  // A ledger event with no submission of its own may have been sent under another identifier (a retry that made a
  // new one): those submissions are found by customer, quantity and time.
  const strays = new Map<string, SubmittedEvent[]>();
  for (const e of usageEvents) {
    if (!groups.has(e.id)) pushTo(strays, fieldKey(e.customer, e.quantity, parseTimestamp(e.timestamp)), e);
  }
  const m: Matching = {
    ctx, lateMode, window: sendLogWindow(ctx, usageEvents), strays, consumed: new Set(), countedFor: new Set(),
    explain: (customer, u) => explained.set(customer, (explained.get(customer) ?? new D(0)).plus(u)),
    modelDropped: totalsOnly.modelDropped, lateNotInvoiced: totalsOnly.lateNotInvoiced, afterLog: totalsOnly.afterLog, absentFromLog: totalsOnly.absentFromLog, billedNext: 0,
  };
  warnAboutEventsAfterTheLog(m, withId, sentIds);

  for (const rows of groups.values()) {
    const r = rows[0]!;
    const subs = byId.get(r.id!) ?? [];
    if (subs.length === 0) {
      if (!sentUnderAnotherId(m, rows)) neverSent(m, rows);
      continue;
    }
    if (rows.length > 1) sharedIdentifier(m, rows, subs);
    const counted = subs.filter((e) => e.status === 'counted');
    const wrong = counted.filter((e) => e.customer !== r.customer);
    const right = counted.filter((e) => e.customer === r.customer);
    if (counted.length > 0) m.countedFor.add(r.id!);
    wrongCustomer(m, r, wrong, right.length > 0);
    if (counted.length === 0) notCounted(m, r, subs);
    else if (right.length > 0) countedForOwner(m, rows, right);
  }
  // Events the ledger holds but marks as not billable (a failed job, internal traffic): billing one is a finding of its
  // own, not usage "missing from your records".
  const nonBillable = new Map<string, AppUsageRecord>();
  for (const r of input.usage) if (r.billable === false && r.id && !groups.has(r.id) && !nonBillable.has(r.id)) nonBillable.set(r.id, r);
  unknownToLedger(m, usageEvents, withId, groups, nonBillable);

  if (m.billedNext > 0) {
    const n = m.billedNext;
    notChecked.push(`${n} ${n === 1 ? 'event' : 'events'} reached ${providerWord(input.rules?.provider)} after this period's invoice: it bills ${n === 1 ? 'it' : 'them'} on the next invoice, so ${n === 1 ? 'it is' : 'they are'} not reported as lost. Check the next invoice.`);
  }
  return { resets: totalsOnly.resets, grown: new Map<string, GrownResend[]>(), explained, modelTotals, modelDropped: m.modelDropped, lateNotInvoiced: m.lateNotInvoiced, afterLog: m.afterLog, absentFromLog: m.absentFromLog, eventLevel: true };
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
 * No submission carries this identifier, but one carries the same customer, quantity and time: sent, under another
 * identifier. Not a loss when it was counted; never called "never sent". False when there is no such submission.
 */
function sentUnderAnotherId(m: Matching, rows: AppUsageRecord[]): boolean {
  const { drafts, units, fmt } = m.ctx;
  const r = rows[0]!;
  if (rows.length !== 1 || !r.timestamp) return false;
  const twin = (m.strays.get(fieldKey(r.customer, r.quantity, ledgerTime(r.timestamp))) ?? []).find((e) => !m.consumed.has(e));
  if (!twin) return false;
  m.consumed.add(twin);
  const q = units(r.quantity);
  const twinEv: Evidence = { kind: 'submitted', ref: twin.ref ?? twin.id, detail: `${twin.customer}: ${twin.quantity} at ${twin.timestamp}, identifier ${twin.id} → ${twin.status}: ${twin.message}` };
  if (twin.status === 'counted') {
    m.countedFor.add(r.id!);
    drafts.push({
      category: 'identifier_mismatch', confidence: 'investigate', customer: r.customer, key: r.id!,
      cause: 'identifier_mismatch',
      title: `Event ${r.id} was sent under identifier ${twin.id} instead (same customer, quantity and time); it was billed, but retries made with a new identifier can bill it twice`,
      expected: fmt(q), actual: fmt(units(twin.quantity)), measure: 'units', units: new D(0),
      evidence: [rowEv(r), twinEv],
    });
    return true;
  }
  const d: Draft = {
    category: 'missing_usage', confidence: 'potential', customer: r.customer, key: r.id!,
    cause: droppedCause(twin),
    title: `Event ${r.id} was sent under identifier ${twin.id} and the provider would not count it (${statusWords(twin)})`,
    expected: fmt(q), actual: '0', measure: 'units', units: q,
    evidence: [rowEv(r), twinEv, MODEL_PREDICTED],
  };
  drafts.push(d);
  pushTo(m.modelDropped, r.customer, d);
  m.explain(r.customer, q);
  return true;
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
        expected: fmt(u), actual: '0', measure: 'units', units: u,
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
    if (repeats) {
      const extra = u.minus(one);
      drafts.push({
        category: 'missing_usage', confidence: 'potential', customer: cust, key: `${r.id}:repeated`,
        cause: 'ledger_duplicate',
        title: `${repeats} more ${repeats === 1 ? 'row repeats' : 'rows repeat'} event ${r.id} exactly (same quantity and time) and ${repeats === 1 ? 'was' : 'were'} not sent either: repeated export rows, or distinct usage under one ID`,
        expected: fmt(extra), actual: '0', measure: 'units', units: extra,
        evidence: rs.slice(1).map(rowEv),
      });
      m.explain(cust, extra);
    }
    const d: Draft = {
      category: 'missing_usage', confidence: pastLog || undated ? 'potential' : 'confirmed', customer: cust, key: r.id!,
      cause: 'never_sent',
      title: rows.length === 1 || repeats ? `Event ${r.id} was never sent to the provider` : `${rs.length} events with identifier ${r.id} were never sent to the provider`,
      expected: fmt(one), actual: '0', measure: 'units', units: one,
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
 * Several ledger events share the identifier. The first counted submission covers the first ledger event; each
 * further counted one (sent after the dedupe window) covers one more. The rest were dropped as duplicates.
 */
function sharedIdentifier(m: Matching, rows: AppUsageRecord[], subs: SubmittedEvent[]): void {
  const { drafts, units, fmt } = m.ctx;
  const r = rows[0]!;
  const countedSame = subs.filter((e) => e.status === 'counted').length;
  const lost = rows.slice(Math.max(1, countedSame));
  const repeatedRows = identical(rows);
  for (const [cust, rs] of groupByCustomer(lost)) {
    const u = rs.reduce((t, x) => t.plus(units(x.quantity)), new D(0));
    const all = rows.filter((x) => x.customer === cust).reduce((t, x) => t.plus(units(x.quantity)), new D(0));
    const d: Draft = {
      category: 'missing_usage', confidence: 'potential', customer: cust, key: `${r.id}:shared`,
      cause: repeatedRows ? 'ledger_duplicate' : 'shared_identifier',
      title: repeatedRows
        ? `${rows.length} ledger rows repeat event ${r.id} exactly (same quantity and time); the provider counted ${Math.max(1, countedSame)}: repeated export rows, or distinct usage under one ID that the provider dropped`
        : `${rows.length} usage events share identifier ${r.id}; the provider keeps ${Math.max(1, countedSame)} and drops ${lost.length} as duplicates`,
      expected: fmt(all),
      actual: fmt(all.minus(u)),
      measure: 'units', units: u,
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
 */
function wrongCustomer(m: Matching, r: AppUsageRecord, wrong: SubmittedEvent[], ownerWasBilled: boolean): void {
  const { drafts, units, fmt } = m.ctx;
  const q = units(r.quantity);
  let ownerLossReported = ownerWasBilled;
  for (const e of wrong) {
    const eq = units(e.quantity);
    if (!ownerLossReported) {
      ownerLossReported = true;
      drafts.push({
        category: 'customer_attribution', confidence: 'confirmed', customer: r.customer, key: `${r.id}:${e.ref ?? ''}:from`,
        cause: 'wrong_customer',
        title: `Event ${r.id} belongs to ${r.customer} but was billed to ${e.customer}`,
        expected: fmt(q), actual: '0', measure: 'units', units: q,
        evidence: [rowEv(r), sentEv(e)],
      });
      m.explain(r.customer, q);
    }
    drafts.push({
      category: 'customer_attribution', confidence: 'confirmed', customer: e.customer, key: `${r.id}:${e.ref ?? ''}:to`,
      cause: 'wrong_customer',
      title: `${e.customer} was billed for event ${r.id}, which belongs to ${r.customer}`,
      expected: '0', actual: fmt(eq), measure: 'units', units: eq.neg(),
      evidence: [rowEv(r), sentEv(e)],
    });
    m.explain(e.customer, eq.neg());
  }
}

/**
 * Sent but not counted. The reason comes from the meter model, so it is potential until provider totals confirm it,
 * unless the provider itself rejected every attempt (its error report, or its answer in the send log).
 */
function notCounted(m: Matching, r: AppUsageRecord, subs: SubmittedEvent[]): void {
  const { input, drafts, units, fmt } = m.ctx;
  const q = units(r.quantity);
  const dropped = subs.find((e) => e.customer === r.customer) ?? subs[0]!;
  const delayed = dropped.status === 'late' || dropped.status === 'outside_period' || dropped.reason === 'too_old' || dropped.reason === 'stripe:timestamp_too_far_in_past';
  // Rejected by the provider's own error report: evidence, not a prediction.
  // Every attempt must be in the report: a resend after it may have been accepted.
  const reported = subs.length > 0 && subs.every((e) => e.reportedBy);
  if (!reported && m.lateMode !== 'not_counted' && subs.every((e) => e.status === 'late')) {
    if (m.lateMode === 'billed_next_period') { m.billedNext++; return; }
    // Counted by the provider (by its timestamp), on no invoice. Not explained against the provider's total,
    // which includes it; the invoice check confirms it.
    const provider = providerWord(input.rules?.provider);
    const d: Draft = {
      category: 'delayed_usage', confidence: 'potential', customer: r.customer, key: r.id!,
      cause: 'late_not_invoiced',
      title: `Event ${r.id} reached ${provider} after this period's invoice was finalized: counted, but not billed`,
      expected: fmt(q), actual: '0', measure: 'units', units: q,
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
    category: delayed ? 'delayed_usage' : 'missing_usage', confidence: reported ? 'confirmed' : 'potential', customer: r.customer, key: r.id!,
    cause: shifted ? 'billed_next_period' : droppedCause(dropped),
    title: shifted
      ? `Event ${r.id} happened in this period (${r.timestamp ?? 'undated'}) and was sent dated ${dropped.timestamp}, in the next: ${providerWord(input.rules?.provider)} bills it there, not here`
      : delayed
      ? `Event ${r.id} was sent but arrived outside the window the provider bills this period from (${statusWords(dropped)})`
      : reported
        ? `Event ${r.id} was sent but the provider rejected it (${dropped.reason?.replace(/^stripe:/, '').replace(/^http:/, 'HTTP ') ?? dropped.status})`
        : `Event ${r.id} was sent but the provider would not count it (${statusWords(dropped)})`,
    expected: fmt(q), actual: '0', measure: 'units', units: q,
    evidence: [rowEv(r), ...subs.map(sentEv), reported
      ? { kind: 'provider_rejected', ref: dropped.reportedBy!, detail: dropped.refusedOnSend ? `the provider answered the request with an error: ${dropped.message}` : 'the provider\'s own error report lists this identifier as invalid' }
      : MODEL_PREDICTED],
  };
  drafts.push(d);
  // A shifted event is missing from this period's count by design, so a provider shortfall does not make it a loss.
  if (!reported && !shifted) pushTo(m.modelDropped, r.customer, d);
  m.explain(r.customer, q);
}

/** Counted for the right customer: more often than the ledger has events for the ID, or with another quantity. */
function countedForOwner(m: Matching, rows: AppUsageRecord[], right: SubmittedEvent[]): void {
  const { drafts, units, fmt } = m.ctx;
  const r = rows[0]!;
  const q = units(r.quantity);
  const sent = right.reduce((s, e) => s.plus(units(e.quantity)), new D(0));
  if (right.length > rows.length) {
    // Same identifier counted more often than the ledger has events for it: resent after the dedupe window.
    const extra = right.slice(rows.length).reduce((s, e) => s.plus(units(e.quantity)), new D(0));
    drafts.push({
      category: 'duplicate_usage', confidence: 'potential', customer: r.customer, key: `${r.id}:same-id`,
      cause: 'resent_after_window',
      title: `Event ${r.id} was counted ${right.length} times for ${rows.length} ledger event${rows.length === 1 ? '' : 's'} (resent after the provider's duplicate window)`,
      expected: fmt(q), actual: fmt(sent), measure: 'units', units: extra.neg(),
      evidence: [rowEv(r), ...right.map(sentEv)],
    });
    m.explain(r.customer, extra.neg());
  }
  const first = units(right[0]!.quantity);
  if (!first.equals(q)) {
    drafts.push({
      category: 'quantity_mismatch', confidence: 'confirmed', customer: r.customer, key: `${r.id}:quantity`,
      cause: 'wrong_quantity',
      title: `Event ${r.id} was sent with quantity ${right[0]!.quantity}; the ledger says ${r.quantity}`,
      expected: fmt(q), actual: fmt(first), measure: 'units', units: q.minus(first),
      evidence: [rowEv(r), sentEv(right[0]!)],
    });
    m.explain(r.customer, q.minus(first));
  }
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
  for (const e of usageEvents) {
    if (e.status !== 'counted' || ledgerIds.has(e.id) || m.consumed.has(e)) continue;
    const q = units(e.quantity);
    const twin = ledgerKey.get(fieldKey(e.customer, e.quantity, parseTimestamp(e.timestamp)));
    const ev: Evidence = { kind: 'submitted', ref: e.ref ?? e.id, detail: `${e.customer}: ${e.quantity} at ${e.timestamp}, identifier ${e.id} → counted` };
    const free = nonBillable.get(e.id);
    if (free) {
      // Provable from the inputs: the ledger holds this identifier with billable = false, and it was sent and counted.
      drafts.push({
        category: 'non_billable_usage', confidence: 'confirmed', customer: e.customer, key: e.id,
        cause: 'billed_non_billable',
        title: `Event ${e.id} was billed, but your records mark it as not billable`,
        expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
        evidence: [{ kind: 'ledger', ref: free.id!, detail: `${free.customer}: ${free.quantity}${free.timestamp ? ` at ${free.timestamp}` : ''}, billable = false` }, ev],
      });
    } else if (earlier.get(e.id)?.customer === e.customer) {
      const was = earlier.get(e.id)!;
      drafts.push({
        category: 'delayed_usage', confidence: 'investigate', customer: e.customer, key: e.id,
        cause: 'billed_from_previous_period',
        title: `Event ${e.id} is billed in this period, and your ledger dates it ${was.timestamp}, in the period before: the same usage, billed a period late`,
        expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
        evidence: [{ kind: 'ledger', ref: was.id!, detail: `${was.customer}: ${was.quantity} at ${was.timestamp}, before this period` }, ev],
      });
    } else if (twin !== undefined) {
      drafts.push({
        category: 'duplicate_usage', confidence: 'potential', customer: e.customer, key: e.id,
        cause: 'retry_new_identifier',
        title: `Event ${e.id} repeats ledger event ${twin} (same customer, quantity and time) under a new identifier, so it was counted twice`,
        expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
        evidence: [{ kind: 'ledger', ref: twin, detail: 'the original, already counted' }, ev],
      });
    } else {
      drafts.push({
        category: 'not_in_ledger', confidence: 'investigate', customer: e.customer, key: e.id,
        cause: 'not_in_ledger',
        title: `Event ${e.id} was billed but is not in the ledger`,
        expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
        evidence: [ev],
      });
    }
    m.explain(e.customer, q.neg());
  }
}
