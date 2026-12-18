/**
 * Findings of 0 units. decimal.js calls 0 positive, so what asks "is there any?" has to ask for more than 0; and an
 * event that carries nothing moves no total, so no total proves anything about it.
 */
import { describe, expect, it } from 'vitest';
import type { AssuranceInput, SubmittedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const T = '2026-02-03T00:00:00Z';
const run = (over: Partial<AssuranceInput>) => reconcileRevenue({
  period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, aggregation: 'sum', detectedAt: '2026-03-03T00:00:00Z',
  plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, usage: [{ customer: 'acme', quantity: '5', timestamp: T }], ...over,
});
const event = (id: string, quantity: string, over: Partial<SubmittedEvent> = {}): SubmittedEvent => ({ id, customer: 'acme', quantity, timestamp: T, status: 'counted', message: '', ...over });

describe('findings of 0 units', () => {
  it('late events that carried nothing are not usage that was never billed', () => {
    const rules = { provider: 'metronome', maxEventAgeDays: 34, cancelWindowHours: null, lateArrivalGraceSeconds: 0, lateEvents: 'counted_not_billed' as const };
    const late = (q: string) => run({ submitted: [event('a', '5'), event('b', q, { status: 'late' })], providerTotals: { acme: '5' }, rules }).discrepancies.filter((d) => d.cause === 'late_units_not_invoiced').map((d) => d.units);
    expect(late('0')).toEqual([]);
    expect(late('2')).toEqual(['2']);
  });

  it('rows of 0 units that repeat explain none of a shortfall', () => {
    const twice = (quantity: string) => [1, 2].map(() => ({ id: 'z', customer: 'acme', quantity, timestamp: T }));
    const found = (q: string, counted: string) => run({ usage: [{ customer: 'acme', quantity: '5', timestamp: T }, ...twice(q)], providerTotals: { acme: counted } }).discrepancies.map((d) => [d.confidence, d.cause, d.units]);
    expect(found('0', '3')).toEqual([['confirmed', 'provider_shortfall', '2']]);
    expect(found('1', '4')).toEqual([['potential', 'ledger_duplicate', '1'], ['confirmed', 'provider_shortfall', '2']]);
  });

  it('an event of 0 units changes no count, so no count confirms that it was dropped, never sent or sent twice', () => {
    const row = (id: string, quantity: string, timestamp = T) => ({ id, customer: 'acme', quantity, timestamp });
    const found = (over: Partial<AssuranceInput>) => Object.fromEntries(run(over).discrepancies.map((d) => [d.title.match(/^Event (\S+)/)?.[1] ?? d.cause, d.confidence]));
    const refused = { status: 'rejected' as const, reason: 'r' };
    // Beside an event that did carry units, and that the count does show.
    for (const providerTotals of [{ acme: '5' }, { acme: '3' }]) {
      expect(found({ usage: [row('a', '5'), row('z', '0')], submitted: [event('a', '5'), event('z', '0', refused)], providerTotals }).z).toBe('potential');
    }
    const both = [row('a', '5'), row('b', '2'), row('z', '0')];
    expect(found({ usage: both, submitted: [event('a', '5'), event('b', '2', refused), event('z', '0', refused)], providerTotals: { acme: '5' } })).toEqual({ b: 'confirmed', z: 'potential' });
    const log = [event('a', '5', { receivedAt: '2026-02-04T00:00:00Z' })];
    expect(found({ usage: both, submitted: log, providerTotals: { acme: '5' } })).toEqual({ b: 'confirmed', z: 'potential' });
    expect(found({ usage: [row('a', '5'), row('z', '0')], submitted: log, providerTotals: { acme: '5' } })).toEqual({ z: 'potential' });
    // With no count to hold it against, the log's word stands, as it does for any other event.
    expect(found({ usage: [row('a', '5'), row('z', '0')], submitted: log })).toEqual({ z: 'confirmed' });
    const late = '2026-02-20T00:00:00Z';
    expect(found({ usage: [row('a', '5'), row('b', '2', late), row('z', '0', late)], submitted: log, providerTotals: { acme: '5' } })).toEqual({ b: 'confirmed', z: 'potential' });
    expect(found({ usage: [row('a', '5'), row('z', '0')], submitted: [event('a', '5'), event('z', '0'), event('z', '0')], providerTotals: { acme: '5' } })).toEqual({ z: 'potential' });
  });
});
