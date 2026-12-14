import { describe, expect, it } from 'vitest';
import { reconcileRevenue, type AssuranceInput, type NormalizedInvoice } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const usage = [{ id: 'e1', customer: 'acme', quantity: '1000', timestamp: '2026-01-10T00:00:00Z' }];
const inv = (creditMinor: number, discountMinor = 0): NormalizedInvoice => ({
  id: 'in_1', customer: 'acme', period, currency: 'usd', status: 'paid', source: 'invoices.json', totalMinor: 10000 - creditMinor - discountMinor,
  lines: [
    { id: 'u', kind: 'usage', quantity: '1000', amountMinor: 10000 },
    ...(discountMinor ? [{ id: 'd', kind: 'discount' as const, amountMinor: -discountMinor }] : []),
    ...(creditMinor ? [{ id: 'c', kind: 'credit' as const, amountMinor: -creditMinor }] : []),
  ],
});
const run = (invoice: NormalizedInvoice, balance: { balance: string; expiresAt?: string }) => reconcileRevenue({
  period, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z', rules: { provider: 'stripe' },
  invoices: [invoice], invoicesSource: 'invoices.json', creditBalances: { acme: balance }, creditBalancesSource: 'credits.csv',
} as AssuranceInput);
const credit = (r: ReturnType<typeof run>) => r.discrepancies.filter((d) => d.cause.startsWith('credit_'));

describe('prepaid credit', () => {
  it('passes when the invoice uses the balance, up to the usage', () => {
    expect(credit(run(inv(3000), { balance: '30' }))).toEqual([]); // 30 of credit, 100 of usage: 30 applies
    expect(credit(run(inv(10000), { balance: '250' }))).toEqual([]); // more credit than usage: all usage covered
  });

  it('flags credit used beyond the balance as potential under-billing, priced', () => {
    const [d] = credit(run(inv(8000), { balance: '30' }));
    expect(d).toMatchObject({ cause: 'credit_overapplied', confidence: 'potential', impact: { amountMinor: 5000, direction: 'under_billed' } });
    expect(d!.title).toContain('at most 30.00 applies');
    expect(d!.recovery.text).toMatch(/^Not proven yet/);
  });

  it('flags credit not used while the balance lasted as potential over-billing', () => {
    const [d] = credit(run(inv(0), { balance: '40' }));
    expect(d).toMatchObject({ cause: 'credit_not_applied', confidence: 'potential', impact: { amountMinor: -4000, direction: 'over_billed' } });
    expect(d!.recovery.text).toBe('Not proven yet: confirm it with the provider first. Once confirmed: Credit 40.00 USD to acme (a credit note or a balance adjustment). If the period\'s invoice is still open (not paid or void), Stripe can instead replace it with a revised invoice that carries the correction; for subscription invoices, revisions are in public preview and need flexible billing mode with send_invoice collection.');
  });

  it('applies credit after discounts, and treats credit that expired before the period as none', () => {
    expect(credit(run(inv(8000, 2000), { balance: '500' }))).toEqual([]); // 100 usage - 20 discount = 80 covered
    expect(credit(run(inv(0), { balance: '40', expiresAt: '2025-12-01T00:00:00Z' }))).toEqual([]);
    expect(credit(run(inv(1000), { balance: '40', expiresAt: '2025-12-01T00:00:00Z' }))[0]!.cause).toBe('credit_overapplied');
  });

  it('does not judge credit that expires inside the period, and says so', () => {
    const r = run(inv(0), { balance: '40', expiresAt: '2026-01-15T00:00:00Z' });
    expect(credit(r)).toEqual([]);
    expect(r.notChecked.join(' ')).toMatch(/expires inside the period/);
  });
});
