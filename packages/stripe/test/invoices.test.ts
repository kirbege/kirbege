import { describe, expect, it } from 'vitest';
import { fetchStripeInvoices, normalizeStripeInvoice, StripeClient, type FetchLike, type StripeInvoice } from '../src/index.js';
import { reconcileRevenue } from '../../core/test/known.js';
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
      { id: 'il_base', kind: 'base_fee', description: 'il_base', quantity: '1', amountMinor: 4900, period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, priceRef: 'price_base', origin: 'subscription' },
      // Discounts are counted once, though Stripe also lists them among pretax credits.
      { id: 'total_discount_amounts', kind: 'discount', description: 'invoice discounts', amountMinor: -500, discountOn: 'unknown' },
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
    // Created from the period start until a year's billing period after its end (usage is invoiced in arrears).
    expect(decodeURIComponent(calls[0]!)).toContain(`created[gte]=${JAN}&created[lt]=${FEB + 400 * 86400}`);
    expect(calls).toContain('GET /v1/invoices/in_1/lines?limit=100&starting_after=il_usage');
  });

  it('months after the period, only an invoice that bills some of its time is taken: a later plan change says nothing about this month', async () => {
    const MAY = FEB + 90 * 86_400;
    const later = (id: string, price: string, span: [number, number]) => invoice({ id, created: MAY, lines: { data: [line(`il_${id}`, price, 100, span, { quantity: 10 }) as never], has_more: false } });
    const all = [invoice({ created: FEB }), later('in_quarter', 'price_usage', [JAN, MAY]), later('in_april', 'price_scale', [MAY - 30 * 86_400, MAY])];
    const fetch: FetchLike = async () => ({ status: 200, text: async () => JSON.stringify({ object: 'list', data: all, has_more: false }) });
    const r = await fetchStripeInvoices(new StripeClient(KEY, { fetch }), ['cus_a'], { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, links);
    expect(r.invoices.map((i) => i.id)).toEqual(['in_1', 'in_quarter']);
    expect(r.customerPlans).toEqual({ cus_a: 'growth' });
    expect(r.warnings.join()).not.toContain('bill several plans');
  });
});

describe('what an invoice says beside this period', () => {
  const read = (data: StripeInvoice[], linked: Parameters<typeof fetchStripeInvoices>[3] = links) => fetchStripeInvoices(
    new StripeClient(KEY, { fetch: async () => ({ status: 200, text: async () => JSON.stringify({ object: 'list', data, has_more: false }) }) }),
    ['cus_a'], { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, linked);
  const of = (id: string, lines: unknown[], more: Partial<StripeInvoice> = {}) => invoice({ id, total: 0, total_discount_amounts: [], total_pretax_credit_amounts: [], total_taxes: [], lines: { data: lines as never, has_more: false }, ...more });

  it('a plan changed to since is not this month\'s plan, though its first invoice is made within the days read', async () => {
    const r = await read([of('in_jan', [line('u1', 'price_usage', 6000, [JAN, FEB], { quantity: 1300 })]), of('in_feb', [line('u2', 'price_scale', 100, [FEB, MAR], { quantity: 10 })], { created: MAR })]);
    expect([r.customerPlans, r.priceUnknown]).toEqual([{ cus_a: 'growth' }, {}]);
  });

  it('two plans billed inside the month leave the price unknown, not the default plan\'s', async () => {
    const r = await read([of('in_jan', [line('u1', 'price_usage', 10, [JAN, JAN + 86_400], { quantity: 1 }), line('u2', 'price_scale', 100, [JAN + 86_400, FEB], { quantity: 10 })])]);
    expect(r.customerPlans).toEqual({});
    expect(r.priceUnknown.cus_a).toContain('bill several plans for the period (growth, scale)');
  });

  it('two plans on one usage price are told apart by the fee beside it', async () => {
    const shared = [{ plan: 'small', usagePrice: 'price_usage', basePrice: 'price_small' }, { plan: 'large', usagePrice: 'price_usage', basePrice: 'price_large' }];
    const usage = line('u', 'price_usage', 10, [JAN, FEB], { quantity: 1 });
    expect((await read([of('in_1', [usage, line('b', 'price_large', 900, [JAN, FEB], { quantity: 1 })])], shared)).customerPlans).toEqual({ cus_a: 'large' });
    // February's fee says nothing about January.
    const later = await read([of('in_1', [usage, line('b', 'price_large', 900, [FEB, MAR], { quantity: 1 })])], shared);
    expect(later.customerPlans).toEqual({});
    expect(later.priceUnknown.cus_a).toContain('plans small, large are billed under the same Stripe reference');
  });

  it('tax inside the prices is not added again', () => {
    const lines = [line('u', 'price_usage', 12000, [JAN, FEB], { quantity: 100 })];
    const n = normalizeStripeInvoice(of('in_1', lines, { total: 12000 + 500, total_taxes: [{ amount: 2000, tax_behavior: 'inclusive' }, { amount: 500, tax_behavior: 'exclusive' }] as never }), lines as never, links);
    expect(n.invoice.lines.map((l) => [l.kind, l.amountMinor])).toEqual([['usage', 12000], ['tax', 500]]);
    expect(n.warnings).toEqual([]);
  });

  it('tax inside the prices is not added on an older API version either, where `tax` is all of it (2026-12-16 review)', () => {
    const lines = [line('u', 'price_usage', 12000, [JAN, FEB], { quantity: 100 })];
    const read = (total: number, more: object) => { const n = normalizeStripeInvoice(of('in_1', lines, { total, total_taxes: undefined, ...more } as never), lines as never, links); return [n.invoice.lines.slice(1).map((l) => [l.kind, l.amountMinor]), n.warnings]; };
    expect(read(12000, { tax: 2000, total_tax_amounts: [{ amount: 2000, inclusive: true }] })).toEqual([[], []]);
    expect(read(12500, { tax: 2500, total_tax_amounts: [{ amount: 2000, inclusive: true }, { amount: 500, inclusive: false }] })).toEqual([[['tax', 500]], []]);
    expect(read(12500, { tax: 500 })).toEqual([[['tax', 500]], []]);
  });

  it('a discount on January\'s usage and February\'s fee is each month\'s own part', () => {
    const off = (amount: number) => ({ discount_amounts: [{ amount, discount: 'di_1' }] });
    const lines = [line('u', 'price_usage', 6000, [JAN, FEB], { quantity: 100, ...off(600) }), line('b', 'price_base', 4900, [FEB, MAR], { quantity: 1, ...off(490) })];
    const n = normalizeStripeInvoice(of('in_1', lines, { total: 10900 - 1090, total_discount_amounts: [{ amount: 1090 }] as never }), lines as never, links);
    expect(n.invoice.lines.filter((l) => l.kind === 'discount').map((l) => [l.amountMinor, l.period!.start])).toEqual([[-600, '2026-01-01T00:00:00Z'], [-490, '2026-02-01T00:00:00Z']]);
    expect(n.warnings).toEqual([]);
  });
});

describe('whose discount it is (2026-12-16 review)', () => {
  const off = (amount: number) => ({ discount_amounts: [{ amount, discount: 'di_1' }] });
  const DEC31 = JAN - 1;
  const read = (id: string, lines: unknown[], more: object) => normalizeStripeInvoice(invoice({ id, total_discount_amounts: [], total_pretax_credit_amounts: [], total_taxes: [], ...more } as never), lines as never, links).invoice;
  const cut = (i: ReturnType<typeof read>) => i.lines.filter((l) => l.kind === 'discount').map((l) => [l.amountMinor, l.period?.start, l.discountOn]);

  it('one on one line is of that line\'s time, and says what it was taken off', () => {
    // The first invoice bills the fee in advance: its own period ends where January starts.
    const first = read('in_1', [line('b', 'price_base', 4900, [JAN, FEB], { quantity: 1, ...off(490) })], { period_start: DEC31, period_end: JAN, total: 4410, total_discount_amounts: [{ amount: 490 }] });
    expect(cut(first)).toEqual([[-490, '2026-01-01T00:00:00Z', 'other']]);
    const second = read('in_2', [line('u', 'price_usage', 6000, [JAN, FEB], { quantity: 100, ...off(600) }), line('b', 'price_base', 4900, [FEB, MAR], { quantity: 1, ...off(490) })], { period_start: JAN, period_end: FEB, total: 9810, total_discount_amounts: [{ amount: 1090 }] });
    expect(cut(second)).toEqual([[-600, '2026-01-01T00:00:00Z', 'usage'], [-490, '2026-02-01T00:00:00Z', 'other']]);
    // January's agreed 10% of 109.00 is 4.90 and 6.00. Before: "more was billed than agreed", by 4.90.
    const r = reconcileRevenue({
      period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan: { name: 'p', model: { currency: 'usd', baseFee: '49.00', usage: { type: 'per_unit', unitPrice: '0.60' } } }, aggregation: 'sum',
      usage: [{ id: 'e1', customer: first.customer, quantity: '100', timestamp: '2026-01-10T00:00:00Z' }], detectedAt: '2026-02-10T00:00:00Z', invoices: [first, second], invoicesSource: 'stripe', customerTerms: { [first.customer]: { discountPercent: '10' } },
    } as never);
    expect(r.discrepancies.map((d) => d.cause)).toEqual([]);
  });

  it('a fee and usage of the same month are two parts; one nobody splits is marked unknown', () => {
    const same = [line('u', 'price_usage', 10000, [JAN, FEB], { quantity: 100, ...off(1000) }), line('b', 'price_base', 4900, [JAN, FEB], { quantity: 1, ...off(490) })];
    expect(cut(read('in_1', same, { total: 13410, total_discount_amounts: [{ amount: 1490 }] }))).toEqual([[-1000, '2026-01-01T00:00:00Z', 'usage'], [-490, '2026-01-01T00:00:00Z', 'other']]);
    // An older API version gives no discount on the lines: whole, of the invoice's time, and no one knows on what.
    const bare = same.map((l) => ({ ...l, discount_amounts: undefined }));
    expect(cut(read('in_1', bare, { total: 13410, total_discount_amounts: [{ amount: 1490 }] }))).toEqual([[-1490, undefined, 'unknown']]);
    expect(cut(read('in_1', [bare[0]], { total: 9000, total_discount_amounts: [{ amount: 1000 }] }))).toEqual([[-1000, undefined, 'usage']]);
  });
});

describe('a line under a metered price no plan links', () => {
  // The linked price bills meter mtr_1. Each other price, as Stripe returns it.
  const prices: Record<string, object> = {
    price_usage: { id: 'price_usage', recurring: { usage_type: 'metered', meter: 'mtr_1' } },
    price_old: { id: 'price_old', recurring: { usage_type: 'metered', meter: 'mtr_1' } },
    price_images: { id: 'price_images', recurring: { usage_type: 'metered', meter: 'mtr_2' } },
    price_legacy: { id: 'price_legacy', recurring: { usage_type: 'metered', meter: null } },
    price_seats: { id: 'price_seats', recurring: { usage_type: 'licensed' } },
  };
  const read = async (lines: unknown[], withMeter = true) => {
    const asked: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      expect(init.method).toBe('GET');
      const price = /^\/v1\/prices\/(\w+)$/.exec(u.pathname)?.[1];
      if (price) asked.push(price);
      const body = price ? prices[price] : { data: [invoice({ lines: { data: lines as never, has_more: false } }), invoice({ id: 'in_2', lines: { data: lines as never, has_more: false } })], has_more: false };
      return body ? { status: 200, text: async () => JSON.stringify(body) } : { status: 404, text: async () => JSON.stringify({ error: { message: 'No such price' } }) };
    };
    const r = await fetchStripeInvoices(new StripeClient(KEY, { fetch }), ['cus_a'], { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, [{ plan: 'growth', usagePrice: 'price_usage', ...(withMeter ? { meter: 'mtr_1' } : {}) }]);
    return { asked, lines: r.invoices[0]!.lines.filter((l) => l.kind !== 'discount' && l.kind !== 'tax').map((l) => [l.id, l.kind, l.unmatchedUsage]) };
  };
  const on = (id: string, price: string, extra = {}) => line(id, price, 100, [JAN, FEB], { quantity: 5, ...extra });

  it('says whether it bills the meter a plan bills, from the price itself, read once', async () => {
    const r = await read([on('u', 'price_usage'), on('old', 'price_old'), on('img', 'price_images'), on('leg', 'price_legacy'), on('seats', 'price_seats'), on('gone', 'price_gone')]);
    expect(r.lines).toEqual([['u', 'usage', undefined], ['old', 'other', 'same_meter'], ['img', 'other', 'other_meter'], ['leg', 'other', 'unknown'], ['seats', 'other', undefined], ['gone', 'other', 'unknown']]);
    expect(r.asked).toEqual(['price_old', 'price_images', 'price_legacy', 'price_seats', 'price_gone']);
  });
  it('the old price\'s proration line before a plan change is such a line; a one-off item is not looked up, and 0 units are no usage', async () => {
    const proration = { parent: { type: 'invoice_item_details', invoice_item_details: { proration: true } } };
    const oneOff = { parent: { type: 'invoice_item_details', invoice_item_details: { proration: false } } };
    const r = await read([on('before', 'price_old', proration), on('setup', 'price_setup', oneOff), on('none', 'price_images', { quantity: 0 })]);
    expect(r.lines).toEqual([['before', 'other', 'same_meter'], ['setup', 'other', undefined], ['none', 'other', undefined]]);
    expect(r.asked).toEqual(['price_old', 'price_images']);
  });
  it('with a plan whose own meter is not known, another meter is not told from it', async () => {
    expect((await read([on('img', 'price_images')], false)).lines).toEqual([['img', 'other', 'unknown']]);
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
