/**
 * Identifier rules are applied to what the application sent. A recording gives an event that came without an
 * identifier a made-up one holding the file's path (recorded.ts): the provider never saw it, so its length is not the
 * provider's to refuse, and where the provider requires an identifier the event is refused for lacking one.
 */
import { describe, expect, it } from 'vitest';
import { parseRecording, parseTestFile, submittedFromRecording } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const sentAt = '2026-01-10T00:00:00Z';
const unix = String(Date.parse(sentAt) / 1000);
const file = (profile: string) => parseTestFile({
  version: 1, meter: { eventName: 'api', profile },
  plans: { p: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } },
});
// A send log somewhere deep in a project: the path alone is past Stripe's 100 characters.
const longPath = `${'recordings/'.repeat(10)}usage.jsonl`;
const outcomes = (profile: string, lines: unknown[], source = longPath) => submittedFromRecording(file(profile), parseRecording(lines.map((l) => JSON.stringify(l)).join('\n'), source), period, 'send.jsonl')
  .map((e) => [e.status, e.reason]);

describe('Stripe: the 100-character limit is on the identifier sent', () => {
  const event = (identifier?: string) => ({ provider: 'stripe', sentAt, body: { event_name: 'api', ...(identifier ? { identifier } : {}), timestamp: unix, payload: { stripe_customer_id: 'c1', value: '5' } } });
  const cancel = (identifier: string) => ({ provider: 'stripe', sentAt: '2026-01-10T01:00:00Z', body: { type: 'cancel', event_name: 'api', cancel: { identifier } } });

  it('an event sent without one is counted, however long the path of the file it was read from', () => {
    expect(longPath.length).toBeGreaterThan(100);
    expect(outcomes('stripe', [event()])).toEqual([['counted', undefined]]);
    expect(outcomes('stripe', [{ provider: 'stripe', sentAt, body: { events: [{ event_name: 'api', timestamp: sentAt, payload: { stripe_customer_id: 'c1', value: '5' } }] } }])).toEqual([['counted', undefined]]);
  });

  it('a cancellation of a 76-character identifier is applied: the cancelled event is not billed', () => {
    const id = 'x'.repeat(76);
    const out = outcomes('stripe', [event(id), cancel(id)], 'recordings/usage.jsonl');
    expect(out[0]![0]).toBe('cancelled');
    expect(out[1]![1]).not.toBe('invalid_id');
  });

  it('an identifier of 101 characters is still refused, on an event and on a cancellation', () => {
    const id = 'x'.repeat(101);
    expect(outcomes('stripe', [event(id)], 'u.jsonl')).toEqual([['rejected', 'invalid_id']]);
    expect(outcomes('stripe', [cancel(id)], 'u.jsonl')).toEqual([['rejected', 'invalid_id']]);
  });
});

describe('an identifier the provider requires', () => {
  const metronome = (events: Record<string, unknown>[]) => ({ provider: 'metronome', sentAt, body: events.map((e) => ({ customer_id: 'c1', event_type: 'api', timestamp: sentAt, properties: {}, ...e })) });
  const orb = (events: Record<string, unknown>[]) => ({ provider: 'orb', sentAt, body: { events: events.map((e) => ({ external_customer_id: 'c1', event_name: 'api', timestamp: sentAt, properties: {}, ...e })) } });

  it('Metronome: an event without transaction_id is not counted, and the request it came in is refused whole', () => {
    // A short path: the made-up id is well inside Metronome's 128 characters, so only the missing identifier refuses it.
    expect(outcomes('metronome', [metronome([{}])], 'u.jsonl')).toEqual([['rejected', 'invalid_id']]);
    expect(outcomes('metronome', [metronome([{ transaction_id: 't1' }, {}])], 'u.jsonl')).toEqual([['rejected', 'batch_rejected'], ['rejected', 'invalid_id']]);
    expect(outcomes('metronome', [metronome([{ transaction_id: 't1' }])], 'u.jsonl')).toEqual([['counted', undefined]]);
  });

  it('Orb: an event without idempotency_key is not counted; the others of its request are', () => {
    expect(outcomes('orb', [orb([{ idempotency_key: 'k1' }, {}])], 'u.jsonl')).toEqual([['counted', undefined], ['rejected', 'invalid_id']]);
  });
});
