/**
 * Provider prices translated into Kirbege's pricing, pinned to amounts the providers themselves charged:
 *   - Metronome sandbox, 3 Dec 2026: TIERED [1000 at 0, 9000 at 20¢, rest at 10¢], 2,050 units → 210.00 USD
 *     (invoice lines 1,000 × 0 and 1,050 × 20¢).
 *   - Lago v1.57.0 (self-hosted), 3 Dec 2026, 2,500 units: graduated [0–1000 at 0, 1001–∞ at 0.002 + flat 1] → 4.00;
 *     package (5 per 1,000, 100 free) → 15.00.
 */
import { describe, expect, it } from 'vitest';
import { calculateInvoice, type PricingModel } from '@kirbege/pricing-engine';
import { metronomeUsagePrice } from '../../metronome/src/pricing.js';
import { lagoUsagePrice } from '../../providers/src/lago-pricing.js';
import { compareUsage, formatDrift, type PlanDrift } from '../src/index.js';
import { sameAmount, sampleQuantities } from '../src/price-drift.js';

const charge = (m: PricingModel, q: string) => calculateInvoice(m, { usage: q }).subtotal;

describe('provider prices, priced by Kirbege as the provider charged them', () => {
  it('Metronome TIERED is graduated by tier width; prices are cents', () => {
    const r = metronomeUsagePrice({ rate_type: 'TIERED', tiers: [{ price: 0, size: 1000 }, { price: 20, size: 9000 }, { price: 10 }], credit_type: { id: 'x', name: 'USD (cents)' } });
    if (typeof r === 'string') throw new Error(r);
    expect(r.usage).toEqual({ type: 'graduated', tiers: [{ upTo: '1000', unitPrice: '0' }, { upTo: '10000', unitPrice: '0.2' }, { upTo: 'inf', unitPrice: '0.1' }] });
    expect(charge({ currency: 'usd', usage: r.usage }, '2050')).toBe('210.00');
  });

  it('Metronome FLAT is per unit, fractional cents stay exact, and custom credit types are refused', () => {
    expect(metronomeUsagePrice({ rate_type: 'FLAT', price: 10, credit_type: { id: 'x', name: 'USD (cents)' } })).toMatchObject({ currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.1' } });
    expect(metronomeUsagePrice({ rate_type: 'FLAT', price: 0.0005, credit_type: { id: 'x', name: 'EUR (cents)' } })).toMatchObject({ currency: 'eur', usage: { unitPrice: '0.000005' } });
    expect(metronomeUsagePrice({ rate_type: 'FLAT', price: 1, credit_type: { id: 'x', name: 'GPU credits' } })).toMatch(/not a currency/);
    expect(metronomeUsagePrice({ rate_type: 'PERCENTAGE', credit_type: { id: 'x', name: 'USD (cents)' } })).toMatch(/cannot be compared/);
  });

  it('Lago graduated, package with free units, standard and volume', () => {
    const grad = lagoUsagePrice({ billable_metric_code: 'm', charge_model: 'graduated', properties: { graduated_ranges: [{ from_value: 0, to_value: 1000, per_unit_amount: '0', flat_amount: '0' }, { from_value: 1001, to_value: null, per_unit_amount: '0.002', flat_amount: '1' }] } });
    if (typeof grad === 'string') throw new Error(grad);
    expect(charge({ currency: 'usd', usage: grad.usage }, '2500')).toBe('4.00');
    const pkg = lagoUsagePrice({ billable_metric_code: 'm', charge_model: 'package', properties: { amount: '5', package_size: 1000, free_units: 100 } });
    if (typeof pkg === 'string') throw new Error(pkg);
    expect(charge({ currency: 'usd', includedUnits: pkg.includedUnits!, usage: pkg.usage }, '2500')).toBe('15.00');
    expect(lagoUsagePrice({ billable_metric_code: 'm', charge_model: 'standard', properties: { amount: '0.001' } })).toEqual({ usage: { type: 'per_unit', unitPrice: '0.001' } });
    expect(lagoUsagePrice({ billable_metric_code: 'm', charge_model: 'volume', properties: { volume_ranges: [{ from_value: 0, to_value: 100, per_unit_amount: '1', flat_amount: '0' }, { from_value: 101, to_value: null, per_unit_amount: '0.5', flat_amount: '0' }] } })).toMatchObject({ usage: { type: 'volume' } });
    expect(lagoUsagePrice({ billable_metric_code: 'm', charge_model: 'percentage', properties: {} })).toMatch(/cannot be compared/);
    expect(lagoUsagePrice({ billable_metric_code: 'm', charge_model: 'standard', properties: { amount: '1' }, filters: [{}] })).toMatch(/filters/);
  });

  it('sample quantities and amounts are exact decimals, not floating point', () => {
    // An allowance of 0.1 and a tier ending at 0.2: the boundary is 0.3, not 0.30000000000000004.
    const q = sampleQuantities({ currency: 'usd', includedUnits: '0.1', usage: { type: 'graduated', tiers: [{ upTo: '0.2', unitPrice: '1' }, { upTo: 'inf', unitPrice: '2' }] } }, { type: 'per_unit', unitPrice: '1' });
    expect(q).toEqual(['0', '0.1', '0.3', '1', '1.1', '1.3', '2.5', '10000']);
    // A boundary past 2^53 keeps every digit, and its neighbours are distinct.
    const big = sampleQuantities({ currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: '9007199254740993', unitPrice: '1' }, { upTo: 'inf', unitPrice: '2' }] } }, { type: 'per_unit', unitPrice: '1' });
    expect(big).toEqual(expect.arrayContaining(['9007199254740992', '9007199254740993', '9007199254740994', '90071992547409930']));
    expect(sameAmount('0.30', '0.3')).toBe(true);
    expect(sameAmount('900719925474099.93', '900719925474099.92')).toBe(false); // equal as floating-point numbers
    expect(Number('900719925474099.93') === Number('900719925474099.92')).toBe(true);
  });

  it('compareUsage finds equivalent shapes equal and lists where they differ', () => {
    const r: PlanDrift = { plan: 'p', findings: [], samples: [] };
    // includedUnits 1000 + 0.20 is the same as a free first tier of 1000 for the first 10,000.
    compareUsage(r, { currency: 'usd', includedUnits: '1000', usage: { type: 'graduated', tiers: [{ upTo: '9000', unitPrice: '0.2' }, { upTo: 'inf', unitPrice: '0.1' }] } }, { currency: 'usd', minorUnitDigits: 2, usage: { type: 'graduated', tiers: [{ upTo: '1000', unitPrice: '0' }, { upTo: '10000', unitPrice: '0.2' }, { upTo: 'inf', unitPrice: '0.1' }] } });
    expect(r.findings).toEqual([]);
    const bad: PlanDrift = { plan: 'p', findings: [], samples: [] };
    compareUsage(bad, { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.25' } }, { currency: 'usd', minorUnitDigits: 2, usage: { type: 'per_unit', unitPrice: '0.2' } });
    expect(bad.findings[0]!.message).toMatch(/usage charges differ/);
    expect(formatDrift({ plans: [bad], ok: false }, 'Lago')).toContain('at 1 units: file 0.25, Lago 0.20');
  });
});
