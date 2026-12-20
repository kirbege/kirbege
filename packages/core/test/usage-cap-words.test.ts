/**
 * A wrong-price finding shows how the plan's amount arises: the rate, the allowance, and the plan's limit. Units above
 * a limit (`maxBillableUnits`) are not charged, and they are not an allowance: the title said "after 500 included" of
 * a plan that includes nothing (found by the financial review of 0.2.3).
 */
import { describe, expect, it } from 'vitest';
import { type AssuranceInput, reconcileRevenue } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
/** One customer who used and was counted 1,500 units and was charged 150.00 for them, on a plan at 0.10 a unit. */
function found(model: Record<string, unknown>) {
  const input = {
    period, detectedAt: '2026-02-05T00:00:00Z', plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' }, ...model } },
    usage: [{ id: 'e1', customer: 'a', quantity: '1500', timestamp: '2026-01-10T00:00:00Z' }],
    providerTotals: { a: '1500' },
    invoices: [{ id: 'in_a', customer: 'a', period, currency: 'usd', status: 'paid', source: 'invoices', lines: [{ id: 'u', kind: 'usage', quantity: '1500', amountMinor: 15000 }], totalMinor: 15000 }],
  } as unknown as AssuranceInput;
  return reconcileRevenue(input).discrepancies.map((d) => [d.cause, d.impact.amountMinor, d.title]);
}
const title = (priced: string, how: string) => `The invoice charges 150.00 for 1500 units; plan p prices them at ${priced} (${how})`;

describe('how a wrong-price finding says the plan priced the units', () => {
  it('an allowance is "included", and units above the plan\'s limit are said to be above it', () => {
    expect(found({ includedUnits: '200' })).toEqual([['usage_price', -2000, title('130.00', '1300 units × 0.1, after 200 included')]]);
    expect(found({ maxBillableUnits: '1000' })).toEqual([['usage_price', -5000, title('100.00', '1000 units × 0.1, with 500 above the plan\'s limit of 1000 not charged')]]);
    expect(found({ maxBillableUnits: '1000', includedUnits: '200' })).toEqual([['usage_price', -7000, title('80.00', '800 units × 0.1, after 200 included, with 500 above the plan\'s limit of 1000 not charged')]]);
    // A limit the usage stays under is not mentioned.
    expect(found({ maxBillableUnits: '2000', includedUnits: '200' })).toEqual([['usage_price', -2000, title('130.00', '1300 units × 0.1, after 200 included')]]);
  });
});
