/** A ledger's times are read one way everywhere, and one that cannot be read stops the run instead of leaving the row out. */
import { describe, expect, it } from 'vitest';
import { aggregateLedger, checkLedger, ConfigError, parseLedger } from '../src/index.js';
import { ledgerTime } from '../src/meter.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const ms = Date.parse('2026-01-10T12:00:00Z');
const text = (t: string | number) => `id,customer,quantity,timestamp\ne0,a,1,2026-01-10T12:00:00Z\ne1,a,1000,${t}`;
const plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const run = (usage: ReturnType<typeof parseLedger>) => reconcileRevenue({ period, plan, aggregation: 'sum', usage, providerTotals: { a: '1' }, detectedAt: '2026-02-03T00:00:00Z', rules: { provider: 'stripe' } });

describe('the times of a ledger', () => {
  it('ISO-8601 with a timezone, or unix seconds', () => {
    expect([ledgerTime('2026-01-10T13:00:00+01:00'), ledgerTime(String(ms / 1000)), ledgerTime('100000000')]).toEqual([ms, ms, 100_000_000_000]);
    expect(run(parseLedger(text(ms / 1000), 'l')).customers[0]!.ledgerUsage).toBe('1001');
  });
  it.each([['milliseconds', String(ms), 'looks like milliseconds; use ISO-8601 with a timezone, or unix seconds'], ['microseconds', `${ms}000`, 'is neither'], ['a date without separators', '20260110', 'is neither'], ['a date alone', '2026-01-10', 'is neither']])(
    '%s: the run stops and names it, read whole or in totals (before, for digits: the row was left out and 100.00 was never looked for)', (_n, t, why) => {
      expect(ledgerTime(t)).toBeNull();
      const compact = { period, aggregation: 'sum' as const };
      for (const rows of [parseLedger(text(t), 'l'), parseLedger(text(t), 'l', { compact })]) {
        expect(() => run(rows)).toThrow(ConfigError);
        expect(() => run(rows)).toThrow(`ledger timestamp "${t}" ${why}`);
      }
      expect(() => aggregateLedger(parseLedger(text(t), 'l'), 'sum', period)).toThrow(`"${t}" ${why}`);
      expect(checkLedger(text(t), 'l', { period }).ok).toBe(false);
    });
});
