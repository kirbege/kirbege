import { describe, expect, it } from 'vitest';
import { checkRecordedEvents, parseTestFileText, runTestFile } from '../src/browser.js';

const file = (plans: string) => parseTestFileText(`version: 1\nmeter: { eventName: api }\nplans:\n${plans}`, 'billing.yml');
const ONE = file('  api: { currency: usd, baseFee: "10", usage: { type: per_unit, unitPrice: "1" } }');
const ev = (id: string, customer: string, quantity: string, timestamp = '2026-01-15T12:00:00Z') => ({ id, customer, eventName: 'api', quantity, timestamp });

describe('checkRecordedEvents', () => {
  it('bills recorded events with the file\'s only plan over an open period', () => {
    const r = checkRecordedEvents(ONE, [ev('a', 'c1', '2'), ev('b', 'c1', '3', '1999-01-01T00:00:00Z')]);
    expect(r.plan).toBe('api');
    expect(r.passed).toBe(true);
    // Without a receivedAt, arrival equals the timestamp, so even a 1999 event is in time and counts.
    expect(r.customers.c1).toEqual({ usage: '5', billableUnits: '5', total: '15.00', currency: 'usd' });
  });

  it('a period limits what is billed, and expectations work exactly like a scenario', () => {
    const r = checkRecordedEvents(ONE, [ev('a', 'c1', '2'), ev('b', 'c1', '3', '2026-02-15T12:00:00Z')], {
      period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' },
      expect: { customers: { c1: { usage: 2, total: '12' } }, events: { outside_period: 1 } },
    });
    expect(r.passed).toBe(true);
    expect(r.notCounted).toEqual([expect.objectContaining({ id: 'b', status: 'outside_period' })]);
    const bad = checkRecordedEvents(ONE, [ev('a', 'c1', '2')], { expect: { customers: { c1: { usage: 3 } } }, name: 'mine' });
    expect(bad.passed).toBe(false);
    expect(bad.report).toMatch(/✗ mine[\s\S]*usage: expected 3, got 2/);
  });

  it('needs a plan when there are several, and rejects unknown plans and bad expectations', () => {
    const two = file('  a: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }\n  b: { currency: usd, usage: { type: per_unit, unitPrice: "2" } }');
    expect(() => checkRecordedEvents(two, [])).toThrow(/Several plans are defined \(a, b\)/);
    // A file with no plans is valid (a drill or a recorder prices nothing): pricing with it says what is missing.
    const none = parseTestFileText('version: 1\nmeter: { eventName: api }\n', 'billing.yml');
    expect(none.plans).toEqual({});
    expect(() => checkRecordedEvents(none, [])).toThrow('The file defines no plan: add one under plans');
    expect(checkRecordedEvents(two, [ev('x', 'c', '1')], { plan: 'b' }).customers.c!.total).toBe('2.00');
    expect(() => checkRecordedEvents(two, [], { plan: 'z' })).toThrow(/Unknown plan "z"/);
    expect(() => checkRecordedEvents(ONE, [], { expect: { totl: 1 } })).toThrow(/totl/);
  });
});

describe('a file without scenarios', () => {
  it('is valid configuration, but running it is an error rather than a green build', () => {
    expect(ONE.scenarios).toEqual([]);
    expect(() => runTestFile(ONE)).toThrow(/no scenarios to run/);
  });
});
