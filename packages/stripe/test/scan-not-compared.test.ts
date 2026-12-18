/**
 * What a scan did not read or compare proves nothing, and it says which lines those were (2026-12-16 review). One
 * subscription's usage can be on several invoices (a billing threshold); the one finalized before the scan's window, a
 * draft, or one past --max-invoices was not seen, and the other was compared with the whole month's count: 54.00
 * confirmed, of usage already billed. The fake answers as Stripe does: by customer, by creation time, newest first.
 */
import { describe, expect, it } from 'vitest';
import { formatScan, scanStripe, scanToReports, StripeClient, type FetchLike } from '../src/index.js';
import { billedInParts } from '../src/scan.js';
import { KEY } from './fake-catalog.js';

const DAY = 86_400;
const JAN = 1767225600, FEB = 1769904000, MAR = 1772323200;
const TEN = JAN + 9 * DAY;
interface Opts { sub?: string | null; price?: string; older?: boolean; amount?: number }
const usage = (id: string, quantity: number, from: number, to: number, o: Opts = {}) => ({
  id, quantity, amount: o.amount ?? quantity * 10, period: { start: from, end: to },
  ...(o.older ? { price: { id: o.price ?? 'price_tiered' }, type: 'subscription', subscription: o.sub ?? 'sub_1', parent: null }
    : { pricing: { price_details: { price: o.price ?? 'price_tiered' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, ...(o.sub === null ? {} : { subscription: o.sub ?? 'sub_1' }) } } }),
});
const inv = (id: string, at: number, lines: object[], over: object = {}) => ({ id, customer: 'cus_a', currency: 'usd', status: 'paid', created: at, status_transitions: { finalized_at: at }, lines: { data: lines, has_more: false }, ...over });
const threshold = (lines: object[], over: object = {}) => inv('in_thr', TEN, lines, { billing_reason: 'subscription_threshold', ...over });

/** `price_tiered`: the first 1,000 units free, then 0.10. `price_flat`: 0.10. Both on one meter, `price_other` on another. */
async function scan(invoices: ReturnType<typeof inv>[], counted: number | ((from: number, to: number, meter: string) => number), opts: { days?: number; maxInvoices?: number; now?: number; trial?: object | 'refused'; more?: Record<string, object[]> } = {}) {
  const lists: URLSearchParams[] = [];
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    const reply = (body: unknown, status = 200) => ({ status, text: async () => JSON.stringify(body) }) as never;
    const q = u.searchParams;
    if (u.pathname === '/v1/invoices') {
      lists.push(q);
      const of = invoices.filter((i) => (!q.get('customer') || q.get('customer') === i.customer) && i.created >= Number(q.get('created[gte]') ?? 0) && i.created < Number(q.get('created[lt]') ?? Infinity)).sort((a, b) => b.created - a.created);
      const after = of.findIndex((i) => i.id === q.get('starting_after')) + 1;
      return reply({ data: of.slice(after, after + 2), has_more: of.length > after + 2 });
    }
    const one = /^\/v1\/invoices\/([^/]+)(\/lines)?$/.exec(u.pathname);
    if (one?.[2]) return reply({ data: opts.more?.[one[1]!] ?? [], has_more: false });
    if (one) return opts.trial === 'refused' ? reply({ error: { message: 'no permission' } }, 403) : reply({ id: one[1], parent: { subscription_details: { subscription: { id: 'sub_1', trial_start: null, trial_end: null, ...opts.trial } } } });
    const price = /^\/v1\/prices\/(.+)$/.exec(u.pathname)?.[1];
    if (price === 'price_gone') return reply({ error: { message: 'no such price' } }, 404);
    if (price === 'price_fee') return reply({ id: price, active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '5000', recurring: { interval: 'month', usage_type: 'licensed' } });
    if (price === 'price_volume') return reply({ id: price, active: true, currency: 'usd', type: 'recurring', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' }, billing_scheme: 'tiered', tiers_mode: 'volume', tiers: [{ up_to: 1000, unit_amount_decimal: '20', flat_amount: null }, { up_to: null, unit_amount_decimal: '10', flat_amount: null }] });
    if (price) {
      return reply({ id: price, active: true, currency: 'usd', type: 'recurring', recurring: { interval: 'month', usage_type: 'metered', meter: price === 'price_other' ? 'mtr_2' : 'mtr_1' },
        ...(price === 'price_tiered' ? { billing_scheme: 'tiered', tiers_mode: 'graduated', tiers: [{ up_to: 1000, unit_amount_decimal: '0', flat_amount: null }, { up_to: null, unit_amount_decimal: '10', flat_amount: null }] } : { billing_scheme: 'per_unit', unit_amount_decimal: '10' }) });
    }
    if (u.pathname.endsWith('/event_summaries')) {
      const n = typeof counted === 'number' ? counted : counted(Number(q.get('start_time')), Number(q.get('end_time')), u.pathname.split('/')[4]!);
      return reply({ data: [{ id: 's', aggregated_value: n }], has_more: false });
    }
    return reply({ id: u.pathname.split('/').at(-1), event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
  };
  const r = await scanStripe(new StripeClient(KEY, { fetch }), { now: new Date((opts.now ?? MAR) * 1000), days: opts.days ?? 365, ...(opts.maxInvoices ? { maxInvoices: opts.maxInvoices } : {}) });
  return { r, lists };
}
const found = (r: Awaited<ReturnType<typeof scan>>['r']) => r.findings.map((f) => [f.invoice, f.confidence, f.amountMinor]);

describe('scan: a billing-threshold invoice it did not compare', () => {
  const end = inv('in_end', FEB, [usage('il_end', 500, JAN, FEB, { amount: 0 })]);
  const thr = (over: object = {}) => threshold([usage('il_thr', 1000, JAN, TEN, { amount: 0 })], over);

  it('finalized before the window, past --max-invoices, or a draft: the rest of the month is not compared', async () => {
    for (const [name, invoices, opts] of [
      ['before the window', [end, thr()], { days: 35 }], ['past the limit', [end, thr()], { maxInvoices: 1 }], ['a draft', [end, thr({ status: 'draft', status_transitions: null })], {}],
    ] as const) {
      const { r } = await scan([...invoices], 1540, opts);
      expect([r.findings, r.compared, r.notCompared], name).toEqual([[], 0, 1]);
      expect(r.skipped.join('\n'), name).toContain('is also on an invoice this scan did not compare');
      expect(r.linesNotCompared, name).toEqual({ usd: [{ customer: 'cus_a', invoice: 'in_end', meter: 'mtr_1', start: '2026-01-01T00:00:00Z' }] });
    }
  });

  it('whatever says it bills the same usage: lines past the first page, a price that cannot be read, a line of several subscriptions, an older API version', async () => {
    const far = thr({ lines: { data: [usage('il_fee', 1, JAN, FEB, { price: 'price_fee' })], has_more: true } });
    expect((await scan([end, far], 1540, { days: 35, more: { in_thr: [usage('il_thr', 1000, JAN, TEN, { amount: 0 })] } })).r.findings).toEqual([]);
    expect((await scan([end, threshold([usage('il_thr', 1000, JAN, TEN, { price: 'price_gone' })])], 1540, { days: 35 })).r.findings).toEqual([]);
    const both = inv('in_end', FEB, [usage('il_1', 500, JAN, FEB), usage('il_2', 10, JAN, FEB, { sub: 'sub_2' })]);
    expect((await scan([both, thr()], 1540, { days: 35 })).r.findings).toEqual([]);
    const older = { older: true, amount: 0 };
    expect((await scan([inv('in_end', FEB, [usage('il_end', 500, JAN, FEB, older)]), threshold([usage('il_thr', 1000, JAN, TEN, older)])], 1540, { days: 35 })).r.findings).toEqual([]);
  });

  it('an invoice of another subscription, meter, time or customer, a fee, or a voided one says nothing about it: 54.00 is found', async () => {
    const others = [
      threshold([usage('x', 1000, JAN, TEN, { sub: 'sub_2' })]), threshold([usage('x', 1000, JAN, TEN, { price: 'price_other' })]), threshold([usage('x', 1000, JAN - 9 * DAY, JAN - DAY)]),
      threshold([usage('x', 1000, JAN, TEN)], { customer: 'cus_b' }), threshold([usage('x', 1, JAN, TEN, { price: 'price_fee' })]), threshold([usage('x', 1000, JAN, TEN)], { status: 'void' }),
    ];
    for (const [i, other] of others.entries()) expect(found((await scan([end, other], 1540, { days: 35 })).r), String(i)).toEqual([['in_end', 'potential', 5400]]); // the line charges nothing: no coupon would show
  });

  it('is looked for only where it can be: one more list for each customer with a difference, from their first line on', async () => {
    const before = await scan([end], 1540, { days: 35 });
    expect([found(before.r), before.lists.length, before.lists[1]!.get('customer'), before.lists[1]!.get('created[gte]')]).toEqual([[['in_end', 'potential', 5400]], 2, 'cus_a', String(JAN)]);
    // Every invoice since the line began was read: no second look. Nor where nothing differs.
    expect((await scan([end], 1540)).lists).toHaveLength(1);
    expect((await scan([end], 500, { days: 35 })).lists).toHaveLength(1);
    const two = await scan([inv('in_2', FEB, [usage('b', 1100, JAN, FEB, { price: 'price_other' })]), end], 1540, { days: 35 });
    expect([two.r.findings.length, two.lists.length]).toEqual([2, 2]);
  });
});

describe('scan: which lines a billing threshold is about', () => {
  it('those of its own period: January, billed before it, is compared as ever', async () => {
    const jan = inv('in_jan', FEB + 3600, [usage('il_jan', 900, JAN, FEB, { price: 'price_flat' })]);
    const feb = inv('in_feb', FEB + 5 * DAY, [usage('il_feb', 1000, FEB, FEB + 5 * DAY, { price: 'price_flat' })], { billing_reason: 'subscription_threshold' });
    const { r } = await scan([jan, feb], 1000, { now: FEB + 6 * DAY });
    expect([found(r), r.notCompared]).toEqual([[['in_jan', 'confirmed', 1000]], 1]);
    expect(r.linesNotCompared!.usd!.map((l) => l.invoice)).toEqual(['in_feb']);
  });

  it('a line that begins where the threshold\'s ends: the same period when it was cut there, the next when it names the whole one', () => {
    const g = (invoice: string, start: number, end: number, isThreshold: boolean, created: number) => ({ customer: 'c', meter: 'm', subscription: 's', invoice, start, end, threshold: isThreshold, created });
    const named = (...gs: ReturnType<typeof g>[]) => [...billedInParts(gs)].map((x) => x.invoice).sort();
    expect(named(g('thr', JAN, TEN, true, TEN - 60), g('rest', TEN, FEB, false, FEB))).toEqual(['rest', 'thr']);
    expect(named(g('thr', JAN, FEB, true, TEN + 3600), g('feb', FEB, MAR, false, MAR))).toEqual(['thr']);
    expect(named(g('dec', JAN - 31 * DAY, JAN, false, JAN), g('thr', JAN, TEN, true, TEN), g('rest', JAN, FEB, false, FEB), g('feb', FEB, MAR, false, MAR))).toEqual(['rest', 'thr']);
  });
});

describe('scan: lines not compared, in the report', () => {
  it('are named by the findings they would have, so an earlier one is not taken for fixed', async () => {
    const end = inv('in_end', FEB, [usage('il_end', 500, JAN, FEB, { amount: 0 })]);
    const [before] = scanToReports((await scan([end], 1540, { days: 35 })).r, '2026-03-01T00:00:00Z');
    const [after] = scanToReports((await scan([end, threshold([usage('il_thr', 1000, JAN, TEN)])], 1540, { days: 35 })).r, '2026-03-01T00:00:00Z');
    expect(after!.discrepancies).toEqual([]);
    expect(after!.notLookedAt!.map((l) => l.customer)).toEqual(['cus_a']);
    expect(after!.notLookedAt![0]!.findings).toContain(before!.discrepancies[0]!.id);
    expect(before).not.toHaveProperty('notLookedAt');
  });

  it('one of less than a minute too; one of a free trial was looked at, and owes nothing', async () => {
    const short = await scan([inv('in_s', FEB, [usage('s', 1, JAN + 10, JAN + 40)])], 5);
    expect(short.r.linesNotCompared!.usd).toHaveLength(1);
    const trial = await scan([inv('in_t', FEB, [usage('t', 0, JAN, FEB, { price: 'price_flat' })])], 5, { trial: { trial_start: JAN, trial_end: FEB } });
    expect([trial.r.notCompared, trial.r.linesNotCompared]).toEqual([1, undefined]);
  });
});

describe('scan: a line whose units are inside the free allowance', () => {
  const line = [inv('in_1', FEB, [usage('a', 900, JAN, FEB, { amount: 0 })])];
  it('in a free trial, owes nothing for later units past the allowance either', async () => {
    expect((await scan(line, 1100, { trial: { trial_start: JAN, trial_end: FEB } })).r.findings).toEqual([]);
    expect(found((await scan(line, 1100, { trial: 'refused' })).r)).toEqual([['in_1', 'potential', 1000]]);
    expect(found((await scan(line, 1100)).r)).toEqual([['in_1', 'potential', 1000]]);
    expect(found((await scan([inv('in_1', FEB, [usage('a', 1050, JAN, FEB, { amount: 500 })])], 1100)).r)).toEqual([['in_1', 'confirmed', 500]]);
  });
});

describe('scan: an over-billed invoice with a credit note', () => {
  const over = (credit: object, price = 'price_flat') => scan([inv('in_1', FEB, [usage('a', 150, JAN, FEB, { price })], credit)], 100);
  it('says what was credited already, before it says to credit it', async () => {
    for (const credit of [{ post_payment_credit_notes_amount: 500 }, { pre_payment_credit_notes_amount: 200, post_payment_credit_notes_amount: 300 }]) {
      const { r } = await over(credit);
      expect(r.findings.map((f) => [f.confidence, f.amountMinor, f.creditedMinor])).toEqual([['potential', -500, 500]]);
      expect(r.findings[0]!.why).toContain('Credit notes on this invoice have given back 5.00 USD already, which may be for this.');
      expect(formatScan(r)).toContain('may be credited already: credit notes of 5.00 USD on in_1');
      const d = scanToReports(r, '2026-03-01T00:00:00Z')[0]!.discrepancies[0]!;
      expect(d.recovery!.text).toMatch(/^Check the credit notes on invoice in_1 first: they have given back 5 USD\./);
      expect(d.evidence.filter((e) => e.kind === 'credit_note')).toEqual([{ kind: 'credit_note', ref: 'in_1', detail: 'credit notes of 5 USD were issued on this invoice' }]);
    }
  });

  it('more units that cost less under volume pricing: potential, and says what was credited already', async () => {
    // 900 units at 0.20 were billed; 1,100 at 0.10 cost 70.00 less.
    const billed = (credit: object) => scan([inv('in_1', FEB, [usage('a', 900, JAN, FEB, { price: 'price_volume', amount: 18_000 })], credit)], 1100);
    expect((await billed({})).r.findings.map((f) => [f.confidence, f.amountMinor, f.creditedMinor])).toEqual([['potential', -7_000, undefined]]);
    expect((await billed({ post_payment_credit_notes_amount: 7_000 })).r.findings.map((f) => [f.confidence, f.amountMinor, f.creditedMinor])).toEqual([['potential', -7_000, 7_000]]);
  });

  it('none, or on a shortfall: nothing said of it', async () => {
    const none = (await over({})).r;
    expect([none.findings[0]!.creditedMinor, formatScan(none).includes('credited already')]).toEqual([undefined, false]);
    const short = (await scan([inv('in_1', FEB, [usage('a', 150, JAN, FEB, { price: 'price_flat' })], { post_payment_credit_notes_amount: 500 })], 200)).r;
    expect(short.findings.map((f) => [f.confidence, f.amountMinor, f.creditedMinor])).toEqual([['confirmed', 500, undefined]]);
  });
});
