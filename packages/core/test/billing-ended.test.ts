/**
 * A subscription that ends inside the period (a cancellation): Stripe bills usage up to the last line's end, and its
 * meter keeps counting after it. Shaped like the Stripe test-mode run W6 (docs/stripe-verification.md, "Billing
 * window edges"): 100 units before the cancellation, 40 dated before it but sent after, 20 dated after it.
 */
import { describe, expect, it } from 'vitest';
import type { AppUsageRecord, NormalizedInvoice } from '../src/index.js';
import { reconcileRevenue, reconcileRevenueByDimension } from './known.js';

const period = { start: '2027-01-01T00:00:00Z', end: '2027-02-01T00:00:00Z' };
const plan = { name: 'a', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const usage: AppUsageRecord[] = [
  { id: 'u1', customer: 'cus_a', quantity: '100', timestamp: '2027-01-05T12:00:00Z' },
  { id: 'u2', customer: 'cus_a', quantity: '40', timestamp: '2027-01-12T12:00:00Z' },
  { id: 'u3', customer: 'cus_a', quantity: '20', timestamp: '2027-01-16T12:00:00Z' },
];
const invoice: NormalizedInvoice = {
  id: 'in_1', customer: 'cus_a', status: 'open', period: { start: period.start, end: '2027-01-15T00:00:00Z' }, currency: 'usd', totalMinor: 1000, source: 'stripe',
  lines: [{ id: 'il_1', kind: 'usage', quantity: '100', amountMinor: 1000, period: { start: period.start, end: '2027-01-15T00:01:00Z' } }],
};
const run = (after?: { from: string; units: string }) => reconcileRevenue({
  period, plan, aggregation: 'sum', usage, detectedAt: '2027-02-01T02:00:00Z',
  providerTotals: { cus_a: '160' }, providerSource: 'Stripe meter', invoices: [invoice], invoicesSource: 'Stripe invoices',
  ...(after ? { providerAfterBillingEnded: { cus_a: after } } : {}),
});
const summary = (r: ReturnType<typeof run>) => r.discrepancies.map((d) => [d.category, d.confidence, d.cause, d.impact.amountMinor ?? null]);

describe('usage after a subscription ended inside the period', () => {
  it('only the usage before the end is confirmed; what was counted after it is its own finding, to investigate', () => {
    const r = run({ from: '2027-01-15T00:01:00Z', units: '20' });
    expect(summary(r)).toEqual([
      ['unexplained_difference', 'investigate', 'usage_after_billing_ended', 200],
      ['invoice_quantity', 'confirmed', 'invoice_quantity', 400],
    ]);
    expect(r.summary.confirmedUnderBilledMinor).toBe(400);
    const after = r.discrepancies.find((d) => d.cause === 'usage_after_billing_ended')!;
    expect(after.title).toBe('20 units were counted for cus_a after its last billed usage line ended (2027-01-15T00:01:00Z), and no invoice read bills them: the subscription ended, or it renewed then and its next invoice bills them');
    expect(after.evidence.some((e) => e.kind === 'invoice' && e.detail.includes('2027-01-15T00:01:00Z'))).toBe(true);
  });

  it('read after the end and nothing counted there: everything counted is inside the time billed, so all of it is confirmed', () => {
    expect(summary(run({ from: '2027-01-15T00:01:00Z', units: '0' }))).toEqual([['invoice_quantity', 'confirmed', 'invoice_quantity', 600]]);
  });

  it('without the reading, the difference may be usage from after the end: to investigate, never confirmed', () => {
    expect(summary(run())).toEqual([['invoice_quantity', 'investigate', 'other_period_invoice', 600]]);
  });
});

describe('with usage split by value: what came after the end is given per value', () => {
  const split = (after?: Parameters<typeof reconcileRevenueByDimension>[0]['providerAfterBillingEnded']) => reconcileRevenueByDimension({
    period, dimension: { key: 'model', plans: { large: plan, small: plan } }, aggregation: 'sum', detectedAt: '2027-02-01T02:00:00Z',
    usage: [...usage.map((r) => ({ ...r, fields: { model: 'small' } })), { id: 'u4', customer: 'cus_a', quantity: '5', timestamp: '2027-01-25T12:00:00Z', fields: { model: 'large' } }],
    providerTotals: { small: { cus_a: '160' }, large: { cus_a: '5' } }, providerSource: 'Stripe meters',
    invoices: [{ ...invoice, lines: invoice.lines.map((l) => ({ ...l, dimension: 'small' })) }], invoicesSource: 'Stripe invoices',
    ...(after ? { providerAfterBillingEnded: after } : {}),
  });
  const rows = (r: ReturnType<typeof split>) => r.discrepancies.map((d) => [d.dimension?.value, d.confidence, d.cause, d.impact.amountMinor]).sort();

  it('each value keeps its own; a value with no invoice line, all of it counted after the end, confirms nothing', () => {
    const from = '2027-01-15T00:01:00Z';
    const r = split({ small: { cus_a: { from, units: '20' } }, large: { cus_a: { from, units: '5', counted: { start: '2027-01-20T00:00:00Z', end: period.end } } } });
    expect(rows(r)).toEqual([
      ['large', 'investigate', 'usage_after_billing_ended', 50],
      ['small', 'confirmed', 'invoice_quantity', 400],
      ['small', 'investigate', 'usage_after_billing_ended', 200],
    ]);
    expect(r.discrepancies.filter((d) => d.cause === 'usage_after_billing_ended').map((d) => d.evidence[0]!.detail).sort()).toEqual([
      `counted 20 units from ${from} to the period's end`, `counted 5 units from 2027-01-20T00:00:00Z to ${period.end}`,
    ]);
  });

  it('without it, no value confirms anything: the usage may be from after the end', () => {
    expect(rows(split())).toEqual([['large', 'investigate', 'other_period_invoice', 50], ['small', 'investigate', 'other_period_invoice', 600]]);
  });
});
