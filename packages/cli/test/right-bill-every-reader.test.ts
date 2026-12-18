/**
 * A right bill confirms nothing, through every provider's reader. Each world is a month of customers on one to three
 * plans (tiers, allowances, packages, a fee), some with two subscriptions, whose usage the provider counted in full and
 * priced right, written in that provider's own response shapes and read by `assure` itself. Plans share a metric the way
 * real configs do, in both orders.
 *
 * The other tests plant a fault and look for it. Seven reviews in a row found a confirmed difference on a right bill in
 * a shape nobody had planted, so the shapes are drawn here (2026-12-16).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { calculateInvoice, type PricingModel } from '@kirbege/pricing-engine';
import { RUN_FOR_REAL, type AssuranceReport, type ProviderId } from '@kirbege/core';
import { main } from '../src/cli.js';

const START = '2026-01-01T00:00:00Z';
const END = '2026-02-01T00:00:00Z';
const J = Date.parse(START) / 1000;
const F = Date.parse(END) / 1000;
const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function random(seed: number) {
  let a = seed * 0x9e3779b1;
  const next = () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), chance: (p: number) => next() < p, pick: <T>(xs: T[]): T => xs[Math.floor(next() * xs.length)]! };
}

interface Plan { name: string; model: PricingModel }
interface Sub { id: number; plan: Plan; units: number }
interface Customer { id: string; n: number; subs: Sub[] }
/** `own`: each plan's usage is counted and billed under a reference of its own, where they otherwise share one. */
interface World { plans: Plan[]; customers: Customer[]; ledger: string; own: boolean }

function world(seed: number, shape: { subscriptions: boolean; plans?: number }, own = false): World {
  const r = random(seed);
  const usage = (): Pick<PricingModel, 'usage' | 'includedUnits'> => r.pick<() => Pick<PricingModel, 'usage' | 'includedUnits'>>([
    () => ({ usage: { type: 'per_unit', unitPrice: `0.0${r.int(1, 9)}` } }),
    () => ({ usage: { type: 'per_unit', unitPrice: `0.0${r.int(1, 9)}` }, includedUnits: String(r.int(5, 15) * 100) }),
    () => ({ usage: { type: 'graduated', tiers: [{ upTo: '1000', unitPrice: r.pick(['0', '0.10']) }, { upTo: 'inf', unitPrice: `0.0${r.int(1, 9)}` }] } }),
    () => ({ usage: { type: 'volume', tiers: [{ upTo: '1500', unitPrice: '0.10' }, { upTo: 'inf', unitPrice: `0.0${r.int(1, 9)}` }] } }),
    () => ({ usage: { type: 'package', packageSize: '1000', packagePrice: `${r.int(5, 20)}`, round: 'up' } }),
  ])();
  const plans = Array.from({ length: shape.plans ?? r.int(1, 3) }, (_, i): Plan => ({ name: `plan_${i}`, model: { currency: 'usd', ...(r.chance(0.5) ? { baseFee: `${10 * (i + 1)}.00` } : {}), ...usage() } }));
  const rows = ['id,customer,quantity,timestamp'];
  const customers = Array.from({ length: 3 }, (_, i): Customer => {
    const id = `c${i}`;
    const plan = r.pick(plans);
    const subs = Array.from({ length: shape.subscriptions && r.chance(0.5) ? 2 : 1 }, (_s, s): Sub => {
      const units = Array.from({ length: r.int(1, 3) }, () => r.int(1, 20) * 100);
      units.forEach((q, e) => rows.push(`${id}_${s}_${e},${id},${q},2026-01-${String(r.int(2, 28)).padStart(2, '0')}T12:00:00Z`));
      return { id: (i + 1) * 10 + s, plan: r.chance(0.7) ? plan : r.pick(plans), units: units.reduce((a, b) => a + b, 0) };
    });
    return { id, n: i + 1, subs };
  });
  return { plans, customers, ledger: `${rows.join('\n')}\n`, own };
}

const cents = (s: Sub, kind: 'usage' | 'base_fee') => calculateInvoice(s.plan.model, { usage: String(s.units) }).lines
  .filter((l) => (kind === 'usage' ? l.kind === 'usage' || l.kind === 'tier_flat_fee' : l.kind === 'base_fee')).reduce((t, l) => t + l.amountMinor, 0);
const major = (minor: number) => (minor / 100).toFixed(2);
const planNo = (w: World, p: Plan) => w.plans.indexOf(p);
/** What a plan's usage is counted under. */
const ref = (w: World, p: Plan) => (w.own ? `tokens_${planNo(w, p)}` : 'tokens');
const meterId = (w: World, p: Plan) => UUID(w.own ? 50 + planNo(w, p) : 1);

const metricNo = (name: string) => 5 + Number(/\d+$/.exec(name)?.[0] ?? 0);

type Get = (path: string, q: URLSearchParams, body: string | undefined) => unknown;
interface Writer {
  env: Record<string, string>;
  link: (w: World, p: Plan) => object;
  /** The provider counts and prices each subscription on its own. */
  subscriptions: boolean;
  api: (w: World) => Get;
}
const of = (w: World, id: string | null) => w.customers.find((c) => c.id === id)!;

const WRITERS: Record<ProviderId, Writer> = {
  lago: {
    env: { LAGO_API_KEY: 'k' }, subscriptions: true, link: (w, p) => ({ billableMetric: ref(w, p) }),
    api: (w) => (path, q) => {
      const meta = { current_page: 1, next_page: null, prev_page: null, total_pages: 1, total_count: 1 };
      const at = { from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z', invoiceable: true };
      const c = of(w, q.get('external_customer_id') ?? /c\d/.exec(path)?.[0] ?? null);
      const ext = (s: Sub) => `ext_${s.id}`;
      const invoice = () => ({
        lago_id: `inv_${c.id}`, number: `LAG-${c.id}`, issuing_date: '2026-02-01', currency: 'USD', status: 'finalized', invoice_type: 'subscription', coupons_amount_cents: 0, credit_notes_amount_cents: 0,
        billing_periods: c.subs.map((s) => ({ external_subscription_id: ext(s), invoicing_reason: 'subscription_periodic' })),
        subscriptions: c.subs.map((s) => ({ lago_id: `l_${s.id}`, external_id: ext(s), plan_code: s.plan.name })),
        fees: c.subs.flatMap((s) => [
          { lago_id: `f_${s.id}`, amount_cents: cents(s, 'usage'), units: `${s.units}.0`, ...at, external_subscription_id: ext(s), lago_subscription_id: `l_${s.id}`, item: { type: 'charge', code: ref(w, s.plan), name: 'Tokens' } },
          ...(s.plan.model.baseFee ? [{ lago_id: `b_${s.id}`, amount_cents: cents(s, 'base_fee'), units: '1', ...at, external_subscription_id: ext(s), lago_subscription_id: `l_${s.id}`, item: { type: 'subscription', code: s.plan.name, name: 'Fee' } }] : []),
        ]),
      });
      if (path.includes('/billable_metrics/')) return { billable_metric: { code: path.split('/').at(-1), aggregation_type: 'sum_agg', recurring: false } };
      if (path.endsWith('/subscriptions')) return { subscriptions: c.subs.map((s) => ({ external_id: ext(s), status: 'active', plan_code: s.plan.name, started_at: '2025-06-01T00:00:00Z' })), meta };
      if (path.endsWith('/past_usage')) {
        const s = c.subs.find((x) => ext(x) === q.get('external_subscription_id'))!;
        return { usage_periods: [{ from_datetime: START, to_datetime: '2026-01-31T23:59:59Z', issuing_date: '2026-02-01', lago_invoice_id: `inv_${c.id}`, currency: 'USD', amount_cents: 0, charges_usage: [{ units: `${s.units}.0`, amount_cents: 0, billable_metric: { code: ref(w, s.plan) } }].filter((x) => x.billable_metric.code === q.get('billable_metric_code')) }], meta };
      }
      if (path.endsWith('/current_usage')) return { customer_usage: { from_datetime: END, to_datetime: '2026-02-28T23:59:59Z', charges_usage: [] } };
      if (path.endsWith('/invoices')) return { invoices: [{ lago_id: `inv_${c.id}`, status: 'finalized', invoice_type: 'subscription' }], meta };
      return /\/invoices\/inv_/.test(path) ? { invoice: invoice() } : undefined;
    },
  },
  orb: {
    env: { ORB_API_KEY: 'k' }, subscriptions: true, link: (w, p) => ({ billableMetric: ref(w, p) }),
    api: (w) => (path, q) => {
      const pagination_metadata = { has_more: false, next_cursor: null };
      const sub = /subscriptions\/sub_(\d+)\/usage$/.exec(path);
      const one = w.customers.flatMap((c) => c.subs).find((s) => s.id === Number(sub?.[1]));
      const day = (d: number, units: number) => ({ quantity: units, timeframe_start: `2026-01-${d}T00:00:00+00:00`, timeframe_end: `2026-01-${d + 1}T00:00:00+00:00` });
      const first = Math.floor((one?.units ?? 0) / 2);
      if (one) return { data: [{ billable_metric: { id: q.get('billable_metric_id'), name: 'Tokens' }, view_mode: 'periodic', usage: ref(w, one.plan) === q.get('billable_metric_id') ? [day(10, first), day(11, one.units - first)] : [day(10, 0)] }] };
      const c = of(w, q.get('external_customer_id[]') ?? q.get('external_customer_id'));
      if (path.endsWith('/subscriptions')) return { data: c.subs.map((s) => ({ id: `sub_${s.id}`, status: 'active' })), pagination_metadata };
      const line = (id: string, metric: string | null, minor: number, quantity: number) => ({ id, name: id, quantity, subtotal: major(minor), amount: major(minor), adjusted_subtotal: major(minor), grouping: null, adjustments: [], start_date: '2026-01-01T00:00:00+00:00', end_date: '2026-02-01T00:00:00+00:00', price: { id: `p_${id}`, price_type: metric ? 'usage_price' : 'fixed_price', billable_metric: metric ? { id: metric } : null } });
      return path.endsWith('/invoices') ? { data: c.subs.map((s) => ({ id: `inv_${s.id}`, invoice_number: `ORB-${s.id}`, currency: 'USD', status: 'issued', invoice_source: 'subscription', subscription: { id: `sub_${s.id}` },
        line_items: [line(`u${s.id}`, ref(w, s.plan), cents(s, 'usage'), s.units), ...(s.plan.model.baseFee ? [line(`b${s.id}`, null, cents(s, 'base_fee'), 1)] : [])] })), pagination_metadata } : undefined;
    },
  },
  openmeter: {
    env: { OPENMETER_API_KEY: 'k' }, subscriptions: false, link: (w, p) => ({ meter: ref(w, p) }),
    api: (w) => (path, q) => {
      const period = { from: START, to: END };
      if (/\/meters\/[^/]+$/.test(path)) return { aggregation: 'SUM' };
      if (path.endsWith('/query')) return { data: q.getAll('subject').map((s) => ({ value: path.includes(`/${ref(w, of(w, s).subs[0]!.plan)}/`) ? of(w, s).subs[0]!.units : 0, windowStart: '2026-01-10T00:00:00Z', windowEnd: '2026-01-11T00:00:00Z', subject: s, groupBy: {} })) };
      if (path.endsWith('/customers')) return { items: [{ id: `cust_${q.get('key')}`, key: q.get('key') }] };
      if (!path.endsWith('/billing/invoices')) return undefined;
      const c = of(w, q.get('customers')!.replace('cust_', ''));
      const s = c.subs[0]!;
      return { totalCount: 1, page: 1, pageSize: 100, items: [{ id: `inv_${c.id}`, number: `OM-${c.id}`, currency: 'USD', status: 'paid', lines: [
        { id: 'u', name: 'Tokens', type: 'usage_based', featureKey: ref(w, s.plan), meteredQuantity: String(s.units), quantity: String(s.units), totals: { amount: major(cents(s, 'usage')) }, period },
        ...(s.plan.model.baseFee ? [{ id: 'b', name: 'Fee', type: 'flat_fee', quantity: '1', totals: { amount: major(cents(s, 'base_fee')) }, period }] : []),
      ] }] };
    },
  },
  threescale: {
    env: { THREESCALE_ACCESS_TOKEN: 'k', THREESCALE_ADMIN_URL: 'https://acme-admin.3scale.net' }, subscriptions: true, link: (w, p) => ({ metric: ref(w, p) }),
    api: (w) => (path, q) => {
      if (path.endsWith('/services.json')) return { services: [{ service: { id: 1, system_name: 'api' } }] };
      if (path.endsWith('/application_plans/4.json')) return { application_plan: { id: 4, trial_period_days: 0 } };
      if (path.endsWith('/metrics.json')) return { metrics: [...new Set(w.plans.map((p) => ref(w, p)))].map((name) => ({ metric: { id: metricNo(name), system_name: name } })) };
      const app = /applications\/(\d+)\/usage\.json$/.exec(path);
      const one = w.customers.flatMap((c) => c.subs).find((s) => s.id === Number(app?.[1]));
      if (one) return { total: ref(w, one.plan) === q.get('metric_name') ? one.units : 0, values: [] };
      const c = of(w, /accounts\/(c\d)\//.exec(path)?.[1] ?? null) ?? w.customers.find((x) => path.endsWith(`/invoices/${x.n}/line_items.json`));
      if (path.endsWith('/applications.json')) return { applications: c.subs.map((s) => ({ application: { id: s.id, state: 'live', created_at: '2025-03-01T00:00:00Z', plan_id: 4, service_id: 1, account_id: c.n } })) };
      if (path.endsWith('/invoices.json')) return { invoices: q.get('month') === '2026-01' ? [{ invoice: { id: c.n, friendly_id: `2026-01-${c.n}`, state: 'paid', currency: 'USD', period: '2026-01' } }] : [] };
      // Usage that costs nothing has no line.
      return { line_items: c.subs.flatMap((s) => [
        ...(cents(s, 'usage') ? [{ line_item: { id: s.id * 10, name: 'Hits', type: 'LineItem::VariableCost', cost: cents(s, 'usage') / 100, quantity: s.units, metric_id: metricNo(ref(w, s.plan)), contract_id: s.id } }] : []),
        ...(s.plan.model.baseFee ? [{ line_item: { id: s.id * 10 + 1, name: 'Fixed fee', type: 'LineItem::PlanCost', cost: cents(s, 'base_fee') / 100, quantity: 1, contract_id: s.id } }] : []),
      ]) };
    },
  },
  chargebee: {
    env: { CHARGEBEE_API_KEY: 'k', CHARGEBEE_SITE: 'acme-test' }, subscriptions: true, link: (w, p) => ({ itemPrice: ref(w, p) }),
    api: (w) => (path, q) => {
      const at = { date_from: J, date_to: F - 1 };
      if (path.includes('/item_prices/')) return { item_price: { item_id: 'metered' } };
      if (path.endsWith('/items/metered')) return { item: { id: 'metered', metered: true, usage_calculation: 'sum_of_usages' } };
      if (path.endsWith('/usages')) return { list: w.customers.flatMap((c) => c.subs).filter((s) => `sub_${s.id}` === q.get('subscription_id[is]') && ref(w, s.plan) === q.get('item_price_id[is]')).map((s) => ({ usage: { quantity: String(s.units), item_price_id: ref(w, s.plan) } })) };
      const c = of(w, q.get('customer_id[is]'));
      if (path.endsWith('/subscriptions')) return { list: c.subs.map((s) => ({ subscription: { id: `sub_${s.id}`, status: 'active' } })) };
      return path.endsWith('/invoices') ? { list: [{ invoice: { id: `cb_${c.id}`, status: 'payment_due', currency_code: 'USD', line_items: c.subs.flatMap((s) => [
        { id: `u_${s.id}`, ...at, subscription_id: `sub_${s.id}`, quantity_in_decimal: String(s.units), amount: cents(s, 'usage'), metered: true, entity_type: 'addon_item_price', entity_id: ref(w, s.plan) },
        ...(s.plan.model.baseFee ? [{ id: `b_${s.id}`, ...at, subscription_id: `sub_${s.id}`, quantity: 1, amount: cents(s, 'base_fee'), entity_type: 'plan_item_price', entity_id: `${s.plan.name}-USD` }] : []),
      ]) } }] } : undefined;
    },
  },
  polar: {
    env: { POLAR_ACCESS_TOKEN: 'k' }, subscriptions: false, link: (w, p) => ({ meter: meterId(w, p), price: UUID(100 + planNo(w, p)) }),
    api: (w) => (path, q) => {
      if (/\/meters\/[^/]+$/.test(path)) return { aggregation: { func: 'sum', property: 'p' } };
      const c = of(w, q.get('external_customer_id'));
      const units = path.includes(meterId(w, c.subs[0]!.plan)) ? c.subs[0]!.units : 0;
      if (path.endsWith('/quantities')) return { quantities: [{ timestamp: '2026-01-10T00:00:00Z', quantity: units }], total: units };
      const s = c.subs[0]!;
      const at = { proration: false, start_timestamp: START, end_timestamp: END };
      return path.endsWith('/orders/') ? { items: [{ id: `o_${c.id}`, status: 'paid', currency: 'usd', invoice_number: `POL-${c.id}`, billing_reason: 'subscription_cycle', discount_amount: 0, items: [
        { id: 'u', label: 'Tokens', amount: cents(s, 'usage'), product_price_id: UUID(100 + planNo(w, s.plan)), ...at },
        ...(s.plan.model.baseFee ? [{ id: 'b', label: 'Fee', amount: cents(s, 'base_fee'), product_price_id: null, ...at }] : []),
      ] }], pagination: { total_count: 1, max_page: 1 } } : undefined;
    },
  },
  metronome: {
    env: { METRONOME_API_TOKEN: 'k' }, subscriptions: false, link: (w, p) => ({ billableMetric: meterId(w, p), product: UUID(w.own ? 200 + planNo(w, p) : 2) }),
    api: (w) => (path, q, body) => {
      const usd = { id: 'c', name: 'USD (cents)' };
      if (path === '/v1/customers') return { data: [{ id: UUID(of(w, q.get('ingest_alias')).n + 10) }], next_page: null };
      if (path.startsWith('/v1/billable-metrics/')) return { data: { id: path.split('/').at(-1), aggregation_type: 'sum', aggregation_key: 'value' } };
      if (path === '/v1/usage') {
        const asked = (JSON.parse(body ?? '{}') as { billable_metrics: { id: string }[] }).billable_metrics[0]!.id;
        return { data: w.customers.map((c) => ({ customer_id: UUID(c.n + 10), billable_metric_id: asked, value: meterId(w, c.subs[0]!.plan) === asked ? c.subs[0]!.units : null })), next_page: null };
      }
      if (path === '/v2/contracts/list') return { data: [], next_page: null };
      const c = w.customers.find((x) => path === `/v1/customers/${UUID(x.n + 10)}/invoices`);
      const s = c?.subs[0];
      return s ? { data: [{ id: `inv_${c.id}`, customer_id: UUID(c.n + 10), status: 'FINALIZED', type: 'USAGE', total: cents(s, 'usage'), credit_type: usd, start_timestamp: START, end_timestamp: END,
        line_items: [{ name: 'Tokens', type: 'usage', product_id: UUID(w.own ? 200 + planNo(w, s.plan) : 2), quantity: s.units, total: cents(s, 'usage'), credit_type: usd }] }], next_page: null } : undefined;
    },
  },
  stripe: {
    env: { STRIPE_SECRET_KEY: 'sk_test_fake' }, subscriptions: false, link: (w, p) => ({ price: `price_u${planNo(w, p)}`, basePrice: `price_b${planNo(w, p)}` }),
    api: (w) => (path, q) => {
      const price = /^\/v1\/prices\/(price_\w+)$/.exec(path);
      if (price) return { id: price[1], currency: 'usd', active: true, recurring: { usage_type: 'metered', meter: w.own ? `mtr_${price[1]!.at(-1)}` : 'mtr_1', interval: 'month' } };
      if (/^\/v1\/billing\/meters\/\w+$/.test(path)) return { id: path.split('/').at(-1), status: 'active', default_aggregation: { formula: 'sum' } };
      const c = of(w, q.get('customer'));
      if (path.endsWith('/event_summaries')) return { data: !w.own || path.includes(`mtr_${planNo(w, c.subs[0]!.plan)}/`) ? [{ id: 's1', aggregated_value: c.subs[0]!.units }] : [], has_more: false };
      if (path === '/v1/balance_transactions') return { data: [], has_more: false };
      if (path === '/v1/invoice_payments') return { data: w.customers.map((x) => ({ id: `inpay_${x.id}`, invoice: `in_${x.id}`, status: 'paid', payment: { type: 'payment_intent', payment_intent: `pi_${x.id}` } })), has_more: false };
      if (path !== '/v1/invoices') return undefined;
      const s = c.subs[0]!;
      const i = planNo(w, s.plan);
      const line = (id: string, p: string, amount: number, quantity: number) => ({ id, amount, quantity, currency: 'usd', period: { start: J, end: F }, pricing: { price_details: { price: p } }, parent: { type: 'subscription_item_details', subscription_item_details: { subscription: `sub_${s.id}`, proration: false } } });
      const data = [line('il_u', `price_u${i}`, cents(s, 'usage'), s.units), ...(s.plan.model.baseFee ? [line('il_b', `price_b${i}`, cents(s, 'base_fee'), 1)] : [])];
      return { data: [{ id: `in_${c.id}`, customer: c.id, currency: 'usd', status: 'paid', created: F, period_start: J, period_end: F, total: data.reduce((t, l) => t + l.amount, 0), lines: { data, has_more: false } }], has_more: false };
    },
  },
};

/** Changes one of the provider's answers. */
type Change = (path: string, q: URLSearchParams, answer: unknown) => unknown;

async function assure(provider: ProviderId, w: World, o: { reversed?: boolean; ledger?: string; invoicesOnly?: boolean; but?: Change } = {}) {
  const { env, api } = WRITERS[provider];
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-right-bill-'));
  const plans = w.plans.map((p) => [p.name, { ...p.model, [provider]: WRITERS[provider].link(w, p) }] as const);
  if (o.reversed) plans.reverse();
  // JSON is YAML too.
  writeFileSync(join(dir, 'kirbege.yml'), JSON.stringify({
    version: 1, meter: { eventName: 'tokens', ...(provider === 'metronome' || provider === 'stripe' ? { profile: provider } : {}) }, plans: Object.fromEntries(plans),
    assure: { ledger: 'ledger.csv', period: '2026-01', plan: plans[0]![0], ...(o.invoicesOnly ? {} : { usage: provider }), invoices: provider, allowLiveRead: true, failOn: 'never' },
  }));
  writeFileSync(join(dir, 'ledger.csv'), o.ledger ?? w.ledger);
  const answer = api(w);
  const fetch = async (url: string, init: { method: string; body?: string }) => {
    const u = new URL(url);
    const given = answer(decodeURIComponent(u.pathname), u.searchParams, init.body);
    const body = o.but ? o.but(decodeURIComponent(u.pathname), u.searchParams, given) : given;
    return body === undefined ? { status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) } : { status: 200, text: async () => JSON.stringify(body) };
  };
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-20T09:00:00Z'), env, fetch, metronomeFetch: fetch, providerFetch: fetch };
  const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json'], io as never);
  if (code !== 0) throw new Error(`assure ended with ${code}: ${err}`);
  return JSON.parse(out) as AssuranceReport;
}

/**
 * Whether only the limit on what may be confirmed holds a finding back (core's proof.ts, `reader` and `pricing`): a reader
 * that never ran for real, and volume pricing. Everything else says that it is certain, and on a right bill that is wrong
 * whatever the limit: lifting it for a provider must not be what shows it.
 */
const LIMIT: readonly string[] = ['reader', 'pricing'];
const certainButForTheLimit = (d: AssuranceReport['discrepancies'][number]) => d.confidence === 'confirmed' || (d.confidence === 'potential' && Boolean(d.notKnown?.length) && d.notKnown!.every((f) => LIMIT.includes(f)));
const untried = (provider: ProviderId) => (RUN_FOR_REAL.includes(provider) ? [] : ['reader']);

const about = (w: World) => JSON.stringify({ plans: w.plans, customers: w.customers.map((c) => [c.id, c.subs.map((s) => `${s.units} on ${s.plan.name}`)]) });

describe.each(Object.keys(WRITERS) as ProviderId[])('a right bill read from %s', (provider) => {
  it('confirms nothing, whatever the plans and whichever is named first', async () => {
    for (let seed = 1; seed <= Number(process.env.SEEDS ?? 40); seed++) {
      const w = world(seed, WRITERS[provider]);
      for (const o of [{}, { reversed: true }, { invoicesOnly: true }, { invoicesOnly: true, reversed: true }]) {
        const r = await assure(provider, w, o);
        const wrong = r.discrepancies.filter(certainButForTheLimit).map((d) => [d.customer, d.title, d.impact.amount]);
        expect(wrong, `seed ${seed}, ${JSON.stringify(o)}: ${about(w)}`).toEqual([]);
      }
    }
  });

  it('nor where each plan is counted and billed under a reference of its own', async () => {
    for (let seed = 1; seed <= Number(process.env.SEEDS ?? 40); seed++) {
      const w = world(seed, { subscriptions: false }, true);
      for (const o of [{}, { reversed: true }, { invoicesOnly: true }]) {
        const r = await assure(provider, w, o);
        const wrong = r.discrepancies.filter(certainButForTheLimit).map((d) => [d.customer, d.title, d.impact.amount]);
        expect(wrong, `seed ${seed}, ${JSON.stringify(o)}: ${about(w)}`).toEqual([]);
      }
    }
  });

  it('and where one plan fits, units the provider never counted are found at their price, and confirmed if everything that takes is known', async () => {
    let priced = 0;
    let open = 0;
    for (let seed = 1; seed <= 24; seed++) {
      // One plan, or several that are told apart by what they are billed under.
      const w = world(seed, { subscriptions: false, ...(seed % 2 ? { plans: 1 } : {}) }, seed % 2 === 0);
      const r = await assure(provider, w, { ledger: `${w.ledger}lost,c0,300,2026-01-20T12:00:00Z\n` });
      const s = w.customers[0]!.subs[0]!;
      // Usage that cost nothing has no line at 3scale, which leaves the plan open.
      if (w.plans.length > 1 && cents(s, 'usage') === 0) continue;
      const worth = cents({ ...s, units: s.units + 300 }, 'usage') - cents(s, 'usage');
      // Another customer on the same meter whose totals agree shows its unit; an invoice that charges for usage, that
      // nothing was taken off it. 3scale does not say either.
      const unit = w.plans.length === 1 || w.customers.slice(1).some((c) => c.subs[0]!.plan === s.plan);
      // Orb does not say how its metric counts, so nothing shows its unit.
      const missing = [...(unit && provider !== 'orb' ? [] : ['unit']), ...(provider === 'threescale' || cents(s, 'usage') === 0 ? ['discount', 'credit'] : [])];
      const limit = [...untried(provider), ...(s.plan.model.usage?.type === 'volume' ? ['pricing'] : [])];
      expect(r.discrepancies.filter((d) => d.confidence !== 'investigate').map((d) => [d.confidence, d.notKnown ?? [], d.customer, d.cause, d.impact.amountMinor]), `seed ${seed}: ${about(w)}`)
        .toEqual([[missing.length || limit.length ? 'potential' : 'confirmed', [...missing, ...limit], 'c0', 'provider_shortfall', worth]]);
      if (worth !== 0) priced++;
      if (missing.length) open++;
    }
    expect(priced).toBeGreaterThan(10);
    if (provider === 'threescale' || provider === 'orb') expect(priced - open).toBeLessThan(1);
    else expect(open).toBeLessThan(8);
  });
});

/**
 * How each provider says what its meter makes of its events, and the word for one that does not add them up. Stripe has no
 * other than the last value. Not here: 3scale, whose metrics only add up.
 */
const KIND: Partial<Record<ProviderId, { where: RegExp; say: (word: string | undefined) => unknown; other: string[] }>> = {
  stripe: { where: /^\/v1\/billing\/meters\/\w+$/, say: (formula) => (formula ? { id: 'mtr_1', default_aggregation: { formula } } : undefined), other: ['last'] },
  metronome: { where: /^\/v1\/billable-metrics\//, say: (w) => ({ data: { id: 'm', ...(w ? { aggregation_type: w } : { sql: 'select 1' }) } }), other: ['max', 'unique', 'latest'] },
  lago: { where: /\/billable_metrics\//, say: (w) => (w ? { billable_metric: { code: 'tokens', aggregation_type: w, recurring: false } } : undefined), other: ['max_agg', 'unique_count_agg', 'weighted_sum_agg', 'latest_agg'] },
  openmeter: { where: /\/meters\/[^/]+$/, say: (aggregation) => ({ aggregation }), other: ['MAX', 'UNIQUE_COUNT'] },
  polar: { where: /\/meters\/[^/]+$/, say: (func) => ({ aggregation: { func } }), other: ['max'] },
  chargebee: { where: /\/items\/metered$/, say: (usage_calculation) => ({ item: { id: 'metered', metered: true, usage_calculation } }), other: ['max_usage', 'last_usage'] },
};
interface OrbUsage { data: { usage: { quantity: number }[] }[] }
/** Orb says nothing, and its days show it: each as large as the whole, or all usage on one. */
const orbDays = (how: 'other' | 'unsaid'): Change => (path, q, given) => {
  if (!path.endsWith('/usage') || q.get('granularity') !== 'day') return given;
  return { data: (given as OrbUsage).data.map((s) => { const whole = s.usage.reduce((t, u) => t + u.quantity, 0); return { ...s, usage: s.usage.map((u, i) => ({ ...u, quantity: how === 'other' || i === 0 ? whole : 0 })) }; }) };
};

describe('units the records have and the count has not, by how the meter counts (2026-12-17 review)', () => {
  // One plan of 0.10 a unit. c0 used 300 more than was counted and billed; c1's and c2's totals agree.
  const w: World = (() => {
    const plan: Plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } };
    const customers = [1, 2, 3].map((n): Customer => ({ id: `c${n - 1}`, n, subs: [{ id: n * 10, plan, units: 700 }] }));
    return { plans: [plan], customers, own: false, ledger: `id,customer,quantity,timestamp\ne1,c0,700,2026-01-10T12:00:00Z\ne2,c0,300,2026-01-11T12:00:00Z\ne3,c1,700,2026-01-10T12:00:00Z\ne4,c2,700,2026-01-10T12:00:00Z\n` };
  })();
  const found = async (provider: ProviderId, but?: Change, invoicesOnly = false) => {
    const r = await assure(provider, w, { invoicesOnly, ...(but ? { but } : {}) });
    return { r, of: r.discrepancies.filter((d) => d.customer === 'c0' && d.confidence !== 'investigate').map((d) => [d.confidence, d.impact.amountMinor, d.notKnown?.filter((f) => f !== 'discount' && f !== 'credit')]) };
  };
  const said = (provider: ProviderId, word: string | undefined): Change => (path, _q, given) => (KIND[provider]!.where.test(path) ? KIND[provider]!.say(word) : given);

  it.each([...Object.keys(KIND), 'orb'] as ProviderId[])('%s: a largest, a last or a unique value is not a smaller sum, with the count read or the invoices alone', async (provider) => {
    for (const other of provider === 'orb' ? [orbDays('other')] : KIND[provider]!.other.map((word) => said(provider, word))) {
      for (const invoicesOnly of [false, true]) {
        const { r, of } = await found(provider, other, invoicesOnly);
        expect(of.filter(([, , lacks]) => (lacks as string[] | undefined ?? []).every((f) => LIMIT.includes(f))), String(invoicesOnly)).toEqual([]);
        if (!invoicesOnly) expect(of).toEqual([]);
        // Polar's orders say no quantity: their amount is all there is to compare.
        expect(r.warnings.filter((x) => x.includes('the two numbers are not of one thing')).length, String(invoicesOnly)).toBe(invoicesOnly && provider === 'polar' ? 0 : 1);
      }
    }
  });

  it.each([...Object.keys(KIND), 'orb'] as ProviderId[])('%s: where nothing says how it counts, the difference is potential', async (provider) => {
    for (const invoicesOnly of provider === 'polar' ? [false] : [false, true]) expect((await found(provider, provider === 'orb' ? orbDays('unsaid') : said(provider, undefined), invoicesOnly)).of, String(invoicesOnly)).toEqual([['potential', 3000, ['unit', ...untried(provider)]]]);
  });

  it('lago: a metric that carries its units over counts more than the period\'s events', async () => {
    const carried: Change = (path, _q, given) => (path.includes('/billable_metrics/') ? { billable_metric: { code: 'tokens', aggregation_type: 'sum_agg', recurring: true } } : given);
    const { r, of } = await found('lago', carried);
    expect([of, r.warnings.filter((x) => x.includes('carries its units over from one period to the next')).length]).toEqual([[], 1]);
    expect((await found('lago', carried, true)).of).toEqual([['potential', 3000, ['unit']]]);
  });

  it('stripe: a price billed from no meter shows nothing of how its quantity came about', async () => {
    const noMeter: Change = (path, _q, given) => (path.startsWith('/v1/prices/') ? { ...(given as object), recurring: { usage_type: 'metered', interval: 'month' } } : given);
    expect((await found('stripe', noMeter, true)).of).toEqual([['potential', 3000, ['unit']]]);
  });

  it.each(Object.keys(KIND) as ProviderId[])('%s: a sum is compared, and confirmed where the reader has run for real', async (provider) => {
    const sure = RUN_FOR_REAL.includes(provider) ? ['confirmed', 3000, undefined] : ['potential', 3000, ['reader']];
    for (const invoicesOnly of provider === 'polar' ? [false] : [false, true]) expect((await found(provider, undefined, invoicesOnly)).of, String(invoicesOnly)).toEqual([sure]);
  });

  it('orb: days that add up are no proof of a sum: a count of events, or of jobs each done on one day, adds up too', async () => {
    for (const invoicesOnly of [false, true]) expect((await found('orb', undefined, invoicesOnly)).of, String(invoicesOnly)).toEqual([['potential', 3000, ['unit', 'reader']]]);
  });
});
