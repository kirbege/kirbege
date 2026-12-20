/**
 * A minimum on one Lago charge. Where its usage comes to less, Lago adds a second fee of the same charge: the top-up,
 * written as 1 unit (CreateTrueUpService, v1.57.0, read 2026-12-16), and its past usage adds that unit to the metric's.
 * Read as usage, the top-up was units billed at a price of their own (2026-12-16 review). Shaped from Lago's source; not
 * run against a Lago with a minimum on a charge.
 */
import { describe, expect, it } from 'vitest';
import type { TestFile } from '@kirbege/core';
import { checkLagoDrift, fetchLagoInvoices, fetchLagoUsage, importLagoPlan, type ReadOnlyClient } from '../src/index.js';
import { reconcileRevenue } from '../../core/test/known.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const time = { from_date: JAN.start, to_date: '2026-01-31T23:59:59Z' };
const item = (code: string) => ({ type: 'charge', code, name: code });
// 400 units at 0.10, topped up to 100.00.
const usage = { lago_id: 'f1', amount_cents: 4000, units: '400.0', lago_true_up_fee_id: 'f2', external_subscription_id: 's', ...time, item: item('api') };
const topUp = { lago_id: 'f2', amount_cents: 6000, units: '1.0', lago_true_up_parent_fee_id: 'f1', external_subscription_id: 's', ...time, item: item('api') };
const client = (fees: object[], past: object = {}, plan: object = {}, charges?: object[]) => ({ get: async (p: string) => {
  const inv = { lago_id: 'i', number: 'LAG-1', issuing_date: '2026-02-01', currency: 'USD', status: 'finalized', invoice_type: 'subscription', coupons_amount_cents: 0, credit_notes_amount_cents: 0, taxes_amount_cents: 0, billing_periods: [{ external_subscription_id: 's', invoicing_reason: 'subscription_periodic' }], fees };
  if (p === '/invoices') return { invoices: [inv], meta: {} };
  if (p === '/invoices/i') return { invoice: inv };
  if (p === '/subscriptions') return { subscriptions: [{ external_id: 's', status: 'active', plan_code: 'pro', started_at: '2025-06-01T00:00:00Z' }], meta: {} };
  if (p.startsWith('/plans/')) return { plan: { code: 'pro', amount_cents: 0, amount_currency: 'USD', charges: [{ billable_metric_code: 'api', charge_model: 'standard', properties: { amount: '0.10' } }], ...plan } };
  return { usage_periods: [{ from_datetime: JAN.start, to_datetime: '2026-01-31T23:59:59Z', currency: 'USD', lago_invoice_id: 'i', charges_usage: charges ?? [{ units: '401.0', amount_cents: 10000, billable_metric: { code: 'api' }, ...past }] }], meta: {} };
} }) as unknown as ReadOnlyClient;
const LINKS = [{ plan: 'pro', billableMetric: 'api' }];

async function run(model: object, fees: object[] = [usage, topUp], used = '400') {
  const c = client(fees);
  const [u, i] = [await fetchLagoUsage(c, 'api', ['acme'], JAN, { now: new Date('2026-04-01T00:00:00Z') }), await fetchLagoInvoices(c, ['acme'], JAN, LINKS)];
  const r = reconcileRevenue({
    period: JAN, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' }, ...model } },
    usage: [{ id: 'e1', customer: 'acme', quantity: used, timestamp: '2026-01-10T00:00:00Z' }], providerTotals: u.totals, providerUnread: u.unread, invoices: i.invoices, invoicesHeldBack: i.heldBack,
  });
  return { u, i, r, found: r.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]) };
}

describe('Lago: a minimum on a charge', () => {
  it('the top-up is a minimum, not a unit: 400 units were used, counted and billed', async () => {
    const { u, i, found, r } = await run({});
    expect(u.totals).toEqual({ acme: '400' });
    expect(i.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor, l.minimumOn])).toEqual([['usage', '400', 4000, undefined], ['minimum', undefined, 6000, 'usage']]);
    expect(found).toEqual([]);
    expect(r.notChecked.join('\n')).toContain('A minimum charge on the invoices of 1 customer (acme: 60.00): their plan here has no minimumCharge');
  });

  it('the top-up of the customer\'s other subscription, on the same invoice, is no unit of this one', async () => {
    const c = client([usage, { ...topUp, external_subscription_id: 's2' }]);
    expect((await fetchLagoUsage(c, 'api', ['acme'], JAN, { now: new Date('2026-04-01T00:00:00Z') })).totals).toEqual({ acme: '401' });
  });

  it('it is on the charge alone: beside a base fee, the fee does not count towards it', async () => {
    const fee = { lago_id: 'f3', amount_cents: 2500, units: '1', ...time, item: { type: 'subscription', code: 'pro', name: 'Pro' } };
    expect((await run({ minimumCharge: '100.00', baseFee: '25.00' }, [usage, topUp, fee])).found).toEqual([]);
    expect((await run({ minimumCharge: '120.00', baseFee: '25.00' }, [usage, topUp, fee])).found).toEqual([['confirmed', 'minimum', 2000]]);
  });

  it('what was lost is still found beside it, and is nobody\'s to pay while the top-up covers it', async () => {
    // 40.00 of usage is topped up to 100.00: 5.00 more of it changes nothing (confirmed before the 2026-12-17 review).
    expect((await run({}, undefined, '450')).found).toEqual([['potential', 'provider_shortfall', 500]]);
    expect((await run({}, undefined, '1450')).found).toEqual([['potential', 'provider_shortfall', 10500]]);
  });

  it('the top-up of a metric no plan names is neither its usage nor this plan\'s minimum', async () => {
    const { i } = await run({}, [usage, { ...topUp, item: item('other') }]);
    expect(i.invoices[0]!.lines[1]).toMatchObject({ kind: 'other', amountMinor: 6000 });
    expect(i.invoices[0]!.lines[1]).not.toHaveProperty('unmatchedUsage');
  });

  it('grouped by a value, the top-up\'s unit is taken off the group it is in', async () => {
    const c = client([{ ...usage, item: { ...item('api'), grouped_by: { model: 'small' } } }, { ...topUp, item: { ...item('api'), grouped_by: { model: 'small' } } }], { grouped_usage: [{ units: '401.0', grouped_by: { model: 'small' } }] });
    const r = await fetchLagoUsage(c, 'api', ['acme'], JAN, { now: new Date('2026-04-01T00:00:00Z'), dimensionKey: 'model' });
    expect([r.totals, r.byValue]).toEqual([{ acme: '400' }, { small: { acme: '400' } }]);
  });

  it('two charges on the metric: the top-up is a unit of its own charge alone, and is taken off once', async () => {
    // Before: taken off the usage of both charges, so 149 of the 150 units were counted (2026-12-16 code review).
    const now = new Date('2026-04-01T00:00:00Z');
    const fees = [{ ...usage, units: '100.0', lago_charge_id: 'ch_a' }, { ...topUp, lago_charge_id: 'ch_a' }, { ...usage, lago_id: 'f3', units: '50.0', lago_charge_id: 'ch_b', lago_true_up_fee_id: null }];
    const entry = (charge: string | undefined, units: string, groups?: object[]) => ({ units, amount_cents: 0, billable_metric: { code: 'api' }, ...(charge ? { charge: { lago_id: charge } } : {}), ...(groups ? { grouped_usage: groups } : {}) });
    const counted = async (charges: object[], of: object[] = fees) => (await fetchLagoUsage(client(of, {}, {}, charges), 'api', ['acme'], JAN, { now })).totals;
    expect(await counted([entry('ch_a', '101.0'), entry('ch_b', '50.0')])).toEqual({ acme: '150' });
    expect(await counted([entry('ch_b', '50.0'), entry('ch_a', '101.0')])).toEqual({ acme: '150' });
    // A Lago that does not name the charge on its entries, or on its fees: still once.
    expect(await counted([entry(undefined, '101.0'), entry(undefined, '50.0')])).toEqual({ acme: '150' });
    expect(await counted([entry('ch_b', '50.0'), entry('ch_a', '101.0')], [usage, topUp])).toEqual({ acme: '150' });
    // Grouped by a value, the same.
    const small = { grouped_by: { model: 'small' } };
    const grouped = fees.map((f) => ({ ...f, item: { ...item('api'), ...small } }));
    const r = await fetchLagoUsage(client(grouped, {}, {}, [entry('ch_b', '50.0', [{ units: '50.0', ...small }]), entry('ch_a', '101.0', [{ units: '101.0', ...small }])]), 'api', ['acme'], JAN, { now, dimensionKey: 'model' });
    expect([r.totals, r.byValue]).toEqual([{ acme: '150' }, { small: { acme: '150' } }]);
  });
});

describe('Lago: importing and checking a plan with a minimum', () => {
  const charge = (min?: number) => ({ charges: [{ billable_metric_code: 'api', charge_model: 'standard', properties: { amount: '0.10' }, ...(min ? { min_amount_cents: min } : {}) }] });
  const imported = (plan: object) => importLagoPlan(client([], {}, plan), 'pro', 'api');
  const drift = async (plan: object, model: object) => (await checkLagoDrift(client([], {}, plan), { plans: { pro: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' }, ...model, lago: { plan: 'pro', billableMetric: 'api' } } } } as unknown as TestFile)).plans[0]!.findings.map((f) => [f.level, f.message]);

  it('a charge\'s minimum with no fee beside it, or the plan\'s commitment, is the plan\'s minimum charge', async () => {
    expect(await imported(charge(10000))).toMatchObject({ minimumCharge: '100' });
    expect(await imported({ ...charge(), amount_cents: 2500, minimum_commitment: { amount_cents: 20000 } })).toMatchObject({ baseFee: '25', minimumCharge: '200' });
    expect(await imported(charge())).not.toHaveProperty('minimumCharge');
  });

  it('one beside a fee or a commitment cannot be written as a plan here: refused, not left out', async () => {
    await expect(imported({ ...charge(10000), amount_cents: 2500 })).rejects.toThrow(/minimum of its own \(100\).*fee/);
    await expect(imported({ ...charge(10000), minimum_commitment: { amount_cents: 20000 } })).rejects.toThrow(/minimum of its own/);
  });

  it('drift: a fee and a minimum are compared as the amounts they are, not as floats', async () => {
    const fee = { ...charge(), amount_cents: 4900 };
    for (const baseFee of ['49', '49.00', 49]) expect(await drift(fee, { baseFee }), String(baseFee)).toEqual([]);
    // One float, two amounts: 49.0000000000000001 reads as 49 once it is a JavaScript number.
    expect((await drift(fee, { baseFee: '49.0000000000000001' })).map((f) => f[1])).toEqual(['base fee: file says 49.0000000000000001 USD, Lago plan pro charges 49']);
    expect((await drift(charge(10000), { minimumCharge: '100.0000000000000001' })).map((f) => f[1])).toEqual(['minimum charge: file says 100.0000000000000001 USD, Lago plan pro charges at least 100']);
  });

  it('drift: compared with minimumCharge, or said to be something this plan cannot hold', async () => {
    expect(await drift(charge(10000), { minimumCharge: '100.00' })).toEqual([]);
    expect(await drift(charge(10000), {})).toEqual([['error', 'minimum charge: file says 0 USD, Lago plan pro charges at least 100']]);
    expect(await drift({ ...charge(), minimum_commitment: { amount_cents: 20000 } }, { minimumCharge: '100.00' })).toEqual([['error', 'minimum charge: file says 100.00 USD, Lago plan pro charges at least 200']]);
    expect(await drift(charge(), { minimumCharge: '100.00' })).toEqual([['error', 'minimum charge: file says 100.00 USD, Lago plan pro charges at least 0']]);
    expect((await drift({ ...charge(10000), amount_cents: 2500 }, { baseFee: '25.00' }))[0]).toEqual(['error', expect.stringContaining('minimum of its own')]);
  });
});
