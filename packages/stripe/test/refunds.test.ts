/**
 * Refunds made without a credit note (src/refunds.ts): the invoice does not show them, so crediting what it bills too much
 * would give the money back twice (2026-12-17 review). The refunds here are shaped from Stripe's documentation. Where
 * none is found, nothing is proven: a balance credit or a lost dispute would not show (the next review, the same day).
 */
import { describe, expect, it } from 'vitest';
import { fetchStripeInvoices, scanStripe, StripeClient, type FetchLike } from '../src/index.js';
import { refundReader } from '../src/refunds.js';
import { PROVIDERS } from '../../cli/src/providers.js';
import { reconcileRevenue } from '../../core/test/known.js';

const TEST = 'sk_test_51FakeKeyForUnitTests0000000000';
const LIVE = 'rk_' + 'live_51FakeKeyForUnitTests0000000000'; // two parts: not a key to secret scanners
const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const J = Date.parse(JAN.start) / 1000, F = Date.parse(JAN.end) / 1000;
const DENIED = Symbol('403');

interface World { refunds?: object[] | typeof DENIED; payments?: Record<string, object[]> | typeof DENIED; invoices?: object[]; counted?: number; price?: object }
const payment = (intent: string | null, over: object = {}) => ({ id: `inpay_${intent}`, status: 'paid', payment: intent ? { type: 'payment_intent', payment_intent: intent } : { type: 'payment_record', payment_record: 'pr_1' }, ...over });
const refund = (amount: number, over: object = {}) => ({ id: `txn_${amount}_${JSON.stringify(over).length}`, type: 'refund', source: { id: 're_1', object: 'refund', amount, status: 'succeeded', payment_intent: 'pi_1', charge: 'ch_1', ...over } });
const line = (quantity: number, amount: number) => ({ id: 'il_1', object: 'line_item', amount, currency: 'usd', description: 'Tokens', quantity, quantity_decimal: String(quantity), period: { start: J, end: F },
  pricing: { type: 'price_details', price_details: { price: 'price_1', product: 'prod_1' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } } });
/** 1,100 units billed, where 1,000 were counted. */
const bill = (id: string, over: object = {}) => ({ id, customer: 'cus_a', currency: 'usd', status: 'paid', amount_paid: 11_000, total: 11_000, period_start: J, period_end: F, created: F, status_transitions: { finalized_at: F }, lines: { data: [line(1100, 11_000)], has_more: false }, ...over });

function fake(w: World) {
  const asked: URL[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (init.method !== 'GET') throw new Error(`non-GET request: ${init.method}`);
    asked.push(u);
    const reply = (body: unknown, status = 200) => ({ status, text: async () => JSON.stringify(body) }) as never;
    const list = (data: object[]) => {
      const from = data.findIndex((x) => (x as { id: string }).id === u.searchParams.get('starting_after')) + 1;
      return reply({ data: data.slice(from, from + 2), has_more: data.length > from + 2 });
    };
    const no = () => reply({ error: { type: 'invalid_request_error', message: 'The provided key does not have the required permissions' } }, 403);
    if (u.pathname === '/v1/balance_transactions') return w.refunds === DENIED ? no() : list(((w.refunds ?? []) as { type: string }[]).filter((r) => r.type === u.searchParams.get('type')));
    if (u.pathname === '/v1/invoice_payments') {
      if (w.payments === DENIED) return no();
      const all = Object.entries(w.payments ?? { in_1: [payment('pi_1')] }).flatMap(([invoice, ps]) => ps.map((p) => ({ invoice, ...p })));
      return list(all.filter((p) => (!u.searchParams.get('invoice') || p.invoice === u.searchParams.get('invoice')) && (p as { status?: string }).status === u.searchParams.get('status')));
    }
    if (u.pathname === '/v1/invoices') return reply({ data: w.invoices ?? [bill('in_1')], has_more: false });
    if (u.pathname.startsWith('/v1/prices/')) return reply(w.price ?? { id: 'price_1', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '10', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } });
    if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: w.counted ?? 1000 }], has_more: false });
    return reply({ id: u.pathname.split('/').at(-1), event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
  };
  return { asked, lists: (path: string) => asked.filter((u) => u.pathname === path), fetch };
}

/** The customer's invoice as the reader gives it, and what the engine makes of 1,100 units billed for 1,000. */
async function assure(w: World, key = TEST) {
  const f = fake(w);
  const r = await fetchStripeInvoices(new StripeClient(key, { fetch: f.fetch, allowLiveRead: true } as never), ['cus_a'], JAN, [{ plan: 'pro', usagePrice: 'price_1' }]);
  const { discrepancies } = reconcileRevenue({ period: JAN, aggregation: 'sum', plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, detectedAt: '2026-02-05T00:00:00Z', says: PROVIDERS.stripe.says,
    usage: [{ id: 'e1', customer: 'cus_a', quantity: '1000', timestamp: '2026-01-10T00:00:00Z' }], providerTotals: { cus_a: '1000' }, invoices: r.invoices });
  return { ...f, invoice: r.invoices[0]!, found: discrepancies.map((d) => [d.confidence, d.impact.amountMinor, d.notKnown]), said: discrepancies.map((d) => d.evidence.at(-1)!.detail).join(), advice: discrepancies.map((d) => d.recovery?.text).join() };
}

describe('assure: an invoice that bills too much, and was paid', () => {
  it('a key that may not read refunds says nothing of them, and not that there are none', async () => {
    const of = (w: World) => refundReader(new StripeClient(TEST, { fetch: fake(w).fetch } as never), () => F)('in_1');
    expect([await of({ refunds: DENIED }), await of({ payments: DENIED, refunds: [refund(500)] }), await of({ refunds: [] }), await of({ refunds: [refund(500)] })]).toEqual([null, null, 0, 500]);
  });

  it('with no refund on its payments, is potential: it may have been given back another way', async () => {
    for (const refunds of [[], [refund(10_000, { payment_intent: 'pi_another' })], [refund(10_000, { status: 'failed' })], [refund(10_000, { status: 'canceled' })]]) {
      const r = await assure({ refunds });
      expect(r.invoice).not.toHaveProperty('refundedMinor');
      expect(r.found).toEqual([['potential', -1000, ['given_back']]]);
      expect(r.said).toContain('a balance credit, a credit on a later invoice or a lost dispute would not show');
      expect(r.advice).toMatch(/^Not proven yet\. Check first that it was not given back since: by a credit note, a refund, a balance credit, a credit on a later invoice or a dispute\./);
    }
  });

  it('refunded without a credit note, is potential and says how much went back', async () => {
    // Several refunds over several pages, of two kinds; one names its charge alone.
    const r = await assure({ refunds: [refund(300), refund(200, { status: 'pending' }), refund(100, { id: 're_3' }), { ...refund(400), type: 'payment_refund' }] });
    expect(r.invoice.refundedMinor).toBe(1000);
    expect(r.invoice).not.toHaveProperty('creditNotesMinor');
    expect(r.found).toEqual([['potential', -1000, ['given_back']]]);
    expect(r.said).toContain('10.00 was refunded on their payments since');
    const byCharge = await assure({ refunds: [refund(500, { payment_intent: null })], payments: { in_1: [payment(null, { payment: { type: 'charge', charge: 'ch_1' } })] } });
    expect(byCharge.invoice.refundedMinor).toBe(500);
  });

  it('where a refund would not show, nothing is said to have been refunded: no permission, only its ID, no payment named, or paid outside Stripe', async () => {
    for (const w of [{ refunds: DENIED }, { refunds: [{ id: 'txn_1', type: 'refund', source: 're_1' }] }, { refunds: [refund(5, { payment_intent: null, charge: null })] }, { payments: DENIED }, { payments: {} },
      { refunds: [refund(5)], payments: { in_1: [payment('pi_1', { status: 'canceled' })] } }, { refunds: [refund(5)], payments: { in_1: [payment(null)] } }] as World[]) {
      const r = await assure(w);
      expect(r.invoice).not.toHaveProperty('refundedMinor');
      expect(r.found).toEqual([['potential', -1000, ['given_back']]]);
    }
    // Paid in two parts, one of them outside Stripe: what was refunded on the other is said.
    expect((await assure({ refunds: [refund(5)], payments: { in_1: [payment('pi_1'), payment(null)] } })).invoice.refundedMinor).toBe(5);
  });

  it('nothing is asked for an invoice nobody paid', async () => {
    const asked = async (over: object) => { const r = await assure({ invoices: [bill('in_1', over)], refunds: [refund(5)] }); return r.lists('/v1/balance_transactions').length + r.lists('/v1/invoice_payments').length > 0; };
    expect(await asked({ status: 'open', amount_paid: 0 })).toBe(false);
    // One that does not say what was paid goes by its status.
    expect([await asked({ amount_paid: null, status: 'open' }), await asked({ amount_paid: null })]).toEqual([false, true]);
  });

  it('refunds are read since the invoice in live mode, and from the start in test mode, where an invoice has its test clock\'s time', async () => {
    const since = async (key: string) => (await assure({}, key)).lists('/v1/balance_transactions').map((u) => [u.searchParams.get('type'), u.searchParams.get('created[gte]')]);
    expect(await since(TEST)).toEqual([['refund', '0'], ['payment_refund', '0']]);
    const live = await since(LIVE);
    expect(live.map(([type]) => type)).toEqual(['refund', 'payment_refund']);
    for (const [, at] of live) { expect(Number(at)).toBeGreaterThan(0); expect(Number(at)).toBeLessThanOrEqual(F); }
  });
});

describe('scan: an invoice that charges more than the counted usage costs, and was paid', () => {
  // Volume pricing: 900 units at 0.20 were billed, and the 1,100 counted cost 0.10 each.
  const volume = { id: 'price_1', active: true, currency: 'usd', type: 'recurring', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' }, billing_scheme: 'tiered', tiers_mode: 'volume',
    tiers: [{ up_to: 1000, unit_amount_decimal: '20', flat_amount_decimal: null }, { up_to: null, unit_amount_decimal: '10', flat_amount_decimal: null }] };
  const scan = async (w: World) => {
    const f = fake({ counted: 1100, price: volume, invoices: [bill('in_1', { amount_paid: 18_000, total: 18_000, lines: { data: [line(900, 18_000)], has_more: false } })], ...w });
    const r = await scanStripe(new StripeClient(TEST, { fetch: f.fetch }), { now: new Date('2026-02-20T00:00:00Z') });
    return { f, r, found: r.findings.map((x) => [x.confidence, x.amountMinor]), why: r.findings.map((x) => x.why).join() };
  };
  it('is potential, says to look for a refund first, and reads none: the key needs no permission for it', async () => {
    const paid = await scan({ refunds: [refund(7000)] });
    expect(paid.found).toEqual([['potential', -7000]]);
    expect(paid.r.findings[0]!.missing!.map((m) => m.fact)).toEqual(['given_back', 'pricing']);
    expect(paid.why).toContain('The invoice was paid, and a refund of that does not show on it: check for one before crediting.');
    expect([...paid.f.lists('/v1/balance_transactions'), ...paid.f.lists('/v1/invoice_payments')]).toEqual([]);
    const unpaid = await scan({ invoices: [bill('in_1', { status: 'open', amount_paid: 0, total: 18_000, lines: { data: [line(900, 18_000)], has_more: false } })] });
    expect([unpaid.found, unpaid.r.findings[0]!.missing!.map((m) => m.fact), unpaid.why.includes('refund')]).toEqual([[['potential', -7000]], ['pricing'], false]);
  });
  it('an over-charge on an invoice partly paid with billing credit is potential too, and says both (2026-12-17 review)', async () => {
    const credited = await scan({ invoices: [bill('in_1', { amount_paid: 13_000, total: 13_000, total_pretax_credit_amounts: [{ amount: 5_000, type: 'credit_balance_transaction' }], lines: { data: [line(900, 18_000)], has_more: false } })] });
    expect(credited.r.findings.map((x) => [x.confidence, x.amountMinor, x.creditUsedMinor])).toEqual([['potential', -7000, 5_000]]);
    expect(credited.why).toContain('what was billed too much may have come out of that credit, not out of their pocket');
    expect(credited.r.totals.usd).toMatchObject({ confirmedOverMinor: 0, potentialOverMinor: 7_000 });
  });
  it('more units that cost more under volume pricing are potential as well', async () => {
    const under = await scan({ counted: 950 });
    expect(under.r.findings.map((x) => [x.confidence, x.amountMinor, x.missing?.map((m) => m.fact)])).toEqual([['potential', 1000, ['pricing']]]);
  });
});
