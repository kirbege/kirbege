/**
 * Checks that read an invoice as a whole (credit notes, prepaid credit, postpaid commitments) and the evidence an
 * invoice can give about single events. Each was once wrong in a way that put an amount in a report the data did not
 * support: repeated once per value of a split run, counted over usage outside a commitment's term, or taken from an
 * invoice quantity that was not the period's usage.
 */
import { describe, expect, it } from 'vitest';
import type { AssuranceInput, NormalizedInvoice } from '../src/index.js';
import { reconcileRevenue, reconcileRevenueByDimension } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const perUnit = (unitPrice: string) => ({ currency: 'usd', usage: { type: 'per_unit' as const, unitPrice } });
const T = '2026-01-10T00:00:00Z';

describe('a run split by value checks each invoice once', () => {
  const plans = { small: { name: 'small', model: perUnit('0.10') }, large: { name: 'large', model: perUnit('0.20') } };
  const usage = [
    { id: 'e1', customer: 'a', quantity: '100', timestamp: T, fields: { model: 'small' } },
    { id: 'e2', customer: 'a', quantity: '100', timestamp: T, fields: { model: 'large' } },
  ];
  // One invoice: 10.00 for the small model, 20.00 for the large one, 30.00 of prepaid credit drawn.
  const invoice = (over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({
    id: 'in_1', customer: 'a', period, currency: 'usd', status: 'paid', source: 'test', totalMinor: 0,
    lines: [
      { id: 'l1', kind: 'usage', quantity: '100', amountMinor: 1000, dimension: 'small', priceRef: 'prod-small' },
      { id: 'l2', kind: 'usage', quantity: '100', amountMinor: 2000, dimension: 'large', priceRef: 'prod-large' },
      { id: 'l3', kind: 'credit', amountMinor: -3000 },
    ],
    ...over,
  });
  const run = (over: Partial<Parameters<typeof reconcileRevenueByDimension>[0]>) => reconcileRevenueByDimension({
    period, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z', dimension: { key: 'model', plans }, usage,
    providerTotals: { small: { a: '100' }, large: { a: '100' } }, providerSource: 'test', invoices: [invoice()], invoicesSource: 'test', ...over,
  });

  it('a credit note is one finding, of its own amount, and belongs to no value', () => {
    const r = run({ invoices: [invoice({ creditNotesMinor: 5000 })] });
    const notes = r.discrepancies.filter((d) => d.cause === 'credit_note');
    expect(notes.map((d) => [d.impact.amountMinor, d.dimension])).toEqual([[5000, undefined]]);
    expect(r.summary.investigateMinor).toBe(5000);
    expect(r.summary.discrepancies).toBe(r.discrepancies.length);
  });

  it('prepaid credit is checked against the whole invoice: the credit line covers both values\' usage', () => {
    const r = run({ creditBalances: { a: { balance: '30.00' } }, creditBalancesSource: 'credits.csv' });
    expect(r.discrepancies).toEqual([]);
    expect(r.notChecked.join('\n')).toMatch(/Prepaid credit is checked against the balance at the start of the period for 1 customer/);
    // And a real difference is reported once, with the whole invoice's figures.
    const short = run({ creditBalances: { a: { balance: '50.00' } }, invoices: [invoice({ lines: invoice().lines.map((l) => (l.kind === 'credit' ? { ...l, amountMinor: -1000 } : l)) })] });
    expect(short.discrepancies.map((d) => [d.cause, d.impact.amountMinor, d.dimension])).toEqual([['credit_not_applied', -2000, undefined]]);
  });

  it('a commitment is checked once, against its own product\'s usage', () => {
    const k = { id: 'k1', name: 'Minimum', amountMinor: 5000, termEnd: period.end, usedBeforeMinor: 0, trueUpMinor: 3000, source: 'contract ledger', priceRef: 'prod-large' };
    // 50.00 committed on the large model, 20.00 used there: the true-up of 30.00 is right.
    expect(run({ commitments: { a: [k] } }).discrepancies).toEqual([]);
    // A wrong true-up is one finding, not one per value.
    const wrong = run({ commitments: { a: [{ ...k, trueUpMinor: 1000 }] } });
    expect(wrong.discrepancies.map((d) => [d.cause, d.impact.amountMinor, d.dimension])).toEqual([['commitment_shortfall', 2000, undefined]]);
  });

  it('says once what invoices carry that the plan does not price', () => {
    const notes = run({}).notChecked.filter((n) => /proration and tax on invoices are not compared/.test(n));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/credits 30\.00 USD/);
  });
});

describe('a postpaid commitment counts the usage in its term only', () => {
  const plan = { name: 'pu', model: perUnit('1') };
  const jan15 = '2026-01-16T00:00:00Z';
  const line = (id: string, start: string, end: string, amountMinor: number, priceRef = 'prod') => ({ id, kind: 'usage' as const, quantity: String(amountMinor / 100), amountMinor, period: { start, end }, priceRef });
  const run = (lines: NormalizedInvoice['lines'], commitment: Partial<NonNullable<AssuranceInput['commitments']>[string][number]> = {}) => reconcileRevenue({
    period, plan, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z',
    usage: [{ id: 'e1', customer: 'a', quantity: '900', timestamp: T }], providerTotals: { a: '900' }, providerSource: 'test',
    invoices: [{ id: 'in_1', customer: 'a', period, currency: 'usd', status: 'paid', source: 'test', totalMinor: 90000, lines }], invoicesSource: 'test',
    commitments: { a: [{ id: 'k1', name: 'Minimum', amountMinor: 100000, termEnd: jan15, usedBeforeMinor: 0, trueUpMinor: 40000, source: 'contract ledger', priceRef: 'prod', ...commitment }] },
  });

  it('usage billed for after the term ended is not spend against it', () => {
    // 1,000.00 committed to the 16th: 600.00 used by then, 300.00 after. The true-up of 400.00 is right.
    const r = run([line('l1', period.start, jan15, 60000), line('l2', jan15, period.end, 30000)]);
    expect(r.discrepancies.filter((d) => d.cause === 'commitment_shortfall')).toEqual([]);
    expect(r.notChecked.join('\n')).toMatch(/Commitments ending in the period: 1 is checked/);
  });

  it('a line that runs across the term\'s end leaves the commitment unchecked, and says so', () => {
    const r = run([line('l1', period.start, period.end, 90000)]);
    expect(r.discrepancies.filter((d) => d.cause === 'commitment_shortfall')).toEqual([]);
    expect(r.notChecked.join('\n')).toMatch(/Commitment "Minimum" for a: its term ends 2026-01-16T00:00:00Z, inside the time invoice in_1 bills usage for[\s\S]*not checked/);
  });

  it('usage of another product is not spend against it', () => {
    // 600.00 on the commitment's product and 300.00 on another, all inside the term (which ends with the period).
    const r = run([line('l1', period.start, period.end, 60000), line('l2', period.start, period.end, 30000, 'other')], { termEnd: period.end });
    expect(r.discrepancies.filter((d) => d.cause === 'commitment_shortfall')).toEqual([]);
    // Without a product on the commitment every usage line counts, as before.
    const all = run([line('l1', period.start, period.end, 60000), line('l2', period.start, period.end, 30000, 'other')], { termEnd: period.end, priceRef: undefined as unknown as string });
    expect(all.discrepancies.filter((d) => d.cause === 'commitment_shortfall').map((d) => d.impact.amountMinor)).toEqual([-30000]);
  });
});

describe('an invoice as evidence about events absent from the send log', () => {
  const plan = { name: 'p', model: perUnit('1') };
  const day = { start: '2026-01-12T00:00:00Z', end: '2026-01-13T00:00:00Z' };
  const usage = [
    { id: 'e1', customer: 'c1', quantity: '10', timestamp: '2026-01-12T01:00:00Z' },
    { id: 'e2', customer: 'c1', quantity: '10', timestamp: '2026-01-12T02:00:00Z' },
    { id: 'e3', customer: 'c1', quantity: '10', timestamp: '2026-01-12T03:00:00Z' },
  ];
  // The log lacks e2, between two events it holds.
  const submitted = [usage[0]!, usage[2]!].map((e) => ({ ...e, status: 'counted' as const }));
  const run = (inv: Partial<NormalizedInvoice>, lines: NormalizedInvoice['lines']) => reconcileRevenue({
    period: day, plan, aggregation: 'sum', detectedAt: '2026-01-20T00:00:00Z', usage, usageSource: 'ledger.csv', submitted, submittedSource: 'send.jsonl',
    invoices: [{ id: 'in_1', customer: 'c1', period: day, currency: 'usd', status: 'draft', source: 'test', totalMinor: 0, lines, ...inv }], invoicesSource: 'invoices',
  });
  const never = (r: ReturnType<typeof run>) => r.discrepancies.filter((d) => d.cause === 'never_sent');

  it('an invoice for exactly the period that bills all the usage withdraws the finding: the log has a gap', () => {
    const r = run({}, [{ id: 'l1', kind: 'usage', quantity: '30', amountMinor: 3000 }]);
    expect(never(r)).toEqual([]);
    // Said on the one note there is, and no money claimed in either direction: the invoice bills what was recorded.
    expect(r.discrepancies.map((d) => [d.cause, d.confidence, d.impact.amountMinor])).toEqual([['count_disagrees', 'investigate', null]]);
    expect(r.discrepancies[0]!.evidence.map((e) => e.detail).join('\n')).toMatch(/send log has a gap/);
  });

  it('a month-to-date invoice read for one day does not: its quantity is not that day\'s usage', () => {
    const month = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
    const r = run({ period: month }, [{ id: 'l1', kind: 'usage', quantity: '400', amountMinor: 40000, period: month }]);
    expect(never(r).map((d) => d.customer)).toEqual(['c1']);
    expect(r.warnings.join('\n')).not.toMatch(/send log has a gap/);
  });

  it('an invoice that shows no quantity is not read as billing none', () => {
    const r = run({}, [{ id: 'l1', kind: 'usage', amountMinor: 2000 }]);
    expect(never(r)).toHaveLength(1);
    expect(never(r)[0]!.evidence.map((e) => e.detail).join('\n')).not.toMatch(/the invoice bills 0/);
    // A charge for all 30 recorded units says e2 was billed, whatever the log lacks.
    expect(never(run({}, [{ id: 'l1', kind: 'usage', amountMinor: 3000 }]))).toEqual([]);
  });

  it('nor is an invoice with no usage line at all (fees billed in advance)', () => {
    const r = run({}, [{ id: 'l1', kind: 'base_fee', amountMinor: 5000 }]);
    expect(never(r)).toHaveLength(1);
    expect(never(r)[0]!.evidence.map((e) => e.detail).join('\n')).not.toMatch(/the invoice bills 0/);
  });
});
