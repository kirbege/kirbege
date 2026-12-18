/**
 * How the invoices are read before anything is compared (engine/invoices.ts, collectInvoices and its helpers), stated in
 * full: which invoices stand for the period, which customers' invoices prove nothing yet and why, and the time each
 * customer was billed for. Written for the mutants Stryker found surviving in that part of the file (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import { createContext, D } from '../src/engine/context.js';
import { checkInvoices, collectInvoices, fits, insidePeriod, linesOfPlan, subscribedFor } from '../src/engine/invoices.js';
import { decided } from './known.js';
import type { PricingModel } from '@kirbege/pricing-engine';
import type { AssuranceInput, NormalizedInvoice, NormalizedInvoiceLine } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const at = (day: number, time = '00:00:00') => `2026-01-${String(day).padStart(2, '0')}T${time}Z`;
const span = (from: number, to: number) => ({ start: at(from), end: at(to) });
const perUnit: PricingModel = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
/** The first 100 units of each subscription cost nothing: billed on several, each is priced on its own. */
const allowance: PricingModel = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0' }, { upTo: 'inf', unitPrice: '0.10' }] } };
const line = (over: Partial<NormalizedInvoiceLine> = {}): NormalizedInvoiceLine => ({ id: 'u', kind: 'usage', quantity: '10', amountMinor: 100, ...over });
const inv = (over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: 'in_1', customer: 'a', period, currency: 'usd', status: 'paid', lines: [line()], totalMinor: 0, source: 'test', ...over });
const fee = (over: Partial<NormalizedInvoiceLine> = {}) => line({ id: 'f', kind: 'base_fee', quantity: undefined, amountMinor: 5000, ...over });

/** Everything collectInvoices gives, in plain values; `holds` at each of `probes`. */
function read(over: Partial<AssuranceInput>, o: { model?: PricingModel; used?: Record<string, [string, string]>; usedAtMost?: Record<string, number>; probes?: (string | null)[] } = {}) {
  const ctx = createContext({ period, plan: { name: 'p', model: o.model ?? perUnit }, aggregation: 'sum', usage: [], detectedAt: '2026-02-05T00:00:00Z', ...over });
  const spans = new Map(Object.entries(o.used ?? {}).map(([c, [first, last]]) => [c, { first: Date.parse(first), last: Date.parse(last) }]));
  const l = collectInvoices(ctx, 'provider', spans, (c) => new D(o.usedAtMost?.[c] ?? 0));
  const map = <V, W>(m: Map<string, V>, f: (v: V) => W) => Object.fromEntries([...m].map(([k, v]) => [k, f(v)]));
  const customers = [...new Set([...l.invoicesFor.keys(), ...Object.keys(over.invoicesHeldBack ?? {})])].sort();
  return {
    invoices: map(l.invoicesFor, (is) => is.map((i) => `${i.id}: ${i.lines.map((x) => x.id).join(' ')}`)),
    closed: [...l.invoiceClosed].sort(),
    exact: [...l.invoicedUsageExact].sort(),
    outside: [...l.invoicedOutside].sort(),
    duplicates: map(l.duplicateInvoices, (ds) => ds.map((d) => `${d.inv.id} of ${d.of.id}, by ${d.basis}`)),
    awaiting: Object.fromEntries(customers.map((c) => [c, l.awaiting(c)]).filter(([, a]) => a !== null)),
    unsure: Object.fromEntries(l.unsure),
    elsewhere: Object.fromEntries(l.elsewhere),
    unplaced: Object.fromEntries(l.unplaced),
    free: map(l.free, (q) => q.toString()),
    partBilled: Object.fromEntries(l.partBilled),
    billedTime: map(l.billedTime, (b) => ({ time: b.time, by: b.by, holdsUsage: b.holdsUsage, ...(o.probes ? { holds: o.probes.map((t) => b.holds(t === null ? null : Date.parse(t))) } : {}) })),
    warnings: ctx.warnings,
  };
}

describe('fits: whether invoices together bill no more usage than was used', () => {
  const price = (u: InstanceType<typeof D>) => u.times(10).toNumber();
  const zero = new D(0);
  it('in units, where every usage line has a quantity: the usage lines only, within the tolerance', () => {
    expect(fits([inv({ lines: [line({ quantity: '60', amountMinor: 600 }), fee({ quantity: '1' })] })], new D(60), null, zero)).toBe(true);
    expect(fits([inv({ lines: [line({ quantity: '60' })] }), inv({ lines: [line({ quantity: '1' })] })], new D(60), null, zero)).toBe(false);
    expect(fits([inv({ lines: [line({ quantity: '60' })] })], new D('59.5'), null, new D('0.5'))).toBe(true);
    expect(fits([inv({ lines: [line({ quantity: '60' })] })], new D('59.5'), null, new D('0.4'))).toBe(false);
    expect(fits([inv({ lines: [fee({ quantity: '1' })] })], zero, null, zero)).toBe(true);
  });
  it('where a usage line shows no quantity: in what they charge, at the plan\'s price for what was used, and never with no price or no use', () => {
    const mixed = [inv({ lines: [line({ quantity: '60', amountMinor: 600 }), line({ id: 'u2', quantity: undefined, amountMinor: 100 })] })];
    expect([fits(mixed, new D(60), null, zero), fits(mixed, new D(60), price, zero), fits(mixed, new D(70), price, zero)]).toEqual([false, false, true]);
    const amounts = [inv({ lines: [line({ quantity: undefined, amountMinor: 600 })] })];
    expect([fits(amounts, new D(60), price, zero), fits(amounts, new D(59), price, zero)]).toEqual([true, false]);
    expect(fits([inv({ lines: [line({ quantity: undefined, amountMinor: 0 })] })], zero, price, zero)).toBe(false);
  });
});

describe('insidePeriod: a line\'s time inside the run\'s, and one that cannot be read never is', () => {
  const run = { start: Date.parse(period.start), end: Date.parse(period.end) };
  it.each([
    ['the period itself', period, true],
    ['part of it', span(10, 20), true],
    ['from before it', { start: '2025-12-31T00:00:00Z', end: at(10) }, false],
    ['to after it', { start: at(10), end: '2026-02-02T00:00:00Z' }, false],
    ['no time at all', span(10, 10), false],
    ['ending before it starts', span(10, 9), false],
    ['an end that is not a time', { start: at(10), end: 'soon' }, false],
    ['a start that is not a time', { start: 'soon', end: at(10) }, false],
  ])('%s', (_, p, inside) => {
    expect(insidePeriod(p, run)).toBe(inside);
  });
});

describe('subscribedFor and linesOfPlan', () => {
  it('the time invoices charge for: usage, usage no plan was matched to, and fees; nothing from an invoice with no usage line', () => {
    const invoices = new Map([
      ['a', [inv({ lines: [line({ period: span(10, 20) }), line({ id: 'x', kind: 'other', unmatchedUsage: 'unknown', period: span(21, 22) }), fee({ period: span(25, 28) }), line({ id: 'o', kind: 'other', period: span(1, 5) })] })]],
      ['b', [inv({ customer: 'b', lines: [fee({ period: span(10, 31) })] })]],
      ['c', [inv({ id: 'in_c1', customer: 'c', lines: [line({ period: span(3, 4) })] }), inv({ id: 'in_c2', customer: 'c', lines: [fee()] })]],
    ]);
    expect(Object.fromEntries(subscribedFor(invoices))).toEqual({ a: [span(10, 20), span(21, 22), span(25, 28)], c: [span(3, 4), period] });
  });
  it('another subscription\'s fee or top-up is not this plan\'s: every usage line names a subscription, and none is the fee\'s', () => {
    const of = (lines: NormalizedInvoiceLine[], i: Partial<NormalizedInvoice> = {}) => linesOfPlan(lines.map((l) => ({ ...l, invoice: inv(i) }))).map((l) => l.id);
    const usage = line({ subscription: 's1' });
    expect(of([usage, fee({ subscription: 's2' }), fee({ id: 'm', kind: 'minimum', subscription: 's2' })])).toEqual(['u']);
    expect(of([usage, fee({ subscription: 's1' })])).toEqual(['u', 'f']);
    expect(of([usage, fee({ subscription: 's1+s2' })])).toEqual(['u', 'f']);
    expect(of([line(), fee({ subscription: 's2' })])).toEqual(['u', 'f']);
    expect(of([usage, line({ id: 'u2' }), fee({ subscription: 's2' })])).toEqual(['u', 'u2', 'f']);
    // A fee that names none, beside usage that names its own, may be the plan's; a line that is no fixed charge is kept.
    expect(of([usage, fee()])).toEqual(['u', 'f']);
    expect(of([usage, line({ id: 'o', kind: 'other', subscription: 's2' })])).toEqual(['u', 'o']);
    expect(of([fee({ subscription: 's2' })])).toEqual(['f']);
  });
});

describe('collectInvoices: invoices set aside as repeats', () => {
  const twice = (lines: NormalizedInvoiceLine[], over: Partial<AssuranceInput> = {}, usedAtMost = 0, model?: PricingModel) =>
    read({ invoices: [inv({ lines }), inv({ id: 'in_2', lines })], ...over }, { usedAtMost: { a: usedAtMost }, ...(model ? { model } : {}) });
  /** Not the same for every unit, and 20.00 for 100 of them: enough for both invoices. */
  const tiered: PricingModel = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0.20' }, { upTo: 'inf', unitPrice: '0.10' }] } };
  it('two charges after all where together they bill no more than was used: in units, or at the plan\'s price where no line shows a quantity', () => {
    const amounts = [line({ quantity: undefined, amountMinor: 500 })];
    expect(twice(amounts, {}, 100).duplicates).toEqual({});
    expect(twice(amounts, {}, 99).duplicates).toEqual({ a: ['in_2 of in_1, by amounts'] });
    // Where the price is not known, or each subscription is priced on its own, what they charge says nothing.
    expect(twice(amounts, { priceUnknown: { a: 'a contract override' } }, 100).duplicates).toEqual({ a: ['in_2 of in_1, by amounts'] });
    expect(twice(amounts, {}, 100, tiered).duplicates).toEqual({});
    expect(twice(amounts, { billedApart: { a: { parts: ['s1', 's2'] } } }, 100, tiered).duplicates).toEqual({ a: ['in_2 of in_1, by amounts'] });
  });
  it('a repeat is set aside, and said to be where the missing units may be', () => {
    const r = twice([line({ quantity: '60', amountMinor: 600 })]);
    expect([r.invoices, r.duplicates, r.unsure, r.elsewhere]).toEqual([{ a: ['in_1: u'] }, { a: ['in_2 of in_1, by amounts'] }, {
      a: 'invoice in_2 is set aside as a possible duplicate, and bills more of these units if it is a charge of its own',
    }, { a: 'invoice in_2 is set aside as a possible duplicate, and bills more of these units if it is a charge of its own' }]);
  });
  it('repeats named by the reader: one with no usage line is set aside and not reported', () => {
    const r = read({ invoices: [inv(), inv({ id: 'in_2', lines: [fee()] })], invoiceRepeats: { a: [{ id: 'in_2', of: 'in_1', basis: 'identity', bothStand: false }] } });
    expect([r.invoices, r.duplicates, r.warnings]).toEqual([{ a: ['in_1: u'] }, {}, []]);
  });
});

describe('collectInvoices: whose invoices state the period\'s usage', () => {
  it('exact: a quantity on every usage line, inside the period; outside: the rest that bill usage, or whose lines reach outside', () => {
    const r = read({ invoices: [
      inv({ id: 'in_a' }),
      inv({ id: 'in_b', customer: 'b', lines: [line({ quantity: undefined }), fee()] }),
      inv({ id: 'in_c', customer: 'c', lines: [fee({ period: span(10, 20) }), fee({ id: 'f2', period: { start: at(20), end: '2026-02-10T00:00:00Z' } })] }),
      inv({ id: 'in_d', customer: 'd', lines: [fee({ period: span(10, 20) })] }),
      inv({ id: 'in_e', customer: 'e', lines: [line({ period: { start: at(20), end: '2026-02-10T00:00:00Z' } })] }),
    ] });
    expect([r.exact, r.outside]).toEqual([['a'], ['b', 'c', 'e']]);
  });
});

describe('collectInvoices: where a smaller quantity proves nothing yet, and why', () => {
  it('usage on a line no plan names: unplaced where it is this meter or no other line bills usage, unsure where that is not known', () => {
    const x = (id: string, over: Partial<NormalizedInvoiceLine> = {}) => line({ id, kind: 'other', unmatchedUsage: 'unknown', ...over });
    const r = read({ invoices: [
      inv({ id: 'in_a', lines: [line(), x('x1', { unmatchedUsage: 'same_meter', description: 'API calls', priceRef: 'price_9' })] }),
      inv({ id: 'in_b', customer: 'b', lines: [x('x1'), x('x2'), x('x3'), x('x4')] }),
      inv({ id: 'in_c', customer: 'c', lines: [line(), x('x1'), x('x2'), x('x3')] }),
      inv({ id: 'in_d1', customer: 'd', lines: [line(), x('x1')] }), inv({ id: 'in_d2', customer: 'd', lines: [fee()] }),
    ] }, { usedAtMost: { b: 5 } });
    expect([r.unplaced, r.unsure, r.elsewhere]).toEqual([
      { a: 'in_a/x1 "API calls" (price_9)', b: 'in_b/x1, in_b/x2, in_b/x3, …' },
      { c: 'the invoice also bills usage that is matched to no plan, on line in_c/x1, in_c/x2, in_c/x3, and the missing units may be there', d: 'the invoice also bills usage that is matched to no plan, on line in_d1/x1, and the missing units may be there' },
      {
        a: 'the invoice also bills usage that is matched to no plan, on line in_a/x1 "API calls" (price_9), and the missing units may be there',
        b: 'the invoice also bills usage that is matched to no plan, on line in_b/x1, in_b/x2, in_b/x3, …, and the missing units may be there',
        c: 'the invoice also bills usage that is matched to no plan, on line in_c/x1, in_c/x2, in_c/x3, and the missing units may be there',
        d: 'the invoice also bills usage that is matched to no plan, on line in_d1/x1, and the missing units may be there',
      },
    ]);
    const scoped = read({ scope: { key: 'model', value: 'large' }, invoices: [inv({ lines: [line(), x('x1')] })] });
    expect(scoped.unsure).toEqual({ a: 'the invoice also bills usage that names no model or is matched to no plan, on line in_1/x1, and the missing units may be there' });
  });
  it('a draft among the invoices read, whatever else is said of them', () => {
    const r = read({ invoices: [inv({ id: 'in_a1' }), inv({ id: 'in_a2', status: 'DRAFT', lines: [fee()] })] });
    expect(r.unsure).toEqual({ a: 'an invoice is still a draft, and its lines can change until it is final' });
  });
  it('no usage line, on a plan that charges nothing for what was used, or a price not known: the invoice may have no line for it', () => {
    const r = read({ invoices: [inv({ lines: [fee()] }), inv({ id: 'in_b', customer: 'b', lines: [fee()] }), inv({ id: 'in_c', customer: 'c', lines: [fee()] }), inv({ id: 'in_d', customer: 'd', status: 'draft', lines: [fee()] }), inv({ id: 'in_e', customer: 'e' })], priceUnknown: { c: 'a contract override' } }, { usedAtMost: { b: 5 } });
    expect(r.unsure).toEqual({
      a: 'the plan charges nothing for this usage, and an invoice may then have no line for it',
      c: 'the invoice has no usage line, and on a plan that charges nothing for this usage it would have none',
      d: 'an invoice is still a draft, and its lines can change until it is final',
    });
  });
});

describe('collectInvoices: a customer billed on several subscriptions, each priced on its own, and lines for some of them', () => {
  const run = (lines: NormalizedInvoiceLine[], counted?: Record<string, string>, over: Partial<AssuranceInput> = {}) =>
    read({ invoices: [inv({ lines })], billedApart: { a: { parts: ['s1', 's2'], ...(counted ? { counted } : {}) } }, ...over }, { model: allowance });
  const s = (id: string, subscription?: string) => line({ id, ...(subscription ? { subscription } : {}) });
  const notAll = 'a is billed on 2 subscriptions and the invoice has a usage line for 1: usage that costs nothing on its own (inside an allowance) may have none';
  it('with the count of each, what the silent ones counted inside their allowance is free; without it, a smaller quantity proves nothing', () => {
    expect([run([s('u1', 's1')], { s1: '150', s2: '60' }).free, run([s('u1', 's1')], { s1: '150', s2: '160' }).free]).toEqual([{ a: '60' }, { a: '0' }]);
    expect(run([s('u1', 's1')]).unsure).toEqual({ a: notAll });
    expect(run([s('u1', 's1'), s('u2', 's1')]).unsure).toEqual({ a: notAll });
    expect(run([s('u1', 's1'), fee({ subscription: 's2' })]).unsure).toEqual({ a: notAll });
  });
  it('nothing to say where every subscription has a line, or lines that name none are as many as the subscriptions', () => {
    for (const lines of [[s('u1', 's1'), s('u2', 's2')], [s('u1'), s('u2')]]) {
      const r = run(lines, { s1: '150', s2: '60' });
      expect([r.free, r.unsure]).toEqual([{}, {}]);
    }
    // Fewer lines than subscriptions, and they do not say whose: before, "a usage line for 0".
    const none = 'usage that costs nothing on its own (inside an allowance) may have none';
    expect(run([s('u1')], { s1: '150', s2: '60' }).unsure).toEqual({ a: `a is billed on 2 subscriptions and the invoice has 1 usage line, which names no subscription: ${none}` });
    const three = read({ invoices: [inv({ lines: [s('u1', 's1'), s('u2')] })], billedApart: { a: { parts: ['s1', 's2', 's3'] } } }, { model: allowance });
    expect(three.unsure).toEqual({ a: `a is billed on 3 subscriptions and the invoice has 2 usage lines, not every one naming its subscription: ${none}` });
  });
  it('a draft is said first, and a price not known keeps the count of each from counting as free', () => {
    expect(run([s('u1', 's1')], undefined, { invoices: [inv({ status: 'draft', lines: [s('u1', 's1')] })] }).unsure).toEqual({ a: 'an invoice is still a draft, and its lines can change until it is final' });
    expect(run([s('u1', 's1')], { s1: '150', s2: '60' }, { priceUnknown: { a: 'a contract override' } }).unsure).toEqual({ a: notAll });
  });
});

describe('collectInvoices: the time each customer was billed for', () => {
  const probes = [null, at(5), at(10), at(15), at(20), at(25), at(28)];
  it('by their invoices: usage, usage no plan names and fees, in order and joined where a second apart or less', () => {
    const r = read({ invoices: [
      inv({ lines: [line({ period: span(10, 20) }), line({ id: 'o', kind: 'other', period: span(1, 5) }), fee({ period: { start: at(20, '00:00:01'), end: at(23) } }), fee({ id: 'f2', period: span(25, 28) })] }),
    ] }, { used: { a: [at(10), at(20)] }, probes });
    expect(r.billedTime).toEqual({ a: { time: '2026-01-10T00:00:00Z to 2026-01-23T00:00:00Z, 2026-01-25T00:00:00Z to 2026-01-28T00:00:00Z', by: 'invoices', holdsUsage: true, holds: [false, false, true, true, true, true, false] } });
  });
  it('spans out of order, outside the period, or that cannot be read are put in order or left out; a second short of all of it is all of it', () => {
    const r = read({ subscribedFor: {
      a: [span(20, 25), span(5, 10), { start: '2026-02-01T00:00:00Z', end: '2026-02-05T00:00:00Z' }, { start: '2026-02-05T00:00:00Z', end: '2026-02-10T00:00:00Z' }, { start: 'nonsense', end: at(3) }],
      b: [{ start: '2026-01-01T00:00:01Z', end: period.end }],
      c: [{ start: period.start, end: '2026-01-31T23:59:59Z' }],
    } }, { used: { a: [at(6), at(24)] }, probes });
    expect(r.billedTime).toEqual({ a: { time: '2026-01-05T00:00:00Z to 2026-01-10T00:00:00Z, 2026-01-20T00:00:00Z to 2026-01-25T00:00:00Z', by: 'invoices', holdsUsage: false, holds: [false, true, false, false, true, false, false] } });
  });
  it('by the provider\'s dates for the subscription, and where both say, the time both give', () => {
    const r = read({
      subscribedFor: { a: [span(10, 20)] },
      providerSubscribedFor: { a: [span(15, 18), span(20, 25), span(28, 30)], b: [{ start: '2025-11-01T00:00:00Z', end: '2025-12-01T00:00:00Z' }], c: [span(12, 31), { start: 'soon', end: at(2) }] },
    }, { used: { a: [at(15), at(18)], c: [at(12), at(31)] }, probes });
    expect(r.billedTime).toEqual({
      a: { time: '2026-01-15T00:00:00Z to 2026-01-18T00:00:00Z', by: 'subscription', holdsUsage: true, holds: [false, false, false, true, false, false, false] },
      b: { time: 'none of it', by: 'subscription', holdsUsage: false, holds: [false, false, false, false, false, false, false] },
      c: { time: '2026-01-12T00:00:00Z to 2026-01-31T00:00:00Z', by: 'subscription', holdsUsage: true, holds: [false, false, false, true, true, true, true] },
    });
  });
  it('while an invoice is still to come, the time after the last one read is its to bill', () => {
    const r = read({ subscribedFor: { a: [span(10, 15)] }, invoicesHeldBack: { a: 'a threshold invoice is pending' } });
    expect([r.awaiting, r.billedTime]).toEqual([{ a: 'held' }, { a: { time: '2026-01-10T00:00:00Z to 2026-02-01T00:00:00Z', by: 'invoices', holdsUsage: false } }]);
  });
  it('the part of the period usage lines bill, the meter read again after billing ended counting as billed', () => {
    const r = read({
      invoices: [inv({ lines: [line({ period: span(1, 10) })] }), inv({ id: 'in_b', customer: 'b', lines: [line({ period: span(20, 10) })] }), inv({ id: 'in_c', customer: 'c', lines: [fee()] })],
      providerAfterBillingEnded: { z: { from: at(20), units: '5' } },
    }, { used: { a: [at(1), at(10)] } });
    expect(r.partBilled).toEqual({ a: { time: '2026-01-01T00:00:00Z to 2026-01-10T00:00:00Z', holdsUsage: true } });
    const after = read({ invoices: [inv({ lines: [line({ period: span(1, 10) })] })], providerAfterBillingEnded: { a: { from: at(10), units: '5' } } });
    expect(after.partBilled).toEqual({});
    const given = read({ usageBilledFor: { a: [span(1, 10), { start: 'nonsense', end: at(12) }], b: [], c: [{ start: '2025-11-01T00:00:00Z', end: '2025-12-01T00:00:00Z' }] } });
    expect(given.partBilled).toEqual({ a: { time: '2026-01-01T00:00:00Z to 2026-01-10T00:00:00Z', holdsUsage: false }, c: { time: 'none of it', holdsUsage: false } });
  });
});

describe('the base fee the plan expects of the fee lines read: prorations, whole months, seats, and lines the plan may not describe', () => {
  const withFee: PricingModel = { currency: 'usd', baseFee: '50.00', usage: { type: 'per_unit', unitPrice: '0.10' } };
  /** The base fee finding of customer a, and what is noted about the number of fees. */
  function fees(lines: NormalizedInvoiceLine[], o: { run?: { start: string; end: string }; invoices?: NormalizedInvoice[] } = {}) {
    const run = o.run ?? period;
    const ctx = createContext({ period: run, plan: { name: 'p', model: withFee }, aggregation: 'sum', usage: [], detectedAt: '2026-04-01T00:00:00Z', invoices: o.invoices ?? [inv({ period: run, lines })] });
    const layer = collectInvoices(ctx, 'provider');
    const ten = new Map([['a', new D(10)]]);
    checkInvoices(ctx, ['a'], ten, 'provider', ten, layer);
    const found = ctx.drafts.filter((d) => d.cause === 'base_fee').map((d) => { const x = decided(d); return `${x.confidence} ${x.amountMinor}: ${x.title}`; });
    return [...found, ...ctx.notChecked.filter((n) => n.startsWith('How many base fees'))];
  }
  const on = (...lines: NormalizedInvoiceLine[]) => fees([line(), ...lines]);
  const days = (start: string, end: string, amountMinor: number, over: Partial<NormalizedInvoiceLine> = {}) => fee({ period: { start, end }, amountMinor, ...over });

  it('a line for part of the cycle is held against the plan\'s fee for that part, to investigate', () => {
    expect(on(days(at(1), at(16), 3000))).toEqual(['investigate -581: The invoice charges a base fee of 30.00; plan p says 24.19 for the part of the period it covers: a proration, which providers work out in their own ways']);
    expect(on(days(at(1), at(16), 2419))).toEqual([]);
    expect(on(days(at(1), at(16), 4838, { quantity: '2' }))).toEqual(['How many base fees a customer owes: one is billed for several (seats, or units of the fee: a: 2). The price of each is compared with the plan; the number is taken from the invoice.']);
  });
  it('whole calendar months are a full fee, month ends included; a line of other times of day, or another date, is part of one', () => {
    const long = { start: period.start, end: '2026-03-01T00:00:00Z' };
    const fees59 = (start: string, end: string, amountMinor: number) => fees([line(), days(start, end, amountMinor)], { run: long });
    expect(on(days(at(31), '2026-02-28T00:00:00Z', 5000))).toEqual([]);
    expect(on(days(at(31), '2026-02-28T12:00:00Z', 5000))).toEqual(['investigate -403: The invoice charges a base fee of 50.00; plan p says 45.97 for the part of the period it covers: a proration, which providers work out in their own ways']);
    expect(fees59('2025-12-20T00:00:00Z', at(20), 5000)).toEqual([]);
    expect(fees59(at(15), '2026-02-28T00:00:00Z', 5000)).toEqual(['investigate -1271: The invoice charges a base fee of 50.00; plan p says 37.29 for the part of the period it covers: a proration, which providers work out in their own ways']);
    expect(fees59(at(31), '2026-02-20T00:00:00Z', 5000)).toEqual(['investigate -3305: The invoice charges a base fee of 50.00; plan p says 16.95 for the part of the period it covers: a proration, which providers work out in their own ways']);
  });
  it('a line as long as the cycle that is not a whole month is a full fee, and one that cannot be read is too', () => {
    const february = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
    expect(fees([line({ period: february }), days(at(20), '2026-02-17T00:00:00Z', 4500)], { run: february })).toEqual(['confirmed 500: The invoice charges a base fee of 45.00; plan p says 50.00']);
    expect(on(days(at(20), at(10), 5000))).toEqual([]);
  });
  it('a line longer than the period by more than months differ is said so; by four days or less it is not', () => {
    expect(on(days('2025-12-01T00:00:00Z', period.end, 9000))).toEqual(['investigate -4000: The invoice charges a base fee of 90.00; plan p says 50.00, and the line covers a longer time than the period compared']);
    expect(on(days('2025-12-27T00:00:00Z', at(31), 4000))).toEqual(['confirmed 1000: The invoice charges a base fee of 40.00; plan p says 50.00']);
    expect(on(days('2025-12-30T00:00:00Z', period.end, 4000))).toEqual(['confirmed 1000: The invoice charges a base fee of 40.00; plan p says 50.00']);
  });
  it('seats: a whole quantity, where the amount is nearer to that many fees than to one', () => {
    expect(on(fee({ quantity: '3', amountMinor: 15000 }))).toEqual(['How many base fees a customer owes: one is billed for several (seats, or units of the fee: a: 3). The price of each is compared with the plan; the number is taken from the invoice.']);
    expect(on(fee({ quantity: '3', amountMinor: 10000 }))).toEqual(['investigate -5000: The invoice charges a base fee of 100.00; plan p says 50.00, and it bills 3 of it, and the plan does not say what several cost']);
    expect(on(fee({ quantity: '3', amountMinor: 6000 }))).toEqual(['investigate -1000: The invoice charges a base fee of 60.00; plan p says 50.00, and it bills 3 of it, and the plan does not say what several cost']);
    expect(on(fee({ quantity: '2.5', amountMinor: 12500 }))).toEqual(['confirmed -7500: The invoice charges a base fee of 125.00; plan p says 50.00']);
    expect(on(fee({ quantity: '0', amountMinor: 0 }))).toEqual(['confirmed 5000: The invoice charges a base fee of 0.00; plan p says 50.00']);
    expect(on(fee({ quantity: '1', amountMinor: 10000 }))).toEqual(['confirmed -5000: The invoice charges a base fee of 100.00; plan p says 50.00']);
    expect(on(fee({ amountMinor: 10000 }))).toEqual(['investigate -5000: The invoice charges a base fee of 100.00; plan p says 50.00, and it is exactly 2 times the plan\'s, and the line gives no quantity: that many may have been billed']);
  });
  it('several fee lines on one invoice: one fee in parts is the fee; otherwise the nearest is the plan\'s', () => {
    expect(on(fee({ amountMinor: 2500 }), fee({ id: 'f2', amountMinor: 2500 }))).toEqual([]);
    expect(on(fee({ amountMinor: 5000 }), fee({ id: 'f2', amountMinor: 3000 }))).toEqual(['investigate -3000: The invoice charges a base fee of 80.00; plan p says 50.00, and it has 2 fee lines, of which the plan describes one: the others may be charges of their own']);
    expect(on(fee({ quantity: '2', amountMinor: 10000 }), fee({ id: 'f2', amountMinor: 3000 }))).toEqual([
      'investigate -3000: The invoice charges a base fee of 130.00; plan p says 100.00 for the 2 it bills, and it has 2 fee lines, of which the plan describes one: the others may be charges of their own',
      'How many base fees a customer owes: one is billed for several (seats, or units of the fee: a: 2). The price of each is compared with the plan; the number is taken from the invoice.',
    ]);
  });
});
