/**
 * Layer 3 against layer 1 (engine/totals.ts), called directly: each case states the whole outcome (every finding
 * with its title and evidence, and the warnings), so the wording a person reads is pinned as well as the logic.
 * Written to kill the mutants Stryker found surviving (roadmap B3).
 */
import { describe, expect, it } from 'vitest';
import { createContext, D, type Draft } from '../src/engine/context.js';
import { compareTotals } from '../src/engine/totals.js';
import type { AssuranceInput } from '../src/assurance.js';
import type { Decimal } from 'decimal.js';

const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '1' } } };
const base = (over: Partial<AssuranceInput> = {}): AssuranceInput => ({
  period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan, aggregation: 'sum', usage: [], detectedAt: '2026-02-02T00:00:00Z', ...over,
});
const m = (o: Record<string, number | string>) => new Map(Object.entries(o).map(([k, v]) => [k, new D(v)] as [string, Decimal]));
type Layers = Parameters<typeof compareTotals>[1];
const layers = (over: Partial<Layers> = {}): Layers => ({
  ledger: new Map(), unmappedRows: new Map(), billedSource: 'provider', billed: new Map(), invoicesFor: new Map(), modelDropped: new Map(), explained: new Map(), eventLevel: false, ...over,
});
/** A draft as compared: units as text. */
const plain = (d: Draft) => ({ ...d, ...(d.units ? { units: d.units.toString() } : {}) });
const draft = (over: Partial<Draft>): Draft => ({
  category: 'missing_usage', cause: 'never_sent', confidence: 'potential', customer: 'a', key: 'k', title: 't', expected: '1', actual: '0', measure: 'units', units: new D(1), evidence: [], ...over,
});
const invoice = { id: 'in_1' } as unknown as NonNullable<AssuranceInput['invoices']>[number];

describe('compareTotals: unmapped customers', () => {
  it('sums rows (each row counted by its count) and names the source', () => {
    const ctx = createContext(base({ usageSource: 'usage.csv', unmapped: { customers: ['u1'], provider: 'Stripe', source: 'map.csv' } }));
    compareTotals(ctx, layers({ billedSource: null, unmappedRows: new Map([['u1', [{ customer: 'u1', quantity: '2', count: 3 }, { customer: 'u1', quantity: '5' }]]]) }));
    expect(ctx.drafts.map(plain)).toEqual([{
      category: 'unmapped_customer', confidence: 'investigate', customer: 'u1', key: 'unmapped', cause: 'unmapped_customer',
      title: 'u1 has 7 units of usage but no Stripe customer in map.csv: add it to the map, or set the customer up for billing',
      expected: '7', actual: '0', measure: 'units', units: '7',
      evidence: [{ kind: 'ledger', ref: 'usage.csv', detail: '4 rows, 7 units' }, { kind: 'model', ref: 'map.csv', detail: 'no Stripe customer is mapped to u1' }],
    }]);
  });

  it("takes the last row's quantity for a 'last' meter, and 'ledger' when the source has no name", () => {
    const ctx = createContext(base({ aggregation: 'last', unmapped: { customers: ['u1'], provider: 'Metronome', source: 'map' } }));
    compareTotals(ctx, layers({ billedSource: null, unmappedRows: new Map([['u1', [{ customer: 'u1', quantity: '9' }, { customer: 'u1', quantity: '7' }, { customer: 'u1', quantity: '4' }]]]) }));
    expect(ctx.drafts[0]!.units!.toString()).toBe('4');
    expect(ctx.drafts[0]!.evidence[0]).toEqual({ kind: 'ledger', ref: 'ledger', detail: '3 rows, 4 units' });
  });
});

describe('compareTotals: customers and the not-checked note', () => {
  it('returns every customer of the three layers once, sorted; with nothing billed, it notes what was not checked', () => {
    const ctx = createContext(base());
    const out = compareTotals(ctx, layers({ billedSource: null, ledger: m({ c: 1, a: 1 }), billed: m({ b: 1, a: 1 }), invoicesFor: new Map([['d', [invoice]]]) as Layers['invoicesFor'] }));
    expect(out).toEqual(['a', 'b', 'c', 'd']);
    expect(ctx.drafts).toEqual([]);
    expect(ctx.notChecked).toEqual(['Billed usage: no recording, provider totals or invoices were given, so only the expected bill was calculated.']);
  });

  it('a billed source adds no not-checked note, and equal totals raise nothing', () => {
    const ctx = createContext(base());
    compareTotals(ctx, layers({ ledger: m({ a: 5 }), billed: m({ a: 5 }) }));
    expect(ctx.notChecked).toEqual([]);
    expect(ctx.drafts).toEqual([]);
    // Events explaining more than the totals show, and nothing after the send log: no warning about it.
    const ctx2 = createContext(base());
    compareTotals(ctx2, layers({ ledger: m({ a: 5 }), billed: m({ a: 5 }), explained: m({ a: 2 }) }));
    expect(ctx2.warnings).toEqual([]);
  });
});

describe('compareTotals: the provider total confirms predicted drops', () => {
  it('confirms them when the shortfall covers them, with the provider as evidence', () => {
    const ctx = createContext(base({ providerSource: 'stripe meter' }));
    const d1 = draft({ units: new D(2) });
    const d2 = draft({ units: new D(1) });
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 7 }), modelDropped: new Map([['a', [d1, d2]]]), explained: m({ a: 3 }) }));
    for (const d of [d1, d2]) {
      expect(d.confidence).toBe('confirmed');
      expect(d.evidence).toEqual([{ kind: 'provider_total', ref: 'stripe meter', detail: 'the provider counted 7 for a, 3 below the ledger, which covers this event' }]);
    }
    expect(ctx.drafts).toEqual([]);
  });

  it('leaves them potential when the shortfall is smaller, or when the count is not the provider\'s', () => {
    const ctx = createContext(base());
    const d1 = draft({ units: new D(4) });
    // explained always includes the drop's own units (matchEvents explains what it reports).
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 7 }), modelDropped: new Map([['a', [d1]]]), explained: m({ a: 4 }) }));
    expect(d1).toMatchObject({ confidence: 'potential', evidence: [] });
    const ctx2 = createContext(base());
    const d2 = draft({ units: new D(1) });
    compareTotals(ctx2, layers({ billedSource: 'invoice', ledger: m({ a: 10 }), billed: m({ a: 7 }), invoicesFor: new Map([['a', [invoice]]]) as Layers['invoicesFor'], modelDropped: new Map([['a', [d2]]]), explained: m({ a: 3 }) }));
    expect(d2.confidence).toBe('potential');
  });

  it('does not confirm a drop with a shortfall other findings already explain (a never-sent event explains its own units)', () => {
    // Ledger 20: 10 never sent (confirmed elsewhere) + 10 the model predicts dropped. The provider counted 10, so the
    // shortfall of 10 is the never-sent event: the drop did not happen.
    const ctx = createContext(base());
    const d1 = draft({ units: new D(10) });
    compareTotals(ctx, layers({ ledger: m({ a: 20 }), billed: m({ a: 10 }), modelDropped: new Map([['a', [d1]]]), explained: m({ a: 20 }) }));
    expect(d1.confidence).toBe('potential');
  });

  it("names the provider as 'provider' when its source has no name", () => {
    const ctx = createContext(base());
    const d1 = draft({ units: new D(3) });
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 7 }), modelDropped: new Map([['a', [d1]]]), explained: m({ a: 3 }) }));
    expect(d1.evidence[0]!.ref).toBe('provider');
  });
});

describe('compareTotals: events after the send log\'s end', () => {
  it('a shortfall that covers them confirms them (provider)', () => {
    const ctx = createContext(base({ providerSource: 'meter' }));
    const p = draft({ units: new D(2) });
    ctx.drafts.push(p);
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 8 }), afterLog: new Map([['a', [p]]]), explained: m({ a: 2 }) }));
    expect(p).toMatchObject({ confidence: 'confirmed', evidence: [{ kind: 'provider_total', ref: 'meter', detail: 'the provider counted 8 for a, 2 below the ledger, which covers this event' }] });
    expect(ctx.warnings).toEqual([]);
  });

  it('a shortfall that covers them confirms them (invoice)', () => {
    const ctx = createContext(base({ invoicesSource: 'invoices.json' }));
    const p = draft({ units: new D(2) });
    ctx.drafts.push(p);
    compareTotals(ctx, layers({ billedSource: 'invoice', invoicesFor: new Map([['a', [invoice]]]) as Layers['invoicesFor'], ledger: m({ a: 10 }), billed: m({ a: 8 }), afterLog: new Map([['a', [p]]]), explained: m({ a: 2 }) }));
    expect(p.evidence).toEqual([{ kind: 'invoice', ref: 'invoices.json', detail: 'the invoice bills 8 for a, 2 below the ledger, which covers this event' }]);
  });

  it('full usage billed: one event is withdrawn, with a warning in the singular', () => {
    const ctx = createContext(base());
    const p = draft({ units: new D(2) });
    const other = draft({ key: 'other' });
    ctx.drafts.push(p, other);
    const explained = m({ a: 2 });
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 10 }), afterLog: new Map([['a', [p]]]), explained }));
    expect(ctx.drafts).toEqual([other]);
    expect(explained.get('a')!.toString()).toBe('0');
    expect(ctx.warnings).toEqual(["1 event for a after the send log's end is not in the send log, but the provider counted a's full usage: it was sent after the log was copied, so it is not reported."]);
  });

  it('several events withdrawn by the invoice: the warning is in the plural', () => {
    const ctx = createContext(base());
    const p1 = draft({ units: new D(1) });
    const p2 = draft({ units: new D(1), key: 'k2' });
    ctx.drafts.push(p1, p2);
    compareTotals(ctx, layers({ billedSource: 'invoice', invoicesFor: new Map([['a', [invoice]]]) as Layers['invoicesFor'], ledger: m({ a: 10 }), billed: m({ a: 10 }), afterLog: new Map([['a', [p1, p2]]]), explained: m({ a: 2 }) }));
    expect(ctx.drafts).toEqual([]);
    expect(ctx.warnings).toEqual(["2 events for a after the send log's end are not in the send log, but the invoice bills a's full usage: they were sent after the log was copied, so they are not reported."]);
  });

  it('a shortfall between the two leaves them as they are; a model count decides nothing', () => {
    const ctx = createContext(base());
    const p = draft({ units: new D(4) });
    ctx.drafts.push(p);
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 8 }), afterLog: new Map([['a', [p]]]), explained: m({ a: 4 }) }));
    expect(p.confidence).toBe('potential');
    expect(ctx.drafts).toContain(p);
    const ctx2 = createContext(base());
    const q = draft({ units: new D(2) });
    ctx2.drafts.push(q);
    compareTotals(ctx2, layers({ billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: 10 }), afterLog: new Map([['a', [q]]]), explained: m({ a: 2 }) }));
    expect(ctx2.drafts[0]).toBe(q);
    expect(ctx2.warnings).toEqual([]);
  });
});

describe('compareTotals: what the events do not explain', () => {
  it('a provider shortfall is confirmed missing usage, with ledger, provider and event evidence', () => {
    const ctx = createContext(base({ usageSource: 'usage.csv', providerSource: 'meter' }));
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 6 }), explained: m({ a: 1 }), eventLevel: true }));
    expect(ctx.drafts.map(plain)).toEqual([{
      category: 'missing_usage', confidence: 'confirmed', customer: 'a', key: 'total', cause: 'provider_shortfall',
      title: 'The provider counted 3 units less than the ledger for a, beyond what the event-by-event findings explain',
      expected: '10', actual: '6', measure: 'units', units: '3',
      evidence: [
        { kind: 'ledger', ref: 'usage.csv', detail: 'a: 10 billable units in the period' },
        { kind: 'provider_total', ref: 'meter', detail: 'a: 6 units billed' },
        { kind: 'model', ref: 'events', detail: 'event-by-event findings explain 1 of the 4 difference' },
      ],
    }]);
  });

  it('an invoice shortfall without event-level matching names the invoice, and only two pieces of evidence', () => {
    const ctx = createContext(base({ invoicesSource: 'invoices.json', submittedSource: 'send.jsonl' }));
    compareTotals(ctx, layers({ billedSource: 'invoice', invoicesFor: new Map([['a', [invoice]]]) as Layers['invoicesFor'], ledger: m({ a: 10 }), billed: m({ a: 6 }) }));
    expect(ctx.drafts.map(plain)).toEqual([expect.objectContaining({
      confidence: 'confirmed', title: 'The invoice counted 4 units less than the ledger for a',
      evidence: [{ kind: 'ledger', ref: 'ledger', detail: 'a: 10 billable units in the period' }, { kind: 'invoice', ref: 'invoices.json', detail: 'a: 6 units billed' }],
    })]);
    const ctx2 = createContext(base());
    compareTotals(ctx2, layers({ billedSource: 'invoice', invoicesFor: new Map([['a', [invoice]]]) as Layers['invoicesFor'], ledger: m({ a: 10 }), billed: m({ a: 6 }) }));
    expect(ctx2.drafts[0]!.evidence[1]).toEqual({ kind: 'invoice', ref: 'invoice', detail: 'a: 6 units billed' });
  });

  it('a customer with no invoice at all is left to missing_invoice', () => {
    const ctx = createContext(base());
    compareTotals(ctx, layers({ billedSource: 'invoice', ledger: m({ a: 10 }), billed: m({}) }));
    expect(ctx.drafts).toEqual([]);
  });

  it("the model's prediction is never proof: a shortfall is investigate, with the send log as evidence", () => {
    const ctx = createContext(base({ submittedSource: 'send.jsonl' }));
    compareTotals(ctx, layers({ billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: 6 }) }));
    expect(ctx.drafts.map(plain)).toEqual([{
      category: 'unexplained_difference', confidence: 'investigate', customer: 'a', key: 'total', cause: 'unexplained',
      title: '4 units in the ledger for a are not billed and no event explains it', expected: '10', actual: '6', measure: 'units', units: '4',
      evidence: [{ kind: 'ledger', ref: 'ledger', detail: 'a: 10 billable units in the period' }, { kind: 'model', ref: 'send.jsonl', detail: 'a: 6 units billed' }],
    }]);
  });

  it('billed beyond the ledger is investigate; with a send log and the provider\'s count it says the count disagrees', () => {
    const ctx = createContext(base({ submitted: [] }));
    compareTotals(ctx, layers({ ledger: m({ a: 6 }), billed: m({ a: 10 }) }));
    expect(ctx.drafts.map((d) => [d.confidence, d.title, d.units!.toString()])).toEqual([['investigate', '4 units billed to a beyond the ledger and no event explains it (the provider counted more than the requests sent predict)', '-4']]);
    const ctx2 = createContext(base());
    compareTotals(ctx2, layers({ ledger: m({ a: 6 }), billed: m({ a: 10 }) }));
    expect(ctx2.drafts[0]!.title).toBe('4 units billed to a beyond the ledger and no event explains it');
    const ctx3 = createContext(base({ submitted: [] }));
    compareTotals(ctx3, layers({ billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: 6 }) }));
    expect(ctx3.drafts[0]!.title).toBe('4 units in the ledger for a are not billed and no event explains it');
  });

  it('the tolerance absorbs a small difference either way, and not one unit more', () => {
    for (const billed of [9, 11]) {
      const ctx = createContext(base({ tolerance: '1' }));
      compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: billed }) }));
      expect(ctx.drafts, String(billed)).toEqual([]);
    }
    const ctx = createContext(base({ tolerance: '1' }));
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 8 }) }));
    expect(ctx.drafts).toHaveLength(1);
  });

  it('a customer only billed, or only in the ledger, is compared against zero', () => {
    const ctx = createContext(base());
    compareTotals(ctx, layers({ ledger: m({ a: 3 }), billed: m({ b: 2 }) }));
    expect(ctx.drafts.map((d) => [d.customer, d.expected, d.actual, d.confidence])).toEqual([['a', '3', '0', 'confirmed'], ['b', '0', '2', 'investigate']]);
  });
});
