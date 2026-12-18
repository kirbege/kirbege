import { describe, expect, it } from 'vitest';
import { parseLedger, plansBilled, type AssuranceInput, type NormalizedInvoice, type PlanRef } from '../src/index.js';
import { reconcileRevenue } from './known.js';

/** The plan a customer's invoices bill: only where they say one (2026-12-16 review: every reader took one of several). */
describe('plansBilled', () => {
  const PRO: PlanRef = { plan: 'pro', usage: 'tokens' };
  const BASIC: PlanRef = { plan: 'basic', usage: 'tokens' };

  it.each([['pro first', [PRO, BASIC]], ['basic first', [BASIC, PRO]]])('two plans on one metric are never guessed between, %s', (_n, links) => {
    const p = plansBilled('Lago', links);
    p.bills('acme', 'tokens', { quantity: '10' });
    const r = p.settle(['acme']);
    expect(r.customerPlans).toEqual({});
    expect(r.priceUnknown.acme).toMatch(/plans (pro, basic|basic, pro) are billed under the same Lago reference \(tokens\).*--customer-plans/);
  });

  it('the provider\'s own code for the plan settles it, and one no plan is linked to leaves it open', () => {
    const p = plansBilled('Lago', [{ ...PRO, code: 'pro_v2' }, { ...BASIC, code: 'basic' }, { plan: 'old', usage: 'tokens' }]);
    p.bills('a', 'tokens', { codes: ['basic'] });
    p.bills('b', 'tokens', { codes: ['free'] });
    expect(p.settle()).toEqual({ customerPlans: { a: 'basic', b: 'old' }, priceUnknown: {} });
    const q = plansBilled('Lago', [{ ...PRO, code: 'pro_v2' }]);
    q.bills('c', 'tokens', { codes: ['free'] });
    expect(q.settle().priceUnknown.c).toBe('Lago bills them on plan free, which no plan in the config is linked to');
  });

  it('the fee billed beside the usage settles it, also on an invoice with no usage line', () => {
    const p = plansBilled('Stripe', [{ ...PRO, fee: 'price_pro' }, { ...BASIC, fee: 'price_basic' }]);
    p.bills('a', 'tokens');
    p.billsFee('a', 'price_basic');
    p.billsFee('b', 'price_pro');
    const r = p.settle(['a', 'b', 'c']);
    expect(r.customerPlans).toEqual({ a: 'basic', b: 'pro' });
    expect(r.priceUnknown.c).toContain('bills no usage, so it does not say which of the plans (pro, basic) is theirs');
  });

  it('a line of 0 units does not make a second plan, and two that bill units do', () => {
    const links: PlanRef[] = [{ plan: 'pro', usage: 'p1' }, { plan: 'basic', usage: 'p2' }];
    const p = plansBilled('Stripe', links);
    p.bills('a', 'p1', { quantity: '0' });
    p.bills('a', 'p2', { quantity: '5' });
    p.bills('b', 'p1', { quantity: '3' });
    p.bills('b', 'p2', { quantity: '5' });
    const r = p.settle();
    expect(r.customerPlans).toEqual({ a: 'basic' });
    expect(r.priceUnknown.b).toContain('bill several plans for the period (pro, basic)');
  });
});

/** Subscriptions (3scale: applications) counted and priced one by one: tiers and allowances start again on each. */
describe('a customer billed on several subscriptions', () => {
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const FREE_1000 = { currency: 'usd', includedUnits: '1000', usage: { type: 'per_unit' as const, unitPrice: '0.01' } };
  const TIERS = { currency: 'usd', usage: { type: 'graduated' as const, tiers: [{ upTo: '1000', unitPrice: '0.10' }, { upTo: 'inf' as const, unitPrice: '0.05' }] } };
  const line = (subscription: string, quantity: string, amountMinor: number) => ({ id: `l_${subscription}`, kind: 'usage' as const, quantity, amountMinor, subscription });
  const run = (model: AssuranceInput['plan']['model'], o: { used: number; counted?: Record<string, string>; parts?: string[]; lines?: NormalizedInvoice['lines'] | null; more?: Partial<AssuranceInput> }) => reconcileRevenue({
    period, aggregation: 'sum', plan: { name: 'pro', model }, usage: parseLedger(`id,customer,quantity,timestamp\ne1,acme,${o.used},2026-01-10T00:00:00Z\n`), detectedAt: '2026-03-01T00:00:00Z',
    ...(o.counted ? { providerTotals: { acme: String(Object.values(o.counted).reduce((s, x) => s + Number(x), 0)) } } : {}),
    billedApart: { acme: { parts: o.parts ?? Object.keys(o.counted ?? {}), ...(o.counted ? { counted: o.counted } : {}) } },
    ...(o.lines === null ? { invoices: [] } : { invoices: [{ id: 'inv', customer: 'acme', period, currency: 'usd', status: 'paid', lines: o.lines ?? [], totalMinor: (o.lines ?? []).reduce((s, l) => s + l.amountMinor, 0) }] }),
    ...o.more,
  });
  const says = (r: ReturnType<typeof run>) => r.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]);

  it('each on its own tiers is the plan\'s price: 1,500 and 1,500 at 125.00 each', () => {
    const r = run(TIERS, { used: 3000, counted: { a: '1500', b: '1500' }, lines: [line('a', '1500', 12500), line('b', '1500', 12500)] });
    expect(says(r)).toEqual([]);
    expect(r.customers[0]).toMatchObject({ expectedChargeMinor: 25000, invoicedTotalMinor: 25000 });
    expect(r.customers[0]!.priceUnknown).toBeUndefined();
  });

  it('800 inside an allowance with no line, beside 5,000 billed 40.00', () => {
    expect(says(run(FREE_1000, { used: 5800, counted: { a: '800', b: '5000' }, lines: [line('b', '5000', 4000)] }))).toEqual([]);
    // The same invoice, with nothing read that says what each counted: no proof of a loss.
    expect(says(run(FREE_1000, { used: 5800, parts: ['a', 'b'], lines: [line('b', '5000', 4000)] })).filter(([c]) => c === 'confirmed')).toEqual([]);
  });

  it('two of 800 inside their allowance, both billed 0.00, or with no line and no invoice at all', () => {
    expect(says(run(FREE_1000, { used: 1600, counted: { a: '800', b: '800' }, lines: [line('a', '800', 0), line('b', '800', 0)] }))).toEqual([]);
    expect(says(run(FREE_1000, { used: 1600, counted: { a: '800', b: '800' }, lines: [] }))).toEqual([]);
    expect(says(run(FREE_1000, { used: 1600, counted: { a: '800', b: '800' }, lines: null }))).toEqual([]);
  });

  it('usage that should have had a line is still found, with no amount guessed', () => {
    const r = run(FREE_1000, { used: 7000, counted: { a: '2000', b: '5000' }, lines: [line('b', '5000', 4000)] });
    expect(says(r)).toEqual([['confirmed', 'invoice_quantity', null]]);
    expect(r.discrepancies[0]!.impact.method).toContain('billed on 2 subscriptions');
    expect(r.notChecked.join('\n')).toContain('What single units are worth for 1 customer billed on several subscriptions (acme: 2)');
  });

  it('a wrong price on one of them is potential: it may be on another plan', () => {
    expect(says(run(TIERS, { used: 3000, counted: { a: '1500', b: '1500' }, lines: [line('a', '1500', 12500), line('b', '1500', 9500)] }))).toEqual([['potential', 'usage_price', 3000]]);
  });

  it('no invoice at all is what each one costs on its own, and on a plan with one price for every unit nothing changes', () => {
    expect(says(run(FREE_1000, { used: 5800, counted: { a: '800', b: '5000' }, lines: null }))).toEqual([['potential', 'missing_invoice', 4000]]);
    const flat = { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.01' } };
    expect(says(run(flat, { used: 3000, counted: { a: '1000', b: '2000' }, lines: [line('a', '1000', 1000)] }))).toEqual([['confirmed', 'invoice_quantity', 2000]]);
  });

  it('a minimum charge may be due on each: the one the plan names is only to investigate', () => {
    const r = run({ currency: 'usd', minimumCharge: '50', usage: { type: 'per_unit', unitPrice: '0.01' } }, { used: 3000, counted: { a: '1000', b: '2000' },
      lines: [line('a', '1000', 1000), line('b', '2000', 2000), { id: 'm1', kind: 'minimum', amountMinor: 4000 }, { id: 'm2', kind: 'minimum', amountMinor: 3000 }] });
    expect(says(r).filter(([c]) => c !== 'investigate')).toEqual([]);
  });

  it('on a plan that is not known, a subscription with no line is no proof either', () => {
    const r = run(FREE_1000, { used: 7000, counted: { a: '2000', b: '5000' }, lines: [line('b', '5000', 4000)], more: { priceUnknown: { acme: 'two plans fit' } } });
    expect(says(r)).toEqual([['potential', 'invoice_quantity', null]]);
    expect(r.customers[0]!.priceUnknown).toBe(true);
  });
});

describe('usage the plan charges nothing for', () => {
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const run = (used: number, counted: number | null, more: Partial<AssuranceInput> = {}) => reconcileRevenue({
    period, aggregation: 'sum', plan: { name: 'pro', model: { currency: 'usd', includedUnits: '1000', baseFee: '10', usage: { type: 'per_unit', unitPrice: '0.01' } } }, detectedAt: '2026-03-01T00:00:00Z',
    usage: parseLedger(`id,customer,quantity,timestamp\ne1,acme,${used},2026-01-10T00:00:00Z\n`), ...(counted === null ? {} : { providerTotals: { acme: String(counted) } }),
    invoices: [{ id: 'inv', customer: 'acme', period, currency: 'usd', status: 'paid', lines: [{ id: 'fee', kind: 'base_fee', amountMinor: 1000 }], totalMinor: 1000 }], ...more,
  }).discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]);

  it('is not missing from an invoice that has no line for it', () => {
    expect(run(600, 600)).toEqual([]);
    expect(run(600, null).filter(([c]) => c === 'confirmed')).toEqual([]);
  });
  it('and usage above the allowance with no line still is', () => {
    expect(run(1600, 1600)).toEqual([['confirmed', 'invoice_quantity', 600]]);
  });
  it('on a plan that is not known, an invoice with no usage line confirms nothing', () => {
    expect(run(1600, 1600, { priceUnknown: { acme: 'two plans fit' } })).toEqual([['potential', 'invoice_quantity', null]]);
  });
});
