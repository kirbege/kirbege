/**
 * What Chargebee counted, read the way Chargebee bills it (its OpenAPI specification, chargebee_api_v2_pc_v2_spec, read
 * 2026-12-16): usage is billed only where its date falls in a time the subscription was active or non-renewing, and the
 * quantity is the sum, the last or the largest of the records, as the item says (`usage_calculation`).
 */
import { describe, expect, it } from 'vitest';
import { reconcileRevenue } from '../../core/test/known.js';
import { ProviderApiError, fetchChargebeeUsage, type ReadOnlyClient } from '../src/index.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const at = (iso: string) => Date.parse(iso) / 1000;
const ended = 'no Chargebee subscription was active in this period';
type Usage = { quantity: string; usage_date: number };
interface Account { subs: ({ id: string; status: string } & Record<string, unknown>)[]; usages?: Record<string, Usage[]>; item?: object | null; price?: object | null }

async function read(account: Account, customers = ['acme']) {
  const gone = (): never => { throw new ProviderApiError('not found', 404); };
  const get = async (path: string, q: Record<string, unknown> = {}) => {
    if (path === '/subscriptions') return { list: account.subs.map((subscription) => ({ subscription })) };
    if (path === '/item_prices/tokens-USD') return account.price === null ? gone() : { item_price: account.price ?? { id: 'tokens-USD', item_id: 'tokens' } };
    if (path === '/items/tokens') return account.item === null ? gone() : { item: account.item ?? { id: 'tokens', metered: true, usage_calculation: 'sum_of_usages' } };
    const [from, to] = JSON.parse(String(q['usage_date[between]'])) as [number, number];
    return { list: (account.usages?.[String(q['subscription_id[is]'])] ?? []).filter((u) => u.usage_date >= from && u.usage_date <= to).map((u) => ({ usage: { item_price_id: 'tokens-USD', ...u } })) };
  };
  return fetchChargebeeUsage({ get } as unknown as ReadOnlyClient, 'tokens-USD', customers, JAN);
}
/** 1,000 units in the records, on these days, against what was read. */
const report = (r: Awaited<ReturnType<typeof read>>, days = ['2026-01-10']) => reconcileRevenue({
  period: JAN, plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z',
  usage: days.map((d, i) => ({ id: `e${i}`, customer: 'acme', quantity: String(1000 / days.length), timestamp: `${d}T12:00:00Z` })),
  providerTotals: r.totals, providerUnread: r.unread, ...(r.subscribed ? { providerSubscribedFor: r.subscribed } : {}),
}).discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]);

describe('Chargebee: a subscription that did not run in the period', () => {
  it.each([
    ['ended the month before', { status: 'cancelled', started_at: at('2025-06-01T00:00:00Z'), cancelled_at: at('2025-12-20T00:00:00Z') }],
    ['starts next month', { status: 'future', start_date: at('2026-02-01T00:00:00Z') }],
    ['started after the period', { status: 'active', started_at: at('2026-02-03T00:00:00Z') }],
    ['was on trial all month', { status: 'in_trial', started_at: at('2025-12-28T00:00:00Z'), trial_end: at('2026-02-11T00:00:00Z') }],
    ['was paused before it', { status: 'paused', started_at: at('2025-06-01T00:00:00Z'), pause_date: at('2025-12-31T00:00:00Z') }],
  ])('%s: not known, never a count of 0', async (_name, sub) => {
    const r = await read({ subs: [{ id: 's', ...sub }] });
    expect([r.totals, r.unread]).toEqual([{}, { acme: ended }]);
    expect(r.warnings.join()).toContain('acme has no Chargebee subscription that was active in this period');
    expect(report(r)).toEqual([['investigate', 'provider_unread', 10000]]);
  });

  it('one that did run beside it is the one that counts', async () => {
    const r = await read({
      subs: [{ id: 'old', status: 'cancelled', started_at: at('2025-01-01T00:00:00Z'), cancelled_at: at('2025-12-31T00:00:00Z') }, { id: 'new', status: 'active', started_at: at('2025-12-31T00:00:00Z') }],
      usages: { new: [{ quantity: '900', usage_date: at('2026-01-09T00:00:00Z') }] },
    });
    expect([r.totals, r.parts, r.subscribed]).toEqual([{ acme: '900' }, { acme: { new: '900' } }, undefined]);
    expect(report(r)).toEqual([['confirmed', 'provider_shortfall', 1000]]);
  });

  it('a running one with no usage records is a count of 0, and the usage is confirmed as not billed', async () => {
    const r = await read({ subs: [{ id: 's', status: 'active', started_at: at('2025-06-01T00:00:00Z') }] });
    expect(r.totals).toEqual({ acme: '0' });
    expect(report(r)).toEqual([['confirmed', 'provider_shortfall', 10000]]);
  });
});

describe('Chargebee: a subscription that ran for part of the period', () => {
  const half = { subs: [{ id: 's', status: 'cancelled', started_at: at('2025-06-01T00:00:00Z'), cancelled_at: at('2026-01-15T00:00:00Z') }] };

  it('usage recorded after it ended is stored and not billed: not counted, and said', async () => {
    const r = await read({ ...half, usages: { s: [{ quantity: '600', usage_date: at('2026-01-10T00:00:00Z') }, { quantity: '500', usage_date: at('2026-01-20T00:00:00Z') }] } });
    expect([r.totals, r.subscribed]).toEqual([{ acme: '600' }, { acme: [{ start: '2026-01-01T00:00:00Z', end: '2026-01-15T00:00:00Z' }] }]);
    expect(r.warnings.join()).toMatch(/acme.*500 units.*dated when subscription s was not active.*does not bill/);
    // What they used after it ended may be nobody's to pay: to investigate. What was lost while it ran is lost.
    expect(report(r, ['2026-01-10', '2026-01-20'])).toEqual([['investigate', 'other_period_invoice', 4000]]);
    expect(report(r, ['2026-01-10', '2026-01-12'])).toEqual([['confirmed', 'provider_shortfall', 4000]]);
  });

  it('usage in a trial beside another subscription that was billed: not compared, for nobody can tell which of the records it is', async () => {
    const subs = [{ id: 'free', status: 'in_trial', started_at: at('2025-12-28T00:00:00Z'), trial_end: at('2026-02-11T00:00:00Z') }, { id: 'paid', status: 'active', started_at: at('2025-06-01T00:00:00Z') }];
    const r = await read({ subs, usages: { free: [{ quantity: '600', usage_date: at('2026-01-10T00:00:00Z') }], paid: [{ quantity: '400', usage_date: at('2026-01-10T00:00:00Z') }] } });
    expect([r.totals, r.unread]).toEqual([{}, { acme: '600 units were recorded on subscription free while that was not billed, beside a subscription that was' }]);
    expect(report(r)).toEqual([['investigate', 'provider_unread', 10000]]);
    // A trial nobody used changes nothing.
    expect((await read({ subs, usages: { paid: [{ quantity: '400', usage_date: at('2026-01-10T00:00:00Z') }] } })).totals).toEqual({ acme: '400' });
  });

  it('in a trial all month and nothing else: no time was billed, and it is said', async () => {
    const r = await read({ subs: [{ id: 'free', status: 'in_trial', started_at: at('2025-12-28T00:00:00Z'), trial_end: at('2026-02-11T00:00:00Z') }], usages: { free: [{ quantity: '600', usage_date: at('2026-01-10T00:00:00Z') }] } });
    expect([r.totals, r.subscribed, r.unread]).toEqual([{}, { acme: [] }, { acme: 'no Chargebee subscription was active in this period' }]);
  });

  it('a trial that ended inside the period: billed from its end', async () => {
    const r = await read({ subs: [{ id: 's', status: 'active', started_at: at('2025-12-28T00:00:00Z'), trial_end: at('2026-01-11T00:00:00Z'), activated_at: at('2026-01-11T00:00:05Z') }], usages: { s: [{ quantity: '40', usage_date: at('2026-01-05T00:00:00Z') }, { quantity: '60', usage_date: at('2026-01-20T00:00:00Z') }] } });
    expect([r.totals, r.subscribed]).toEqual([{ acme: '60' }, { acme: [{ start: '2026-01-11T00:00:00Z', end: '2026-02-01T00:00:00Z' }] }]);
  });

  it('set to end later, or to be paused later: it ran all month', async () => {
    for (const more of [{ status: 'non_renewing', cancelled_at: at('2026-02-14T00:00:00Z') }, { status: 'active', pause_date: at('2026-03-01T00:00:00Z') }]) {
      const r = await read({ subs: [{ id: 's', started_at: at('2025-06-01T00:00:00Z'), ...more }], usages: { s: [{ quantity: '7', usage_date: at('2026-01-31T23:59:59Z') }] } });
      expect([r.totals, r.subscribed]).toEqual([{ acme: '7' }, undefined]);
    }
  });

  it('active again since a day inside the period, or ended with no date: when it ran is not known, so neither is the count', async () => {
    for (const sub of [{ status: 'active', started_at: at('2025-06-01T00:00:00Z'), activated_at: at('2026-01-20T00:00:00Z') }, { status: 'cancelled', started_at: at('2025-06-01T00:00:00Z') }, { status: 'transferred' }]) {
      const r = await read({ subs: [{ id: 's', ...sub }], usages: { s: [{ quantity: '7', usage_date: at('2026-01-21T00:00:00Z') }] } });
      expect([r.totals, r.unread]).toEqual([{}, { acme: 'Chargebee does not say when their subscription was active in this period' }]);
    }
  });
});

describe('Chargebee: how the item counts its usage records', () => {
  const subs = [{ id: 'a', status: 'active' }, { id: 'b', status: 'active' }];
  // A running total, sent three times, and not in the order of its dates.
  const usages = { a: [{ quantity: '700', usage_date: at('2026-01-20T00:00:00Z') }, { quantity: '1000', usage_date: at('2026-01-25T00:00:00Z') }, { quantity: '1200', usage_date: at('2026-01-10T00:00:00Z') }], b: [{ quantity: '5', usage_date: at('2026-01-02T00:00:00Z') }] };
  it.each([['sum_of_usages', '2905'], ['last_usage', '1005'], ['max_usage', '1205']])('%s, for each subscription', async (usage_calculation, total) => {
    const r = await read({ subs, usages, item: { id: 'tokens', metered: true, usage_calculation } });
    expect(r.totals).toEqual({ acme: total });
  });

  it('two last records of the same time, with other quantities: which one is billed is not known', async () => {
    const t = at('2026-01-20T00:00:00Z');
    const r = await read({ subs: [subs[0]!], usages: { a: [{ quantity: '1', usage_date: t }, { quantity: '2', usage_date: t }] }, item: { metered: true, usage_calculation: 'last_usage' } });
    expect(r.unread).toEqual({ acme: 'Chargebee bills the last usage record, and two of them have the same time' });
  });

  it('not said (the site\'s own setting applies): known only where it makes no difference', async () => {
    const item = { id: 'tokens', metered: true };
    expect((await read({ subs: [subs[1]!], usages, item })).totals).toEqual({ acme: '5' });
    const r = await read({ subs, usages, item });
    expect([r.totals, r.unread]).toEqual([{}, { acme: 'Chargebee does not say how it counts this item\'s usage records' }]);
    expect(r.warnings.join()).toMatch(/item tokens.*usage calculation/);
    expect(report(r)).toEqual([['investigate', 'provider_unread', 10000]]);
  });

  it('an item that is not metered, or an item price Chargebee does not show: no usage record is billed under it', async () => {
    expect((await read({ subs, usages, item: { id: 'tokens', metered: false } })).unread).toEqual({ acme: 'tokens-USD is not a metered item price' });
    expect((await read({ subs, usages, price: null })).unread).toEqual({ acme: 'Chargebee does not show the item price tokens-USD' });
    expect((await read({ subs, usages, item: null })).unread).toEqual({ acme: 'Chargebee does not say how it counts this item\'s usage records' });
  });
});
