/**
 * Layer 4, the invoices (engine/invoices.ts), called directly: which lines count for the period, which invoices are
 * closed, and each check against the plan, with every finding stated in full. Written to kill the mutants Stryker
 * found surviving (roadmap B3).
 */
import { describe, expect, it } from 'vitest';
import { calculateInvoice } from '@kirbege/pricing-engine';
import { createContext, D, type Draft } from '../src/engine/context.js';
import { checkInvoices, collectInvoices } from '../src/engine/invoices.js';
import type { AssuranceInput, NormalizedInvoice, NormalizedInvoiceLine } from '../src/assurance.js';
import type { Decimal } from 'decimal.js';
import { decided } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const perUnit = { name: 'pu', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const base = (over: Partial<AssuranceInput> = {}): AssuranceInput => ({ period, plan: perUnit, aggregation: 'sum', usage: [], detectedAt: '2026-02-05T00:00:00Z', ...over });
const line = (over: Partial<NormalizedInvoiceLine>): NormalizedInvoiceLine => ({ id: 'il_1', kind: 'usage', quantity: '10', amountMinor: 100, ...over });
const inv = (over: Partial<NormalizedInvoice>): NormalizedInvoice => ({ id: 'in_1', customer: 'a', period, currency: 'usd', status: 'paid', lines: [line({})], totalMinor: 0, source: 'test', ...over });
const m = (o: Record<string, number>) => new Map(Object.entries(o).map(([k, v]) => [k, new D(v)] as [string, Decimal]));
const plain = (draft: Draft) => { const d = decided(draft); return { ...d, ...(d.units ? { units: d.units.toString() } : {}) }; };

function check(input: AssuranceInput, o: { customers?: string[]; ledger?: Record<string, number>; billedSource?: 'provider' | 'invoice' | 'model' | null; billed?: Record<string, number>; late?: Map<string, Draft[]> } = {}) {
  const ctx = createContext(input);
  const billedSource = o.billedSource === undefined ? 'provider' : o.billedSource;
  const layer = collectInvoices(ctx, billedSource);
  const customers = o.customers ?? [...new Set([...Object.keys(o.ledger ?? {}), ...layer.invoicesFor.keys()])].sort();
  const { invoiceTotals: totals } = checkInvoices(ctx, customers, m(o.ledger ?? {}), billedSource, m(o.billed ?? {}), layer, o.late);
  return { ctx, layer, totals };
}
const lastNote = (ctx: { notChecked: string[] }) => ctx.notChecked.at(-1);

describe('collectInvoices: what belongs to the period', () => {
  it('keeps lines whose own period overlaps, and the invoice\'s period for lines without one; touching is not overlapping', () => {
    const ctx = createContext(base({ invoices: [
      inv({ id: 'in_a', lines: [line({ id: 'in', period: { start: '2026-01-10T00:00:00Z', end: '2026-01-20T00:00:00Z' } }), line({ id: 'before', period: { start: '2025-12-01T00:00:00Z', end: '2026-01-01T00:00:00Z' } }), line({ id: 'after', period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' } }), line({ id: 'plain' })] }),
      inv({ id: 'in_b', customer: 'b', period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' } }),
      inv({ id: 'in_c', customer: 'c', lines: [] }),
      inv({ id: 'in_d', customer: 'd', lines: [], period: { start: '2025-12-01T00:00:00Z', end: '2026-01-01T00:00:00Z' } }),
      inv({ id: 'in_e', customer: 'e', lines: [line({ period: { start: '2025-11-01T00:00:00Z', end: '2025-12-01T00:00:00Z' } })] }),
      inv({ id: 'in_f', customer: 'f', period: { start: 'nonsense', end: '2026-01-20T00:00:00Z' } }),
    ] }));
    const { invoicesFor } = collectInvoices(ctx, 'provider');
    expect([...invoicesFor.entries()].map(([c, is]) => [c, is.map((i) => [i.id, i.lines.map((l) => l.id)])])).toEqual([
      ['a', [['in_a', ['in', 'plain']]]], ['c', [['in_c', []]]],
    ]);
    expect(ctx.warnings).toEqual([]);
  });

  it('warns about a usage line that runs past the period, not about other lines', () => {
    const ctx = createContext(base({ invoices: [inv({ lines: [
      line({ id: 'u', period: { start: '2025-12-15T00:00:00Z', end: '2026-01-15T00:00:00Z' } }), line({ id: 'u2', period: { start: '2026-01-15T00:00:00Z', end: '2026-02-15T00:00:00Z' } }),
      line({ id: 'f', kind: 'base_fee', period: { start: '2026-01-15T00:00:00Z', end: '2026-02-15T00:00:00Z' } }), line({ id: 'ok', period }),
    ] })] }));
    collectInvoices(ctx, 'provider');
    expect(ctx.warnings).toEqual([
      'Invoice in_1 line u covers 2025-12-15T00:00:00Z – 2026-01-15T00:00:00Z, which is not inside the reconciliation period; compare the same billing periods.',
      'Invoice in_1 line u2 covers 2026-01-15T00:00:00Z – 2026-02-15T00:00:00Z, which is not inside the reconciliation period; compare the same billing periods.',
    ]);
  });

  it('closed: a finalized invoice with usage (status in any case, none counts as final); open: draft or pending, or no usage line', () => {
    const ctx = createContext(base({ invoices: [
      inv({ customer: 'paid' }), inv({ customer: 'nostatus', status: undefined }), inv({ customer: 'draft', status: 'DRAFT' }), inv({ customer: 'pending', status: 'pending' }),
      inv({ customer: 'feeonly', lines: [line({ kind: 'base_fee' })] }),
    ] }));
    expect([...collectInvoices(ctx, 'provider').invoiceClosed].sort()).toEqual(['nostatus', 'paid']);
  });

  it('sums invoiced quantities; usage without a quantity is noted once, and needs the provider\'s count', () => {
    const ctx = createContext(base({ invoices: [inv({ lines: [line({ quantity: '3' }), line({ id: 'x', quantity: '4' }), line({ id: 'f', kind: 'base_fee', quantity: '100' })] }), inv({ customer: 'b', lines: [line({ quantity: undefined })] })] }));
    const out = collectInvoices(ctx, null);
    expect(out.invoicedUsage.get('a')!.toString()).toBe('7');
    expect(out.invoicedUsage.get('b')!.toString()).toBe('0');
    expect([...out.quantityUnknown]).toEqual(['b']);
    expect(ctx.notChecked).toEqual([
      'Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.',
      'Usage charges on invoices without quantities need what the provider counted (its usage totals) to be checked.',
    ]);
    const ctx2 = createContext(base({ submitted: [], invoices: [inv({ lines: [line({ quantity: undefined })] }), inv({ customer: 'b', lines: [line({ quantity: undefined })] })] }));
    collectInvoices(ctx2, null);
    expect(ctx2.notChecked).toEqual(['Invoice quantities for 2 customers: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.']);
    const ctx3 = createContext(base({ invoices: [inv({ lines: [line({ quantity: undefined })] })] }));
    collectInvoices(ctx3, 'provider');
    expect(ctx3.notChecked).toHaveLength(1);
  });
});

describe('checkInvoices: missing invoices', () => {
  it('after the period, a customer with usage and no invoice is a potential finding priced at the plan', () => {
    const { ctx, totals } = check(base({ usageSource: 'usage.csv' }), { ledger: { a: 30, zero: 0 } });
    expect(ctx.drafts.map(plain)).toEqual([{
      category: 'missing_invoice', confidence: 'potential', customer: 'a', key: 'invoice', cause: 'missing_invoice',
      title: 'No invoice for a covers the period, but the plan charges 3.00 USD for its usage',
      expected: '300', actual: '0', measure: 'amount_minor', amountMinor: 300,
      method: "The plan's charge for 30 units, which no invoice for the period bills. Potential: the invoice may not be issued yet.",
      evidence: [{ kind: 'ledger', ref: 'usage.csv', detail: 'a: 30 units' }],
    }]);
    expect(totals.size).toBe(0);
  });

  it('before the period ends it is expected, and noted; nothing is noted when every customer was invoiced', () => {
    const { ctx } = check(base({ detectedAt: '2026-01-31T23:59:59Z' }), { ledger: { a: 30, b: 5, z: 0 } });
    expect(ctx.drafts).toEqual([]);
    expect(ctx.notChecked).toContain('Invoices for 2 customers: the period has not ended, so their usage is not invoiced yet.');
    const one = check(base({ detectedAt: '2026-01-31T23:59:59Z' }), { ledger: { a: 30 } });
    expect(one.ctx.notChecked).toContain('Invoices for 1 customer: the period has not ended, so their usage is not invoiced yet.');
    const none = check(base({ invoices: [inv({})] }), { ledger: { a: 10 }, billed: { a: 10 } });
    expect(none.ctx.notChecked.some((n) => n.startsWith('Invoices for'))).toBe(false);
  });
});

describe('checkInvoices: quantities and prices', () => {
  it('returns each customer\'s invoiced total, every line counted', () => {
    const { totals } = check(base({ invoices: [inv({ lines: [line({}), line({ id: 't', kind: 'tax', amountMinor: 20 })] }), inv({ id: 'in_2', lines: [line({ id: 'd', kind: 'discount', amountMinor: -5 })] })] }), { ledger: { a: 10 }, billed: { a: 10 } });
    expect(totals.get('a')).toBe(115);
  });

  it('a different currency is investigate, unpriced, and nothing else is checked', () => {
    const { ctx } = check(base({ invoices: [inv({ id: 'in_eur', currency: 'eur', lines: [line({ description: 'API calls', amountMinor: 999 })] }), inv({ id: 'in_eur2', currency: 'eur' })] }), { ledger: { a: 10 }, billed: { a: 99 } });
    expect(ctx.drafts.map(plain)).toEqual([{
      category: 'pricing', confidence: 'investigate', customer: 'a', key: 'currency', cause: 'currency',
      title: 'Invoice in_eur, in_eur2 is in EUR, the plan is in USD', expected: 'usd', actual: 'eur', measure: 'amount_minor', amountMinor: null, method: 'Not priced: different currencies.',
      evidence: [{ kind: 'invoice', ref: 'in_eur/il_1', detail: 'API calls: quantity 10, 9.99 EUR' }, { kind: 'invoice', ref: 'in_eur2/il_1', detail: 'usage: quantity 10, 1.00 EUR' }],
    }]);
  });

  it('the invoice bills fewer units than the provider counted: confirmed, priced at the plan', () => {
    const { ctx } = check(base({ invoices: [inv({ lines: [line({ quantity: '10', amountMinor: 100 })] })] }), { ledger: { a: 15 }, billed: { a: 15 } });
    expect(ctx.drafts.map(plain)).toEqual([{
      category: 'invoice_quantity', confidence: 'confirmed', customer: 'a', key: 'invoice-quantity', cause: 'invoice_quantity',
      title: 'The invoice bills 10 units; the provider counted 15', expected: '15', actual: '10', measure: 'units', amountMinor: 50,
      method: 'price(15) − price(10) with plan pu', evidence: [{ kind: 'invoice', ref: 'in_1/il_1', detail: 'usage: quantity 10, 1.00 USD' }],
    }]);
  });

  it('against the model the same gap is potential; within the tolerance it is nothing; a provider count from the invoice is not compared', () => {
    const model = check(base({ invoices: [inv({})] }), { billedSource: 'model', ledger: { a: 15 }, billed: { a: 15 } });
    expect(model.ctx.drafts.map((d) => [decided(d).confidence, d.title])).toEqual([['potential', 'The invoice bills 10 units; the model counted 15']]);
    const tol = check(base({ tolerance: '5', invoices: [inv({})] }), { ledger: { a: 15 }, billed: { a: 15 } });
    expect(tol.ctx.drafts).toEqual([]);
    const self = check(base({ invoices: [inv({})] }), { billedSource: 'invoice', ledger: { a: 15 }, billed: { a: 15 } });
    expect(self.ctx.drafts).toEqual([]);
  });

  it('late events the provider counted explain the invoice being short: confirmed by both, no quantity finding', () => {
    const late = draft(2);
    const { ctx } = check(base({ invoices: [inv({ lines: [line({ quantity: '10', amountMinor: 100 })] })] }), { ledger: { a: 12 }, billed: { a: 12 }, late: new Map([['a', [late]]]) });
    expect(decided(late).confidence).toBe('confirmed');
    expect(late.evidence).toEqual([{ kind: 'invoice', ref: 'in_1/il_1', detail: 'the invoice bills 10 units; the provider counted 12, which includes this event' }]);
    expect(ctx.drafts).toEqual([]);
    // Against the model they gain the evidence and stay potential; with no usage line the ref is the invoice.
    const late2 = draft(2);
    check(base({ invoices: [inv({ lines: [line({ kind: 'base_fee', amountMinor: 0 })] })] }), { billedSource: 'model', ledger: { a: 2 }, billed: { a: 2 }, late: new Map([['a', [late2]]]) });
    expect(late2).toMatchObject({ confidence: 'potential', evidence: [{ kind: 'invoice', ref: 'invoice', detail: 'the invoice bills 0 units; the model counted 2, which includes this event' }] });
    // When they do not cover the shortfall, they stay as they were and the quantity finding is reported.
    const late3 = draft(6);
    const short = check(base({ invoices: [inv({})] }), { ledger: { a: 15 }, billed: { a: 15 }, late: new Map([['a', [late3]]]) });
    expect(late3).toMatchObject({ confidence: 'potential', evidence: [] });
    expect(short.ctx.drafts.map((d) => d.key)).toEqual(['invoice-quantity']);
  });

  it('the usage charge disagrees with the plan at the invoice\'s own quantity: confirmed, with the plan\'s lines', () => {
    const { ctx } = check(base({ invoices: [inv({ lines: [line({ quantity: '10', amountMinor: 80 })] })] }), { ledger: { a: 10 }, billed: { a: 10 } });
    const plan = calculateInvoice(perUnit.model, { usage: '10' }).lines.filter((l) => l.kind === 'usage').map((l) => `${l.description} = ${l.amount}`).join(' + ');
    expect(ctx.drafts.map(plain)).toEqual([{
      category: 'pricing', confidence: 'confirmed', customer: 'a', key: 'usage-amount', cause: 'usage_price',
      title: 'The invoice charges 0.80 for 10 units; plan pu prices them at 1.00 (10 units × 0.1)', expected: '100', actual: '80', measure: 'amount_minor', amountMinor: 20,
      method: `plan pu applied to the invoice's own quantity (10): ${plan}; minus the invoiced usage amount`, evidence: [{ kind: 'invoice', ref: 'in_1/il_1', detail: 'usage: quantity 10, 0.80 USD' }],
    }]);
  });

  it('no usage charge at all above the allowance is unbilled overage; quantities from the provider are said so', () => {
    const allowance = { name: 'inc', model: { currency: 'usd', includedUnits: 5, usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
    const { ctx } = check(base({ plan: allowance, invoices: [inv({ lines: [line({ quantity: '8', amountMinor: 0 })] })] }), { ledger: { a: 8 }, billed: { a: 8 } });
    expect(ctx.drafts.map((d) => [d.category, d.cause, d.title, d.amountMinor])).toEqual([['unbilled_overage', 'unbilled_overage', 'a used 8 units (3 above the allowance) but the invoice has no usage charge', 30]]);
    const noQty = check(base({ invoices: [inv({ lines: [line({ quantity: undefined, amountMinor: 50 })] })] }), { ledger: { a: 10 }, billed: { a: 10 } });
    expect(noQty.ctx.drafts.map((d) => d.method)).toEqual([expect.stringContaining("plan pu applied to what the provider counted (10; the invoice shows no quantity): ")]);
    const free = check(base({ plan: allowance, invoices: [inv({ lines: [line({ quantity: '0', amountMinor: 5 })] })] }), { ledger: { a: 0 }, billed: { a: 0 } });
    expect(free.ctx.drafts.map((d) => [d.cause, d.method])).toEqual([['usage_price', "plan inc applied to the invoice's own quantity (0): 0 units × 0.1 = 0.00; minus the invoiced usage amount"]]);
  });

  it('usage without quantities and no provider count: no check at all', () => {
    for (const billedSource of ['invoice', null] as const) {
      const { ctx } = check(base({ invoices: [inv({ lines: [line({ quantity: undefined, amountMinor: 1 })] })] }), { billedSource, ledger: { a: 10 } });
      expect(ctx.drafts, String(billedSource)).toEqual([]);
    }
  });
});

describe('checkInvoices: minimum charge and base fee', () => {
  const plan = { name: 'min', model: { currency: 'usd', baseFee: '20', minimumCharge: '50', usage: { type: 'per_unit' as const, unitPrice: '1' } } };
  // 10 units: usage 10.00 + base 20.00 = 30.00; the minimum tops up 20.00.
  it('a minimum line that tops up the wrong amount is confirmed; none at all is potential', () => {
    const lines = (min?: number) => [line({ quantity: '10', amountMinor: 1000 }), line({ id: 'b', kind: 'base_fee', amountMinor: 2000 }), ...(min === undefined ? [] : [line({ id: 'm', kind: 'minimum', description: 'Minimum top-up', amountMinor: min })])];
    const wrong = check(base({ plan, invoices: [inv({ lines: lines(1500) })] }), { ledger: { a: 10 }, billed: { a: 10 } });
    expect(wrong.ctx.drafts.map(plain)).toEqual([{
      category: 'pricing', confidence: 'confirmed', customer: 'a', key: 'minimum', cause: 'minimum',
      title: 'The invoice tops up to the minimum by 15.00; plan min calls for 20.00', expected: '2000', actual: '1500', measure: 'amount_minor', amountMinor: 500,
      method: "plan minimum charge 50.00 minus the charges before it; minus the invoice's minimum lines",
      evidence: [{ kind: 'invoice', ref: 'in_1/m', detail: 'Minimum top-up: 15.00' }],
    }]);
    const none = check(base({ plan, invoices: [inv({ lines: lines() })] }), { ledger: { a: 10 }, billed: { a: 10 } });
    expect(none.ctx.drafts.map((d) => [decided(d).confidence, d.title, d.evidence])).toEqual([['potential', 'Plan min calls for a minimum top-up of 20.00 and the invoice has no minimum line', [{ kind: 'invoice', ref: 'in_1/il_1', detail: 'usage: quantity 10, 10.00 USD' }]]]);
    expect(check(base({ plan, invoices: [inv({ lines: lines(2000) })] }), { ledger: { a: 10 }, billed: { a: 10 } }).ctx.drafts).toEqual([]);
    const unnamed = check(base({ plan, invoices: [inv({ lines: [...lines(), line({ id: 'm2', kind: 'minimum', amountMinor: 100 })] })] }), { ledger: { a: 10 }, billed: { a: 10 } });
    expect(unnamed.ctx.drafts[0]!.evidence).toEqual([{ kind: 'invoice', ref: 'in_1/m2', detail: 'minimum: 1.00' }]);
  });

  it('a base fee line that differs from the plan is confirmed; no base fee line is not checked here', () => {
    const feePlan = { name: 'fee', model: { currency: 'usd', baseFee: '20', usage: { type: 'per_unit' as const, unitPrice: '1' } } };
    const wrong = check(base({ plan: feePlan, invoices: [inv({ lines: [line({ quantity: '10', amountMinor: 1000 }), line({ id: 'b', kind: 'base_fee', quantity: '1', amountMinor: 1600 })] })] }), { ledger: { a: 10 }, billed: { a: 10 } });
    expect(wrong.ctx.drafts.map(plain)).toEqual([{
      category: 'pricing', confidence: 'confirmed', customer: 'a', key: 'base-fee', cause: 'base_fee',
      title: 'The invoice charges a base fee of 16.00; plan fee says 20.00', expected: '2000', actual: '1600', measure: 'amount_minor', amountMinor: 400,
      method: 'plan base fee minus invoiced base fee lines',
      evidence: [{ kind: 'invoice', ref: 'in_1/b', detail: 'base fee: 16.00' }],
    }]);
    // Two fee lines: the plan names one fee, so which of them is wrong, if any, is not known.
    const two = check(base({ plan: feePlan, invoices: [inv({ lines: [line({ quantity: '10', amountMinor: 1000 }), line({ id: 'b', kind: 'base_fee', quantity: '1', amountMinor: 1500 }), line({ id: 'b2', kind: 'base_fee', quantity: '1', description: 'Platform', amountMinor: 100 })] })] }), { ledger: { a: 10 }, billed: { a: 10 } });
    expect(two.ctx.drafts.map((d) => [decided(d).confidence, d.title, d.amountMinor])).toEqual([['investigate', 'The invoice charges a base fee of 16.00; plan fee says 20.00, and it has 2 fee lines, of which the plan describes one: the others may be charges of their own', 400]]);
    expect(check(base({ plan: feePlan, invoices: [inv({ lines: [line({ quantity: '10', amountMinor: 1000 })] })] }), { ledger: { a: 10 }, billed: { a: 10 } }).ctx.drafts).toEqual([]);
    expect(check(base({ plan: feePlan, invoices: [inv({ lines: [line({ quantity: '10', amountMinor: 1000 }), line({ id: 'b', kind: 'base_fee', amountMinor: 2000 })] })] }), { ledger: { a: 10 }, billed: { a: 10 } }).ctx.drafts).toEqual([]);
  });
});

describe('checkInvoices: discounts, credits and what is not compared', () => {
  const ok = (over: Partial<NormalizedInvoice> = {}) => inv({ lines: [line({ quantity: '100', amountMinor: 1000 })], ...over });

  it('says what discounts and credits took off, in the plan\'s currency only', () => {
    const { ctx } = check(base({ invoices: [ok({ lines: [line({ quantity: '100', amountMinor: 1000 }), line({ id: 'd', kind: 'discount', amountMinor: -150 }), line({ id: 'c', kind: 'credit', amountMinor: -25 })] }), inv({ customer: 'b', currency: 'eur', lines: [line({ id: 'd', kind: 'discount', amountMinor: -999 })] })] }), { ledger: { a: 100 }, billed: { a: 100 } });
    expect(lastNote(ctx)).toBe('Discounts, credits, proration and tax on invoices are not compared with the plan (these invoices carry discounts 1.50 and credits 0.25 USD).');
    const plainNote = check(base({ invoices: [ok()] }), { ledger: { a: 100 }, billed: { a: 100 } });
    expect(lastNote(plainNote.ctx)).toBe('Discounts, credits, proration and tax on invoices are not compared with the plan.');
    const creditOnly = check(base({ invoices: [ok({ lines: [line({ quantity: '100', amountMinor: 1000 }), line({ id: 'c', kind: 'credit', amountMinor: -25 })] })] }), { ledger: { a: 100 }, billed: { a: 100 } });
    expect(lastNote(creditOnly.ctx)).toBe('Discounts, credits, proration and tax on invoices are not compared with the plan (these invoices carry credits 0.25 USD).');
  });

  it('agreed discounts: within a cent is fine; too much or too little is potential, with the terms as evidence', () => {
    const invoices = (d: number) => [ok({ lines: [line({ quantity: '100', amountMinor: 1000 }), line({ id: 'f', kind: 'base_fee', amountMinor: 500 }), line({ id: 'm', kind: 'minimum', amountMinor: 0 }), line({ id: 't', kind: 'tax', amountMinor: 77 }), line({ id: 'd', kind: 'discount', amountMinor: d })] })];
    const terms = { a: { discountPercent: '10' } };
    expect(check(base({ customerTerms: terms, invoices: invoices(-151) }), { ledger: { a: 100 }, billed: { a: 100 } }).ctx.drafts).toEqual([]);
    const more = check(base({ customerTerms: terms, customerTermsSource: 'terms.csv', invoices: invoices(-300) }), { ledger: { a: 100 }, billed: { a: 100 } });
    expect(more.ctx.drafts.map(plain)).toEqual([{
      category: 'pricing', confidence: 'potential', customer: 'a', key: 'discount', cause: 'wrong_discount',
      title: "The invoices discount 3.00; a's agreed 10% of 15.00 is 1.50", expected: '150', actual: '300', measure: 'amount_minor', amountMinor: 150,
      method: "agreed discount (10% of the usage, base fee and minimum lines, rounded half up) minus the invoices' discount lines; potential: the coupon may cover some lines only",
      evidence: [{ kind: 'model', ref: 'terms.csv', detail: 'a: 10% discount' }, { kind: 'invoice', ref: 'in_1', detail: 'charges 15.00, discount 3.00' }],
    }]);
    expect(lastNote(more.ctx)).toBe('Discounts are checked against the agreed terms for 1 customer; other discounts, credits, proration and tax on invoices are not compared with the plan (these invoices carry discounts 3.00 USD).');
    const less = check(base({ customerTerms: terms, invoices: invoices(-100) }), { ledger: { a: 100 }, billed: { a: 100 } });
    expect(less.ctx.drafts.map((d) => [d.title, d.amountMinor, d.evidence[0]!.ref])).toEqual([["The invoices discount 1.00; a's agreed 10% of 15.00 is 1.50: more was billed than agreed", -50, 'customer terms']]);
    // Half a cent rounds up: 10% of 10.05 is 1.005, so 1.01.
    const half = check(base({ customerTerms: terms, invoices: [ok({ lines: [line({ quantity: '100', amountMinor: 1005 }), line({ id: 'd', kind: 'discount', amountMinor: -99 })] })] }), { ledger: { a: 100 }, billed: { a: 100 } });
    expect(half.ctx.drafts.filter((d) => d.key === 'discount').map((d) => d.expected)).toEqual(['101']);
    const two = check(base({ customerTerms: { a: { discountPercent: '10' }, b: { discountPercent: '0' } }, invoices: [...invoices(-150), ok({ customer: 'b' }), ok({ customer: 'c' })] }), { ledger: { a: 100, b: 100, c: 100 }, billed: { a: 100, b: 100, c: 100 } });
    expect(lastNote(two.ctx)).toMatch(/^Discounts are checked against the agreed terms for 2 customers; /);
  });

  it('prepaid credit: what it should cover, up to the balance; potential either way', () => {
    const lines = (credit: number) => [line({ quantity: '100', amountMinor: 1000 }), line({ id: 'f', kind: 'base_fee', amountMinor: 500 }), line({ id: 'd', kind: 'discount', amountMinor: -200, discountOn: 'usage' }), line({ id: 'c', kind: 'credit', amountMinor: credit })];
    // Usage 10.00 less the 2.00 discount: 8.00 the credit can cover.
    const at = (balance: string, credit: number, extra: Partial<AssuranceInput> = {}) => check(base({ creditBalances: { a: { balance, ...(extra.creditBalances?.a ?? {}) } }, ...extra, invoices: [inv({ lines: lines(credit) })] }), { ledger: { a: 100 }, billed: { a: 100 } }).ctx;
    expect(at('5', -500).drafts).toEqual([]);
    expect(at('20', -801).drafts).toEqual([]);
    const over = at('5', -700, { creditBalancesSource: 'credits.csv' });
    expect(over.drafts.map(plain)).toEqual([{
      category: 'pricing', confidence: 'potential', customer: 'a', key: 'credit', cause: 'credit_overapplied',
      title: 'The invoices use 7.00 of prepaid credit; a had 5.00 for 8.00 of usage, so at most 5.00 applies', expected: '500', actual: '700', measure: 'amount_minor', amountMinor: 200,
      method: "the smaller of the credit balance at the start of the period and the usage charges after discounts, minus the invoices' credit lines; potential: credits granted during the period, or limited to some prices, can explain it",
      evidence: [{ kind: 'model', ref: 'credits.csv', detail: 'a: 5.00 USD of prepaid credit at the start of the period' }, { kind: 'invoice', ref: 'in_1', detail: 'usage 10.00, credit applied 7.00' }],
    }]);
    expect(over.notChecked).toContain('Prepaid credit is checked against the balance at the start of the period for 1 customer, on usage charges only: credit granted during the period is not known.');
    const under = at('20', 0);
    expect(under.drafts.map((d) => [d.cause, d.title, d.amountMinor, d.evidence[0]!.ref])).toEqual([['credit_not_applied', 'The invoices use 0.00 of prepaid credit; a had 20.00 for 8.00 of usage, so 8.00 should apply: the customer paid for usage their credit covered', -800, 'credit balances']]);
  });

  it('prepaid credit expiring: inside the period it is not checked; before it, nothing is available', () => {
    const lines = [line({ quantity: '100', amountMinor: 1000 }), line({ id: 'c', kind: 'credit', amountMinor: -300 })];
    const inside = check(base({ creditBalances: { a: { balance: '20', expiresAt: '2026-01-15T00:00:00Z' } }, invoices: [inv({ lines })] }), { ledger: { a: 100 }, billed: { a: 100 } }).ctx;
    expect(inside.drafts).toEqual([]);
    expect(inside.notChecked).toContain('Prepaid credit for a: it expires inside the period, so how much the invoice could use is not checked.');
    expect(inside.notChecked.some((n) => n.startsWith('Prepaid credit is checked'))).toBe(false);
    const before = check(base({ creditBalances: { a: { balance: '20', expiresAt: '2025-12-15T00:00:00Z' } }, invoices: [inv({ lines })] }), { ledger: { a: 100 }, billed: { a: 100 } }).ctx;
    expect(before.drafts.map((d) => [d.cause, d.expected, d.evidence[0]!.detail])).toEqual([['credit_overapplied', '0', 'a: 0.00 USD of prepaid credit at the start of the period, expiring 2025-12-15T00:00:00Z']]);
    const after = check(base({ creditBalances: { a: { balance: '3', expiresAt: '2026-06-01T00:00:00Z' } }, invoices: [inv({ lines })] }), { ledger: { a: 100 }, billed: { a: 100 } }).ctx;
    expect(after.drafts).toEqual([]);
    const two = check(base({ creditBalances: { a: { balance: '3' }, b: { balance: '0' }, nobody: { balance: '5' } }, invoices: [inv({ lines }), inv({ customer: 'b', lines: [line({})] }), inv({ customer: 'eur', currency: 'eur' })] }), { ledger: { a: 100, b: 10 }, billed: { a: 100, b: 10 } }).ctx;
    expect(two.notChecked).toContain('Prepaid credit is checked against the balance at the start of the period for 2 customers, on usage charges only: credit granted during the period is not known.');
  });
});

function draft(units: number): Draft {
  return { category: 'delayed_usage', cause: 'late_not_invoiced', confidence: 'potential', customer: 'a', key: `late${units}`, title: 'late', expected: '0', actual: '0', measure: 'units', units: new D(units), evidence: [] };
}

describe('checkInvoices: one-off charges no plan describes', () => {
  const oneOff = line({ id: 'il_extra', kind: 'other', quantity: undefined, amountMinor: 2500, description: 'Priority support', origin: 'one_off' });
  const drafts = (invoices: NormalizedInvoice[]) => check(base({ invoices }), { ledger: { a: 10 }, billed: { a: 10 } }).ctx.drafts.map(plain);

  it('is reported to investigate, with its size, when it sits on an invoice that bills this plan\'s usage', () => {
    const found = drafts([inv({ lines: [line({}), oneOff] })]).filter((d) => d.category === 'unexpected_charge');
    expect(found).toEqual([{
      category: 'unexpected_charge', confidence: 'investigate', customer: 'a', key: 'one-off:in_1:il_extra', cause: 'one_off_charge',
      title: 'Invoice in_1 carries a one-off charge of 25.00 USD ("Priority support") that no plan describes',
      expected: '0', actual: '2500', measure: 'amount_minor', amountMinor: -2500,
      method: 'the line\'s own amount: a charge added outside the subscription, which no plan prices',
      evidence: [{ kind: 'invoice', ref: 'in_1/il_extra', detail: 'Priority support: 25.00 USD, not from the subscription' }],
    }]);
  });

  it('is not reported for subscription lines of other prices, lines of unknown origin, credits given by hand, or invoices without this plan\'s usage', () => {
    const otherPrice = line({ id: 'il_other', kind: 'other', amountMinor: 900, origin: 'subscription' });
    const unknown = line({ id: 'il_unknown', kind: 'other', amountMinor: 900 });
    const handCredit = line({ id: 'il_credit', kind: 'other', amountMinor: -500, origin: 'one_off' });
    expect(drafts([inv({ lines: [line({}), otherPrice, unknown, handCredit] })]).filter((d) => d.category === 'unexpected_charge')).toEqual([]);
    expect(drafts([inv({ lines: [line({})] }), inv({ id: 'in_2', lines: [oneOff] })]).filter((d) => d.category === 'unexpected_charge')).toEqual([]);
  });

  it('is not read in the run\'s currency when its invoice is in another: 5000 yen is not 50.00 USD', () => {
    const yen = inv({ id: 'in_jpy', currency: 'jpy', lines: [line({}), line({ id: 'il_yen', kind: 'other', quantity: undefined, amountMinor: 5000, description: 'Setup', origin: 'one_off' })] });
    const found = drafts([yen]);
    expect(found.filter((d) => d.category === 'unexpected_charge')).toEqual([]);
    // The invoice is still reported, unpriced, as being in another currency.
    expect(found.filter((d) => d.cause === 'currency').map((d) => [decided(d).confidence, d.amountMinor])).toEqual([['investigate', null]]);
  });
});

describe('the plan counts in the currency\'s minor unit by default', () => {
  it('a JPY plan without minorUnitDigits compares whole yen with whole yen: no false 100× difference', () => {
    // 1,000 units at 3 yen: Stripe's line is 3000 (yen, zero-decimal). The plan used to count 300000 hundredths of a yen.
    const yen = { name: 'yen', model: { currency: 'jpy', usage: { type: 'per_unit' as const, unitPrice: '3' } } };
    const { ctx, totals } = check(base({ plan: yen, invoices: [inv({ currency: 'jpy', lines: [line({ quantity: '1000', amountMinor: 3000 })] })] }), { ledger: { a: 1000 }, billed: { a: 1000 } });
    expect(ctx.drafts).toEqual([]);
    expect(totals.get('a')).toBe(3000);
    expect(ctx.toMajor(3000)).toBe('3000');
  });
});

describe('collectInvoices: which customers\' invoices can stand for the period', () => {
  const span = (start: string, end: string) => ({ start: `${start}T00:00:00Z`, end: `${end}T00:00:00Z` });
  const fee = line({ id: 'f', kind: 'base_fee', quantity: undefined, amountMinor: 4900 });

  it('closed: one finalized invoice with usage is enough, whatever else is on it or beside it', () => {
    const ctx = createContext(base({ invoices: [
      inv({ id: 'd1', customer: 'mixed', status: 'draft' }), inv({ id: 'p1', customer: 'mixed', lines: [line({ amountMinor: 200, quantity: '20' })] }), inv({ customer: 'fee', lines: [line({}), fee] }),
    ] }));
    expect([...collectInvoices(ctx, 'provider').invoiceClosed].sort()).toEqual(['fee', 'mixed']);
  });

  it('exact: every usage line has a quantity and lies inside the period; other lines do not matter', () => {
    const ctx = createContext(base({ invoices: [
      inv({ customer: 'fee', lines: [line({}), { ...fee, period: span('2026-01-15', '2026-02-15') }] }),
      inv({ customer: 'over', lines: [line({ period: span('2026-01-02', '2026-01-09') }), line({ id: 'u2', period: span('2026-01-15', '2026-02-15') })] }),
      inv({ customer: 'noqty', lines: [line({}), line({ id: 'u2', quantity: undefined })] }), inv({ customer: 'nousage', lines: [fee] }),
    ] }));
    expect([...collectInvoices(ctx, 'provider').invoicedUsageExact]).toEqual(['fee']);
  });

  it('notes nothing when every usage line has a quantity', () => {
    const ctx = createContext(base({ invoices: [inv({})] }));
    collectInvoices(ctx, null);
    expect(ctx.notChecked).toEqual([]);
  });
});

describe('checkInvoices: what a missing invoice is worth, and totals', () => {
  it('is what the provider counted when that is less than the ledger; what it missed is another finding', () => {
    const at = (billedSource: 'provider' | 'model', billed: number) => check(base(), { billedSource, ledger: { a: 30 }, billed: { a: billed } }).ctx.drafts[0]!;
    expect([at('provider', 20).amountMinor, at('provider', 20).method]).toEqual([200, "The plan's charge for 20 units (what the provider counted; the rest of the 30 in the ledger is its own finding), which no invoice for the period bills. Potential: the invoice may not be issued yet."]);
    expect([at('provider', 40).amountMinor, at('model', 20).amountMinor]).toEqual([300, 300]);
    expect(at('provider', 20).evidence).toEqual([{ kind: 'ledger', ref: 'ledger', detail: 'a: 30 units' }]);
  });

  it('is a finding from the moment the period ends', () => {
    expect(check(base({ detectedAt: period.end }), { ledger: { a: 30 } }).ctx.drafts.map((d) => d.cause)).toEqual(['missing_invoice']);
  });

  it('an invoice in another currency is not added to the customer\'s total', () => {
    expect(check(base({ invoices: [inv({}), inv({ id: 'in_2', currency: 'eur', lines: [line({ amountMinor: 999 })] })] })).totals.get('a')).toBe(100);
  });

  it('a one-off line is reported once it charges something, and only as what no plan prices', () => {
    const at = (over: Partial<NormalizedInvoiceLine>) => check(base({ invoices: [inv({ lines: [line({}), line({ id: 'x', kind: 'other', quantity: undefined, origin: 'one_off', ...over })] })] }), { billed: { a: 10 } }).ctx.drafts;
    expect(at({ amountMinor: 0 })).toEqual([]);
    expect(at({ amountMinor: 700, kind: 'tax' })).toEqual([]);
    expect(at({ amountMinor: 700 })).toEqual([expect.objectContaining({ title: 'Invoice in_1 carries a one-off charge of 7.00 USD that no plan describes', evidence: [{ kind: 'invoice', ref: 'in_1/x', detail: 'one-off charge: 7.00 USD, not from the subscription' }] })]);
  });
});

describe('checkInvoices: usage after billing ended inside the period', () => {
  it('is stated with what was counted and the lines it follows', () => {
    const jan15 = '2026-01-15T00:00:00Z';
    const lines = [line({ description: 'API calls', period: { start: period.start, end: jan15 } }), line({ id: 'il_2', quantity: '0', amountMinor: 0 })];
    const at = (after: NonNullable<AssuranceInput['providerAfterBillingEnded']>[string], over: Partial<AssuranceInput> = {}) =>
      check(base({ providerAfterBillingEnded: { a: after }, invoices: [inv({ lines })], ...over }), { billed: { a: 14 } }).ctx.drafts.map(plain);
    expect(at({ from: jan15, units: '4' }, { providerSource: 'Stripe meter' })).toEqual([{
      category: 'unexplained_difference', confidence: 'investigate', customer: 'a', key: 'after-billing-ended', cause: 'usage_after_billing_ended',
      title: `4 units were counted for a after its last billed usage line ended (${jan15}), and no invoice read bills them: the subscription ended, or it renewed then and its next invoice bills them`,
      expected: '0', actual: '4', measure: 'units', units: '4',
      evidence: [
        { kind: 'provider_total', ref: 'Stripe meter', detail: `counted 4 units from ${jan15} to the period's end` },
        { kind: 'invoice', ref: 'in_1/il_1', detail: `API calls: quantity 10, ${period.start} to ${jan15}` }, { kind: 'invoice', ref: 'in_1/il_2', detail: 'usage: quantity 0' },
      ],
    }]);
    const counted = { start: jan15, end: '2026-01-20T00:00:00Z' };
    expect(at({ from: jan15, units: '4', counted })[0]!.evidence[0]).toEqual({ kind: 'provider_total', ref: 'provider', detail: `counted 4 units from ${jan15} to 2026-01-20T00:00:00Z` });
  });
});

describe('checkInvoices: a usage charge that differs from the plan', () => {
  const tiers = { name: 'tiers', model: { currency: 'usd', usage: { type: 'graduated' as const, tiers: [{ upTo: 5, unitPrice: '0.10', flatFee: '2' }, { upTo: 'inf' as const, unitPrice: '0.05' }] } } };
  const inc = { name: 'inc', model: { currency: 'usd', includedUnits: 5, usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
  const fee = (id: string) => line({ id, kind: 'base_fee', quantity: '100', amountMinor: 4900 });
  const usageAt = (over: Partial<AssuranceInput>, billed: number) => check(base(over), { billed: { a: billed } }).ctx.drafts.filter((d) => d.key === 'usage-amount').map((d) => [d.cause, decided(d).confidence, d.title, d.amountMinor, d.method]);
  const planLines = (model: typeof tiers.model | typeof inc.model, usage: string) => calculateInvoice(model, { usage }).lines.filter((l) => l.kind === 'usage' || l.kind === 'tier_flat_fee').map((l) => `${l.description} = ${l.amount}`).join(' + ');

  it('counts a tier\'s flat fee as usage, and names every part of the plan\'s price', () => {
    // 5 × 0.10 + 2.00 + 5 × 0.05 = 2.75.
    expect(usageAt({ plan: tiers, invoices: [inv({ lines: [line({ amountMinor: 275 })] })] }, 10)).toEqual([]);
    expect(planLines(tiers.model, '10').split(' + ')).toHaveLength(3);
    expect(usageAt({ plan: tiers, invoices: [inv({ lines: [line({ amountMinor: 200 })] })] }, 10)).toEqual([
      ['usage_price', 'confirmed', 'The invoice charges 2.00 for 10 units; plan tiers prices them at 2.75', 75, `plan tiers applied to the invoice's own quantity (10): ${planLines(tiers.model, '10')}; minus the invoiced usage amount`]]);
  });

  it('several invoices: the allowance may apply to each or once, whichever fits what was charged', () => {
    // 8 units twice with 5 included: 0.30 each when every invoice has the allowance, 1.10 together when they share it.
    const two = (first: number, second: number) => ({ plan: inc, invoices: [
      inv({ id: 'in_1', lines: [line({ quantity: '8', amountMinor: first }), fee('f1')] }), inv({ id: 'in_2', lines: [line({ quantity: '8', amountMinor: second })] }), inv({ id: 'in_3', lines: [fee('f3')] }),
    ] });
    expect(usageAt(two(30, 30), 16)).toEqual([]);
    expect(usageAt(two(30, 80), 16)).toEqual([]);
    const why = ' (billed on 2 invoices: a price change or a second subscription may explain it)';
    // The plan's lines as they were priced: for each invoice's 8, or for the 16 together.
    const method = (how: string, lines: string) => `plan inc applied to ${how}: ${lines}; minus the invoiced usage amount`;
    expect(usageAt(two(30, 45), 16)).toEqual([['usage_price', 'potential', `The invoice charges 0.75 for 16 units; plan inc prices them at 0.60${why}`, -15, method("each invoice's own quantity (2 invoices)", `${planLines(inc.model, '8')} + ${planLines(inc.model, '8')}`)]]);
    expect(usageAt(two(30, 70), 16)).toEqual([['usage_price', 'potential', `The invoice charges 1.00 for 16 units; plan inc prices them at 1.10 (11 units × 0.1, after 5 included; ${why.slice(2)}`, 10, method("the invoice's own quantity (16)", planLines(inc.model, '16'))]]);
  });

  it('lines for different parts of the period may hold a price change: potential; lines for the same part do not', () => {
    const part = (id: string, from: string, to: string) => line({ id, quantity: '5', amountMinor: 40, period: { start: `2026-01-${from}T00:00:00Z`, end: `2026-01-${to}T00:00:00Z` } });
    const at = (second: NormalizedInvoiceLine) => usageAt({ invoices: [inv({ lines: [part('1', '01', '15'), second] })] }, 10).map((d) => d.slice(0, 4));
    expect(at(part('2', '15', '31'))).toEqual([['usage_price', 'potential', 'The invoice charges 0.80 for 10 units; plan pu prices them at 1.00 (10 units × 0.1; billed on 2 lines for different parts of the period: a price change or a second subscription may explain it)', 20]]);
    expect(at(part('2', '01', '15'))).toEqual([['usage_price', 'confirmed', 'The invoice charges 0.80 for 10 units; plan pu prices them at 1.00 (10 units × 0.1)', 20]]);
  });

  it('a cent for each price line is how a provider rounds: potential, and said so; one more is a price', () => {
    const at = (...amounts: number[]) => usageAt({ invoices: [inv({ lines: amounts.map((amountMinor, i) => line({ id: String(i), quantity: String(10 / amounts.length), amountMinor })) })] }, 10).map((d) => d.slice(0, 4));
    expect(at(99)).toEqual([['rounding', 'potential', 'The invoice charges 0.99 for 10 units; plan pu prices them at 1.00 (10 units × 0.1; a rounding difference)', 1]]);
    expect(at(98)).toEqual([['usage_price', 'confirmed', 'The invoice charges 0.98 for 10 units; plan pu prices them at 1.00 (10 units × 0.1)', 2]]);
    expect(at(49, 49).map((d) => d[0])).toEqual(['rounding']);
    expect(at(48, 49).map((d) => d[0])).toEqual(['usage_price']);
    // No charge at all is not rounding, even when it should have been one cent.
    expect(usageAt({ invoices: [inv({ lines: [line({ quantity: '0.1', amountMinor: 0 })] })] }, 0.1).map((d) => d.slice(0, 2))).toEqual([['unbilled_overage', 'confirmed']]);
  });

  it('a line without a quantity is shown as one', () => {
    const { ctx } = check(base({ invoices: [inv({ lines: [line({ quantity: undefined, amountMinor: 50 })] })] }), { billed: { a: 10 } });
    expect(ctx.drafts.map((d) => d.evidence)).toEqual([[{ kind: 'invoice', ref: 'in_1/il_1', detail: 'usage: quantity ?, 0.50 USD' }]]);
  });
});

describe('checkInvoices: minimums, base fees and units that are not money, over several invoices', () => {
  const two = (a: NormalizedInvoiceLine[], b: NormalizedInvoiceLine[]) => [inv({ id: 'in_1', subscription: 's1', lines: a }), inv({ id: 'in_2', subscription: 's2', lines: b })];

  it('a wrong minimum on one of several usage invoices is potential; a plan with none is not checked', () => {
    const plan = { name: 'min', model: { currency: 'usd', minimumCharge: '50', usage: { type: 'per_unit' as const, unitPrice: '1' } } };
    const min = line({ id: 'm', kind: 'minimum', quantity: undefined, amountMinor: 1500 });
    const minimums = (p: typeof plan | typeof perUnit, amountMinor: number) => check(base({ plan: p, invoices: two([line({ amountMinor }), min], [line({ amountMinor })]) }), { billed: { a: 20 } }).ctx.drafts.filter((d) => d.key === 'minimum').map((d) => [decided(d).confidence, d.amountMinor]);
    expect(minimums(plan, 1000)).toEqual([['potential', 1500]]);
    expect(minimums(perUnit, 100)).toEqual([]);
  });

  it('two subscriptions each charge the base fee once', () => {
    const plan = { name: 'fee', model: { currency: 'usd', baseFee: '20', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
    const fee = (amountMinor: number) => line({ id: 'b', kind: 'base_fee', quantity: undefined, amountMinor });
    const fees = (second: number) => check(base({ plan, invoices: two([line({}), fee(2000)], [line({}), fee(second)]) }), { billed: { a: 20 } }).ctx.drafts.map((d) => [d.key, d.expected, d.actual]);
    expect(fees(2000)).toEqual([]);
    expect(fees(1500)).toEqual([['base-fee', '4000', '3500']]);
  });

  it('late events are confirmed with every usage line they are missing from', () => {
    const late = draft(2);
    check(base({ invoices: [inv({ lines: [line({ quantity: '5', amountMinor: 50 }), line({ id: 'il_2', quantity: '5', amountMinor: 50 })] })] }), { billed: { a: 12 }, late: new Map([['a', [late]]]) });
    expect(late.evidence[0]!.ref).toBe('in_1/il_1, in_1/il_2');
  });

  it('usage charged in another unit: its charge is not compared, and the note counts the customers and names the units', () => {
    const note = (units: Record<string, string>) => check(base({ invoices: Object.entries(units).map(([customer, amountUnit]) => inv({ id: customer, customer, lines: [line({ amountMinor: 0, amountUnit })] })) }), { billed: Object.fromEntries(Object.keys(units).map((c) => [c, 10])) }).ctx;
    const one = note({ a: 'tokens' });
    expect(one.drafts).toEqual([]);
    expect(one.notChecked[0]).toMatch(/^Usage charged in "tokens" \(not money\) for 1 customer: .* and neither are that customer's minimum charge, agreed discount/);
    expect(note({ a: 'tokens', b: 'credits', c: 'tokens' }).notChecked[0]).toMatch(/^Usage charged in "tokens", "credits" \(not money\) for 3 customers: .* and neither are those customers' minimum charge, agreed discount/);
    expect(check(base({ invoices: [inv({})] }), { billed: { a: 10 } }).ctx.notChecked).toEqual(['Discounts, credits, proration and tax on invoices are not compared with the plan.']);
  });
});

describe('checkInvoices: a customer billed on several subscriptions, each priced on its own', () => {
  // 0.10 a unit up to 100, 0.05 beyond, starting again on each subscription: 150 units are 12.50 on one, 15.00 as 75 and 75.
  const tiered = { name: 'tiers', model: { currency: 'usd', usage: { type: 'graduated' as const, tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf' as const, unitPrice: '0.05' }] } } };
  const priced = (lines: NormalizedInvoiceLine[], over: Partial<AssuranceInput> = {}) => {
    const { ctx } = check(base({ plan: tiered, invoices: [inv({ lines })], billedApart: { a: { parts: ['s1', 's2'] } }, ...over }), { ledger: { a: 150 }, billed: { a: 150 } });
    return ctx.drafts.filter((d) => d.key === 'usage-amount').map((d) => [plain(d).confidence, d.title, d.amountMinor]);
  };
  const unsaid = 'billed on 2 subscriptions, each priced on its own, and the invoice does not say which of them these units are on: priced on each, they may cost more or less';

  it('lines that do not say which subscription they bill: the plan\'s price for the units together is not confirmed', () => {
    // Priced as one, 13.00 is 0.50 too much; as 75 and 75 it is 2.00 too little.
    expect(priced([line({ quantity: '150', amountMinor: 1300 })])).toEqual([['potential', `The invoice charges 13.00 for 150 units; plan tiers prices them at 12.50 (${unsaid})`, -50]]);
    expect(priced([line({ quantity: undefined, amountMinor: 1300 })])).toEqual([['potential', `The invoice charges 13.00 for 150 units; plan tiers prices them at 12.50 (${unsaid})`, -50]]);
    expect(priced([line({ quantity: undefined, amountMinor: 1300 })], { billedApart: { a: { parts: ['s1', 's2'], counted: { s1: '75', s2: '75' } } } })[0]![0]).toBe('potential');
    expect(priced([line({ quantity: '100', amountMinor: 1000, subscription: 's1' }), line({ id: 'il_2', quantity: '50', amountMinor: 600 })])[0]![0]).toBe('potential');
  });

  it('lines that each name theirs: priced on each, and a charge that is the plan\'s says nothing', () => {
    expect(priced([line({ quantity: '75', amountMinor: 750, subscription: 's1' }), line({ id: 'il_2', quantity: '75', amountMinor: 750, subscription: 's2' })])).toEqual([]);
    expect(priced([line({ quantity: '100', amountMinor: 1000, subscription: 's1' }), line({ id: 'il_2', quantity: '50', amountMinor: 500, subscription: 's2' })])).toEqual([]);
  });

  it('one subscription: the lines need not name it', () => {
    const { ctx } = check(base({ plan: tiered, invoices: [inv({ lines: [line({ quantity: '150', amountMinor: 1300 })] })] }), { ledger: { a: 150 }, billed: { a: 150 } });
    expect(ctx.drafts.filter((d) => d.key === 'usage-amount').map((d) => [plain(d).confidence, d.title])).toEqual([['confirmed', 'The invoice charges 13.00 for 150 units; plan tiers prices them at 12.50']]);
  });
});
