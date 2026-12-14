import { describe, expect, it } from 'vitest';
import { fetchStripeInvoices, normalizeStripeInvoice, StripeClient, type FetchLike, type StripeInvoice } from '../src/index.js';
import { KEY } from './fake-catalog.js';

const JAN = 1767225600; // 2026-01-01T00:00:00Z
const FEB = 1769904000; // 2026-02-01T00:00:00Z
const MAR = 1772323200; // 2026-03-01T00:00:00Z
const links = [{ plan: 'growth', usagePrice: 'price_usage', basePrice: 'price_base' }, { plan: 'scale', usagePrice: 'price_scale' }];

// The invoice Stripe issues on Feb 1: January's usage in arrears, February's base fee in advance.
const line = (id: string, price: string, amount: number, period: [number, number], extra: Record<string, unknown> = {}) => ({
  id, object: 'line_item', amount, currency: 'usd', description: id, period: { start: period[0], end: period[1] },
  pricing: { type: 'price_details', price_details: { price, product: 'prod_1' }, unit_amount_decimal: null },
  parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } },
  ...extra,
});
const invoice = (over: Partial<StripeInvoice> & Record<string, unknown> = {}): StripeInvoice => ({
  id: 'in_1', customer: 'cus_a', currency: 'usd', status: 'paid', total: 4900 + 6000 - 500 + 836,
  period_start: JAN, period_end: FEB, created: FEB,
  lines: { data: [
    line('il_usage', 'price_usage', 6000, [JAN, FEB], { quantity: 1300, quantity_decimal: '1300' }) as never,
    line('il_base', 'price_base', 4900, [FEB, MAR], { quantity: 1 }) as never,
  ], has_more: false },
  total_discount_amounts: [{ amount: 500, discount: 'di_1' } as never],
  total_pretax_credit_amounts: [{ amount: 500, type: 'discount' }],
  total_taxes: [{ amount: 836 } as never],
  ...over,
});

describe('normalizeStripeInvoice', () => {
  it('reads credit notes from the invoice, apart from its lines, which still add up to its total', () => {
    const n = normalizeStripeInvoice(invoice({ pre_payment_credit_notes_amount: 300, post_payment_credit_notes_amount: 200 }), invoice().lines.data, links);
    expect(n.invoice!.creditNotesMinor).toBe(500);
    expect(n.invoice!.lines.reduce((s, l) => s + l.amountMinor, 0)).toBe(n.invoice!.totalMinor);
    expect(n.warnings.join('\n')).not.toMatch(/add up to/);
    expect(normalizeStripeInvoice(invoice({ pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: null }), invoice().lines.data, links).invoice).not.toHaveProperty('creditNotesMinor');
  });
  it('classifies lines by the plans\' stripe links and keeps each line\'s own period', () => {
    const n = normalizeStripeInvoice(invoice(), invoice().lines.data, links);
    expect(n.plans).toEqual(['growth']);
    expect(n.warnings).toEqual([]);
    expect(n.invoice.lines).toEqual([
      { id: 'il_usage', kind: 'usage', description: 'il_usage', quantity: '1300', amountMinor: 6000, period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, priceRef: 'price_usage', origin: 'subscription' },
      { id: 'il_base', kind: 'base_fee', description: 'il_base', amountMinor: 4900, period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, priceRef: 'price_base', origin: 'subscription' },
      // Discounts are counted once, though Stripe also lists them among pretax credits.
      { id: 'total_discount_amounts', kind: 'discount', description: 'invoice discounts', amountMinor: -500 },
      { id: 'total_taxes', kind: 'tax', description: 'tax', amountMinor: 836 },
    ]);
    expect(n.invoice.lines.reduce((s, l) => s + l.amountMinor, 0)).toBe(n.invoice.totalMinor);
  });

  it('reads older API versions (top-level price, proration flag, tax)', () => {
    const old = { id: 'il_old', amount: 250, quantity: 25, period: { start: JAN, end: FEB }, price: { id: 'price_usage' }, proration: false };
    const n = normalizeStripeInvoice(invoice({ total: 250, total_discount_amounts: null, total_pretax_credit_amounts: null, total_taxes: undefined, tax: null }), [old], links);
    expect(n.invoice.lines).toEqual([expect.objectContaining({ kind: 'usage', quantity: '25', amountMinor: 250 })]);
  });

  it('a metered price\'s proration line is usage: the usage up to a price change, at the old price (verified 2026-12-05)', () => {
    const PRO = { parent: { type: 'subscription_item_details', subscription_item_details: { proration: true } } };
    const before = line('il_before', 'price_usage', 1000, [JAN, JAN + 9 * 86_400], { quantity: 100, ...PRO });
    const after = line('il_after', 'price_scale', 4000, [JAN + 9 * 86_400, FEB], { quantity: 200 });
    const n = normalizeStripeInvoice(invoice({ total: 5000, total_discount_amounts: [], total_taxes: [], total_pretax_credit_amounts: [] }), [before as never, after as never], links);
    expect(n.invoice.lines.map((l) => [l.id, l.kind, l.quantity, l.priceRef])).toEqual([['il_before', 'usage', '100', 'price_usage'], ['il_after', 'usage', '200', 'price_scale']]);
    expect(n.plans).toEqual(['growth', 'scale']);
    expect(n.warnings).toEqual(['Invoice in_1 bills usage prices of several plans (growth, scale).']);
  });

  it('does not compare other prorations, credit grants are their own line, and an unexplained total is reported', () => {
    const pro = line('il_pro', 'price_base', -1000, [JAN, FEB], { parent: { type: 'subscription_item_details', subscription_item_details: { proration: true } } });
    const n = normalizeStripeInvoice(invoice({ total: 1, total_discount_amounts: [], total_taxes: [], total_pretax_credit_amounts: [{ amount: 300, type: 'credit_balance_transaction' }] }), [pro as never], links);
    expect(n.invoice.lines.map((l) => [l.kind, l.amountMinor])).toEqual([['other', -1000], ['credit', -300]]);
    expect(n.warnings[0]).toMatch(/il_pro is a proration/);
    expect(n.warnings[1]).toMatch(/lines add up to -1300, its total is 1/);
  });
});

describe('where a line comes from', () => {
  const quiet = { total_discount_amounts: [], total_taxes: [], total_pretax_credit_amounts: [] };
  const item = (extra: Record<string, unknown> = {}) => ({ parent: { type: 'invoice_item_details', invoice_item_details: { proration: false, subscription: null, ...extra } } });

  it('an invoice item added by hand or by API is a one-off charge', () => {
    const fee = line('il_fee', 'price_setup', 2500, [JAN, FEB], item());
    const n = normalizeStripeInvoice(invoice({ total: 2500, ...quiet }), [fee as never], links);
    expect(n.invoice.lines.map((l) => [l.kind, l.origin])).toEqual([['other', 'one_off']]);
  });

  it('a proration is the subscription\'s, though Stripe bills it as an invoice item: a plan change is not a one-off charge', () => {
    // An upgrade mid-period: Stripe adds "Remaining time on Pro" (and "Unused time on Starter") as invoice items.
    const remaining = line('il_remaining', 'price_base_pro', 500, [JAN + 14 * 86_400, FEB], item({ proration: true, subscription: 'sub_1' }));
    const legacy = { id: 'il_legacy', amount: 300, type: 'invoiceitem', proration: true, period: { start: JAN, end: FEB }, price: { id: 'price_base_pro' } };
    const n = normalizeStripeInvoice(invoice({ total: 800, ...quiet }), [remaining as never, legacy as never], links);
    expect(n.invoice.lines.map((l) => [l.id, l.kind, l.origin])).toEqual([['il_remaining', 'other', 'subscription'], ['il_legacy', 'other', 'subscription']]);
    expect(n.warnings).toEqual(['Invoice in_1 line il_remaining is a proration; prorations are not compared.', 'Invoice in_1 line il_legacy is a proration; prorations are not compared.']);
  });
});

describe('fetchStripeInvoices', () => {
  it('pages through invoices and their lines with GET only, skips void ones and derives each customer\'s plan', async () => {
    const calls: string[] = [];
    const ok = (b: unknown) => ({ status: 200, text: async () => JSON.stringify(b) });
    const extraLine = line('il_more', 'price_usage', 100, [JAN, FEB], { quantity: 10 });
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      calls.push(`${init.method} ${u.pathname}${u.search}`);
      if (u.pathname === '/v1/invoices') {
        const c = u.searchParams.get('customer');
        if (c === 'cus_a' && !u.searchParams.get('starting_after')) return ok({ object: 'list', data: [invoice({ lines: { data: [invoice().lines.data[0]!], has_more: true } })], has_more: true });
        if (c === 'cus_a') return ok({ object: 'list', data: [invoice({ id: 'in_void', status: 'void' })], has_more: false });
        return ok({ object: 'list', data: [invoice({ id: 'in_b', customer: 'cus_b', lines: { data: [line('il_s', 'price_scale', 10, [JAN, FEB], { quantity: 1 }) as never], has_more: false } })], has_more: false });
      }
      if (u.pathname === '/v1/invoices/in_1/lines') return ok({ object: 'list', data: [extraLine], has_more: false });
      return { status: 404, text: async () => '{"error":{"message":"no"}}' };
    };
    const r = await fetchStripeInvoices(new StripeClient(KEY, { fetch }), ['cus_a', 'cus_b'], { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, links);
    expect(r.invoices.map((i) => i.id)).toEqual(['in_1', 'in_b']);
    expect(r.invoices[0]!.lines.map((l) => l.id)).toContain('il_more');
    expect(r.customerPlans).toEqual({ cus_a: 'growth', cus_b: 'scale' });
    expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
    // Created from the period start until 45 days after its end (usage is invoiced in arrears).
    expect(decodeURIComponent(calls[0]!)).toContain(`created[gte]=${JAN}&created[lt]=${FEB + 45 * 86400}`);
    expect(calls).toContain('GET /v1/invoices/in_1/lines?limit=100&starting_after=il_usage');
  });
});

describe('normalizeStripeInvoice: where a line comes from', () => {
  it('marks subscription lines and one-off invoice items, in the current API and in older versions', () => {
    const lines = [
      line('il_usage', 'price_usage', 6000, [JAN, FEB], { quantity: 1300 }),
      line('il_item', 'price_one_off', 2500, [JAN, FEB], { parent: { type: 'invoice_item_details', invoice_item_details: { invoice_item: 'ii_1', proration: false } } }),
      { ...line('il_old_item', 'price_one_off', 100, [JAN, FEB]), parent: null, type: 'invoiceitem' },
      { ...line('il_old_sub', 'price_scale', 300, [JAN, FEB]), parent: null, type: 'subscription' },
      { ...line('il_unknown', 'price_x', 1, [JAN, FEB]), parent: null },
    ];
    const n = normalizeStripeInvoice(invoice({ total: 8901, total_discount_amounts: [], total_pretax_credit_amounts: [], total_taxes: [] }), lines as never, links);
    expect(n.invoice.lines.map((l) => [l.id, l.kind, l.origin])).toEqual([
      ['il_usage', 'usage', 'subscription'], ['il_item', 'other', 'one_off'], ['il_old_item', 'other', 'one_off'], ['il_old_sub', 'usage', 'subscription'], ['il_unknown', 'other', undefined],
    ]);
  });
});
