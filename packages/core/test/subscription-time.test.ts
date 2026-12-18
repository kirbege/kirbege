/**
 * When the provider says that a customer's subscription ran for part of the period only, what they used outside that time
 * may be nobody's to pay. A provider's count that lacks it is no loss for certain; one short inside it is.
 */
import { describe, expect, it } from 'vitest';
import type { AssuranceInput, NormalizedInvoice } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const half = { acme: [{ start: JAN.start, end: '2026-01-15T00:00:00Z' }] };
const used = (...days: string[]) => days.map((d) => ({ id: `e-${d}`, customer: 'acme', quantity: '500', timestamp: `2026-01-${d}T12:00:00Z` }));
const run = (over: Partial<AssuranceInput>) => {
  const r = reconcileRevenue({
    period: JAN, plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z',
    usage: used('10', '20'), providerTotals: { acme: '500' }, providerSource: 'Lago api', ...over,
  });
  return { r, found: r.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]) };
};

describe('a subscription that ran for part of the period, by the provider\'s dates', () => {
  it('500 units used after it ended are to investigate, with the time it ran; the same shortfall inside it is confirmed', () => {
    const { r, found } = run({ providerSubscribedFor: half });
    expect(found).toEqual([['investigate', 'other_period_invoice', 5000]]);
    expect(r.discrepancies[0]!.title).toContain('their subscription is billed for part of the period only (2026-01-01T00:00:00Z to 2026-01-15T00:00:00Z)');
    expect(r.summary).toMatchObject({ confirmedUnderBilledMinor: 0 });
    expect(run({ providerSubscribedFor: half, usage: used('09', '10', '12'), providerTotals: { acme: '1000' } }).found).toEqual([['confirmed', 'provider_shortfall', 5000]]);
    expect(run({ usage: used('09', '10', '20'), providerTotals: { acme: '1000' } }).found).toEqual([['confirmed', 'provider_shortfall', 5000]]);
  });

  it('billed for none of the period (a free trial all month): to investigate, whenever it was used', () => {
    const { r, found } = run({ providerSubscribedFor: { acme: [] } });
    expect(found).toEqual([['investigate', 'other_period_invoice', 5000]]);
    expect(r.discrepancies[0]!.title).toContain('their subscription is billed for none of the period: usage');
  });

  it('no invoice, and no count: a missing one is to investigate where the subscription was billed for part of the period, or none', () => {
    const invoiceOf = (customer: string): NormalizedInvoice => ({ id: 'i', customer, currency: 'usd', period: JAN, totalMinor: 100, source: 'x', lines: [{ id: 'l', kind: 'usage', quantity: '10', amountMinor: 100 }] });
    const missing = (providerSubscribedFor?: AssuranceInput['providerSubscribedFor'], day = '20') => {
      const r = reconcileRevenue({
        period: JAN, plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z',
        usage: [...used(day), { id: 'o', customer: 'other', quantity: '10', timestamp: '2026-01-10T00:00:00Z' }], invoices: [invoiceOf('other')], invoicesSource: 'x', ...(providerSubscribedFor ? { providerSubscribedFor } : {}),
      });
      return r.discrepancies.filter((d) => d.cause === 'missing_invoice').map((d) => [d.confidence, d.impact.amountMinor, /billed for (.*?): some or all/.exec(d.title)?.[1]]);
    };
    expect(missing(half)).toEqual([['investigate', null, 'part of it only (2026-01-01T00:00:00Z to 2026-01-15T00:00:00Z)']]);
    expect(missing({ acme: [] })).toEqual([['investigate', null, 'none of it']]);
    // All of it used while the subscription was billed, or nothing said of when it was: the charge may be owed.
    for (const may of [missing(half, '10'), missing()]) expect(may).toEqual([['potential', 5000, undefined]]);
  });

  it('dates that cover all of the period say nothing', () => {
    expect(run({ usage: used('09', '10', '20'), providerTotals: { acme: '1000' }, providerSubscribedFor: { acme: [...half.acme, { start: '2026-01-15T00:00:00Z', end: JAN.end }] } }).found).toEqual([['confirmed', 'provider_shortfall', 5000]]);
  });

  it('a single event, never sent and dated after the end, is to investigate, and one dated inside it is confirmed', () => {
    const sent = (id: string, d: string) => ({ id, customer: 'acme', quantity: '500', timestamp: `2026-01-${d}T12:00:00Z`, status: 'counted' as const });
    const log = { submitted: [sent('e-10', '10'), sent('e-25', '25')], submittedSource: 'send log' };
    const late = run({ ...log, usage: used('10', '20', '25'), providerTotals: { acme: '1000' }, providerSubscribedFor: half });
    expect(late.found).toEqual([['investigate', 'never_sent', 5000]]);
    expect(late.r.discrepancies[0]!.evidence.map((e) => e.detail).join()).toContain("acme's subscription is billed for part of the period only");
    const inside = run({ ...log, usage: used('10', '12', '25'), providerTotals: { acme: '1000' }, providerSubscribedFor: half });
    expect(inside.found).toEqual([['confirmed', 'never_sent', 5000]]);
  });

  it('with invoices too, only the time both give is sure', () => {
    const invoice: NormalizedInvoice = { id: 'i', customer: 'acme', currency: 'usd', period: JAN, totalMinor: 5000, source: 'x', lines: [{ id: 'l', kind: 'usage', quantity: '500', amountMinor: 5000, period: { start: '2026-01-08T00:00:00Z', end: JAN.end } }] };
    const { r, found } = run({ providerSubscribedFor: half, invoices: [invoice], usage: used('10', '05') });
    expect(found).toEqual([['investigate', 'other_period_invoice', 5000]]);
    expect(r.discrepancies[0]!.title).toContain('(2026-01-08T00:00:00Z to 2026-01-15T00:00:00Z)');
  });
});
