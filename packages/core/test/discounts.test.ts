import { describe, expect, it } from 'vitest';
import type { NormalizedInvoice } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
const plan = { name: 'p', model: { currency: 'usd', baseFee: '49', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const invoice = (customer: string, discountMinor: number): NormalizedInvoice => ({
  id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', source: 'invoices.json', totalMinor: 4900 + 10000 - discountMinor,
  lines: [
    { id: 'base', kind: 'base_fee', amountMinor: 4900 },
    { id: 'usage', kind: 'usage', quantity: '1000', amountMinor: 10000 },
    ...(discountMinor ? [{ id: 'disc', kind: 'discount' as const, amountMinor: -discountMinor }] : []),
  ],
});
const run = (discounts: Record<string, number>, terms?: Record<string, { discountPercent: string }>) => reconcileRevenue({
  period, plan, aggregation: 'sum', detectedAt: '2026-03-05T00:00:00Z',
  usage: Object.keys(discounts).map((c, i) => ({ id: `e${i}`, customer: c, quantity: '1000', timestamp: '2026-02-10T00:00:00Z' })),
  invoices: Object.entries(discounts).map(([c, d]) => invoice(c, d)), invoicesSource: 'invoices.json',
  ...(terms ? { customerTerms: terms, customerTermsSource: 'terms.csv' } : {}),
});

describe('agreed discounts (customer terms)', () => {
  it('matches within a cent, flags too much and too little as potential, priced as the difference', () => {
    // 10% of 149.00 = 14.90. acme gets 14.90 (right), bolt 29.80 (a 20% coupon), cobalt 14.89 (rounding: fine), delta none.
    const r = run({ acme: 1490, bolt: 2980, cobalt: 1489, delta: 0 }, { acme: { discountPercent: '10' }, bolt: { discountPercent: '10' }, cobalt: { discountPercent: '10' }, delta: { discountPercent: '10' } });
    const found = r.discrepancies.filter((d) => d.cause === 'wrong_discount').map((d) => [d.customer, d.confidence, d.impact.amountMinor, d.recovery?.action]);
    expect(found).toEqual([['bolt', 'potential', 1490, 'invoice_item'], ['delta', 'potential', -1490, 'credit']]);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
    expect(r.notChecked.join('\n')).toContain('Discounts are checked against the agreed terms for 4 customers');
  });

  it('without terms, discounts are only reported as not compared', () => {
    const r = run({ acme: 2980 });
    expect(r.discrepancies).toEqual([]);
    expect(r.notChecked.join('\n')).toContain('Discounts, credits, proration and tax on invoices are not compared with the plan (these invoices carry discounts 29.80 USD)');
  });
});
