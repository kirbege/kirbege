import { describe, expect, it } from 'vitest';
import { METER_PROFILES, parseTestFileText, processEvents, runTestFile, type UsageEvent } from '../src/browser.js';

const STRIPE = { ...METER_PROFILES.stripe, eventName: 'api' };
const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const ev = (id: string, q: number, rcv: string, extra: Partial<UsageEvent> = {}): UsageEvent =>
  ({ id, eventName: 'api', customerId: 'c', quantity: q, timestamp: '2026-01-10T00:00:00Z', receivedAt: rcv, ...extra });
const cancel = (id: string, target: string, rcv: string): UsageEvent => ({ id, eventName: 'api', customerId: '(correction)', quantity: 0, timestamp: rcv, receivedAt: rcv, cancels: target });

describe('corrections (Stripe meter event cancellations)', () => {
  it('removes the cancelled usage and attributes the correction to the right customer', () => {
    const r = processEvents(STRIPE, [ev('a', 5, '2026-01-10T00:00:00Z'), ev('b', 3, '2026-01-10T00:00:00Z'), cancel('x', 'a', '2026-01-10T05:00:00Z')], JAN);
    expect(r.usageByCustomer).toEqual({ c: '3' });
    expect(r.outcomes.map((o) => o.status)).toEqual(['cancelled', 'counted', 'adjustment']);
    expect(r.outcomes[2]).toMatchObject({ customerId: 'c', cancelled: 'a' });
  });

  it('refuses a cancellation that is too late, for an unknown identifier, twice, or on a provider without them', () => {
    const late = processEvents(STRIPE, [ev('a', 5, '2026-01-10T00:00:00Z'), cancel('x', 'a', '2026-01-11T00:00:01Z')], JAN);
    expect(late.outcomes[1]).toMatchObject({ status: 'rejected', reason: 'cancel_too_late' });
    expect(late.usageByCustomer).toEqual({ c: '5' });
    const missing = processEvents(STRIPE, [cancel('x', 'nope', '2026-01-10T00:00:00Z')], JAN);
    expect(missing.outcomes[0]).toMatchObject({ reason: 'cancel_target_missing' });
    const twice = processEvents(STRIPE, [ev('a', 5, '2026-01-10T00:00:00Z'), cancel('x', 'a', '2026-01-10T01:00:00Z'), cancel('y', 'a', '2026-01-10T02:00:00Z')], JAN);
    expect(twice.outcomes[2]).toMatchObject({ status: 'rejected', reason: 'cancel_target_missing', message: expect.stringMatching(/already cancelled/) });
    const metronome = processEvents({ ...METER_PROFILES.metronome, eventName: 'api' }, [ev('a', 5, '2026-01-10T00:00:00Z'), cancel('x', 'a', '2026-01-10T01:00:00Z')], JAN);
    expect(metronome.outcomes[1]).toMatchObject({ reason: 'cancel_not_supported' });
  });

  it('a cancellation that arrives before its event (out of order) finds nothing to cancel', () => {
    const r = processEvents(STRIPE, [ev('a', 5, '2026-01-10T02:00:00Z'), cancel('x', 'a', '2026-01-10T01:00:00Z')], JAN);
    expect(r.outcomes.map((o) => o.status)).toEqual(['counted', 'rejected']);
  });
});

describe('missing usage (revenue leakage) explanations', () => {
  const run = (events: string, expectYaml: string) => runTestFile(parseTestFileText(`
version: 1
meter: { eventName: api }
plans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }
scenarios:
  - name: s
    plan: p
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    events: ${events}
    expect: ${expectYaml}
`)).scenarios[0]!;

  it('says usage was never sent when no dropped event explains the shortfall', () => {
    const r = run('[{ id: a, customer: c, quantity: 4, timestamp: "2026-01-02T00:00:00Z" }]', '{ customers: { c: { usage: 10 } } }');
    expect(r.hints.join('\n')).toMatch(/c's usage is 6 short and none of its events was dropped: that usage was never sent/);
  });

  it('says how much dropped events explain, and how much was never sent', () => {
    const r = run('[{ id: a, customer: c, quantity: 4, timestamp: "2026-01-02T00:00:00Z" }, { id: b, customer: c, quantity: 2, timestamp: "2025-01-02T00:00:00Z", receivedAt: "2026-01-03T00:00:00Z" }]',
      '{ customers: { c: { usage: 10 } } }');
    expect(r.hints.join('\n')).toMatch(/Dropped events explain only 2 of c's shortfall of 6; the other 4 was never sent/);
  });

  // In floating point 0.1 + 0.2 is 0.30000000000000004: the hint would have printed that, and a shortfall of 0.3
  // fully explained by those two events would have depended on a tolerance to stay quiet.
  it('adds fractional quantities exactly', () => {
    const late = (id: string, q: string) => `{ id: ${id}, customer: c, quantity: "${q}", timestamp: "2025-01-02T00:00:00Z", receivedAt: "2026-01-03T00:00:00Z" }`;
    const partly = run(`[{ id: a, customer: c, quantity: 4, timestamp: "2026-01-02T00:00:00Z" }, ${late('b', '0.1')}, ${late('d', '0.2')}]`, '{ customers: { c: { usage: "4.5" } } }');
    expect(partly.hints.join('\n')).toMatch(/Dropped events explain only 0\.3 of c's shortfall of 0\.5; the other 0\.2 was never sent/);
    const fully = run(`[{ id: a, customer: c, quantity: 4, timestamp: "2026-01-02T00:00:00Z" }, ${late('b', '0.1')}, ${late('d', '0.2')}]`, '{ customers: { c: { usage: "4.3" } } }');
    expect(fully.hints.join('\n')).not.toMatch(/never sent/);
  });

  it('stays quiet when dropped events fully explain it', () => {
    const r = run('[{ id: a, customer: c, quantity: 4, timestamp: "2026-01-02T00:00:00Z" }, { id: a, customer: c, quantity: 6, timestamp: "2026-01-02T00:00:00Z" }]',
      '{ customers: { c: { usage: 10 } } }');
    expect(r.hints.join('\n')).not.toMatch(/never sent/);
  });
});
