/**
 * Layer 2, what was sent (engine/events.ts), called directly: every kind of event-level finding with its title,
 * evidence and the units it explains, the model's view of the provider's totals, and the warnings. Written to kill
 * the mutants Stryker found surviving (roadmap B3).
 */
import { describe, expect, it } from 'vitest';
import { createContext, type Draft } from '../src/engine/context.js';
import { duration, matchEvents } from '../src/engine/events.js';
import type { AppUsageRecord, AssuranceInput, SubmittedEvent } from '../src/assurance.js';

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
  return { ctx, out, explained, drafts: ctx.drafts.map((d: Draft) => ({ ...d, ...(d.units ? { units: d.units.toString() } : {}) })) };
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
    const { drafts, explained } = run([row('w', { quantity: '4' })], [sent('w', { customer: 'b', quantity: '4', ref: 'log:2' })]);
    expect(drafts.map((d) => [d.customer, d.key, d.title, d.expected, d.actual, d.units])).toEqual([
      ['a', 'w:log:2:from', 'Event w belongs to a but was billed to b', '4', '0', '4'],
      ['b', 'w:log:2:to', 'b was billed for event w, which belongs to a', '0', '4', '-4'],
    ]);
    expect(drafts[0]!.evidence).toEqual([{ kind: 'ledger', ref: 'w', detail: 'a: 4 at 2026-01-10T00:00:00Z' }, { kind: 'submitted', ref: 'log:2', detail: 'b: 4 at 2026-01-10T00:00:00Z → counted: ok' }]);
    expect(explained).toEqual({ a: '4', b: '-4' });
    expect(run([row('w')], [sent('w', { customer: 'b' })]).drafts[0]!.key).toBe('w::from');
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
    // A ledger event that was never counted is no original to repeat: the counted retry is not in the ledger.
    const uncounted = run([row('orig')], [sent('orig', { status: 'rejected' }), sent('retry', { timestamp: '2026-01-10T00:00:00Z' })]).drafts;
    expect(uncounted.map((d) => d.cause)).toEqual(['dropped:rejected', 'not_in_ledger']);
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
    const d = run([row('w')], [sent('w', { customer: 'b', ref: 'r1' }), sent('w', { customer: 'c', ref: 'r2' })]).drafts;
    expect(d.map((x) => [x.customer, x.key])).toEqual([['a', 'w:r1:from'], ['b', 'w:r1:to'], ['c', 'w:r2:to']]);
  });

  it('late and refused attempts together are not a late count: reported as the first one\'s outcome', () => {
    const d = run([row('l')], [sent('l', { status: 'late' }), sent('l', { status: 'rejected' })], { rules: rules('counted_not_billed') }).drafts;
    expect(d.map((x) => [x.cause, x.category, x.confidence])).toEqual([['dropped:late', 'delayed_usage', 'potential']]);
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
