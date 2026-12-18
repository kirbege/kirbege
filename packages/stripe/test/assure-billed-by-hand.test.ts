/**
 * What was put right since the period's invoice, as `assure` reads it from Stripe: a shortfall billed by hand, and money
 * given back in a way that is no credit note and no refund. Each was confirmed, with the advice to bill it, or give it
 * back, again (2026-12-17 review). `scan` has had the first of these since the day before (scan-billed-by-hand.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { fetchStripeInvoices, StripeClient, type FetchLike } from '../src/index.js';
import { PROVIDERS } from '../../cli/src/providers.js';
import { buildCorrections, reconcileRevenue } from '../../core/src/index.js';

const at = (day: string) => Date.parse(`${day}T00:00:00Z`) / 1000;
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const [JAN, FEB, MAR] = [at('2026-01-01'), at('2026-02-01'), at('2026-03-01')];
const usage = (id: string, quantity: number, cents: number, start: number, end: number) => ({ id, object: 'line_item', amount: quantity * cents, currency: 'usd', description: 'Tokens', quantity, quantity_decimal: String(quantity), period: { start, end },
  pricing: { type: 'price_details', price_details: { price: 'price_1', product: 'p' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } } });
const item = (amount: number, over: { id?: string; start?: number; end?: number; proration?: boolean } = {}) => ({ id: over.id ?? 'il_item', amount, currency: 'usd', quantity: 1, description: 'January usage, put right', period: { start: over.start ?? MAR, end: over.end ?? MAR },
  pricing: { price_details: { price: 'price_item' } }, parent: { type: 'invoice_item_details', invoice_item_details: { proration: over.proration ?? false, invoice_item: 'ii_1' } } });
const inv = (id: string, created: number, start: number, lines: { amount: number }[], over: object = {}) => {
  const total = lines.reduce((s, l) => s + l.amount, 0);
  return { id, customer: 'cus_a', currency: 'usd', status: 'paid', amount_paid: total, total, period_start: start, period_end: created, created, status_transitions: { finalized_at: created }, pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0, lines: { data: lines, has_more: false }, ...over };
};
/** January: 1,300 recorded and counted, 1,250 billed at 0.20: 10.00 short. */
const short = inv('in_jan', FEB, JAN, [usage('il_jan', 1250, 20, JAN, FEB)]);
const feb = (...more: { amount: number }[]) => inv('in_feb', MAR, FEB, [usage('il_feb', 900, 20, FEB, MAR), ...more]);

async function assure(invoices: object[], records = 1300, unitPrice = '0.20', transactions: { type: string }[] = [], opts: { classifyPrices?: boolean } = {}) {
  const fetch: FetchLike = async (url, init) => {
    if (init.method !== 'GET') throw new Error(`non-GET request: ${init.method}`);
    const u = new URL(url);
    const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
    if (u.pathname === '/v1/balance_transactions') return reply({ data: transactions.filter((t) => t.type === u.searchParams.get('type')), has_more: false });
    if (u.pathname === '/v1/invoice_payments') return reply({ data: ['in_jan', 'in_feb'].map((id) => ({ id: `pay_${id}`, invoice: id, status: 'paid', payment: { type: 'payment_intent', payment_intent: `pi_${id}` } })), has_more: false });
    if (u.pathname === '/v1/invoices') return reply({ data: invoices, has_more: false });
    return reply({ id: 'price_x', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '20', recurring: { interval: 'month', usage_type: 'licensed' } });
  };
  const read = await fetchStripeInvoices(new StripeClient('sk_test_51FakeKeyForUnitTests0000000000', { fetch } as never), ['cus_a'], period, [{ plan: 'pro', usagePrice: 'price_1' }], opts);
  const report = reconcileRevenue({
    period, aggregation: 'sum', plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice } } }, detectedAt: '2026-04-20T00:00:00Z', says: PROVIDERS.stripe.says,
    usage: [{ id: 'e1', customer: 'cus_a', quantity: String(records), timestamp: '2026-01-10T00:00:00Z' }], providerTotals: { cus_a: String(records) }, invoices: read.invoices,
  });
  return { read, report, found: report.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor, d.notKnown]), d: report.discrepancies[0]! };
}

describe('assure: a shortfall that was billed by hand since', () => {
  it('with no such charge, is confirmed', async () => {
    const r = await assure([feb(), short]);
    expect(r.found).toEqual([['confirmed', 'invoice_quantity', 1000, undefined]]);
    expect(r.d.recovery!.text).not.toContain('Check first');
    expect(buildCorrections(r.report, { provider: 'stripe', eventName: 'api', usage: [] }).charges).toHaveLength(1);
  });

  it('a one-off charge of exactly that amount, whatever date is on it: potential, with the invoice it is on', async () => {
    for (const dated of [{}, { start: JAN, end: FEB }, { start: at('2026-01-31'), end: at('2026-01-31') }]) {
      const r = await assure([feb(item(1000, dated)), short]);
      expect(r.found).toEqual([['potential', 'invoice_quantity', 1000, ['invoiced']]]);
      expect(r.d.evidence.filter((e) => e.kind === 'charge_since').map((e) => [e.ref, e.detail])).toEqual([['in_feb/il_item', 'charged apart from the plan: 10.00 USD ("January usage, put right")']]);
      expect(r.d.recovery!.text).toMatch(/^Check first what 10\.00 USD on invoice in_feb \("January usage, put right"\) was for: it is exactly this amount\. If it bills this, nothing more is due\. If not: /);
      expect(buildCorrections(r.report, { provider: 'stripe', eventName: 'api', usage: [] }).charges).toEqual([]);
    }
  });

  it('on an invoice made long after the period, on a draft, or on January\'s own', async () => {
    const late = at('2026-04-10');
    expect(late).toBeGreaterThan(FEB + 45 * 86_400);
    for (const invoices of [
      [inv('in_apr', late, MAR, [usage('il_mar', 900, 20, MAR, at('2026-04-01')), item(1000, { start: late, end: late })]), feb(), short],
      [inv('in_hand', at('2026-03-05'), at('2026-03-05'), [item(1000)]), feb(), short],
      [{ ...feb(item(1000)), status: 'draft', status_transitions: { finalized_at: null } }, short],
      [feb(), inv('in_jan', FEB, JAN, [usage('il_jan', 1250, 20, JAN, FEB), item(1000, { start: FEB, end: FEB })])],
    ]) expect((await assure(invoices)).found.filter(([c]) => c !== 'investigate')).toEqual([['potential', 'invoice_quantity', 1000, ['invoiced']]]);
    const r = await assure([inv('in_apr', late, MAR, [usage('il_mar', 900, 20, MAR, at('2026-04-01')), item(1000, { start: late, end: late })]), short]);
    // Of an invoice that bills nothing of the period, only the charge made by hand is kept.
    expect(r.read.invoices.map((i) => [i.id, i.lines.map((l) => l.id), i.totalMinor])).toEqual([['in_apr', ['il_item'], 1000], ['in_jan', ['il_jan'], 25_000]]);
    // Nor is one with a credit and no charge, nor any for a migration check, which compares the period's invoices alone.
    const april = (amount: number) => inv('in_apr', late, MAR, [usage('il_mar', 900, 20, MAR, at('2026-04-01')), item(amount, { start: late, end: late })]);
    expect((await assure([april(-1000), short])).read.invoices.map((i) => i.id)).toEqual(['in_jan']);
    expect((await assure([april(1000), short], 1300, '0.20', [], { classifyPrices: true })).read.invoices.map((i) => i.id)).toEqual(['in_jan']);
  });

  it('in two charges: each half is named, and together they are the amount', async () => {
    for (const invoices of [[feb(item(400), item(600, { id: 'il_2' })), short], [inv('in_hand', at('2026-03-05'), at('2026-03-05'), [item(600, { id: 'il_2' })]), feb(item(400)), short]]) {
      const r = await assure(invoices);
      expect(r.found).toEqual([['potential', 'invoice_quantity', 1000, ['invoiced']]]);
      expect(r.d.evidence.filter((e) => e.kind === 'charge_since')).toHaveLength(2);
    }
  });

  it('a charge of another amount is named, and the finding stays confirmed', async () => {
    const r = await assure([feb(item(2500)), short]);
    expect(r.found).toEqual([['confirmed', 'invoice_quantity', 1000, undefined]]);
    expect(r.d.evidence.filter((e) => e.kind === 'charge_since').map((e) => e.ref)).toEqual(['in_feb/il_item']);
    expect(r.d.recovery!.text).toMatch(/^Check first that it is not in a charge made since: 25\.00 USD on invoice in_feb \("January usage, put right"\)\. Then: /);
  });

  it('not a proration, a credit, in another currency, or on a voided invoice', async () => {
    for (const other of [feb(item(1000, { proration: true })), feb(item(-1000)), { ...inv('in_x', MAR, FEB, [item(1000)]), currency: 'eur' }, { ...feb(item(1000)), status: 'void' }]) {
      const r = await assure([other, short]);
      expect(r.found).toEqual([['confirmed', 'invoice_quantity', 1000, undefined]]);
      expect(r.d.evidence.some((e) => e.kind === 'charge_since')).toBe(false);
    }
  });
});

describe('assure: too much on an invoice, given back since in a way that is no credit note and no refund', () => {
  // 1,100 units billed for 1,000 at 0.10: 10.00 too much.
  const over = inv('in_jan', FEB, JAN, [usage('il_jan', 1100, 10, JAN, FEB)]);
  it('on the customer\'s balance, with a credit on the next invoice, or by a lost dispute: potential, and what to look for first', async () => {
    const dispute = { type: 'adjustment', id: 'txn_1', amount: -11_000, source: { id: 'dp_1', object: 'dispute', payment_intent: 'pi_in_jan', status: 'lost' } };
    // (Nothing that is read shows the first or the last.)
    for (const r of [await assure([over], 1000, '0.10'), await assure([inv('in_feb', MAR, FEB, [usage('il_feb', 900, 10, FEB, MAR), item(-1000)]), over], 1000, '0.10'), await assure([over], 1000, '0.10', [dispute])]) {
      expect(r.found).toEqual([['potential', 'invoice_quantity', -1000, ['given_back']]]);
      expect(r.d.recovery!.text).toMatch(/^Not proven yet\. Check first that it was not given back since: by a credit note, a refund, a balance credit, a credit on a later invoice or a dispute\./);
      expect(buildCorrections(r.report, { provider: 'stripe', eventName: 'api', usage: [] }).charges).toEqual([]);
    }
  });
});
