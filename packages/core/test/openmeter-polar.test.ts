import { describe, expect, it } from 'vitest';
import { checkRecordedEvents, parseRecording, parseTestFile } from '../src/index.js';

// Rules read from the providers' source: openmeterio/openmeter @ b39e088, polarsource/polar @ 4dcc4ee.
const T = '2026-01-15T12:00:00Z';
const plans = { p: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.01' } } };
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };

describe('OpenMeter', () => {
  const om = (body: unknown, sentAt = T) => JSON.stringify({ provider: 'openmeter', sentAt, body });
  const ce = (id: string, tokens: unknown, extra: Record<string, unknown> = {}) => ({ specversion: '1.0', id, source: 'api', type: 'tokens', subject: 'acme', time: T, data: { tokens }, ...extra });

  it('reads one CloudEvent or a batch; subject is the customer, id with source the identifier', () => {
    const events = parseRecording([om(ce('e1', 120)), om([ce('e2', 30, { time: undefined })], '2026-01-16T00:00:00Z')].join('\n'), 'r', { quantityProperty: '$.tokens' });
    expect(events).toEqual([
      expect.objectContaining({ id: 'e1', idempotencyKey: 'api|e1', customer: 'acme', eventName: 'tokens', quantity: '120', timestamp: T }),
      // No time: dated on arrival, as OpenMeter does.
      expect.objectContaining({ id: 'e2', quantity: '30', timestamp: '2026-01-16T00:00:00Z', batch: 'request-2' }),
    ]);
  });

  it('drops a resend within 24 hours, but the same id from another source counts', () => {
    const file = parseTestFile({ version: 1, meter: { eventName: 'tokens', profile: 'openmeter' }, plans });
    const recorded = parseRecording([om(ce('e1', 100)), om(ce('e1', 100), '2026-01-15T20:00:00Z'), om(ce('e1', 100, { source: 'worker' })), om(ce('e2', -40))].join('\n'), 'r', { quantityProperty: 'tokens' });
    const r = checkRecordedEvents(file, recorded, { period });
    expect(r.customers.acme!.usage).toBe('160'); // 100 + 100 (other source) - 40 (negatives subtract)
  });

  it('with deduplication off (self-hosted default), counts every resend and says why', () => {
    const file = parseTestFile({ version: 1, meter: { eventName: 'tokens', profile: 'openmeter', dedupeWindowHours: 0 }, plans });
    const recorded = parseRecording([om(ce('e1', 100)), om(ce('e1', 100), '2026-01-15T12:00:05Z')].join('\n'), 'r', { quantityProperty: 'tokens' });
    const r = checkRecordedEvents(file, recorded, { period });
    expect(r.customers.acme!.usage).toBe('200');
  });
});

describe('Polar', () => {
  const polar = (body: unknown, sentAt = T) => JSON.stringify({ provider: 'polar', sentAt, body });
  const ev = (externalId: string | undefined, tokens: unknown, extra: Record<string, unknown> = {}) => ({ name: 'tokens', external_customer_id: 'acme', ...(externalId ? { external_id: externalId } : {}), timestamp: T, metadata: { tokens }, ...extra });

  it('deduplicates on external_id forever, and never deduplicates events without one', () => {
    const file = parseTestFile({ version: 1, meter: { eventName: 'tokens', profile: 'polar' }, plans });
    const recorded = parseRecording([
      polar({ events: [ev('x1', 100), ev(undefined, 10), ev(undefined, 10)] }),
      polar({ events: [ev('x1', 100)] }, '2026-01-30T00:00:00Z'), // two weeks later: still a duplicate
    ].join('\n'), 'r', { quantityProperty: 'tokens' });
    const r = checkRecordedEvents(file, recorded, { period });
    expect(r.customers.acme!.usage).toBe('120');
  });

  it('refuses a whole request when one timestamp is more than 5 seconds ahead', () => {
    const file = parseTestFile({ version: 1, meter: { eventName: 'tokens', profile: 'polar' }, plans });
    const recorded = parseRecording([
      polar({ events: [ev('a', 100), ev('b', 50, { timestamp: '2026-01-15T12:00:10Z' })] }),
      polar({ events: [ev('c', 7, { timestamp: '2026-01-15T12:00:04Z' })] }),
    ].join('\n'), 'r', { quantityProperty: 'tokens' });
    const r = checkRecordedEvents(file, recorded, { period });
    expect(r.customers.acme!.usage).toBe('7');
    expect(r.notCounted.map((n) => n.id).sort()).toEqual(['a', 'b']);
  });
});
