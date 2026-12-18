/**
 * What a customer owes in all (engine/whole.ts), called directly: the bound on what is confirmed for them. Each case
 * works out by hand what the plan charges for their records, less what they were invoiced or will be. Written to kill
 * the mutants Stryker found surviving (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import type { PricingModel } from '@kirbege/pricing-engine';
import { createContext, D, type Draft } from '../src/engine/context.js';
import type { BilledTime } from '../src/engine/invoices.js';
import { wholeOf } from '../src/engine/whole.js';
import type { AppUsageRecord, AssuranceInput, NormalizedInvoice } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const flat: PricingModel = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
type Line = NormalizedInvoice['lines'][number];
const row = (quantity: string, timestamp = '2026-01-10T00:00:00Z', over: Partial<AppUsageRecord> = {}): AppUsageRecord => ({ customer: 'a', quantity, timestamp, ...over });
const invoice = (lines: Line[], over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: 'in_1', customer: 'a', status: 'paid', period, currency: 'usd', totalMinor: lines.reduce((t, l) => t + l.amountMinor, 0), source: 'invoices.json', lines, ...over });
const use = (amountMinor: number): Line => ({ id: 'u', kind: 'usage', quantity: '1', amountMinor });
/** Billed from the 15th: a usage record before it is from a time nobody billed. */
const fromThe15th: BilledTime = { time: '2026-01-15 to the end', by: 'invoices', holdsUsage: false, holds: (t) => t !== null && t >= Date.parse('2026-01-15T00:00:00Z') };

interface Case {
  model?: PricingModel; rows?: AppUsageRecord[]; invoices?: NormalizedInvoice[]; billedTime?: BilledTime; awaiting?: boolean; counted?: string;
  drafts?: Draft[]; over?: Partial<AssuranceInput>;
}
function whole({ model = flat, rows = [row('100')], invoices, billedTime, awaiting = false, counted, drafts = [], over = {} }: Case) {
  const ctx = createContext({ period, plan: { name: 'p', model }, aggregation: 'sum', usage: rows, detectedAt: '2026-02-03T00:00:00Z', ...over });
  ctx.drafts.push(...drafts);
  const ledger = new Map([['a', rows.reduce((t, r) => t.plus(ctx.rowUnits(r)), new D(0))]]);
  const inv = {
    invoicesFor: new Map(invoices ? [['a', invoices]] : []),
    billedTime: new Map(billedTime ? [['a', billedTime]] : []),
    awaiting: () => (awaiting ? { reason: 'drafts still open' } : null),
  } as unknown as Parameters<typeof wholeOf>[3];
  return wholeOf(ctx, ledger, rows, inv, new Map(counted === undefined ? [] : [['a', new D(counted)]]))('a');
}
const feeFinding = (expected: string, proof?: Draft['proof']): Draft => ({
  category: 'pricing', confidence: 'potential', customer: 'a', key: 'base-fee', cause: 'wrong_fee', title: 't', expected, actual: '0', measure: 'amount_minor', evidence: [], ...(proof ? { proof } : {}),
});

describe('wholeOf: what the plan charges for the records, less what was invoiced', () => {
  it('no invoice read: the plan\'s fee and usage, all owed', () => {
    // 100 × 0.10 + 20.00 = 30.00
    expect(whole({ model: { ...flat, baseFee: '20' } })).toEqual({ least: 3000, most: 3000, give: 0, charged: 0 });
  });

  it('invoiced the usage and the fee: nothing owed, with a minor unit of give for each line', () => {
    expect(whole({ model: { ...flat, baseFee: '20' }, invoices: [invoice([use(1000), { id: 'f', kind: 'base_fee', amountMinor: 2000 }])] })).toEqual({ least: 0, most: 0, give: 2, charged: 3000 });
  });

  it('lines in another currency are not what they were charged', () => {
    expect(whole({ invoices: [invoice([use(1000)], { currency: 'eur' })] })).toEqual({ least: 1000, most: 1000, give: 0, charged: 0 });
  });

  it('the fee a finding says is due, and the one charged where nothing proves the finding', () => {
    const lines = [use(1000), { id: 'f', kind: 'base_fee', amountMinor: 500 } as Line];
    // Due 20.00 or 5.00: 30.00 or 15.00, less the 15.00 invoiced.
    expect(whole({ model: { ...flat, baseFee: '20' }, invoices: [invoice(lines)], drafts: [feeFinding('2000')] })).toEqual({ least: 0, most: 1500, give: 2, charged: 1500 });
    // Proven: 20.00 only.
    expect(whole({ model: { ...flat, baseFee: '20' }, invoices: [invoice(lines)], drafts: [feeFinding('2000', 'price_under')] })).toEqual({ least: 1500, most: 1500, give: 2, charged: 1500 });
    // A fee below nothing is due as nothing: 10.00 for the usage, less the 5.00 charged in all.
    expect(whole({ model: { ...flat, baseFee: '20' }, invoices: [invoice([use(1000), { id: 'f', kind: 'base_fee', amountMinor: -500 }])] })).toEqual({ least: 500, most: 500, give: 2, charged: 500 });
  });

  it('usage from a time nobody billed: owed at most, and at least without it', () => {
    const rows = [row('100'), row('50', '2026-01-20T00:00:00Z')];
    // All: 15.00; billed time only: 5.00. Invoiced 5.00.
    expect(whole({ rows, invoices: [invoice([use(500)])], billedTime: fromThe15th })).toEqual({ least: 0, most: 1000, give: 1, charged: 500 });
    // A time that holds all of it changes nothing.
    expect(whole({ rows, invoices: [invoice([use(500)])], billedTime: { ...fromThe15th, holdsUsage: true } })).toEqual({ least: 1000, most: 1000, give: 1, charged: 500 });
  });

  it('a row that is the sum of several counts only if its first time is billed too', () => {
    const rows = [row('100', '2026-01-20T00:00:00Z', { count: 3, firstTimestamp: '2026-01-10T00:00:00Z' }), row('50', '2026-01-20T00:00:00Z', { count: 2, firstTimestamp: '2026-01-16T00:00:00Z' })];
    // All: 15.00; billed time: only the second row, 5.00.
    expect(whole({ rows, invoices: [invoice([use(1500)])], billedTime: fromThe15th })).toEqual({ least: -1000, most: 0, give: 1, charged: 1500 });
    // With no time on a row, it is not billed time.
    expect(whole({ rows: [row('100'), { customer: 'a', quantity: '50' } as AppUsageRecord], invoices: [invoice([use(1500)])], billedTime: fromThe15th })).toEqual({ least: -1500, most: 0, give: 1, charged: 1500 });
  });

  it('a meter that keeps the last value: none of it is known to be in the billed time', () => {
    expect(whole({ rows: [row('100'), row('50', '2026-01-20T00:00:00Z')], invoices: [invoice([use(500)])], billedTime: fromThe15th, over: { aggregation: 'last' } })).toEqual({ least: -500, most: 1000, give: 1, charged: 500 });
    // Counted rows are in it as any sum's are.
    expect(whole({ rows: [row('100'), row('50', '2026-01-20T00:00:00Z')], invoices: [invoice([use(10)])], billedTime: fromThe15th, over: { aggregation: 'count' } })).toEqual({ least: 0, most: 10, give: 1, charged: 10 });
  });

  it('a count read again for the time after billing ended: the records are taken to hold as much', () => {
    // 100 units, 60 of them after billing ended: 4.00 to 10.00, less the 5.00 invoiced.
    expect(whole({ invoices: [invoice([use(500)])], over: { providerAfterBillingEnded: { a: { from: '2026-01-20T00:00:00Z', units: '60' } } } })).toEqual({ least: -100, most: 500, give: 1, charged: 500 });
  });

  it('a minimum on the usage alone is not for the fee to make up', () => {
    const model: PricingModel = { ...flat, baseFee: '5', minimumCharge: '15' };
    const minimum = (on?: 'usage'): Line => ({ id: 'm', kind: 'minimum', amountMinor: 1470, ...(on ? { minimumOn: on } : {}) });
    // 3 units: the minimum tops 0.30 up to 15.00, and the fee is on top (20.00); where the fee counts towards it, 15.00.
    expect(whole({ model, rows: [row('3')], invoices: [invoice([use(30), { id: 'f', kind: 'base_fee', amountMinor: 500 }, minimum('usage')])] })).toEqual({ least: 0, most: 0, give: 3, charged: 2000 });
    expect(whole({ model, rows: [row('3')], invoices: [invoice([use(30), { id: 'f', kind: 'base_fee', amountMinor: 500 }, minimum()])] })).toEqual({ least: -500, most: -500, give: 3, charged: 2000 });
  });

  it('while invoices are still to come, they will charge what was counted', () => {
    // Counted 150: 15.00 to come, against 5.00 so far.
    expect(whole({ invoices: [invoice([use(500)])], awaiting: true, counted: '150' })).toEqual({ least: -500, most: -500, give: 1, charged: 1500 });
    // Not awaited, or no count: what was invoiced.
    expect(whole({ invoices: [invoice([use(500)])], counted: '150' })).toEqual({ least: 500, most: 500, give: 1, charged: 500 });
    expect(whole({ invoices: [invoice([use(500)])], awaiting: true })).toEqual({ least: 500, most: 500, give: 1, charged: 500 });
  });

  it('a tolerance gives what one unit either way of the records comes to', () => {
    // 100 ± 1 units at 0.10: 0.10 either way, and a line.
    expect(whole({ invoices: [invoice([use(1000)])], over: { tolerance: '1' } })).toEqual({ least: 0, most: 0, give: 11, charged: 1000 });
  });
});
