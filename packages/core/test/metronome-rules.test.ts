/**
 * Unit tests: Metronome ingestion rules taken from real integrations and Metronome's own guidance.
 *   - Metronome-Industries/ai (skills/metronome-best-practices/references/events.md): 24h future limit,
 *     all-or-nothing requests, 1-128 character transaction_id, no backfill for streaming metrics.
 *   - vClusterLabs-Experiments/vbilling: a production pipeline of 60-second GPU windows with
 *     quantity-free deterministic IDs, whole-batch retries and ledger replays.
 * Expected values come from the test's own arithmetic (BigInt nano-units), never from the meter.
 */
import { describe, expect, it } from 'vitest';
import { METER_PROFILES, processEvents, type MeterConfig, type UsageEvent } from '../src/index.js';

const metronome: MeterConfig = { ...METER_PROFILES.metronome, eventName: 'api_call' };
const stripe: MeterConfig = { ...METER_PROFILES.stripe, eventName: 'api_call' };
const nov = { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' };
const HOUR = 3_600_000;
const at = (base: string, ms: number) => new Date(Date.parse(base) + ms).toISOString();
const ev = (id: string, extra: Partial<UsageEvent> = {}): UsageEvent => ({
  id, eventName: 'api_call', customerId: 'cus_a', quantity: 1, timestamp: '2026-11-10T10:00:00Z', ...extra,
});
const statuses = (r: ReturnType<typeof processEvents>) => r.outcomes.map((o) => o.status);
const reasons = (r: ReturnType<typeof processEvents>) => r.outcomes.map((o) => o.reason);

describe('future timestamps (Metronome: rejected beyond 24 hours)', () => {
  const rcv = '2026-11-10T10:00:00Z';
  it.each([
    [24 * HOUR - 1, 'counted'],
    [24 * HOUR, 'counted'],
    [24 * HOUR + 1, 'rejected'],
  ])('%i ms ahead -> %s', (ahead, status) => {
    const r = processEvents(metronome, [ev('e', { timestamp: at(rcv, ahead), receivedAt: rcv })], nov);
    expect(statuses(r)).toEqual([status]);
  });

  it('Stripe keeps its 5-minute limit: the same 6-minute-ahead event is rejected there', () => {
    const e = ev('e', { timestamp: at(rcv, 6 * 60_000), receivedAt: rcv });
    expect(statuses(processEvents(metronome, [e], nov))).toEqual(['counted']);
    expect(statuses(processEvents(stripe, [e], nov))).toEqual(['rejected']);
  });
});

describe('all-or-nothing requests', () => {
  const rcv = '2026-11-10T12:00:00Z';
  const old = at(rcv, -35 * 24 * HOUR);

  it('one invalid event refuses every event in its batch, and names the culprit', () => {
    const r = processEvents(metronome, [
      ev('ok_1', { batch: 'b1', receivedAt: rcv }),
      ev('too_old', { batch: 'b1', timestamp: old, receivedAt: rcv }),
      ev('ok_2', { batch: 'b1', receivedAt: rcv }),
    ], nov);
    expect(reasons(r)).toEqual(['batch_rejected', 'too_old', 'batch_rejected']);
    expect(r.outcomes[0]!.message).toContain('event too_old');
    expect(r.usageByCustomer).toEqual({});
  });

  it('only events in the failing batch are affected', () => {
    const r = processEvents(metronome, [
      ev('bad', { batch: 'b1', timestamp: 'not-a-time', receivedAt: rcv }),
      ev('other_batch', { batch: 'b2', receivedAt: rcv }),
      ev('no_batch', { receivedAt: rcv }),
    ], nov);
    expect(statuses(r)).toEqual(['rejected', 'counted', 'counted']);
  });

  it('refused events consume no identifier: the valid remainder resent later is counted', () => {
    const r = processEvents(metronome, [
      ev('ok_1', { batch: 'b1', receivedAt: rcv }),
      ev('too_old', { batch: 'b1', timestamp: old, receivedAt: rcv }),
      ev('ok_1', { batch: 'b2', receivedAt: at(rcv, 1000) }),
    ], nov);
    expect(statuses(r)).toEqual(['rejected', 'rejected', 'counted']);
  });

  it('a duplicate or a wrong event name does not fail the batch (Metronome answers 200 for both)', () => {
    const r = processEvents(metronome, [
      ev('a', { receivedAt: '2026-11-10T11:00:00Z' }),
      ev('a', { batch: 'b1', receivedAt: rcv }),
      ev('typo', { batch: 'b1', eventName: 'api_calls', receivedAt: rcv }),
      ev('b', { batch: 'b1', receivedAt: rcv }),
    ], nov);
    expect(statuses(r)).toEqual(['counted', 'duplicate', 'rejected', 'counted']);
    expect(r.outcomes[2]!.reason).toBe('wrong_event_name');
  });

  it('Stripe sends one event per request, so batch labels change nothing there', () => {
    const r = processEvents(stripe, [
      ev('ok', { batch: 'b1', receivedAt: rcv }),
      ev('too_old', { batch: 'b1', timestamp: at(rcv, -36 * 24 * HOUR), receivedAt: rcv }),
    ], nov);
    expect(statuses(r)).toEqual(['counted', 'rejected']);
  });
});

describe('negative values (Metronome sandbox, 2026-12-09: a sum metric subtracts them)', () => {
  it('counts 5, 1 and -2 as 4', () => {
    const r = processEvents(metronome, [ev('n1', { quantity: 5 }), ev('n2', { quantity: 1 }), ev('n3', { quantity: -2 })], nov);
    expect(statuses(r)).toEqual(['counted', 'counted', 'counted']);
    expect(r.usageByCustomer).toEqual({ cus_a: '4' });
  });
});

describe('transaction_id length (Metronome: 1-128 characters)', () => {
  it('128 characters is accepted, 129 is refused; the limit applies to idempotencyKey when set', () => {
    const r = processEvents(metronome, [
      ev('x'.repeat(128)),
      ev('y'.repeat(129)),
      ev('short', { idempotencyKey: 'z'.repeat(129) }),
    ], nov);
    expect(reasons(r)).toEqual([undefined, 'invalid_id', 'invalid_id']);
    // Stripe's own limit is 100 characters (meter event create, read 2026-12-09).
    expect(reasons(processEvents(stripe, [ev('y'.repeat(100)), ev('z'.repeat(101))], nov))).toEqual([undefined, 'invalid_id']);
  });
});

describe('streaming billable metrics do not backfill', () => {
  const m: MeterConfig = { ...metronome, metricActiveFrom: '2026-11-10T12:00:00Z' };

  it('the boundary is the arrival time: 1 ms before is never counted, the instant itself is', () => {
    const r = processEvents(m, [
      ev('before', { timestamp: '2026-11-10T09:00:00Z', receivedAt: '2026-11-10T11:59:59.999Z' }),
      ev('exactly', { timestamp: '2026-11-10T09:00:00Z', receivedAt: '2026-11-10T12:00:00Z' }),
    ], nov);
    expect(reasons(r)).toEqual(['no_billable_metric', undefined]);
  });

  it('usage timestamped before the metric but sent after it is counted (what a hold-then-release pipeline relies on)', () => {
    const r = processEvents(m, [ev('held', { timestamp: '2026-11-10T08:00:00Z', receivedAt: '2026-11-10T12:01:00Z' })], nov);
    expect(statuses(r)).toEqual(['counted']);
  });

  it('the stored event still owns its identifier, so a resend is a duplicate, not a recovery', () => {
    const r = processEvents(m, [
      ev('early', { receivedAt: '2026-11-10T10:00:00Z', timestamp: '2026-11-10T10:00:00Z' }),
      ev('early', { receivedAt: '2026-11-10T13:00:00Z', timestamp: '2026-11-10T10:00:00Z' }),
    ], nov);
    expect(statuses(r)).toEqual(['rejected', 'duplicate']);
    expect(r.usageByCustomer).toEqual({});
  });

  it('an unreadable metricActiveFrom is a configuration error, not a silent no-op', () => {
    expect(() => processEvents({ ...metronome, metricActiveFrom: '2026-02-30T00:00:00Z' }, [], nov)).toThrow(/metricActiveFrom/);
  });
});

describe('a day of vBilling GPU windows', () => {
  // 1,440 one-minute windows of 8 GPUs = 8/60 GPU-hour each, sent rounded to 9 decimals.
  const NANO = 1_000_000_000n;
  const perWindow = 133_333_333n; // round(8/60 * 1e9)
  const fmt = (n: bigint) => `${n / NANO}.${(n % NANO).toString().padStart(9, '0')}`.replace(/\.?0+$/, '');
  const windows = Array.from({ length: 1440 }, (_, i) => {
    const ts = at('2026-11-03T00:00:00Z', i * 60_000);
    return ev(`vb1_acme_${i}`, { eventName: 'vcluster_gpu_hours', customerId: 'tenant-acme', quantity: fmt(perWindow), timestamp: ts, receivedAt: at(ts, 68_000) });
  });
  const gpu: MeterConfig = { ...METER_PROFILES.metronome, eventName: 'vcluster_gpu_hours' };

  it('sums exactly to 1440 x 0.133333333 = 191.99999952 GPU-hours', () => {
    expect(processEvents(gpu, windows, nov).usageByCustomer['tenant-acme']).toBe(fmt(perWindow * 1440n));
  });

  it('a restart that re-measures and resends every window (same IDs, other quantities) changes nothing', () => {
    const resent = windows.map((w, i) => ({ ...w, quantity: i % 2 ? '0.1' : '0.2', receivedAt: at('2026-11-04T06:00:00Z', i) }));
    const r = processEvents(gpu, [...windows, ...resent], nov);
    expect(r.usageByCustomer['tenant-acme']).toBe(fmt(perWindow * 1440n));
    expect(statuses(r).filter((s) => s === 'duplicate')).toHaveLength(1440);
  });

  it('one lost window is caught exactly, although it is below vBilling reconcile\'s 0.1% tolerance', () => {
    const r = processEvents(gpu, windows.filter((_, i) => i !== 700), nov);
    const expected = perWindow * 1440n;
    const got = perWindow * 1439n;
    expect(r.usageByCustomer['tenant-acme']).toBe(fmt(got));
    // vBilling's reconcile matches when |diff| <= max(1e-6, 0.1% of expected) (internal/api/server.go).
    const diff = Number(expected - got) / 1e9;
    expect(diff <= Math.max(1e-6, 1e-3 * (Number(expected) / 1e9))).toBe(true);
  });
});

describe('scenario configuration for these rules', async () => {
  const { parseTestFileText, ConfigError } = await import('../src/index.js');
  const file = (events: string, meter = '') => `
version: 1
meter: { eventName: api_call, profile: metronome${meter} }
plans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" } } }
scenarios:
  - name: s
    plan: p
    period: { start: "2026-11-01T00:00:00Z", end: "2026-12-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events: ${events}
    expect: { usage: 1 }
`;
  it('events of one batch must share an arrival time', () => {
    const events = '[{ id: a, batch: b1, timestamp: "2026-11-10T10:00:00Z" }, { id: b, batch: b1, timestamp: "2026-11-10T10:00:01Z" }]';
    expect(() => parseTestFileText(file(events))).toThrow(ConfigError);
    expect(() => parseTestFileText(file(events))).toThrow(/share one receivedAt/);
    const same = '[{ id: a, batch: b1, timestamp: "2026-11-10T10:00:00Z", receivedAt: "2026-11-10T10:00:05Z" }, { id: b, batch: b1, timestamp: "2026-11-10T09:00:00Z", receivedAt: "2026-11-10T10:00:05+00:00" }]';
    expect(() => parseTestFileText(file(same))).not.toThrow();
  });
  it('metricActiveFrom must be a real instant; maxIdLength a positive integer or null', () => {
    const one = '[{ id: a, timestamp: "2026-11-10T10:00:00Z" }]';
    expect(() => parseTestFileText(file(one, ', metricActiveFrom: "2026-02-29T00:00:00Z"'))).toThrow(ConfigError);
    expect(() => parseTestFileText(file(one, ', maxIdLength: 0'))).toThrow(ConfigError);
    expect(() => parseTestFileText(file(one, ', maxIdLength: null, batchAtomic: false'))).not.toThrow();
  });
});
