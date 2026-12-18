/**
 * A Stripe cancellation sent within 24 hours of its event, but after the month's invoice closed: it changes nothing on
 * that invoice, and is no usage. Under Stripe's rule for late events a `count` meter took it for one more unit, billed
 * to a customer called "(correction)" (2026-12-16 review).
 */
import { describe, expect, it } from 'vitest';
import { parseRecording, submittedFromRecording, type TestFile } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-31T23:00:00Z';
const sent = (id: string) => JSON.stringify({ provider: 'stripe', sentAt: T, status: 200, body: { event_name: 'api', identifier: id, timestamp: Date.parse(T) / 1000, payload: { stripe_customer_id: 'acme', value: '5' } } });
const cancel = (id: string, at: string) => JSON.stringify({ provider: 'stripe', sentAt: at, status: 200, body: { type: 'cancel', event_name: 'api', cancel: { identifier: id } } });
const run = (aggregation: 'sum' | 'count', ...lines: string[]) => {
  const model = { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '1' } };
  const submitted = submittedFromRecording({ version: 1, meter: { eventName: 'api', aggregation, profile: 'stripe' }, plans: { p: model }, scenarios: [] } as unknown as TestFile, parseRecording(lines.join('\n'), 'log.jsonl'), period, 'log.jsonl');
  return { submitted, report: reconcileRevenue({ period, aggregation, detectedAt: '2026-02-10T00:00:00Z', plan: { name: 'p', model }, rules: { provider: 'stripe', verified: true, lateEvents: 'counted_not_billed', cancelWindowHours: 24, maxEventAgeDays: 35 }, submitted, usage: [{ id: 'a', customer: 'acme', quantity: '5', timestamp: T }] }) };
};

describe('a cancellation that came after the invoice', () => {
  for (const aggregation of ['sum', 'count'] as const) {
    it(`${aggregation}: is no usage, and no customer of its own`, () => {
      const { submitted, report } = run(aggregation, sent('a'), cancel('a', '2026-02-01T10:00:00Z'));
      expect(submitted.map((e) => e.status)).toEqual(['counted', 'adjustment']);
      expect(submitted[1]!.message).toContain('it cannot change that invoice');
      expect(report.customers.map((c) => [c.customer, c.ledgerUsage, c.billedUsage])).toEqual([['acme', ...(aggregation === 'sum' ? ['5', '5'] : ['1', '1'])]]);
      expect(report.discrepancies).toEqual([]);
    });
    it(`${aggregation}: the duplicate it was meant for stays billed`, () => {
      const { report } = run(aggregation, sent('a'), sent('b'), cancel('b', '2026-02-01T10:00:00Z'));
      expect(report.discrepancies.map((d) => [d.customer, d.cause, d.impact.amount])).toEqual([['acme', 'retry_new_identifier', aggregation === 'sum' ? '-5.00' : '-1.00']]);
    });
  }
});
