/**
 * engine/by-hand.ts and engine/certify.ts called directly: which invoice lines are charges made apart from the plan, which
 * of them come to an amount, how they are written, and how a long list of evidence is cut. Each case states the whole
 * outcome. Written to kill the mutants Stryker found surviving (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import type { NormalizedInvoice, NormalizedInvoiceLine } from '../src/assurance.js';
import { chargeEvidence, chargesByHand, comesTo, listed, type ByHand } from '../src/engine/by-hand.js';
import { certify } from '../src/engine/certify.js';
import { createContext, type Draft } from '../src/engine/context.js';
import type { FactsOf } from '../src/engine/facts.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const february = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
const ctxOf = (invoices: NormalizedInvoice[] = []) => createContext({
  period, plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } }, aggregation: 'sum', usage: [], detectedAt: '2026-03-02T00:00:00Z', invoices,
});
const line = (id: string, amountMinor: number, over: Partial<NormalizedInvoiceLine> = {}): NormalizedInvoiceLine => ({ id, kind: 'other', amountMinor, ...over });
const invoice = (id: string, lines: NormalizedInvoiceLine[], over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({
  id, customer: 'a', period, currency: 'usd', status: 'paid', totalMinor: lines.reduce((s, l) => s + l.amountMinor, 0), lines, ...over,
});
const charge = (invoice: string, line: string, amountMinor: number, over: Partial<ByHand> = {}): ByHand => ({ invoice, line, amountMinor, since: false, oneOff: false, ...over });

const LONG = 'Usage from January that came after its invoice had closed, billed by hand on the next invoice in February';
const CUT = 'Usage from January that came after its invoice had closed, billed by hand on the';

describe('chargesByHand', () => {
  it('takes positive lines of no plan, in the plan currency, and says which are on a draft, made since or one-off', () => {
    const out = chargesByHand(ctxOf([
      invoice('in_1', [
        line('usage', 500, { kind: 'usage', quantity: '5' }), line('zero', 0), line('back', -200), line('sub', 300, { origin: 'subscription' }),
        line('meter', 300, { unmatchedUsage: 'same_meter' }), line('credits', 300, { amountUnit: 'credits' }),
        line('own', 250, { description: 'Onboarding' }), line('later', 120, { period: february, origin: 'one_off' }),
      ]),
      invoice('in_2', [line('next', 700)], { period: february, status: 'DRAFT' }),
      invoice('in_3', [line('b1', 100)], { customer: 'b', status: undefined }),
      invoice('in_4', [line('euros', 900)], { currency: 'eur' }),
    ]));
    expect(Object.fromEntries(out)).toEqual({
      a: [
        { invoice: 'in_1', line: 'own', amountMinor: 250, description: 'Onboarding', since: false, oneOff: false },
        { invoice: 'in_1', line: 'later', amountMinor: 120, since: true, oneOff: true },
        { invoice: 'in_2', line: 'next', amountMinor: 700, open: 'a draft', since: true, oneOff: false },
      ],
      b: [{ invoice: 'in_3', line: 'b1', amountMinor: 100, since: false, oneOff: false }],
    });
  });

  it('a draft is a draft whatever the case of its status, a pending invoice is pending; another status is final', () => {
    const out = chargesByHand(ctxOf([invoice('in_1', [line('l1', 100)], { status: 'Draft' }), invoice('in_2', [line('l2', 100)], { status: 'open' }), invoice('in_3', [line('l3', 100)], { status: 'pending' })]));
    expect(out.get('a')!.map((c) => c.open)).toEqual(['a draft', undefined, 'pending']);
  });
});

describe('comesTo', () => {
  // Two lines of no stated origin on the period's own invoice, one on a later invoice, one added by hand on a third.
  const own1 = charge('in_1', 'l1', 100), own2 = charge('in_1', 'l2', 200);
  const since = charge('in_2', 'l3', 400, { since: true }), oneOff = charge('in_3', 'l4', 800, { oneOff: true });
  const all = [own1, own2, since, oneOff];

  it('one charge, the first that matches', () => {
    expect(comesTo(all, [400, 100])).toEqual([own1]);
  });

  it('all the charges on one invoice', () => {
    expect(comesTo(all, [300])).toEqual([own1, own2]);
  });

  it('those made since or one-off, together; never the lines of no stated origin with them', () => {
    expect(comesTo(all, [1200])).toEqual([since, oneOff]);
    expect(comesTo(all, [1500])).toBeNull();
    expect(comesTo(all, [1300])).toBeNull();
  });

  it('nothing comes to nothing', () => {
    expect(comesTo([own1, own2], [0])).toBeNull();
    expect(comesTo([], [0])).toBeNull();
  });
});

describe('how charges made apart from the plan are written', () => {
  const ctx = ctxOf();
  const five = [
    charge('in_1', 'l1', 1250, { description: LONG }), charge('in_2', 'l2', 300, { open: 'a draft' }), charge('in_3', 'l3', 100, { open: 'pending' }),
    charge('in_4', 'l4', 200), charge('in_5', 'l5', 400),
  ];

  it('listed: the first three, their invoice and description (80 characters at most), and how many more', () => {
    expect(listed(ctx, five)).toBe(`12.50 USD on invoice in_1 ("${CUT}"), 3.00 USD on draft invoice in_2, 1.00 USD on pending invoice in_3, and 2 more`);
    expect(listed(ctx, five.slice(0, 3))).toBe(`12.50 USD on invoice in_1 ("${CUT}"), 3.00 USD on draft invoice in_2, 1.00 USD on pending invoice in_3`);
    expect(listed(ctx, five.slice(2, 4))).toBe('1.00 USD on pending invoice in_3, 2.00 USD on invoice in_4');
  });

  it('chargeEvidence: one piece for each of the first three', () => {
    expect(chargeEvidence(ctx, five)).toEqual([
      { kind: 'charge_since', ref: 'in_1/l1', detail: `charged apart from the plan: 12.50 USD ("${CUT}")` },
      { kind: 'charge_since', ref: 'in_2/l2', detail: 'charged apart from the plan, on a draft: 3.00 USD' },
      { kind: 'charge_since', ref: 'in_3/l3', detail: 'charged apart from the plan, on a pending invoice: 1.00 USD' },
    ]);
  });
});

describe('certify: a long list of evidence', () => {
  const evidence = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'invoice', ref: `il_${i + 1}`, detail: 'a line' }));
  const draft = (n: number): Draft => ({
    category: 'missing_usage', cause: 'never_sent', confidence: 'potential', customer: 'a', key: 'k', title: 't', expected: '1', actual: '0', measure: 'units', evidence: evidence(n),
  });
  const notAsked: FactsOf = () => { throw new Error('a finding with no proof needs no facts'); };

  it('keeps 34 pieces as they are', () => {
    expect(certify([draft(34)], notAsked)[0]!.evidence).toEqual(evidence(34));
  });

  it('cuts 35 to the first 25, a note of how many were left out, and the last 8', () => {
    const all = evidence(35);
    expect(certify([draft(35)], notAsked)[0]!.evidence).toEqual([
      ...all.slice(0, 25), { kind: 'unknown', ref: 'evidence', detail: 'and 2 more like these, left out here' }, ...all.slice(27),
    ]);
  });
});
