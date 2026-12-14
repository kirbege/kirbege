/**
 * The invoice lines exactly as a person reads them, and the input checks, pinned field by field. Found by mutation
 * testing (`npm run mutation`): the amounts were tested, but a wrong tier number, a missing unit price, a dropped
 * check or a broken explanation passed unnoticed.
 */
import { describe, expect, it } from 'vitest';
import { calculateInvoice, PricingError, type PricingModel } from '../src/index.js';

const usd = (usage: PricingModel['usage'], extra: Partial<PricingModel> = {}): PricingModel => ({ currency: 'usd', usage, ...extra });

describe('invoice lines', () => {
  it('per unit: quantity, unit price and explanation', () => {
    const inv = calculateInvoice(usd({ type: 'per_unit', unitPrice: '0.10' }, { baseFee: '5' }), { usage: '12' });
    expect(inv.lines).toStrictEqual([
      { kind: 'base_fee', description: 'Subscription base fee', amount: '5.00', amountMinor: 500, exactAmount: '5' },
      { kind: 'usage', description: '12 units × 0.1', quantity: '12', unitPrice: '0.1', amount: '1.20', amountMinor: 120, exactAmount: '1.2' },
    ]);
    // The effective unit price is usage charges over usage: the base fee is not in it.
    expect(inv.effectiveUnitPrice).toBe('0.1');
  });

  it('package: packages as the quantity, the package price as the unit price', () => {
    const inv = calculateInvoice(usd({ type: 'package', packageSize: '100', packagePrice: '3', round: 'up' }), { usage: '250' });
    expect(inv.lines).toStrictEqual([
      { kind: 'usage', description: '3 package(s) of 100 units (250 units, rounded up) × 3', quantity: '3', unitPrice: '3', amount: '9.00', amountMinor: 900, exactAmount: '9' },
    ]);
  });

  it('graduated: one line per tier used, numbered from 1, flat fees on their own line with their tier', () => {
    const inv = calculateInvoice(usd({ type: 'graduated', tiers: [{ upTo: 10, unitPrice: '1', flatFee: '2' }, { upTo: 'inf', unitPrice: '0.5', flatFee: '3' }] }), { usage: '14' });
    expect(inv.lines).toStrictEqual([
      { kind: 'usage', description: 'Tier 1 (up to 10): 10 units × 1', quantity: '10', unitPrice: '1', tier: 1, amount: '10.00', amountMinor: 1000, exactAmount: '10' },
      { kind: 'tier_flat_fee', description: 'Tier 1 flat fee', tier: 1, amount: '2.00', amountMinor: 200, exactAmount: '2' },
      { kind: 'usage', description: 'Tier 2 (over 10): 4 units × 0.5', quantity: '4', unitPrice: '0.5', tier: 2, amount: '2.00', amountMinor: 200, exactAmount: '2' },
      { kind: 'tier_flat_fee', description: 'Tier 2 flat fee', tier: 2, amount: '3.00', amountMinor: 300, exactAmount: '3' },
    ]);
    // Tier flat fees are usage charges: they count in the effective unit price.
    expect(inv.effectiveUnitPrice).toBe('1.2142857143');
  });

  it('volume: the tier that holds the total prices every unit, with its range', () => {
    const tiers = [{ upTo: 10, unitPrice: '1' }, { upTo: 'inf' as const, unitPrice: '0.5', flatFee: '3' }];
    expect(calculateInvoice(usd({ type: 'volume', tiers }), { usage: '14' }).lines).toStrictEqual([
      { kind: 'usage', description: 'Volume tier 2 (over 10) applied to all 14 units × 0.5', quantity: '14', unitPrice: '0.5', tier: 2, amount: '7.00', amountMinor: 700, exactAmount: '7' },
      { kind: 'tier_flat_fee', description: 'Volume tier 2 flat fee', tier: 2, amount: '3.00', amountMinor: 300, exactAmount: '3' },
    ]);
    expect(calculateInvoice(usd({ type: 'volume', tiers }), { usage: '4' }).lines[0]!.description).toBe('Volume tier 1 (up to 10) applied to all 4 units × 1');
  });

  it('minimum and credit lines', () => {
    const inv = calculateInvoice(usd({ type: 'per_unit', unitPrice: '1' }, { minimumCharge: '10' }), { usage: '4', credits: '3' });
    expect(inv.lines.slice(1)).toStrictEqual([
      { kind: 'minimum_adjustment', description: 'Minimum charge of 10.00', amount: '6.00', amountMinor: 600, exactAmount: '6' },
      { kind: 'credit', description: 'Credit applied', amount: '-3.00', amountMinor: -300, exactAmount: '-3' },
    ]);
  });
});

describe('input checks', () => {
  const flat = usd({ type: 'per_unit', unitPrice: '1' });
  it('accepts decimal strings with surrounding spaces, and only plain decimals', () => {
    expect(calculateInvoice(usd({ type: 'per_unit', unitPrice: ' 0.5 ' }), { usage: ' 4 ' }).totalMinor).toBe(200);
    expect(() => calculateInvoice(flat, { usage: '1e3' })).toThrow(/usage must be a plain decimal string/);
    expect(() => calculateInvoice(flat, { usage: Number.NaN })).toThrow(/usage must be a finite number/);
  });

  it('minor unit digits: an integer from 0 to 6', () => {
    for (const d of [0, 6]) expect(() => calculateInvoice({ ...flat, minorUnitDigits: d }, { usage: '1' })).not.toThrow();
    for (const d of [-1, 7, 1.5]) expect(() => calculateInvoice({ ...flat, minorUnitDigits: d }, { usage: '1' })).toThrow(`minorUnitDigits must be an integer 0–6, got ${d}`);
  });

  it('currency: exactly three lowercase letters', () => {
    for (const c of ['usdx', 'xusd', 'USD', 'us']) expect(() => calculateInvoice({ ...flat, currency: c }, { usage: '1' })).toThrow(PricingError);
  });

  it('names the field that is wrong', () => {
    const cases: [Partial<PricingModel>, string][] = [
      [{ includedUnits: '-1' }, 'includedUnits'], [{ baseFee: '-1' }, 'baseFee'], [{ minimumCharge: '-1' }, 'minimumCharge'], [{ maxBillableUnits: '-1' }, 'maxBillableUnits'],
      [{ usage: { type: 'per_unit', unitPrice: '-1' } }, 'usage.unitPrice'],
      [{ usage: { type: 'package', packageSize: '-1', packagePrice: '1', round: 'up' } }, 'usage.packageSize'],
      [{ usage: { type: 'package', packageSize: '1', packagePrice: '-1', round: 'up' } }, 'usage.packagePrice'],
      [{ usage: { type: 'graduated', tiers: [] } }, 'usage.tiers must contain at least one tier'],
      [{ usage: { type: 'volume', tiers: [] } }, 'usage.tiers must contain at least one tier'],
      [{ usage: { type: 'graduated', tiers: [{ upTo: '-1', unitPrice: '1' }, { upTo: 'inf', unitPrice: '1' }] } }, 'usage.tiers[0].upTo'],
      [{ usage: { type: 'graduated', tiers: [{ upTo: 'inf', unitPrice: '-1' }] } }, 'usage.tiers[0].unitPrice'],
      [{ usage: { type: 'graduated', tiers: [{ upTo: 'inf', unitPrice: '1', flatFee: '-1' }] } }, 'usage.tiers[0].flatFee'],
    ];
    for (const [patch, field] of cases) expect(() => calculateInvoice({ ...flat, ...patch } as PricingModel, { usage: '1' }), field).toThrow(field);
    expect(() => calculateInvoice(flat, { usage: '1', credits: '-1' })).toThrow('credits');
    expect(() => calculateInvoice({ ...flat, usage: { type: 'bogus' } } as unknown as PricingModel, { usage: '1' })).toThrow('Unknown usage price type: bogus');
  });

  it('refuses amounts too large to hold exactly, per line and in total', () => {
    expect(() => calculateInvoice(flat, { usage: '100000000000000000000' })).toThrow(expect.objectContaining({ name: 'PricingError' }));
    // One line too large is named by its description, before any total is formed.
    expect(() => calculateInvoice(usd({ type: 'per_unit', unitPrice: '1' }, { baseFee: '100000000000000' }), { usage: '1' }))
      .toThrow(/^Subscription base fee: amount 10000000000000000 minor units exceeds/);
    // Two lines that each fit, whose sum does not.
    expect(() => calculateInvoice(usd({ type: 'per_unit', unitPrice: '1' }, { baseFee: '60000000000000' }), { usage: '60000000000000' }))
      .toThrow(/^Invoice subtotal: amount 12000000000000000 minor units exceeds/);
  });
});
