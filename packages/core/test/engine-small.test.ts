/**
 * The small engine modules, called directly: the context (period checks, one currency, ledger times), layer 1
 * (engine/ledger.ts) and the IDs (engine/ids.ts). Written to kill the mutants Stryker found surviving (roadmap B3).
 */
import { describe, expect, it } from 'vitest';
import { createContext, ledgerTime } from '../src/engine/context.js';
import { discrepancyId, groupId, hash64 } from '../src/engine/ids.js';
import { readLedger } from '../src/engine/ledger.js';
import type { AppUsageRecord, AssuranceInput } from '../src/assurance.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '1' } } };
const input = (over: Partial<AssuranceInput> = {}): AssuranceInput => ({ period, plan, aggregation: 'sum', usage: [], detectedAt: '2026-02-02T00:00:00Z', ...over });
const ledgerOf = (usage: AppUsageRecord[], over: Partial<AssuranceInput> = {}) => {
  const ctx = createContext(input({ usage, ...over }));
  const out = readLedger(ctx);
  return { ctx, out, totals: Object.fromEntries([...out.ledger].map(([k, v]) => [k, v.toString()])) };
};

describe('engine context', () => {
  it('reads ledger times as ISO-8601 or unix seconds, and nothing else', () => {
    expect(ledgerTime('2026-01-01T00:00:00Z')).toBe(Date.parse('2026-01-01T00:00:00Z'));
    expect(ledgerTime('1767225600')).toBe(1_767_225_600_000);
    for (const bad of ['12a', 'a12', '', '12.5']) expect(ledgerTime(bad), bad).toBeNull();
  });

  it('refuses a period it cannot read, or one that ends before it starts', () => {
    const msg = (p: { start: string; end: string }) => { try { createContext(input({ period: p })); return null; } catch (e) { return (e as Error).message; } };
    expect(msg({ start: 'soon', end: period.end })).toBe('period start and end must be ISO-8601 with a timezone (got soon – 2026-02-01T00:00:00Z)');
    expect(msg({ start: period.start, end: 'later' })).toBe('period start and end must be ISO-8601 with a timezone (got 2026-01-01T00:00:00Z – later)');
    expect(msg({ start: period.start, end: period.start })).toBe('period end must be after its start');
    expect(msg({ start: period.end, end: period.start })).toBe('period end must be after its start');
    expect(msg(period)).toBeNull();
  });

  it('reconciles one currency per run: a customer plan in another currency or with other digits is refused', () => {
    const other = (model: object) => () => createContext(input({ customerPlans: { cus_x: { name: 'eu', model: { ...plan.model, ...model } as typeof plan.model } } }));
    expect(other({ currency: 'eur' })).toThrow('cus_x\'s plan "eu" is in EUR, the default plan in USD: reconcile one currency per run');
    expect(other({ minorUnitDigits: 3 })).toThrow('cus_x\'s plan "eu" is in USD, the default plan in USD: reconcile one currency per run');
    expect(other({ minorUnitDigits: 2 })).not.toThrow();
  });
});

describe('layer 1: the ledger', () => {
  it('keeps billable rows inside the period (start included, end excluded) and totals them per customer', () => {
    const { totals, out } = ledgerOf([
      { customer: 'a', quantity: '2', timestamp: '2026-01-01T00:00:00Z' }, { customer: 'a', quantity: '3', timestamp: '2026-01-31T23:59:59Z' },
      { customer: 'a', quantity: '100', timestamp: '2026-02-01T00:00:00Z' }, { customer: 'a', quantity: '100', timestamp: '2025-12-31T23:59:59Z' },
      { customer: 'b', quantity: '7', timestamp: '2026-01-05T00:00:00Z', billable: false }, { customer: 'c', quantity: '1.5', timestamp: '1767312000' },
    ]);
    expect(totals).toEqual({ a: '5', c: '1.5' });
    expect(out.ledgerRows).toHaveLength(3);
  });

  it('counts rows without a time as in the period, and says how many (rows summed while reading count as many)', () => {
    const { ctx, totals } = ledgerOf([{ customer: 'a', quantity: '2', count: 3 }, { customer: 'a', quantity: '1' }]);
    expect(totals).toEqual({ a: '3' });
    expect(ctx.warnings).toEqual(['4 ledger rows have no timestamp and were assumed to fall in the period; differences they could explain are reported to investigate, never as confirmed.']);
    expect(ledgerOf([{ customer: 'a', quantity: '1', timestamp: '2026-01-02T00:00:00Z' }]).ctx.warnings).toEqual([]);
    expect(ledgerOf([{ customer: 'a', quantity: '1' }]).ctx.warnings).toEqual(['1 ledger row has no timestamp and was assumed to fall in the period; differences it could explain are reported to investigate, never as confirmed.']);
  });

  it('when each customer\'s usage falls, first to last: unknown once any row does not say, whatever comes after', () => {
    const row = (customer: string, over: Partial<AppUsageRecord> = {}): AppUsageRecord => ({ customer, quantity: '1', ...over });
    const { out } = ledgerOf([
      row('a'), row('a', { timestamp: '2026-01-10T00:00:00Z' }),
      row('b', { timestamp: '2026-01-10T00:00:00Z' }), row('b'),
      row('c', { timestamp: '2026-01-20T00:00:00Z' }), row('c', { timestamp: '2026-01-05T00:00:00Z' }),
      row('d', { count: 2, firstTimestamp: '2026-01-03T00:00:00Z', timestamp: '2026-01-09T00:00:00Z' }),
      row('e', { count: 2, timestamp: '2026-01-09T00:00:00Z' }),
    ]);
    const iso = (t: number) => new Date(t).toISOString();
    expect(Object.fromEntries([...out.usageSpan].map(([c, x]) => [c, x && `${iso(x.first)} to ${iso(x.last)}`]))).toEqual({
      a: null, b: null, c: '2026-01-05T00:00:00.000Z to 2026-01-20T00:00:00.000Z', d: '2026-01-03T00:00:00.000Z to 2026-01-09T00:00:00.000Z', e: null,
    });
  });

  it('refuses a time it cannot read', () => {
    expect(() => ledgerOf([{ customer: 'a', quantity: '1', timestamp: 'yesterday' }])).toThrow('ledger timestamp "yesterday" is neither ISO-8601 with a timezone nor unix seconds');
  });

  it('sets unmapped customers apart, keeping the order of the rest', () => {
    const rows = ['a', 'u', 'b', 'u', 'c'].map((customer, i) => ({ customer, quantity: String(i + 1), timestamp: '2026-01-02T00:00:00Z' }));
    const { out, totals } = ledgerOf(rows, { unmapped: { customers: ['u'], provider: 'Stripe', source: 'map.csv' } });
    expect(out.ledgerRows.map((r) => r.customer)).toEqual(['a', 'b', 'c']);
    expect([...out.unmappedRows.entries()].map(([c, rs]) => [c, rs.map((r) => r.quantity)])).toEqual([['u', ['2', '4']]]);
    expect(totals).toEqual({ a: '1', b: '3', c: '5' });
    expect(ledgerOf(rows).out.unmappedRows.size).toBe(0);
  });

  it("a 'last' meter keeps each customer's latest value: by time, the later row on a tie, row order without times", () => {
    const at = (q: string, t?: string) => ({ customer: 'a', quantity: q, ...(t ? { timestamp: t } : {}) });
    expect(ledgerOf([at('9', '2026-01-20T00:00:00Z'), at('4', '2026-01-05T00:00:00Z')], { aggregation: 'last' }).totals).toEqual({ a: '9' });
    expect(ledgerOf([at('9', '2026-01-20T00:00:00Z'), at('6', '2026-01-20T00:00:00Z')], { aggregation: 'last' }).totals).toEqual({ a: '6' });
    expect(ledgerOf([at('9'), at('4'), at('7')], { aggregation: 'last' }).totals).toEqual({ a: '7' });
    expect(ledgerOf([at('9'), at('4')], { aggregation: 'count' }).totals).toEqual({ a: '2' });
  });
});

describe('layer 1: rows that repeat another exactly', () => {
  const at = '2026-01-02T00:00:00Z';
  const repeated = (usage: AppUsageRecord[], over: Partial<AssuranceInput> = {}) => {
    const { out, ctx } = ledgerOf(usage, over);
    return { repeated: Object.fromEntries([...out.repeated].map(([c, d]) => [c, [d.rows, d.units.toString()]])), warnings: ctx.warnings };
  };
  const row = (id: string | undefined, quantity: string, timestamp: string | undefined = at, customer = 'a') => ({ ...(id === undefined ? {} : { id }), customer, quantity, ...(timestamp ? { timestamp } : {}) });

  it('counts them and their units per customer, whatever way the number and the time are written, and says how many', () => {
    expect(repeated([row('x', '2'), row('x', '2.0'), row('x', '2', '1767312000'), row('y', '3'), row('z', '4', at, 'b'), row('z', '4', at, 'b')])).toEqual({
      repeated: { a: [2, '4'], b: [1, '4'] },
      warnings: ['3 ledger rows repeat another row exactly (same customer, quantity and time, and the same ID or none): an export that repeats rows, or distinct usage that looks the same. What they add is reported as potential, never confirmed. An ID of its own on every event tells the two apart.'],
    });
  });

  it('rows with no ID are held to the same (before: they repeated nothing, and a doubled export was a confirmed loss)', () => {
    const { out } = ledgerOf([row(undefined, '2'), row(undefined, '2'), row('', '2.0'), row('x', '3'), row('x', '3')]);
    const a = out.repeated.get('a')!;
    expect([a.rows, a.units.toString(), a.unnamed?.rows, a.unnamed?.units.toString()]).toEqual([3, '7', 2, '4']);
  });

  it('a row with another quantity, time or customer, or with neither an ID nor a time, repeats nothing', () => {
    expect(repeated([row('x', '2'), row('x', '3'), row('x', '2', '2026-01-03T00:00:00Z'), row('x', '2', at, 'b'), row(undefined, '2'), row(undefined, '3'), row(undefined, '2', at, 'b')])).toEqual({ repeated: {}, warnings: [] });
    expect(repeated([row(undefined, '2', ''), row(undefined, '2', '')]).repeated).toEqual({});
    // Outside the period, a repeat adds nothing to it.
    expect(repeated([row('x', '2', '2026-02-02T00:00:00Z'), row('x', '2', '2026-02-02T00:00:00Z')]).repeated).toEqual({});
  });

  it('adds what a compact read counted before its rows were summed', () => {
    expect(repeated([row('x', '2'), row('x', '2')], { ledgerDuplicates: { a: { rows: 2, units: '5' }, c: { rows: 1, units: '7' } } })).toEqual({
      repeated: { a: [3, '7'], c: [1, '7'] }, warnings: [expect.stringMatching(/^4 ledger rows repeat another row exactly/)],
    });
    expect(repeated([{ ...row('x', '2'), count: 3 }, { ...row('x', '2'), count: 3 }]).repeated).toEqual({ a: [3, '2'] });
  });

  it("a compact read's placeholder for a customer outside the period stands for no row", () => {
    const { out, totals, ctx } = ledgerOf([{ customer: 'z', quantity: '0', count: 0 }, { customer: 'a', quantity: '2', timestamp: at }]);
    expect([totals, out.ledgerRows.length, [...out.undated], ctx.warnings]).toEqual([{ a: '2' }, 1, [], []]);
  });
});

describe('IDs', () => {
  it('hashes with FNV-1a 64, sixteen hex digits, zero-padded', () => {
    expect(hash64('')).toBe('cbf29ce484222325');
    expect(hash64('a')).toBe('af63dc4c8601ec8c');
    expect(hash64('aa')).toBe('089c4307b54596b7');
  });

  it('names groups and findings by what they are, not by the order found', () => {
    expect(groupId('never_sent', period)).toBe(`grp_${hash64(['never_sent', period.start, period.end].join('\u0000'))}`);
    expect(groupId('never_sent', period)).toMatch(/^grp_[0-9a-f]{16}$/);
    expect(discrepancyId('missing_usage', 'a', period, 'k')).toBe(`disc_${hash64(['missing_usage', 'a', period.start, period.end, 'k'].join('\u0000'))}`);
    expect(discrepancyId('missing_usage', 'a', period, 'k')).not.toBe(discrepancyId('missing_usage', 'a', period, 'k2'));
  });
});
