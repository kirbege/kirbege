import { describe, expect, it } from 'vitest';
import { formatAssurance, parseInvoices, parseLedger, parseRecording, parseTestFile, submittedFromRecording } from '../src/index.js';
import { reconcileRevenueByDimension } from './known.js';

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

  describe('a value with no plan', () => {
    // model-x was added to the product after the config was written.
    const withNew = parseLedger(['id,customer,quantity,timestamp,model', `a1,cus_a,500,${T},model-s`, `x1,cus_a,40,${T},model-x`, `x2,cus_a,60,${T},model-x`, `x3,cus_b,7,${T},model-x`].join('\n'), 'usage.csv');

    it('is reported to investigate and never priced, and the other values are reconciled as before', () => {
      const r = reconcileRevenueByDimension({ ...base, usage: withNew, usageSource: 'usage.csv', providerTotals: { 'model-s': { cus_a: '400' } } });
      expect(r.discrepancies.map((d) => [d.category, d.confidence, d.customer, d.dimension?.value, d.units ?? null, d.impact.amountMinor])).toEqual([
        // 100 small-model tokens the provider did not count: priced as before, at 1¢.
        ['missing_usage', 'confirmed', 'cus_a', 'model-s', '100', 100],
        ['unpriced_usage', 'investigate', 'cus_a', 'model-x', '100', null],
        ['unpriced_usage', 'investigate', 'cus_b', 'model-x', '7', null],
      ]);
      const d = r.discrepancies[1]!;
      expect(d).toMatchObject({ cause: 'unpriced_value', severity: 'low', expected: '100', actual: 'unknown', measure: 'units', impact: { amountMinor: null, direction: 'unknown' }, recovery: { action: 'fix_setup' } });
      expect(d.title).toBe('cus_a has 100 units of model "model-x", which has no plan in dimension.plans: not priced, and not compared with what was billed');
      expect(d.impact.method).toMatch(/^Not priced: no plan is set for model "model-x"/);
      expect(d.evidence.map((e) => [e.kind, e.detail])).toEqual([
        ['ledger', 'cus_a: 2 rows, 100 units of model "model-x" in the period'],
        ['model', 'no plan for model "model-x"; plans are set for "model-l", "model-s"'],
      ]);
      // Nothing about it is exposure: the money in the summary is the priced finding's alone.
      expect(r.summary).toMatchObject({ discrepancies: 3, byConfidence: { confirmed: 1, potential: 0, investigate: 2 }, byCategory: { missing_usage: 1, unpriced_usage: 2 }, confirmedUnderBilledMinor: 100, potentialUnderBilledMinor: 0, investigateMinor: 0 });
      // Its usage is in no total, and the report says so.
      expect(r.summary).toMatchObject({ ledgerRecords: 1, ledgerUnits: '500' });
      expect(r.customers.map((c) => [c.customer, c.dimension?.value])).toEqual([['cus_a', 'model-s']]);
      expect(r.notChecked).toContain('Usage with no plan: model "model-x" has no plan in dimension.plans. 107 units of usage are not priced or compared, and not in this report\'s totals; each customer has a finding to investigate.');
      expect(r.plan).toBe('by model: model-s → small');
      const text = formatAssurance(r);
      expect(text).toContain('Investigate · No price · cus_a · model=model-x');
      expect(text).not.toMatch(/model-x.*not billed/);
    });

    it('stops the run when nothing in the data has a plan: the config does not fit, and nothing would be compared', () => {
      // The plan names are spelled differently from the values (or dimension.key names the wrong column).
      const other = parseLedger(['id,customer,quantity,timestamp,model', `a1,cus_a,500,${T},Model-S`, `x1,cus_b,7,${T},model-x`].join('\n'), 'usage.csv');
      expect(() => reconcileRevenueByDimension({ ...base, usage: other })).toThrow('No model in this period\'s data has a plan: the data has "Model-S", "model-x" and dimension.plans names "model-l", "model-s". Check dimension.key, and that each name in dimension.plans is a value exactly as the data writes it');
      expect(() => reconcileRevenueByDimension({ ...base, usage: other, dimension: { key: 'model', plans: {} } })).toThrow('dimension.plans is empty: give each model its plan');
      // No data at all is still an empty run, not an error.
      expect(reconcileRevenueByDimension({ ...base, usage: [] }).summary).toMatchObject({ discrepancies: 0, ledgerRecords: 0 });
      // "In the period" is meant: a planned value seen only in another month's rows does not make this month compared.
      const lastMonth = parseLedger(['id,customer,quantity,timestamp,model', 'old,cus_a,500,2025-12-10T12:00:00Z,model-s', `x1,cus_b,7,${T},model-x`].join('\n'), 'usage.csv');
      expect(() => reconcileRevenueByDimension({ ...base, usage: lastMonth })).toThrow('No model in this period\'s data has a plan: the data has "model-x"');
      // With one planned value in the period, the run goes on and the other is reported.
      const mixed = parseLedger(['id,customer,quantity,timestamp,model', `a1,cus_a,500,${T},model-s`, `x1,cus_b,7,${T},model-x`].join('\n'), 'usage.csv');
      expect(reconcileRevenueByDimension({ ...base, usage: mixed }).discrepancies.map((d) => d.category)).toEqual(['unpriced_usage']);
    });

    it('counts only this period\'s invoice lines: a line of another period under a value with no plan is no finding here', () => {
      const usage = parseLedger(['id,customer,quantity,timestamp,model', `a1,cus_a,500,${T},model-s`].join('\n'), 'usage.csv');
      const invoice = (id: string, start: string, end: string) => ({
        id, customer: 'cus_a', currency: 'usd', period: { start, end }, totalMinor: 700, status: 'finalized',
        lines: [{ id: 'il_x', kind: 'usage', quantity: '7', amountMinor: 700, dimension: 'model-x', period: { start, end } }],
      });
      const next = parseInvoices(JSON.stringify([invoice('in_feb', '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z')]), 'invoices.json');
      expect(reconcileRevenueByDimension({ ...base, usage, invoices: next }).discrepancies.filter((d) => d.category === 'unpriced_usage')).toEqual([]);
      const here = parseInvoices(JSON.stringify([invoice('in_jan', period.start, period.end)]), 'invoices.json');
      expect(reconcileRevenueByDimension({ ...base, usage, invoices: here }).discrepancies.filter((d) => d.category === 'unpriced_usage').map((d) => d.title))
        .toEqual(['cus_a is invoiced for model "model-x", which has no plan in dimension.plans: not compared']);
    });

    it('keeps the same ID from run to run, one per customer and value', () => {
      const a = reconcileRevenueByDimension({ ...base, usage: withNew });
      const b = reconcileRevenueByDimension({ ...base, usage: [...withNew].reverse(), detectedAt: '2026-02-09T00:00:00Z' });
      const ids = (r: typeof a) => r.discrepancies.filter((d) => d.category === 'unpriced_usage').map((d) => d.id).sort();
      expect(ids(a)).toEqual(ids(b));
      expect(new Set(ids(a)).size).toBe(2);
    });

    it('says what the provider counted and what is invoiced under it, without calling either a loss', () => {
      const invoices = parseInvoices(JSON.stringify([{ id: 'in_1', customer: 'cus_c', period, currency: 'usd', totalMinor: 900, lines: [{ id: 'x', kind: 'usage', quantity: '9', amountMinor: 900, dimension: 'model-x' }] }]), 'inv.json');
      const r = reconcileRevenueByDimension({ ...base, usage: withNew, providerSource: 'Metronome billable metric tokens', providerTotals: { 'model-s': { cus_a: '500' }, 'model-x': { cus_a: '100', cus_d: '3', cus_e: '0' } }, invoices });
      const found = r.discrepancies.filter((d) => d.category === 'unpriced_usage');
      expect(found.map((d) => [d.customer, d.expected, d.actual, d.units ?? null, d.confidence, d.impact.amountMinor])).toEqual([
        ['cus_a', '100', '100', '100', 'investigate', null],
        ['cus_b', '7', 'unknown', '7', 'investigate', null],
        // Invoiced for it, with nothing in the ledger: said, not priced.
        ['cus_c', '0', 'unknown', null, 'investigate', null],
        // Counted by the provider only.
        ['cus_d', '0', '3', null, 'investigate', null],
      ]);
      expect(found[2]!.title).toBe('cus_c is invoiced for model "model-x", which has no plan in dimension.plans: not compared');
      expect(found[3]!.title).toBe('Metronome billable metric tokens counted 3 units of model "model-x" for cus_d, which has no plan in dimension.plans: not priced or compared');
      expect(found[0]!.evidence.map((e) => e.kind)).toEqual(['ledger', 'provider_total', 'model']);
      expect(found[2]!.evidence[0]).toMatchObject({ kind: 'invoice', ref: 'in_1/x' });
    });

    it('gives no finding for a value seen only outside the period or only in rows that are not billable', () => {
      const other = parseLedger(['id,customer,quantity,timestamp,model,billable', `a1,cus_a,500,${T},model-s,true`, 'o1,cus_a,5,2025-12-20T00:00:00Z,model-old,true', `n1,cus_a,5,${T},model-free,false`].join('\n'), 'l');
      const r = reconcileRevenueByDimension({ ...base, usage: other });
      expect(r.discrepancies).toEqual([]);
      expect(r.notChecked.join('\n')).not.toContain('Usage with no plan');
    });

    it('reports usage with no value at all the same way', () => {
      const blank = parseLedger(['id,customer,quantity,timestamp,model', `a1,cus_a,500,${T},model-s`, `b1,cus_a,3,${T},`].join('\n'), 'l');
      const r = reconcileRevenueByDimension({ ...base, usage: blank });
      expect(r.discrepancies.map((d) => [d.category, d.dimension?.value, d.units])).toEqual([['unpriced_usage', '(none)', '3']]);
    });
  });

  it('needs the dimension column in the ledger', () => {
    expect(() => reconcileRevenueByDimension({ ...base, usage: parseLedger('customer,quantity\ncus_a,5', 'l') })).toThrow(/no "model" column/);
  });

  it('checks that dimension.plans names real plans', () => {
    expect(() => parseTestFile({ version: 1, meter: { eventName: 'x' }, plans: { a: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } }, dimension: { key: 'k', plans: { v: 'nope' } } }))
      .toThrow(/maps to unknown plan "nope"/);
  });
});
