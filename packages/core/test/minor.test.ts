/** Minor units as exact numbers: nothing is rounded; what cannot be held exactly is an error (core minor.ts). */
import { describe, expect, it } from 'vitest';
import { exposureOf } from '../src/exposure.js';
import { compareMigration } from '../src/migration.js';
import { addMinor, exactMinor, minorInDigits, MinorUnitRangeError, sumMinor } from '../src/minor.js';

const MAX = Number.MAX_SAFE_INTEGER; // 9007199254740991
const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
/** A migration check over one invoice whose only line costs `amountMinor`. */
const toleranceCheckInput = (amountMinor: number) => compareMigration(
  [{ id: 'in_1', customer: 'c', period: JAN, currency: 'usd', status: 'paid', lines: [{ id: 'l', kind: 'usage', quantity: '1', amountMinor }], totalMinor: amountMinor, source: 'test' }],
  [], { period: JAN, from: 'Stripe', to: 'Metronome' });

describe('exactMinor', () => {
  it('takes whole numbers up to Number.MAX_SAFE_INTEGER, of either sign, in any of the three forms', () => {
    for (const v of [0, 1, -1, 123456, MAX, -MAX]) {
      expect(exactMinor(v)).toBe(v);
      expect(exactMinor(String(v))).toBe(v);
      expect(exactMinor(BigInt(v))).toBe(v);
    }
  });

  it('refuses Number.MAX_SAFE_INTEGER + 1 and beyond instead of rounding', () => {
    for (const v of [MAX + 1, -(MAX + 1), 2 ** 60, 1e21, Number.POSITIVE_INFINITY, Number.NaN, 0.5, 100.01]) expect(() => exactMinor(v)).toThrow(MinorUnitRangeError);
    // As text and as bigint the value is still exact when it arrives, so the error can name it to the last digit.
    expect(() => exactMinor('9007199254740992', 'impact')).toThrow('impact: 9007199254740992 minor units is outside the range that can be held exactly (±9007199254740991)');
    expect(() => exactMinor('9007199254740993')).toThrow(/9007199254740993/);
    expect(() => exactMinor(-9007199254740993n)).toThrow(/-9007199254740993/);
  });

  it('refuses the largest PostgreSQL BIGINT and NUMERIC sums past it', () => {
    expect(() => exactMinor('9223372036854775807')).toThrow(/9223372036854775807/);
    expect(() => exactMinor('-9223372036854775808')).toThrow(MinorUnitRangeError);
    expect(() => exactMinor('123456789012345678901234567890')).toThrow(MinorUnitRangeError);
    expect(() => exactMinor(`9${'0'.repeat(400)}`)).toThrow(/…/); // a long value is cut short in the message
  });

  it('refuses text that is not a whole number, where Number() would have guessed', () => {
    for (const v of ['', ' ', '12.00', '1e3', '0x10', '12abc', '+5', 'NaN', '1_000']) expect(() => exactMinor(v)).toThrow(/not a whole number of minor units/);
    expect(Number('')).toBe(0); // what the old conversion made of an empty string
  });
});

describe('adding', () => {
  it('adds exactly up to the limit and refuses the first unit past it', () => {
    expect(addMinor(MAX - 1, 1)).toBe(MAX);
    expect(addMinor(-MAX + 1, -1)).toBe(-MAX);
    expect(() => addMinor(MAX, 1, 'confirmed under-billing')).toThrow('confirmed under-billing: 9007199254740992 minor units is outside');
    expect(() => addMinor(-MAX, -1)).toThrow(MinorUnitRangeError);
    // Plain addition gives a wrong answer here, silently: this is the defect.
    expect(MAX + 2).toBe(MAX + 1);
    expect(() => addMinor(MAX, 2)).toThrow(/9007199254740993/);
    expect(() => addMinor(MAX + 1, 0)).toThrow(MinorUnitRangeError);
    expect(() => addMinor(0, 1.5)).toThrow(MinorUnitRangeError);
  });

  it('a running total of both signs cannot lose a unit on the way and come back into range', () => {
    // 2^53 - 1, + 2, - 2: plain numbers give 2^53 - 2 (one unit lost); checked addition stops at the second step.
    expect([MAX, 2, -2].reduce((s, v) => s + v, 0)).toBe(MAX - 1);
    expect(() => [MAX, 2, -2].reduce((s, v) => addMinor(s, v), 0)).toThrow(MinorUnitRangeError);
    // sumMinor adds as BigInt, so the same sum in any order is exact.
    expect(sumMinor([MAX, 2, -2])).toBe(MAX);
    expect(sumMinor([2, MAX, -2, null, undefined, '-1', 1n])).toBe(MAX);
    expect(() => sumMinor([MAX, 1])).toThrow(/9007199254740992/);
  });

  it('adds up many customers exactly, and says so when the total cannot be held', () => {
    const each = 90_071_992_000; // about 900 million in a two-decimal currency, per customer
    const customers = Array.from({ length: 100_000 }, (_, i) => each + (i % 7));
    const exact = customers.reduce((s, v) => s + BigInt(v), 0n);
    expect(BigInt(sumMinor(customers))).toBe(exact);
    expect(BigInt(customers.reduce((s, v) => addMinor(s, v), 0))).toBe(exact);
    expect(() => sumMinor([...customers, each * 10], 'expected charges')).toThrow(/^expected charges: \d+ minor units is outside/);
  });

  it('survives JSON: what is serialized is what is read back, at the limit', () => {
    const report = { a: MAX, b: -MAX, total: sumMinor([MAX - 5, 5]) };
    expect(JSON.stringify(report)).toBe('{"a":9007199254740991,"b":-9007199254740991,"total":9007199254740991}');
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
    // Past the limit JSON.parse rounds without a word; exactMinor is what notices.
    const parsed = JSON.parse('{"amountMinor":9007199254740993}') as { amountMinor: number };
    expect(parsed.amountMinor).toBe(9007199254740992);
    expect(() => exactMinor(parsed.amountMinor)).toThrow(MinorUnitRangeError);
  });
});

describe('what a refusal says', () => {
  const said = (f: () => unknown) => { try { f(); } catch (e) { return `${(e as Error).name}: ${(e as Error).message}`; } return 'no error'; };
  const outside = 'minor units is outside the range that can be held exactly (±9007199254740991)';

  it('names the amount and what it was, and gives a long one\'s first sixty characters', () => {
    expect(said(() => exactMinor(0.5))).toBe('MinorUnitRangeError: amount: 0.5 is not a whole number of minor units');
    expect(said(() => exactMinor('12.00'))).toBe('MinorUnitRangeError: amount: "12.00" is not a whole number of minor units');
    // What a provider's JSON may hold in place of a number.
    expect(said(() => exactMinor(null as never))).toBe('MinorUnitRangeError: amount: null is not a whole number of minor units');
    expect(said(() => exactMinor({} as never, 'line'))).toBe('MinorUnitRangeError: line: [object Object] is not a whole number of minor units');
    const sixty = '9'.repeat(60);
    expect(said(() => exactMinor(sixty))).toBe(`MinorUnitRangeError: amount: ${sixty} ${outside}`);
    expect(said(() => exactMinor(`${sixty}1`))).toBe(`MinorUnitRangeError: amount: ${sixty}… ${outside}`);
    expect(said(() => exactMinor(`${'x'.repeat(60)}yz`))).toBe(`MinorUnitRangeError: amount: "${'x'.repeat(60)}" is not a whole number of minor units`);
    expect(said(() => addMinor(MAX, 1))).toBe(`MinorUnitRangeError: total: 9007199254740992 ${outside}`);
    expect(said(() => addMinor(MAX + 1, 0))).toBe(`MinorUnitRangeError: total: 9007199254740992 ${outside}`);
    expect(said(() => sumMinor([MAX, 1]))).toBe(`MinorUnitRangeError: total: 9007199254740992 ${outside}`);
    expect(said(() => sumMinor(['x']))).toBe('MinorUnitRangeError: total: "x" is not a whole number of minor units');
    expect(said(() => minorInDigits(0.5, 2, 3))).toBe('MinorUnitRangeError: amount: 0.5 is not a whole number of minor units');
  });

  it('the limit is the same on the negative side, and a term out of range is refused where the sum would fit', () => {
    expect(sumMinor([-MAX + 1, -1])).toBe(-MAX);
    expect(said(() => sumMinor([-MAX, -1]))).toBe(`MinorUnitRangeError: total: -9007199254740992 ${outside}`);
    // 2^53 − 1 can be held; 2^53 as a term was already rounded from something, and half a unit is no amount.
    expect(() => addMinor(MAX + 1, -1)).toThrow(MinorUnitRangeError);
    expect(() => addMinor(1.5, 0.5)).toThrow(MinorUnitRangeError);
  });

  it('an amount in more decimals is the same amount; in fewer, only where nothing is cut off', () => {
    expect([minorInDigits(1234, 2, 2), minorInDigits(1234, 2, 4), minorInDigits(123400, 4, 2), minorInDigits(123401, 4, 2), minorInDigits(-1200, 2, 0)]).toEqual([1234, 123400, 1234, null, -12]);
    expect(said(() => minorInDigits(MAX, 2, 3, 'recovered'))).toBe(`MinorUnitRangeError: recovered: 90071992547409910 ${outside}`);
  });
});

describe('the engine\'s totals', () => {
  it('revenue at risk adds findings exactly and refuses a total past the limit', () => {
    const f = (id: string, amountMinor: number) => ({ id, customer: id, period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, category: 'missing_usage', confidence: 'confirmed' as const, amountMinor, currency: 'usd', status: 'open' });
    const opts = { currency: 'usd', now: new Date('2026-02-02T00:00:00Z') };
    expect(exposureOf([f('a', MAX - 10), f('b', 10), f('c', -MAX)], opts).confirmed).toMatchObject({ underMinor: MAX, overMinor: MAX, count: 3 });
    expect(() => exposureOf([f('a', MAX), f('b', 1)], opts)).toThrow(MinorUnitRangeError);
  });

  it('the migration check refuses an invoice amount a number cannot hold, as it refuses a fractional one', () => {
    for (const amountMinor of [MAX + 1, 10.5]) expect(() => toleranceCheckInput(amountMinor)).toThrow(/amountMinor must be a whole number of minor units/);
    expect(() => toleranceCheckInput(MAX)).not.toThrow();
  });
});
