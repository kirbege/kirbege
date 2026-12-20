/**
 * Layer 3 against layer 1 (engine/totals.ts), called directly: each case states the whole outcome (every finding
 * with its title and evidence, and the warnings), so the wording a person reads is pinned as well as the logic.
 * Written to kill the mutants Stryker found surviving (roadmap B3).
 */
import { describe, expect, it } from 'vitest';
import { createContext, D, type Draft } from '../src/engine/context.js';
import { compareTotals, ratioOfRecords, usualUnit } from '../src/engine/totals.js';
import type { AssuranceInput } from '../src/assurance.js';
import type { Decimal } from 'decimal.js';
import { decided } from './known.js';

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
const plain = (draft: Draft) => { const d = decided(draft); return { ...d, ...(d.units ? { units: d.units.toString() } : {}) }; };
/** `proven`: something stands behind it. Without, it is potential whatever is known. */
const draft = ({ proven, ...over }: Partial<Draft> & { proven?: boolean }): Draft => ({
  category: 'missing_usage', cause: 'never_sent', confidence: 'potential', customer: 'a', key: 'k', title: 't', expected: '1', actual: '0', measure: 'units', units: new D(1), evidence: [], ...over,
  ...(proven ? { proof: (over.units ?? new D(1)).isNegative() ? 'usage_over' as const : 'usage_under' as const } : {}),
});
const invoice = { id: 'in_1', lines: [{ id: 'il_1', kind: 'usage', quantity: 6 }, { id: 'il_fee', kind: 'base_fee' }] } as unknown as NonNullable<AssuranceInput['invoices']>[number];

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
      expect(decided(d).confidence).toBe('confirmed');
      expect(d.evidence).toEqual([{ kind: 'provider_total', ref: 'stripe meter', detail: 'the provider counted 7 for a, 3 below the ledger, which covers this event' }]);
    }
    expect(ctx.drafts).toEqual([]);
  });

  it('leaves them potential when the shortfall is smaller, or when the count is not the provider\'s', () => {
    const ctx = createContext(base());
    const d1 = draft({ units: new D(4) });
    // explained always includes the drop's own units (matchEvents explains what it reports).
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 7 }), modelDropped: new Map([['a', [d1]]]), explained: m({ a: 4 }) }));
    expect(decided(d1)).toMatchObject({ confidence: 'potential', evidence: [] });
    const ctx2 = createContext(base());
    const d2 = draft({ units: new D(1) });
    compareTotals(ctx2, layers({ billedSource: 'invoice', ledger: m({ a: 10 }), billed: m({ a: 7 }), invoicesFor: new Map([['a', [invoice]]]) as Layers['invoicesFor'], modelDropped: new Map([['a', [d2]]]), explained: m({ a: 3 }) }));
    expect(decided(d2).confidence).toBe('potential');
  });

  it('does not confirm a drop with a shortfall other findings already explain (a never-sent event explains its own units)', () => {
    // Ledger 20: 10 never sent (confirmed elsewhere) + 10 the model predicts dropped. The provider counted 10, so the
    // shortfall of 10 is the never-sent event: the drop did not happen.
    const ctx = createContext(base());
    const d1 = draft({ units: new D(10) });
    compareTotals(ctx, layers({ ledger: m({ a: 20 }), billed: m({ a: 10 }), modelDropped: new Map([['a', [d1]]]), explained: m({ a: 20 }) }));
    expect(decided(d1).confidence).toBe('potential');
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
    expect(decided(p)).toMatchObject({ confidence: 'confirmed', evidence: [{ kind: 'provider_total', ref: 'meter', detail: 'the provider counted 8 for a, 2 below the ledger, which covers this event' }] });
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
    expect(decided(p).confidence).toBe('potential');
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
        { kind: 'model', ref: 'events', detail: 'what was billed is 4 units below the ledger, and the event-by-event findings explain 1 of them' },
      ],
    }]);
  });

  it('an invoice shortfall without event-level matching names the invoice and its usage lines, and nothing else', () => {
    const ctx = createContext(base({ invoicesSource: 'invoices.json', submittedSource: 'send.jsonl' }));
    compareTotals(ctx, layers({ billedSource: 'invoice', invoicesFor: new Map([['a', [invoice]]]) as Layers['invoicesFor'], ledger: m({ a: 10 }), billed: m({ a: 6 }) }));
    expect(ctx.drafts.map(plain)).toEqual([expect.objectContaining({
      confidence: 'confirmed', title: 'The invoice bills 4 units less than the ledger for a',
      evidence: [{ kind: 'ledger', ref: 'ledger', detail: 'a: 10 billable units in the period' }, { kind: 'invoice', ref: 'invoices.json', detail: 'a: 6 units billed' }, { kind: 'invoice', ref: 'in_1/il_1', detail: 'usage: quantity 6' }],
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

  it("only the model's own count leaves a difference to investigate, in either direction", () => {
    const ctx = createContext(base({ submitted: [] }));
    compareTotals(ctx, layers({ billedSource: 'model', ledger: m({ a: 6 }), billed: m({ a: 10 }) }));
    expect(ctx.drafts.map((d) => [decided(d).confidence, d.cause, d.title, d.units!.toString()])).toEqual([['investigate', 'unexplained', '4 units billed to a beyond the ledger and no event explains it', '-4']]);
    const ctx3 = createContext(base({ submitted: [] }));
    compareTotals(ctx3, layers({ billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: 6 }) }));
    expect(ctx3.drafts[0]!.title).toBe('4 units in the ledger for a are not billed and no event explains it');
  });

  it("in a test, the recorder's count stands for the provider's: an excess is potential over-billing, a shortfall is still to investigate", () => {
    const ctx = createContext(base({ submitted: [], submittedSource: 'run.jsonl', submittedByRecorder: true }));
    compareTotals(ctx, layers({ billedSource: 'model', ledger: m({ a: 6 }), billed: m({ a: 10 }) }));
    expect(ctx.drafts.map(plain)).toEqual([{
      category: 'not_in_ledger', confidence: 'potential', customer: 'a', key: 'total', cause: 'provider_excess',
      title: 'The recorder, as the provider in this test, counted 4 units more than the ledger for a', expected: '6', actual: '10', measure: 'units', units: '-4',
      evidence: [
        { kind: 'ledger', ref: 'ledger', detail: 'a: 6 billable units in the period' }, { kind: 'model', ref: 'run.jsonl', detail: 'a: 10 units billed' },
        { kind: 'model', ref: 'run.jsonl', detail: "a test: Kirbege's recorder answered every request as the provider, so what it counted, by its model of the provider's rules, stands for the provider's count. Against the real provider the same sends may be counted differently" },
        { kind: 'model', ref: 'assumption', detail: "potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)" },
      ],
    }]);
    // Never confirmed, and a shortfall read from the recorder's count stays as it was.
    const short = createContext(base({ submitted: [], submittedByRecorder: true }));
    compareTotals(short, layers({ billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: 6 }) }));
    expect(short.drafts.map((d) => [decided(d).confidence, d.cause])).toEqual([['investigate', 'unexplained']]);
    // Exactly twice the records: the hint names the recorder.
    const twice = createContext(base({ submitted: [], submittedByRecorder: true }));
    compareTotals(twice, layers({ billedSource: 'model', ledger: m({ a: 5 }), billed: m({ a: 10 }) }));
    expect(twice.drafts[0]!.evidence.map((e) => e.detail)).toContain('a: the recorder counted exactly 2 times the recorded total: every event may have been counted 2 times (a batch sent again), or the two sides do not count the same thing');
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
    expect(ctx.drafts.map((d) => [d.customer, d.expected, d.actual, decided(d).confidence])).toEqual([['a', '3', '0', 'confirmed'], ['b', '0', '2', 'investigate']]);
  });
});

describe('compareTotals: counted above the ledger', () => {
  const assumption = { kind: 'model', ref: 'assumption', detail: "potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)" };

  it('the provider counted more than the ledger: potential, with both totals and what it rests on', () => {
    const ctx = createContext(base({ usageSource: 'usage.csv', providerSource: 'stripe' }));
    compareTotals(ctx, layers({ ledger: m({ a: 6 }), billed: m({ a: 10 }) }));
    expect(ctx.drafts.map(plain)).toEqual([{
      category: 'not_in_ledger', confidence: 'potential', customer: 'a', key: 'total', cause: 'provider_excess',
      title: 'The provider counted 4 units more than the ledger for a',
      expected: '6', actual: '10', measure: 'units', units: '-4',
      evidence: [{ kind: 'ledger', ref: 'usage.csv', detail: 'a: 6 billable units in the period' }, { kind: 'provider_total', ref: 'stripe', detail: 'a: 10 units billed' }, assumption],
    }]);
    expect(ctx.warnings).toEqual([]);
  });

  it('with event matching and a send log it says so, and still does not confirm', () => {
    const ctx = createContext(base({ submitted: [] }));
    compareTotals(ctx, layers({ ledger: m({ a: 6 }), billed: m({ a: 10 }), eventLevel: true }));
    const d = ctx.drafts[0]!;
    expect([decided(d).confidence, d.title]).toEqual(['potential', 'The provider counted 4 units more than the ledger for a, beyond what the event-by-event findings explain']);
    expect(d.evidence.map((e) => e.ref)).toEqual(['ledger', 'provider', 'events', 'send log', 'assumption']);
  });

  it('hints where to look: an exact multiple of the recorded total, and units the records mark as not billable', () => {
    const twice = createContext(base());
    compareTotals(twice, layers({ ledger: m({ a: 6 }), billed: m({ a: 12 }) }));
    expect(twice.drafts[0]!.evidence.find((e) => e.ref === 'multiple')!.detail).toBe('a: the provider counted exactly 2 times the recorded total: every event may have been counted 2 times (a batch sent again), or the two sides do not count the same thing');
    const free = createContext(base({ usage: [{ customer: 'a', quantity: '4', timestamp: '2026-01-05T00:00:00Z', billable: false }, { customer: 'a', quantity: '9', timestamp: '2025-12-05T00:00:00Z', billable: false }] }));
    compareTotals(free, layers({ ledger: m({ a: 6 }), billed: m({ a: 10 }) }));
    expect(free.drafts[0]!.evidence.map((e) => e.detail)).toContain('a: your records mark 4 units in the period as not billable, the same quantity as the excess');
    expect(decided(free.drafts[0]!).confidence).toBe('potential');
    // The match is a cause of its own, said in the title, and still only potential: two totals of one size.
    expect(free.drafts[0]!.cause).toBe('non_billable_counted');
    expect(free.drafts[0]!.title).toBe('The provider counted 4 units more than the ledger for a: the quantity your records mark as not billable, which looks to have been sent and billed');
    const other = createContext(base({ usage: [{ customer: 'a', quantity: '3', timestamp: '2026-01-05T00:00:00Z', billable: false }] }));
    compareTotals(other, layers({ ledger: m({ a: 6 }), billed: m({ a: 10 }) }));
    expect(other.drafts[0]!.evidence.some((e) => e.detail.includes('not billable'))).toBe(false);
    expect([other.drafts[0]!.cause, other.drafts[0]!.title]).toEqual(['provider_excess', 'The provider counted 4 units more than the ledger for a']);
  });

  it('a customer the ledger has no row for stays to investigate; one it knows, with nothing billable in the period, is potential', () => {
    const unknown = createContext(base());
    compareTotals(unknown, layers({ ledger: m({ a: 3 }), billed: m({ a: 3, b: 2 }) }));
    expect(unknown.drafts.map((d) => [d.customer, decided(d).confidence, d.cause, d.title])).toEqual([['b', 'investigate', 'unexplained', '2 units billed to b beyond the ledger and no event explains it']]);
    const known = createContext(base({ usage: [{ customer: 'b', quantity: '0', timestamp: '2026-01-01T00:00:00Z', count: 0 }] }));
    compareTotals(known, layers({ ledger: m({ a: 3 }), billed: m({ a: 3, b: 2 }) }));
    expect(known.drafts.map((d) => [d.customer, decided(d).confidence, d.cause])).toEqual([['b', 'potential', 'provider_excess']]);
    expect(known.drafts[0]!.evidence.map((e) => e.detail)).toContain('b: your records have rows for this customer, and no billable usage in the period');
  });

  it('rows with no time, an invoice that does not state the period\'s usage, and a tolerance keep it from being claimed', () => {
    const undated = createContext(base());
    compareTotals(undated, layers({ ledger: m({ a: 6 }), billed: m({ a: 10 }), undated: new Set(['a']) }));
    expect(undated.drafts.map((d) => [decided(d).confidence, d.cause])).toEqual([['investigate', 'unexplained']]);
    const loose = createContext(base());
    compareTotals(loose, layers({ billedSource: 'invoice', ledger: m({ a: 6 }), billed: m({ a: 10 }), invoicesFor: new Map([['a', [invoice]]]) }));
    expect(loose.drafts.map((d) => [decided(d).confidence, d.cause])).toEqual([['investigate', 'unexplained']]);
    const exact = createContext(base());
    compareTotals(exact, layers({ billedSource: 'invoice', ledger: m({ a: 6 }), billed: m({ a: 10 }), invoicesFor: new Map([['a', [invoice]]]), invoicedUsageExact: new Set(['a']) }));
    expect(exact.drafts.map((d) => [decided(d).confidence, d.cause, d.title])).toEqual([['potential', 'provider_excess', 'The invoice bills 4 units more than the ledger for a']]);
    const within = createContext(base({ tolerance: '4' }));
    compareTotals(within, layers({ ledger: m({ a: 6 }), billed: m({ a: 10 }) }));
    expect(within.drafts).toEqual([]);
  });

  it('claims no more than the count stands above the recorded total: a drop the model predicted and the count does not show is no excess', () => {
    // The ledger and the provider agree on 10; an event-level finding predicts 5 of them were dropped.
    const none = createContext(base({ submitted: [] }));
    compareTotals(none, layers({ ledger: m({ a: 10 }), billed: m({ a: 10 }), explained: m({ a: 5 }), eventLevel: true }));
    expect(none.drafts.map((d) => [decided(d).confidence, d.cause, d.units!.toString()])).toEqual([['investigate', 'unexplained', '-5']]);
    // The provider counted 12: 2 stand above the ledger, the other 5 only above what the events predict.
    const some = createContext(base({ submitted: [] }));
    compareTotals(some, layers({ ledger: m({ a: 10 }), billed: m({ a: 12 }), explained: m({ a: 5 }), eventLevel: true }));
    expect(some.drafts.map((d) => [decided(d).confidence, d.cause, d.units!.toString(), d.title])).toEqual([
      ['potential', 'provider_excess', '-2', 'The provider counted 2 units more than the ledger for a, beyond what the event-by-event findings explain'],
      ['investigate', 'unexplained', '-5', '5 units billed to a beyond what the requests sent predict, and no event explains it'],
    ]);
  });
});

describe('compareTotals: sends the send log reads as counted beyond the ledger', () => {
  const resend = () => draft({ category: 'duplicate_usage', cause: 'resent_after_window', key: 'e1:same-id', units: new D(-4) });
  const twin = () => draft({ category: 'duplicate_usage', cause: 'retry_new_identifier', key: 'r1', units: new D(-4) });
  const stray = () => draft({ category: 'not_in_ledger', cause: 'not_in_ledger', confidence: 'investigate', key: 'x1', units: new D(-4) });
  const free = () => draft({ category: 'non_billable_usage', cause: 'billed_non_billable', proven: true, key: 'f1', units: new D(-4) });
  const run = (ds: Draft[], billed: number, over: Partial<Layers> = {}, input: Partial<AssuranceInput> = {}) => {
    const ctx = createContext(base({ providerSource: 'stripe', ...input }));
    ctx.drafts.push(...ds);
    const explained = m({ a: ds.reduce((t, d) => t + d.units!.toNumber(), 0) });
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: billed }), explained, eventLevel: true, modelExcess: new Map([['a', ds]]), ...over }));
    return ctx;
  };

  it("the provider's count above the ledger by those units confirms a repeat under the same identifier", () => {
    const ctx = run([resend()], 14);
    expect(ctx.drafts.map((d) => [d.cause, decided(d).confidence])).toEqual([['resent_after_window', 'confirmed']]);
    expect(ctx.drafts[0]!.evidence).toEqual([{ kind: 'provider_total', ref: 'stripe', detail: 'the provider counted 14 for a, 4 units more than the ledger and the other findings account for, which covers this event' }]);
    expect(ctx.warnings).toEqual([]);
  });

  it('a retry under a new identifier stays potential, an event the ledger lacks becomes potential, a not-billable event stays confirmed', () => {
    const ctx = run([twin(), stray(), free()], 22);
    expect(ctx.drafts.map((d) => [d.cause, decided(d).confidence])).toEqual([['retry_new_identifier', 'potential'], ['not_in_ledger', 'potential'], ['billed_non_billable', 'confirmed']]);
    expect(ctx.drafts[1]!.evidence.at(-1)!.ref).toBe('assumption');
  });

  it('an invoice confirms nothing, and a count that is the model\'s own leaves them as they were', () => {
    const byInvoice = run([resend()], 14, { billedSource: 'invoice', invoicesFor: new Map([['a', [invoice]]]), invoicedUsageExact: new Set(['a']) });
    expect(byInvoice.drafts.map((d) => [d.cause, decided(d).confidence])).toEqual([['resent_after_window', 'potential']]);
    expect(byInvoice.drafts[0]!.evidence[0]!.detail).toBe('the invoice bills 14 for a, 4 units more than the ledger and the other findings account for, which covers this event');
    const byModel = run([resend()], 14, { billedSource: 'model' });
    expect(byModel.drafts.map((d) => [d.cause, decided(d).confidence, d.evidence.length])).toEqual([['resent_after_window', 'potential', 0]]);
  });

  it('a count that shows no excess withdraws them with a warning, and makes no shortfall of their units', () => {
    const one = run([twin()], 10);
    expect(one.drafts).toEqual([]);
    expect(one.warnings).toEqual(['1 send for a reads in the send log as counted beyond the ledger (4 units: a repeat, or an event the ledger lacks or marks as not billable), but the provider counted 10 for a, no more than the ledger and the other findings account for: the provider did not count it, or it was cancelled since, so it is not reported.']);
    const two = run([twin(), free()], 10);
    expect(two.drafts).toEqual([]);
    expect(two.warnings[0]).toMatch(/^2 sends for a read in the send log .* the provider did not count them, or they were cancelled since, so they are not reported\.$/);
  });

  it('a count that covers only part of them confirms none, and leaves no difference over', () => {
    const ctx = run([resend(), free()], 13);
    expect(ctx.drafts.map((d) => [d.cause, decided(d).confidence])).toEqual([['resent_after_window', 'potential'], ['billed_non_billable', 'potential']]);
    expect(ctx.drafts[0]!.evidence.at(-1)!.detail).toBe('the provider counted 13 for a, only 3 units more than the ledger and the other findings account for, against the 8 these sends carry: not all of them can have been counted');
  });

  it('a count that covers them only with a shortfall the send log alone predicts confirms none', () => {
    // The log reads 12 units as counted beyond the ledger and 12 others as dropped, and the provider counted exactly
    // the ledger: the excess and the drop would each stand behind the other, and the count shows neither.
    const predictedDrop = () => draft({ cause: 'shared_identifier', key: 'e2', units: new D(12) });
    const withDrop = (billed: number) => {
      const drop = predictedDrop();
      const ds = [resend(), stray(), free()];
      const ctx = createContext(base({ providerSource: 'stripe' }));
      ctx.drafts.push(drop, ...ds);
      compareTotals(ctx, layers({ ledger: m({ a: 20 }), billed: m({ a: billed }), explained: m({ a: 0 }), eventLevel: true, modelDropped: new Map([['a', [drop]]]), modelExcess: new Map([['a', ds]]) }));
      return ds;
    };
    const level = withDrop(20);
    expect(level.map((d) => [d.cause, decided(d).confidence])).toEqual([['resent_after_window', 'potential'], ['not_in_ledger', 'investigate'], ['billed_non_billable', 'potential']]);
    expect(level[0]!.evidence).toEqual([{ kind: 'provider_total', ref: 'stripe', detail: 'the provider counted 20 for a, which covers this event only if the 12 units the send log alone reads as not counted for a are missing as well: the count does not show the excess on its own' }]);
    // A count above the ledger by those units shows them with or without the drop.
    expect(withDrop(32).map((d) => [d.cause, decided(d).confidence])).toEqual([['resent_after_window', 'confirmed'], ['not_in_ledger', 'potential'], ['billed_non_billable', 'confirmed']]);
    // The same for an event the send log lacks: it does not make a repeat confirmed under a count that equals the ledger.
    const never = draft({ proven: true, key: 'e3', units: new D(4) });
    const again = resend();
    const ctx = createContext(base({ providerSource: 'stripe' }));
    ctx.drafts.push(never, again);
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 10 }), explained: m({ a: 0 }), eventLevel: true, absentFromLog: new Map([['a', [never]]]), modelExcess: new Map([['a', [again]]]) }));
    expect(decided(again).confidence).toBe('potential');
    expect(again.evidence.at(-1)!.detail).toMatch(/only if the 4 units the send log alone reads as not counted for a are missing as well/);
    // And the other way round: under that count the event the log lacks is not confirmed either. It is short only if
    // the repeat was counted, which the count does not show.
    expect(decided(never).confidence).toBe('potential');
    expect(never.evidence).toEqual([{ kind: 'provider_total', ref: 'stripe', detail: 'the provider counted 10 for a, which is short by these units only if the 4 units the send log alone reads as counted beyond the ledger for a were counted as well: the count does not show the shortfall on its own' }]);
  });

  it('a count confirms a shortfall the send log predicts only without the excess it predicts beside it', () => {
    const shortRun = (billed: number, kind: 'absentFromLog' | 'modelDropped' | 'afterLog') => {
      const short = draft({ proven: kind === 'absentFromLog', cause: kind === 'modelDropped' ? 'shared_identifier' : 'never_sent', key: 'e2', units: new D(4) });
      const again = resend();
      const ctx = createContext(base({ providerSource: 'stripe' }));
      ctx.drafts.push(short, again);
      compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: billed }), explained: m({ a: 0 }), eventLevel: true, [kind]: new Map([['a', [short]]]), modelExcess: new Map([['a', [again]]]) }));
      return { short, again, ctx };
    };
    for (const kind of ['absentFromLog', 'modelDropped', 'afterLog'] as const) {
      // The provider counted exactly the ledger: neither the shortfall nor the repeat is shown, and neither is confirmed.
      const level = shortRun(10, kind);
      expect([kind, decided(level.short).confidence, decided(level.again).confidence]).toEqual([kind, 'potential', 'potential']);
      expect(level.short.evidence.at(-1)!.detail).toMatch(/short by these units only if the 4 units the send log alone reads as counted beyond the ledger for a were counted as well/);
      // Nothing is left over as a difference of the totals.
      expect(level.ctx.drafts.map((d) => d.key)).toEqual(['e2', 'e1:same-id']);
      // A count 4 short of the ledger shows the shortfall whatever the repeat did: it is confirmed, and the repeat,
      // which that count does not show, is withdrawn.
      const below = shortRun(6, kind);
      expect([kind, decided(below.short).confidence]).toEqual([kind, 'confirmed']);
      expect(below.short.evidence.at(-1)!.detail).toMatch(/which covers this event$/);
      expect(below.ctx.drafts.map((d) => d.key)).toEqual(['e2']);
    }
  });

  it('rows with no time decide nothing: the findings stand as the send log has them', () => {
    const ctx = run([resend()], 14, { undated: new Set(['a']) });
    expect(ctx.drafts.map((d) => [d.cause, decided(d).confidence])).toEqual([['resent_after_window', 'potential']]);
  });

  it('what they explain is not claimed again by the total', () => {
    // 4 units are the repeat; the provider counted 3 more that no event explains.
    const ctx = run([resend()], 17);
    expect(ctx.drafts.map((d) => [d.cause, decided(d).confidence, d.units!.toString()])).toEqual([['resent_after_window', 'confirmed', '-4'], ['provider_excess', 'potential', '-3']]);
  });
});

describe('compareTotals: one ratio for most customers', () => {
  it('three customers at one ratio are held to investigate, above or below, and nothing is confirmed from the count', () => {
    for (const [factor, words] of [[2, '2'], [1000, '1000'], [0.5, '0.5']] as const) {
      const ctx = createContext(base({ providerSource: 'stripe' }));
      compareTotals(ctx, layers({ ledger: m({ a: 10, b: 40, c: 7 }), billed: m({ a: 10 * factor, b: 40 * factor, c: 7 * factor }) }));
      expect(ctx.drafts.map((d) => [d.customer, decided(d).confidence, d.cause]), String(factor)).toEqual([['a', 'investigate', 'systematic_difference'], ['b', 'investigate', 'systematic_difference'], ['c', 'investigate', 'systematic_difference']]);
      expect(ctx.drafts[0]!.title).toBe(`a was counted at ${words} times the ledger's units, like 2 other customers: the two sides may not count the same thing`);
      expect(ctx.drafts[0]!.evidence.at(-1)).toEqual({ kind: 'model', ref: 'all customers', detail: `3 of the 3 customers compared with the provider differ from their records by ${words} times, each within 0.1% of that ratio` });
      expect(ctx.warnings).toHaveLength(1);
      expect(ctx.warnings[0]).toMatch(new RegExp(`^3 of the 3 customers compared were counted at ${words.replace('.', '\\.')} times what your records hold`));
    }
  });

  it('two customers, ratios further apart than 0.1%, or a pattern in fewer than four in five customers, are judged one by one', () => {
    const two = createContext(base());
    compareTotals(two, layers({ ledger: m({ a: 10, b: 40 }), billed: m({ a: 20, b: 80 }) }));
    expect(two.drafts.map((d) => d.cause)).toEqual(['provider_excess', 'provider_excess']);
    const apart = createContext(base());
    compareTotals(apart, layers({ ledger: m({ a: 1000, b: 1000, c: 1000 }), billed: m({ a: 2000, b: 2010, c: 1990 }) }));
    expect(apart.drafts.map((d) => d.cause)).toEqual(['provider_excess', 'provider_excess', 'provider_excess']);
    const few = createContext(base());
    compareTotals(few, layers({ ledger: m({ a: 10, b: 10, c: 10, d: 10, e: 10 }), billed: m({ a: 20, b: 20, c: 20, d: 10, e: 10 }) }));
    expect(few.drafts.map((d) => d.cause)).toEqual(['provider_excess', 'provider_excess', 'provider_excess']);
    expect(few.warnings).toEqual([]);
  });

  it('what the events explain is taken off first: every event repeated in the send log is no unit', () => {
    const ctx = createContext(base());
    const ds = ['a', 'b', 'c'].map((c) => draft({ customer: c, category: 'duplicate_usage', cause: 'resent_after_window', key: `${c}:same-id`, units: new D(-10) }));
    ctx.drafts.push(...ds);
    compareTotals(ctx, layers({ ledger: m({ a: 10, b: 10, c: 10 }), billed: m({ a: 20, b: 20, c: 20 }), explained: m({ a: -10, b: -10, c: -10 }), eventLevel: true, modelExcess: new Map(ds.map((d) => [d.customer, [d]])) }));
    expect(ctx.drafts.map((d) => [d.cause, decided(d).confidence])).toEqual([['resent_after_window', 'confirmed'], ['resent_after_window', 'confirmed'], ['resent_after_window', 'confirmed']]);
    expect(ctx.warnings).toEqual([]);
  });

  it('a count that equals the records is at no ratio of them: a batch the send log reads as counted twice is withdrawn, customer by customer', () => {
    const ctx = createContext(base({ providerSource: 'stripe' }));
    const ds = ['a', 'b', 'c'].map((c) => draft({ customer: c, category: 'duplicate_usage', cause: 'resent_after_window', key: `${c}:same-id`, units: new D(-10) }));
    ctx.drafts.push(...ds);
    compareTotals(ctx, layers({ ledger: m({ a: 10, b: 10, c: 10 }), billed: m({ a: 10, b: 10, c: 10 }), explained: m({ a: -10, b: -10, c: -10 }), eventLevel: true, modelExcess: new Map(ds.map((d) => [d.customer, [d]])) }));
    expect(ctx.drafts).toEqual([]);
    expect(ctx.warnings).toHaveLength(3);
    expect(ctx.warnings[0]).toMatch(/^1 send for a reads in the send log as counted beyond the ledger .* but the provider counted 10 for a, no more than the ledger and the other findings account for/);
  });

  it('a held customer confirms no predicted drop, and one off the common ratio is held with the rest', () => {
    const ctx = createContext(base());
    const drop = draft({ customer: 'a', units: new D(1) });
    ctx.drafts.push(drop);
    compareTotals(ctx, layers({ ledger: m({ a: 11, b: 40, c: 7, d: 9, e: 5, f: 100 }), billed: m({ a: 5, b: 20, c: 3.5, d: 4.5, e: 2.5, f: 30 }), explained: m({ a: 1 }), modelDropped: new Map([['a', [drop]]]) }));
    expect([decided(drop).confidence, drop.amountMinor]).toEqual(['investigate', null]);
    // f is counted at 0.3, not 0.5: a difference on top of the unit, which cannot be read on its own either.
    expect(ctx.drafts.filter((d) => d.cause === 'systematic_difference').map((d) => [d.customer, decided(d).confidence])).toEqual([['a', 'investigate'], ['b', 'investigate'], ['c', 'investigate'], ['d', 'investigate'], ['e', 'investigate'], ['f', 'investigate']]);
    expect(ctx.drafts.find((d) => d.customer === 'f' && d.cause === 'systematic_difference')!.title).toBe("f was counted at 0.3 times the ledger's units, where 5 other customers were counted at 0.5 times: the two sides may not count the same thing, so this difference cannot be read on its own");
    expect(ctx.drafts.some((d) => decided(d).confidence === 'confirmed')).toBe(false);
  });
});

/** Runs the comparison for one customer, `a`, against an invoice that states the period's usage unless told otherwise. */
const one = (ds: Draft[], over: Partial<Layers>, input: Partial<AssuranceInput> = {}) => {
  const ctx = createContext(base(input));
  ctx.drafts.push(...ds);
  compareTotals(ctx, layers(over));
  return { ctx, drafts: ctx.drafts.map(plain), explained: over.explained?.get('a')?.toString() };
};
const invoiced = (over: Partial<Layers> = {}): Partial<Layers> => ({ billedSource: 'invoice', invoicesFor: new Map(['a', 'b', 'c', 'u'].map((c) => [c, [invoice]])) as Layers['invoicesFor'], invoicedUsageExact: new Set(['a', 'b', 'c']), ...over });

describe('compareTotals: "never sent" events inside the send log\'s time', () => {
  const never = (units = 4, key = 'e1') => draft({ proven: true, key, units: new D(units) });
  const at = (ds: Draft[], over: Partial<Layers>, input: Partial<AssuranceInput> = {}) => one(ds, { absentFromLog: new Map([['a', ds]]), ...over }, input);

  it('a count that shows no shortfall withdraws them: the gap is in the log, and no difference is left over', () => {
    const single = at([never()], { ledger: m({ a: 10 }), billed: m({ a: 10 }), explained: m({ a: 4 }) });
    expect([single.drafts, single.explained]).toEqual([[], '0']);
    expect(single.ctx.warnings).toEqual(['1 event for a is not in the send log, but the provider counted 10 for a, which leaves no usage unaccounted for: the send log has a gap (a crash or a failed write between a request and its log line, or a sender that does not write to it), so it is not reported as never sent.']);
    const two = at([never(2), never(2, 'e2')], invoiced({ ledger: m({ a: 10 }), billed: m({ a: 10 }), explained: m({ a: 4 }) }));
    expect(two.drafts).toEqual([]);
    expect(two.ctx.warnings).toEqual(['2 events for a are not in the send log, but the invoice bills 10 for a, which leaves no usage unaccounted for: the send log has a gap (a crash or a failed write between a request and its log line, or a sender that does not write to it), so they are not reported as never sent.']);
  });

  it('a count short by part of them confirms none, and says how much it is short', () => {
    const { drafts, explained } = at([never()], { ledger: m({ a: 10 }), billed: m({ a: 9 }), explained: m({ a: 4 }) }, { providerSource: 'stripe' });
    expect(drafts).toEqual([{ ...plain(never()), confidence: 'potential', evidence: [{ kind: 'provider_total', ref: 'stripe', detail: 'the provider counted 9 for a, only 1 units short of the ledger for these 4: not all of them can be missing, and the send log may have a gap' }] }]);
    expect(explained).toBe('1');
  });

  it("beside the model's own totals an invoice decides, and the model's gap stays explained", () => {
    const model = (bills: number, explained: number, over: Partial<Layers> = {}) => at([never()], { billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: 10 - explained }), explained: m({ a: explained }), invoicedUsageExact: new Set(['a']), invoicedUsage: m({ a: bills }), ...over }, { invoicesSource: 'invoices.json' });
    const covers = { kind: 'invoice', ref: 'invoices.json', detail: 'the invoice bills 6 for a, 4 below the ledger, which covers this event' };
    // The invoice is short by exactly these, whatever else the model's totals explain or predict.
    for (const r of [model(6, 4), model(6, 7), model(6, 4, { modelExcess: new Map([['a', [draft({ units: new D(-3) })]]]) })]) expect(r.drafts).toEqual([{ ...plain(never()), evidence: [covers] }]);
    expect([model(10, 4).drafts, model(10, 4).explained]).toEqual([[], '4']);
    const part = model(8, 4);
    expect([part.drafts.map((d) => [d.key, decided(d).confidence, d.evidence.length]), part.explained]).toEqual([[['e1', 'potential', 1]], '4']);
    // An invoice that is not the period's usage, or none at all, leaves them on the log's word.
    for (const over of [{ invoicedUsageExact: new Set<string>() }, { invoicedUsage: undefined }]) expect(model(10, 4, over as Partial<Layers>).drafts).toEqual([plain(never())]);
  });

  it("a send the model reads as counted beyond the ledger is not tested against an invoice beside the model's totals", () => {
    const again = draft({ cause: 'resent_after_window', units: new D(-4) });
    const r = one([again], { billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: 14 }), explained: m({ a: -4 }), modelExcess: new Map([['a', [again]]]), invoicedUsageExact: new Set(['a']), invoicedUsage: m({ a: 10 }) });
    expect([r.drafts, r.ctx.warnings]).toEqual([[{ ...plain(draft({ cause: 'resent_after_window', units: new D(-4) })) }], []]);
  });
});

describe('compareTotals: predicted drops and excesses, beside other findings', () => {
  it('a drop is covered by what is left once the other findings are taken out; rows with no time prove none', () => {
    const at = (over: Partial<Layers> = {}) => {
      const d = draft({ units: new D(5) });
      // 5 predicted dropped and 2 counted too many: the count is 3 below the ledger.
      one([d], { ledger: m({ a: 10 }), billed: m({ a: 7 }), explained: m({ a: 3 }), modelDropped: new Map([['a', [d]]]), ...over });
      return [decided(d).confidence, d.evidence.map((e) => e.detail)];
    };
    // Potential since the review of 2026-12-16: 5 units missing is more than a count 3 below the ledger shows on its own.
    expect(at()).toEqual(['potential', ['the provider counted 7 for a, 3 units less than the ledger holds, which does not show the 5 units of these findings on its own']]);
    // The 2 not counted too many after all: the count is 5 below, and shows the drop.
    expect(at({ billed: m({ a: 5 }), explained: m({ a: 5 }) })).toEqual(['confirmed', ['the provider counted 5 for a, 5 below the ledger, which covers this event']]);
    expect(at({ undated: new Set(['a']) })).toEqual(['potential', []]);
    expect(at({ modelExcess: new Map([['a', [draft({ units: new D(-2) })]]]) })).toEqual(['potential', [
      'the provider counted 7 for a, which is short by these units only if the 2 units the send log alone reads as counted beyond the ledger for a were counted as well: the count does not show the shortfall on its own']]);
  });

  it('a total claims no excess that several findings have claimed already, and leaves unpriced findings alone', () => {
    const again = [draft({ cause: 'retry_new_identifier', key: 'r1', units: new D(-2) }), draft({ cause: 'retry_new_identifier', key: 'r2', units: new D(-2) }), draft({ key: 'p', measure: 'amount_minor', units: undefined })];
    // 7 above the ledger: 4 are the two repeats, 3 nobody explains; 5 more stand only above what the events predict.
    const { drafts } = one(again, { ledger: m({ a: 10 }), billed: m({ a: 17 }), explained: m({ a: 1 }), modelExcess: new Map([['a', again.slice(0, 2)]]), eventLevel: true }, { providerSource: 'stripe' });
    expect(drafts.slice(3).map((d) => [d.cause, d.units])).toEqual([['provider_excess', '-3'], ['unexplained', '-5']]);
    expect(drafts[4]).toEqual({
      category: 'unexplained_difference', confidence: 'investigate', customer: 'a', key: 'total', cause: 'unexplained',
      title: '5 units billed to a beyond what the requests sent predict, and no event explains it', expected: '10', actual: '17', measure: 'units', units: '-5',
      evidence: [{ kind: 'ledger', ref: 'ledger', detail: 'a: 10 billable units in the period' }, { kind: 'provider_total', ref: 'stripe', detail: 'a: 17 units billed' }, { kind: 'model', ref: 'events', detail: 'what was billed is 7 units above the ledger, and the event-by-event findings explain 1 unit the other way (missing)' }],
    });
  });

  it('a count that covers only part of them leaves one still to investigate where it was', () => {
    const at = (over: (o: Partial<Layers>) => Partial<Layers>) => {
      const ds = [draft({ cause: 'not_in_ledger', confidence: 'investigate', units: new D(-4) }), draft({ cause: 'billed_non_billable', proven: true, units: new D(-4) })];
      return one(ds, over({ ledger: m({ a: 10 }), billed: m({ a: 13 }), explained: m({ a: -8 }), modelExcess: new Map([['a', ds]]) })).drafts.map((d) => [decided(d).confidence, d.evidence.map((e) => [e.kind, e.ref])]);
    };
    expect(at((o) => o)).toEqual([['investigate', [['provider_total', 'provider']]], ['potential', [['provider_total', 'provider']]]]);
    expect(at(invoiced)).toEqual([['investigate', [['invoice', 'invoice']]], ['potential', [['invoice', 'invoice']]]]);
  });
});

describe('compareTotals: a customer whose usage the provider did not give', () => {
  const unread = new Map([['a', 'no such meter']]);

  it('is compared with nothing: the rest of the ledger is unknown, not missing', () => {
    const { drafts } = one([], { ledger: m({ a: 10 }), explained: m({ a: 3 }), unread }, { usageSource: 'usage.csv', providerSource: 'Stripe meter' });
    expect(drafts).toEqual([{
      category: 'unexplained_difference', confidence: 'investigate', customer: 'a', key: 'total', cause: 'provider_unread',
      title: 'Stripe meter gave no usage to compare for a (no such meter), so 7 units in the ledger could not be compared', expected: '10', actual: 'unknown', measure: 'units', units: '7',
      evidence: [{ kind: 'ledger', ref: 'usage.csv', detail: 'a: 10 billable units in the period' }, { kind: 'provider_total', ref: 'Stripe meter', detail: 'a: no such meter' }],
    }]);
    const unnamed = one([], { ledger: m({ a: 10 }), unread }).drafts[0]!;
    expect([unnamed.title, unnamed.evidence.map((e) => e.ref)]).toEqual(['The provider gave no usage to compare for a (no such meter), so 10 units in the ledger could not be compared', ['ledger', 'provider']]);
  });

  it('is nothing when the events explain the ledger, and does not matter to an invoice', () => {
    expect(one([], { ledger: m({ a: 10 }), explained: m({ a: 9 }), unread }, { tolerance: '1' }).drafts).toEqual([]);
    expect(one([], invoiced({ ledger: m({ a: 10 }), billed: m({ a: 6 }), unread })).drafts.map((d) => d.cause)).toEqual(['provider_shortfall']);
  });
});

describe('compareTotals: one ratio, against invoices and beside customers that cannot be compared', () => {
  const doubled = { ledger: m({ a: 10, b: 40, c: 7 }), billed: m({ a: 20, b: 80, c: 14 }) };

  it('against invoices it is said of invoices', () => {
    const { ctx, drafts } = one([], invoiced(doubled));
    expect(drafts[0]).toEqual({
      category: 'unexplained_difference', confidence: 'investigate', customer: 'a', key: 'total', cause: 'systematic_difference',
      title: "a was invoiced for 2 times the ledger's units, like 2 other customers: the two sides may not count the same thing", expected: '10', actual: '20', measure: 'units', units: '-10',
      evidence: [{ kind: 'ledger', ref: 'ledger', detail: 'a: 10 billable units in the period' }, { kind: 'invoice', ref: 'invoice', detail: 'a: 20 units billed' },
        { kind: 'invoice', ref: 'in_1/il_1', detail: 'usage: quantity 6' }, { kind: 'model', ref: 'all customers', detail: '3 of the 3 customers compared with the invoices differ from their records by 2 times, each within 0.1% of that ratio' }],
    });
    expect(ctx.warnings).toEqual(['3 of the 3 customers compared were invoiced for 2 times what your records hold, each within 0.1% of that ratio. Usage lost or added event by event does not move every customer alike: the two sides most likely count different things (a unit, a multiplier at the provider, a filter on one side). Their differences are reported to investigate and no amount is claimed. If both sides do count the same thing, each of these customers is billed 2 times what you recorded.']);
    expect(one([], doubled).ctx.warnings[0]).toContain(' were counted at 2 times what your records hold, ');
    expect(one([], doubled).ctx.warnings[0]).toContain('(a unit, a multiplier at the provider or in its export, a filter on one side)');
  });

  it("the model's own count shows no ratio, and an invoice only where it states the period's usage", () => {
    expect(one([], { ...doubled, billedSource: 'model' }).drafts.map((d) => d.cause)).toEqual(['unexplained', 'unexplained', 'unexplained']);
    expect(one([], invoiced({ ...doubled, invoicedUsageExact: new Set(['a', 'b']) })).drafts.map((d) => d.cause)).toEqual(['provider_excess', 'provider_excess', 'unexplained']);
  });

  it('a customer with rows with no time, or that was not read, is neither at the ratio nor counted', () => {
    const four = { ledger: m({ a: 10, b: 40, c: 7, u: 5 }), billed: m({ a: 20, b: 80, c: 14, u: 10 }) };
    for (const [over, cause] of [[{ undated: new Set(['u']) }, 'unexplained'], [{ unread: new Map([['u', 'why']]) }, 'provider_unread']] as const) {
      const { ctx, drafts } = one([], { ...four, ...over });
      expect(drafts.map((d) => d.cause)).toEqual(['systematic_difference', 'systematic_difference', 'systematic_difference', cause]);
      expect(ctx.warnings[0]).toMatch(/^3 of the 3 customers compared/);
    }
    // An invoice does not depend on what the provider's count could be read for.
    expect(one([], invoiced({ ...doubled, unread: new Map([['a', 'why']]) })).ctx.warnings[0]).toMatch(/^3 of the 3 customers compared/);
  });

  it('is the middle one of the ratios, not of the customers as they come', () => {
    const { drafts } = one([], { ledger: m({ a: 10, b: 10, c: 10, d: 10, e: 10 }), billed: m({ a: 20, b: 20, c: 90, d: 20, e: 20 }) });
    expect(drafts.map((d) => d.cause)).toEqual(Array(5).fill('systematic_difference'));
    expect(drafts[2]!.title).toContain('c was counted at 9 times the ledger\'s units, where 4 other customers were counted at 2 times');
  });
});

describe('compareTotals: a shortfall that has a cause of its own', () => {
  const grown = (id: string, resent: number) => ({ id, counted: new D(5), resent: new D(resent), at: '2026-01-10T00:00:00Z', ref: `log:${id}` });
  const ends = (billed: number) => [{ kind: 'ledger', ref: 'ledger', detail: 'a: 20 billable units in the period' }, { kind: 'provider_total', ref: 'provider', detail: `a: ${billed} units billed` }];
  const sentAgain = (id: string, resent: number) => ({ kind: 'submitted', ref: `log:${id}`, detail: `a: ${id} sent again at 2026-01-10T00:00:00Z with ${resent} units, after 5 were counted under it: not counted` });
  const at = (billed: number, over: Partial<Layers>, input: Partial<AssuranceInput> = {}) => one([], { ledger: m({ a: 20 }), billed: m({ a: billed }), ...over }, input).drafts;

  it('a send that grew and was refused as a repeat: up to its growth, and the rest is a shortfall', () => {
    expect(at(13, { grown: new Map([['a', [grown('e1', 9)]]]) })).toEqual([
      { category: 'missing_usage', confidence: 'potential', customer: 'a', key: 'resend_grew', cause: 'resend_grew',
        title: 'A send for a repeated an identifier already counted, with more units than the first (e1: 5 counted, 9 sent again): 4 units were not counted', expected: '20', actual: '13', measure: 'units', units: '4',
        evidence: [...ends(13), sentAgain('e1', 9), { kind: 'model', ref: 'meter model', detail: 'the provider keeps the first event under an identifier, whatever a later one carries' }] },
      { category: 'missing_usage', confidence: 'confirmed', customer: 'a', key: 'total', cause: 'provider_shortfall', title: 'The provider counted 3 units less than the ledger for a', expected: '20', actual: '13', measure: 'units', units: '3', evidence: ends(13) },
    ]);
    const six = ['1', '2', '3', '4', '5', '6'].map((id) => grown(id, 6));
    const many = at(17, { grown: new Map([['a', six]]) });
    expect(many.map((d) => [d.title, d.units, d.evidence.slice(2, -1)])).toEqual([[
      '6 sends for a repeated an identifier already counted, with more units than the first (1: 5 counted, 6 sent again; …): 3 units were not counted', '3', ['1', '2', '3', '4', '5'].map((id) => sentAgain(id, 6))]]);
  });

  it('a send that grew explains no excess, and nothing where rows have no time', () => {
    const growth = new Map([['a', [grown('e1', 9)]]]);
    expect(at(24, { grown: growth }).map((d) => d.cause)).toEqual(['provider_excess']);
    expect(at(16, { grown: growth, undated: new Set(['a']) }).map((d) => [d.cause, d.title])).toEqual([['unexplained', "4 units in the ledger for a are not billed, but some of a's ledger rows have no time and may belong to another period"]]);
  });

  it('rows that repeat exactly: potential up to their units, and only the rest is confirmed', () => {
    const repeated = (units: number) => ({ repeated: new Map([['a', { rows: 2, units: new D(units) }]]) });
    expect(at(13, repeated(4), { usageSource: 'usage.csv', providerSource: 'stripe' })[0]).toEqual({
      category: 'missing_usage', confidence: 'potential', customer: 'a', key: 'repeated', cause: 'ledger_duplicate',
      title: '4 of the units the provider did not count for a come from 2 ledger rows that repeat another row exactly (same quantity and time, and the same ID or none)', expected: '20', actual: '13', measure: 'units', units: '4',
      evidence: [{ kind: 'ledger', ref: 'usage.csv', detail: 'a: 20 billable units in the period' }, { kind: 'provider_total', ref: 'stripe', detail: 'a: 13 units billed' },
        { kind: 'ledger', ref: 'usage.csv', detail: '2 rows repeat another exactly, 4 units: repeated export rows (nothing lost) or distinct usage that looks the same (lost)' }],
    });
    const causes = (billed: number, units: number, over: Partial<Layers> = {}) => at(billed, { ...repeated(units), ...over }).map((d) => [d.cause, decided(d).confidence, d.units]);
    expect(causes(13, 4)).toEqual([['ledger_duplicate', 'potential', '4'], ['provider_shortfall', 'confirmed', '3']]);
    for (const units of [7, 9]) expect(causes(13, units)).toEqual([['ledger_duplicate', 'potential', '7']]);
    expect(at(13, invoiced(repeated(4))).map((d) => d.title)[0]).toMatch(/^4 of the units the invoice did not bill for a come from 2 ledger rows/);
    expect(at(13, repeated(4))[0]!.evidence.at(-1)!.ref).toBe('ledger');
    // Matched event by event they are findings of their own; they explain no excess, no prediction and nothing undated.
    expect(causes(13, 4, { eventLevel: true }).map((d) => d[0])).toEqual(['provider_shortfall']);
    expect(causes(24, 4).map((d) => d[0])).toEqual(['provider_excess']);
    expect(causes(13, 4, { billedSource: 'model' }).map((d) => d[0])).toEqual(['unexplained']);
    expect(causes(13, 4, { undated: new Set(['a']) }).map((d) => d[0])).toEqual(['unexplained']);
  });

  it("a running total that fell: named as the cause where only the model says so, and as evidence where the count does", () => {
    const fall = (from: number, to: number, day: string) => ({ at: `2026-01-${day}T00:00:00Z`, from: new D(from), to: new D(to) });
    const resets = (n: number) => ({ resets: new Map([['a', [fall(9, 1, '05'), fall(8, 2, '10'), fall(7, 3, '15'), fall(6, 4, '20')].slice(0, n)]]) });
    const fell = (detail: string) => ({ kind: 'submitted', ref: 'send log', detail: `a: the total sent fell ${detail}` });
    const once = at(11, { ...resets(1), billedSource: 'model' }, { submitted: [] });
    expect(once).toEqual([{
      category: 'unexplained_difference', confidence: 'investigate', customer: 'a', key: 'total', cause: 'total_reset',
      title: 'The running total sent for a fell from 9 to 1 at 2026-01-05T00:00:00Z, inside the period: the meter keeps the last value, so 9 units in the ledger are not in what it bills', expected: '20', actual: '11', measure: 'units', units: '9',
      evidence: [ends(11)[0], { kind: 'model', ref: 'model', detail: 'a: 11 units billed' }, fell('once inside the period (9 → 1 at 2026-01-05T00:00:00Z); the totals before the fall come to 9 units')],
    }]);
    const title = (n: number) => at(11, { ...resets(n), billedSource: 'model' })[0]!.title;
    expect([title(2), title(3)]).toEqual([expect.stringContaining('at 2026-01-05T00:00:00Z (and 1 more time), inside'), expect.stringContaining('at 2026-01-05T00:00:00Z (and 2 more times), inside')]);
    expect(at(11, resets(3))[0]!.evidence.at(-1)!.detail).toContain('7 → 3 at 2026-01-15T00:00:00Z); the totals before each fall add up to 24 units');
    expect(at(11, resets(4)).map((d) => [d.cause, d.evidence.at(-1)])).toEqual([['provider_shortfall', fell('4 times inside the period (9 → 1 at 2026-01-05T00:00:00Z; 8 → 2 at 2026-01-10T00:00:00Z; 7 → 3 at 2026-01-15T00:00:00Z; …); the totals before each fall add up to 30 units')]]);
    expect(at(11, { ...resets(1), billedSource: 'model', undated: new Set(['a']) }).map((d) => d.cause)).toEqual(['unexplained']);
    expect(at(24, { ...resets(1), billedSource: 'model' }).map((d) => [d.cause, d.evidence.length])).toEqual([['unexplained', 2]]);
  });
});

describe('compareTotals: where the sends and the ledger part', () => {
  const row = (quantity: string, timestamp: string | undefined, over = {}) => ({ customer: 'a', quantity, ...(timestamp ? { timestamp } : {}), ...over });
  const send = (id: string, quantity: string, timestamp: string) => ({ id, customer: 'a', quantity, timestamp, status: 'counted' as const, message: '' });
  const start = '2026-01-01T00:00:00Z';

  it('usage after the last send of the period, or carried in from the one before, is its own finding', () => {
    const tail = { usage: [row('6', '2026-01-05T00:00:00Z'), row('4', '2026-01-31T00:00:00Z')], submitted: [send('e1', '6', '2026-01-05T00:00:00Z')] };
    expect(one([], { billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: 6 }) }, tail).drafts).toEqual([{
      category: 'delayed_usage', confidence: 'investigate', customer: 'a', key: 'total', cause: 'period_tail',
      title: "4 units in the ledger for a are dated after the last send counted in this period (2026-01-05T00:00:00Z): sent later or not at all, they are not on this period's bill", expected: '10', actual: '6', measure: 'units', units: '4',
      evidence: [expect.anything(), expect.anything(), { kind: 'ledger', ref: 'ledger', detail: 'a: 4 units are dated after the last send counted in this period (2026-01-05T00:00:00Z), the size of the difference' }],
    }]);
    const head = { usage: [row('4', '2025-12-31T23:00:00Z'), row('6', '2026-01-05T00:00:00Z')], submitted: [send('e0', '1', '2025-12-31T22:00:00Z'), send('e1', '10', '2026-01-05T00:00:00Z')] };
    expect(one([], { billedSource: 'model', ledger: m({ a: 6 }), billed: m({ a: 10 }) }, head).drafts).toEqual([{
      category: 'delayed_usage', confidence: 'investigate', customer: 'a', key: 'total', cause: 'period_head',
      title: '4 units billed to a in this period match usage your ledger dates before it, after the last send of the period before (2025-12-31T22:00:00Z): billed a period late, not usage your records lack', expected: '6', actual: '10', measure: 'units', units: '-4',
      evidence: [expect.anything(), expect.anything(), expect.objectContaining({ kind: 'ledger' })],
    }]);
    // With a row that has no time, or a total that fell, neither is looked for.
    expect(one([], { billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: 6 }), undated: new Set(['a']) }, tail).drafts.map((d) => [d.cause, d.evidence.length])).toEqual([['unexplained', 2]]);
    const reset = new Map([['a', [{ at: start, from: new D(2), to: new D(1) }]]]);
    expect(one([], { billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: 6 }), resets: reset }, tail).drafts.map((d) => [d.cause, d.evidence.length])).toEqual([['total_reset', 3]]);
  });

  it('with no identifier on any send, the direction of the difference is said; with one on some, it is not', () => {
    const direction = (billed: number, ids: string[]) => one([], { billedSource: 'model', ledger: m({ a: 10 }), billed: m({ a: billed }) }, { submitted: ids.map((id) => send(id, '5', '2026-01-05T00:00:00Z')) }).drafts[0]!.evidence.filter((e) => e.ref === 'direction');
    expect(direction(6, ['auto:1', 'auto:2'])).toEqual([{ kind: 'model', ref: 'direction', detail: 'less was sent than recorded: for events sent with no identifier, that is most often usage never sent, at the end of the period or after a failed run' }]);
    expect(direction(14, ['auto:1'])).toEqual([{ kind: 'model', ref: 'direction', detail: 'more was sent than recorded: for events sent with no identifier, that is most often one send repeated, which the provider counts twice' }]);
    expect([direction(6, ['auto:1', 'e2']), direction(6, ['e1']), direction(6, [])]).toEqual([[], [], []]);
  });

  it('late units are said beside the model\'s count, never beside the provider\'s', () => {
    const lateUnits = m({ a: 2 });
    const billedEvidence = (billedSource: 'model' | 'provider') => one([], { billedSource, ledger: m({ a: 10 }), billed: m({ a: 6 }), lateUnits }).drafts[0]!.evidence[1]!.detail;
    expect(billedEvidence('model')).toMatch(/^a: 6 units counted, 2 of them after the invoice/);
    expect(billedEvidence('provider')).toBe('a: 6 units billed');
  });

  it('usage marked as not billable is a lead only inside the period, and only when it was not billable', () => {
    const lead = (r: ReturnType<typeof row>, input: Partial<AssuranceInput> = {}) => one([], { ledger: m({ a: 6 }), billed: m({ a: 10 }) }, { usage: [row('6', '2026-01-05T00:00:00Z'), r], ...input }).drafts[0]!.evidence.filter((e) => e.detail.includes('not billable'));
    const found = (ref: string) => [{ kind: 'ledger', ref, detail: 'a: your records mark 4 units in the period as not billable, the same quantity as the excess' }];
    const free = { billable: false };
    for (const t of [start, '2026-01-31T23:59:59Z', undefined]) expect(lead(row('4', t, free))).toEqual(found('ledger'));
    expect(lead(row('4', start, free), { usageSource: 'usage.csv' })).toEqual(found('usage.csv'));
    for (const r of [row('4', '2025-12-31T23:59:59Z', free), row('4', '2026-02-01T00:00:00Z', free), row('4', start, { ...free, count: 0 }), row('4', start)]) expect(lead(r)).toEqual([]);
  });

  it('the leads on an excess, in full', () => {
    const refs = (over: Partial<Layers>, input: Partial<AssuranceInput> = {}) => one([], over, input).drafts[0]!.evidence.slice(2, -1).filter((e) => e.ref !== 'in_1/il_1');
    const multiple = (what: string) => [{ kind: 'model', ref: 'multiple', detail: `a: the ${what} exactly 2 times the recorded total: every event may have been counted 2 times (a batch sent again), or the two sides do not count the same thing` }];
    expect(refs({ ledger: m({ a: 6 }), billed: m({ a: 12 }) })).toEqual(multiple('provider counted'));
    expect(refs(invoiced({ ledger: m({ a: 6 }), billed: m({ a: 12 }) }))).toEqual(multiple('invoice bills'));
    const nothing = (ref: string) => [{ kind: 'ledger', ref, detail: 'a: your records have rows for this customer, and no billable usage in the period' }];
    const usage = [row('4', '2025-12-01T00:00:00Z')];
    expect(refs({ ledger: m({}), billed: m({ a: 2 }) }, { usage })).toEqual(nothing('ledger'));
    expect(refs({ ledger: m({}), billed: m({ a: 2 }) }, { usage, usageSource: 'usage.csv' })).toEqual(nothing('usage.csv'));
    expect(refs({ ledger: m({ a: 6 }), billed: m({ a: 10 }) }, { submitted: [] })).toEqual([{ kind: 'model', ref: 'send log', detail: 'the provider counted more than the requests in the send log predict: usage that reached it another way (a second sender, a manual entry), or a send the log does not hold' }]);
    // The model's own count claims no excess, whatever the invoices state.
    expect(one([], { billedSource: 'model', ledger: m({ a: 6 }), billed: m({ a: 10 }), invoicedUsageExact: new Set(['a']) }).drafts.map((d) => d.cause)).toEqual(['unexplained']);
  });
});

describe('compareTotals: against an invoice, what corrections and sends made wrong are said to be checked with', () => {
  const resend = () => draft({ category: 'duplicate_usage', cause: 'resent_after_window', key: 'e1:same-id', units: new D(-4) });
  const fix = () => draft({ category: 'not_in_ledger', cause: 'not_in_ledger', confidence: 'investigate', key: 'f1', units: new D(4) });
  const low = (key: string) => draft({ category: 'quantity_mismatch', cause: 'wrong_quantity', key, units: new D(2) });
  const at = (beyond: Draft[], wrong: Draft[], billed: number, input: Partial<AssuranceInput> = {}) => {
    const ctx = createContext(base({ providerSource: 'stripe', invoicesSource: 'invoices.json', ...input }));
    ctx.drafts.push(...beyond, ...wrong);
    const explained = m({ a: [...beyond, ...wrong].reduce((t, d) => t + d.units!.toNumber(), 0) });
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: billed }), explained, eventLevel: true, modelExcess: new Map([['a', beyond]]), sentWrong: new Map([['a', wrong]]), ...invoiced() }));
    return { warnings: ctx.warnings, found: ctx.drafts.map((d) => [d.cause, decided(d).confidence, ...d.evidence.map((e) => `${e.kind} ${e.ref}: ${e.detail}`)]) };
  };

  it('a correction the invoice shows taken, and one it shows only in part, with no name for the invoices', () => {
    expect(at([resend(), fix()], [], 10)).toMatchInlineSnapshot(`
      {
        "found": [],
        "warnings": [
          "1 negative send for a (4 units) is not in the ledger, and the invoice bills 10 for a, no more and no less than the ledger and the other findings account for: the send counted too high (4 units) has been corrected already, so it is not reported.",
        ],
      }
    `);
    expect(at([resend(), fix()], [], 12, { invoicesSource: undefined })).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "resent_after_window",
            "potential",
            "invoice invoice: the invoice bills 12 for a, only 2 units more than the ledger and the other findings account for: negative sends took back 4 of the 4 units counted too high, and nothing shows which",
          ],
          [
            "not_in_ledger",
            "potential",
            "invoice invoice: the invoice bills 12 for a: it holds this negative send, at least in part. Potential, not confirmed: a correction your records do not hold lowers the bill only if nothing was counted too high before it",
          ],
        ],
        "warnings": [],
      }
    `);
  });
  it('sends made too low that the invoice shows put right, shows, or shows in part', () => {
    expect(at([], [low('w1'), low('w2')], 14)).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "provider_excess",
            "potential",
            "ledger ledger: a: 10 billable units in the period",
            "invoice invoices.json: a: 14 units billed",
            "invoice in_1/il_1: usage: quantity 6",
            "model events: what was billed is 4 units above the ledger, and the event-by-event findings explain 0 of them",
            "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
          ],
        ],
        "warnings": [
          "2 events for a read in the send log as sent wrong (another quantity, another customer, or refused: 4 units), but the invoice bills 14 for a, which leaves no such difference: it was put right since, or the provider counted something else than the log says, so they are not reported.",
        ],
      }
    `);
    expect(at([], [low('w1')], 8)).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "wrong_quantity",
            "potential",
            "invoice invoices.json: the invoice bills 8 for a, 2 below the ledger, which covers this event",
          ],
        ],
        "warnings": [],
      }
    `);
    expect(at([], [low('w1')], 8.5, { invoicesSource: undefined })).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "wrong_quantity",
            "potential",
            "invoice invoice: the invoice bills 8.5 for a, which leaves 1.5 units of difference for findings that add up to 2: not all of them can still stand",
          ],
        ],
        "warnings": [],
      }
    `);
  });
});

describe('compareTotals: what is left once the events are taken out', () => {
  const left = (over: Partial<Layers>, input: Partial<AssuranceInput> = {}) => {
    const ctx = createContext(base({ providerSource: 'stripe', invoicesSource: 'invoices.json', submittedSource: 'sent.jsonl', ...input }));
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), eventLevel: true, ...over }));
    return { warnings: ctx.warnings, found: ctx.drafts.map((d) => `${decided(d).confidence} ${d.cause} ${d.units}`) };
  };
  it('more read as counted beyond the records than the total shows: a warning, and nothing missing, against the count or an invoice', () => {
    expect(left({ billed: m({ a: 10 }), explained: m({ a: -4 }) })).toMatchInlineSnapshot(`
      {
        "found": [],
        "warnings": [
          "The send log reads 4 units of a's as counted beyond the records or not yet taken back, and the provider's total does not show them: nothing is reported as missing for them.",
        ],
      }
    `);
    expect(left({ billed: m({ a: 10 }), explained: m({ a: -4 }), ...invoiced() })).toMatchInlineSnapshot(`
      {
        "found": [],
        "warnings": [
          "The send log reads 4 units of a's as counted beyond the records or not yet taken back, and the invoice's total does not show them: nothing is reported as missing for them.",
        ],
      }
    `);
    expect(left({ billed: m({ a: 10 }), explained: m({ a: -4 }), billedSource: 'model' })).toMatchInlineSnapshot(`
      {
        "found": [
          "investigate unexplained 4",
        ],
        "warnings": [],
      }
    `);
  });
  it('an invoice short of the records while the period\'s invoices are still to come: awaited, and no finding', () => {
    const awaited = new Set<string>();
    expect(left({ billed: m({ a: 6 }), ...invoiced({ awaiting: () => 'open', awaited }) })).toMatchInlineSnapshot(`
      {
        "found": [],
        "warnings": [],
      }
    `);
    expect([...awaited]).toEqual(['a']);
    expect(left({ billed: m({ a: 6 }), ...invoiced({ awaiting: () => 'open' }) })).toEqual(left({ billed: m({ a: 6 }), ...invoiced({ awaiting: () => 'open', awaited: new Set() }) }));
    // Against the requests sent, the invoices still to come change nothing: what was sent is short of the records.
    expect(left({ billed: m({ a: 6 }), billedSource: 'model', invoicedUsage: m({ a: 6 }), awaiting: () => 'open', invoicesFor: new Map([['a', [invoice]]]) as Layers['invoicesFor'] })).toMatchInlineSnapshot(`
      {
        "found": [
          "investigate unexplained 4",
        ],
        "warnings": [],
      }
    `);
  });
});

describe('compareTotals: a shortfall that may be usage outside the time billed', () => {
  const short = (over: Partial<Layers>) => {
    const ctx = createContext(base({ providerSource: 'stripe', invoicesSource: 'invoices.json' }));
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), billed: m({ a: 6 }), ...over }));
    return ctx.drafts.map((d) => { const x = plain(d); return [x.category, x.confidence, x.key, x.cause, x.title, x.units]; });
  };
  const time = (holdsUsage: boolean, t = '2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z') => ({ time: t, holdsUsage });
  it('an invoice for part of the period, or for none of it', () => {
    expect(short(invoiced({ partBilled: new Map([['a', time(false)]]) }))).toMatchInlineSnapshot(`
      [
        [
          "unexplained_difference",
          "investigate",
          "total",
          "other_period_invoice",
          "The invoice bills 4 units less than the ledger for a, and it bills part of the period only (2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z): usage from the rest of it may not be billable, so the two cannot be compared",
          "4",
        ],
      ]
    `);
    expect(short(invoiced({ partBilled: new Map([['a', time(false, 'none of it')]]) }))).toMatchInlineSnapshot(`
      [
        [
          "unexplained_difference",
          "investigate",
          "total",
          "other_period_invoice",
          "The invoice bills 4 units less than the ledger for a, and it bills none of this time: usage from the rest of it may not be billable, so the two cannot be compared",
          "4",
        ],
      ]
    `);
    expect(short(invoiced({ partBilled: new Map([['a', time(true)]]) })).map((d) => d[3])).toEqual(['provider_shortfall']);
  });
  it('a count short of the records, where the invoices or the subscription bill part of the period, or none of it', () => {
    const by = (b: 'invoices' | 'subscription', t?: string) => new Map([['a', { ...time(false, t), by: b, holds: () => false }]]);
    expect(short({ billedTime: by('invoices') })).toMatchInlineSnapshot(`
      [
        [
          "unexplained_difference",
          "investigate",
          "total",
          "other_period_invoice",
          "The provider counted 4 units less than the ledger for a, and the invoices charge them for part of the period only (2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z): usage from the rest of it may not be billable, so this may be no loss",
          "4",
        ],
      ]
    `);
    expect(short({ billedTime: by('subscription', 'none of it'), eventLevel: true })).toMatchInlineSnapshot(`
      [
        [
          "unexplained_difference",
          "investigate",
          "total",
          "other_period_invoice",
          "The provider counted 4 units less than the ledger for a, beyond what the event-by-event findings explain, and their subscription is billed for none of the period: usage from the rest of it may not be billable, so this may be no loss",
          "4",
        ],
      ]
    `);
    expect(short({ billedTime: new Map([['a', { ...time(true), by: 'invoices' as const, holds: () => true }]]) }).map((d) => d[3])).toEqual(['provider_shortfall']);
  });
  it('an invoice whose usage is not this period\'s alone', () => {
    expect(short(invoiced({ invoicedOutside: new Set(['a']) }))).toMatchInlineSnapshot(`
      [
        [
          "unexplained_difference",
          "investigate",
          "total",
          "other_period_invoice",
          "The invoice bills 4 units less than the ledger for a, and its usage is not this period's alone: the two cannot be compared",
          "4",
        ],
      ]
    `);
  });
});

describe('compareTotals: findings that pass one by one, and not all together', () => {
  const resend = () => draft({ category: 'duplicate_usage', cause: 'resent_after_window', key: 'e1:same-id', units: new D(-4), proven: true });
  const low = (units: number) => draft({ category: 'quantity_mismatch', cause: 'wrong_quantity', key: 'w1', units: new D(units), proven: true });
  const all = (beyond: Draft[], wrong: Draft[], over: Partial<Layers>, input: Partial<AssuranceInput> = {}) => {
    const ctx = createContext(base({ providerSource: 'stripe', invoicesSource: 'invoices.json', ...input }));
    ctx.drafts.push(...beyond, ...wrong);
    const explained = m({ a: [...beyond, ...wrong].reduce((t, d) => t + d.units!.toNumber(), 0) });
    compareTotals(ctx, layers({ ledger: m({ a: 10 }), explained, eventLevel: true, modelExcess: new Map([['a', beyond]]), sentWrong: new Map([['a', wrong]]), ...over }));
    return ctx.drafts.map((d) => [d.cause, decided(d).confidence, ...d.evidence.slice(-1).map((e) => `${e.kind} ${e.ref}: ${e.detail}`)]);
  };
  it('a repeat and a send too low that cancel out, under a count that shows neither', () => {
    expect(all([resend()], [low(4)], { billed: m({ a: 10 }) })).toMatchInlineSnapshot(`
      [
        [
          "resent_after_window",
          "potential",
          "provider_total stripe: the provider counted 10 for a, exactly what the ledger holds: this finding and others for this customer cancel out, or none of them stands",
        ],
        [
          "wrong_quantity",
          "potential",
          "provider_total stripe: the provider counted 10 for a, exactly what the ledger holds: this finding and others for a cancel out, or none of them stands",
        ],
      ]
    `);
    expect(all([resend()], [low(4)], { billed: m({ a: 10 }) }, { providerSource: undefined })).toMatchInlineSnapshot(`
      [
        [
          "resent_after_window",
          "potential",
          "provider_total provider: the provider counted 10 for a, exactly what the ledger holds: this finding and others for this customer cancel out, or none of them stands",
        ],
        [
          "wrong_quantity",
          "potential",
          "provider_total provider: the provider counted 10 for a, exactly what the ledger holds: this finding and others for a cancel out, or none of them stands",
        ],
      ]
    `);
  });
  it('against an invoice read beside the send log: what it bills shows them, or not', () => {
    const beside = (q: number) => ({ billedSource: 'model' as const, billed: m({ a: 6 }), invoicedUsage: m({ a: q }), invoicedUsageExact: new Set(['a']), invoicesFor: new Map([['a', [invoice]]]) as Layers['invoicesFor'] });
    expect(all([], [low(4)], beside(8))).toMatchInlineSnapshot(`
      [
        [
          "wrong_quantity",
          "potential",
          "invoice invoices.json: the invoice bills 8 for a, 2 units less than the ledger holds, which does not show the 4 units of these findings on its own",
        ],
      ]
    `);
    expect(all([], [low(4)], beside(10), { invoicesSource: undefined })).toMatchInlineSnapshot(`
      [
        [
          "wrong_quantity",
          "potential",
          "invoice invoice: the invoice bills 10 for a, exactly what the ledger holds: this finding and others for this customer cancel out, or none of them stands",
        ],
      ]
    `);
    expect(all([], [low(4)], beside(6))).toMatchInlineSnapshot(`
      [
        [
          "wrong_quantity",
          "confirmed",
        ],
      ]
    `);
    expect(all([resend()], [], beside(12))).toMatchInlineSnapshot(`
      [
        [
          "resent_after_window",
          "potential",
          "invoice invoices.json: the invoice bills 12 for a, 2 units more than the ledger holds, which does not show the 4 units of these findings on its own",
        ],
        [
          "unexplained",
          "investigate",
          "model events: what was billed is 4 units below the ledger, and the event-by-event findings explain 4 units the other way (billed beyond the ledger)",
        ],
      ]
    `);
  });
  it('beside invoices still to come, or one for part of the period, the invoice is not what shows them', () => {
    const beside = (q: number, over: Partial<Layers> = {}) => ({ billedSource: 'model' as const, billed: m({ a: 10 }), invoicedUsage: m({ a: q }), invoicedUsageExact: new Set(['a']), invoicesFor: new Map([['a', [invoice]]]) as Layers['invoicesFor'], ...over });
    expect(all([], [low(4)], beside(8, { awaiting: () => 'open' }))).toMatchInlineSnapshot(`
      [
        [
          "wrong_quantity",
          "confirmed",
        ],
        [
          "unexplained",
          "investigate",
          "model events: what was billed is what the ledger holds, and the event-by-event findings explain 4 units missing",
        ],
      ]
    `);
    expect(all([], [low(4)], beside(8))).toMatchInlineSnapshot(`
      [
        [
          "wrong_quantity",
          "potential",
          "invoice invoices.json: the invoice bills 8 for a, 2 units less than the ledger holds, which does not show the 4 units of these findings on its own",
        ],
        [
          "unexplained",
          "investigate",
          "model events: what was billed is what the ledger holds, and the event-by-event findings explain 4 units missing",
        ],
      ]
    `);
    const part = new Map([['a', { time: '2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z', holdsUsage: false }]]);
    expect(all([], [low(4)], beside(10, { billed: m({ a: 6 }), partBilled: part }))).toMatchInlineSnapshot(`
      [
        [
          "wrong_quantity",
          "potential",
          "invoice invoices.json: the invoice bills 10 for a, exactly what the ledger holds: this finding and others for this customer cancel out, or none of them stands",
        ],
      ]
    `);
  });
  it('a send made wrong that the count shows put right, unless a finding the count does not settle is open beside it', () => {
    const dropped = draft({ cause: 'dropped', key: 'd1', units: new D(3) });
    expect(all([], [low(4)], { billed: m({ a: 10 }) }, {})).toMatchInlineSnapshot(`[]`);
    expect(all([], [low(4)], { billed: m({ a: 10 }), modelDropped: new Map([['a', [dropped]]]) })).toMatchInlineSnapshot(`
      [
        [
          "wrong_quantity",
          "potential",
          "provider_total stripe: the provider counted 10 for a, exactly what the ledger holds: this finding and others for a cancel out, or none of them stands",
        ],
      ]
    `);
  });
});

describe('ratioOfRecords and usualUnit: whether the two sides count the same thing', () => {
  const ratios = (recorded: Record<string, number>, counted: Record<string, number>) => {
    const r = ratioOfRecords(m(recorded), m(counted), new Map(), new D(0), () => false);
    return { common: r.common && { ratio: r.common.ratio.toString(), customers: [...r.common.customers], compared: r.common.compared }, unclear: Object.fromEntries(r.unclear) };
  };
  it('most customers at one ratio: that ratio, and nothing unclear beside it', () => {
    expect(ratios({ a: 10, b: 20, c: 30, d: 40, e: 50 }, { a: 20, b: 40, c: 60, d: 80, e: 100 })).toEqual({ common: { ratio: '2', customers: ['a', 'b', 'c', 'd', 'e'], compared: 5 }, unclear: {} });
  });
  it('every customer at a ratio of their own: no common one, and none is counted at what the records hold', () => {
    expect(ratios({ a: 10, b: 10, c: 10, d: 10, e: 10 }, { a: 20, b: 30, c: 50, d: 70, e: 110 })).toMatchInlineSnapshot(`
      {
        "common": null,
        "unclear": {
          "a": "none of the 5 customers compared was counted at what your records hold: a unit, a multiplier or a filter on one side does that, and so do 5 separate losses",
          "b": "none of the 5 customers compared was counted at what your records hold: a unit, a multiplier or a filter on one side does that, and so do 5 separate losses",
          "c": "none of the 5 customers compared was counted at what your records hold: a unit, a multiplier or a filter on one side does that, and so do 5 separate losses",
          "d": "none of the 5 customers compared was counted at what your records hold: a unit, a multiplier or a filter on one side does that, and so do 5 separate losses",
          "e": "none of the 5 customers compared was counted at what your records hold: a unit, a multiplier or a filter on one side does that, and so do 5 separate losses",
        },
      }
    `);
  });
  it('one customer, counted at less than half of their records: it may be another unit', () => {
    expect(ratios({ a: 100 }, { a: 40 })).toMatchInlineSnapshot(`
      {
        "common": null,
        "unclear": {
          "a": "a was counted at 0.4 times what your records hold, and no customer's count is close enough to their records to show that the two sides count the same thing: tokens against thousands, or seconds against minutes, look like this too",
        },
      }
    `);
    expect(ratios({ a: 100 }, { a: 60 })).toEqual({ common: null, unclear: {} });
  });
  it('usualUnit: one quantity is the other in thousands, minutes or bytes, rounded or not', () => {
    const is = (a: number, b: number) => usualUnit(new D(a), new D(b));
    expect([is(60500, 60.5), is(60.5, 60500), is(60500, 60), is(60500, 61), is(60500, 62)]).toEqual([true, true, true, true, false]);
    expect([is(5, 0), is(0.6, 0.5), is(120, 60), is(7200, 2)]).toEqual([false, false, false, true]);
  });
});

describe('compareTotals: when the two sides may not count the same thing, findings in units are not priced', () => {
  const findings = () => [
    draft({ key: 'u', units: new D(2), proven: true }),
    draft({ key: 'priced', units: new D(2), amountMinor: 200 }),
    draft({ key: 'money', units: new D(2), measure: 'amount_minor' }),
    draft({ key: 'unit', cause: 'systematic_difference', units: new D(2) }),
    draft({ key: 'none', units: undefined }),
    draft({ key: 'b', customer: 'b', units: new D(2), proven: true }),
  ];
  const judge = (over: Partial<Layers>) => {
    const ctx = createContext(base({ providerSource: 'stripe' }));
    ctx.drafts.push(...findings());
    compareTotals(ctx, layers({ ledger: m({ a: 10, b: 10 }), billed: m({ a: 10, b: 10 }), ...over }));
    return ctx.drafts.map((d) => [d.customer, d.key, decided(d).confidence, d.method ?? null, ...d.evidence.map((e) => `${e.ref}: ${e.detail}`)]);
  };
  const common = { ratio: new D(2), customers: new Set(['a', 'b', 'c']), ratios: new Map([['a', new D(2)]]), compared: 3 };
  it('most customers counted at one ratio: every finding in units is not priced, except for a customer settled against their invoice', () => {
    const settled = new Map([['b', { by: 'records' as const, recorded: new D(10), counted: new D(20), invoiced: new D(10), events: [] }]]);
    expect(judge({ ratios: { common, unclear: new Map() }, settled })).toMatchInlineSnapshot(`
      [
        [
          "a",
          "u",
          "investigate",
          "Not priced: 3 of the 3 customers compared were counted at 2 times what your records hold, so the two sides may not count the same thing. What these units are worth is not known until both sides count the same thing.",
          "all customers: to investigate, and not priced: 3 of the 3 customers compared were counted at 2 times what your records hold, so the two sides may not count the same thing",
        ],
        [
          "a",
          "priced",
          "potential",
          null,
        ],
        [
          "a",
          "money",
          "potential",
          null,
        ],
        [
          "a",
          "unit",
          "potential",
          null,
        ],
        [
          "a",
          "none",
          "potential",
          null,
        ],
        [
          "b",
          "b",
          "confirmed",
          null,
        ],
      ]
    `);
    expect(judge({ ratios: { common, unclear: new Map() }, billedSource: 'invoice' }).find((x) => x[1] === 'u')![3]).toMatchInlineSnapshot(`"Not priced: 3 of the 3 customers compared were invoiced for 2 times what your records hold, so the two sides may not count the same thing. What these units are worth is not known until both sides count the same thing."`);
  });
  it('the events at one ratio, or too few to show one: the same, or potential, except for customers whose events were sent as recorded', () => {
    expect(judge({ unitsDiffer: { common: true, why: 'most events were sent at 1000 times their quantity', same: new Set(['b']) } })).toMatchInlineSnapshot(`
      [
        [
          "a",
          "u",
          "investigate",
          "Not priced: most events were sent at 1000 times their quantity. What these units are worth is not known until both sides count the same thing.",
          "all events: to investigate, and not priced: most events were sent at 1000 times their quantity",
        ],
        [
          "a",
          "priced",
          "potential",
          null,
        ],
        [
          "a",
          "money",
          "potential",
          null,
        ],
        [
          "a",
          "unit",
          "potential",
          null,
        ],
        [
          "a",
          "none",
          "potential",
          null,
        ],
        [
          "b",
          "b",
          "confirmed",
          null,
        ],
      ]
    `);
    expect(judge({ unitsDiffer: { common: false, why: 'the 2 events compared were sent at 1000 times their quantity', same: new Set() } })).toMatchInlineSnapshot(`
      [
        [
          "a",
          "u",
          "potential",
          null,
          "all events: potential, not confirmed: the 2 events compared were sent at 1000 times their quantity",
        ],
        [
          "a",
          "priced",
          "potential",
          null,
        ],
        [
          "a",
          "money",
          "potential",
          null,
        ],
        [
          "a",
          "unit",
          "potential",
          null,
        ],
        [
          "a",
          "none",
          "potential",
          null,
        ],
        [
          "b",
          "b",
          "potential",
          null,
          "all events: potential, not confirmed: the 2 events compared were sent at 1000 times their quantity",
        ],
      ]
    `);
  });
});
