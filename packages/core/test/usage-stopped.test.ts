import { describe, expect, it } from 'vitest';
import { applyPreviousReport, usageOfReport, type AssuranceInput, type NormalizedInvoice } from '../src/index.js';
import { reconcileRevenue, reconcileRevenueByDimension } from './known.js';

const period = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
const plan = { name: 'p', model: { currency: 'usd', baseFee: '49', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const inv = (customer: string, qty: number): NormalizedInvoice => ({ id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', source: 'invoices.json', totalMinor: 4900 + qty * 10,
  lines: [{ id: 'b', kind: 'base_fee', amountMinor: 4900 }, { id: 'u', kind: 'usage', quantity: String(qty), amountMinor: qty * 10 }] });
const base = (usage: AssuranceInput['usage'], invoices: NormalizedInvoice[], extra: Partial<AssuranceInput> = {}): AssuranceInput => ({
  period, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', invoices, invoicesSource: 'invoices.json', detectedAt: '2026-03-03T00:00:00Z', rules: { provider: 'stripe' }, ...extra,
});

describe('usage that went quiet', () => {
  it('flags a customer still invoiced who had usage before and none now, to investigate, unpriced', () => {
    const r = reconcileRevenue(base([{ id: 'e1', customer: 'bolt', quantity: '10', timestamp: '2026-02-02T00:00:00Z' }], [inv('acme', 0), inv('bolt', 10)], {
      previousUsage: { period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, source: 'january.json', usage: { acme: '1300', bolt: '9' } },
    }));
    const stopped = r.discrepancies.filter((d) => d.cause === 'usage_stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ customer: 'acme', confidence: 'investigate', impact: { amountMinor: null } });
    expect(stopped[0]!.title).toContain('had 1300 in the previous report (2026-01-01 to 2026-02-01) and is still invoiced');
  });

  it('warns when no usage is recorded at all while customers are invoiced', () => {
    const r = reconcileRevenue(base([], [inv('acme', 0)]));
    expect(r.warnings.some((w) => /No billable usage is recorded for the period, yet 1 customer is invoiced/.test(w))).toBe(true);
  });

  it('says nothing for a customer who had no usage to stop: on a flat fee, the last report has 0 for them or no line', () => {
    const usage = [{ id: 'e1', customer: 'bolt', quantity: '10', timestamp: '2026-02-02T00:00:00Z' }];
    const january = { period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, source: 'january.json' };
    for (const before of [{ bolt: '9' }, { bolt: '9', flat: '0' }] as Record<string, string>[]) {
      const r = reconcileRevenue(base(usage, [inv('flat', 0), inv('bolt', 10)], { previousUsage: { ...january, usage: before } }));
      expect(r.discrepancies.map((d) => d.title)).toEqual([]);
    }
  });

  it('says nothing for a customer with no invoice (that is a missing invoice) or no previous usage', () => {
    const r = reconcileRevenue(base([{ id: 'e1', customer: 'bolt', quantity: '10', timestamp: '2026-02-02T00:00:00Z' }], [inv('bolt', 10)], {
      previousUsage: { period, source: 'p.json', usage: { gone: '50', bolt: '0' } },
    }));
    expect(r.discrepancies.filter((d) => d.cause === 'usage_stopped')).toEqual([]);
  });
});

describe('priced by model: usage that moved to another model did not stop (2026-12-16 review)', () => {
  const per = (unitPrice: string) => ({ currency: 'usd', usage: { type: 'per_unit' as const, unitPrice } });
  const plans = { large: { name: 'large', model: per('0.10') }, small: { name: 'small', model: per('0.02') } };
  const row = (customer: string, model: string, quantity = '10') => ({ id: `${customer}-${model}`, customer, quantity, timestamp: '2026-02-02T00:00:00Z', fields: { model } });
  const bill = (customer: string, ...lines: [string, number, number][]): NormalizedInvoice => ({ id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', source: 'invoices.json', totalMinor: lines.reduce((s, l) => s + l[2], 0) || 100,
    lines: lines.length ? lines.map(([dimension, q, amountMinor]) => ({ id: dimension, kind: 'usage', dimension, quantity: String(q), amountMinor })) : [{ id: 'fee', kind: 'other', amountMinor: 100 }] });
  const january = reconcileRevenueByDimension({ period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, aggregation: 'sum', detectedAt: '2026-02-03T00:00:00Z', rules: { provider: 'stripe' }, dimension: { key: 'model', plans },
    usage: [row('moved', 'large', '1000'), row('moved', 'small', '5'), row('gone', 'large', '700'), row('gone', 'small', '1')].map((r) => ({ ...r, timestamp: '2026-01-02T00:00:00Z' })) });
  const run = (usage: ReturnType<typeof row>[], invoices: NormalizedInvoice[]) => reconcileRevenueByDimension({ period, aggregation: 'sum', detectedAt: '2026-03-03T00:00:00Z', rules: { provider: 'stripe' }, dimension: { key: 'model', plans }, usage, invoices, invoicesSource: 'invoices.json',
    previousUsage: { period: january.period, source: 'january.json', usage: usageOfReport(january) } });

  it('adds up the previous report over the models', () => {
    expect(usageOfReport(january)).toEqual({ moved: '1005', gone: '701' });
  });
  it('one finding for the customer whose usage really stopped, none for the one who changed model (before: one for each, per model)', () => {
    const r = run([row('moved', 'small'), row('other', 'large')], [bill('moved', ['small', 10, 20]), bill('gone'), bill('other', ['large', 10, 100])]);
    expect(r.discrepancies.map((d) => [d.customer, d.cause, d.title])).toEqual([['gone', 'usage_stopped', 'gone has no usage recorded for this period, but had 701 in the previous report (2026-01-01 to 2026-02-01) and is still invoiced']]);
    expect(r.warnings).toEqual([]);
  });
  it('usage under a model with no plan yet is usage', () => {
    const r = run([row('gone', 'new'), row('other', 'large')], [bill('gone'), bill('other', ['large', 10, 100])]);
    expect(r.discrepancies.map((d) => [d.customer, d.cause])).toEqual([['gone', 'unpriced_value']]);
  });
  it('no usage under any model while customers are invoiced is said once', () => {
    const r = run([{ ...row('old', 'large'), timestamp: '2026-01-02T00:00:00Z' }], [bill('other')]);
    expect(r.warnings.filter((w) => w.includes('No billable usage is recorded for the period'))).toHaveLength(1);
  });
  it('usage of customers with no invoice yet is usage: nothing says the export stopped', () => {
    // Before: asked of the invoiced customers only, so one on a flat fee beside others not invoiced yet read as no usage at all (2026-12-16 code review).
    const r = run([row('b', 'large', '10000'), row('c', 'small', '10000')], [bill('flat')]);
    expect(r.warnings.filter((w) => w.includes('No billable usage is recorded for the period'))).toEqual([]);
  });

  it('a finding under a model whose plan was taken out is not looked at again, not gone', () => {
    const usage = [row('a', 'large', '100'), row('a', 'small', '50'), row('b', 'small', '50')];
    const at = (p: Record<string, { name: string; model: ReturnType<typeof per> }>, providerTotals: Record<string, Record<string, string>>) => reconcileRevenueByDimension({ period, aggregation: 'sum', detectedAt: '2026-03-03T00:00:00Z', rules: { provider: 'stripe' }, dimension: { key: 'model', plans: p }, usage, providerTotals });
    const before = at(plans, { large: { a: '60' }, small: { a: '50', b: '20' } });
    const [large, small] = [before.discrepancies.find((d) => d.customer === 'a')!, before.discrepancies.find((d) => d.customer === 'b')!];
    const after = applyPreviousReport(at({ small: plans.small }, { large: { a: '60' }, small: { a: '50', b: '50' } }), before);
    expect(after.partlyChecked).toEqual(['a']);
    expect(after.noLongerDetected).toEqual([small.id]);
    expect(after.warnings.join('\n')).toContain(`1 earlier finding was not looked at again, because this run could not read or price the customer in full: ${large.id} (a)`);
  });
});
