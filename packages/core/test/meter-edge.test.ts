/**
 * Unit tests: meter semantics under failure modes and time edge cases.
 *
 * Retries, lost responses and crash recovery are modeled the way a provider sees them: as
 * the same identifier arriving again after some delay. A request that FAILED (never accepted)
 * is simply absent from the provider's event stream, so only accepted submissions appear here.
 * Expected values are computed by hand or by an independent tally in the test.
 */
import { describe, expect, it } from 'vitest';
import { again, cases, longer, startAt } from '../../../vitest.generated.js';
import { Decimal, METER_PROFILES, parseTimestamp, processEvents, type MeterConfig, type UsageEvent } from '../src/index.js';

const stripe: MeterConfig = { ...METER_PROFILES.stripe, eventName: 'api_call' };
const metronome: MeterConfig = { ...METER_PROFILES.metronome, eventName: 'api_call' };
const jan = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const ev = (id: string, extra: Partial<UsageEvent> = {}): UsageEvent => ({
  id, eventName: 'api_call', customerId: 'cus_a', quantity: 100, timestamp: '2026-01-05T10:00:00Z', ...extra,
});
const statuses = (r: ReturnType<typeof processEvents>) => r.outcomes.map((o) => o.status);
const HOUR = 3_600_000;
const at = (base: string, ms: number) => new Date(Date.parse(base) + ms).toISOString();

describe('P0: duplicate and concurrent submissions', () => {
  it('concurrent identical submissions (same identifier, same arrival instant) bill once, in either input order', () => {
    const a = ev('evt_1', { receivedAt: '2026-01-05T10:00:01Z' });
    const b = ev('evt_1', { receivedAt: '2026-01-05T10:00:01Z' });
    for (const order of [[a, b], [b, a]]) {
      const r = processEvents(stripe, order, jan);
      expect(statuses(r)).toEqual(['counted', 'duplicate']);
      expect(r.usageByCustomer.cus_a).toBe('100');
    }
  });

  it('same identifier with a different payload: the first accepted payload wins, the second is dropped', () => {
    const r = processEvents(stripe, [ev('evt_1', { quantity: 100 }), ev('evt_1', { quantity: 999, receivedAt: '2026-01-05T10:00:05Z' })], jan);
    expect(statuses(r)).toEqual(['counted', 'duplicate']);
    expect(r.usageByCustomer.cus_a).toBe('100');
  });

  it('same logical event sent with a different transport/event ID but the same idempotency key bills once', () => {
    const r = processEvents(stripe, [
      ev('msg_8812', { idempotencyKey: 'req_42' }),
      ev('msg_9907', { idempotencyKey: 'req_42', receivedAt: '2026-01-05T10:00:03Z' }),
    ], jan);
    expect(r.outcomes[1]).toMatchObject({ status: 'duplicate', duplicateOf: 'msg_8812' });
  });
});

describe('P0: ambiguous outcomes (accepted remotely, response lost) and crash recovery', () => {
  const original = ev('evt_1', { idempotencyKey: 'req_1', receivedAt: '2026-01-05T10:00:00Z' });
  const retryAfter = (ms: number) => ev('evt_1_retry', { idempotencyKey: 'req_1', receivedAt: at('2026-01-05T10:00:00Z', ms) });

  it('timeout then retry 30s later: the provider already accepted it, so the retry is dropped', () => {
    for (const meter of [stripe, metronome]) {
      const r = processEvents(meter, [original, retryAfter(30_000)], jan);
      expect(r.usageByCustomer.cus_a).toBe('100');
    }
  });

  it('a request that failed before acceptance is retried: billed exactly once', () => {
    // The failed attempt never reached the provider, so only the retry exists in its stream.
    const r = processEvents(stripe, [retryAfter(30_000)], jan);
    expect(r.usageByCustomer.cus_a).toBe('100');
  });

  it('crash after acceptance, replayed by recovery 25h later: Stripe (24h window) bills twice, Metronome (34d) once', () => {
    const s = processEvents(stripe, [original, retryAfter(25 * HOUR)], jan);
    expect(s.usageByCustomer.cus_a).toBe('200');
    expect(s.outcomes[1]!.dedupeWindowExpiredFor).toBe('evt_1');
    const m = processEvents(metronome, [original, retryAfter(25 * HOUR)], jan);
    expect(m.usageByCustomer.cus_a).toBe('100');
  });

  it('Metronome: a replay can never double-bill, because its dedupe window equals its backdating limit', () => {
    // Replay the same event after every delay from 1 hour to 40 days.
    for (const hours of [...Array.from({ length: 138 }, (_, k) => 1 + k * 7), 34 * 24 - 1, 34 * 24, 34 * 24 + 1]) {
      const r = processEvents(metronome, [
        ev('evt_1', { timestamp: '2026-01-02T00:00:00Z', receivedAt: '2026-01-02T00:00:00Z' }),
        ev('evt_1', { timestamp: '2026-01-02T00:00:00Z', receivedAt: at('2026-01-02T00:00:00Z', hours * HOUR) }),
      ], { start: '2026-01-01T00:00:00Z', end: '2026-03-01T00:00:00Z' });
      expect(r.usageByCustomer.cus_a, `replay after ${hours}h`).toBe('100');
      expect(['duplicate', 'rejected']).toContain(r.outcomes[1]!.status);
    }
  });

  it('a ledger that dedupes forever (dedupeWindowHours: null) never double-bills a replay', () => {
    const r = processEvents({ ...stripe, dedupeWindowHours: null }, [original, retryAfter(30 * 24 * HOUR)], { start: jan.start, end: '2026-03-01T00:00:00Z' });
    expect(r.usageByCustomer.cus_a).toBe('100');
  });
});

describe('P0: customer isolation', () => {
  it("one customer's identifier can silently drop another customer's usage (identifiers are account-wide)", () => {
    const r = processEvents(stripe, [ev('evt_1', { customerId: 'cus_a' }), ev('evt_1', { customerId: 'cus_b', receivedAt: '2026-01-05T10:00:02Z' })], jan);
    expect(r.usageByCustomer).toEqual({ cus_a: '100' });
    expect(r.outcomes[1]).toMatchObject({ status: 'duplicate', duplicateOfCustomer: 'cus_a' });
    expect(r.outcomes[1]!.message).toMatch(/already used by customer cus_a/);
  });

  it('customer IDs are matched exactly (case-sensitive): no accidental merging', () => {
    const r = processEvents(stripe, [ev('e1', { customerId: 'cus_A' }), ev('e2', { customerId: 'cus_a' })], jan);
    expect(r.usageByCustomer).toEqual({ cus_A: '100', cus_a: '100' });
  });

  it("one customer's duplicates and rejections never change another customer's usage", () => {
    const base = [ev('b1', { customerId: 'cus_b', quantity: 7 }), ev('b2', { customerId: 'cus_b', quantity: 5 })];
    const noisyA = [ev('a1'), ev('a1', { receivedAt: '2026-01-05T10:00:09Z' }), ev('a2', { quantity: 'x' }), ev('a3', { quantity: -4 })];
    expect(processEvents(stripe, [...noisyA, ...base], jan).usageByCustomer.cus_b).toBe(processEvents(stripe, base, jan).usageByCustomer.cus_b);
  });
});

describe('P0: billing-period boundaries are instants, whatever the offset', () => {
  it('handles exact start, exact end and 1 ms either side', () => {
    const r = processEvents(stripe, [
      ev('before', { timestamp: '2025-12-31T23:59:59.999Z', receivedAt: '2026-01-01T00:00:00Z' }),
      ev('start', { timestamp: '2026-01-01T00:00:00.000Z' }),
      ev('last', { timestamp: '2026-01-31T23:59:59.999Z' }),
      ev('end', { timestamp: '2026-02-01T00:00:00.000Z' }),
    ], jan);
    expect(statuses(r)).toEqual(['outside_period', 'counted', 'counted', 'outside_period']);
  });

  it('compares offset timestamps by instant: 19:00-05:00 on Jan 31 is already February in UTC', () => {
    const r = processEvents(stripe, [
      ev('ny_last_second', { timestamp: '2026-01-31T18:59:59-05:00' }),
      ev('ny_feb', { timestamp: '2026-01-31T19:00:00-05:00' }),
      ev('india_start', { timestamp: '2026-01-01T05:30:00+05:30' }),
      ev('india_before', { timestamp: '2026-01-01T05:29:59.999+05:30', receivedAt: '2026-01-01T00:00:00Z' }),
    ], jan);
    expect(statuses(r)).toEqual(['counted', 'outside_period', 'counted', 'outside_period']);
  });

  it('DST: a local-time month spanning the spring-forward gap keeps every instant exactly once', () => {
    // America/New_York, 2026-03-08: 01:59:59-05:00 is followed one second later by 03:00:00-04:00.
    const localMarch = { start: '2026-03-01T00:00:00-05:00', end: '2026-04-01T00:00:00-04:00' };
    const r = processEvents(stripe, [
      ev('pre_gap', { timestamp: '2026-03-08T01:59:59-05:00', quantity: 1 }),
      ev('post_gap', { timestamp: '2026-03-08T03:00:00-04:00', quantity: 2 }),
      ev('month_last', { timestamp: '2026-03-31T23:59:59-04:00', quantity: 4 }),
      ev('april', { timestamp: '2026-04-01T00:00:00-04:00', quantity: 8 }),
    ], localMarch);
    expect(r.usageByCustomer.cus_a).toBe('7');
    expect(Date.parse('2026-03-08T03:00:00-04:00') - Date.parse('2026-03-08T01:59:59-05:00')).toBe(1000);
  });

  it('DST: the repeated fall-back hour gives two distinct instants, deduplicated only by identifier', () => {
    const r = processEvents(stripe, [
      ev('first_0130', { timestamp: '2026-11-01T01:30:00-04:00', quantity: 1 }),
      ev('second_0130', { timestamp: '2026-11-01T01:30:00-05:00', quantity: 1 }),
    ], { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' });
    expect(r.usageByCustomer.cus_a).toBe('2');
  });

  it('leap years: Feb 29 exists in 2028, and a non-existent date is rejected instead of rolled into March', () => {
    const feb2028 = processEvents(stripe, [
      ev('leap_day', { timestamp: '2028-02-29T23:59:59Z', quantity: 5 }),
      ev('march', { timestamp: '2028-03-01T00:00:00Z', quantity: 7 }),
    ], { start: '2028-02-01T00:00:00Z', end: '2028-03-01T00:00:00Z' });
    expect(feb2028.usageByCustomer.cus_a).toBe('5');
    const feb2026 = processEvents(stripe, [
      ev('feb28', { timestamp: '2026-02-28T23:59:59Z', quantity: 3 }),
      ev('feb29_invalid', { timestamp: '2026-02-29T12:00:00Z', quantity: 9 }),
    ], { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' });
    expect(feb2026.usageByCustomer.cus_a).toBe('3');
    expect(feb2026.outcomes[1]).toMatchObject({ status: 'rejected', reason: 'invalid_timestamp' });
  });

  it.each([
    '2026-02-30T00:00:00Z', '2026-04-31T12:00:00Z', '2026-13-01T00:00:00Z', '2026-01-01T24:00:00Z',
    '2026-01-01T23:60:00Z', '2026-01-01T00:00:00+15:00', '2026-01-01 00:00:00Z', '2026-01-01T00:00:00', 'yesterday',
  ])('rejects impossible or ambiguous timestamp %s', (ts) => {
    expect(parseTimestamp(ts)).toBeNull();
  });

  it('accepts valid forms: fractional seconds, no seconds, offsets', () => {
    expect(parseTimestamp('2026-01-01T00:00:00.123456Z')).toBe(Date.parse('2026-01-01T00:00:00.123Z'));
    expect(parseTimestamp('2026-01-01T05:30+05:30')).toBe(Date.parse('2026-01-01T00:00:00Z'));
  });
});

describe('P0: late-arriving usage', () => {
  it('the cutoff is inclusive: arriving exactly at end + grace is billed, 1 ms later is late', () => {
    const meter = { ...stripe, lateArrivalGraceSeconds: 3600 };
    const r = processEvents(meter, [
      ev('on_time', { timestamp: '2026-01-31T23:00:00Z', receivedAt: '2026-02-01T01:00:00.000Z' }),
      ev('late', { timestamp: '2026-01-31T23:00:00Z', receivedAt: '2026-02-01T01:00:00.001Z' }),
    ], jan);
    expect(statuses(r)).toEqual(['counted', 'late']);
  });

  it('backdated usage inside the period is billed when it arrives before the cutoff', () => {
    const r = processEvents(metronome, [ev('backdated', { timestamp: '2026-01-02T00:00:00Z', receivedAt: '2026-01-30T00:00:00Z' })], jan);
    expect(statuses(r)).toEqual(['counted']);
  });
});

describe('quantities', () => {
  it('sums fractional quantities exactly (0.1 + 0.2 = 0.3)', () => {
    const r = processEvents(stripe, [ev('a', { quantity: '0.1' }), ev('b', { quantity: 0.2 })], jan);
    expect(r.usageByCustomer.cus_a).toBe('0.3');
  });

  it('keeps extremely large quantities exact', () => {
    const r = processEvents(stripe, [ev('a', { quantity: '123456789012345678901234567890.123456789' }), ev('b', { quantity: '1' })], jan);
    expect(r.usageByCustomer.cus_a).toBe('123456789012345678901234567891.123456789');
  });

  it('counts zero quantities as accepted events with zero usage', () => {
    const r = processEvents(stripe, [ev('z', { quantity: 0 })], jan);
    expect(statuses(r)).toEqual(['counted']);
    expect(r.usageByCustomer.cus_a).toBe('0');
  });
});

describe('P2: high-volume ingestion against an independent tally', () => {
  it('200,000 shuffled events across 50 customers: usage equals a simple per-customer tally of unique identifiers', () => {
    let seed = startAt(7);
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const events: UsageEvent[] = [];
    const expected = new Map<string, number>();
    const seenKeys = new Set<string>();
    for (let i = 0; i < cases(200_000); i++) {
      // ~10% of events are retries of an earlier identifier from the same customer, within the window.
      const retry = i > 0 && rand() < 0.1;
      const n = retry ? Math.floor(rand() * i) : i;
      const customer = `cus_${n % 50}`;
      const qty = (n % 9) + 1;
      events.push(ev(`evt_${n}`, {
        customerId: customer, quantity: qty,
        timestamp: at('2026-01-03T00:00:00Z', (n % 86_400) * 1000),
        receivedAt: at('2026-01-03T00:00:00Z', (n % 86_400) * 1000 + (retry ? 1000 : 0)),
      }));
      if (!seenKeys.has(`evt_${n}`)) {
        seenKeys.add(`evt_${n}`);
        expected.set(customer, (expected.get(customer) ?? 0) + qty);
      }
    }
    const r = processEvents(stripe, events, jan);
    expect(Object.keys(r.usageByCustomer)).toHaveLength(50);
    for (const [customer, total] of expected) expect(r.usageByCustomer[customer], customer).toBe(String(total));
    expect(r.outcomes.filter((o) => o.status === 'counted')).toHaveLength(seenKeys.size);
  }, longer(60_000)); // a deliberate stress test: it needs more than the default 5 s on a loaded machine
});

describe('traceability: billed usage is exactly the sum of counted events', () => {
  it('holds for random mixes of valid, duplicate, late, rejected and out-of-period events', () => {
    let seed = startAt(99);
    const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    for (let round = 0; round < cases(50); round++) {
      const events = Array.from({ length: 300 }, () => ev(`e${Math.floor(rand() * 250)}`, {
        customerId: `cus_${Math.floor(rand() * 4)}`,
        quantity: rand() < 0.05 ? 'bad' : String(Math.floor(rand() * 1000) / 10),
        timestamp: at('2025-12-28T00:00:00Z', Math.floor(rand() * 40 * 24) * HOUR),
        receivedAt: at('2025-12-28T00:00:00Z', Math.floor(rand() * 45 * 24) * HOUR),
      }));
      const r = processEvents(stripe, events, jan);
      const tally = new Map<string, number>();
      r.outcomes.forEach((o, i) => {
        if (o.status === 'counted') tally.set(o.customerId, (tally.get(o.customerId) ?? 0) + Math.round(Number(events[i]!.quantity) * 10));
      });
      // Tenths are whole numbers, so the sum the test keeps is exact, and so must the meter's be: no tolerance.
      for (const [c, tenths] of tally) expect(new Decimal(r.usageByCustomer[c]!).times(10).toFixed()).toBe(String(tenths));
      expect(Object.keys(r.usageByCustomer).sort()).toEqual([...tally.keys()].sort());
    }
  });

  it('one more event with a positive quantity never lowers a sum or a count, and changes no other customer\'s', () => {
    let seed = startAt(31);
    const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    for (const aggregation of ['sum', 'count'] as const) for (let round = 0; round < cases(200); round++) {
      const meter: MeterConfig = { ...stripe, aggregation };
      const events = Array.from({ length: 40 }, (_, i) => ev(`e${Math.floor(rand() * 30)}_${i % 7}`, {
        customerId: `cus_${Math.floor(rand() * 3)}`,
        quantity: String(Math.floor(rand() * 1000) / 10),
        timestamp: at('2025-12-28T00:00:00Z', Math.floor(rand() * 40 * 24) * HOUR),
        receivedAt: at('2025-12-28T00:00:00Z', Math.floor(rand() * 45 * 24) * HOUR),
      }));
      // Whatever the one more is, under an identifier of its own: in the period or not, on time or late. (One that
      // repeats an identifier is another matter: which of the two a provider keeps is its rule, tested above.)
      const more = ev(`more_${round}`, {
        customerId: 'cus_0', quantity: String(1 + Math.floor(rand() * 500) / 10),
        timestamp: at('2025-12-28T00:00:00Z', Math.floor(rand() * 40 * 24) * HOUR),
        receivedAt: at('2025-12-28T00:00:00Z', Math.floor(rand() * 45 * 24) * HOUR),
      });
      const [before, after] = [processEvents(meter, events, jan), processEvents(meter, [...events, more], jan)];
      const of = (r: ReturnType<typeof processEvents>, c: string) => new Decimal(r.usageByCustomer[c] ?? 0);
      const where = `${aggregation}, round ${round} (${again}): ${JSON.stringify(more)}`;
      expect(of(after, 'cus_0').gte(of(before, 'cus_0')), where).toBe(true);
      for (const c of ['cus_1', 'cus_2']) expect(of(after, c).toFixed(), where).toBe(of(before, c).toFixed());
    }
  });
});
