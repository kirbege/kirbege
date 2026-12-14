import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { ConfigError, formatJunit, formatText, parseTestFile, runTestFile, STARTER_TEMPLATE } from '../src/index.js';

const file = (scenarios: unknown[], extra: Record<string, unknown> = {}) => ({
  version: 1,
  meter: { eventName: 'api_call' },
  plans: { simple: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.01' } } },
  scenarios,
  ...extra,
});
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };

describe('starter template', () => {
  it('parses and every prebuilt scenario passes', () => {
    const run = runTestFile(parseTestFile(parse(STARTER_TEMPLATE)));
    const notPassing = run.scenarios.filter((s) => s.status !== 'passed').map((s) => ({ name: s.name, error: s.error, mismatches: s.mismatches }));
    expect(notPassing).toEqual([]);
    expect(run.passed).toBeGreaterThanOrEqual(15);
  });
});

describe('runScenario', () => {
  it('reports mismatches with differences and a duplicate-retry hint', () => {
    const run = runTestFile(parseTestFile(file([{
      name: 'retry', plan: 'simple', period, defaults: { customer: 'cus_a' },
      events: [
        { id: 'a1', quantity: 100, timestamp: '2026-01-05T10:00:00Z' },
        { id: 'a2', quantity: 100, timestamp: '2026-01-05T10:00:00Z' },
      ],
      expect: { usage: 100, total: '1.00' },
    }])));
    const s = run.scenarios[0]!;
    expect(s.status).toBe('failed');
    expect(s.mismatches).toEqual([
      { path: 'usage', expected: '100', actual: '200', difference: '+100' },
      { path: 'total', expected: '1.00', actual: '2.00', difference: '+1.00' },
    ]);
    expect(s.hints.join('\n')).toMatch(/a1, a2 have the same customer, quantity and timestamp/);
  });

  it('explains missing usage from late events', () => {
    const run = runTestFile(parseTestFile(file([{
      name: 'late', plan: 'simple', period, defaults: { customer: 'cus_a' },
      events: [{ id: 'x', quantity: 5, timestamp: '2026-01-31T23:00:00Z', receivedAt: '2026-02-02T00:00:00Z' }],
      expect: { usage: 5 },
    }])));
    expect(run.scenarios[0]!.hints.join('\n')).toMatch(/arrived after the period's billing cutoff.*x/);
  });

  it('points at pricing when usage matches but total does not', () => {
    const run = runTestFile(parseTestFile(file([{
      name: 'price', plan: 'simple', period, defaults: { customer: 'cus_a' },
      events: [{ id: 'x', quantity: 5, timestamp: '2026-01-10T00:00:00Z' }],
      expect: { usage: 5, total: '1.00' },
    }])));
    expect(run.scenarios[0]!.hints.join('\n')).toMatch(/comes from pricing/);
  });

  it('compares amounts numerically ("1" equals "1.00")', () => {
    const run = runTestFile(parseTestFile(file([{
      name: 'n', plan: 'simple', period, defaults: { customer: 'cus_a' },
      events: [{ id: 'x', quantity: 100, timestamp: '2026-01-10T00:00:00Z' }],
      expect: { total: 1 },
    }])));
    expect(run.scenarios[0]!.status).toBe('passed');
  });

  it('errors (not fails) when shorthand is used with several customers', () => {
    const run = runTestFile(parseTestFile(file([{
      name: 'multi', plan: 'simple', period,
      events: [
        { id: 'a', customer: 'cus_a', timestamp: '2026-01-10T00:00:00Z' },
        { id: 'b', customer: 'cus_b', timestamp: '2026-01-10T00:00:00Z' },
      ],
      expect: { total: '0.02' },
    }])));
    expect(run.scenarios[0]).toMatchObject({ status: 'error', error: expect.stringMatching(/exactly one customer/) });
    expect(run.errored).toBe(1);
  });

  it('filters scenarios with only', () => {
    const s = { plan: 'simple', period, defaults: { customer: 'c' }, events: [], expect: { usage: 0 } };
    const run = runTestFile(parseTestFile(file([{ name: 'a', ...s }, { name: 'b', ...s }])), { only: ['b'] });
    expect(run.scenarios.map((x) => x.name)).toEqual(['b']);
  });
});

describe('config validation', () => {
  const ok = { name: 's', plan: 'simple', period, defaults: { customer: 'c' }, events: [], expect: { usage: 0 } };
  it.each([
    ['unknown plan', file([{ ...ok, plan: 'nope' }]), /unknown plan "nope"/],
    ['duplicate names', file([ok, ok]), /duplicate scenario name/],
    ['missing customer', file([{ ...ok, defaults: undefined, events: [{ id: 'e', timestamp: '2026-01-10T00:00:00Z' }] }]), /no customer/],
    ['timestamp without timezone', file([{ ...ok, period: { start: '2026-01-01', end: period.end } }]), /timezone/],
    ['unknown field (typo)', file([{ ...ok, expected: {} }]), /expected/],
    ['nothing asserted', file([{ ...ok, expect: {} }]), /nothing to assert/],
    ['shorthand and customers', file([{ ...ok, expect: { total: 1, customers: {} } }]), /not both/],
    ['wrong version', { ...file([ok]), version: 2 }, /version/],
  ])('rejects %s', (_n, raw, msg) => {
    expect(() => parseTestFile(raw)).toThrow(ConfigError);
    expect(() => parseTestFile(raw)).toThrow(msg);
  });
});

describe('reports', () => {
  const run = runTestFile(parseTestFile(file([
    { name: 'good', plan: 'simple', period, defaults: { customer: 'c' }, events: [], expect: { usage: 0 } },
    { name: 'bad <&>', plan: 'simple', period, defaults: { customer: 'c' }, events: [{ id: 'e', timestamp: '2026-01-10T00:00:00Z' }], expect: { usage: 2 } },
  ])));
  it('text report summarizes and details failures', () => {
    const text = formatText(run);
    expect(text).toMatch(/✓ good/);
    expect(text).toMatch(/✗ bad <&>[\s\S]*usage: expected 2, got 1 \(-1\)/);
    expect(text).toMatch(/1 passed, 1 failed \(2 scenarios\)/);
  });
  it('junit report escapes XML and marks failures', () => {
    const xml = formatJunit(run);
    expect(xml).toMatch(/<testsuites tests="2" failures="1" errors="0"/);
    expect(xml).toContain('name="bad &lt;&amp;&gt;"');
    expect(xml).toMatch(/<failure message="usage: expected 2, got 1">/);
  });
});

describe('attribution and per-event assertions (integration)', () => {
  const two = (expectBlock: unknown, events?: unknown[]) => runTestFile(parseTestFile(file([{
    name: 's', plan: 'simple', period,
    events: events ?? [
      { id: 'a1', customer: 'cus_a', quantity: 100, timestamp: '2026-01-05T10:00:00Z' },
      { id: 'x1', customer: 'cus_typo', quantity: 50, timestamp: '2026-01-05T10:00:00Z' },
    ],
    expect: expectBlock,
  }]))).scenarios[0]!;

  it('fails when usage is attributed to a customer missing from expect.customers', () => {
    const s = two({ customers: { cus_a: { usage: 100 } } });
    expect(s.status).toBe('failed');
    expect(s.mismatches).toContainEqual({ path: 'customers.cus_typo', expected: 'not billed (not in expect.customers)', actual: 'usage 50, total 0.50' });
    expect(s.hints.join('\n')).toMatch(/attributed to customer\(s\) not listed in expect\.customers: cus_typo/);
  });

  it('does not flag unlisted customers whose events were all dropped', () => {
    const s = two({ customers: { cus_a: { usage: 100 } } }, [
      { id: 'a1', customer: 'cus_a', quantity: 100, timestamp: '2026-01-05T10:00:00Z' },
      { id: 'x1', customer: 'cus_b', quantity: 'oops', timestamp: '2026-01-05T10:00:00Z' },
    ]);
    expect(s.status).toBe('passed');
  });

  it('asserts exact outcomes per event, including repeated IDs in input order', () => {
    const events = [
      { id: 'e1', customer: 'cus_a', timestamp: '2026-01-05T10:00:00Z' },
      { id: 'e1', customer: 'cus_a', timestamp: '2026-01-05T10:00:00Z', receivedAt: '2026-01-05T10:00:01Z' },
      { id: 'late', customer: 'cus_a', timestamp: '2026-01-31T23:59:00Z', receivedAt: '2026-02-01T01:30:00Z' },
    ];
    expect(two({ eventStatus: { e1: ['counted', 'duplicate'], late: 'late' } }, events).status).toBe('passed');
    const wrong = two({ eventStatus: { e1: ['duplicate', 'counted'] } }, events);
    expect(wrong.mismatches).toEqual([{ path: 'eventStatus.e1', expected: 'duplicate, counted', actual: 'counted, duplicate' }]);
  });

  it('explains cross-customer identifier collisions', () => {
    const s = two({ customers: { cus_a: { usage: 100 }, cus_b: { usage: 100 } } }, [
      { id: 'evt_1', customer: 'cus_a', quantity: 100, timestamp: '2026-01-05T10:00:00Z' },
      { id: 'evt_1', customer: 'cus_b', quantity: 100, timestamp: '2026-01-05T10:00:00Z', receivedAt: '2026-01-05T10:00:02Z' },
    ]);
    expect(s.mismatches).toContainEqual({ path: 'customers.cus_b.usage', expected: '100', actual: '0', difference: '-100' });
    expect(s.hints.join('\n')).toMatch(/Event evt_1 \(customer cus_b\) reused an identifier already sent for customer cus_a/);
  });

  it('turns an invalid event timestamp into a rejected event, not a config error', () => {
    const s = two({ events: { rejected: 1, counted: 1 } }, [
      { id: 'ok', customer: 'cus_a', timestamp: '2026-01-05T10:00:00Z' },
      { id: 'bad', customer: 'cus_a', timestamp: '2026-02-30T10:00:00Z' },
    ]);
    expect(s.status).toBe('passed');
  });
});

describe('meter profiles', () => {
  const scenario = (meter?: unknown) => ({
    name: 'replay', plan: 'simple', period, defaults: { customer: 'c' }, ...(meter ? { meter } : {}),
    events: [
      { id: 'e', quantity: 1, timestamp: '2026-01-05T10:00:00Z' },
      { id: 'e', quantity: 1, timestamp: '2026-01-05T10:00:00Z', receivedAt: '2026-01-07T10:00:00Z' },
    ],
    expect: { usage: 1 },
  });
  it('stripe is the default; metronome extends dedupe to 34 days', () => {
    expect(runTestFile(parseTestFile(file([scenario()]))).scenarios[0]!.status).toBe('failed');
    expect(runTestFile(parseTestFile(file([scenario({ profile: 'metronome' })]))).scenarios[0]!.status).toBe('passed');
    expect(runTestFile(parseTestFile(file([scenario()], { meter: { eventName: 'api_call', profile: 'metronome' } }))).scenarios[0]!.status).toBe('passed');
  });
  it('explicit settings override the profile', () => {
    const f = parseTestFile(file([scenario({ profile: 'metronome', dedupeWindowHours: 1 })]));
    expect(runTestFile(f).scenarios[0]!.status).toBe('failed');
  });
});

describe('config validation for time and assertions', () => {
  const ok = { name: 's', plan: 'simple', period, defaults: { customer: 'c' }, events: [{ id: 'e', timestamp: '2026-01-05T10:00:00Z' }], expect: { usage: 1 } };
  it.each([
    ['impossible period date', file([{ ...ok, period: { start: '2026-02-01T00:00:00Z', end: '2026-02-30T00:00:00Z' } }]), /valid ISO-8601/],
    ['impossible receivedAt', file([{ ...ok, events: [{ id: 'e', timestamp: '2026-01-05T10:00:00Z', receivedAt: '2026-01-32T00:00:00Z' }] }]), /valid ISO-8601/],
    ['eventStatus for unknown event', file([{ ...ok, expect: { eventStatus: { nope: 'counted' } } }]), /no event with id "nope"/],
    ['unknown profile', file([ok], { meter: { eventName: 'api_call', profile: 'chargebee' } }), /profile/],
  ])('rejects %s', (_n, raw, msg) => {
    expect(() => parseTestFile(raw)).toThrow(msg);
  });
});
