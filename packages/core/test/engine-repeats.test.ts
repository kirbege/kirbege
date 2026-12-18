/**
 * Invoices read once, in the period, and the same invoice twice (engine/repeats.ts), called directly. Written to kill the
 * mutants Stryker found surviving (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import { findRepeats, invoicesInPeriod, invoicesOnce, pricedElsewhere } from '../src/engine/repeats.js';
import type { NormalizedInvoice } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const start = Date.parse(period.start), end = Date.parse(period.end);
type Line = NormalizedInvoice['lines'][number];
const usage = (over: Partial<Line> = {}): Line => ({ id: 'u', kind: 'usage', quantity: '10', amountMinor: 100, ...over });
const inv = (over: Partial<NormalizedInvoice> = {}, lines: Line[] = [usage()]): NormalizedInvoice => ({ id: 'in_1', customer: 'a', status: 'paid', period, currency: 'usd', totalMinor: 100, source: 'a.json', lines, ...over });

describe('invoicesOnce: the same invoice in two exports', () => {
  it('is read once when its content is the same, however it is written down', () => {
    const first = inv({}, [usage({ id: 'u1', period }), { id: 'f', kind: 'base_fee', amountMinor: 500 }]);
    // The fields in another order, a field left out rather than given as nothing, the quantity written another way,
    // the lines in another order, and from another file.
    const second = { source: 'b.json', lines: [{ amountMinor: 500, kind: 'base_fee', id: 'f', description: undefined }, { period: { end: period.end, start: period.start }, amountMinor: 100, quantity: '10.0', kind: 'usage', id: 'u1' }], totalMinor: 100, currency: 'usd', period, status: 'paid', customer: 'a', id: 'in_1', subscription: undefined } as NormalizedInvoice;
    expect(invoicesOnce([first, second])).toEqual({ invoices: [first], warnings: ['Invoice in_1 for a is in the input more than once, with the same content each time: read once. Two exports that overlap do this.'] });
  });

  it('is refused when its content is not the same: a line, a line\'s period, or the invoice\'s own', () => {
    const differs = (other: NormalizedInvoice) => () => invoicesOnce([inv({}, [usage({ period })]), other]);
    const said = 'Invoice in_1 for a is given twice (a.json, b.json) and the two are not the same: keep the one that stands, the latest export of it, and run again';
    expect(differs(inv({ source: 'b.json' }, [usage({ period, amountMinor: 101 })]))).toThrow(said);
    expect(differs(inv({ source: 'b.json' }, [usage({ period: { start: period.start, end: '2026-01-31T00:00:00Z' } })]))).toThrow(said);
    expect(differs(inv({ source: 'b.json' }, [usage()]))).toThrow(said);
    expect(differs(inv({ source: 'b.json', period: { start: period.start, end: '2026-01-31T00:00:00Z' } }, [usage({ period })]))).toThrow(said);
    expect(differs(inv({ source: 'b.json' }, [usage({ period }), usage({ id: 'u2', period })]))).toThrow(said);
    // From the same file: named once.
    expect(differs(inv({}, [usage({ period, quantity: '11' })]))).toThrow('Invoice in_1 for a is given twice (a.json) and the two are not the same');
  });

  it('says how many were read once, and names five at most', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => inv({ id: `in_${i + 1}` }));
    const twice = (n: number) => invoicesOnce([...many(n), ...many(n)]).warnings;
    expect(twice(2)).toEqual(['2 invoices: in_1 for a, in_2 for a are in the input more than once, with the same content each time: read once. Two exports that overlap do this.']);
    expect(twice(5)[0]).toMatch(/^5 invoices: in_1 for a, in_2 for a, in_3 for a, in_4 for a, in_5 for a are in the input/);
    expect(twice(6)[0]).toMatch(/^6 invoices: in_1 for a, in_2 for a, in_3 for a, in_4 for a, in_5 for a, … are in the input/);
  });

  it('leaves out what was voided, whatever the case and spacing of its status, and says so; one voided twice is not "read once"', () => {
    const voided = inv({ id: 'in_v', status: ' Void ' });
    expect(invoicesOnce([inv(), voided, voided])).toEqual({ invoices: [inv()], warnings: ['Invoice in_v for a is left out: void, which bills nobody.'] });
    expect(invoicesOnce([inv({ status: undefined })]).invoices).toHaveLength(1);
    for (const status of ['voided', 'deleted', 'cancelled', 'canceled']) expect(invoicesOnce([inv({ status })]).invoices, status).toEqual([]);
  });
});

describe('invoicesInPeriod', () => {
  it('keeps the lines of the period, and an invoice with none only where its own period is the period', () => {
    const before = { start: '2025-12-01T00:00:00Z', end: '2026-01-01T00:00:00Z' };
    const kept = invoicesInPeriod([inv({}, [usage({ id: 'in' }), usage({ id: 'before', period: before })]), inv({ id: 'in_2' }, []), inv({ id: 'in_3', period: before }, []), inv({ id: 'in_4' }, [usage({ period: before })])], start, end);
    expect([...kept.get('a')!].map((i) => [i.id, i.lines.map((l) => l.id)])).toEqual([['in_1', ['in']], ['in_2', []]]);
  });

  it('a period that cannot be read is in no period', () => {
    expect(invoicesInPeriod([inv({ period: { start: 'soon', end: period.end } }, []), inv({ id: 'in_2', period: { start: period.start, end: 'later' } }, [])], start, end).size).toBe(0);
  });
});

describe('pricedElsewhere', () => {
  it('names the customers invoiced in the period in another currency, and keeps what is said of the rest', () => {
    const invoices = [inv({ currency: 'eur' }), inv({ id: 'in_2', customer: 'b' }), inv({ id: 'in_3', customer: 'c', currency: 'eur', period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' } })];
    expect(pricedElsewhere({ invoices, period, priceUnknown: { d: 'a contract override' } }, 'usd')).toEqual({ a: 'their invoice in_1 is in EUR, and the plan in USD', d: 'a contract override' });
    expect(pricedElsewhere({ invoices: [inv({ currency: 'eur' })], period, priceUnknown: { a: 'a contract override' } }, 'usd')).toEqual({ a: 'a contract override' });
  });

  it('a period that cannot be read: only what is said', () => {
    expect(pricedElsewhere({ invoices: [inv({ currency: 'eur' })], period: { start: 'soon', end: period.end } }, 'usd')).toEqual({});
    expect(pricedElsewhere({ invoices: [inv({ currency: 'eur' })], period: { start: period.start, end: 'later' }, priceUnknown: { b: 'x' } }, 'usd')).toEqual({ b: 'x' });
  });
});

describe('findRepeats: whether the second of two alike may stand', () => {
  /** fits, recording the invoices it was asked about. */
  const asked = (answer: boolean) => {
    const calls: string[][] = [];
    return { calls, fits: (_c: string, invs: NormalizedInvoice[]) => { calls.push(invs.map((i) => i.id)); return answer; } };
  };
  const twoOf = (lines: Line[], answer = true) => {
    const { calls, fits } = asked(answer);
    const out = findRepeats(new Map([['a', [inv({}, lines), inv({ id: 'in_2' }, lines)]]]), fits);
    return { bothStand: out.get('a')?.[0]?.bothStand, calls };
  };

  it('billing usage only: asks whether the two together fit what was used, with the first and this one', () => {
    expect(twoOf([usage()])).toEqual({ bothStand: true, calls: [['in_1', 'in_2']] });
    expect(twoOf([usage()], false)).toEqual({ bothStand: false, calls: [['in_1', 'in_2']] });
    expect(twoOf([usage({ quantity: undefined, amountMinor: 300 })]).bothStand).toBe(true);
    // Beside a line that is not usage and charges nothing, or takes off: still usage only.
    expect(twoOf([usage(), { id: 't', kind: 'tax', amountMinor: 0 }]).bothStand).toBe(true);
    expect(twoOf([usage(), { id: 'd', kind: 'discount', quantity: '1', amountMinor: -50 }]).bothStand).toBe(true);
    expect(twoOf([usage(), { id: 'f', kind: 'base_fee', amountMinor: 0 }]).bothStand).toBe(true);
    expect(twoOf([usage(), { id: 'o', kind: 'other', amountMinor: 200, unmatchedUsage: 'same_meter' }]).bothStand).toBe(true);
  });

  it('no usage billed, or a charge due once beside it: a duplicate, without asking', () => {
    expect(twoOf([usage({ quantity: '0', amountMinor: 0 })])).toEqual({ bothStand: false, calls: [] });
    expect(twoOf([usage({ quantity: undefined, amountMinor: 0 })]).bothStand).toBe(false);
    expect(twoOf([usage({ quantity: '0', amountMinor: 0 }), { id: 'd', kind: 'discount', quantity: '1', amountMinor: -50 }]).bothStand).toBe(false);
    for (const kind of ['base_fee', 'minimum', 'other'] as const) expect(twoOf([usage(), { id: 'f', kind, amountMinor: 500 }]).bothStand, kind).toBe(false);
  });

  it('a third alike: asked with the second where the second stands, and without it where it was set aside', () => {
    const three = (answer: boolean) => {
      const { calls, fits } = asked(answer);
      findRepeats(new Map([['a', [inv(), inv({ id: 'in_2' }), inv({ id: 'in_3' })]]]), fits);
      return calls;
    };
    expect(three(true)).toEqual([['in_1', 'in_2'], ['in_1', 'in_2', 'in_3']]);
    expect(three(false)).toEqual([['in_1', 'in_2'], ['in_1', 'in_3']]);
  });
});
