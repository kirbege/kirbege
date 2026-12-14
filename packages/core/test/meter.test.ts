import { describe, expect, it } from 'vitest';
import { DEFAULT_METER, METER_PROFILES, processEvents, type MeterConfig, type UsageEvent } from '../src/index.js';

const meter: MeterConfig = { ...DEFAULT_METER, eventName: 'api_call' };
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const ev = (id: string, extra: Partial<UsageEvent> = {}): UsageEvent => ({
  id, eventName: 'api_call', customerId: 'cus_a', quantity: 1, timestamp: '2026-01-10T00:00:00Z', ...extra,
});
const statuses = (r: ReturnType<typeof processEvents>) => r.outcomes.map((o) => o.status);

describe('processEvents', () => {
  it('sums quantities per customer, sorted by customer', () => {
    const r = processEvents(meter, [ev('1', { customerId: 'cus_b', quantity: 2 }), ev('2', { quantity: '0.5' }), ev('3', { quantity: 3 })], period);
    expect(r.usageByCustomer).toEqual({ cus_a: '3.5', cus_b: '2' });
    expect(Object.keys(r.usageByCustomer)).toEqual(['cus_a', 'cus_b']);
  });

  it('dedupes by idempotencyKey, falling back to id', () => {
    const r = processEvents(meter, [ev('a'), ev('a'), ev('b', { idempotencyKey: 'k' }), ev('c', { idempotencyKey: 'k' })], period);
    expect(statuses(r)).toEqual(['counted', 'duplicate', 'counted', 'duplicate']);
    expect(r.outcomes[3]!.duplicateOf).toBe('b');
  });

  it('with identifiersAcrossMeters, an event of another meter takes its identifier first', () => {
    const across: MeterConfig = { ...meter, identifiersAcrossMeters: true };
    const events = [
      ev('run_1', { eventName: 'task_runs', receivedAt: '2026-01-10T00:00:01Z' }),
      ev('compute_1', { idempotencyKey: 'run_1', quantity: 12, receivedAt: '2026-01-10T00:00:02Z' }),
      ev('compute_2', { quantity: 5, receivedAt: '2026-01-10T00:00:03Z' }),
    ];
    const r = processEvents(across, events, period);
    expect(statuses(r)).toEqual(['rejected', 'duplicate', 'counted']);
    expect(r.outcomes[1]!.message).toMatch(/already used by an event for meter "task_runs".*account-wide/);
    expect(r.usageByCustomer).toEqual({ cus_a: '5' });
    // Without it (the default), identifiers are compared within the meter only.
    expect(statuses(processEvents(meter, events, period))).toEqual(['rejected', 'counted', 'counted']);
  });

  it('the stripe and metronome profiles treat identifiers as account-wide', () => {
    expect(METER_PROFILES.stripe.identifiersAcrossMeters).toBe(true);
    expect(METER_PROFILES.metronome.identifiersAcrossMeters).toBe(true);
    expect(METER_PROFILES.lago.identifiersAcrossMeters).toBeUndefined();
  });

  describe('a meter that keeps one event per hour or day (eventTimeWindow)', () => {
    // The events of docs/stripe-verification.md's measurement of 2026-12-12, with the values Stripe counted.
    const at = (id: string, quantity: number, timestamp: string, receivedAt: string) => ev(id, { quantity, timestamp, receivedAt });
    const first = [
      at('a', 3, '2026-01-10T10:00:00Z', '2026-01-11T02:45:00Z'),
      at('b', 4, '2026-01-10T10:20:00Z', '2026-01-11T02:45:01Z'),
      at('c', 5, '2026-01-10T14:00:00Z', '2026-01-11T02:45:02Z'),
      at('d', 7, '2026-01-11T02:42:00Z', '2026-01-11T02:45:03Z'),
      at('e', 9, '2026-01-11T02:44:00Z', '2026-01-11T02:45:04Z'),
    ];
    const later = [
      at('f', 100, '2026-01-10T10:40:00Z', '2026-01-11T02:59:00Z'),
      at('g', 1000, '2026-01-10T10:10:00Z', '2026-01-11T02:59:01Z'),
    ];
    const usage = (window: 'hour' | 'day' | undefined, events: UsageEvent[]) => processEvents({ ...meter, ...(window ? { eventTimeWindow: window } : {}) }, events, period).usageByCustomer.cus_a;

    it('counts the last event to arrive in each window, as Stripe did: 28 with no window, 14 by day, 18 by hour', () => {
      expect(usage(undefined, first)).toBe('28');
      expect(usage('day', first)).toBe('14');
      expect(usage('hour', first)).toBe('18');
    });

    it('a later arrival replaces the window\'s event even when its timestamp is earlier: 1009 by day, 1014 by hour', () => {
      expect(usage(undefined, [...first, ...later])).toBe('1128');
      expect(usage('day', [...first, ...later])).toBe('1009');
      expect(usage('hour', [...first, ...later])).toBe('1014');
    });

    it('says which event replaced each one, and keeps customers apart', () => {
      const r = processEvents({ ...meter, eventTimeWindow: 'day' }, [...first, at('z', 2, '2026-01-10T11:00:00Z', '2026-01-11T03:00:00Z'), ev('other', { customerId: 'cus_b', quantity: 6, timestamp: '2026-01-10T12:00:00Z', receivedAt: '2026-01-11T03:10:00Z' })], period);
      expect(statuses(r)).toEqual(['superseded', 'superseded', 'superseded', 'superseded', 'counted', 'counted', 'counted']);
      expect(r.outcomes[2]).toMatchObject({ supersededBy: 'z', message: 'not counted: this meter keeps one event for each customer and day, and z arrived after it for the same day' });
      expect(r.usageByCustomer).toEqual({ cus_a: '11', cus_b: '6' });
    });

    it('an event that arrives after the cutoff for a day already counted replaces it and is not usage of its own', () => {
      // A sender that reports yesterday's total at 00:00 and again at 12:00: the second report of the period's last
      // day arrives after the invoice is cut. The invoice has that day once; so has the meter.
      const daily: MeterConfig = { ...meter, eventTimeWindow: 'day', lateArrivalGraceSeconds: 3600 };
      const r = processEvents(daily, [
        at('d30-first', 700, '2026-01-30T00:00:00Z', '2026-01-31T00:00:00Z'),
        at('d30-again', 700, '2026-01-30T12:00:00Z', '2026-01-31T12:00:00Z'),
        at('d31-first', 800, '2026-01-31T00:00:00Z', '2026-02-01T00:00:00Z'),
        at('d31-again', 800, '2026-01-31T12:00:00Z', '2026-02-01T12:00:00Z'),
      ], period);
      expect(statuses(r)).toEqual(['superseded', 'counted', 'counted', 'superseded']);
      expect(r.outcomes[3]!.message).toBe('arrived after the period\'s billing cutoff for a day this meter had already counted (d31-first): it replaces that value in the meter, and the invoice keeps the value it was cut with');
      expect(r.usageByCustomer).toEqual({ cus_a: '1500' });
      // A day whose only reports arrive after the cutoff is late usage, once.
      const late = processEvents(daily, [
        at('d31-first', 800, '2026-01-31T00:00:00Z', '2026-02-01T02:00:00Z'),
        at('d31-again', 800, '2026-01-31T12:00:00Z', '2026-02-01T12:00:00Z'),
      ], period);
      expect(statuses(late)).toEqual(['superseded', 'late']);
    });

    it('a duplicate, a cancelled event or an event outside the period never takes a window', () => {
      const r = processEvents({ ...meter, eventTimeWindow: 'day', cancelWindowHours: 24 }, [
        at('a', 3, '2026-01-10T10:00:00Z', '2026-01-10T10:00:01Z'),
        at('a', 50, '2026-01-10T11:00:00Z', '2026-01-10T11:00:01Z'),
        at('b', 8, '2026-01-10T12:00:00Z', '2026-01-10T12:00:01Z'),
        ev('undo', { cancels: 'b', receivedAt: '2026-01-10T13:00:00Z' }),
      ], period);
      expect(statuses(r)).toEqual(['counted', 'duplicate', 'cancelled', 'adjustment']);
      expect(r.usageByCustomer).toEqual({ cus_a: '3' });
    });
  });

  it('dedupes in ARRIVAL order, not input order', () => {
    const r = processEvents(meter, [ev('x', { receivedAt: '2026-01-10T00:05:00Z' }), ev('y', { idempotencyKey: 'x', receivedAt: '2026-01-10T00:01:00Z' })], period);
    expect(statuses(r)).toEqual(['duplicate', 'counted']);
  });

  it('counts a repeated identifier again after the dedupe window expires', () => {
    // The window is inclusive: exactly 24h later is still a duplicate, 1 ms more is not.
    expect(statuses(processEvents(meter, [ev('a'), ev('a', { receivedAt: '2026-01-11T00:00:00.000Z' })], period))).toEqual(['counted', 'duplicate']);
    const r = processEvents(meter, [ev('a'), ev('a', { receivedAt: '2026-01-11T00:00:00.001Z' })], period);
    expect(statuses(r)).toEqual(['counted', 'counted']);
    expect(r.outcomes[1]!.dedupeWindowExpiredFor).toBe('a');
    expect(r.usageByCustomer.cus_a).toBe('2');
  });

  it('dedupes forever when the window is null', () => {
    const r = processEvents({ ...meter, dedupeWindowHours: null }, [ev('a'), ev('a', { receivedAt: '2026-01-25T00:00:00Z' })], period);
    expect(statuses(r)).toEqual(['counted', 'duplicate']);
  });

  it('dedupes across period boundaries (identifiers are global)', () => {
    const r = processEvents(meter, [ev('a', { timestamp: '2026-01-31T23:00:00Z' }), ev('a', { timestamp: '2026-02-01T01:00:00Z', receivedAt: '2026-02-01T01:00:00Z' })], period);
    expect(statuses(r)).toEqual(['counted', 'duplicate']);
  });

  it('treats the period as [start, end)', () => {
    const r = processEvents(meter, [
      ev('before', { timestamp: '2025-12-31T23:59:59Z' }),
      ev('start', { timestamp: '2026-01-01T00:00:00Z' }),
      ev('end', { timestamp: '2026-02-01T00:00:00Z' }),
    ], period);
    expect(statuses(r)).toEqual(['outside_period', 'counted', 'outside_period']);
    expect(r.outcomes.map((o) => o.reason)).toEqual(['before_period', undefined, 'after_period']);
  });

  it('marks events arriving after the cutoff as late, honoring grace', () => {
    const late = ev('l', { timestamp: '2026-01-31T23:59:00Z', receivedAt: '2026-02-01T00:30:00Z' });
    expect(statuses(processEvents(meter, [late], period))).toEqual(['late']);
    expect(statuses(processEvents({ ...meter, lateArrivalGraceSeconds: 3600 }, [late], period))).toEqual(['counted']);
  });

  it('rejects invalid events with specific reasons', () => {
    const r = processEvents({ ...meter, integerOnly: true }, [
      ev('ts', { timestamp: '2026-01-10T00:00:00' }), // no timezone
      ev('name', { eventName: 'other' }),
      ev('nan', { quantity: 'abc' }),
      ev('exp', { quantity: '1e3' }),
      ev('neg', { quantity: -1 }),
      ev('frac', { quantity: '1.5' }),
      ev('old', { timestamp: '2026-01-01T00:00:00Z', receivedAt: '2026-02-06T00:00:00Z' }),
      ev('future', { timestamp: '2026-01-10T00:10:00Z', receivedAt: '2026-01-10T00:00:00Z' }),
    ], period);
    expect(r.outcomes.map((o) => o.reason)).toEqual([
      'invalid_timestamp', 'wrong_event_name', 'invalid_quantity', 'invalid_quantity',
      'negative_quantity', 'non_integer_quantity', 'too_old', 'too_far_in_future',
    ]);
    expect(r.usageByCustomer).toEqual({});
  });

  it('does not let a rejected event claim an identifier', () => {
    const r = processEvents(meter, [ev('a', { quantity: 'bad' }), ev('a', { receivedAt: '2026-01-10T00:00:01Z' })], period);
    expect(statuses(r)).toEqual(['rejected', 'counted']);
  });

  it('allows negative quantities when configured', () => {
    const r = processEvents({ ...meter, allowNegative: true }, [ev('a', { quantity: 10 }), ev('b', { quantity: -3 })], period);
    expect(r.usageByCustomer.cus_a).toBe('7');
  });

  it('count aggregation ignores quantity', () => {
    const r = processEvents({ ...meter, aggregation: 'count' }, [ev('a', { quantity: 50 }), ev('b', { quantity: 7 })], period);
    expect(r.usageByCustomer.cus_a).toBe('2');
  });

  it('last aggregation uses latest timestamp, then latest arrival', () => {
    const m = { ...meter, aggregation: 'last' as const };
    expect(processEvents(m, [ev('a', { quantity: 9, timestamp: '2026-01-20T00:00:00Z' }), ev('b', { quantity: 4, timestamp: '2026-01-10T00:00:00Z', receivedAt: '2026-01-25T00:00:00Z' })], period).usageByCustomer.cus_a).toBe('9');
    expect(processEvents(m, [ev('a', { quantity: 5, receivedAt: '2026-01-10T00:00:02Z' }), ev('b', { quantity: 7, receivedAt: '2026-01-10T00:00:01Z' })], period).usageByCustomer.cus_a).toBe('5');
  });

  it('rejects invalid billing periods', () => {
    expect(() => processEvents(meter, [], { start: '2026-01-01', end: '2026-02-01T00:00:00Z' })).toThrow(/timezone/);
    expect(() => processEvents(meter, [], { start: period.end, end: period.start })).toThrow(/after start/);
  });

  it('is deterministic for a large shuffled batch', () => {
    const events = Array.from({ length: 5000 }, (_, i) => ev(`e${i % 4000}`, {
      customerId: `cus_${i % 7}`, quantity: (i % 13) + 0.25,
      receivedAt: new Date(Date.UTC(2026, 0, 10, 0, 0, i)).toISOString(),
    }));
    const a = processEvents(meter, events, period);
    const b = processEvents(meter, [...events].reverse(), period);
    expect(a.usageByCustomer).toEqual(b.usageByCustomer);
    expect(a.outcomes.filter((o) => o.status === 'duplicate')).toHaveLength(1000);
  });
});
