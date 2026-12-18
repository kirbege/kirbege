import { describe, expect, it } from 'vitest';
import type { AssuranceInput, CreditBalance, NormalizedInvoice } from '../src/index.js';
import { reconcileRevenue } from './known.js';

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
const run = (invoice: NormalizedInvoice, balance: CreditBalance, source = 'credits.csv') => reconcileRevenue({
  period, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z', rules: { provider: 'stripe' },
  invoices: [invoice], invoicesSource: 'invoices.json', creditBalances: { acme: balance }, creditBalancesSource: source,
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
    expect(d!.recovery.text).toBe('Not proven yet: check it before crediting anyone (the evidence says what it rests on). Once it holds: Credit 40.00 USD to acme (a credit note or a balance adjustment). If the period\'s invoice is still open (not paid or void), Stripe can instead replace it with a revised invoice that carries the correction; for subscription invoices, revisions are in public preview and need flexible billing mode with send_invoice collection.');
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

// 2026-12-16 review: usage 100.00 and a 49.00 fee, 10% off both. Credit is for usage: 90.00 of it applies, not 85.10.
describe('a discount on the fee does not reduce the usage credit can pay for', () => {
  const both = (creditMinor: number, on: 'told' | 'untold'): NormalizedInvoice => ({
    id: 'in_1', customer: 'acme', period, currency: 'usd', status: 'paid', source: 'invoices.json', totalMinor: 14900 - 1490 - creditMinor,
    lines: [
      { id: 'u', kind: 'usage', quantity: '1000', amountMinor: 10000 }, { id: 'f', kind: 'base_fee', amountMinor: 4900 },
      ...(on === 'told' ? [{ id: 'd1', kind: 'discount' as const, amountMinor: -1000, discountOn: 'usage' as const }, { id: 'd2', kind: 'discount' as const, amountMinor: -490, discountOn: 'other' as const }] : [{ id: 'd', kind: 'discount' as const, amountMinor: -1490 }]),
      ...(creditMinor ? [{ id: 'c', kind: 'credit' as const, amountMinor: -creditMinor }] : []),
    ],
  });
  const sources: [string, Partial<CreditBalance>][] = [['--credits', {}], ['the provider\'s grants', { asOfInvoices: true }]];
  it.each(sources)('%s', (_name, how) => {
    const balance = { balance: '500', ...how };
    const whole = run(both(9000, 'told'), balance);
    expect(credit(whole)).toEqual([]);
    expect(whole.notChecked.join('\n')).not.toContain('Prepaid credit for acme');
    expect(credit(run(both(0, 'told'), balance)).map((d) => [d.cause, d.impact.amountMinor])).toEqual([['credit_not_applied', -9000]]);
    // Nobody says what the discount was taken off: not compared, and said. With no discount, or usage only, it is.
    for (const applied of [0, 9000]) {
      const r = run(both(applied, 'untold'), balance);
      expect(credit(r)).toEqual([]);
      expect(r.notChecked.join('\n')).toContain('Prepaid credit for acme: the invoices take a discount off, and do not say how much of it is off the usage');
      expect(r.notChecked.join('\n')).not.toContain('Prepaid credit is checked for');
    }
    expect(credit(run(inv(0, 2000), balance)).map((d) => d.impact.amountMinor)).toEqual([-8000]);
  });
});

describe('prepaid credit read from the provider, as of the invoices', () => {
  const grants = [{ ref: 'cg_1', detail: 'credit grant of 40.00 USD: 40.00 left when the invoice was finalized, before it used any' }];
  const read = (invoice: NormalizedInvoice, balance: Omit<CreditBalance, 'asOfInvoices'>) => run(invoice, { ...balance, asOfInvoices: true }, 'Stripe credit grants');

  it('passes when the invoice uses what the grants held, up to the usage', () => {
    expect(credit(read(inv(4000), { balance: '40', grants }))).toEqual([]);
    expect(credit(read(inv(10000), { balance: '250', grants }))).toEqual([]);
    expect(read(inv(4000), { balance: '40', grants }).notChecked.join('\n')).toContain('Prepaid credit is checked for 1 customer against Stripe credit grants, as of the invoices\' finalization and on usage charges only');
  });

  it('usage billed while credit was there to use is potential over-billing, with the grants as evidence', () => {
    const [d, ...rest] = credit(read(inv(1000), { balance: '40', grants }));
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ cause: 'credit_not_applied', confidence: 'potential', impact: { amountMinor: -3000, direction: 'over_billed' } });
    expect(d!.title).toBe('acme had 40.00 of prepaid credit the invoice could use, and the invoices use 10.00 for 100.00 of usage: 30.00 was billed that the credit covered');
    expect(d!.evidence.map((e) => e.ref)).toEqual(['cg_1', 'in_1']);
    expect(d!.recovery.text).toMatch(/^Not proven yet: check it before crediting anyone/);
  });

  it('more credit on the invoice than the grants show is never a finding: the reading is off, and the report says so', () => {
    const r = read(inv(8000), { balance: '30', grants });
    expect(credit(r)).toEqual([]);
    expect(r.notChecked.join('\n')).toContain('Prepaid credit for acme: the invoices use 80.00 of credit, more than the 30.00 Kirbege reads from Stripe credit grants for 100.00 of this plan\'s usage');
    expect(r.notChecked.join('\n')).not.toContain('Prepaid credit is checked for');
  });

  it('credit the provider\'s rules kept from the invoice, while usage was paid for, is to investigate and never potential', () => {
    const held = [{ ref: 'cg_late', detail: 'credit grant of 50.00 USD: 50.00 left when the invoice was finalized, before it used any. Not usable on this invoice: it takes effect on 2026-02-10, after the invoice\'s period ends (2026-02-01)' }];
    const [d, ...rest] = credit(read(inv(0), { balance: '0', held: '50', grants: held }));
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ cause: 'credit_held_back', confidence: 'investigate' });
    expect(d!.title).toBe('acme paid 100.00 for usage while holding 50.00 of prepaid credit that the provider\'s rules kept from this invoice');
    expect(d!.recovery).toMatchObject({ action: 'investigate' });
    expect(d!.recovery.text).toContain('if it was meant for a later period, nothing is owed');
    // Nothing paid for usage: holding other credit is not worth a look.
    expect(credit(read(inv(10000), { balance: '100', held: '50', grants: held }))).toEqual([]);
  });

  it('credit held in another currency is named and never priced: its amount is not money in the run\'s currency', () => {
    const yen = [{ ref: 'cg_jpy', detail: 'credit grant of 5000 JPY: 5000 left when the invoice was finalized, before it used any. Not usable on this invoice: it is in JPY and the invoice in USD' }];
    const [d, ...rest] = credit(read(inv(0), { balance: '0', heldOtherCurrencies: ['JPY'], grants: yen }));
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ cause: 'credit_held_back', confidence: 'investigate', expected: 'usd', actual: 'jpy' });
    expect(d!.title).toBe('acme paid 100.00 for usage while holding prepaid credit in JPY, which the provider\'s rules kept from this invoice in USD');
    expect(d!.impact).toMatchObject({ amountMinor: null, amount: null, method: 'Not priced: the credit held is in another currency (JPY). To investigate: the grant may be meant for other invoices, or made in the wrong currency' });
    expect(d!.recovery.text).toContain('credit the customer for the usage it should have covered; if it was meant for a later period, nothing is owed');
    // Beside credit held in the run's currency, only that credit is an amount.
    const [both] = credit(read(inv(0), { balance: '0', held: '30', heldOtherCurrencies: ['JPY'], grants: yen }));
    expect(both!.title).toBe('acme paid 100.00 for usage while holding 30.00 of prepaid credit (and credit in JPY) that the provider\'s rules kept from this invoice');
    expect(both!.impact).toMatchObject({ amountMinor: -3000, amount: '-30.00' });
    expect(both!.impact.method).toContain('credit in JPY is not added in');
  });
});

describe('usage charged in a unit that is not money (a Metronome custom pricing unit)', () => {
  const unitInvoice = (quantity: string): NormalizedInvoice => ({
    id: 'in_1', customer: 'acme', period, currency: 'usd', status: 'finalized', source: 'Metronome invoices', totalMinor: 3500,
    lines: [
      { id: '1', kind: 'usage', quantity, amountMinor: 0, amountUnit: 'cloud consumption units' },
      { id: '2', kind: 'other', amountMinor: 0, amountUnit: 'cloud consumption units' },
      { id: '3', kind: 'other', amountMinor: 3500 },
    ],
  });
  const unitRun = (quantity: string, provider: string) => reconcileRevenue({
    period, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z', rules: { provider: 'metronome' },
    providerTotals: { acme: provider }, providerSource: 'Metronome usage',
    invoices: [unitInvoice(quantity)], invoicesSource: 'Metronome invoices',
    priceUnknown: { acme: 'the usage is charged in "cloud consumption units", a custom pricing unit, not in money' },
  } as AssuranceInput);

  it('compares no charge: a zero amount in money is not a missing or wrong price', () => {
    const r = unitRun('1000', '1000');
    expect(r.discrepancies).toEqual([]);
    expect(r.notChecked.join('\n')).toContain('Usage charged in "cloud consumption units" (not money) for 1 customer: the invoiced quantity is compared; the charge, and how prepaid amounts in that unit were drawn down or converted to money, are not, and neither are that customer\'s minimum charge, agreed discount, prepaid credit and commitments, which are worked out from the usage charge.');
  });

  it('checks no discount, prepaid credit or commitment for that customer: each is worked out from a usage charge in money, and there is none', () => {
    // A fiat commit paying the conversion line, an agreed discount and a commitment ending in the period: with the
    // usage charge read as 0, each would be a finding (credit over-applied, a wrong discount, a missing true-up).
    const withTerms = (lines: NormalizedInvoice['lines']) => reconcileRevenue({
      period, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z', rules: { provider: 'metronome' },
      providerTotals: { acme: '1000' }, providerSource: 'Metronome usage',
      invoices: [{ id: 'in_1', customer: 'acme', period, currency: 'usd', status: 'finalized', source: 'Metronome invoices', totalMinor: 1000, lines }], invoicesSource: 'Metronome invoices',
      creditBalances: { acme: { balance: '50' } }, creditBalancesSource: 'Metronome contracts',
      customerTerms: { acme: { discountPercent: '10' } }, customerTermsSource: 'terms.csv',
      commitments: { acme: [{ id: 'k1', name: 'Annual', amountMinor: 100000, termEnd: '2026-02-01T00:00:00Z', usedBeforeMinor: 0, trueUpMinor: null, source: 'Metronome contracts' }] },
    } as AssuranceInput);
    const money = [{ id: '3', kind: 'other' as const, amountMinor: 3500 }, { id: '4', kind: 'credit' as const, amountMinor: -2500 }];
    const unit = withTerms([{ id: '1', kind: 'usage', quantity: '1000', amountMinor: 0, amountUnit: 'cloud consumption units' }, ...money]);
    expect(unit.discrepancies.map((d) => d.cause)).toEqual([]);
    // The same invoice with the usage charged in money is checked on all three, so the test would notice the guard going.
    const fiat = withTerms([{ id: '1', kind: 'usage', quantity: '1000', amountMinor: 10000 }, ...money]);
    expect(fiat.discrepancies.map((d) => d.cause).sort()).toEqual(['commitment_shortfall', 'credit_not_applied', 'wrong_discount']);
  });

  it('still finds a quantity counted above the records, with no amount priced from the plan', () => {
    const r = unitRun('1600', '1600'); // the ledger has 1000
    const d = r.discrepancies.find((x) => x.customer === 'acme' && x.impact.direction !== 'none');
    expect(r.discrepancies.length).toBeGreaterThan(0);
    expect(r.discrepancies.every((x) => x.confidence !== 'confirmed' || x.impact.amountMinor === null)).toBe(true);
    expect(r.discrepancies.some((x) => x.category === 'not_in_ledger' && x.confidence === 'potential')).toBe(true);
    expect(d?.impact.amountMinor ?? null).toBeNull();
  });
  it('a shortfall or a quantity off, in units, is potential: what it is worth to them in money is not known', () => {
    for (const [quantity, counted, cause] of [['900', '900', 'provider_shortfall'], ['900', '1000', 'invoice_quantity']]) {
      const [d, ...rest] = unitRun(quantity!, counted!).discrepancies;
      expect([rest, d!.cause, d!.confidence, d!.notKnown, d!.impact.amountMinor]).toEqual([[], cause, 'potential', ['pricing'], null]);
      expect(d!.evidence.at(-1)!.detail).toBe('potential, not confirmed: what a difference is worth under this pricing is not known (their usage is charged in "cloud consumption units", not in money)');
    }
  });
});
