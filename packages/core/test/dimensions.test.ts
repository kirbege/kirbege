import { describe, expect, it } from 'vitest';
import {
  ConfigError, formatAssurance, parseInvoices, parseLedger, parseRecording, parseTestFile, reconcileRevenueByDimension, submittedFromRecording,
} from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
// An AI API priced per model: a small model at 0.1¢ per 1k tokens... in whole units here, so amounts are easy to check.
const file = parseTestFile({
  version: 1,
  meter: { eventName: 'tokens', profile: 'metronome', aggregation: 'sum' },
  plans: {
    small: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.01' } },
    large: { currency: 'usd', includedUnits: 100, usage: { type: 'per_unit', unitPrice: '0.10' } },
  },
  dimension: { key: 'model', plans: { 'model-s': 'small', 'model-l': 'large' } },
});
const plans = { 'model-s': { name: 'small', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.01' } } }, 'model-l': { name: 'large', model: { currency: 'usd', includedUnits: 100, usage: { type: 'per_unit' as const, unitPrice: '0.10' } } } };
const base = { period, aggregation: 'sum' as const, detectedAt: '2026-02-02T00:00:00Z', dimension: { key: 'model', plans } };
const ingest = (tx: string, customer: string, model: string, tokens: number) => JSON.stringify({ provider: 'metronome', sentAt: T, body: [{ transaction_id: tx, customer_id: customer, event_type: 'tokens', timestamp: T, properties: { model, tokens: String(tokens) } }] });

describe('reconcileRevenueByDimension', () => {
  const usage = parseLedger(['id,customer,quantity,timestamp,model', `a1,cus_a,500,${T},model-s`, `a2,cus_a,300,${T},model-l`, `a3,cus_a,200,${T},model-l`].join('\n'), 'l');
  const recorded = parseRecording([ingest('a1', 'cus_a', 'model-s', 500), ingest('a2', 'cus_a', 'model-l', 300)].join('\n'), 'r', { quantityProperty: 'tokens', keepProperties: true });
  const submitted = submittedFromRecording(file, recorded, period, 'r', { dimensionKey: 'model' });

  it('prices each value with its own plan, and labels findings with it', () => {
    const r = reconcileRevenueByDimension({ ...base, usage, submitted });
    expect(r.discrepancies).toHaveLength(1);
    const d = r.discrepancies[0]!;
    // a3 (200 large-model tokens) never sent: from 300 billed to 500, all above the 100 included → 200 × 10¢.
    expect(d).toMatchObject({ category: 'missing_usage', confidence: 'confirmed', customer: 'cus_a', dimension: { key: 'model', value: 'model-l' }, units: '200' });
    expect(d.impact.amountMinor).toBe(2000);
    expect(r.customers.map((c) => [c.dimension?.value, c.plan, c.expectedChargeMinor])).toEqual([['model-l', 'large', 4000], ['model-s', 'small', 500]]);
    expect(r.plan).toBe('by model: model-l → large, model-s → small');
    expect(formatAssurance(r)).toContain('Confirmed · Missing usage · cus_a · model=model-l · not billed 20.00 USD');
  });

  it('gives the same customer and event different IDs per value', () => {
    const twice = parseLedger(['id,customer,quantity,timestamp,model', `x,cus_a,5,${T},model-s`, `y,cus_a,5,${T},model-l`].join('\n'), 'l');
    const r = reconcileRevenueByDimension({ ...base, usage: twice, providerTotals: { 'model-s': { cus_a: '0' }, 'model-l': { cus_a: '0' } } });
    expect(r.discrepancies).toHaveLength(2);
    expect(new Set(r.discrepancies.map((d) => d.id)).size).toBe(2);
  });

  it('compares provider totals and invoice lines per value', () => {
    const invoices = parseInvoices(JSON.stringify([{
      id: 'in_1', customer: 'cus_a', period, currency: 'usd', totalMinor: 4500,
      lines: [
        { id: 's', kind: 'usage', quantity: '500', amountMinor: 500, dimension: 'model-s' },
        { id: 'l', kind: 'usage', quantity: '500', amountMinor: 5000, dimension: 'model-l' }, // priced without the allowance
      ],
    }]), 'inv.json');
    const r = reconcileRevenueByDimension({ ...base, usage, providerTotals: { 'model-s': { cus_a: '500' }, 'model-l': { cus_a: '500' } }, invoices });
    expect(r.discrepancies.map((d) => [d.category, d.dimension?.value, d.impact.amountMinor])).toEqual([['pricing', 'model-l', -1000]]);
  });

  it('reports in the currency\'s own minor unit: a JPY plan without minorUnitDigits is whole yen, as each value\'s run counts it', () => {
    const yen = (unitPrice: string) => ({ currency: 'jpy', usage: { type: 'per_unit' as const, unitPrice } });
    const r = reconcileRevenueByDimension({ ...base, dimension: { key: 'model', plans: { 'model-s': { name: 'small', model: yen('1') }, 'model-l': { name: 'large', model: yen('10') } } }, usage, submitted });
    // a3 (200 large-model tokens) never sent: 200 × 10 yen. With two digits it read as 20.00 JPY.
    expect(r.minorUnitDigits).toBe(0);
    expect(r.discrepancies.map((d) => d.impact.amountMinor)).toEqual([2000]);
    expect(formatAssurance(r)).toContain('not billed 2000 JPY');
    // A plan that sets its own digits must agree with the others' default, or the run is refused.
    expect(() => reconcileRevenueByDimension({ ...base, dimension: { key: 'model', plans: { 'model-s': { name: 'small', model: yen('1') }, 'model-l': { name: 'large', model: { ...yen('10'), minorUnitDigits: 2 } } } }, usage, submitted })).toThrow(/same currency/);
    expect(reconcileRevenueByDimension({ ...base, dimension: { key: 'model', plans: { 'model-s': { name: 'small', model: yen('1') }, 'model-l': { name: 'large', model: { ...yen('10'), minorUnitDigits: 0 } } } }, usage, submitted }).minorUnitDigits).toBe(0);
  });

  it('refuses values that have no plan instead of pricing them with the wrong one', () => {
    const odd = parseLedger(['customer,quantity,model', 'cus_a,5,model-x'].join('\n'), 'l');
    expect(() => reconcileRevenueByDimension({ ...base, usage: odd })).toThrow(ConfigError);
    expect(() => reconcileRevenueByDimension({ ...base, usage: odd })).toThrow(/No plan for model "model-x"/);
  });

  it('needs the dimension column in the ledger', () => {
    expect(() => reconcileRevenueByDimension({ ...base, usage: parseLedger('customer,quantity\ncus_a,5', 'l') })).toThrow(/no "model" column/);
  });

  it('checks that dimension.plans names real plans', () => {
    expect(() => parseTestFile({ version: 1, meter: { eventName: 'x' }, plans: { a: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } }, dimension: { key: 'k', plans: { v: 'nope' } } }))
      .toThrow(/maps to unknown plan "nope"/);
  });
});
