/**
 * The oracle checked against amounts worked out by hand. If these fail, every expectation the suite derives from the
 * oracle is suspect, so they run first and in `npm test`.
 */
import { describe, expect, it } from 'vitest';
import { CONTRACT } from '../src/contract.js';
import type { UsageEvent } from '../src/model.js';
import { runOracle } from '../src/oracle/oracle.js';
import { creditAppliedMinor, priceMinor } from '../src/oracle/pricing.js';
import { Q } from '../src/oracle/rational.js';

const p = (m: keyof typeof CONTRACT, units: string) => priceMinor(CONTRACT[m].price, Q.parse(units));

describe('exact arithmetic', () => {
  it('parses, adds and prints decimals exactly', () => {
    expect(Q.parse('0.1').add(Q.parse('0.2')).toDecimal()).toBe('0.3');
    expect(Q.parse('-1.250').toDecimal()).toBe('-1.25');
    expect(Q.parse('558.246').mul(Q.of(1000n)).toDecimal()).toBe('558246');
    expect(() => Q.parse('1e3')).toThrow();
  });
  it('rounds half away from zero', () => {
    expect(Q.parse('2.5').roundHalfUp()).toBe(3n);
    expect(Q.parse('2.4999').roundHalfUp()).toBe(2n);
    expect(Q.parse('-2.5').roundHalfUp()).toBe(-3n);
  });
});

describe('pricing (worked by hand)', () => {
  it('per event: 287 events at 1¢ is $2.87', () => expect(p('posthog_events', '287')).toBe(287n));
  it('per unit with sub-cent prices: 37,073.239 s at $0.0004 is $14.8292956 → $14.83', () => expect(p('trigger_compute_seconds', '37073.239')).toBe(1483n));
  it('graduated: 650 requests = 100 free + 400 × 2¢ + 150 × 1¢ = $9.50', () => expect(p('posthog_api_requests', '650')).toBe(950n));
  it('graduated: the free tier ends at 100 inclusive', () => {
    expect(p('posthog_api_requests', '100')).toBe(0n);
    expect(p('posthog_api_requests', '101')).toBe(2n);
  });
  it('graduated: 12,340 rows = 10,000 × $0.001 + 2,340 × $0.0005 = $11.17', () => expect(p('questdb_rows_ingested', '12340')).toBe(1117n));
  it('volume: the tier holding the total prices every unit, so 101 runs cost less than 100', () => {
    expect(p('trigger_task_runs', '100')).toBe(1000n);
    expect(p('trigger_task_runs', '101')).toBe(808n);
    expect(p('trigger_task_runs', '251')).toBe(1255n);
  });
  it('zero and negative usage cost nothing', () => {
    expect(p('posthog_events', '0')).toBe(0n);
    expect(p('posthog_events', '-3')).toBe(0n);
  });
  it('credit covers the charges up to its balance, never below zero', () => {
    expect(creditAppliedMinor('1.50', 288n)).toBe(150n);
    expect(creditAppliedMinor('1.50', 100n)).toBe(100n);
    expect(creditAppliedMinor('1.50', 0n)).toBe(0n);
    expect(creditAppliedMinor(undefined, 500n)).toBe(0n);
  });
});

describe('runOracle', () => {
  const ev = (o: Partial<UsageEvent> & { eventId: string }): UsageEvent => ({
    customerId: 'acct_basalt', eventType: 'posthog_events', quantity: '1', timestamp: '2026-11-10T00:00:00Z', receivedAt: '2026-11-10T00:00:05Z',
    sourceApp: 'posthog', idempotencyKey: o.eventId, billable: true, ...o,
  });
  const events: UsageEvent[] = [
    ev({ eventId: 'e1' }),
    ev({ eventId: 'e1-retry', idempotencyKey: 'e1', receivedAt: '2026-11-10T00:00:30Z' }), // retried emission
    ev({ eventId: 'e2-conflict', idempotencyKey: 'e2', quantity: '5', receivedAt: '2026-11-10T00:01:00Z' }),
    ev({ eventId: 'e2', receivedAt: '2026-11-10T00:00:10Z' }), // received first, so it wins
    ev({ eventId: 'e3', billable: false }), // internal traffic
    ev({ eventId: 'e4', timestamp: '2026-12-01T00:00:00Z', receivedAt: '2026-12-01T00:00:01Z' }), // next period
    ev({ eventId: 'e5', customerId: 'acct_nobody' }), // no such account
    ev({ eventId: 'e6', timestamp: '2026-11-30T23:59:00Z', receivedAt: '2026-12-01T00:30:00Z' }), // late, within grace
    ev({ eventId: 'e7', timestamp: '2026-11-30T23:59:00Z', receivedAt: '2026-12-02T00:00:00Z' }), // after the invoice closed
  ];

  it('suppresses duplicates, skips non-billable, other periods and unknown accounts, and still owes late usage', () => {
    const r = runOracle(events);
    const t = r.byCustomer.get('acct_basalt')!.get('posthog_events')!;
    expect(t.usageKeys).toEqual(['e1', 'e2', 'e6', 'e7']);
    expect(t.units.toDecimal()).toBe('4');
    expect(t.chargeMinor).toBe(4n);
    expect(r.stats).toMatchObject({ emissions: 9, duplicatesSuppressed: 2, conflictingDuplicates: 1, nonBillable: 1, outsidePeriod: 1, unattributed: 1, lateWithinGrace: 1, lateAfterClose: 1 });
  });

  it('attributes usage to the account on the event, and applies credit per subscription', () => {
    const r = runOracle([...events, ev({ eventId: 'a1', customerId: 'acct_aurora', quantity: '250' })]);
    expect(r.byCustomer.get('acct_aurora')!.get('posthog_events')!.chargeMinor).toBe(250n);
    // Aurora has $1.00 of credit on its PostHog subscription.
    expect(r.invoiceTotals.get('acct_aurora')!.get('posthog')).toEqual({ chargesMinor: 250n, creditMinor: 100n, totalMinor: 150n });
    expect(r.invoiceTotals.get('acct_aurora')!.get('triggerdev')!.creditMinor).toBe(0n);
  });
});
