/**
 * Layer 2, what was sent (engine/events.ts), called directly: every kind of event-level finding with its title,
 * evidence and the units it explains, the model's view of the provider's totals, and the warnings. Written to kill
 * the mutants Stryker found surviving (roadmap B3).
 */
import { describe, expect, it } from 'vitest';
import { createContext } from '../src/engine/context.js';
import { duration, matchEvents, reportOtherIds } from '../src/engine/events.js';
import { decided } from './known.js';
import type { AppUsageRecord, AssuranceInput, SubmittedEvent } from '../src/assurance.js';
import type { Decimal } from 'decimal.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '1' } } };
const rules = (lateEvents: 'not_counted' | 'counted_not_billed' | 'billed_next_period' = 'not_counted', provider = 'stripe') =>
  ({ provider, maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 0, lateEvents }) as unknown as NonNullable<AssuranceInput['rules']>;
const row = (id: string | undefined, over: Partial<AppUsageRecord> = {}): AppUsageRecord => ({ customer: 'a', quantity: '5', timestamp: '2026-01-10T00:00:00Z', ...(id ? { id } : {}), ...over });
const sent = (id: string, over: Partial<SubmittedEvent> = {}): SubmittedEvent => ({ id, customer: 'a', quantity: '5', timestamp: '2026-01-10T00:00:00Z', status: 'counted', message: 'ok', ...over });
function run(ledger: AppUsageRecord[], submitted: SubmittedEvent[] | undefined, over: Partial<AssuranceInput> = {}) {
  const ctx = createContext({ period, plan, aggregation: 'sum', usage: ledger, detectedAt: '2026-02-05T00:00:00Z', ...(submitted ? { submitted } : {}), ...over });
  const out = matchEvents(ctx, ledger);
  const explained = Object.fromEntries([...out.explained].map(([k, v]) => [k, v.toString()]));
  return { ctx, out, explained, drafts: ctx.drafts.map(decided).map(({ times: _t, ...d }) => ({ ...d, ...(d.units ? { units: d.units.toString() } : {}) })) };
}

describe('duration', () => {
  it('words a length of time', () => {
    expect([0, 29_000, 59_400, 59_600, 90_000, 3_510_000, 3_570_000, 5_400_000, 7_200_000, 47 * 3_600_000 + 1_800_000, 48 * 3_600_000, 84 * 3_600_000].map(duration))
      .toEqual(['0s', '29s', '59s', '1m', '2m', '59m', '1h', '1h 30m', '2h', '47h 30m', '2 days', '4 days']);
    expect(duration(3_600_000)).toBe('1h');
  });
});

describe('matchEvents: totals the model expects, and when events can be matched', () => {
  it('without a send log there is nothing to match', () => {
    const { out, drafts, ctx } = run([row('e1')], undefined);
    expect([out.eventLevel, out.modelTotals.size, drafts, ctx.warnings, ctx.notChecked]).toEqual([false, 0, [], [], []]);
  });

  it('sums what the provider counts: counted events, and late ones when it counts them; never adjustments', () => {
    const events = [sent('e1'), sent('e2', { quantity: '2', status: 'late' }), sent('e3', { quantity: '7', status: 'rejected' }), sent('e4', { quantity: '100', status: 'adjustment' }), sent('e5', { customer: 'b', quantity: '1.5' })];
    const total = (lateEvents?: 'counted_not_billed') => Object.fromEntries([...run([], events, lateEvents ? { rules: rules(lateEvents) } : {}).out.modelTotals].map(([k, v]) => [k, v.toString()]));
    expect(total()).toEqual({ a: '5', b: '1.5' });
    expect(total('counted_not_billed')).toEqual({ a: '7', b: '1.5' });
    const counted = run([], events, { aggregation: 'count' }).out.modelTotals;
    expect(counted.get('a')!.toString()).toBe('1');
  });

  it("a 'last' meter keeps each customer's latest counted value, and is not matched event by event", () => {
    const events = [sent('e1', { quantity: '9', timestamp: '2026-01-20T00:00:00Z' }), sent('e2', { quantity: '4', timestamp: '2026-01-05T00:00:00Z' }), sent('e3', { quantity: '6', timestamp: '2026-01-20T00:00:00Z' }), sent('e4', { quantity: '1', timestamp: '2026-01-25T00:00:00Z', status: 'rejected' })];
    const { out, ctx } = run([row('e1')], events, { aggregation: 'last' });
    expect(out.modelTotals.get('a')!.toString()).toBe('6');
    expect(out.eventLevel).toBe(false);
    expect(ctx.notChecked).toEqual(['Event-by-event matching (the meter keeps only the last value, so totals are compared instead).']);
  });

  it("a 'last' meter: says where a customer's running total fell from one counted event to the next", () => {
    const at = (id: string, quantity: string, day: string, over: Partial<SubmittedEvent> = {}) => sent(id, { quantity, timestamp: `2026-01-${day}T09:00:00Z`, ...over });
    // Sent out of order on purpose: the fall is read in the order of the events' own times.
    const events = [
      at('e3', '40', '28'), at('e1', '300', '10'), at('e2', '900', '27'), at('e4', '75', '30'),
      at('r1', '5', '29', { status: 'rejected' }), // not counted, so not a fall
      at('b1', '10', '05', { customer: 'b' }), at('b2', '10', '06', { customer: 'b' }), at('b3', '60', '20', { customer: 'b' }), // never falls: equal is not lower
    ];
    const { out } = run([], events, { aggregation: 'last' });
    expect([...out.resets].map(([c, list]) => [c, list.map((r) => [r.from.toString(), r.to.toString(), r.at])])).toEqual([['a', [['900', '40', '2026-01-28T09:00:00Z']]]]);
    expect(out.modelTotals.get('a')!.toString()).toBe('75');
    // A meter that adds events up has no running total to fall.
    expect(run([], events).out.resets.size).toBe(0);
    // A late event counts where the provider counts it.
    const late = [at('e1', '900', '27'), at('e2', '40', '28', { status: 'late' })];
    expect(run([], late, { aggregation: 'last' }).out.resets.size).toBe(0);
    expect(run([], late, { aggregation: 'last', rules: rules('counted_not_billed') }).out.resets.get('a')).toHaveLength(1);
  });

  it('warns when the ledger has no IDs, when none match, or when some rows have none', () => {
    expect(run([row(undefined)], [sent('e1')]).ctx.warnings).toEqual(['The ledger has no event IDs, so events could not be matched one by one; only totals were compared. Export the identifier your app sends to the provider as an "id" column.']);
    const none = run([row('x1')], [sent('e1')]);
    expect(none.ctx.warnings).toEqual(['No ledger ID matches an identifier sent to the provider, so events could not be matched one by one; only totals were compared. Is the ledger "id" the same value your app sends as the provider identifier?']);
    expect(none.out.eventLevel).toBe(false);
    const some = run([row('e1'), row(undefined), row(undefined)], [sent('e1')]);
    expect([some.out.eventLevel, some.ctx.warnings]).toEqual([true, ['2 ledger rows have no ID and are compared only through totals.']]);
    const all = run([row('e1')], [sent('e1')]);
    expect([all.out.eventLevel, all.ctx.warnings, all.drafts]).toEqual([true, [], []]);
  });

  it('says so when the events themselves were sent without an identifier, whether or not the ledger has IDs', () => {
    const warning = 'The usage events were sent to Stripe without an identifier, so they could not be matched one by one; only totals were compared. Without an identifier a repeated send can be counted twice: send one with each event, and export it as the ledger\'s "id" column.';
    const auto = [sent('auto:run.jsonl:1'), sent('auto:run.jsonl:2')];
    expect(run([row(undefined)], auto, { rules: rules() }).ctx.warnings).toEqual([warning]);
    const withLedgerIds = run([row('x1')], auto, { rules: rules() });
    expect([withLedgerIds.out.eventLevel, withLedgerIds.ctx.warnings]).toEqual([false, [warning]]);
    // One event with an identifier of its own is enough for the ledger's IDs to be the question again.
    expect(run([row(undefined)], [sent('auto:run.jsonl:1'), sent('e2')], { rules: rules() }).ctx.warnings[0]).toMatch(/^The ledger has no event IDs/);
    expect(run([row('x1')], [sent('auto:run.jsonl:1'), sent('e2')], { rules: rules() }).ctx.warnings[0]).toMatch(/^No ledger ID matches/);
  });
});

describe('matchEvents: never sent, and not sent yet', () => {
  it('an event with no request is confirmed never sent, and explains its units', () => {
    const { drafts, explained } = run([row('e1'), row('e2', { quantity: '3' })], [sent('e1', { timestamp: '2026-01-20T00:00:00Z' })]);
    expect(drafts).toEqual([{
      category: 'missing_usage', confidence: 'confirmed', customer: 'a', key: 'e2', cause: 'never_sent', title: 'Event e2 was never sent to the provider',
      expected: '3', actual: '0', measure: 'units', units: '3',
      evidence: [{ kind: 'ledger', ref: 'e2', detail: 'a: 3 at 2026-01-10T00:00:00Z' }, { kind: 'submitted', ref: 'e2', detail: 'no request with this identifier was sent' }],
    }]);
    expect(explained).toEqual({ a: '3' });
  });

  it('several ledger events under one missing identifier are one finding per customer', () => {
    const { drafts } = run([row('e1'), row('dup', { quantity: '1' }), row('dup', { quantity: '2', timestamp: undefined }), row('dup', { customer: 'b', quantity: '4' })], [sent('e1', { timestamp: '2026-01-20T00:00:00Z' })]);
    expect(drafts.map((d) => [d.customer, d.title, d.units, d.evidence.map((e) => e.detail)])).toEqual([
      ['a', '2 events with identifier dup were never sent to the provider', '3', ['a: 1 at 2026-01-10T00:00:00Z', 'a: 2', 'no request with this identifier was sent']],
      ['b', '1 events with identifier dup were never sent to the provider', '4', ['b: 4 at 2026-01-10T00:00:00Z', 'no request with this identifier was sent']],
    ]);
  });

  it('after the send log\'s last arrival: potential, kept for the totals to decide, with a warning', () => {
    const log = [sent('e1', { receivedAt: '2026-01-10T00:00:05Z' })];
    const { drafts, out, ctx } = run([row('e1'), row('late1', { timestamp: '2026-01-15T00:00:00Z' }), row('late2', { timestamp: '2026-01-16T00:00:00Z' })], log);
    expect(drafts.map((d) => [d.key, d.confidence, d.evidence[1]])).toEqual([
      ['late1', 'potential', { kind: 'submitted', ref: 'late1', detail: 'not in the send log, which ends at 2026-01-10T00:00:05Z, before this event' }],
      ['late2', 'potential', { kind: 'submitted', ref: 'late2', detail: 'not in the send log, which ends at 2026-01-10T00:00:05Z, before this event' }],
    ]);
    expect([...out.afterLog.get('a')!].map((d) => d.key)).toEqual(['late1', 'late2']);
    expect(ctx.warnings).toEqual(['The send log ends at 2026-01-10T00:00:05Z, but the ledger has 2 later events that are not in it. They are potential, not confirmed, unless what the provider counted shows them missing. If the send log was copied before the ledger, copy both at the same time; if not, sending stopped at 2026-01-10T00:00:05Z.']);
    const one = run([row('e1'), row('late1', { timestamp: '2026-01-15T00:00:00Z' })], log);
    expect(one.ctx.warnings[0]).toContain('the ledger has 1 later event that is not in it.');
  });

  it('without arrival times the log ends at its newest event; an empty log says so', () => {
    const { drafts } = run([row('e1'), row('x', { timestamp: '2026-01-12T00:00:00Z' })], [sent('e1', { receivedAt: '2026-01-11T00:00:00Z', arrivalAssumed: true })]);
    expect(drafts[0]!.evidence[1]!.detail).toBe('not in the send log, which ends at 2026-01-10T00:00:00Z, before this event');
    const empty = run([row('x')], [sent('adj', { status: 'adjustment' })]);
    expect(empty.drafts.map((d) => [d.confidence, d.evidence[1]!.detail])).toEqual([['potential', 'not in the send log, which is empty']]);
  });

  it('newer than the log and younger than its slowest delivery: not sent yet, not lost', () => {
    const log = [sent('e1', { timestamp: '2026-01-30T00:00:00Z', receivedAt: '2026-01-30T02:00:00Z' })];
    const { drafts, explained, ctx } = run([row('e1', { timestamp: '2026-01-30T00:00:00Z' }), row('fresh', { timestamp: '2026-01-31T23:00:00Z' })], log, { detectedAt: '2026-02-01T00:00:00Z' });
    expect(drafts).toEqual([{
      category: 'delayed_usage', confidence: 'potential', customer: 'a', key: 'fresh', cause: 'not_yet_sent',
      title: "Event fresh is not in the send log yet: it happened after the log's last event (2026-01-30T02:00:00Z)", expected: '5', actual: '0', measure: 'units', units: '5',
      evidence: [{ kind: 'ledger', ref: 'fresh', detail: 'a: 5 at 2026-01-31T23:00:00Z' }, { kind: 'submitted', ref: 'fresh', detail: 'the send log ends at 2026-01-30T02:00:00Z; events take up to 2h to arrive' }],
    }]);
    expect(explained).toEqual({ a: '5' });
    expect(ctx.warnings).toEqual([]);
    // Older than the slowest delivery: no longer in flight.
    expect(run([row('e1', { timestamp: '2026-01-30T00:00:00Z' }), row('old', { timestamp: '2026-01-31T21:00:00Z' })], log, { detectedAt: '2026-02-01T00:00:00Z' }).drafts[0]!.cause).toBe('never_sent');
  });
});

describe('matchEvents: sent under another identifier', () => {
  it('counted under another identifier: billed, investigate, explains nothing', () => {
    const { drafts, explained } = run([row('e1'), row('orig')], [sent('e1', { timestamp: '2026-01-20T00:00:00Z' }), sent('retry_9', { ref: 'log:4' })]);
    expect(drafts).toEqual([{
      category: 'identifier_mismatch', confidence: 'investigate', customer: 'a', key: 'orig', cause: 'identifier_mismatch',
      title: 'Event orig was sent under identifier retry_9 instead (same customer, quantity and time); it was billed, but retries made with a new identifier can bill it twice',
      expected: '5', actual: '5', measure: 'units', units: '0',
      evidence: [{ kind: 'ledger', ref: 'orig', detail: 'a: 5 at 2026-01-10T00:00:00Z' }, { kind: 'submitted', ref: 'log:4', detail: 'a: 5 at 2026-01-10T00:00:00Z, identifier retry_9 → counted: ok' }],
    }]);
    expect(explained).toEqual({});
  });

  it('refused under another identifier: potential, kept for the provider total to confirm', () => {
    const { drafts, out } = run([row('e1'), row('orig')], [sent('e1', { timestamp: '2026-01-20T00:00:00Z' }), sent('retry_9', { status: 'rejected', reason: 'too_old', message: 'no' })]);
    expect(drafts.map((d) => [d.cause, d.confidence, d.title, d.evidence.length])).toEqual([['dropped:rejected:too_old', 'potential', 'Event orig was sent under identifier retry_9 and the provider would not count it (rejected: too_old)', 3]]);
    expect(out.modelDropped.get('a')!.map((d) => d.key)).toEqual(['orig']);
    const noReason = run([row('e1'), row('orig')], [sent('e1', { timestamp: '2026-01-20T00:00:00Z' }), sent('retry_9', { status: 'rejected' })]).drafts[0]!;
    expect([noReason.cause, noReason.title]).toEqual(['dropped:rejected', 'Event orig was sent under identifier retry_9 and the provider would not count it (rejected)']);
  });

  it('one stray request is matched to one ledger event only', () => {
    const { drafts } = run([row('e1', { timestamp: '2026-01-20T00:00:00Z' }), row('o1'), row('o2')], [sent('e1', { timestamp: '2026-01-20T00:00:00Z' }), sent('r1')]);
    expect(drafts.map((d) => [d.key, d.cause])).toEqual([['o1', 'identifier_mismatch'], ['o2', 'never_sent']]);
  });
});

describe('matchEvents: shared identifiers, wrong customers, wrong quantities, repeats', () => {
  it('ledger events sharing an identifier: the provider keeps one per counted request and drops the rest', () => {
    const { drafts, explained, out } = run([row('s', { quantity: '1' }), row('s', { quantity: '2' }), row('s', { quantity: '3' })], [sent('s', { quantity: '1' })]);
    expect(drafts).toEqual([{
      category: 'missing_usage', confidence: 'potential', customer: 'a', key: 's:shared', cause: 'shared_identifier',
      title: '3 usage events share identifier s; the provider keeps 1 and drops 2 as duplicates', expected: '6', actual: '1', measure: 'units', units: '5',
      evidence: [
        { kind: 'ledger', ref: 's', detail: 'a: 1 at 2026-01-10T00:00:00Z' }, { kind: 'ledger', ref: 's', detail: 'a: 2 at 2026-01-10T00:00:00Z' }, { kind: 'ledger', ref: 's', detail: 'a: 3 at 2026-01-10T00:00:00Z' },
        { kind: 'submitted', ref: 's', detail: 'a: 1 at 2026-01-10T00:00:00Z → counted: ok' },
        { kind: 'model', ref: 'meter model', detail: 'the provider deduplicates by identifier: distinct events need distinct identifiers' },
      ],
    }]);
    expect(explained).toEqual({ a: '5' });
    expect(out.modelDropped.get('a')).toHaveLength(1);
    const twice = run([row('s', { quantity: '1' }), row('s', { quantity: '2' }), row('s', { quantity: '3' })], [sent('s', { quantity: '1' }), sent('s', { quantity: '2' })]).drafts;
    expect(twice.map((d) => [d.title, d.units])).toEqual([['3 usage events share identifier s; the provider keeps 2 and drops 1 as duplicates', '3']]);
    const none = run([row('s', { quantity: '1' }), row('s', { quantity: '2' })], [sent('s', { quantity: '1', status: 'rejected' })]).drafts;
    expect(none.map((d) => [d.cause, d.title])).toEqual([['shared_identifier', '2 usage events share identifier s; the provider keeps 1 and drops 1 as duplicates'], ['dropped:rejected', 'Event s was sent but the provider would not count it (rejected)']]);
  });

  it('billed to the wrong customer: one finding each side, explained both ways', () => {
    const { drafts, explained } = run([row('w', { quantity: '4' })], [sent('w', { customer: 'b', quantity: '4', ref: 'log:2' })], { customersMapped: true });
    expect(drafts.map((d) => [d.customer, d.key, d.title, d.expected, d.actual, d.units])).toEqual([
      ['a', 'w:log:2:from', 'Event w belongs to a but was billed to b', '4', '0', '4'],
      ['b', 'w:log:2:to', 'b was billed for event w, which belongs to a', '0', '4', '-4'],
    ]);
    expect(drafts[0]!.evidence).toEqual([{ kind: 'ledger', ref: 'w', detail: 'a: 4 at 2026-01-10T00:00:00Z' }, { kind: 'submitted', ref: 'log:2', detail: 'b: 4 at 2026-01-10T00:00:00Z → counted: ok' }]);
    expect(explained).toEqual({ a: '4', b: '-4' });
    expect(run([row('w')], [sent('w', { customer: 'b' })], { customersMapped: true }).drafts[0]!.key).toBe('w::from');
  });

  it('counted more often than the ledger has events: resent after the duplicate window', () => {
    const { drafts, explained } = run([row('r', { quantity: '2' })], [sent('r', { quantity: '2' }), sent('r', { quantity: '2' }), sent('r', { quantity: '2' })]);
    expect(drafts.map((d) => [d.cause, d.title, d.expected, d.actual, d.units, d.evidence.length])).toEqual([['resent_after_window', "Event r was counted 3 times for 1 ledger event (resent after the provider's duplicate window)", '2', '6', '-4', 4]]);
    expect(explained).toEqual({ a: '-4' });
    const two = run([row('r', { quantity: '2' }), row('r', { quantity: '2' })], [sent('r', { quantity: '2' }), sent('r', { quantity: '2' }), sent('r', { quantity: '2' })]).drafts;
    expect(two.map((d) => d.title)).toEqual(["Event r was counted 3 times for 2 ledger events (resent after the provider's duplicate window)"]);
  });

  it('sent with another quantity: confirmed, the difference explained', () => {
    const { drafts, explained } = run([row('q', { quantity: '10' })], [sent('q', { quantity: '7' })]);
    expect(drafts).toEqual([{
      category: 'quantity_mismatch', confidence: 'confirmed', customer: 'a', key: 'q:quantity', cause: 'wrong_quantity', title: 'Event q was sent with quantity 7; the ledger says 10',
      expected: '10', actual: '7', measure: 'units', units: '3', evidence: [{ kind: 'ledger', ref: 'q', detail: 'a: 10 at 2026-01-10T00:00:00Z' }, { kind: 'submitted', ref: 'q', detail: 'a: 7 at 2026-01-10T00:00:00Z → counted: ok' }],
    }]);
    expect(explained).toEqual({ a: '3' });
    expect(run([row('q', { quantity: '10' })], [sent('q', { quantity: '10.0' })]).drafts).toEqual([]);
  });
});

describe('matchEvents: sent but not counted', () => {
  it("the model's prediction is potential, kept for the provider total", () => {
    const { drafts, out, explained } = run([row('d')], [sent('d', { status: 'rejected', reason: 'invalid_customer', message: 'nope' })]);
    expect(drafts).toEqual([{
      category: 'missing_usage', confidence: 'potential', customer: 'a', key: 'd', cause: 'dropped:rejected:invalid_customer',
      title: 'Event d was sent but the provider would not count it (rejected: invalid_customer)', expected: '5', actual: '0', measure: 'units', units: '5',
      evidence: [{ kind: 'ledger', ref: 'd', detail: 'a: 5 at 2026-01-10T00:00:00Z' }, { kind: 'submitted', ref: 'd', detail: 'a: 5 at 2026-01-10T00:00:00Z → rejected: nope' }, { kind: 'model', ref: 'meter model', detail: "outcome predicted by Kirbege's model of the provider's rules" }],
    }]);
    expect(out.modelDropped.get('a')).toHaveLength(1);
    expect(explained).toEqual({ a: '5' });
  });

  it("in the provider's own error report: confirmed, the reason in plain words", () => {
    const { drafts, out } = run([row('d')], [sent('d', { status: 'rejected', reason: 'stripe:customer_not_found', reportedBy: 'stripe meter errors' })]);
    expect(drafts.map((d) => [d.confidence, d.title, d.evidence[2]])).toEqual([['confirmed', 'Event d was sent but the provider rejected it (customer_not_found)', { kind: 'provider_rejected', ref: 'stripe meter errors', detail: "the provider's own error report lists this identifier as invalid" }]]);
    expect(out.modelDropped.size).toBe(0);
    const http = run([row('d')], [sent('d', { status: 'rejected', reason: 'http:400', reportedBy: 'send', refusedOnSend: true, message: 'bad request' })]).drafts[0]!;
    expect([http.title, http.evidence[2]!.detail]).toEqual(['Event d was sent but the provider rejected it (HTTP 400)', 'the provider answered the request with an error: bad request']);
    const plainStatus = run([row('d')], [sent('d', { status: 'rejected', reportedBy: 'x' })]).drafts[0]!;
    expect(plainStatus.title).toBe('Event d was sent but the provider rejected it (rejected)');
    // A resend that is not in the report may have been accepted: not confirmed.
    const resent = run([row('d')], [sent('d', { status: 'rejected', reportedBy: 'x' }), sent('d', { status: 'rejected' })]).drafts[0]!;
    expect(resent.confidence).toBe('potential');
  });

  it('arrived outside the window the period is billed from: delayed usage', () => {
    for (const [over, words] of [[{ status: 'late' }, 'late'], [{ status: 'outside_period' }, 'outside_period'], [{ status: 'rejected', reason: 'too_old' }, 'rejected: too_old'], [{ status: 'rejected', reason: 'stripe:timestamp_too_far_in_past' }, 'rejected: stripe:timestamp_too_far_in_past']] as const) {
      const d = run([row('d')], [sent('d', over as Partial<SubmittedEvent>)]).drafts[0]!;
      expect([d.category, d.title], words).toEqual(['delayed_usage', `Event d was sent but arrived outside the window the provider bills this period from (${words})`]);
    }
  });

  it('the request for the same customer is the one reported when several were sent', () => {
    const d = run([row('d')], [sent('d', { customer: 'b', status: 'rejected', reason: 'x' }), sent('d', { status: 'rejected', reason: 'y' })]).drafts[0]!;
    expect(d.cause).toBe('dropped:rejected:y');
  });

  it('late events the provider counts but invoices nowhere: kept for the invoice check', () => {
    const { drafts, out, explained } = run([row('l')], [sent('l', { status: 'late' })], { rules: rules('counted_not_billed', 'metronome') });
    expect(drafts).toEqual([{
      category: 'delayed_usage', confidence: 'potential', customer: 'a', key: 'l', cause: 'late_not_invoiced',
      title: "Event l reached Metronome after this period's invoice was finalized: counted, but not billed", expected: '5', actual: '0', measure: 'units', units: '5',
      evidence: [{ kind: 'ledger', ref: 'l', detail: 'a: 5 at 2026-01-10T00:00:00Z' }, { kind: 'submitted', ref: 'l', detail: 'a: 5 at 2026-01-10T00:00:00Z → late: ok' }, { kind: 'model', ref: 'meter model', detail: 'Metronome counts events that arrive after the invoice is finalized in its usage totals, but bills them on no invoice' }],
    }]);
    expect(out.lateNotInvoiced.get('a')).toHaveLength(1);
    expect(explained).toEqual({});
    expect(run([row('l')], [sent('l', { status: 'late' })], { rules: rules('counted_not_billed', 'acme') }).drafts[0]!.title).toContain('reached the provider after');
    // Reported late by the provider itself: a confirmed refusal, not a late count.
    expect(run([row('l')], [sent('l', { status: 'late', reportedBy: 'x' })], { rules: rules('counted_not_billed') }).drafts[0]!.confidence).toBe('confirmed');
  });

  it('late events billed on the next invoice are not lost: noted, not reported', () => {
    const one = run([row('l')], [sent('l', { status: 'late' })], { rules: rules('billed_next_period') });
    expect(one.drafts).toEqual([]);
    expect(one.ctx.notChecked).toEqual(["1 event reached Stripe after this period's invoice: it bills it on the next invoice, so it is not reported as lost. Check the next invoice."]);
    const two = run([row('l'), row('m')], [sent('l', { status: 'late' }), sent('m', { status: 'late' })], { rules: rules('billed_next_period', 'orb') });
    expect(two.ctx.notChecked).toEqual(["2 events reached Orb after this period's invoice: it bills them on the next invoice, so they are not reported as lost. Check the next invoice."]);
  });
});

describe('matchEvents: counted events the ledger does not know', () => {
  it('a retry under a new identifier repeats a counted ledger event: counted twice', () => {
    const { drafts, explained } = run([row('orig')], [sent('orig'), sent('retry', { ref: 'log:9' })]);
    expect(drafts).toEqual([{
      category: 'duplicate_usage', confidence: 'potential', customer: 'a', key: 'retry', cause: 'retry_new_identifier',
      title: 'Event retry repeats ledger event orig (same customer, quantity and time) under a new identifier, so it was counted twice', expected: '0', actual: '5', measure: 'units', units: '-5',
      evidence: [{ kind: 'ledger', ref: 'orig', detail: 'the original, already counted' }, { kind: 'submitted', ref: 'log:9', detail: 'a: 5 at 2026-01-10T00:00:00Z, identifier retry → counted' }],
    }]);
    expect(explained).toEqual({ a: '-5' });
  });

  it('otherwise it was billed but is not in the ledger; requests not counted are left alone', () => {
    const { drafts, explained } = run([row('e1')], [sent('e1'), sent('ghost', { customer: 'b', quantity: '2', timestamp: '2026-01-11T00:00:00Z' }), sent('ghost2', { status: 'rejected', timestamp: '2026-01-12T00:00:00Z' })]);
    expect(drafts.map((d) => [d.category, d.confidence, d.customer, d.title, d.units])).toEqual([['not_in_ledger', 'investigate', 'b', 'Event ghost was billed but is not in the ledger', '-2']]);
    expect(explained).toEqual({ b: '-2' });
    // A ledger event that was never counted is no original to repeat: a counted send of another size is not in the ledger.
    const uncounted = run([row('orig')], [sent('orig', { status: 'rejected' }), sent('retry', { quantity: '7', timestamp: '2026-01-10T00:00:00Z' })]).drafts;
    expect(uncounted.map((d) => d.cause)).toEqual(['dropped:rejected', 'not_in_ledger']);
    // One of the same size and time is the event itself, accepted the second time: it was billed (2026-12-16 review).
    const again = run([row('orig')], [sent('orig', { status: 'rejected' }), sent('retry', { timestamp: '2026-01-10T00:00:00Z' })]).drafts;
    expect(again.map((d) => [d.cause, d.confidence, d.units])).toEqual([['identifier_mismatch', 'investigate', '0']]);
  });
});

describe('matchEvents: the finer points (B3)', () => {
  it("a 'last' meter: an event with no readable time counts as oldest; on a tie the later request wins", () => {
    const totals = (events: SubmittedEvent[]) => run([], events, { aggregation: 'last' }).out.modelTotals.get('a')!.toString();
    expect(totals([sent('e1', { quantity: '9' }), sent('e2', { quantity: '4', timestamp: 'bad' })])).toBe('9');
    expect(totals([sent('e1', { quantity: '9' }), sent('e2', { quantity: '4' })])).toBe('4');
  });

  it('the send log ends at its latest arrival, and the slowest delivery in it sets how long an event may be on its way', () => {
    const log = [
      sent('e2', { timestamp: '2026-01-30T10:00:00Z', receivedAt: '2026-01-30T12:00:00Z' }),
      sent('e1', { timestamp: '2026-01-30T09:00:00Z', receivedAt: '2026-01-30T09:00:05Z' }),
      sent('e3', { timestamp: '2026-01-30T09:30:00Z', receivedAt: 'garbage' }),
    ];
    const ledger = (id: string, t: string) => row(id, { timestamp: t });
    const base = [ledger('e1', '2026-01-30T09:00:00Z'), ledger('e2', '2026-01-30T10:00:00Z'), ledger('e3', '2026-01-30T09:30:00Z')];
    // 30 minutes after the log's end, 2 hours of slowest delivery: still on its way.
    const fresh = run([...base, ledger('f', '2026-01-30T12:30:00Z')], log, { detectedAt: '2026-01-30T13:00:00Z' }).drafts;
    expect(fresh.map((d) => [d.cause, d.evidence[1]!.detail])).toEqual([['not_yet_sent', 'the send log ends at 2026-01-30T12:00:00Z; events take up to 2h to arrive']]);
    // Exactly the slowest delivery old: still on its way; a second older: not.
    expect(run([...base, ledger('f', '2026-01-30T12:30:00Z')], log, { detectedAt: '2026-01-30T14:30:00Z' }).drafts[0]!.cause).toBe('not_yet_sent');
    expect(run([...base, ledger('f', '2026-01-30T12:30:00Z')], log, { detectedAt: '2026-01-30T14:30:01Z' }).drafts[0]!.confidence).toBe('potential');
    // At the log's end exactly: inside the log's evidence, so never sent and confirmed.
    expect(run([...base, ledger('f', '2026-01-30T12:00:00Z')], log, { detectedAt: '2026-01-30T13:00:00Z' }).drafts.map((d) => [d.cause, d.confidence])).toEqual([['never_sent', 'confirmed']]);
  });

  it('at least an hour may pass before an event counts as missing, however fast the log was', () => {
    const log = [sent('e1', { timestamp: '2026-01-30T09:00:00Z', receivedAt: '2026-01-30T09:00:01Z' })];
    const d = run([row('e1', { timestamp: '2026-01-30T09:00:00Z' }), row('f', { timestamp: '2026-01-30T09:30:00Z' })], log, { detectedAt: '2026-01-30T10:00:00Z' }).drafts;
    expect(d.map((x) => [x.cause, x.evidence[1]!.detail])).toEqual([['not_yet_sent', 'the send log ends at 2026-01-30T09:00:01Z; events take up to 1h to arrive']]);
  });

  it('without arrival times the log ends at its newest readable event', () => {
    const d = run([row('e1'), row('x', { timestamp: '2026-01-11T00:00:00Z' })], [sent('e1'), sent('e9', { timestamp: 'bad', status: 'rejected' })]).drafts;
    expect(d.find((x) => x.key === 'x')!.evidence[1]!.detail).toBe('not in the send log, which ends at 2026-01-10T00:00:00Z, before this event');
  });

  it('a ledger row without a time is never "after the log", and never proof: potential never sent, not kept for the totals', () => {
    const { drafts, out } = run([row('e1'), row('x', { timestamp: undefined })], [sent('e1')]);
    expect(drafts.map((d) => [d.key, d.confidence])).toEqual([['x', 'potential']]);
    expect(out.afterLog.size).toBe(0);
  });

  it('a request under a ledger ID is never taken for another event sent under a new identifier', () => {
    const d = run([row('e1'), row('o1')], [sent('e1')]).drafts;
    expect(d.map((x) => [x.key, x.cause])).toEqual([['o1', 'never_sent']]);
  });

  it('a refusal under another identifier states the model as evidence and explains the units', () => {
    const { drafts, explained } = run([row('e1', { timestamp: '2026-01-20T00:00:00Z' }), row('orig')], [sent('e1', { timestamp: '2026-01-20T00:00:00Z' }), sent('r9', { status: 'rejected', message: 'no' })]);
    expect(drafts[0]!.evidence).toEqual([
      { kind: 'ledger', ref: 'orig', detail: 'a: 5 at 2026-01-10T00:00:00Z' },
      { kind: 'submitted', ref: 'r9', detail: 'a: 5 at 2026-01-10T00:00:00Z, identifier r9 → rejected: no' },
      { kind: 'model', ref: 'meter model', detail: "outcome predicted by Kirbege's model of the provider's rules" },
    ]);
    expect(explained).toEqual({ a: '5' });
  });

  it('once counted under another identifier, a further copy is a retry that counted twice', () => {
    const d = run([row('e1', { timestamp: '2026-01-20T00:00:00Z' }), row('o1')], [sent('e1', { timestamp: '2026-01-20T00:00:00Z' }), sent('r1'), sent('r2')]).drafts;
    expect(d.map((x) => [x.key, x.cause, x.evidence[0]?.ref])).toEqual([['o1', 'identifier_mismatch', 'o1'], ['r2', 'retry_new_identifier', 'o1']]);
  });

  it('a shared identifier across customers: each customer\'s finding counts only its own rows', () => {
    const d = run([row('s', { quantity: '1' }), row('s', { customer: 'b', quantity: '2' }), row('s', { quantity: '3' })], [sent('s', { quantity: '1' })]).drafts;
    expect(d.map((x) => [x.customer, x.expected, x.actual, x.units])).toEqual([['b', '2', '0', '2'], ['a', '4', '1', '3']]);
  });

  it('counted for the right customer and for another: the owner was billed, so only the other side is a finding', () => {
    const d = run([row('w')], [sent('w', { customer: 'b' }), sent('w')]).drafts;
    expect(d.map((x) => [x.customer, x.key, x.cause])).toEqual([['b', 'w::to', 'wrong_customer']]);
  });

  it('two copies billed to other customers: the owner lost the event once', () => {
    const d = run([row('w')], [sent('w', { customer: 'b', ref: 'r1' }), sent('w', { customer: 'c', ref: 'r2' })], { customersMapped: true }).drafts;
    expect(d.map((x) => [x.customer, x.key])).toEqual([['a', 'w:r1:from'], ['b', 'w:r1:to'], ['c', 'w:r2:to']]);
  });

  it('late and refused attempts together are one late count: the provider has the event once', () => {
    const d = run([row('l')], [sent('l', { status: 'late' }), sent('l', { status: 'rejected' })], { rules: rules('counted_not_billed') }).drafts;
    expect(d.map((x) => [x.cause, x.category, x.confidence])).toEqual([['late_not_invoiced', 'delayed_usage', 'potential']]);
  });

  it('only a leading "stripe:" or "http:" is reworded in a rejection reason', () => {
    const d = run([row('d')], [sent('d', { status: 'rejected', reason: 'invalid stripe:customer http:1', reportedBy: 'x' })]).drafts[0]!;
    expect(d.title).toBe('Event d was sent but the provider rejected it (invalid stripe:customer http:1)');
  });

  it('a repeat after the duplicate window names its key; billed but not in the ledger states its request', () => {
    expect(run([row('r', { quantity: '2' })], [sent('r', { quantity: '2' }), sent('r', { quantity: '2' })]).drafts.map((x) => x.key)).toEqual(['r:same-id']);
    const n = run([row('e1')], [sent('e1'), sent('ghost', { quantity: '2', timestamp: '2026-01-11T00:00:00Z', ref: 'log:7' })]).drafts[0]!;
    expect([n.expected, n.actual, n.evidence]).toEqual(['0', '2', [{ kind: 'submitted', ref: 'log:7', detail: 'a: 2 at 2026-01-11T00:00:00Z, identifier ghost → counted' }]]);
  });
});

describe('matchEvents: usage the ledger marks as not billable', () => {
  it('a billed event the ledger holds with billable = false is a confirmed finding of its own, not "not in the ledger"', () => {
    const ledger = [row('e1'), row('failed-1', { billable: false })];
    const { drafts, explained } = run(ledger.filter((r) => r.billable !== false), [sent('e1'), sent('failed-1')], { usage: ledger });
    expect(drafts).toEqual([{
      category: 'non_billable_usage', confidence: 'confirmed', customer: 'a', key: 'failed-1', cause: 'billed_non_billable',
      title: 'Event failed-1 was billed, but your records mark it as not billable',
      expected: '0', actual: '5', measure: 'units', units: '-5',
      evidence: [
        { kind: 'ledger', ref: 'failed-1', detail: 'a: 5 at 2026-01-10T00:00:00Z, billable = false' },
        { kind: 'submitted', ref: 'failed-1', detail: 'a: 5 at 2026-01-10T00:00:00Z, identifier failed-1 → counted' },
      ],
    }]);
    expect(explained).toEqual({ a: '-5' });
  });

  it('a non-billable row that was not sent, or that was dropped, raises nothing', () => {
    const ledger = [row('e1'), row('free-1', { billable: false }), row('free-2', { billable: false })];
    const { drafts } = run([ledger[0]!], [sent('e1'), sent('free-2', { status: 'rejected' })], { usage: ledger });
    expect(drafts).toEqual([]);
  });

  it('an identifier that is billable in another row is matched as usual', () => {
    const ledger = [row('e1'), row('e1', { billable: false, quantity: '9' })];
    const { drafts } = run([ledger[0]!], [sent('e1')], { usage: ledger });
    expect(drafts).toEqual([]);
  });
});

describe('matchEvents: a send repeated with more units than the one counted', () => {
  const grown = (events: SubmittedEvent[], over: Partial<AssuranceInput> = {}) =>
    Object.fromEntries([...run([row(undefined)], events, over).out.grown].map(([c, list]) => [c, list.map((g) => ({ ...g, counted: g.counted.toString(), resent: g.resent.toString() }))]));
  const at = '2026-01-10T00:00:00Z';
  const dup = (id: string, quantity: string, over: Partial<SubmittedEvent> = {}) => sent(id, { quantity, status: 'duplicate', ...over });

  it('keeps the largest repeat of each identifier, and where it was seen', () => {
    const events = [
      sent('g1'), dup('g1', '8', { ref: 'log:2' }), dup('g1', '9', { ref: 'log:3' }), dup('g1', '7', { ref: 'log:4' }), // the last is not the largest
      sent('g2'), sent('g2', { quantity: '6', status: 'rejected', refusedOnSend: true, reportedBy: 'send log response', ref: 'log:6' }),
      sent('g3', { customer: 'b' }), dup('g3', '10', { customer: 'b', timestamp: '2026-01-11T00:00:00Z' }),
    ];
    expect(grown(events)).toEqual({
      a: [{ id: 'g1', counted: '5', resent: '9', at, ref: 'log:3' }, { id: 'g2', counted: '5', resent: '6', at, ref: 'send log response' }],
      b: [{ id: 'g3', counted: '5', resent: '10', at: '2026-01-11T00:00:00Z', ref: 'g3' }],
    });
    // A meter that counts events, or keeps the last, loses nothing this way.
    for (const aggregation of ['count', 'last'] as const) expect(grown(events, { aggregation }), aggregation).toEqual({});
  });

  it('only what repeats a counted event of the same customer and was refused for it', () => {
    expect(grown([
      sent('same'), dup('same', '5'), dup('same', '4'), // no growth
      sent('other'), dup('other', '50', { customer: 'b' }),
      sent('model'), sent('model', { quantity: '9', status: 'rejected' }), // refused by the model's reading, not by the provider's answer
      sent('outside'), sent('outside', { quantity: '9', status: 'outside_period', refusedOnSend: true }),
      sent('never', { status: 'rejected' }), dup('never', '9'), // the first was never counted
      sent('again'), sent('again', { quantity: '9' }), // counted too: nothing lost
      sent('auto:1'), dup('auto:1', '9'), // the provider's own identifiers do not repeat
    ])).toEqual({});
  });
});

describe('matchEvents: where the send log ends', () => {
  const causes = (r: ReturnType<typeof run>) => r.drafts.map((d) => [d.key, d.cause, d.confidence]);

  it('is its latest arrival, in whatever order they were written', () => {
    const log = [sent('e1', { receivedAt: '2026-01-10T00:00:05Z' }), sent('e2', { receivedAt: '2026-01-20T00:00:05Z' }), sent('e3', { receivedAt: 'soon' }), sent('e4', { receivedAt: '2026-01-15T00:00:05Z' })];
    const inside = run([...['e1', 'e2', 'e3', 'e4'].map((id) => row(id)), row('gap', { timestamp: '2026-01-18T00:00:00Z' }), row('edge', { timestamp: '2026-01-20T00:00:05Z' })], log);
    expect(causes(inside)).toEqual([['gap', 'never_sent', 'confirmed'], ['edge', 'never_sent', 'confirmed']]);
    expect(inside.ctx.warnings).toEqual([]);
    expect(inside.out.absentFromLog.get('a')!.map((d) => d.key)).toEqual(['gap', 'edge']);
  });

  it('an event whose own time cannot be read says nothing about how slow deliveries are', () => {
    const log = [sent('e1', { receivedAt: '2026-01-30T00:00:05Z', timestamp: 'soon' })];
    const r = run([row('e1'), row('late', { timestamp: '2026-01-31T00:00:00Z' })], log);
    expect(causes(r)).toEqual([['late', 'never_sent', 'potential']]);
  });

  it('with no arrival times, nothing is called still on its way, and no end of the log is warned about', () => {
    const r = run([row('e1'), row('fresh', { timestamp: '2026-01-31T23:00:00Z' })], [sent('e1')], { detectedAt: '2026-01-31T23:30:00Z' });
    expect(causes(r)).toEqual([['fresh', 'never_sent', 'potential']]);
    expect(r.ctx.warnings).toEqual([]);
    // Nor does a log with no readable time end in 1970.
    expect(run([row('e1'), row('x')], [sent('e1', { timestamp: 'soon' })]).drafts[0]!.evidence[1]!.detail).not.toContain('1970');
  });

  it('an undated event that was not sent is not kept as missing from the log: it may be another period\'s', () => {
    const r = run([row('e1'), row('u', { timestamp: undefined })], [sent('e1')]);
    expect(causes(r)).toEqual([['u', 'never_sent', 'potential']]);
    expect([r.out.absentFromLog.size, r.out.afterLog.size]).toEqual([0, 0]);
  });

  it('a run with nothing left out notes nothing; a log of adjustments only is not "sent without an identifier"', () => {
    expect(run([row('e1')], [sent('e1')]).ctx.notChecked).toEqual([]);
    expect(run([row(undefined)], [sent('adj', { status: 'adjustment' })]).ctx.warnings).toEqual([expect.stringMatching(/^The ledger has no event IDs/)]);
  });
});

describe('matchEvents: rows that repeat one another', () => {
  const evidence = (q: string, n: number) => Array.from({ length: n }, () => ({ kind: 'ledger', ref: 'dup', detail: `a: ${q} at 2026-01-10T00:00:00Z` }));

  it('never sent: one is missing for certain, the others may be the export repeating it', () => {
    const { drafts, explained } = run([row('e1'), row('dup', { quantity: '2' }), row('dup', { quantity: '2' }), row('dup', { quantity: '2.0' })], [sent('e1', { timestamp: '2026-01-20T00:00:00Z' })]);
    expect(drafts).toEqual([
      { category: 'missing_usage', confidence: 'potential', customer: 'a', key: 'dup:repeated', cause: 'ledger_duplicate',
        title: '2 more rows repeat event dup exactly (same quantity and time) and were not sent either: repeated export rows, or distinct usage under one ID',
        expected: '4', actual: '0', measure: 'units', units: '4', evidence: [...evidence('2', 1), ...evidence('2.0', 1)] },
      { category: 'missing_usage', confidence: 'confirmed', customer: 'a', key: 'dup', cause: 'never_sent', title: 'Event dup was never sent to the provider',
        expected: '2', actual: '0', measure: 'units', units: '2', evidence: [...evidence('2', 2), ...evidence('2.0', 1), { kind: 'submitted', ref: 'dup', detail: 'no request with this identifier was sent' }] },
    ]);
    expect(explained).toEqual({ a: '6' });
    expect(run([row('e1'), row('dup'), row('dup')], [sent('e1', { timestamp: '2026-01-20T00:00:00Z' })]).drafts[0]!.title)
      .toBe('1 more row repeats event dup exactly (same quantity and time) and was not sent either: repeated export rows, or distinct usage under one ID');
  });

  it('sent: says how many the provider counted, and a provider total cannot settle it', () => {
    const { drafts, out, explained } = run([row('dup'), row('dup'), row('dup')], [sent('dup'), sent('dup')]);
    expect(drafts).toEqual([{
      category: 'missing_usage', confidence: 'potential', customer: 'a', key: 'dup:shared', cause: 'ledger_duplicate',
      title: '3 ledger rows repeat event dup exactly (same quantity and time); the provider counted 2: repeated export rows, or distinct usage under one ID that the provider dropped',
      expected: '15', actual: '10', measure: 'units', units: '5',
      evidence: [...evidence('5', 3), ...[1, 2].map(() => ({ kind: 'submitted', ref: 'dup', detail: 'a: 5 at 2026-01-10T00:00:00Z → counted: ok' })), { kind: 'model', ref: 'meter model', detail: 'the provider deduplicates by identifier: distinct events need distinct identifiers' }],
    }]);
    expect([out.modelDropped.size, explained]).toEqual([0, { a: '5' }]);
  });

  it('the same quantity and time for two customers is two events under one identifier, not a repeat', () => {
    const { drafts, out } = run([row('dup'), row('dup', { customer: 'b' })], [sent('dup')]);
    expect(drafts.map((d) => [d.customer, d.cause, d.title])).toEqual([['b', 'shared_identifier', '2 usage events share identifier dup; the provider keeps 1 and drops 1 as duplicates']]);
    expect(out.modelDropped.get('b')).toHaveLength(1);
  });

  it('a send under another identifier is one of them, and only the repeat is left; an event with no time is never paired', () => {
    const twice = run([row('e1', { quantity: '1' }), row('dup'), row('dup')], [sent('e1', { quantity: '1' }), sent('other')]);
    expect(twice.drafts.map((d) => [d.key, d.cause, d.confidence])).toEqual([['dup:repeated', 'ledger_duplicate', 'potential'], ['dup', 'identifier_mismatch', 'investigate']]);
    const undated = run([row('e1', { quantity: '1' }), row('u', { timestamp: undefined })], [sent('e1', { quantity: '1' }), sent('other', { timestamp: 'soon' })]);
    expect(undated.drafts.map((d) => [d.key, d.cause])).toEqual([['u', 'never_sent'], ['other', 'not_in_ledger']]);
  });
});

describe('matchEvents: whole findings', () => {
  const inLedger = (ref: string, detail: string) => ({ kind: 'ledger', ref, detail });

  it('refused under another identifier', () => {
    expect(run([row('e1', { quantity: '1' }), row('r')], [sent('e1', { quantity: '1' }), sent('r-2', { status: 'rejected', reason: 'too_old', message: 'no' })]).drafts).toEqual([{
      category: 'missing_usage', confidence: 'potential', customer: 'a', key: 'r', cause: 'dropped:rejected:too_old',
      title: 'Event r was sent under identifier r-2 and the provider would not count it (rejected: too_old)', expected: '5', actual: '0', measure: 'units', units: '5',
      evidence: [inLedger('r', 'a: 5 at 2026-01-10T00:00:00Z'), { kind: 'submitted', ref: 'r-2', detail: 'a: 5 at 2026-01-10T00:00:00Z, identifier r-2 → rejected: no' }, { kind: 'model', ref: 'meter model', detail: "outcome predicted by Kirbege's model of the provider's rules" }],
    }]);
  });

  it('billed to the wrong customer', () => {
    const evidence = [inLedger('w', 'a: 5 at 2026-01-10T00:00:00Z'), { kind: 'submitted', ref: 'log:1', detail: 'b: 6 at 2026-01-10T00:00:00Z → counted: ok' }];
    expect(run([row('w')], [sent('w', { customer: 'b', quantity: '6', ref: 'log:1' })], { customersMapped: true }).drafts).toEqual([
      { category: 'customer_attribution', confidence: 'confirmed', customer: 'a', key: 'w:log:1:from', cause: 'wrong_customer', title: 'Event w belongs to a but was billed to b', expected: '5', actual: '0', measure: 'units', units: '5', evidence },
      { category: 'customer_attribution', confidence: 'confirmed', customer: 'b', key: 'w:log:1:to', cause: 'wrong_customer', title: 'b was billed for event w, which belongs to a', expected: '0', actual: '6', measure: 'units', units: '-6', evidence },
    ]);
  });

  it('counted again after the duplicate window: kept for the provider\'s count to settle', () => {
    const { drafts, out } = run([row('r')], [sent('r'), sent('r', { ref: 'log:2' })]);
    expect(drafts).toEqual([{
      category: 'duplicate_usage', confidence: 'potential', customer: 'a', key: 'r:same-id', cause: 'resent_after_window', title: "Event r was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
      expected: '5', actual: '10', measure: 'units', units: '-5',
      evidence: [inLedger('r', 'a: 5 at 2026-01-10T00:00:00Z'), ...['r', 'log:2'].map((ref) => ({ kind: 'submitted', ref, detail: 'a: 5 at 2026-01-10T00:00:00Z → counted: ok' }))],
    }]);
    expect(out.modelExcess.get('a')!.map((d) => d.key)).toEqual(['r:same-id']);
  });

  it('counted and unknown to the ledger: units, and kept for the provider\'s count to settle', () => {
    const { drafts, out } = run([row('e1')], [sent('e1'), sent('ghost', { quantity: '2' })]);
    expect(drafts.map((d) => [d.key, d.measure, d.units])).toEqual([['ghost', 'units', '-2']]);
    expect(out.modelExcess.get('a')!.map((d) => d.key)).toEqual(['ghost']);
  });

  it('a retry is named after the first of two ledger events alike', () => {
    expect(run([row('e1'), row('e2')], [sent('e1'), sent('e2'), sent('e3')]).drafts.map((d) => d.title)).toEqual(['Event e3 repeats ledger event e1 (same customer, quantity and time) under a new identifier, so it was counted twice']);
  });

  it('not billable, with no time in the ledger', () => {
    const ledger = [row('e1'), row('free', { billable: false, timestamp: undefined })];
    expect(run([ledger[0]!], [sent('e1'), sent('free')], { usage: ledger }).drafts[0]!.evidence[0]).toEqual(inLedger('free', 'a: 5, billable = false'));
  });
});

describe('matchEvents: usage that moved from one period to the next', () => {
  const shifted = { status: 'outside_period' as const, reason: 'after_period', timestamp: '2026-02-01T00:00:10Z', message: 'next' };

  it('dated in the next period by the send: billed there; only when the model says so and it was otherwise accepted', () => {
    const one = (over: Partial<SubmittedEvent>, ledger = row('s')) => run([ledger], [sent('s', { ...shifted, ...over })]).drafts[0]!;
    expect(one({})).toMatchObject({ cause: 'billed_next_period', confidence: 'potential', title: 'Event s happened in this period (2026-01-10T00:00:00Z) and was sent dated 2026-02-01T00:00:10Z, in the next: the provider bills it there, not here' });
    expect(one({}, row('s', { timestamp: undefined })).title).toContain('happened in this period (undated)');
    // In the provider's own error report, or refused: it is billed nowhere.
    expect(one({ reportedBy: 'errors.json' })).toMatchObject({ cause: 'dropped:outside_period:after_period', confidence: 'confirmed' });
    expect(one({ status: 'rejected' })).toMatchObject({ cause: 'dropped:rejected:after_period', confidence: 'potential' });
  });

  it('dated in the period before by the ledger, and billed here: the same usage a period late', () => {
    const before = row('p', { timestamp: '2025-12-31T23:59:50Z' });
    const one = (extra: AppUsageRecord[], event: Partial<SubmittedEvent> = {}) => {
      const { drafts, out } = run([row('e1')], [sent('e1'), sent('p', { quantity: '7', timestamp: '2026-01-01T00:00:05Z', ...event })], { usage: [row('e1'), ...extra] });
      expect(out.modelExcess.get(event.customer ?? 'a')).toHaveLength(1);
      return drafts[0]!;
    };
    expect(one([before, { ...before, timestamp: '2025-12-30T00:00:00Z' }])).toEqual({
      category: 'delayed_usage', confidence: 'investigate', customer: 'a', key: 'p', cause: 'billed_from_previous_period',
      title: 'Event p is billed in this period, and your ledger dates it 2025-12-31T23:59:50Z, in the period before: the same usage, billed a period late',
      expected: '0', actual: '7', measure: 'units', units: '-7',
      evidence: [inLedger('p', 'a: 5 at 2025-12-31T23:59:50Z, before this period'), { kind: 'submitted', ref: 'p', detail: 'a: 7 at 2026-01-01T00:00:05Z, identifier p → counted' }],
    });
    function inLedger(ref: string, detail: string) { return { kind: 'ledger', ref, detail }; }
    // Dated after this period, at no readable time, or for someone else: not that.
    for (const r of [row('p', { timestamp: '2026-02-03T00:00:00Z' }), row('p', { timestamp: 'soon' })]) expect(one([r]).cause).toBe('not_in_ledger');
    expect(one([before], { customer: 'b' }).cause).toBe('not_in_ledger');
  });
});

describe('matchEvents: sweep of 2026-12-18', () => {
  const brief = (r: ReturnType<typeof run>) => r.drafts.map((d) => ({ [`${d.confidence} ${d.category} ${d.cause} ${d.customer} ${d.key}`]: [d.title, d.units ?? null, ...d.evidence.map((e) => `${e.kind} ${e.ref}: ${e.detail}`)] }));

  it('what an answer that settles nothing is called: no answer, or the reason as given', () => {
    const answered = (reason: string, attempts = 1) => run([row('d')], Array.from({ length: attempts }, () => sent('d', { status: 'rejected', reason, reportedBy: 'send', refusedOnSend: true, outcomeUnknown: true, message: 'x' }))).drafts[0]!.title;
    expect([answered('send:failed'), answered('send:failed', 3), answered('resend:failed'), answered('send:failed:timeout'), answered('http:503', 2), answered('stripe:rate_limit')]).toMatchInlineSnapshot(`
      [
        "Event d was sent, and no answer came",
        "Event d was sent, and no answer came (3 attempts, none accepted)",
        "Event d was sent, and the provider answered with an error (resend:failed)",
        "Event d was sent, and the provider answered with an error (send:failed:timeout)",
        "Event d was sent, and the provider answered with an error (HTTP 503; 2 attempts, none accepted)",
        "Event d was sent, and the provider answered with an error (rate_limit)",
      ]
    `);
  });

  it('the evidence of a send with no answer does not say that the provider answered', () => {
    const evidence = (reason: string) => run([row('d')], [sent('d', { status: 'rejected', reason, reportedBy: 'send (line 2)', refusedOnSend: true, outcomeUnknown: true, message: 'as logged' })]).drafts[0]!.evidence.filter((e) => e.kind === 'provider_rejected').map((e) => `${e.ref}: ${e.detail}`);
    expect(evidence('send:failed')).toEqual(['send (line 2): the request got no answer, as the send log records']);
    expect(evidence('http:503')).toEqual(['send (line 2): the provider answered the request with an error: as logged']);
  });

  it('sent with another value of the dimension: each value\'s run sees its side, priced or not, certain or not, for another customer', () => {
    const r = row('e1', { fields: { plan: 'pro' } });
    const sendOf = (over: Partial<SubmittedEvent> = {}) => sent('e1', { dimension: 'basic', ref: 'sent.jsonl:1', ...over });
    /** The run of the value it was recorded with, which has none of the sends, and the run of the value it was sent with. */
    const at = (e: SubmittedEvent, as: { certain: boolean; priced: boolean }, over: Partial<AssuranceInput> = {}, rows = [r]) => [
      ...brief(run(rows, [], { sentAs: new Map([['e1', { event: e, title: 'Event e1 was sent as basic', ...as }]]), ...over })),
      ...brief(run([], [e], { sentFor: new Map([[e, { row: r, title: 'Event e1 was counted as basic', certain: as.certain }]]), ...over })),
    ];
    expect(at(sendOf(), { certain: true, priced: true })).toMatchInlineSnapshot(`
      [
        {
          "confirmed pricing wrong_value a e1:value": [
            "Event e1 was sent as basic",
            "5",
            "ledger e1: a: 5 at 2026-01-10T00:00:00Z",
            "submitted sent.jsonl:1: a: 5 at 2026-01-10T00:00:00Z → counted: ok",
          ],
        },
        {
          "confirmed pricing wrong_value a e1:value": [
            "Event e1 was counted as basic",
            "-5",
            "ledger e1: a: 5 at 2026-01-10T00:00:00Z",
            "submitted sent.jsonl:1: a: 5 at 2026-01-10T00:00:00Z → counted: ok",
          ],
        },
      ]
    `);
    expect(at(sendOf(), { certain: false, priced: false })).toMatchInlineSnapshot(`
      [
        {
          "investigate pricing wrong_value a e1:value": [
            "Event e1 was sent as basic",
            "5",
            "ledger e1: a: 5 at 2026-01-10T00:00:00Z",
            "submitted sent.jsonl:1: a: 5 at 2026-01-10T00:00:00Z → counted: ok",
            "model identifier: to investigate, not confirmed: the send has the customer, quantity and time of this event, and another identifier",
          ],
        },
        {
          "potential pricing wrong_value a e1:value": [
            "Event e1 was counted as basic",
            "-5",
            "ledger e1: a: 5 at 2026-01-10T00:00:00Z",
            "submitted sent.jsonl:1: a: 5 at 2026-01-10T00:00:00Z → counted: ok",
            "model identifier: potential, not confirmed: the send has the customer, quantity and time of this event, and another identifier",
          ],
        },
      ]
    `);
    expect(at(sendOf({ customer: 'b', ref: undefined }), { certain: true, priced: true }, { customersMapped: true }).map((d) => Object.keys(d)[0])).toMatchInlineSnapshot(`
      [
        "confirmed customer_attribution wrong_customer a e1::from",
        "confirmed customer_attribution wrong_customer b e1::to",
      ]
    `);
    expect(at(sendOf({ customer: 'b' }), { certain: true, priced: true }, { customersMapped: true })).toMatchInlineSnapshot(`
      [
        {
          "confirmed customer_attribution wrong_customer a e1:sent.jsonl:1:from": [
            "Event e1 was sent as basic",
            "5",
            "ledger e1: a: 5 at 2026-01-10T00:00:00Z",
            "submitted sent.jsonl:1: b: 5 at 2026-01-10T00:00:00Z → counted: ok",
          ],
        },
        {
          "confirmed customer_attribution wrong_customer b e1:sent.jsonl:1:to": [
            "Event e1 was counted as basic",
            "-5",
            "ledger e1: a: 5 at 2026-01-10T00:00:00Z",
            "submitted sent.jsonl:1: b: 5 at 2026-01-10T00:00:00Z → counted: ok",
          ],
        },
      ]
    `);
    // Another ID nothing says is another customer: the same customer, maybe, and nothing claimed.
    expect(at(sendOf({ customer: 'x' }), { certain: true, priced: true })).toMatchInlineSnapshot(`[]`);
    // A send counted late is on no invoice: nothing to take back on its side.
    expect(at(sendOf({ status: 'late' }), { certain: true, priced: true }, { rules: rules('counted_not_billed') }).map((d) => Object.keys(d)[0])).toMatchInlineSnapshot(`
      [
        "confirmed pricing wrong_value a e1:value",
      ]
    `);
    // Two rows under the identifier: the send is the one with its quantity, and the other is lost.
    expect(at(sendOf(), { certain: true, priced: true }, {}, [row('e1', { quantity: '3', timestamp: '2026-01-12T00:00:00Z' }), r]).map((d) => Object.keys(d)[0])).toMatchInlineSnapshot(`
      [
        "potential missing_usage shared_identifier a e1:shared",
        "confirmed pricing wrong_value a e1:value",
        "confirmed pricing wrong_value a e1:value",
      ]
    `);
  });
});

describe('reportOtherIds: events sent for a customer the records do not have', () => {
  const report = (sentAs: Record<string, number>, events: number, over: Partial<AssuranceInput> = {}) => {
    const ctx = createContext({ period, plan, aggregation: 'sum', usage: [row('e1')], detectedAt: '2026-02-05T00:00:00Z', ...over });
    const explained = new Map<string, Decimal>();
    const units = Object.values(sentAs).reduce((t, u) => t + u, 0);
    reportOtherIds(ctx, new Map([['a', { sentAs: new Map(Object.entries(sentAs).map(([k, v]) => [k, ctx.units(String(v))])), events, units: ctx.units(String(events > 0 ? units : 0)), evidence: [] }]]), explained);
    return { found: ctx.drafts.map((d) => [d.title, d.expected, d.actual, d.amountMinor, d.method, ...d.evidence.map((e) => `${e.ref}: ${e.detail}`)]), warnings: ctx.warnings, explained: Object.fromEntries([...explained].map(([k, v]) => [k, v.toString()])), under: [...ctx.underOtherId] };
  };
  it('four IDs, sorted, three named', () => {
    expect(report({ x4: 1, x1: 2, x3: 1, x2: 1 }, 4)).toMatchInlineSnapshot(`
      {
        "explained": {
          "a": "5",
          "x1": "-2",
          "x2": "-1",
          "x3": "-1",
          "x4": "-1",
        },
        "found": [
          [
            "4 events of a (5 units) were sent for x1, x2, x3 and 1 more, customers your records do not have: they may be a under another ID, or this usage went to the wrong customer",
            "5",
            "5 under another ID",
            null,
            "Not priced: nothing read says whether these two IDs are one customer. Map your customer IDs to the provider's and run again.",
            "customer IDs: nothing in the send log was sent for a, your records have no row for x1, x2, x3, the provider's count and invoices do not name them either, and no customer map was given",
          ],
        ],
        "under": [
          "a",
        ],
        "warnings": [],
      }
    `);
  });
  it('one event under one ID; no event of the customer\'s own, only units sent for another', () => {
    expect(report({ x1: 2 }, 1).found[0]![0]).toMatchInlineSnapshot(`"1 event of a (2 units) was sent for x1, a customer your records do not have: it may be a under another ID, or this usage went to the wrong customer"`);
    expect(report({ x1: 2 }, 0)).toMatchInlineSnapshot(`
      {
        "explained": {
          "a": "0",
          "x1": "-2",
        },
        "found": [],
        "under": [
          "a",
        ],
        "warnings": [],
      }
    `);
  });
  it('what was counted or invoiced is under the records\' ID: their totals are compared, and a warning says so', () => {
    expect(report({ x1: 2 }, 1, { providerTotals: { a: '5' } })).toMatchInlineSnapshot(`
      {
        "explained": {},
        "found": [],
        "under": [],
        "warnings": [
          "The send log names 1 customer by an ID your records do not have, and what was counted or invoiced is under yours: their totals are compared, their events are not, one by one. A customer map would match them.",
        ],
      }
    `);
    const inv = { id: 'in_1', customer: 'a', status: 'paid', period, currency: 'usd', totalMinor: 0, source: 'invoices.json', lines: [{ id: 'f', kind: 'base_fee' as const, amountMinor: 0 }] };
    expect(report({ x1: 2 }, 1, { invoices: [inv] }).warnings).toMatchInlineSnapshot(`
      [
        "The send log names 1 customer by an ID your records do not have, and what was counted or invoiced is under yours: their totals are compared, their events are not, one by one. A customer map would match them.",
      ]
    `);
  });
  it('an event sent under another ID, where the records\' customer has an invoice: what its usage lines bill says whether the two are one', () => {
    const inv = (lines: NonNullable<AssuranceInput['invoices']>[number]['lines']): Partial<AssuranceInput> => ({ invoices: [{ id: 'in_1', customer: 'a', status: 'paid', period, currency: 'usd', totalMinor: 0, source: 'invoices.json', lines }] });
    const sentFor = (over: Partial<AssuranceInput>) => run([row('e1')], [sent('e1', { customer: 'x' })], over).drafts.map((d) => `${d.confidence} ${d.cause} ${d.customer}`);
    // Billed nothing for usage under its own ID (a fee, for one seat, is no usage): the event went to another customer.
    expect(sentFor(inv([{ id: 'f', kind: 'base_fee', quantity: '1', amountMinor: 500 }]))).toEqual(['confirmed wrong_customer a', 'confirmed wrong_customer x']);
    // Billed its usage under its own ID: the other is the same customer, maybe, and nothing is claimed.
    expect(sentFor(inv([{ id: 'u', kind: 'usage', quantity: '5', amountMinor: 500 }]))).toEqual([]);
  });
});

describe('matchEvents: which event of a shared identifier each send is', () => {
  const T1 = '2026-01-10T00:00:00Z';
  const T2 = '2026-01-11T00:00:00Z';
  const T3 = '2026-01-12T00:00:00Z';
  /** Each finding with the time of the event it is about: what says which of the rows the send was paired with. */
  const paired = (rows: [string, string, string][], sends: [string, string, string][]) => {
    const { ctx } = run(rows.map(([customer, quantity, timestamp]) => row('k', { customer, quantity, timestamp })), sends.map(([customer, quantity, timestamp]) => sent('k', { customer, quantity, timestamp })), { customersMapped: true });
    return ctx.drafts.map((d) => `${d.cause} ${d.customer} ${d.units?.toString()} ${(d.times ?? []).map((t) => (t === null ? 'undated' : new Date(t).toISOString().slice(0, 10))).join(',')}`);
  };
  it('by customer, quantity and time first: the event at the send\'s time is the one counted', () => {
    expect(paired([['a', '5', T1], ['a', '5', T2]], [['a', '5', T2]])).toMatchInlineSnapshot(`
      [
        "shared_identifier a 5 2026-01-10",
      ]
    `);
  });
  it('then by quantity: a send at another time is the event with its quantity', () => {
    expect(paired([['a', '5', T1], ['a', '7', T2]], [['a', '7', T3]])).toMatchInlineSnapshot(`
      [
        "shared_identifier a 5 2026-01-10",
      ]
    `);
  });
  it('then by time: a send with another quantity is the event at its time', () => {
    expect(paired([['a', '5', T1], ['a', '7', T2]], [['a', '9', T2]])).toMatchInlineSnapshot(`
      [
        "shared_identifier a 5 2026-01-10",
        "wrong_quantity a -2 2026-01-11",
      ]
    `);
  });
  it('a send for another customer is the event with its quantity, at its time if one is', () => {
    expect(paired([['a', '7', T2], ['a', '7', T3], ['a', '5', T1]], [['b', '7', T3]])).toMatchInlineSnapshot(`
      [
        "shared_identifier a 12 2026-01-11,2026-01-10",
        "wrong_customer a 7 2026-01-12",
        "wrong_customer b -7 ",
      ]
    `);
    expect(paired([['a', '5', T3], ['a', '7', T2]], [['b', '7', T3]])).toMatchInlineSnapshot(`
      [
        "shared_identifier a 5 2026-01-12",
        "wrong_customer a 7 2026-01-11",
        "wrong_customer b -7 ",
      ]
    `);
  });
});

describe('matchEvents: quantities sent at one ratio of their records', () => {
  /** Events sent at these multiples of their recorded quantity (1 each), for customer a unless named. */
  const at = (multiples: (number | [number, string])[], asRecorded: string[] = []) => {
    const xs = multiples.map((x, i) => (Array.isArray(x) ? { k: x[0], c: x[1], id: `q${i}` } : { k: x, c: 'a', id: `q${i}` }));
    const same = asRecorded.map((c, i) => ({ k: 1, c, id: `s${i}` }));
    const rows = [...xs, ...same].map((x) => row(x.id, { customer: x.c, quantity: '1' }));
    const sends = [...xs, ...same].map((x) => sent(x.id, { customer: x.c, quantity: String(x.k) }));
    const r = run(rows, sends);
    const u = r.out.unitsDiffer;
    return { found: r.drafts.map((d) => [`${d.confidence} ${d.category} ${d.cause} ${d.customer} ${d.key}`, d.title, d.units, d.evidence.length]), unitsDiffer: u && { common: u.common, why: u.why, same: [...u.same] }, warnings: r.ctx.warnings };
  };
  it('most of them at 60 times: one finding a customer, to investigate, and the customers sent as recorded kept apart', () => {
    expect(at([60, 60, 60, 60, [60, 'b']], ['c'])).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "investigate unexplained_difference systematic_difference a sent-ratio",
            "4 events for a were sent with another quantity than the ledger records, and nearly every event in the run was sent at 60 times its record: the two sides may not count the same thing",
            "-236",
            7,
          ],
          [
            "investigate unexplained_difference systematic_difference b sent-ratio",
            "1 event for b was sent with another quantity than the ledger records, and nearly every event in the run was sent at 60 times its record: the two sides may not count the same thing",
            "-59",
            3,
          ],
        ],
        "unitsDiffer": {
          "common": true,
          "same": [
            "c",
          ],
          "why": "5 of the 6 events compared were sent with 60 times the quantity recorded, so the two sides may not count the same thing",
        },
        "warnings": [
          "5 of the 6 events compared were sent with 60 times the quantity your records hold, each within 0.1% of that ratio. The two sides most likely count different things (seconds against minutes, tokens against thousands): their differences are reported to investigate and no amount is claimed.",
        ],
      }
    `);
  });
  it('exactly three at one ratio, all there are: a ratio', () => {
    expect(at([60, 60, 60]).unitsDiffer).toMatchInlineSnapshot(`
      {
        "common": true,
        "same": [],
        "why": "3 of the 3 events compared were sent with 60 times the quantity recorded, so the two sides may not count the same thing",
      }
    `);
  });
  it('three at one ratio of five: not most of them, so each is its own finding', () => {
    expect(at([60, 60, 60, 2, 2]).found.map((f) => f[0])).toMatchInlineSnapshot(`
      [
        "confirmed quantity_mismatch wrong_quantity a q0:quantity",
        "confirmed quantity_mismatch wrong_quantity a q1:quantity",
        "confirmed quantity_mismatch wrong_quantity a q2:quantity",
        "confirmed quantity_mismatch wrong_quantity a q3:quantity",
        "confirmed quantity_mismatch wrong_quantity a q4:quantity",
      ]
    `);
    expect(at([60, 60, 60, 1000, 1000]).unitsDiffer).toBeNull();
  });
  it('too few events to show a ratio, each off by a usual unit and none sent as recorded: it may be a unit', () => {
    expect([at([60]).unitsDiffer?.why, at([60, 1000]).unitsDiffer?.why]).toMatchInlineSnapshot(`
      [
        "the one event compared was sent with another quantity than recorded, by the size of a usual unit, and no event was sent as recorded: seconds against minutes, or tokens against thousands, look like this too",
        "the two events compared were sent with another quantity than recorded, by the size of a usual unit, and no event was sent as recorded: seconds against minutes, or tokens against thousands, look like this too",
      ]
    `);
    expect([at([60, 60, 1000]).unitsDiffer, at([60], ['c']).unitsDiffer]).toEqual([null, null]);
    // One of the two by no usual unit (10 recorded, 37 sent): not a unit.
    const mixed = run([row('q0', { quantity: '1' }), row('q1', { quantity: '10' })], [sent('q0', { quantity: '60' }), sent('q1', { quantity: '37' })]);
    expect(mixed.out.unitsDiffer).toBeNull();
  });
});

describe('matchEvents: an identifier several events share, more cases', () => {
  const T1 = '2026-01-10T00:00:00Z';
  const T2 = '2026-01-11T00:00:00Z';
  const rowsOf = (xs: [string, string, string][]) => xs.map(([customer, quantity, timestamp]) => row('k', { customer, quantity, timestamp }));
  const sendsOf = (xs: [string, string, string, SubmittedEvent['status']?][]) => xs.map(([customer, quantity, timestamp, status]) => sent('k', { customer, quantity, timestamp, status: status ?? 'counted' }));
  const found = (r: ReturnType<typeof run>) => r.ctx.drafts.map((d) => [`${decided(d).confidence} ${d.category} ${d.cause} ${d.customer} ${d.key}`, d.title, d.expected, d.actual, d.units?.toString(), (d.times ?? []).map((t) => (t === null ? null : new Date(t).toISOString().slice(0, 10)))]);
  it('lost rows that repeat one another, or a row the provider kept: those are the export\'s, maybe', () => {
    expect(found(run(rowsOf([['a', '5', T1], ['a', '5', T1], ['a', '7', T2]]), sendsOf([['a', '7', T2]])))).toMatchInlineSnapshot(`
      [
        [
          "potential missing_usage ledger_duplicate a k:repeated",
          "1 ledger row repeats another of event k exactly (same quantity and time), and the provider did not count it: repeated export rows, or distinct usage under one ID that the provider dropped",
          "17",
          "12",
          "5",
          [
            "2026-01-10",
          ],
        ],
        [
          "potential missing_usage shared_identifier a k:shared",
          "3 usage events share identifier k; the provider keeps 1 and drops 2 as duplicates",
          "17",
          "12",
          "5",
          [
            "2026-01-10",
          ],
        ],
      ]
    `);
    expect(found(run(rowsOf([['a', '5', T1], ['a', '5', T1], ['a', '5', T1], ['a', '7', T2]]), sendsOf([['a', '7', T2]]))).map((f) => f[1])).toMatchInlineSnapshot(`
      [
        "2 ledger rows repeat another of event k exactly (same quantity and time), and the provider did not count them: repeated export rows, or distinct usage under one ID that the provider dropped",
        "4 usage events share identifier k; the provider keeps 1 and drops 3 as duplicates",
      ]
    `);
    expect(found(run(rowsOf([['a', '5', T1], ['a', '5', T1], ['a', '7', T2]]), sendsOf([['a', '5', T1]])))).toMatchInlineSnapshot(`
      [
        [
          "potential missing_usage ledger_duplicate a k:repeated",
          "1 ledger row repeats another of event k exactly (same quantity and time), and the provider did not count it: repeated export rows, or distinct usage under one ID that the provider dropped",
          "17",
          "12",
          "5",
          [
            "2026-01-10",
          ],
        ],
        [
          "potential missing_usage shared_identifier a k:shared",
          "3 usage events share identifier k; the provider keeps 1 and drops 2 as duplicates",
          "17",
          "10",
          "7",
          [
            "2026-01-11",
          ],
        ],
      ]
    `);
  });
  it('none counted: the reason is given for the event the late send is of, and the rest share its identifier', () => {
    expect(found(run(rowsOf([['a', '7', T2], ['a', '5', T1]]), sendsOf([['a', '7', T2, 'rejected'], ['a', '5', T1, 'late']])))).toMatchInlineSnapshot(`
      [
        [
          "potential missing_usage shared_identifier a k:shared",
          "2 usage events share identifier k; the provider keeps 1 and drops 1 as duplicates",
          "12",
          "5",
          "7",
          [
            "2026-01-11",
          ],
        ],
        [
          "potential delayed_usage dropped:late a k",
          "Event k was sent but arrived outside the window the provider bills this period from (late)",
          "5",
          "0",
          "5",
          [
            "2026-01-10",
          ],
        ],
      ]
    `);
  });
  it('two customers\' events under one identifier, each counted for its own: each compared with its own', () => {
    expect(found(run(rowsOf([['a', '5', T1], ['b', '7', T2]]), sendsOf([['a', '5', T1], ['b', '7', T2]]), { customersMapped: true }))).toEqual([]);
    expect(found(run(rowsOf([['a', '5', T1], ['b', '7', T2]]), sendsOf([['a', '5', T1], ['b', '8', T2]]), { customersMapped: true })).map((f) => f[0])).toMatchInlineSnapshot(`
      [
        "potential quantity_mismatch wrong_quantity b k:quantity",
      ]
    `);
  });
});

describe('matchEvents: more of the sweep of 2026-12-18', () => {
  const T1 = '2026-01-10T00:00:00Z';
  const T2 = '2026-01-11T00:00:00Z';
  const keys = (r: ReturnType<typeof run>) => r.drafts.map((d) => `${d.confidence} ${d.cause} ${d.customer} ${d.key}`);
  it('sent under another identifier: only for one event, or rows that repeat it; not where its own send was taken late, nor a refused twin beside its own', () => {
    // Two events under the identifier that differ: no one of them is the twin's.
    expect(keys(run([row('e0'), row('e1', { quantity: '5' }), row('e1', { quantity: '7' })], [sent('e0'), sent('x', { quantity: '5' })]))).toMatchInlineSnapshot(`
      [
        "confirmed never_sent a e1",
        "potential retry_new_identifier a x",
      ]
    `);
    // Its own send was taken late, and the provider counts late events: that is its finding.
    expect(keys(run([row('e1')], [sent('e1', { status: 'late' }), sent('x')], { rules: rules('counted_not_billed') }))).toMatchInlineSnapshot(`
      [
        "potential late_not_invoiced a e1",
        "investigate not_in_ledger a x",
      ]
    `);
    // Its own send was refused, and so was the twin: the twin is not taken for it.
    expect(keys(run([row('e1')], [sent('e1', { status: 'rejected' }), sent('x', { status: 'rejected' })]))).toMatchInlineSnapshot(`
      [
        "potential dropped:rejected a e1",
      ]
    `);
  });
  it('never sent, undated: no request with this identifier was sent, whatever the log\'s end; two events under it, not repeats', () => {
    const undated = run([row('e1', { timestamp: undefined }), row('e2')], [sent('e2')]);
    expect(undated.drafts.map((d) => d.evidence.at(-1)!.detail)).toMatchInlineSnapshot(`
      [
        "no request with this identifier was sent",
      ]
    `);
    expect(run([row('e1', { quantity: '5', timestamp: T1 }), row('e1', { quantity: '7', timestamp: T2 }), row('e2')], [sent('e2')]).drafts.map((d) => [d.title, d.units])).toMatchInlineSnapshot(`
      [
        [
          "2 events with identifier e1 were never sent to the provider",
          "12",
        ],
      ]
    `);
  });
  it('billed to another customer, under an identifier events share, with a quantity none of theirs has: potential', () => {
    const r = run([row('k', { quantity: '5', timestamp: T1 }), row('k', { quantity: '7', timestamp: T2 })], [sent('k', { customer: 'b', quantity: '9' })], { customersMapped: true });
    expect(keys(r)).toMatchInlineSnapshot(`
      [
        "potential shared_identifier a k:shared",
        "potential wrong_customer a k::from",
        "potential wrong_customer b k::to",
      ]
    `);
  });
  it('taken late, by a provider that counts late events, only when every attempt was late, a repeat or refused', () => {
    const lateRules = { rules: rules('counted_not_billed') };
    expect(keys(run([row('e1')], [sent('e1', { status: 'late' }), sent('e1', { status: 'outside_period' })], lateRules))).toMatchInlineSnapshot(`
      [
        "potential dropped:late a e1",
      ]
    `);
    expect(keys(run([row('e1')], [sent('e1', { status: 'rejected' })], lateRules))).toMatchInlineSnapshot(`
      [
        "potential dropped:rejected a e1",
      ]
    `);
  });
  it('refused in the provider\'s report: judged with what was sent wrong; with an answer that settles nothing, as an event the log lacks', () => {
    const report = run([row('e1')], [sent('e1', { status: 'rejected', reason: 'stripe:customer_not_found', reportedBy: 'stripe meter errors' })]);
    const unsettled = run([row('e1')], [sent('e1', { status: 'rejected', reason: 'http:503', reportedBy: 'send', refusedOnSend: true, outcomeUnknown: true })]);
    expect([report, unsettled].map((r) => [[...r.out.sentWrong.keys()], [...r.out.absentFromLog.keys()]])).toEqual([[['a'], []], [[], ['a']]]);
  });
  it('counted sends the ledger does not know: one finding each, a key each; billed though marked not billable, the customer is what it shows', () => {
    expect(keys(run([row('e1')], [sent('e1'), sent('x1'), sent('x2'), sent('x2')]))).toMatchInlineSnapshot(`
      [
        "potential retry_new_identifier a x1",
        "potential retry_new_identifier a x2",
        "potential retry_new_identifier a x2:again#2",
      ]
    `);
    const ledger = [row('e1'), row('f1', { billable: false })];
    const free = run(ledger.filter((r) => r.billable !== false), [sent('e1'), sent('f1')], { usage: ledger });
    expect(free.ctx.drafts.map((d) => [d.category, d.shows, d.cause])).toEqual([['non_billable_usage', ['customer'], 'billed_non_billable']]);
  });
});

describe('matchEvents: a few edges more', () => {
  const T1 = '2026-01-10T00:00:00Z';
  const T2 = '2026-01-11T00:00:00Z';
  it('the only lost row repeats one the provider kept: the export\'s repeat, maybe, and no shared-identifier finding beside it', () => {
    const rows = [row('k', { quantity: '5', timestamp: T1 }), row('k', { quantity: '5', timestamp: T1 }), row('k', { quantity: '7', timestamp: T2 })];
    const r = run(rows, [sent('k', { quantity: '5', timestamp: T1 }), sent('k', { quantity: '7', timestamp: T2 })]);
    expect(r.drafts.map((d) => `${d.confidence} ${d.cause} ${d.key} ${d.units}`)).toEqual(['potential ledger_duplicate k:repeated 5']);
  });
  it('four events sent under an ID that may be the customer\'s own: three of them are cited', () => {
    const ids = ['e1', 'e2', 'e3', 'e4'];
    const r = run(ids.map((id) => row(id)), ids.map((id) => sent(id, { customer: 'x' })));
    const x = r.out.otherIds.get('a')!;
    expect([r.drafts, x.events, x.evidence.map((e) => e.ref)]).toEqual([[], 4, ['e1', 'e1', 'e2', 'e2', 'e3', 'e3']]);
  });
  it('an event counted under its own identifier is not judged as sent with another value, whatever else says so', () => {
    const e = sent('e1', { dimension: 'basic' });
    const r = run([row('e1')], [sent('e1')], { sentAs: new Map([['e1', { event: e, title: 'Event e1 was sent as basic', certain: true, priced: true }]]) });
    expect(r.drafts).toEqual([]);
  });
});
