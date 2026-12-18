import { describe, expect, it } from 'vitest';
import { checkRecordedEvents, parseRecording, parseTestFile, submittedFromRecording } from '../src/index.js';

const T = '2026-01-15T12:00:00Z';
const ts = 1768478400; // 2026-01-15T12:00:00Z in unix seconds
const plans = { p: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.01' } } };

describe('Lago', () => {
  const lago = (body: unknown, sentAt = T) => JSON.stringify({ provider: 'lago', sentAt, body });
  it('reads single and batch events; the identifier is transaction_id with the subscription', () => {
    const events = parseRecording([
      lago({ event: { transaction_id: 't1', external_subscription_id: 'sub_a', external_customer_id: 'acct_a', code: 'tokens', timestamp: ts, properties: { tokens: '120' } } }),
      lago({ events: [{ transaction_id: 't2', external_subscription_id: 'sub_a', code: 'tokens', timestamp: `${ts}.250`, properties: { tokens: '30' } }] }),
    ].join('\n'), 'r', { quantityProperty: 'tokens' });
    expect(events).toEqual([
      expect.objectContaining({ id: 't1', idempotencyKey: 't1|sub_a', customer: 'acct_a', eventName: 'tokens', quantity: '120', timestamp: T }),
      expect.objectContaining({ id: 't2', idempotencyKey: 't2|sub_a', customer: 'sub_a', quantity: '30', timestamp: '2026-01-15T12:00:00.250Z', batch: 'request-2' }),
    ]);
  });

  it('bills a resent transaction once, but the same transaction_id on two subscriptions twice', () => {
    const file = parseTestFile({ version: 1, meter: { eventName: 'tokens', profile: 'lago' }, plans });
    const ev = (tx: string, sub: string) => ({ transaction_id: tx, external_subscription_id: sub, external_customer_id: 'acct_a', code: 'tokens', timestamp: ts, properties: { tokens: '100' } });
    const recorded = parseRecording([lago({ event: ev('t1', 'sub_a') }), lago({ event: ev('t1', 'sub_a') }, '2026-03-01T00:00:00Z'), lago({ event: ev('t1', 'sub_b') })].join('\n'), 'r', { quantityProperty: 'tokens' });
    const r = checkRecordedEvents(file, recorded, { period: { start: '2026-01-01T00:00:00Z', end: '2026-12-01T00:00:00Z' } });
    expect(r.customers.acct_a!.usage).toBe('200'); // no dedupe window: a resend six weeks later is still dropped
  });

  // Measured on a real Lago v1.57.0 (2026-12-01): negative values are subtracted, ISO timestamps refused.
  it('subtracts negative values and refuses timestamps that are not unix seconds, as Lago does', () => {
    const file = parseTestFile({ version: 1, meter: { eventName: 'tokens', profile: 'lago' }, plans });
    const ev = (tx: string, tokens: string, timestamp: unknown = ts) => lago({ event: { transaction_id: tx, external_subscription_id: 'sub_a', external_customer_id: 'acct_a', code: 'tokens', timestamp, properties: { tokens } } });
    const recorded = parseRecording([ev('t1', '100'), ev('t2', '-30'), ev('t3', '2.5'), ev('t4', '500', '2026-01-15T12:00:00Z')].join('\n'), 'r', { quantityProperty: 'tokens' });
    const r = checkRecordedEvents(file, recorded, { period: { start: '2026-01-01T00:00:00Z', end: '2026-12-01T00:00:00Z' } });
    expect(r.customers.acct_a!.usage).toBe('72.5');
    expect(r.notCounted).toEqual([expect.objectContaining({ id: 't4', status: 'rejected', message: expect.stringContaining('Lago takes timestamps in unix seconds only and refuses "2026-01-15T12:00:00Z"') })]);
  });
});

describe('Orb', () => {
  it('shares /v1/ingest with Metronome and is told apart by its body', () => {
    const orb = JSON.stringify({ provider: 'orb', sentAt: T, body: { events: [{ idempotency_key: 'k1', external_customer_id: 'acct_a', event_name: 'api', timestamp: T, properties: { n: 3 } }] } });
    expect(parseRecording(orb, 'r', { quantityProperty: 'n' })).toEqual([expect.objectContaining({ id: 'k1', customer: 'acct_a', eventName: 'api', quantity: '3', timestamp: T })]);
  });

  it('rejects events more than 5 minutes in the future, and never bills a key twice', () => {
    const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'orb' }, plans });
    const line = (key: string, timestamp: string, sentAt: string) => JSON.stringify({ provider: 'orb', sentAt, body: { events: [{ idempotency_key: key, external_customer_id: 'acct_a', event_name: 'api', timestamp, properties: {} }] } });
    const recorded = parseRecording([
      line('k1', T, T), line('k1', T, '2026-02-20T00:00:00Z'), line('k2', '2026-01-15T12:10:00Z', T),
    ].join('\n'), 'r');
    const r = checkRecordedEvents(file, recorded, { period: { start: '2026-01-01T00:00:00Z', end: '2026-12-01T00:00:00Z' } });
    expect(r.customers.acct_a!.usage).toBe('1');
    expect(r.notCounted.map((n) => n.status)).toEqual(['duplicate', 'rejected']);
  });

  // From Orb's documentation, read 2026-12-09, not measured: a numeric property may be negative (event-ingestion), and
  // a usage invoice is issued 12 hours after the period ends by default (invoice-issuance).
  it('subtracts a negative value, and counts usage that arrives within 12 hours of the period\'s end', () => {
    const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'orb' }, plans });
    const line = (key: string, n: number, timestamp: string, sentAt: string) => JSON.stringify({ provider: 'orb', sentAt, body: { events: [{ idempotency_key: key, external_customer_id: 'acct_a', event_name: 'api', timestamp, properties: { n } }] } });
    const recorded = parseRecording([
      line('k1', 100, T, T), line('k2', -30, T, T),
      line('k3', 5, '2026-01-31T23:00:00Z', '2026-02-01T11:00:00Z'), // 11 hours after the period ended: still on its invoice
      line('k4', 7, '2026-01-31T23:00:00Z', '2026-02-01T13:00:00Z'), // 13 hours after: the invoice is issued
    ].join('\n'), 'r', { quantityProperty: 'n' });
    const r = checkRecordedEvents(file, recorded, { period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' } });
    expect(r.customers.acct_a!.usage).toBe('75');
    expect(r.notCounted.map((n) => [n.id, n.status])).toEqual([['k4', 'late']]);
  });
});

describe('a send is matched under the identifier your records hold', () => {
  const plansFile = (profile: 'lago' | 'openmeter') => parseTestFile({ version: 1, meter: { eventName: 'tokens', profile }, plans });
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const lagoLine = (tx: string, sub: string) => JSON.stringify({ provider: 'lago', sentAt: T, body: { event: { transaction_id: tx, external_subscription_id: sub, external_customer_id: 'acct_a', code: 'tokens', timestamp: ts, properties: { tokens: '100' } } } });

  it('Lago: the transaction_id alone, though Lago deduplicates it with the subscription', () => {
    const recorded = parseRecording([lagoLine('t1', 'sub_a'), lagoLine('t2', 'sub_a')].join('\n'), 'r', { quantityProperty: 'tokens' });
    expect(recorded.map((e) => [e.id, e.idempotencyKey, e.scope])).toEqual([['t1', 't1|sub_a', 'sub_a'], ['t2', 't2|sub_a', 'sub_a']]);
    expect(submittedFromRecording(plansFile('lago'), recorded, period).map((e) => [e.id, e.status])).toEqual([['t1', 'counted'], ['t2', 'counted']]);
  });

  it('Lago: one transaction_id on two subscriptions keeps the pair, the only thing that tells the two sends apart', () => {
    const recorded = parseRecording([lagoLine('t1', 'sub_a'), lagoLine('t1', 'sub_b'), lagoLine('t2', 'sub_a')].join('\n'), 'r', { quantityProperty: 'tokens' });
    expect(submittedFromRecording(plansFile('lago'), recorded, period).map((e) => [e.id, e.status])).toEqual([['t1|sub_a', 'counted'], ['t1|sub_b', 'counted'], ['t2', 'counted']]);
  });

  it('OpenMeter: the event id alone, though OpenMeter deduplicates it with the source', () => {
    const line = (id: string) => JSON.stringify({ provider: 'openmeter', sentAt: T, body: { specversion: '1.0', id, source: 'api', type: 'tokens', subject: 'acct_a', time: T, data: { tokens: '100' } } });
    const recorded = parseRecording([line('o1'), line('o2')].join('\n'), 'r', { quantityProperty: 'tokens' });
    expect(submittedFromRecording(plansFile('openmeter'), recorded, period).map((e) => e.id)).toEqual(['o1', 'o2']);
  });
});
