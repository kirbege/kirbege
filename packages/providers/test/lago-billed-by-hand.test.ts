/**
 * Usage billed by hand in Lago is an invoice of its own (a one-off invoice), which the reader left out: the shortfall it
 * pays for was confirmed again (found beside the same in Stripe, 2026-12-17). The invoice's shape is from Lago's
 * documentation; none was made in an account.
 */
import { describe, expect, it } from 'vitest';
import { PROVIDERS } from '../../cli/src/providers.js';
import { reconcileRevenue } from '../../core/src/index.js';
import { fetchLagoInvoices, type ReadOnlyClient } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const base = { currency: 'USD', status: 'finalized', coupons_amount_cents: 0, credit_notes_amount_cents: 0, taxes_amount_cents: 0, prepaid_credit_amount_cents: 0, total_amount_cents: 0 };
const january = { ...base, lago_id: 'i1', number: 'LAG-1', issuing_date: '2026-02-01', invoice_type: 'subscription', subscriptions: [{ lago_id: 's', external_id: 's', plan_code: 'pro' }],
  fees: [{ lago_id: 'f1', amount_cents: 10_000, units: '1000.0', invoiceable: true, from_date: period.start, to_date: '2026-01-31T23:59:59Z', item: { type: 'charge', code: 'api', name: 'API' } }] };
const own = (over: object = {}, fees: object[] = [{}]) => ({ ...base, lago_id: 'i2', number: 'LAG-2', issuing_date: '2026-02-12', invoice_type: 'one_off', ...over,
  fees: fees.map((f, i) => ({ lago_id: `add_${i}`, amount_cents: 1000, units: '1.0', description: 'January usage', item: { type: 'add_on', code: 'late', name: 'Late usage' }, ...f })) });

/** 1,100 units recorded and counted, 1,000 billed: 10.00 short. Then these invoices. */
async function assure(...more: ReturnType<typeof own>[]) {
  const all = [january, ...more];
  const asked: string[] = [];
  const client = { get: async (path: string) => { asked.push(path); return path === '/invoices' ? { invoices: all.map(({ fees: _f, ...i }) => i), meta: {} } : { invoice: all.find((i) => path.endsWith(`/${i.lago_id}`)) }; } } as unknown as ReadOnlyClient;
  const read = await fetchLagoInvoices(client, ['a'], period, [{ plan: 'pro', planCode: 'pro', billableMetric: 'api' }]);
  const r = reconcileRevenue({ period, aggregation: 'sum', plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, detectedAt: '2026-03-10T00:00:00Z', says: PROVIDERS.lago.says, unitShown: true,
    usage: [{ id: 'e1', customer: 'a', quantity: '1100', timestamp: '2026-01-10T00:00:00Z' }], providerTotals: { a: '1100' }, invoices: read.invoices, invoicesHeldBack: read.heldBack });
  return { read, asked, found: r.discrepancies.map((d) => [d.confidence, d.impact.amountMinor, d.evidence.filter((e) => e.kind === 'charge_since').map((e) => e.ref)]) };
}

describe('Lago: a shortfall billed on a one-off invoice since', () => {
  it('is confirmed with none, and potential with one of exactly that amount', async () => {
    expect((await assure()).found).toEqual([['confirmed', 1000, []]]);
    expect((await assure(own())).found).toEqual([['potential', 1000, ['LAG-2/add_0']]]);
    expect((await assure(own({ issuing_date: '2026-02-01' }, [{ amount_cents: 400 }, { amount_cents: 600 }]))).found).toEqual([['potential', 1000, ['LAG-2/add_0', 'LAG-2/add_1']]]);
    expect((await assure(own({}, [{ amount_cents: 7000 }]))).found).toEqual([['confirmed', 1000, ['LAG-2/add_0']]]);
  });

  it('not one that is voided, in another currency, or a purchase of credit', async () => {
    for (const other of [own({ status: 'voided' }), own({ currency: 'EUR' }), own({ invoice_type: 'credit' }), own({}, [{ invoiceable: false }])]) {
      const r = await assure(other);
      expect(r.found).toEqual([['confirmed', 1000, []]]);
    }
    expect((await assure(own({ invoice_type: 'credit' }))).asked).toEqual(['/invoices', '/invoices/i1']);
  });

  it('one issued while the period ran counts by its amount alone: another amount is something else they bought', async () => {
    expect((await assure(own({ issuing_date: '2026-01-20' }))).found).toEqual([['potential', 1000, ['LAG-2/add_0']]]);
    const r = await assure(own({ issuing_date: '2026-01-20' }, [{ amount_cents: 7000 }]));
    expect(r.found).toEqual([['confirmed', 1000, []]]);
    expect(r.read.invoices.map((i) => [i.id, i.period.start])).toEqual([['LAG-1', period.start], ['LAG-2', period.end]]);
  });

  it('it bills nothing of the period, and says nothing of the customer\'s plan', async () => {
    const { read } = await assure(own());
    expect(read.invoices.map((i) => [i.id, i.period, i.totalMinor])).toEqual([['LAG-1', period, 10_000], ['LAG-2', { start: '2026-02-12T00:00:00Z', end: '2026-02-12T00:00:00Z' }, 1000]]);
    expect([read.customerPlans, read.priceUnknown, read.heldBack]).toEqual([{ a: 'pro' }, {}, {}]);
  });

  it('a customer with nothing but such an invoice is not said to be on an unknown plan', async () => {
    const alone = own();
    const client = { get: async (path: string) => (path === '/invoices' ? { invoices: [alone], meta: {} } : { invoice: alone }) } as unknown as ReadOnlyClient;
    const read = await fetchLagoInvoices(client, ['a'], period, [{ plan: 'pro', billableMetric: 'api' }, { plan: 'max', billableMetric: 'api_max' }]);
    expect([read.invoices.length, read.customerPlans, read.priceUnknown]).toEqual([1, {}, {}]);
  });

  it('for a period that ends inside a day, one issued that day is after it', async () => {
    const all = [own({ issuing_date: '2026-02-01' })];
    const client = { get: async (path: string) => (path === '/invoices' ? { invoices: all, meta: {} } : { invoice: all[0] }) } as unknown as ReadOnlyClient;
    const read = await fetchLagoInvoices(client, ['a'], { start: period.start, end: '2026-02-01T06:00:00Z' }, [{ plan: 'pro', billableMetric: 'api' }]);
    expect(read.invoices.map((i) => i.period.start)).toEqual(['2026-02-01T06:00:00Z']);
  });
});
