/**
 * The engine's shared reading (engine/context.ts), called directly: what a difference in a total shows about the events
 * that may be behind it, which customers are billed on several subscriptions at prices that start again on each, and how
 * an invoice's amounts are written. Written to kill the mutants Stryker found surviving (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import type { PricingModel } from '@kirbege/pricing-engine';
import { createContext, D, proven, shownBy, type Draft } from '../src/engine/context.js';
import type { AssuranceInput, NormalizedInvoice } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const draft = (units: number, over: Partial<Draft> = {}): Draft => ({ category: 'missing_usage', cause: 'never_sent', confidence: 'potential', customer: 'a', key: `k${units}`, title: 't', expected: '1', actual: '0', measure: 'units', units: new D(units), evidence: [], ...over });
/** The keys of what each part holds, so a case reads as its numbers. */
const shown = (room: number, units: number[], tol = 0) => {
  const out = shownBy(new D(room), units.map((u) => draft(u)), new D(tol));
  return { covered: out.covered.map((d) => d.units!.toNumber()), refuted: out.refuted.map((d) => d.units!.toNumber()), part: out.part.map((d) => d.units!.toNumber()) };
};

describe('shownBy: what a difference in a total shows', () => {
  it('both ways at once, and the difference is exactly what they leave together: all of them', () => {
    expect(shown(2, [5, -3])).toEqual({ covered: [5, -3], refuted: [], part: [] });
  });

  it('a difference as large as the events in its direction: those, and none of the others', () => {
    expect(shown(5, [5, -3])).toEqual({ covered: [5], refuted: [-3], part: [] });
    expect(shown(-3, [5, -3])).toEqual({ covered: [-3], refuted: [5], part: [] });
    expect(shown(7, [5])).toEqual({ covered: [5], refuted: [], part: [] });
  });

  it('a difference within the tolerance, or none in the events\' direction: none of them', () => {
    expect(shown(0, [3, -3])).toEqual({ covered: [], refuted: [3, -3], part: [] });
    expect(shown(0.1, [3], 0.5)).toEqual({ covered: [], refuted: [3], part: [] });
    expect(shown(3, [-3])).toEqual({ covered: [], refuted: [-3], part: [] });
  });

  it('events as small as the tolerance are still shown by a difference as large as they are', () => {
    expect(shown(0.1, [0.1], 0.5)).toEqual({ covered: [0.1], refuted: [], part: [] });
  });

  it('a difference short of the events by no more than the tolerance: those; by more: only part of them', () => {
    expect(shown(4.9, [5], 0.2)).toEqual({ covered: [5], refuted: [], part: [] });
    expect(shown(2, [5])).toEqual({ covered: [], refuted: [], part: [5] });
  });

  it('no events: nothing', () => {
    expect(shown(5, [])).toEqual({ covered: [], refuted: [], part: [] });
  });
});

describe('proven', () => {
  it('a finding with something behind it, and not only to investigate', () => {
    expect(proven(draft(1, { proof: 'usage_under' }))).toBe(true);
    expect(proven(draft(1))).toBe(false);
    expect(proven(draft(1, { proof: 'usage_under', confidence: 'investigate' }))).toBe(false);
  });
});

describe('createContext: customers billed on several subscriptions, at prices that start again on each', () => {
  const perUnit: PricingModel = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
  const tiered: PricingModel = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] } };
  const input = (model: PricingModel, over: Partial<AssuranceInput> = {}): AssuranceInput => ({ period, plan: { name: 'p', model }, aggregation: 'sum', usage: [], detectedAt: '2026-02-03T00:00:00Z', ...over });
  const twoSubs = { billedApart: { a: { parts: ['s2', 's1'] } } };
  const apart = (model: PricingModel, over: Partial<AssuranceInput> = twoSubs) => createContext(input(model, over)).apart;

  it('a plan that prices every unit the same is not apart, whatever the subscriptions', () => {
    expect(apart(perUnit).size).toBe(0);
    const one = (type: 'graduated' | 'volume', flatFee?: string): PricingModel => ({ currency: 'usd', usage: { type, tiers: [{ upTo: 'inf', unitPrice: '0.10', ...(flatFee ? { flatFee } : {}) }] } });
    expect(apart(one('graduated')).size).toBe(0);
    expect(apart(one('volume')).size).toBe(0);
    expect(apart(one('graduated', '0')).size).toBe(0);
    expect(apart({ ...perUnit, includedUnits: '0', minimumCharge: '0' }).size).toBe(0);
    // A tier's flat fee is charged on each subscription.
    expect([...apart(one('graduated', '1')).keys()]).toEqual(['a']);
    expect([...apart(one('volume', '1')).keys()]).toEqual(['a']);
  });

  it('tiers, packages, an allowance, a cap or a minimum start again on each', () => {
    const volume: PricingModel = { currency: 'usd', usage: { type: 'volume', tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] } };
    const pkg: PricingModel = { currency: 'usd', usage: { type: 'package', packageSize: '10', packagePrice: '1', round: 'up' } };
    for (const model of [tiered, volume, pkg, { ...perUnit, includedUnits: '10' }, { ...perUnit, maxBillableUnits: '100' }, { ...perUnit, minimumCharge: '5' }]) {
      expect(apart(model).get('a'), JSON.stringify(model)).toEqual({ parts: ['s1', 's2'], counted: null });
    }
  });

  it('a price that is not known may be either: apart, on any plan', () => {
    expect([...apart(perUnit, { ...twoSubs, priceUnknown: { a: 'a contract override' } }).keys()]).toEqual(['a']);
    expect(apart(perUnit, { ...twoSubs, priceUnknown: { b: 'a contract override' } }).size).toBe(0);
  });

  it('what the provider counted on each, where it was read: none for a subscription it was not read for', () => {
    const got = apart(tiered, { billedApart: { a: { parts: ['s2', 's1'], counted: { s1: '10' } } } }).get('a')!;
    expect([got.parts, [...got.counted!].map(([id, units]) => [id, units.toString()])]).toEqual([['s1', 's2'], [['s2', '0'], ['s1', '10']]]);
    // A subscription named only by what was counted on it.
    expect(apart(tiered, { billedApart: { a: { parts: ['s1'], counted: { s2: '4' } } } }).get('a')!.parts).toEqual(['s1', 's2']);
  });

  it('one subscription is not several', () => {
    expect(apart(tiered, { billedApart: { a: { parts: ['s1'] } } }).size).toBe(0);
    expect(apart(tiered, { billedApart: { a: { parts: ['s1', 's1'] } } }).size).toBe(0);
  });

  describe('read from the invoices: usage lines of the period that name their subscription', () => {
    const line = (subscription: string | undefined, over: Partial<NormalizedInvoice['lines'][number]> = {}): NormalizedInvoice['lines'][number] => ({ id: `il_${subscription}`, kind: 'usage', quantity: '1', amountMinor: 10, ...(subscription ? { subscription } : {}), ...over });
    const inv = (lines: NormalizedInvoice['lines'], customer = 'a', over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: `in_${customer}`, customer, status: 'paid', period, currency: 'usd', totalMinor: 20, source: 'invoices.json', lines, ...over });
    const from = (invoices: NormalizedInvoice[], over: Partial<AssuranceInput> = {}) => apart(tiered, { invoices, ...over });

    it('two, on one invoice or two: apart, with nothing counted on each', () => {
      expect(from([inv([line('s2'), line('s1')])]).get('a')).toEqual({ parts: ['s1', 's2'], counted: null });
      expect(from([inv([line('s1')]), inv([line('s2')], 'a', { id: 'in_2' })]).get('a')!.parts).toEqual(['s1', 's2']);
      // What other customers are billed apart on leaves this one's reading as it is.
      expect(from([inv([line('s2'), line('s1')])], { billedApart: { b: { parts: ['x', 'y'] } } }).get('a')).toEqual({ parts: ['s1', 's2'], counted: null });
    });

    it('with the subscriptions billed apart as well: those join them', () => {
      expect(from([inv([line('s3')])], twoSubs).get('a')!.parts).toEqual(['s1', 's2', 's3']);
    });

    it('a line that is not usage, or names no subscription, says nothing of it', () => {
      expect(from([inv([line('s1'), line('s2', { kind: 'other' })])]).size).toBe(0);
      expect(from([inv([line('s1'), line(undefined)])]).size).toBe(0);
      expect(from([inv([line('s1')]), inv([line('s2')], 'b')]).size).toBe(0);
    });

    it('a line outside the period says nothing of it, and one that overlaps it does; a line\'s own period comes first', () => {
      const before = { start: '2025-12-01T00:00:00Z', end: '2026-01-01T00:00:00Z' };
      const after = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
      expect(from([inv([line('s1'), line('s2', { period: before })])]).size).toBe(0);
      expect(from([inv([line('s1'), line('s2', { period: after })])]).size).toBe(0);
      expect(from([inv([line('s1'), line('s2')], 'a', { period: after })]).size).toBe(0);
      expect(from([inv([line('s1'), line('s2', { period: { start: '2025-12-15T00:00:00Z', end: '2026-01-01T00:00:01Z' } })])]).size).toBe(1);
      expect(from([inv([line('s1'), line('s2', { period: { start: '2026-01-31T23:59:59Z', end: '2026-02-15T00:00:00Z' } })])]).size).toBe(1);
      expect(from([inv([line('s1', { period }), line('s2', { period })], 'a', { period: after })]).size).toBe(1);
    });
  });
});

describe('createContext: amounts on an invoice', () => {
  it('in the plan\'s currency, to as many decimals as the plan; in another, to the invoice\'s own or its currency\'s', () => {
    const ctx = createContext({ period, plan: { name: 'p', model: { currency: 'usd', minorUnitDigits: 3, usage: { type: 'per_unit', unitPrice: '0.1' } } }, aggregation: 'sum', usage: [], detectedAt: '2026-02-03T00:00:00Z' });
    expect(ctx.amountOn({ currency: 'usd' }, 1234)).toBe('1.234 USD');
    expect(ctx.amountOn({ currency: 'usd', minorUnitDigits: 2 }, 1234)).toBe('1.234 USD');
    expect(ctx.amountOn({ currency: 'eur' }, 1234)).toBe('12.34 EUR');
    expect(ctx.amountOn({ currency: 'eur', minorUnitDigits: 3 }, 1234)).toBe('1.234 EUR');
    expect(ctx.amountOn({ currency: 'jpy' }, 1234)).toBe('1234 JPY');
  });
});
