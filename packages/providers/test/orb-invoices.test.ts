/**
 * Orb invoices that do not each bill the whole period, in money. Threshold invoices bill the subscription's usage so far
 * each time it reaches an amount; the period's own invoice bills all of it and takes that off
 * (docs.withorb.com/invoicing/threshold-invoicing, read 2026-12-16). Read together, 600 units billed ahead of 1,000 were
 * 1,600. Shaped from Orb's documentation; not run against an account with thresholds.
 */
import { describe, expect, it } from 'vitest';
import { reconcileRevenue } from '../../core/test/known.js';
import { fetchOrbInvoices, fetchOrbUsage, type ReadOnlyClient } from '../src/index.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
interface Over { partly?: string; credit?: string; status?: string; currency?: string; adjustments?: object[]; adjusted?: string }
const inv = (number: string, source: 'partial' | 'subscription', units: number, subtotal: string, o: Over = {}) => ({
  id: number, invoice_number: number, currency: 'USD', status: o.status ?? 'paid', invoice_source: source, subscription: { id: 's' }, line_items: [{
    id: `l_${number}`, name: 'Usage', quantity: units, subtotal, adjusted_subtotal: o.adjusted ?? subtotal, partially_invoiced_amount: o.partly ?? '0.00', credits_applied: o.credit ?? '0.00',
    start_date: JAN.start, end_date: JAN.end, grouping: null, adjustments: o.adjustments ?? [], price: { id: 'p', price_type: 'usage_price', currency: o.currency ?? 'USD', billable_metric: { id: 'm' } },
  }],
});
const client = (routes: (path: string) => unknown) => ({ get: async (p: string) => routes(p) }) as unknown as ReadOnlyClient;

async function run(...data: ReturnType<typeof inv>[]) {
  const read = await fetchOrbInvoices(client(() => ({ data })), ['acme'], JAN, [{ plan: 'p', billableMetric: 'm' }]);
  const report = reconcileRevenue({
    period: JAN, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, creditBalances: { acme: { balance: '30' } },
    usage: [{ id: 'e1', customer: 'acme', quantity: '1000', timestamp: '2026-01-10T00:00:00Z' }], providerTotals: { acme: '1000' }, invoices: read.invoices, invoicesHeldBack: read.heldBack,
  });
  return { read, report, found: report.discrepancies.filter((d) => !d.cause.startsWith('credit')).map((d) => [d.confidence, d.cause, d.impact.amountMinor]) };
}

describe('Orb: threshold invoices', () => {
  it('600 units billed ahead, then the month less 60.00: 1,000 units billed once', async () => {
    const r = await run(inv('T1', 'partial', 600, '60.00'), inv('O1', 'subscription', 1000, '100.00', { partly: '60.00' }));
    expect(r.read.invoices.map((i) => [i.id, i.totalMinor])).toEqual([['O1', 10000]]);
    expect([r.read.heldBack, r.read.warnings, r.found]).toEqual([{}, [], []]);
  });

  it('two thresholds: the second takes off the first, and the month both; half a cent on each, rounded up, is rounding', async () => {
    const r = await run(inv('T1', 'partial', 300, '30.00', { adjusted: '30.005' }), inv('T2', 'partial', 600, '60.00', { partly: '30.00', adjusted: '60.005' }), inv('O1', 'subscription', 1000, '100.00', { partly: '60.00' }));
    expect([r.read.heldBack, r.found]).toEqual([{}, []]);
  });

  it('the month short by 100 units is still found beside one', async () => {
    const r = await run(inv('T1', 'partial', 600, '60.00'), inv('O1', 'subscription', 900, '90.00', { partly: '60.00' }));
    // They hold 30.00 of prepaid credit, which may pay for it.
    expect(r.found).toEqual([['potential', 'invoice_quantity', 1000]]);
  });

  it('nothing is confirmed while the month\'s own invoice is missing, a draft, or takes off another amount', async () => {
    for (const [others, says] of [[[], 'no invoice read takes that off yet'], [[inv('O1', 'subscription', 1000, '100.00', { partly: '60.00', status: 'draft' })], 'no invoice read takes that off yet'], [[inv('O1', 'subscription', 1000, '100.00', { partly: '50.00' })], 'takes off another amount than they billed']] as const) {
      const r = await run(inv('T1', 'partial', 600, '60.00'), ...others);
      expect(r.read.invoices).toEqual([]);
      expect(r.read.heldBack.acme).toBeDefined();
      expect(r.read.warnings.join('\n')).toContain(says);
      expect(r.found.filter(([confidence]) => confidence === 'confirmed')).toEqual([]);
    }
  });

  it('credit spent on one is not on the month\'s invoice: taken off before it or after it, and not compared with a balance', async () => {
    for (const partly of ['60.00', '40.00']) {
      const r = await run(inv('T1', 'partial', 600, '60.00', { credit: '20.00' }), inv('O1', 'subscription', 1000, '100.00', { partly }));
      expect([r.read.heldBack, r.found]).toEqual([{}, []]);
      expect(r.report.discrepancies).toEqual([]);
      expect(r.report.notChecked.join('\n')).toContain('Prepaid credit for acme: threshold invoices billed part of its usage before it');
    }
  });
});

describe('Orb: a price in a currency of the account\'s own', () => {
  it('1,000 units at 100 credits are not 100.00 dollars: the quantity is compared, the amount is not', async () => {
    const r = await run(inv('O1', 'subscription', 900, '900.00', { currency: 'credits', credit: '900.00', adjustments: [{ adjustment_type: 'amount_discount', amount: '5.00' }] }));
    expect(r.read.invoices[0]!.lines).toEqual([expect.objectContaining({ kind: 'usage', quantity: '900', amountMinor: 0, amountUnit: 'credits' })]);
    expect(r.read.warnings.join()).toContain('priced in "credits", not in USD');
    expect(r.found).toEqual([['potential', 'invoice_quantity', 1000]]);
  });
});

describe('Orb: subscriptions that did not run all month', () => {
  const usage = (subs: object[]) => fetchOrbUsage(client((p) => (p === '/subscriptions' ? { data: subs } : { data: [{ billable_metric: { id: 'm' }, usage: [{ quantity: 5, timeframe_start: '2026-01-10T00:00:00Z', timeframe_end: '2026-01-11T00:00:00Z' }] }] })), 'm', ['acme'], JAN);
  it('one that ended before the month, or starts after it, counts nothing: not known, never 0', async () => {
    for (const sub of [{ status: 'ended', start_date: '2025-01-01T00:00:00Z', end_date: '2025-12-20T00:00:00Z' }, { status: 'active', start_date: '2026-02-03T00:00:00Z', end_date: null }]) {
      const r = await usage([{ id: 's', ...sub }]);
      expect([r.totals, r.unread]).toEqual([{}, { acme: 'no Orb subscription in this period' }]);
    }
  });
  it('one that ended inside it: its usage, and the time it ran', async () => {
    const r = await usage([{ id: 'old', status: 'ended', start_date: '2025-01-01T00:00:00Z', end_date: '2025-12-20T00:00:00Z' }, { id: 's', status: 'ended', start_date: '2025-12-20T00:00:00Z', end_date: '2026-01-15T00:00:00Z' }]);
    expect([r.totals, r.parts, r.subscribed]).toEqual([{ acme: '5' }, { acme: { s: '5' } }, { acme: [{ start: JAN.start, end: '2026-01-15T00:00:00Z' }] }]);
    expect((await usage([{ id: 's', status: 'active', start_date: '2025-01-01T00:00:00Z', end_date: null }])).subscribed).toBeUndefined();
  });
});
