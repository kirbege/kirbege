/**
 * Financial-accuracy harness of the adversarial review (2026-12-06), written without reading the product's tests.
 *
 * Every expectation below is computed by hand in the comment next to it, from the scenario's facts, NOT from
 * Kirbege's own logic. A failing test here is a confirmed defect (the engine's answer differs from the truth);
 * "OBSERVED" lines record what the engine actually produced so the report can quote it.
 *
 * Plan used unless stated: per_unit $0.10, no allowance → price(u) = 10u cents.
 */
import { describe, expect, it } from 'vitest';
import { reconcileRevenue, submittedFromRecording, parseTestFile, type AssuranceInput, type NormalizedInvoice, type RecordedEvent } from '@kirbege/core';
import { calculateInvoice } from '@kirbege/pricing-engine';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
const detectedAt = '2026-02-10T00:00:00Z';
const flat = { name: 'flat', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe' }, plans: { flat: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } } });
const rec = (id: string, customer: string, quantity: string, extra: Partial<RecordedEvent> = {}): RecordedEvent => ({ id, customer, eventName: 'api', quantity, timestamp: T, receivedAt: T, ...extra });
const base = (over: Partial<AssuranceInput>): AssuranceInput => ({ period, plan: flat, aggregation: 'sum', usage: [], detectedAt, ...over });
const inv = (id: string, customer: string, qty: string, amountMinor: number, extra: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({
  id, customer, period, currency: 'usd', status: 'paid', source: 'test', totalMinor: amountMinor,
  lines: [{ id: `${id}_l1`, kind: 'usage', quantity: qty, amountMinor }], ...extra,
});
const observe = (label: string, r: ReturnType<typeof reconcileRevenue>) => {
  // Printed so TEST_RESULTS.md can quote the engine's own output.
  console.log(`OBSERVED ${label}: ${JSON.stringify({ summary: r.summary, findings: r.discrepancies.map((d) => [d.customer, d.category, d.cause, d.confidence, d.units, d.impact.amountMinor]) })}`);
};

describe('FIN-01 model-predicted drops promoted to confirmed when the gap is already explained', () => {
  // Ledger: e1 (10, never sent) + e2 (10, sent 40 days late → the Stripe model predicts too_old).
  // Truth: the provider actually counted e2 (provider total = 10). Only e1 is lost: 10 units = 100 cents confirmed.
  it('confirmed under-billing equals the real loss (100 cents)', () => {
    const usage = [{ id: 'e1', customer: 'cus_a', quantity: '10', timestamp: T }, { id: 'e2', customer: 'cus_a', quantity: '10', timestamp: T }];
    const submitted = submittedFromRecording(file, [rec('e2', 'cus_a', '10', { receivedAt: '2026-02-25T00:00:00Z' })], period, 'rec');
    const r = reconcileRevenue(base({ usage, submitted, providerTotals: { cus_a: '10' }, providerSource: 'stripe' }));
    observe('FIN-01', r);
    expect(r.summary.confirmedUnderBilledMinor).toBe(100);
  });
});

describe('FIN-02 duplicated ledger rows become confirmed revenue loss', () => {
  // Ledger export with a join fan-out: e1 appears twice (same id, customer, quantity, time). Sent once, counted once,
  // provider total 10. Truth: nothing is lost; the ledger is wrong. Expected confirmed under-billing: 0.
  it('a ledger row duplicated by the export is not a confirmed loss', () => {
    const row = { id: 'e1', customer: 'cus_a', quantity: '10', timestamp: T };
    const submitted = submittedFromRecording(file, [rec('e1', 'cus_a', '10')], period, 'rec');
    const r = reconcileRevenue(base({ usage: [row, { ...row }], submitted, providerTotals: { cus_a: '10' }, providerSource: 'stripe' }));
    observe('FIN-02', r);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
  });
  it('same with no send log at all (ledger vs provider totals only)', () => {
    const row = { id: 'e1', customer: 'cus_a', quantity: '10', timestamp: T };
    const r = reconcileRevenue(base({ usage: [row, { ...row }], providerTotals: { cus_a: '10' }, providerSource: 'stripe' }));
    observe('FIN-02b', r);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
  });
});

describe('FIN-03 wrong-customer finding when the right customer was ALSO billed', () => {
  // e1 belongs to cus_a. Sent to cus_a (counted) and, 25h later with the same identifier, to cus_b (outside Stripe's
  // 24h dedupe window → counted). Provider totals: a=10, b=10. Truth: cus_a billed correctly (0 under), cus_b
  // over-billed 10 units (−100 cents). Confirmed under-billing must be 0.
  it('cus_a is not reported as a confirmed loss', () => {
    const usage = [{ id: 'e1', customer: 'cus_a', quantity: '10', timestamp: T }];
    const submitted = submittedFromRecording(file, [rec('e1', 'cus_a', '10'), rec('e1', 'cus_b', '10', { receivedAt: '2026-01-11T13:00:00Z' })], period, 'rec');
    const r = reconcileRevenue(base({ usage, submitted, providerTotals: { cus_a: '10', cus_b: '10' }, providerSource: 'stripe' }));
    observe('FIN-03', r);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
    expect(r.summary.confirmedOverBilledMinor).toBe(100);
  });
});

describe('FIN-04 duplicate invoice', () => {
  // cus_a used 100 units; Stripe issued the same invoice twice (100 units, 1000 cents each). Graduated plan:
  // first 100 units at $0.10, the rest at $0.05. Truth: over-billed by exactly one invoice = 1000 cents.
  const grad = { name: 'grad', model: { currency: 'usd', usage: { type: 'graduated' as const, tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf' as const, unitPrice: '0.05' }] } } };
  it('reports 1000 cents of over-billing (as confirmed or at least potential), not a 500-cent pricing error', () => {
    const r = reconcileRevenue(base({ plan: grad, usage: [{ customer: 'cus_a', quantity: '100', timestamp: T }], invoices: [inv('in_1', 'cus_a', '100', 1000), inv('in_2', 'cus_a', '100', 1000)] }));
    observe('FIN-04', r);
    const over = r.summary.confirmedOverBilledMinor + r.summary.potentialOverBilledMinor;
    expect(over).toBe(1000);
  });
});

describe('FIN-05 one-cent rounding differences are "confirmed" pricing errors', () => {
  // Graduated, two tiers at $0.005; 3 + 3 units. Per-tier rounding (engine): 1.5¢→2¢ twice = 4¢. A provider that
  // rounds the line total: 3¢. Truth: the plan is honoured; only the rounding convention differs. A 1-cent
  // difference should not be a CONFIRMED (severity high) finding without a rounding tolerance.
  const g = { name: 'g', model: { currency: 'usd', usage: { type: 'graduated' as const, tiers: [{ upTo: 3, unitPrice: '0.005' }, { upTo: 'inf' as const, unitPrice: '0.005' }] } } };
  it('is not confirmed', () => {
    const r = reconcileRevenue(base({ plan: g, usage: [{ customer: 'cus_a', quantity: '6', timestamp: T }], invoices: [inv('in_1', 'cus_a', '6', 3)] }));
    observe('FIN-05', r);
    const pricing = r.discrepancies.filter((d) => d.category === 'pricing');
    expect(pricing.filter((d) => d.confidence === 'confirmed')).toHaveLength(0);
  });
});

describe('FIN-06 absent provider data is read as zero usage', () => {
  // The provider read returned nothing for cus_a (an API page failed, a customer not mapped, a meter not read).
  // Truth: unknown. A confirmed 1000-cent loss is not supported by evidence.
  it('a customer missing from provider totals is not a confirmed loss', () => {
    const r = reconcileRevenue(base({ usage: [{ customer: 'cus_a', quantity: '100', timestamp: T }], providerTotals: {}, providerSource: 'stripe' }));
    observe('FIN-06', r);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
  });
});

describe('FIN-07 ledger rows without a timestamp are assumed to be in the period', () => {
  // 50 units with no timestamp (could be from any month). Provider counted 0 for January.
  it('undated usage is not a confirmed loss for this period', () => {
    const r = reconcileRevenue(base({ usage: [{ customer: 'cus_a', quantity: '50' }], providerTotals: { cus_a: '0' }, providerSource: 'stripe' }));
    observe('FIN-07', r);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
  });
});

describe('FIN-08 missing invoice + provider shortfall overlap', () => {
  // Ledger 100, provider counted 90, no invoice yet past period end. Truth: at most 1000 cents at risk in total
  // (price(100)). Engine reports confirmed price(100)−price(90)=100 AND potential 1000 for the missing invoice.
  it('confirmed + potential under-billing does not exceed price(ledger)', () => {
    const r = reconcileRevenue(base({ usage: [{ customer: 'cus_a', quantity: '100', timestamp: T }], providerTotals: { cus_a: '90' }, providerSource: 'stripe', invoices: [inv('in_b', 'cus_b', '0', 0)] }));
    observe('FIN-08', r);
    expect(r.summary.confirmedUnderBilledMinor + r.summary.potentialUnderBilledMinor).toBeLessThanOrEqual(1000);
  });
});

describe('FIN-09 invoice line partially overlapping the period is counted whole', () => {
  // A line for Dec 15 – Jan 15 with 100 units; ledger January usage 50 (all after Jan 15 … none in the line's half).
  // Truth: the line is mostly December; comparing its full 100 units to January's 50 is meaningless.
  it('does not produce a confirmed finding from a mismatched window', () => {
    const line = { id: 'l1', kind: 'usage' as const, quantity: '100', amountMinor: 1000, period: { start: '2025-12-15T00:00:00Z', end: '2026-01-15T00:00:00Z' } };
    const r = reconcileRevenue(base({ usage: [{ customer: 'cus_a', quantity: '50', timestamp: '2026-01-20T00:00:00Z' }], invoices: [{ ...inv('in_1', 'cus_a', '0', 0), lines: [line], totalMinor: 1000 }] }));
    observe('FIN-09', r);
    expect(r.discrepancies.filter((d) => d.confidence === 'confirmed')).toHaveLength(0);
  });
});

describe('FIN-10 invariant: usage findings for a customer add up to price(ledger) − price(billed)', () => {
  // Independent graduated pricer (not the engine's): per tier, round half up per tier line, sum.
  const tiers: [number, number][] = [[100, 0.12], [1000, 0.07], [Infinity, 0.031]];
  const refPrice = (u: number) => {
    let lower = 0; let total = 0;
    for (const [upTo, p] of tiers) { const units = Math.max(0, Math.min(u, upTo) - lower); if (units > 0) total += Math.round(units * p * 100 + 1e-9); lower = upTo; }
    return total;
  };
  const plan = { name: 'g3', model: { currency: 'usd', usage: { type: 'graduated' as const, tiers: [{ upTo: 100, unitPrice: '0.12' }, { upTo: 1000, unitPrice: '0.07' }, { upTo: 'inf' as const, unitPrice: '0.031' }] } } };
  it('reference pricer agrees with the pricing engine on 2000 random integer quantities', () => {
    let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 2000; i++) { const u = Math.floor(rnd() * 5000); expect(calculateInvoice(plan.model, { usage: String(u) }).totalMinor).toBe(refPrice(u)); }
  });
  it('per-customer sum of priced usage findings ties to the reference difference (200 random cases, provider totals)', () => {
    let seed = 11; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let k = 0; k < 200; k++) {
      const n = 1 + Math.floor(rnd() * 8);
      const usage = Array.from({ length: n }, (_, i) => ({ id: `e${i}`, customer: 'cus_a', quantity: String(1 + Math.floor(rnd() * 400)), timestamp: T }));
      const ledgerTotal = usage.reduce((s, r) => s + Number(r.quantity), 0);
      const sent = usage.filter(() => rnd() > 0.3);
      const submitted = submittedFromRecording(file, sent.map((r) => rec(r.id, r.customer, r.quantity)), period, 'rec');
      const billedTotal = sent.reduce((s, r) => s + Number(r.quantity), 0);
      const r = reconcileRevenue(base({ plan, usage, submitted, providerTotals: { cus_a: String(billedTotal) }, providerSource: 'stripe' }));
      const sum = r.discrepancies.filter((d) => d.measure === 'units').reduce((s, d) => s + (d.impact.amountMinor ?? 0), 0);
      expect(sum).toBe(refPrice(ledgerTotal) - refPrice(billedTotal));
      expect(r.summary.confirmedUnderBilledMinor).toBe(refPrice(ledgerTotal) - refPrice(billedTotal));
    }
  });
});

describe('FIN-11 invoice totals mix currencies', () => {
  // A EUR invoice for a USD plan: the per-customer invoicedTotalMinor should not add cents and euro cents.
  it('invoicedTotalMinor is not a cross-currency sum', () => {
    const r = reconcileRevenue(base({ usage: [{ customer: 'cus_a', quantity: '10', timestamp: T }], invoices: [inv('in_1', 'cus_a', '10', 100), inv('in_2', 'cus_a', '10', 90, { currency: 'eur' })] }));
    observe('FIN-11', r);
    const c = r.customers.find((x) => x.customer === 'cus_a')!;
    expect(c.invoicedTotalMinor === 190).toBe(false);
  });
});

describe('FIN-12 a mid-period price change is reported as a pricing error', () => {
  // Jan 1–15 at $0.10 (50 units → 500¢), Jan 15–31 at $0.12 after an agreed price increase (50 units → 600¢), two
  // invoice lines. The run has one plan per customer ($0.10). Truth: no error. Engine has no notion of the change.
  it('agreed price change is not a confirmed pricing finding', () => {
    const lines = [
      { id: 'l1', kind: 'usage' as const, quantity: '50', amountMinor: 500, period: { start: '2026-01-01T00:00:00Z', end: '2026-01-15T00:00:00Z' } },
      { id: 'l2', kind: 'usage' as const, quantity: '50', amountMinor: 600, period: { start: '2026-01-15T00:00:00Z', end: '2026-02-01T00:00:00Z' } },
    ];
    const r = reconcileRevenue(base({ usage: [{ customer: 'cus_a', quantity: '100', timestamp: T }], invoices: [{ ...inv('in_1', 'cus_a', '0', 0), lines, totalMinor: 1100 }] }));
    observe('FIN-12', r);
    expect(r.discrepancies.filter((d) => d.confidence === 'confirmed')).toHaveLength(0);
  });
});

describe('Controls that held (true negatives / true positives)', () => {
  it('clean data: no findings', () => {
    const usage = [{ id: 'e1', customer: 'cus_a', quantity: '10', timestamp: T }];
    const submitted = submittedFromRecording(file, [rec('e1', 'cus_a', '10')], period, 'rec');
    const r = reconcileRevenue(base({ usage, submitted, providerTotals: { cus_a: '10' }, invoices: [inv('in_1', 'cus_a', '10', 100)] }));
    expect(r.discrepancies).toHaveLength(0);
  });
  it('retry with same identifier inside 24h: no finding', () => {
    const usage = [{ id: 'e1', customer: 'cus_a', quantity: '10', timestamp: T }];
    const submitted = submittedFromRecording(file, [rec('e1', 'cus_a', '10'), rec('e1', 'cus_a', '10', { receivedAt: '2026-01-10T13:00:00Z' })], period, 'rec');
    const r = reconcileRevenue(base({ usage, submitted, providerTotals: { cus_a: '10' } }));
    expect(r.discrepancies).toHaveLength(0);
  });
  it('retry with a new identifier is found as potential duplicate (−100¢)', () => {
    const usage = [{ id: 'e1', customer: 'cus_a', quantity: '10', timestamp: T }];
    const submitted = submittedFromRecording(file, [rec('e1', 'cus_a', '10'), rec('e9', 'cus_a', '10')], period, 'rec');
    const r = reconcileRevenue(base({ usage, submitted, providerTotals: { cus_a: '20' } }));
    expect(r.discrepancies.map((d) => [d.category, d.confidence, d.impact.amountMinor])).toEqual([['duplicate_usage', 'potential', -100]]);
  });
  it('event at exactly period end belongs to the next period (end exclusive)', () => {
    const usage = [{ id: 'e1', customer: 'cus_a', quantity: '10', timestamp: '2026-02-01T00:00:00Z' }];
    const r = reconcileRevenue(base({ usage, providerTotals: {} }));
    expect(r.summary.ledgerUnits).toBe('0');
  });
  it('a +14:00 offset timestamp is placed by its UTC instant', () => {
    // 2026-02-01T09:00+14:00 = 2026-01-31T19:00Z → January.
    const usage = [{ id: 'e1', customer: 'cus_a', quantity: '10', timestamp: '2026-02-01T09:00:00+14:00' }];
    const r = reconcileRevenue(base({ usage, providerTotals: { cus_a: '10' } }));
    expect(r.summary.ledgerUnits).toBe('10');
    expect(r.discrepancies).toHaveLength(0);
  });
  it('JPY (0 minor digits) prices without fractional yen', () => {
    const yen = { name: 'y', model: { currency: 'jpy', minorUnitDigits: 0, usage: { type: 'per_unit' as const, unitPrice: '1.5' } } };
    const r = reconcileRevenue(base({ plan: yen, usage: [{ customer: 'cus_a', quantity: '3', timestamp: T }], providerTotals: { cus_a: '0' } }));
    // 3 × 1.5 = 4.5 → half up → 5 yen.
    expect(r.summary.confirmedUnderBilledMinor).toBe(5);
  });
  it('decimal quantities do not drift (0.1 + 0.2)', () => {
    const r = reconcileRevenue(base({ usage: [{ customer: 'cus_a', quantity: '0.1', timestamp: T }, { customer: 'cus_a', quantity: '0.2', timestamp: T }], providerTotals: { cus_a: '0.3' } }));
    expect(r.discrepancies).toHaveLength(0);
  });
});
