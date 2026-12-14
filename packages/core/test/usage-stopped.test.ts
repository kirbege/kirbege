import { describe, expect, it } from 'vitest';
import { reconcileRevenue, type AssuranceInput, type NormalizedInvoice } from '../src/index.js';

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

  it('says nothing for a customer with no invoice (that is a missing invoice) or no previous usage', () => {
    const r = reconcileRevenue(base([{ id: 'e1', customer: 'bolt', quantity: '10', timestamp: '2026-02-02T00:00:00Z' }], [inv('bolt', 10)], {
      previousUsage: { period, source: 'p.json', usage: { gone: '50', bolt: '0' } },
    }));
    expect(r.discrepancies.filter((d) => d.cause === 'usage_stopped')).toEqual([]);
  });
});
