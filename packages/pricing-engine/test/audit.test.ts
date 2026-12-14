/**
 * The worked examples of docs/pricing-engine.md, one test each, so the documentation cannot drift from the engine.
 */
import { describe, expect, it } from 'vitest';
import { calculateInvoice, defaultMinorUnitDigits, type PricingModel } from '../src/index.js';

const perUnit = (unitPrice: string, extra: Partial<PricingModel> = {}): PricingModel => ({ currency: 'usd', usage: { type: 'per_unit', unitPrice }, ...extra });

describe('effective unit price: usage charges per unit consumed (totalUsage)', () => {
  it('counts free allowance in the denominator: the customer consumed it', () => {
    // 1,000 units, 800 free, 200 billed at 0.05 = 10.00. Per consumed unit 0.01; per billed unit 0.05.
    const inv = calculateInvoice(perUnit('0.05', { includedUnits: '800' }), { usage: '1000' });
    expect(inv).toMatchObject({ billableUnits: '200', total: '10.00', effectiveUnitPrice: '0.01' });
  });

  it('counts units over the cap: they were consumed and not charged, which is what the cap costs', () => {
    const inv = calculateInvoice(perUnit('0.05', { maxBillableUnits: '500' }), { usage: '1000' });
    expect(inv).toMatchObject({ cappedUsage: '500', unitsOverLimit: '500', total: '25.00', effectiveUnitPrice: '0.025' });
  });

  it('is defined when the allowance covers everything (billableUnits would divide by zero)', () => {
    expect(calculateInvoice(perUnit('0.05', { includedUnits: '1000' }), { usage: '400' }).effectiveUnitPrice).toBe('0');
    expect(calculateInvoice(perUnit('0.05'), { usage: '0' }).effectiveUnitPrice).toBeNull();
  });

  it('leaves out the base fee, the minimum adjustment and credit: they are not usage charges', () => {
    const inv = calculateInvoice(perUnit('0.01', { baseFee: '49', minimumCharge: '100' }), { usage: '1000', credits: '5' });
    expect(inv).toMatchObject({ subtotal: '100.00', total: '95.00', effectiveUnitPrice: '0.01' });
  });
});

describe('tier ranges in words that hold for fractional quantities', () => {
  const tiers = [{ upTo: '100', unitPrice: '0.10' }, { upTo: '500', unitPrice: '0.08' }, { upTo: 'inf' as const, unitPrice: '0.05' }];

  it('graduated: 100.5 units put 0.5 in "over 100, up to 500" (it used to say "101–500")', () => {
    expect(calculateInvoice({ currency: 'usd', usage: { type: 'graduated', tiers } }, { usage: '100.5' }).lines.map((l) => l.description)).toEqual([
      'Tier 1 (up to 100): 100 units × 0.1',
      'Tier 2 (over 100, up to 500): 0.5 units × 0.08',
    ]);
  });

  it('volume: a fractional usage just past a bound is in the next tier, and its range says so', () => {
    expect(calculateInvoice({ currency: 'usd', usage: { type: 'volume', tiers } }, { usage: '500.001' }).lines[0]!.description)
      .toBe('Volume tier 3 (over 500) applied to all 500.001 units × 0.05');
    expect(calculateInvoice({ currency: 'usd', usage: { type: 'volume', tiers } }, { usage: '500' }).lines[0]!.description)
      .toBe('Volume tier 2 (over 100, up to 500) applied to all 500 units × 0.08');
  });

  it('a tier ending below one unit reads correctly (it used to say "1–0.5")', () => {
    const inv = calculateInvoice({ currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: '0.5', unitPrice: '0' }, { upTo: 'inf', unitPrice: '2' }] } }, { usage: '0.75' });
    expect(inv.lines.map((l) => l.description)).toEqual(['Tier 1 (up to 0.5): 0.5 units × 0', 'Tier 2 (over 0.5): 0.25 units × 2']);
  });

  it('a single open tier is "all units", and tiny or huge numbers are never in exponent notation', () => {
    const inv = calculateInvoice({ currency: 'usd', minorUnitDigits: 6, usage: { type: 'graduated', tiers: [{ upTo: 'inf', unitPrice: '0.000000000001' }] } }, { usage: '0.0000000000000000000000000000001' });
    expect(inv.lines[0]!.description).toBe('Tier 1 (all units): 0.0000000000000000000000000000001 units × 0.000000000001');
    expect(inv.lines[0]!.exactAmount).toBe('0.0000000000000000000000000000000000000000001');
    expect(inv.totalUsage).toBe('0.0000000000000000000000000000001');
  });
});

describe('currency: minor-unit digits default to how Stripe counts the currency', () => {
  it('JPY without minorUnitDigits is priced in whole yen (it used to be priced in hundredths)', () => {
    const inv = calculateInvoice({ currency: 'jpy', usage: { type: 'per_unit', unitPrice: '1.5' } }, { usage: '3' });
    expect(inv).toMatchObject({ total: '5', totalMinor: 5 }); // 4.5 yen, half up
  });

  it('KWD in thousandths; UGX and ISK in hundredths, as Stripe writes them; a custom unit in hundredths', () => {
    expect([defaultMinorUnitDigits('kwd'), defaultMinorUnitDigits('UGX'), defaultMinorUnitDigits('isk'), defaultMinorUnitDigits('cre'), defaultMinorUnitDigits('iqd')]).toEqual([3, 2, 2, 2, 2]);
  });

  it('minorUnitDigits set on the plan always wins (a provider that counts ISK as ISO 4217 does)', () => {
    expect(calculateInvoice({ currency: 'isk', minorUnitDigits: 0, usage: { type: 'per_unit', unitPrice: '1' } }, { usage: '7' }).totalMinor).toBe(7);
  });

  it('any three lowercase letters is accepted; anything else is refused', () => {
    expect(calculateInvoice(perUnit('1', { currency: 'cre' }), { usage: '2' }).total).toBe('2.00');
    for (const bad of ['USD', 'us', 'usdc', 'u$d', '']) expect(() => calculateInvoice(perUnit('1', { currency: bad }), { usage: '1' })).toThrow(/lowercase ISO code/);
  });
});

describe('credit rounding: the balance is rounded DOWN to whole minor units', () => {
  it.each([
    // [currency, digits, credit balance, subtotal usage, applied, remaining]
    ['usd', 2, '10.009', '20', '10.00', '0.009'],
    ['usd', 2, '0.004', '20', '0.00', '0.004'],
    ['usd', 2, '0.005', '20', '0.00', '0.005'], // half up would apply 0.01 from a 0.005 balance
    ['usd', 2, '50', '20', '20.00', '30'],
    ['jpy', 0, '99.9', '500', '99', '0.9'],
    ['kwd', 3, '1.2345', '20', '1.234', '0.0005'],
  ] as const)('%s: %s of credit on a subtotal of %s', (currency, d, credits, usage, applied, remaining) => {
    const inv = calculateInvoice({ currency, minorUnitDigits: d, usage: { type: 'per_unit', unitPrice: '1' } }, { usage, credits });
    expect(inv.creditsApplied).toBe(applied);
    expect(inv.creditsRemaining).toBe(remaining);
  });
});
