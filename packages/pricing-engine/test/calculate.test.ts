import { describe, expect, it } from 'vitest';
import { calculateInvoice, PricingError, type PricingModel } from '../src/index.js';

// Spec example: first 100k free, 100,001–1M at $0.001, above 1M at $0.0008.
const apiCalls: PricingModel = {
  currency: 'usd',
  usage: {
    type: 'graduated',
    tiers: [
      { upTo: 100_000, unitPrice: '0' },
      { upTo: 1_000_000, unitPrice: '0.001' },
      { upTo: 'inf', unitPrice: '0.0008' },
    ],
  },
};

const twoTiers = (type: 'graduated' | 'volume'): PricingModel => ({
  currency: 'usd',
  usage: { type, tiers: [{ upTo: 1000, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] },
});

describe('graduated pricing (spec example)', () => {
  it.each([
    [0, '0.00'],
    [50_000, '0.00'],
    [100_000, '0.00'],
    [100_500, '0.50'],
    [1_000_000, '900.00'],
    [1_500_000, '1300.00'],
  ])('usage %i → %s', (usage, total) => {
    expect(calculateInvoice(apiCalls, { usage }).total).toBe(total);
  });

  it('breaks the charge down per tier', () => {
    const inv = calculateInvoice(apiCalls, { usage: 1_500_000 });
    const usageLines = inv.lines.filter((l) => l.kind === 'usage');
    expect(usageLines.map((l) => [l.tier, l.quantity, l.amount])).toEqual([
      [1, '100000', '0.00'],
      [2, '900000', '900.00'],
      [3, '500000', '400.00'],
    ]);
    expect(inv.effectiveUnitPrice).toBe('0.0008666667');
  });
});

describe('graduated vs volume are distinct', () => {
  it('graduated prices each tier separately', () => {
    expect(calculateInvoice(twoTiers('graduated'), { usage: 1500 }).total).toBe('125.00'); // 1000×0.10 + 500×0.05
  });
  it('volume prices ALL units at the tier containing the total', () => {
    expect(calculateInvoice(twoTiers('volume'), { usage: 1500 }).total).toBe('75.00'); // 1500×0.05
  });
  it('volume tier bounds are inclusive', () => {
    const inv = calculateInvoice(twoTiers('volume'), { usage: 1000 });
    expect(inv.total).toBe('100.00');
    expect(inv.lines[0]!.tier).toBe(1);
    expect(calculateInvoice(twoTiers('volume'), { usage: 1001 }).total).toBe('50.05');
  });
  it('volume pricing can decrease the invoice as usage grows (cliff)', () => {
    const at = (u: number) => calculateInvoice(twoTiers('volume'), { usage: u }).totalMinor;
    expect(at(1001)).toBeLessThan(at(1000));
  });
});

describe('tier flat fees', () => {
  const model: PricingModel = {
    currency: 'usd',
    usage: { type: 'graduated', tiers: [{ upTo: 10, flatFee: '5' }, { upTo: 'inf', unitPrice: '1', flatFee: '2' }] },
  };
  it('charges a flat fee for each tier reached', () => {
    expect(calculateInvoice(model, { usage: 5 }).total).toBe('5.00');
    expect(calculateInvoice(model, { usage: 12 }).total).toBe('9.00'); // 5 + 2×1 + 2
  });
  it('charges no flat fee at zero usage', () => {
    expect(calculateInvoice(model, { usage: 0 }).total).toBe('0.00');
  });
});

describe('per-unit and package pricing', () => {
  it('per-unit avoids floating point error', () => {
    // 0.1 × 3 in IEEE floats is 0.30000000000000004
    expect(calculateInvoice({ currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.1' } }, { usage: 3 }).lines[0]!.exactAmount).toBe('0.3');
  });
  it('package rounding up bills partial packages', () => {
    const m: PricingModel = { currency: 'usd', usage: { type: 'package', packageSize: 1000, packagePrice: '2', round: 'up' } };
    expect(calculateInvoice(m, { usage: 1001 }).total).toBe('4.00');
    expect(calculateInvoice(m, { usage: 1000 }).total).toBe('2.00');
  });
  it('package rounding down ignores partial packages', () => {
    const m: PricingModel = { currency: 'usd', usage: { type: 'package', packageSize: 1000, packagePrice: '2', round: 'down' } };
    expect(calculateInvoice(m, { usage: 1999 }).total).toBe('2.00');
  });
});

describe('allowances, caps, base fee, minimums, credits', () => {
  const base: PricingModel = {
    currency: 'usd',
    baseFee: '29',
    includedUnits: 1000,
    usage: { type: 'per_unit', unitPrice: '0.02' },
  };

  it('free allowance is consumed before billing (overage)', () => {
    const inv = calculateInvoice(base, { usage: 1500 });
    expect(inv.includedUnitsUsed).toBe('1000');
    expect(inv.billableUnits).toBe('500');
    expect(inv.total).toBe('39.00');
  });

  it('usage under the allowance only pays the base fee', () => {
    const inv = calculateInvoice(base, { usage: 400 });
    expect(inv.includedUnitsUsed).toBe('400');
    expect(inv.total).toBe('29.00');
  });

  it('maxBillableUnits caps billing and reports the excess', () => {
    const inv = calculateInvoice({ ...base, maxBillableUnits: 2000 }, { usage: 5000 });
    expect(inv.cappedUsage).toBe('2000');
    expect(inv.unitsOverLimit).toBe('3000');
    expect(inv.total).toBe('49.00');
  });

  it('minimum charge tops up the subtotal', () => {
    const inv = calculateInvoice({ currency: 'usd', minimumCharge: '10', usage: { type: 'per_unit', unitPrice: '0.01' } }, { usage: 100 });
    expect(inv.lines.at(-1)).toMatchObject({ kind: 'minimum_adjustment', amount: '9.00' });
    expect(inv.total).toBe('10.00');
  });

  it('minimum charge is not applied when exceeded', () => {
    const inv = calculateInvoice({ currency: 'usd', minimumCharge: '10', usage: { type: 'per_unit', unitPrice: '1' } }, { usage: 11 });
    expect(inv.lines.some((l) => l.kind === 'minimum_adjustment')).toBe(false);
  });

  it('credits reduce the total and leave the remainder', () => {
    const inv = calculateInvoice(base, { usage: 1500, credits: '15.5' });
    expect(inv.creditsApplied).toBe('15.50');
    expect(inv.total).toBe('23.50');
    expect(inv.creditsRemaining).toBe('0');
  });

  it('credits never make the total negative', () => {
    const inv = calculateInvoice(base, { usage: 0, credits: '100' });
    expect(inv.total).toBe('0.00');
    expect(inv.creditsApplied).toBe('29.00');
    expect(inv.creditsRemaining).toBe('71');
  });

  it('effective unit price is null with zero usage', () => {
    expect(calculateInvoice(base, { usage: 0 }).effectiveUnitPrice).toBeNull();
  });
});

describe('rounding', () => {
  const m = (rounding: 'half_up' | 'half_even'): PricingModel => ({ currency: 'usd', rounding, usage: { type: 'per_unit', unitPrice: '0.005' } });
  it('half_up rounds .5 of a cent up', () => {
    expect(calculateInvoice(m('half_up'), { usage: 1 }).total).toBe('0.01');
  });
  it('half_even rounds .5 of a cent to even', () => {
    expect(calculateInvoice(m('half_even'), { usage: 1 }).total).toBe('0.00');
    expect(calculateInvoice(m('half_even'), { usage: 3 }).total).toBe('0.02');
  });
  it('rounds per line and keeps the exact amount for explanation', () => {
    const inv = calculateInvoice(apiCalls, { usage: 100_001 });
    expect(inv.lines[1]).toMatchObject({ amount: '0.00', exactAmount: '0.001' });
  });
  it('supports zero-decimal currencies', () => {
    const inv = calculateInvoice({ currency: 'jpy', minorUnitDigits: 0, usage: { type: 'per_unit', unitPrice: '1.5' } }, { usage: 3 });
    expect(inv.total).toBe('5'); // 4.5 → 5
    expect(inv.totalMinor).toBe(5);
  });
});

describe('determinism', () => {
  it('number and string inputs produce identical output', () => {
    expect(calculateInvoice(apiCalls, { usage: 1_234_567 })).toEqual(calculateInvoice(apiCalls, { usage: '1234567' }));
  });
  it('graduated totals never decrease as usage increases', () => {
    let prev = -1;
    for (let u = 0; u <= 2_000_000; u += 12_345) {
      const t = calculateInvoice(apiCalls, { usage: u }).totalMinor;
      expect(t).toBeGreaterThanOrEqual(prev);
      prev = t;
    }
  });
  it('lines always sum to the total', () => {
    for (const usage of [0, 1, 999, 1000, 1001, 123_456, 9_999_999]) {
      const inv = calculateInvoice({ ...twoTiers('graduated'), baseFee: '9.99', minimumCharge: '20' }, { usage, credits: '3.333' });
      expect(inv.lines.reduce((a, l) => a + l.amountMinor, 0)).toBe(inv.totalMinor);
    }
  });
});

describe('validation', () => {
  const bad = (model: Partial<PricingModel>, usage: number | string = 1) => () =>
    calculateInvoice({ currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' }, ...model } as PricingModel, { usage });

  it.each([
    ['negative usage', bad({}, -1), /usage must not be negative/],
    ['non-decimal string', bad({}, '1e3'), /plain decimal string/],
    ['NaN', bad({}, Number.NaN), /finite/],
    ['bad currency', bad({ currency: 'USD' }), /lowercase ISO/],
    ['missing inf tier', bad({ usage: { type: 'graduated', tiers: [{ upTo: 10, unitPrice: '1' }] } }), /last tier must have upTo: 'inf'/],
    ['inf not last', bad({ usage: { type: 'volume', tiers: [{ upTo: 'inf', unitPrice: '1' }, { upTo: 10, unitPrice: '1' }] } }), /not the last tier/],
    ['non-increasing tiers', bad({ usage: { type: 'graduated', tiers: [{ upTo: 10, unitPrice: '1' }, { upTo: 10, unitPrice: '1' }, { upTo: 'inf', unitPrice: '1' }] } }), /must be greater/],
    ['empty tier', bad({ usage: { type: 'graduated', tiers: [{ upTo: 'inf' }] } }), /needs a unitPrice/],
    ['zero package', bad({ usage: { type: 'package', packageSize: 0, packagePrice: '1', round: 'up' } }), /packageSize/],
  ])('rejects %s', (_name, fn, msg) => {
    expect(fn).toThrow(PricingError);
    expect(fn).toThrow(msg);
  });
});
