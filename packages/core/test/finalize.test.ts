/**
 * How each finding is finished: its direction, severity, order, wording and the basis it states. Found by mutation
 * testing (`npm run mutation`): the amounts were tested, but a $0 finding called under-billed, a severity band off by
 * one, or a "last value" meter summed instead, passed unnoticed.
 */
import { describe, expect, it } from 'vitest';
import type { AssuranceInput, NormalizedInvoice } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
const perUnit = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const inv = (customer: string, qty: number, amountMinor = qty * 10): NormalizedInvoice => ({ id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', source: 'invoices.json', totalMinor: amountMinor,
  lines: [{ id: 'u', kind: 'usage', quantity: String(qty), amountMinor }] });
const ev = (id: string, customer: string, quantity: number, day = 2) => ({ id, customer, quantity: String(quantity), timestamp: `2026-02-${String(day).padStart(2, '0')}T00:00:00Z` });
const base = (usage: AssuranceInput['usage'], invoices: NormalizedInvoice[], extra: Partial<AssuranceInput> = {}): AssuranceInput => ({
  period, plan: perUnit, aggregation: 'sum', usage, usageSource: 'ledger.csv', invoices, invoicesSource: 'invoices.json', providerTotals: {}, providerSource: 'stripe',
  detectedAt: '2026-03-03T00:00:00Z', rules: { provider: 'stripe' }, ...extra,
});
const one = (r: ReturnType<typeof reconcileRevenue>, customer: string) => {
  const ds = r.discrepancies.filter((d) => d.customer === customer);
  expect(ds, customer).toHaveLength(1);
  return ds[0]!;
};

describe('direction and severity', () => {
  // Each customer: the provider counted what the ledger has; the invoice bills a different quantity.
  const run = (criticalAmount?: string) => reconcileRevenue(base(
    [ev('a1', 'a', 1000), ev('b1', 'b', 10), ev('c1', 'c', 5)],
    [inv('a', 0), inv('b', 9), inv('c', 6)],
    { providerTotals: { a: '1000', b: '10', c: '5' }, ...(criticalAmount ? { criticalAmount } : {}) },
  ));

  it('under-billed is positive, over-billed negative; confirmed findings are high, critical from the critical amount up', () => {
    const r = run();
    expect(one(r, 'a').impact).toMatchObject({ amountMinor: 10000, amount: '100.00', direction: 'under_billed' });
    expect(one(r, 'a').severity).toBe('critical'); // exactly the default 100 USD: critical
    expect(one(r, 'b').impact).toMatchObject({ amountMinor: 10, direction: 'under_billed' });
    expect(one(r, 'b').severity).toBe('high');
    expect(one(r, 'c').impact).toMatchObject({ amountMinor: -10, amount: '-0.10', direction: 'over_billed' });
    expect(one(r, 'c').severity).toBe('high');
  });

  it('the critical amount applies to over-billing too, and is inclusive', () => {
    const r = run('0.10');
    expect(one(r, 'b').severity).toBe('critical');
    expect(one(r, 'c').severity).toBe('critical');
    expect(run('0.11').discrepancies.find((d) => d.customer === 'b')!.severity).toBe('high');
  });

  it('a finding worth nothing is direction none and low, whatever its confidence', () => {
    // 100 units included: the invoice is 10 units short, inside the allowance, so it costs nothing.
    const plan = { name: 'p', model: { currency: 'usd', includedUnits: '100', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
    const r = reconcileRevenue(base([ev('z1', 'z', 50)], [inv('z', 40, 0)], { plan, providerTotals: { z: '50' } }));
    const d = one(r, 'z');
    expect(d.confidence).toBe('confirmed');
    expect(d.impact).toMatchObject({ amountMinor: 0, direction: 'none' });
    expect(d.severity).toBe('low');
  });

  it('potential findings are medium', () => {
    const r = reconcileRevenue(base([ev('m1', 'm', 10)], [], { providerTotals: { m: '10' } }));
    expect(one(r, 'm')).toMatchObject({ cause: 'missing_invoice', confidence: 'potential', severity: 'medium' });
  });
});

describe('order and wording', () => {
  it('sorts by customer, then category order, then key', () => {
    const r = reconcileRevenue(base([ev('b1', 'b', 10), ev('a1', 'a', 10), ev('a2', 'a', 10)], [inv('b', 9), inv('a', 19)], { providerTotals: { a: '20', b: '10' } }));
    const customers = r.discrepancies.map((d) => d.customer);
    expect(customers).toEqual([...customers].sort());
    expect(customers[0]).toBe('a');
  });

  it('uses the meter\'s unit word, and the customer\'s name from the map', () => {
    const r = reconcileRevenue(base([ev('b1', 'b', 10)], [inv('b', 9)], { providerTotals: { b: '10' }, unit: ' tokens ', customerNames: { b: 'Bolt Inc' } }));
    const d = one(r, 'b');
    expect(d.title).not.toMatch(/\bunits\b/);
    expect(d.title).toMatch(/tokens/);
    expect(d.customerName).toBe('Bolt Inc');
  });

  it('states the basis of a predicted outcome: verified rules, documented rules, or Kirbege\'s model', () => {
    const sent = [{ id: 'r1', customer: 'r', quantity: '10', timestamp: '2026-02-02T00:00:00Z', receivedAt: '2026-02-02T00:00:01Z', status: 'rejected' as const, message: 'rejected' }];
    const basis = (rules?: AssuranceInput['rules']) => {
      const r = reconcileRevenue(base([ev('r1', 'r', 10)], [inv('r', 0)], { submitted: sent, submittedSource: 'send.jsonl', providerTotals: undefined, providerSource: undefined, ...(rules ? { rules } : { rules: undefined }) }));
      const d = r.discrepancies.find((x) => x.customer === 'r' && x.evidence.some((e) => e.kind === 'model' && e.ref === 'meter model'))!;
      return d.evidence.find((e) => e.kind === 'model' && e.ref === 'meter model')!.detail;
    };
    expect(basis({ provider: 'stripe', verified: true })).toBe('outcome predicted by Stripe\'s rules, as confirmed in test mode');
    expect(basis({ provider: 'metronome' })).toBe('outcome predicted by Metronome\'s documented rules (not verified against a live account)');
    expect(basis()).toBe('outcome predicted by Kirbege\'s model of the provider\'s rules');
  });

  it("leaves another run's report as it was", () => {
    // That evidence was one object for every finding that cites the model, and each run rewrote it in place: a report
    // kept while another run was made said that run's basis (2026-12-17).
    const sent = [{ id: 'r1', customer: 'r', quantity: '10', timestamp: '2026-02-02T00:00:00Z', receivedAt: '2026-02-02T00:00:01Z', status: 'rejected' as const, message: 'rejected' }];
    const run = (rules?: AssuranceInput['rules']) => reconcileRevenue(base([ev('r1', 'r', 10)], [inv('r', 0)], { submitted: sent, submittedSource: 'send.jsonl', providerTotals: undefined, providerSource: undefined, ...(rules ? { rules } : { rules: undefined }) }));
    const model = (r: ReturnType<typeof run>) => r.discrepancies.flatMap((d) => d.evidence).filter((e) => e.kind === 'model' && e.ref === 'meter model').map((e) => e.detail);
    const first = run({ provider: 'stripe', verified: true });
    const second = run();
    expect([model(first), model(second)]).toEqual([['outcome predicted by Stripe\'s rules, as confirmed in test mode'], ['outcome predicted by Kirbege\'s model of the provider\'s rules']]);
  });
});

describe('meters that keep the last value', () => {
  it('compares the last recorded value, not the sum', () => {
    const r = reconcileRevenue(base([ev('s1', 's', 5, 2), ev('s2', 's', 8, 9)], [inv('s', 6)], { aggregation: 'last', providerTotals: { s: '6' } }));
    const c = r.customers.find((x) => x.customer === 's')!;
    expect(c.ledgerUsage).toBe('8');
    expect(r.discrepancies.filter((d) => d.customer === 's').reduce((t, d) => t + (d.impact.amountMinor ?? 0), 0)).toBe(20);
  });
});
