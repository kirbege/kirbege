/**
 * What is known of a customer (engine/facts.ts), one fact at a time. In a whole run an earlier step often leaves the
 * same doubtful case unclaimed already; each fact has to hold on its own, for the case that step does not see.
 */
import { describe, expect, it } from 'vitest';
import type { PricingModel } from '@kirbege/pricing-engine';
import { D } from '../src/engine/context.js';
import { factsOf, type FactLayers } from '../src/engine/facts.js';
import { COUNT_ONLY, FACTS, type AppUsageRecord, type AssuranceInput, type Fact, type NormalizedInvoice, type NormalizedInvoiceLine, type Proof } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const rec = (customer: string): AppUsageRecord => ({ customer, quantity: '100', timestamp: '2026-01-10T00:00:00Z' });
const usageLine: NormalizedInvoiceLine = { id: 'u', kind: 'usage', quantity: '100', amountMinor: 1000 };
const inv = (over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: 'in_a', customer: 'a', period, currency: 'usd', status: 'paid', totalMinor: 1000, lines: [usageLine], ...over });
const m = (o: Record<string, number>) => new Map(Object.entries(o).map(([k, v]) => [k, new D(v)]));
const says: AssuranceInput['says'] = {
  usage: { tried: true, subscriptions: 'the count does not say', ...COUNT_ONLY },
  invoices: { tried: true, subscriptions: 'they do not say', givenBack: true, discounts: true, credit: true },
};

interface Over { input?: Partial<AssuranceInput>; layers?: Partial<Omit<FactLayers, 'inv'>>; inv?: Record<string, unknown>; invoices?: NormalizedInvoice[]; aggregation?: 'sum' | 'count'; proof?: Proof; customer?: string; times?: number[]; model?: PricingModel }
/** Everything is known of `a`, but for what `o` takes away. Gives what is not, with why. */
function unknown(o: Over = {}): Partial<Record<Fact, string>> {
  const invoices = o.invoices ?? [inv()];
  const layers = {
    ledger: m({ a: 100 }), billedSource: 'provider', billed: m({ a: 100 }), unread: new Map(), undated: new Set(), sentAsRecorded: new Set(), unclear: new Map(), ...o.layers,
    inv: { invoicesFor: new Map([['a', invoices]]), invoicedUsage: new Map(), awaiting: () => null, billedTime: new Map(), held: new Map(), unplaced: new Map(), unsure: new Map(), elsewhere: new Map(), ...o.inv },
  } as unknown as FactLayers;
  const ctx = { input: { usage: [rec('a')], says, ...o.input }, aggregation: o.aggregation ?? 'sum', tol: new D(0), currency: 'usd', toMajor: (x: number) => (x / 100).toFixed(2), planFor: () => ({ name: 'p', model: o.model ?? { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }) };
  const facts = factsOf(ctx as never, layers)({ customer: o.customer ?? 'a', proof: o.proof ?? 'usage_under', ...(o.times ? { times: o.times } : {}) } as never);
  return Object.fromEntries(FACTS.flatMap((f) => (facts[f] === null ? [] : [[f, facts[f]]])));
}
const of = (o: Over) => Object.keys(unknown(o));

describe('what is known of a customer', () => {
  it('all of it, where every source looked and found nothing', () => { expect(unknown()).toEqual({}); });

  it('customer: named on both sides, or by a map', () => {
    expect(of({ layers: { billed: m({}) }, inv: { invoicesFor: new Map(), invoicedUsage: m({ z: 1 }) }, invoices: [] })).toContain('customer');
    expect(of({ layers: { billed: m({}) }, inv: { invoicesFor: new Map() }, input: { customersMapped: true } })).not.toContain('customer');
    expect(unknown({ layers: { billed: m({ a: 100, b: 5 }) }, customer: 'b' }).customer).toMatch(/your records have no row for them/);
    expect(of({ layers: { billed: m({ a: 100, b: 5 }) }, customer: 'b', input: { customersMapped: true } })).not.toContain('customer');
    for (const named of [{ customersSent: ['a'] }, { submitted: [{ customer: 'a' }] }]) expect(of({ layers: { billed: m({}) }, inv: { invoicesFor: new Map() }, input: named as never })).not.toContain('customer');
  });

  it('unit: one total that agrees, one event sent as recorded, or a count of events', () => {
    const differ = { billed: m({ a: 90 }) };
    expect(of({ layers: differ })).toEqual(['unit']);
    expect(of({ layers: differ, aggregation: 'count' })).toEqual([]);
    expect(of({ layers: { ...differ, sentAsRecorded: new Set(['z']) } })).toEqual([]);
    expect(of({ layers: differ, input: { unitShown: true } })).toEqual([]);
    // An invoice for the quantity of the records says nothing of a count beside it, and everything where there is none.
    expect(of({ layers: differ, inv: { invoicedUsage: m({ a: 100 }) } })).toEqual(['unit']);
    expect(of({ layers: { billedSource: null, billed: m({}) }, inv: { invoicedUsage: m({ a: 100 }) } })).not.toContain('unit');
    // Kirbege's own prediction from the send log is no other side.
    expect(of({ layers: { billedSource: 'model' } })).toEqual(['unit']);
    // Two totals of 0 are the same in any unit, and records with no time may be another month's.
    expect(of({ layers: { ledger: m({ a: 100, z: 0 }), billed: m({ a: 90, z: 0 }) } })).toEqual(['unit']);
    expect(of({ layers: { ledger: m({ a: 100, z: 50 }), billed: m({ a: 90, z: 50 }), undated: new Set(['z']) } })).toEqual(['unit']);
    expect(of({ layers: { ledger: m({ a: 100, z: 50 }), billed: m({ a: 90, z: 50 }) } })).toEqual([]);
  });

  it('reader and pricing: a source that says it was never run for real, none that says anything, a part of a split run', () => {
    expect(unknown({ input: { says: { usage: { ...says!.usage!, tried: 'never run' }, invoices: says!.invoices! } } })).toEqual({ reader: 'never run' });
    expect(unknown({ input: { says: { usage: says!.usage!, invoices: { ...says!.invoices!, tried: 'never run' } } } })).toEqual({ reader: 'never run' });
    expect(of({ input: { says: undefined } as never })).toContain('reader');
    expect(of({ layers: { split: true } })).toEqual(['pricing']);
    expect(of({ layers: { split: true }, input: { pricingShown: true } })).toEqual([]);
  });

  it('pricing: not where an invoice of theirs is in another currency than the plan', () => {
    expect(unknown({ invoices: [inv(), { ...inv(), id: 'in_eur', currency: 'eur' }] })).toEqual({ pricing: 'their invoice in_eur is in EUR, and the plan in USD' });
  });

  it('time: no record without one', () => { expect(of({ layers: { undated: new Set(['a']), sentAsRecorded: new Set(['a']) } })).toEqual(['time']); });

  it('subscribed: a usage line, or a source that says when; for a part of the time, an event is judged by its own', () => {
    const fee = { invoices: [inv({ lines: [{ id: 'f', kind: 'base_fee', amountMinor: 500 }] })], proof: 'price_under' as const };
    expect(unknown(fee).subscribed).toBe('they do not say');
    expect(of({ ...fee, input: { says: { usage: { ...says!.usage!, subscriptions: true }, invoices: says!.invoices! } } })).not.toContain('subscribed');
    const part = { inv: { billedTime: new Map([['a', { time: '2026-01-01 to 2026-01-15', holdsUsage: false }]]) } };
    expect(unknown({ ...fee, ...part }).subscribed).toBe('they were billed for 2026-01-01 to 2026-01-15');
    expect(of({ ...fee, ...part, times: [1] })).not.toContain('subscribed');
    expect(of({ ...fee, inv: { billedTime: new Map([['a', { time: 'x', holdsUsage: true }]]) } })).not.toContain('subscribed');
  });

  it('counted: read in full, and not in doubt; against an invoice, with nothing left out of that', () => {
    expect(unknown({ layers: { unread: new Map([['a', 'the count was cut short']]) } })).toEqual({ counted: 'the count was cut short' });
    expect(unknown({ layers: { unclear: new Map([['a', 'most customers differ alike']]) } })).toEqual({ counted: 'most customers differ alike' });
    const open = { inv: { unsure: new Map([['a', 'a line has no quantity']]) } };
    expect(unknown({ ...open, layers: { billedSource: 'invoice' } })).toEqual({ counted: 'a line has no quantity', invoiced: 'a line has no quantity' });
    expect(unknown(open)).toEqual({ invoiced: 'a line has no quantity' });
  });

  it('elsewhere, invoiced, charged: a line that may hold the usage, an invoice held back, none at all', () => {
    expect(unknown({ inv: { elsewhere: new Map([['a', 'on in_2']]) } })).toEqual({ elsewhere: 'on in_2' });
    expect(unknown({ inv: { held: new Map([['a', 'in_2 was not compared']]) } })).toEqual({ invoiced: 'in_2 was not compared' });
    expect(unknown({ inv: { unplaced: new Map([['a', 'in_2/l1']]) } })).toEqual({ invoiced: 'usage on line in_2/l1 is matched to no plan' });
    const charged = (invoices: NormalizedInvoice[], layer = {}) => unknown({ invoices, inv: { ...layer }, proof: 'usage_over' }).charged;
    expect(charged([inv({ lines: [] })])).toBe('their invoice has no usage line');
    expect(charged([])).toBe('no invoice of theirs was read');
    expect(charged([], { awaiting: () => 'open' })).toBe('the invoice for their usage is not made yet');
    expect(charged([], { held: new Map([['a', 'in_2 was not compared']]) })).toBe('in_2 was not compared');
  });

  it('final: issued, and all of them', () => {
    expect(unknown({ invoices: [inv(), inv({ id: 'in_2', status: 'DRAFT' })] })).toEqual({ final: 'an invoice is still a draft' });
    // Pending (Chargebee) can still change too.
    expect(unknown({ invoices: [inv(), inv({ id: 'in_2', status: 'pending' })] })).toEqual({ final: 'an invoice is still pending' });
    expect(unknown({ inv: { awaiting: () => 'open' } })).toEqual({ final: 'the period\'s invoices are not all made' });
    expect(unknown({ invoices: [] }).final).toBe('no invoice of theirs was read');
  });

  it('plan: which one prices them', () => { expect(unknown({ input: { priceUnknown: { a: 'two plans fit' } } })).toEqual({ plan: 'two plans fit' }); });

  it('discount and credit: none on an invoice that would show it', () => {
    const line = (kind: NormalizedInvoiceLine['kind'], amountMinor: number) => ({ invoices: [inv({ lines: [usageLine, { id: 'x', kind, amountMinor }] })] });
    expect(unknown(line('discount', -250))).toEqual({ discount: '2.50 was taken off their invoices' });
    expect(unknown(line('other', -250))).toEqual({ discount: '2.50 was taken off their invoices' });
    expect(unknown(line('other', 250))).toEqual({});
    expect(unknown(line('credit', -250))).toEqual({ credit: 'prepaid credit of 2.50 paid for their invoices' });
    expect(unknown({ invoices: [inv(), inv({ id: 'in_2', creditUnknown: 'credit notes paid for part of it' })] })).toEqual({ credit: 'credit notes paid for part of it' });
    const only = (kind: NormalizedInvoiceLine['kind'], amountMinor: number, proof: Proof) => of({ invoices: [inv({ lines: [{ id: 'x', kind, amountMinor, ...(kind === 'usage' ? { quantity: '100' } : {}) }] })], proof });
    expect(only('usage', 0, 'usage_under')).toEqual(['discount', 'credit']);
    expect(only('base_fee', 500, 'quantity_under')).toEqual(['subscribed', 'charged', 'discount', 'credit']);
    expect(only('base_fee', 500, 'price_under')).toEqual(['subscribed', 'charged']);
    // A source of the count that looked for itself vouches for what no invoice shows.
    expect(of({ invoices: [inv({ lines: [{ ...usageLine, amountMinor: 0 }] })], input: { says: { usage: { ...says!.usage!, discounts: true, credit: true }, invoices: says!.invoices! } } })).toEqual([]);
  });

  it('given back: credit notes read on each of their invoices, or by the reader of them all', () => {
    const files = { input: { says: { usage: says!.usage!, invoices: { ...says!.invoices!, givenBack: 'the file does not say' } } } };
    expect(unknown({ invoices: [inv({ creditNotesMinor: 300 })] })).toEqual({ given_back: '3.00 was credited or refunded since' });
    expect(unknown({ invoices: [inv({ creditNotesUnread: true })] })).toEqual({ given_back: 'credit notes and refunds on their invoices were not read' });
    expect(unknown({ ...files, invoices: [inv({ creditNotesMinor: 0 })] })).toEqual({});
    expect(unknown({ ...files, invoices: [inv({ creditNotesMinor: 0 }), inv({ id: 'in_2' })] })).toEqual({ given_back: 'the file does not say' });
    // Before there is an invoice, nothing was charged and there is nothing to give back.
    expect(of({ ...files, invoices: [], inv: { awaiting: () => 'open' } })).not.toContain('given_back');
    expect(of({ ...files, invoices: [] })).toContain('given_back');
  });
});

describe('why a fact is not known, in the words of the report', () => {
  const differ = { billed: m({ a: 90 }) };
  const noTotals = "no customer's two totals agree, and no event was sent with the quantity recorded";

  it('customer: in the records only, or on the provider side only', () => {
    expect(unknown({ layers: { billed: m({}) }, inv: { invoicesFor: new Map() } }).customer).toBe("nothing on the provider's side names them, and no customer map was given");
    expect(unknown({ layers: { billed: m({ a: 100, b: 5 }) }, customer: 'b' }).customer).toBe('your records have no row for them, and no customer map was given');
  });

  it('unit of the count: no totals that agree, on the meter that counts them; or what the run was told', () => {
    expect(unknown({ layers: differ }).unit).toBe(noTotals);
    expect(unknown({ layers: differ, input: { countedBy: { a: 'm1' } } }).unit).toBe("no customer's two totals agree on the meter that counts them, and no event was sent with the quantity recorded");
    expect(unknown({ input: { unitUnknown: { a: 'the count may be in thousands' } } }).unit).toBe('the count may be in thousands');
    // Totals that agree on another meter say nothing of this one's unit.
    const two = { ledger: m({ a: 100, z: 50 }), billed: m({ a: 90, z: 50 }) };
    expect(unknown({ layers: two, input: { countedBy: { a: 'm1', z: 'm2' } } }).unit).toBe("no customer's two totals agree on the meter that counts them, and no event was sent with the quantity recorded");
    expect(of({ layers: two, input: { countedBy: { a: 'm1', z: 'm1' } } })).not.toContain('unit');
  });

  it("unit of the invoice: one that bills the records' quantity, the count's, or the plan's price for its own", () => {
    const price = (o: Over) => unknown({ proof: 'price_under', ...o }).unit;
    const own = "no invoice bills the quantity of the records or of the count, or charges the plan's price for its own";
    expect(price({ inv: { invoicedUsage: m({ a: 100 }) } })).toBeUndefined();
    expect(price({ inv: { invoicedUsage: m({ a: 40 }) } })).toBe(own);
    // 100 units at 0.10 are the 10.00 charged, where 200 would be more and 50 less.
    expect(price({ layers: { ledger: m({ a: 120 }), billed: m({ a: 120 }) }, inv: { invoicedUsage: m({ a: 100 }) } })).toBeUndefined();
    expect(price({ layers: { ledger: m({ a: 120 }), billed: m({ a: 120 }) }, inv: { invoicedUsage: m({ a: 100 }) }, invoices: [inv({ lines: [{ ...usageLine, amountMinor: 900 }] })] })).toBe(own);
    // The count's quantity, where the count is in the records' unit.
    expect(price({ layers: { ledger: m({ a: 120, z: 50 }), billed: m({ a: 100, z: 50 }) }, inv: { invoicedUsage: m({ a: 100 }) }, invoices: [inv({ lines: [{ ...usageLine, amountMinor: 900 }] })] })).toBeUndefined();
    expect(price({ inv: { invoicedUsage: m({ a: 40 }) }, input: { unitShown: true } })).toBeUndefined();
    // Nothing billed is nothing in any unit: what matters is the count's.
    expect(price({ inv: { invoicedUsage: m({ a: 0 }) } })).toBeUndefined();
    expect(price({ layers: differ, inv: { invoicedUsage: m({ a: 0 }) } })).toBe(noTotals);
    expect(price({ layers: differ, inv: { invoicedUsage: m({ a: 40 }) } })).toBe(noTotals);
  });

  it('unit of both: the invoice, then the count against the records', () => {
    expect(unknown({ proof: 'quantity_under', layers: differ, inv: { invoicedUsage: m({ a: 100 }) } }).unit).toBe(noTotals);
    expect(of({ proof: 'quantity_under', layers: { ledger: m({ a: 100, z: 50 }), billed: m({ a: 90, z: 50 }) }, inv: { invoicedUsage: m({ a: 90 }) } })).not.toContain('unit');
  });

  it('time', () => {
    expect(unknown({ layers: { undated: new Set(['a']) } }).time).toBe("some of their records have no time, and may be another period's");
  });

  it('what no source says: the first one that does, the invoices before the count', () => {
    const fee = [inv({ lines: [{ id: 'f', kind: 'base_fee', amountMinor: 500 }] })];
    const none = { usage: undefined, invoices: undefined } as unknown as AssuranceInput['says'];
    expect(unknown({ invoices: fee, input: { says: none } })).toMatchObject({
      subscribed: "nothing read says when their subscription was billed: a free trial, or a time before it began or after it ended, is nobody's to pay",
      discount: 'discounts were not read', credit: 'whether prepaid credit paid for usage was not read', given_back: 'credit notes and refunds were not read',
    });
    expect(unknown({ invoices: fee, input: { says: { usage: says!.usage! } } })).toMatchObject({ subscribed: 'the count does not say', discount: 'no invoices were read', credit: 'no invoices were read', given_back: 'no invoices were read' });
  });

  it('discount and credit: none on an invoice that would show it, an agreed discount, credit they hold', () => {
    const none = (proof: Proof, lines: NormalizedInvoiceLine[]) => unknown({ proof, invoices: [inv({ lines })] });
    expect(none('usage_under', [{ ...usageLine, amountMinor: 0 }])).toMatchObject({ discount: 'no invoice read charges them for usage, which would show it', credit: 'no invoice read charges them for usage, which would show it' });
    expect(none('price_under', [{ ...usageLine, amountMinor: 0 }])).toMatchObject({ discount: 'no invoice read charges them for anything, which would show it', credit: 'no invoice read charges them for anything, which would show it' });
    expect(none('price_over', [{ id: 'f', kind: 'base_fee', amountMinor: 500 }])).not.toHaveProperty('discount');
    expect(unknown({ input: { customerTerms: { a: { discountPercent: '10' } } } })).toEqual({ discount: 'a discount of 10% is agreed with them' });
    expect(unknown({ input: { customerTerms: { a: { discountPercent: '0' } } } })).toEqual({});
    expect(unknown({ input: { customerTerms: { a: { discountPercent: '10' } } }, invoices: [inv({ lines: [usageLine, { id: 'd', kind: 'discount', amountMinor: -100 }] })] })).toEqual({ discount: '1.00 was taken off their invoices' });
    expect(unknown({ input: { creditBalances: { a: { balance: '5.00' } } } })).toEqual({ credit: 'they hold 5.00 of prepaid credit, which may pay for it' });
    expect(unknown({ input: { creditBalances: { a: { balance: '0' } } } })).toEqual({});
  });

  it('given back: refunded on their payments, or refunds not read', () => {
    expect(unknown({ invoices: [inv({ refundedMinor: 250 })] })).toEqual({ given_back: '2.50 was refunded on their payments since' });
    expect(unknown({ invoices: [inv({ creditNotesMinor: 100, refundedMinor: 250 })] })).toEqual({ given_back: '1.00 was credited or refunded since' });
    expect(unknown({ invoices: [inv({ refundsUnread: 'refunds of in_a were not read' }), inv({ id: 'in_2', creditNotesUnread: true })] })).toEqual({ given_back: 'refunds of in_a were not read' });
  });

  it('reader and pricing', () => {
    expect(unknown({ input: { says: undefined } as never }).reader).toBe("nothing says what read the provider's data");
    expect(unknown({ layers: { split: true } })).toEqual({ pricing: 'the run is split by a property or at a price change, and what is found in a part is not confirmed' });
    const volume = (tiers: { upTo: string; unitPrice: string }[]): PricingModel => ({ currency: 'usd', usage: { type: 'volume', tiers } });
    expect(unknown({ model: volume([{ upTo: '100', unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }]) })).toEqual({ pricing: 'the plan prices by volume: more units can cost less' });
    expect(unknown({ model: volume([{ upTo: 'inf', unitPrice: '0.10' }]) })).toEqual({});
    expect(unknown({ model: volume([{ upTo: '100', unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }]), input: { pricingShown: true } })).toEqual({});
  });
});
