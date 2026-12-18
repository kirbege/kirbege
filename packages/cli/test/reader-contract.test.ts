/**
 * What every provider's reader owes a run: a customer it could not read is "not known", and only an answer that covers
 * the period makes a count of 0. The mistake was found in one reader after another (the 2026-12-06 audit's FIN-06, then
 * invoices in three reviews, then Lago's gap between a period's end and its invoice on 2026-12-15), so the rule is
 * stated once, here, for all of them: a provider added to core's registry does not compile without its cases.
 *
 * Each case is a month with 1,000 units in the records, read through the reader `assure` uses (src/providers.ts).
 */
import { describe, expect, it } from 'vitest';
import { PROVIDER_IDS, PROVIDER_LABELS, parseTestFile, type ProviderId } from '@kirbege/core';
import { ProviderApiError, type ReadOnlyClient } from '@kirbege/providers';
import { StripeApiError } from '@kirbege/stripe';
import { PROVIDERS, type RunClients } from '../src/providers.js';
import { reconcileRevenue } from '../../core/test/known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const NOW = new Date('2026-02-01T06:00:00Z');
const MODEL = { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } };
type Get = (path: string, query: Record<string, unknown>) => unknown;
const reads = (get: Get): Partial<RunClients> => ({ readOnly: () => ({ get: async (p: string, q: Record<string, unknown> = {}) => get(p, q) }) as unknown as ReadOnlyClient });
const gone = (): never => { throw new ProviderApiError('not found', 404); };

interface Cases {
  link: object;
  /** The provider does not know the customer, or bills them nothing. */
  unknown: Partial<RunClients>;
  /** It knows them, and its answer says nothing about the period. A sentence, where an empty answer does mean 0, with why. */
  silent: Partial<RunClients> | string;
  /** It counted this many units: 0 is an answer too. */
  counted: (units: number) => Partial<RunClients>;
}

const stripe = (answer: () => unknown): Partial<RunClients> => ({ stripe: () => ({ mode: 'test', request: async (_m: string, path: string) => (path.startsWith('/v1/prices/') ? { id: 'price_1', active: true, currency: 'usd', recurring: { meter: 'mtr_1', usage_type: 'metered' } } : answer()) }) as never });
const metronome = (map: Record<string, string>, data: unknown[]): Partial<RunClients> => ({ metronome: async () => ({ map, unresolved: {}, client: { postQuery: async () => ({ data, next_page: null }), get: async () => ({ data: { aggregation_type: 'sum' } }) } as never }) });
const lagoPeriod = (from: string, to: string, units: number | null) => ({ from_datetime: from, to_datetime: to, currency: 'USD', lago_invoice_id: 'i', charges_usage: units === null ? [] : [{ units: String(units), amount_cents: 0, billable_metric: { code: 'm' } }] });
const lago = (past: unknown[], subs: unknown[] = [{ external_id: 's', status: 'active', plan_code: 'p' }]) => reads((p) => (p === '/subscriptions' ? { subscriptions: subs, meta: {} }
  : p === '/invoices/i' ? { invoice: { invoice_type: 'subscription', billing_periods: [{ external_subscription_id: 's', invoicing_reason: 'subscription_periodic' }] } }
  : p.endsWith('/past_usage') ? { usage_periods: past, meta: {} } : { customer_usage: lagoPeriod('2026-02-01T00:00:00Z', '2026-02-28T23:59:59Z', 3) }));
const orb = (subs: unknown[], data: unknown[]) => reads((p) => (p === '/subscriptions' ? { data: subs, pagination_metadata: { has_more: false, next_cursor: null } } : { data }));
/** Chargebee, for an item price whose item counts the sum of its usage records. */
const threescaleApp = { applications: [{ application: { id: 1, state: 'live', created_at: '2025-03-01T00:00:00Z', plan_id: 4, service_id: 2 } }] };
const chargebee = (get: Get) => reads((p, q) => (p === '/item_prices/m' ? { item_price: { id: 'm', item_id: 'i' } } : p === '/items/i' ? { item: { id: 'i', metered: true, usage_calculation: 'sum_of_usages' } } : get(p, q)));
const METRIC = '00000000-0000-4000-8000-000000000001';
const DAY = { start: '2026-01-10T00:00:00Z', end: '2026-01-11T00:00:00Z' };

const CASES: Record<ProviderId, Cases> = {
  stripe: {
    link: { price: 'price_1' },
    unknown: stripe(() => { throw new StripeApiError('No such customer: \'a\'', 400, 'resource_missing', 'invalid_request_error'); }),
    silent: 'Stripe lists the summaries of one meter and one customer, and refuses a customer it does not know: an empty list is no usage.',
    counted: (n) => stripe(() => ({ data: n ? [{ id: 's', aggregated_value: n }] : [], has_more: false })),
  },
  metronome: {
    link: { product: METRIC, billableMetric: METRIC },
    unknown: metronome({}, []),
    silent: metronome({ a: 'u' }, []),
    counted: (n) => metronome({ a: 'u' }, [{ customer_id: 'u', billable_metric_id: METRIC, value: n || null }]),
  },
  lago: {
    link: { billableMetric: 'm' },
    unknown: reads(gone),
    // January ended six hours ago: its invoice is not made, and current_usage is already February's.
    silent: lago([lagoPeriod('2025-12-01T00:00:00Z', '2025-12-31T23:59:59Z', 5)]),
    counted: (n) => lago([lagoPeriod(period.start, '2026-01-31T23:59:59Z', n || null)]),
  },
  orb: {
    link: { billableMetric: 'm' },
    unknown: orb([], []),
    silent: orb([{ id: 's', status: 'active' }], []),
    counted: (n) => orb([{ id: 's', status: 'active' }], [{ billable_metric: { id: 'm' }, usage: [{ quantity: n, timeframe_start: DAY.start, timeframe_end: DAY.end }] }]),
  },
  openmeter: {
    link: { meter: 'm' },
    unknown: reads(() => ({ aggregation: 'SUM', data: [] })),
    silent: reads(() => ({ aggregation: 'SUM', data: [{ value: 5, subject: 'someone-else', windowStart: DAY.start, windowEnd: DAY.end }] })),
    counted: (n) => reads(() => ({ aggregation: 'SUM', data: [{ value: n, subject: 'a', windowStart: DAY.start, windowEnd: DAY.end }] })),
  },
  polar: {
    link: { meter: 'm', price: 'pr' },
    unknown: reads((p) => (p.endsWith('/m') ? { aggregation: { func: 'sum' } } : gone())),
    silent: reads(() => ({ aggregation: { func: 'sum' }, quantities: [] })),
    counted: (n) => reads(() => ({ aggregation: { func: 'sum' }, quantities: [{ timestamp: DAY.start, quantity: n }] })),
  },
  chargebee: {
    link: { itemPrice: 'm' },
    unknown: chargebee(() => ({ list: [] })),
    silent: 'Chargebee lists the usage records of a subscription between two dates: an empty list is no usage.',
    counted: (n) => chargebee((p) => (p === '/subscriptions' ? { list: [{ subscription: { id: 's', status: 'active' } }] } : { list: n ? [{ usage: { quantity: String(n), item_price_id: 'm' } }] : [] })),
  },
  threescale: {
    link: { metric: 'm' },
    unknown: reads(() => ({ applications: [] })),
    silent: reads((p) => (p.endsWith('/applications.json') ? threescaleApp : {})),
    counted: (n) => reads((p) => (p.endsWith('/applications.json') ? threescaleApp : p.endsWith('/application_plans/4.json') ? { application_plan: { trial_period_days: 0 } } : { total: n })),
  },
};

const missing = (name: string) => () => { throw new Error(`the ${name} client is not for this provider`); };
async function read(id: ProviderId, clients: Partial<RunClients>) {
  const file = parseTestFile({ version: 1, meter: { eventName: 'api' }, plans: { p: { ...MODEL, [id]: CASES[id].link } } });
  const reader = PROVIDERS[id].open({ file, customers: ['a'], now: NOW, clients: { stripe: missing('Stripe'), metronome: missing('Metronome'), readOnly: missing('read-only'), ...clients } as RunClients });
  const usage = await reader.usage((await reader.usageLink('p'))!, period, {});
  const report = reconcileRevenue({
    period, plan: { name: 'p', model: MODEL }, aggregation: 'sum', detectedAt: NOW.toISOString(),
    usage: [{ id: 'e1', customer: 'a', quantity: '1000', timestamp: '2026-01-10T00:00:00Z' }], providerTotals: usage.totals, providerUnread: usage.unread,
  });
  return { usage, report, found: report.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]) };
}

describe('every provider\'s usage reader', () => {
  it('has its cases', () => expect(Object.keys(CASES).sort()).toEqual([...PROVIDER_IDS].sort()));

  for (const id of PROVIDER_IDS) {
    const c = CASES[id];
    describe(PROVIDER_LABELS[id], () => {
      const unread = async (clients: Partial<RunClients>) => {
        const r = await read(id, clients);
        expect(r.usage.totals).toEqual({});
        expect(r.usage.unread.a).toBeTruthy();
        // To investigate, with the reader's reason and what is at stake; nothing confirmed.
        expect(r.found).toEqual([['investigate', 'provider_unread', 10000]]);
        expect(r.report.summary).toMatchObject({ confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0 });
        expect(r.report.customers[0]!.billedUsage).toBeNull();
      };
      it('a customer it does not know: not known, never 0', () => unread(c.unknown));
      if (typeof c.silent === 'string') it(`an empty answer is 0: ${c.silent}`, async () => expect((await read(id, c.counted(0))).usage.totals).toEqual({ a: '0' }));
      else it('an answer that says nothing about the period: not known, never 0', () => unread(c.silent as Partial<RunClients>));
      it('a count of 0 it did give is 0, and the usage is confirmed as not billed', async () => {
        const r = await read(id, c.counted(0));
        expect(r.usage.unread).toEqual({});
        expect(r.found).toEqual([['confirmed', 'provider_shortfall', 10000]]);
      });
      it('a count is the count', async () => {
        const r = await read(id, c.counted(1000));
        expect(r.usage).toMatchObject({ totals: { a: '1000' }, unread: {} });
        expect(r.found).toEqual([]);
      });
    });
  }
});
