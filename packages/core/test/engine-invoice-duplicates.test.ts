/**
 * Layer 4, two things about adding and matching invoices (engine/invoices.ts):
 *   - which invoices are duplicates of each other, and which only look alike (other products, other subscriptions);
 *   - sums of invoice amounts: exact, signed, or refused when no number can hold them.
 */
import { describe, expect, it } from 'vitest';
import { createContext, D, type Draft } from '../src/engine/context.js';
import { checkInvoices, collectInvoices } from '../src/engine/invoices.js';
import { parseInvoices, reconcileRevenue, type AssuranceInput, type NormalizedInvoice, type NormalizedInvoiceLine } from '../src/assurance.js';
import { MinorUnitRangeError } from '../src/minor.js';
import type { Decimal } from 'decimal.js';

const MAX = Number.MAX_SAFE_INTEGER;
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const perUnit = { name: 'pu', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const base = (over: Partial<AssuranceInput> = {}): AssuranceInput => ({ period, plan: perUnit, aggregation: 'sum', usage: [], detectedAt: '2026-02-05T00:00:00Z', ...over });
const line = (over: Partial<NormalizedInvoiceLine> = {}): NormalizedInvoiceLine => ({ id: 'il_1', kind: 'usage', quantity: '10', amountMinor: 100, ...over });
const inv = (over: Partial<NormalizedInvoice>): NormalizedInvoice => ({ id: 'in_1', customer: 'a', period, currency: 'usd', status: 'paid', lines: [line()], totalMinor: 0, source: 'test', ...over });
const m = (o: Record<string, number | string>) => new Map(Object.entries(o).map(([k, v]) => [k, new D(v)] as [string, Decimal]));

function check(invoices: NormalizedInvoice[], o: { ledger?: Record<string, number | string>; billed?: Record<string, number | string>; plan?: AssuranceInput['plan'] } = {}) {
  const ctx = createContext(base({ invoices, ...(o.plan ? { plan: o.plan } : {}) }));
  const layer = collectInvoices(ctx, 'provider');
  const customers = [...new Set([...Object.keys(o.ledger ?? {}), ...layer.invoicesFor.keys()])].sort();
  const { invoiceTotals: totals } = checkInvoices(ctx, customers, m(o.ledger ?? {}), 'provider', m(o.billed ?? o.ledger ?? {}), layer);
  const dups = ctx.drafts.filter((d: Draft) => d.category === 'duplicate_invoice');
  return { ctx, layer, totals, dups, kept: (c = 'a') => (layer.invoicesFor.get(c) ?? []).map((i) => i.id) };
}

describe('duplicate invoices', () => {
  it('the same invoice twice is one charge and one potential duplicate, matched on its references', () => {
    const one = (id: string) => inv({ id, subscription: 'sub_1', lines: [line({ id: `${id}_l`, priceRef: 'price_api' })] });
    const r = check([one('in_1'), one('in_2')], { ledger: { a: 10 } });
    expect(r.kept()).toEqual(['in_1']);
    expect(r.dups).toHaveLength(1);
    expect(r.dups[0]).toMatchObject({ key: 'duplicate:in_2', confidence: 'potential', amountMinor: -100, expected: '0', actual: '100' });
    expect(r.dups[0]!.method).toContain('matched on subscription, prices, quantities, amounts and periods');
    expect(r.ctx.warnings).toEqual([]);
    // Counted once: the customer's invoiced total is one invoice, and no quantity finding doubles the money.
    expect(r.totals.get('a')).toBe(100);
    expect(r.ctx.drafts.filter((d) => d.category !== 'duplicate_invoice')).toEqual([]);
  });

  it('identical-looking charges for different products are separate charges: both stay, neither is a duplicate', () => {
    const r = check([
      inv({ id: 'in_api', lines: [line({ id: 'l1', priceRef: 'price_api' })] }),
      inv({ id: 'in_storage', lines: [line({ id: 'l2', priceRef: 'price_storage' })] }),
    ], { ledger: { a: 20 } });
    expect(r.kept()).toEqual(['in_api', 'in_storage']);
    expect(r.dups).toEqual([]);
    expect(r.totals.get('a')).toBe(200);
    expect(r.ctx.drafts).toEqual([]); // 20 units recorded, 20 invoiced: nothing to report
    expect(r.ctx.warnings).toEqual([]);
  });

  it('identical-looking charges of different subscriptions are separate charges, whatever their lines say', () => {
    const r = check([
      inv({ id: 'in_eu', subscription: 'sub_eu', lines: [line({ id: 'l1', priceRef: 'price_api' })] }),
      inv({ id: 'in_us', subscription: 'sub_us', lines: [line({ id: 'l2', priceRef: 'price_api' })] }),
      // And a true repeat of one of them is still found.
      inv({ id: 'in_us_again', subscription: 'sub_us', lines: [line({ id: 'l3', priceRef: 'price_api' })] }),
    ], { ledger: { a: 20 } });
    expect(r.kept()).toEqual(['in_eu', 'in_us']);
    expect(r.dups.map((d) => d.key)).toEqual(['duplicate:in_us_again']);
    expect(r.dups[0]!.title).toContain('Invoice in_us_again repeats invoice in_us');
    expect(r.totals.get('a')).toBe(200);
  });

  it('an invoice that names its subscription is not a duplicate of one that does not', () => {
    const r = check([inv({ id: 'in_1', subscription: 'sub_1' }), inv({ id: 'in_2' })], { ledger: { a: 20 } });
    expect(r.kept()).toEqual(['in_1', 'in_2']);
    expect(r.dups).toEqual([]);
  });

  it('a match on amounts alone is still set aside, but says what it rests on, in the finding and in a warning', () => {
    const r = check([inv({ id: 'in_1' }), inv({ id: 'in_2' })], { ledger: { a: 10 } });
    expect(r.kept()).toEqual(['in_1']);
    expect(r.dups).toHaveLength(1);
    expect(r.dups[0]).toMatchObject({ confidence: 'potential', amountMinor: -100 });
    expect(r.dups[0]!.method).toContain('matched on quantities, amounts and periods only (the invoices name no subscription or price)');
    expect(r.ctx.warnings).toEqual([expect.stringContaining('Invoice in_2 is set aside as a possible duplicate of in_1 for a on its amounts, quantities and periods alone')]);
  });

  it('what differs keeps invoices apart: quantity, amount, period, dimension, currency, an open status, another customer', () => {
    const jan15 = { start: '2026-01-01T00:00:00Z', end: '2026-01-15T00:00:00Z' };
    for (const other of [
      inv({ id: 'in_2', lines: [line({ quantity: '11' })] }),
      inv({ id: 'in_2', lines: [line({ amountMinor: 101 })] }),
      inv({ id: 'in_2', lines: [line({ period: jan15 })] }),
      inv({ id: 'in_2', lines: [line({ dimension: 'large' })] }),
      inv({ id: 'in_2', currency: 'eur' }),
      inv({ id: 'in_2', status: 'draft' }),
      inv({ id: 'in_2', status: 'PENDING' }),
      inv({ id: 'in_2', customer: 'b' }),
      inv({ id: 'in_2', lines: [line(), line({ id: 'il_fee', kind: 'base_fee', quantity: undefined as never, amountMinor: 4900 })] }),
    ]) {
      const r = check([inv({ id: 'in_1' }), other]);
      expect([other.lines.length, r.dups]).toEqual([other.lines.length, []]);
    }
    // The same quantity written two ways is the same quantity; lines in another order are the same lines.
    const fee = line({ id: 'f', kind: 'base_fee', amountMinor: 4900 });
    expect(check([inv({ id: 'in_1', lines: [line(), fee] }), inv({ id: 'in_2', lines: [fee, line({ quantity: '10.0' })] })]).dups).toHaveLength(1);
    // Signed amounts are part of the match: a credit of 100 is not a charge of 100.
    expect(check([inv({ id: 'in_1', lines: [line(), line({ id: 'c', kind: 'credit', amountMinor: -100 })] }), inv({ id: 'in_2', lines: [line(), line({ id: 'c', kind: 'credit', amountMinor: 100 })] })]).dups).toEqual([]);
  });

  it('an invoice file may name the subscription; anything else unknown in it is still refused', () => {
    const text = JSON.stringify([{ id: 'in_1', customer: 'a', period, currency: 'usd', subscription: 'sub_1', lines: [{ id: 'l', kind: 'usage', quantity: 10, amountMinor: 100, priceRef: 'price_api' }], totalMinor: 100 }]);
    expect(parseInvoices(text, 'invoices.json')[0]).toMatchObject({ subscription: 'sub_1', lines: [{ priceRef: 'price_api' }] });
    expect(() => parseInvoices(text.replace('"subscription"', '"subscriptoin"'), 'invoices.json')).toThrow();
  });
});

describe('sums of invoice amounts', () => {
  const big = { name: 'big', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.01' } } };

  it('an invoice at the limit is added up exactly, credits and all', () => {
    const r = check([inv({ lines: [
      line({ id: 'u', quantity: String(MAX), amountMinor: MAX }),
      line({ id: 'c', kind: 'credit', amountMinor: -MAX }),
      line({ id: 'f', kind: 'other', amountMinor: 5 }),
    ] })], { ledger: { a: String(MAX) }, plan: big });
    expect(r.totals.get('a')).toBe(5);
    // Whatever is reported about it carries exact amounts, with their signs.
    for (const d of r.ctx.drafts) expect(d.amountMinor === null || d.amountMinor === undefined || Number.isSafeInteger(d.amountMinor)).toBe(true);
  });

  it('lines that each fit but together do not stop the run, naming the total, instead of a rounded one', () => {
    const lines = [line({ id: 'u1', quantity: '1', amountMinor: MAX }), line({ id: 'u2', quantity: '1', amountMinor: 2 })];
    expect(MAX + 2).toBe(MAX + 1); // what plain addition would have reported
    expect(() => check([inv({ lines })], { ledger: { a: 2 } })).toThrow(MinorUnitRangeError);
    expect(() => check([inv({ lines })], { ledger: { a: 2 } })).toThrow(/9007199254740993 minor units is outside the range/);
  });

  it('invoices that each fit but together do not stop the run too', () => {
    const one = (id: string, amountMinor: number, sub: string) => inv({ id, subscription: sub, lines: [line({ id: `${id}_l`, quantity: '1', amountMinor })] });
    expect(() => check([one('in_1', MAX, 's1'), one('in_2', 1, 's2')], { ledger: { a: 2 } })).toThrow(/9007199254740992 minor units is outside the range/);
    // Opposite signs: the customer's total is exact (a credit invoice cancels a charge), not an error.
    const credit = inv({ id: 'in_cr', subscription: 's2', lines: [line({ id: 'cr', kind: 'credit', quantity: undefined as never, amountMinor: -MAX })] });
    expect(check([one('in_1', MAX, 's1'), credit], { ledger: { a: 1 } }).totals.get('a')).toBe(0);
  });

  it('a duplicate invoice is totalled by the same rule: exact at the limit, refused past it', () => {
    const two = (lines: NormalizedInvoiceLine[]) => [inv({ id: 'in_1', subscription: 's', lines }), inv({ id: 'in_2', subscription: 's', lines })];
    const atLimit = check(two([line({ id: 'u', quantity: String(MAX), amountMinor: MAX, priceRef: 'p' })]), { ledger: { a: String(MAX) }, plan: big });
    expect(atLimit.dups[0]).toMatchObject({ amountMinor: -MAX, actual: String(MAX) });
    expect(() => check(two([line({ id: 'u', quantity: '1', amountMinor: MAX, priceRef: 'p' }), line({ id: 'f', kind: 'base_fee', amountMinor: 1 })]), { ledger: { a: 1 } })).toThrow(MinorUnitRangeError);
  });

  it('an amount that is not a whole safe number is refused wherever it enters the comparison', () => {
    for (const amountMinor of [MAX + 1, 10.5, Number.NaN]) {
      expect(() => check([inv({ lines: [line({ amountMinor })] })], { ledger: { a: 10 } })).toThrow(MinorUnitRangeError);
    }
  });

  it('one base fee per invoice is multiplied exactly or refused', () => {
    const withBase = { name: 'b', model: { currency: 'usd', baseFee: '45035996273704.96', usage: { type: 'per_unit' as const, unitPrice: '0' } } }; // 2^52 cents
    const fee = (id: string, sub: string) => inv({ id, subscription: sub, lines: [line({ id: `${id}_u`, quantity: '0', amountMinor: 0 }), line({ id: `${id}_b`, kind: 'base_fee', amountMinor: 2 ** 52 })] });
    expect(() => check([fee('in_1', 's1'), fee('in_2', 's2')], { ledger: { a: 0 }, plan: withBase })).toThrow(MinorUnitRangeError);
    expect(check([fee('in_1', 's1')], { ledger: { a: 0 }, plan: withBase }).ctx.drafts).toEqual([]);
  });
});

describe('duplicate invoices: what a match rests on, stated in full', () => {
  const fee = (over: Partial<NormalizedInvoiceLine> = {}) => line({ id: 'f', kind: 'base_fee', quantity: undefined, amountMinor: 4900, ...over });

  it('the finding names both invoices, with each one\'s usage lines and its other lines as one amount', () => {
    const lines = [line({ id: 'u1' }), line({ id: 'u2', quantity: undefined, amountMinor: 50 }), fee()];
    const r = check([inv({ id: 'in_1', status: undefined, subscription: 's', lines }), inv({ id: 'in_2', subscription: 's', lines })], { ledger: { a: 10 } });
    expect(r.dups).toEqual([{
      category: 'duplicate_invoice', confidence: 'potential', customer: 'a', key: 'duplicate:in_2', cause: 'duplicate_invoice',
      title: 'Invoice in_2 repeats invoice in_1 for a: the same lines for the same period, 50.50 USD',
      expected: '0', actual: '5050', measure: 'amount_minor', amountMinor: -5050,
      method: "the duplicate invoice's lines in the period (50.50); matched on subscription, prices, quantities, amounts and periods; potential until the provider shows both invoices stand (not voided, not two subscriptions billed on purpose)",
      evidence: [{ kind: 'invoice', ref: 'in_1', detail: 'finalized: quantity 10, 1.00; quantity ?, 0.50; other lines 49.00' }, { kind: 'invoice', ref: 'in_2', detail: 'paid: quantity 10, 1.00; quantity ?, 0.50; other lines 49.00' }],
    }]);
  });

  it('a subscription, or the price of every usage line, identifies them; other lines need no price, and one unpriced usage line is too many', () => {
    const basis = (over: Partial<NormalizedInvoice>) => {
      const r = check([inv({ id: 'in_1', ...over }), inv({ id: 'in_2', ...over })], { ledger: { a: 10 } });
      return [r.layer.duplicateInvoices.get('a')!.map((d) => d.basis), r.ctx.warnings.length];
    };
    expect(basis({ subscription: 's' })).toEqual([['identity'], 0]);
    expect(basis({ lines: [line({ priceRef: 'p' }), fee()] })).toEqual([['identity'], 0]);
    expect(basis({ lines: [line({ priceRef: 'p' }), line({ id: 'u2' })] })).toEqual([['amounts'], 1]);
  });

  it('a run longer than a billing cycle: one invoice a month with the same fee and usage is three charges, not duplicates', () => {
    const month = (m: number) => ({ start: `2026-0${m}-01T00:00:00Z`, end: `2026-0${m + 1}-01T00:00:00Z` });
    const monthly = (m: number, o: Partial<NormalizedInvoice> = {}) => inv({ id: `in_${m}`, customer: 'acme', period: month(m), totalMinor: 5900,
      lines: [{ id: 'fee', kind: 'base_fee', amountMinor: 4900 }, { id: 'use', kind: 'usage', quantity: '100', amountMinor: 1000 }], ...o });
    const run = (invoices: NormalizedInvoice[]) => reconcileRevenue({
      period: { start: '2026-01-01T00:00:00Z', end: '2026-04-01T00:00:00Z' }, aggregation: 'sum', detectedAt: '2026-05-10T00:00:00Z', providerSource: 'meter',
      plan: { name: 'std', model: { currency: 'usd', baseFee: '49.00', usage: { type: 'per_unit', unitPrice: '0.10' } } },
      usage: [1, 2, 3].map((m) => ({ id: `e${m}`, customer: 'acme', quantity: '100', timestamp: `2026-0${m}-10T12:00:00Z` })), invoices, providerTotals: { acme: '300' },
    });
    for (const subscription of [undefined, 'sub_1']) {
      const r = run([1, 2, 3].map((m) => monthly(m, subscription ? { subscription } : {})));
      expect(r.discrepancies.filter((d) => d.category === 'duplicate_invoice'), String(subscription)).toEqual([]);
      expect(r.warnings.filter((w) => w.includes('possible duplicate')), String(subscription)).toEqual([]);
    }
    // The same month's invoice twice is still one charge and a duplicate.
    const twice = run([monthly(1), monthly(2), monthly(2, { id: 'in_2b' }), monthly(3)]);
    expect(twice.discrepancies.filter((d) => d.category === 'duplicate_invoice').map((d) => d.title)).toEqual([expect.stringContaining('Invoice in_2b repeats invoice in_2')]);
  });

  it('a period that differs at one end only, and invoices with no usage, are not set aside', () => {
    const at = (start: string, end: string) => line({ period: { start: `2026-01-${start}T00:00:00Z`, end: `2026-01-${end}T00:00:00Z` } });
    for (const other of [at('02', '20'), at('01', '21')]) expect(check([inv({ id: 'in_1', lines: [at('01', '20')] }), inv({ id: 'in_2', lines: [other] })]).dups).toEqual([]);
    expect(check([inv({ id: 'in_1', lines: [fee()] }), inv({ id: 'in_2', lines: [fee()] })]).kept()).toEqual(['in_1', 'in_2']);
  });

  it('an amount that cannot be held is refused with its invoice and line', () => {
    expect(() => check([inv({ lines: [line({ amountMinor: 10.5 })] })])).toThrow(/^Invoice in_1 line il_1: 10\.5 is not a whole number/);
  });
});
