import { describe, expect, it } from 'vitest';
import { compareBaseline, ConfigError, createBaseline, formatBaselineText, formatJunit, parseBaseline, parseTestFile, runTestFile, serializeBaseline } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const config = (unitPrice: string, extraScenarios: unknown[] = []) => parseTestFile({
  version: 1,
  meter: { eventName: 'api_call' },
  plans: { p: { currency: 'usd', usage: { type: 'per_unit', unitPrice } } },
  scenarios: [
    {
      name: 'two customers', plan: 'p', period,
      events: [
        { id: 'a', customer: 'cus_b', quantity: 1000, timestamp: '2026-01-05T00:00:00Z' },
        { id: 'b', customer: 'cus_a', quantity: 500, timestamp: '2026-01-05T00:00:00Z' },
      ],
      expect: { events: { counted: 2 } },
    },
    ...extraScenarios,
  ],
});
const run = (unitPrice: string, extra: unknown[] = []) => runTestFile(config(unitPrice, extra));

describe('createBaseline', () => {
  it('produces a stable, sorted snapshot without volatile data', () => {
    const b = createBaseline(run('0.01'));
    expect(b).toEqual({
      format: 'kirbege-baseline', version: 1,
      scenarios: { 'two customers': { plan: 'p', customers: {
        cus_a: { currency: 'usd', usage: '500', billableUnits: '500', total: '5.00' },
        cus_b: { currency: 'usd', usage: '1000', billableUnits: '1000', total: '10.00' },
      }, events: { counted: 2 } } },
    });
    expect(Object.keys(b.scenarios['two customers']!.customers)).toEqual(['cus_a', 'cus_b']);
    expect(serializeBaseline(b)).toBe(serializeBaseline(createBaseline(run('0.01'))));
  });

  it('omits errored scenarios but keeps previous entries when merging', () => {
    const broken = { name: 'broken', plan: 'p', period, events: [
      { id: 'x', customer: 'c1', timestamp: '2026-01-05T00:00:00Z' }, { id: 'y', customer: 'c2', timestamp: '2026-01-05T00:00:00Z' },
    ], expect: { total: 1 } }; // shorthand with 2 customers → error
    const r = run('0.01', [broken]);
    expect(r.errored).toBe(1);
    expect(Object.keys(createBaseline(r).scenarios)).toEqual(['two customers']);
    const prev = { format: 'kirbege-baseline' as const, version: 1 as const, scenarios: { broken: { plan: 'p', customers: {} } } };
    expect(Object.keys(createBaseline(r, prev).scenarios)).toEqual(['broken', 'two customers']);
  });
});

describe('compareBaseline', () => {
  const baseline = createBaseline(run('0.01'));

  it('reports no changes for identical results', () => {
    const cmp = compareBaseline(baseline, run('0.01'));
    expect(cmp).toMatchObject({ changes: [], added: [], removed: [], regressions: 0 });
    expect(formatBaselineText(cmp)).toBe('Baseline: no changes.\n');
  });

  it('detects a 15% invoice increase with previous, new, difference and scenario', () => {
    const cmp = compareBaseline(baseline, run('0.0115'));
    expect(cmp.changes).toEqual([
      { scenario: 'two customers', customer: 'cus_a', field: 'total', previous: '5.00', current: '5.75', difference: '+0.75', percent: '+15.00', regression: true },
      { scenario: 'two customers', customer: 'cus_b', field: 'total', previous: '10.00', current: '11.50', difference: '+1.50', percent: '+15.00', regression: true },
    ]);
    const text = formatBaselineText(cmp, { source: 'b.json' });
    expect(text).toContain('✗ two customers › cus_a total: 5.00 → 5.75 (+0.75, +15.00%)');
    expect(text).toMatch(/2 change\(s\) exceed the 0% tolerance.*--update-baseline/);
  });

  it('respects the tolerance', () => {
    expect(compareBaseline(baseline, run('0.0115'), { tolerancePercent: 15 }).regressions).toBe(0);
    expect(compareBaseline(baseline, run('0.0116'), { tolerancePercent: 15 }).regressions).toBe(2);
    expect(compareBaseline(baseline, run('0.009'), { tolerancePercent: 15 }).changes[0]!.percent).toBe('-10.00');
  });

  it('always flags changes from zero', () => {
    const zero = createBaseline(run('0'));
    const cmp = compareBaseline(zero, run('0.01'), { tolerancePercent: 1000 });
    expect(cmp.changes[0]).toMatchObject({ previous: '0.00', current: '5.00', percent: null, regression: true });
    expect(formatBaselineText(cmp)).toContain('(+5.00, from zero)');
  });

  it('reports added and removed scenarios and customers without failing', () => {
    const extra = { name: 'new one', plan: 'p', period, defaults: { customer: 'c' }, events: [], expect: { usage: 0 } };
    const withExtra = createBaseline(run('0.01'));
    withExtra.scenarios['two customers']!.customers.cus_gone = { currency: 'usd', usage: '1', billableUnits: '1', total: '0.01' };
    withExtra.scenarios['deleted scenario'] = { plan: 'p', customers: {} };
    const cmp = compareBaseline(withExtra, run('0.01', [extra]), { configScenarios: ['two customers', 'new one'] });
    expect(cmp.added).toEqual([{ scenario: 'new one' }]);
    expect(cmp.removed).toEqual([{ scenario: 'two customers', customer: 'cus_gone' }, { scenario: 'deleted scenario' }]);
    expect(cmp.regressions).toBe(0);
  });

  it('adds a baseline suite to JUnit output', () => {
    const r = run('0.0115');
    const xml = formatJunit(r, 'kirbege', compareBaseline(baseline, r));
    expect(xml).toMatch(/<testsuites tests="2" failures="1"/);
    expect(xml).toContain('<testcase classname="kirbege.baseline" name="two customers"');
    expect(xml).toContain('cus_a total: 5.00 → 5.75 (+0.75, +15.00%)');
  });
});

describe('parseBaseline', () => {
  it.each([
    ['null', null],
    ['results file instead of baseline', { format: 'kirbege-results', version: 1, scenarios: [] }],
    ['wrong version', { format: 'kirbege-baseline', version: 2, scenarios: {} }],
    ['non-string total', { format: 'kirbege-baseline', version: 1, scenarios: { s: { plan: 'p', customers: { c: { currency: 'usd', usage: '1', billableUnits: '1', total: 1 } } } } }],
  ])('rejects %s', (_n, raw) => {
    expect(() => parseBaseline(raw)).toThrow(ConfigError);
  });
  it('round-trips a serialized baseline', () => {
    const b = createBaseline(run('0.01'));
    expect(parseBaseline(JSON.parse(serializeBaseline(b)))).toEqual(b);
  });
});
