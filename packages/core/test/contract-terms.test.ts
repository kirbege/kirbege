/**
 * Two inputs from provider terms the plan cannot see: credit notes on an invoice (Stripe), and customers whose price
 * a contract may override (Metronome). Neither may ever turn into a confirmed amount the data does not prove.
 */
import { describe, expect, it } from 'vitest';
import type { AssuranceInput, NormalizedInvoice } from '../src/assurance.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const plan = { name: 'pu', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const invoice = (over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({
  id: 'in_1', customer: 'a', period, currency: 'usd', status: 'paid', source: 'test', totalMinor: 1000,
  lines: [{ id: 'l1', kind: 'usage', quantity: '100', amountMinor: 1000 }], ...over,
});
const run = (over: Partial<AssuranceInput>) => reconcileRevenue({
  period, plan, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z',
  usage: [{ id: 'e1', customer: 'a', quantity: '100', timestamp: '2026-01-10T00:00:00Z' }],
  providerTotals: { a: '100' }, providerSource: 'test', invoices: [invoice()], invoicesSource: 'test', ...over,
});

describe('credit notes', () => {
  it('are shown to investigate, with their size, and never counted as confirmed', () => {
    const r = run({ invoices: [invoice({ creditNotesMinor: 250 })] });
    expect(r.discrepancies).toHaveLength(1);
    expect(r.discrepancies[0]).toMatchObject({ cause: 'credit_note', confidence: 'investigate', impact: { amountMinor: 250 } });
    expect(r.discrepancies[0]!.recovery!.action).toBe('investigate');
  });

  it('are named on an over-billing finding for the same customer, as its possible correction', () => {
    const r = run({ invoices: [invoice({ creditNotesMinor: 200, totalMinor: 1200, lines: [{ id: 'l1', kind: 'usage', quantity: '100', amountMinor: 1200 }] })] });
    const over = r.discrepancies.find((d) => d.impact.direction === 'over_billed')!;
    expect(over.evidence.map((e) => e.detail).join('\n')).toMatch(/credit notes of 2\.00 USD .* already credited/);
  });

  it('in another currency are left out', () => {
    expect(run({ invoices: [invoice({ creditNotesMinor: 250, currency: 'eur' })] }).discrepancies.some((d) => d.cause === 'credit_note')).toBe(false);
  });
});

describe('a price the plan may not describe', () => {
  it('turns a price comparison into something to investigate', () => {
    const r = run({ invoices: [invoice({ totalMinor: 800, lines: [{ id: 'l1', kind: 'usage', quantity: '100', amountMinor: 800 }] })], priceUnknown: { a: 'a contract override' } });
    const d = r.discrepancies.find((x) => x.cause === 'usage_price')!;
    expect(d.confidence).toBe('investigate');
    expect(d.title).toContain('to investigate: a contract override');
    expect(r.notChecked.join('\n')).toMatch(/Prices for 1 customer.*a: a contract override/);
  });

  it('keeps a usage finding\'s confidence but leaves its amount out', () => {
    const r = run({ providerTotals: { a: '60' }, invoices: [invoice({ totalMinor: 600, lines: [{ id: 'l1', kind: 'usage', quantity: '60', amountMinor: 600 }] })], priceUnknown: { a: 'a contract override' } });
    const priced = r.discrepancies.filter((d) => d.measure === 'units');
    expect(priced.length).toBeGreaterThan(0);
    for (const d of priced) {
      expect(d.impact.amountMinor).toBeNull();
      expect(d.impact.method).toMatch(/^Not priced: a contract override/);
    }
  });

  it('leaves other customers alone', () => {
    const r = run({ invoices: [invoice({ totalMinor: 800, lines: [{ id: 'l1', kind: 'usage', quantity: '100', amountMinor: 800 }] })], priceUnknown: { b: 'a contract override' } });
    expect(r.discrepancies.find((x) => x.cause === 'usage_price')!.confidence).toBe('confirmed');
  });
});
