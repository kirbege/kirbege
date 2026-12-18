import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

/**
 * `kirbege assure --usage-from/--invoices-from` through each provider's reader, against fakes in the provider's
 * own response shapes. The same four customers, at 0.01 USD a unit, every time:
 *   acme  1,000 used and counted, 800 invoiced          (invoice short)
 *   bolt    500 used, the provider counted only 400     (lost before the provider counted it)
 *   dune    300 used and counted, no usage line at all  (an invoice with only the base fee)
 *   echo    200 used, counted and invoiced right        (the control)
 */
const LEDGER = ['id,customer,quantity,timestamp', 'a1,acme,1000,2026-01-10T00:00:00Z', 'b1,bolt,500,2026-01-11T00:00:00Z', 'd1,dune,300,2026-01-12T00:00:00Z', 'e1,echo,200,2026-01-13T00:00:00Z'].join('\n') + '\n';
const COUNTED: Record<string, number> = { acme: 1000, bolt: 400, dune: 300, echo: 200 };
const INVOICED: Record<string, number | null> = { acme: 800, bolt: 400, dune: null, echo: 200 };
const JAN_START = 1767225600; // 2026-01-01T00:00:00Z
const JAN_END = 1769904000; // 2026-02-01T00:00:00Z

type Routes = Record<string, (q: URLSearchParams, m: RegExpExecArray) => unknown>;

/** A fake API: routes by path (regular expressions), records every request, refuses anything but GET. */
function fakeApi(routes: Routes) {
  const calls: { method: string; path: string; query: URLSearchParams }[] = [];
  const fetch = async (url: string, init: { method: string }) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, query: u.searchParams });
    if (init.method !== 'GET') throw new Error(`non-GET request: ${init.method}`);
    for (const [r, f] of Object.entries(routes)) {
      const m = new RegExp(`^${r}$`).exec(u.pathname);
      if (m) return { status: 200, text: async () => JSON.stringify(f(u.searchParams, m)) };
    }
    return { status: 404, text: async () => JSON.stringify({ error: 'Not Found' }) };
  };
  return { fetch, calls };
}

function setup(config: string, ledger = LEDGER) {
  const d = mkdtempSync(join(tmpdir(), 'kirbege-generic-'));
  writeFileSync(join(d, 'kirbege.yml'), config);
  writeFileSync(join(d, 'ledger.csv'), ledger);
  return join(d, 'kirbege.yml');
}

async function assure(config: string, env: Record<string, string>, api: ReturnType<typeof fakeApi>, extra: string[] = []) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-20T09:00:00Z'), providerFetch: api.fetch, env };
  const code = await main(['assure', '-c', config, '--json', ...extra], io as never);
  return { code, err, report: out ? (JSON.parse(out) as AssuranceReport) : undefined };
}

const findings = (r: AssuranceReport | undefined) => r!.discrepancies.map((x) => [x.customer, x.category, x.confidence, x.impact.amount]);

/**
 * Every provider must find the same three planted faults, and nothing for echo. None of these readers has run against a
 * real account, so none is confirmed; acme's and bolt's lack nothing else.
 */
const PLANTED = [
  ['acme', 'invoice_quantity', 'potential', '2.00'],
  ['bolt', 'missing_usage', 'potential', '1.00'],
  // Their invoice has no usage line: whether they were billed for that time (not every reader sees it), or had a discount, shows nowhere.
  ['dune', 'invoice_quantity', 'potential', '3.00'],
];

const LACKS = { acme: ['reader'], bolt: ['reader'] };
const lacks = (r: AssuranceReport | undefined) => Object.fromEntries(r!.discrepancies.map((x) => [x.customer, x.notKnown]));

const plan = (link: string) => `version: 1
meter: { eventName: tokens, unit: tokens }
plans:
  pro:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.01" }
    ${link}
`;

describe('assure with Orb', () => {
  const api = fakeApi({
    '/v1/subscriptions': (q) => ({ data: [{ id: `sub_${q.get('external_customer_id[]')}`, status: 'active' }], pagination_metadata: { has_more: false, next_cursor: null } }),
    '/v1/subscriptions/sub_([a-z]+)/usage': (_q, m) => ({ data: [{ billable_metric: { id: 'bm_tokens', name: 'Tokens' }, view_mode: 'periodic', usage: [
      { quantity: COUNTED[m[1]!]! - 1, timeframe_start: '2026-01-10T00:00:00+00:00', timeframe_end: '2026-01-11T00:00:00+00:00' },
      { quantity: 1, timeframe_start: '2026-01-11T00:00:00+00:00', timeframe_end: '2026-01-12T00:00:00+00:00' },
    ] }] }),
    '/v1/invoices': (q) => {
      const c = q.get('external_customer_id')!;
      const line = (id: string, type: 'usage_price' | 'fixed_price', qty: number) => ({
        id, name: id, quantity: qty, subtotal: (qty / 100).toFixed(2), amount: (qty / 100).toFixed(2), adjusted_subtotal: '0', grouping: null, adjustments: [],
        start_date: '2026-01-01T00:00:00+00:00', end_date: '2026-02-01T00:00:00+00:00',
        price: { id: `p_${id}`, price_type: type, billable_metric: type === 'usage_price' ? { id: 'bm_tokens' } : null },
      });
      const lines = [line(`${c}_base`, 'fixed_price', 1), ...(INVOICED[c] === null ? [] : [line(`${c}_usage`, 'usage_price', INVOICED[c]!)])];
      return { data: [{ id: `inv_${c}`, invoice_number: `ORB-${c}`, currency: 'USD', status: 'issued', invoice_source: 'subscription', line_items: lines }], pagination_metadata: { has_more: false, next_cursor: null } };
    },
  });

  it('finds the planted faults and leaves the control alone', async () => {
    const cfg = setup(`${plan('orb: { billableMetric: bm_tokens }')}assure: { ledger: ledger.csv, period: 2026-01, usage: orb, invoices: orb, allowLiveRead: true, failOn: potential }\n`);
    const r = await assure(cfg, { ORB_API_KEY: 'orb_key' }, api);
    expect(r.err).toContain('Reading Orb data, read-only.');
    expect(r.code).toBe(1);
    expect(findings(r.report)).toEqual(PLANTED);
    expect(lacks(r.report)).toMatchObject({ acme: ['reader'], bolt: ['unit', 'reader'] }); // Orb does not say how its metric counts
    expect(r.report!.sources.billed).toContain('Orb bm_tokens');
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

describe('failOn: confirmed on a run that can confirm nothing', () => {
  const ends = async (assureLine: string, o: { plans?: string; env?: Record<string, string>; api?: ReturnType<typeof fakeApi>; ledger?: string } = {}) => {
    const cfg = setup(`${o.plans ?? plan('')}assure: { ledger: ledger.csv, period: 2026-01, ${assureLine} }\n`, o.ledger);
    writeFileSync(join(dirname(cfg), 'counts.csv'), 'customer,quantity\nacme,10\n');
    const r = await assure(cfg, o.env ?? {}, o.api ?? fakeApi({}));
    return { code: r.code, said: r.report!.warnings.filter((w) => w.startsWith('failOn is "confirmed"')) };
  };
  const volume = (more = '') => `version: 1\nmeter: { eventName: tokens }\nplans:\n  big: { currency: usd, usage: { type: volume, tiers: [{ upTo: 10, unitPrice: "0.02" }, { upTo: inf, unitPrice: "0.01" }] } }\n${more}`;
  it('says that it will end with 0 whatever it finds, and why', async () => {
    const nothing = fakeApi({ '/api/v2/.*': () => ({ list: [] }) });
    const cb = await ends('invoices: chargebee, failOn: confirmed', { plans: plan('chargebee: { itemPrice: tokens-USD }'), env: { CHARGEBEE_API_KEY: 'k', CHARGEBEE_SITE: 'acme-test' }, api: nothing });
    expect(cb).toEqual({ code: 0, said: ['failOn is "confirmed", and nothing in this run is ever confirmed: Kirbege\'s Chargebee reader is written from Chargebee\'s documentation and has not run against a real account. It ends with 0 whatever it finds. Set failOn: potential to be told.'] });
    const split = await ends('failOn: confirmed', { plans: `${volume()}dimension: { key: model, plans: { large: big } }\n`, ledger: 'id,customer,quantity,timestamp,model\n1,acme,5,2026-01-10T00:00:00Z,large\n' });
    expect(split.said).toEqual(['failOn is "confirmed", and nothing in this run is ever confirmed: the run is split by model. It ends with 0 whatever it finds. Set failOn: potential to be told.']);
    const byVolume = await ends('usage: { file: counts.csv }, failOn: confirmed', { plans: volume() });
    expect(byVolume.said).toEqual(['failOn is "confirmed", and nothing about a customer priced by volume is ever confirmed (plan big). It ends with 0 if that is all it finds. Set failOn: potential to be told.']);
  });
  it('says nothing where it can fail, or is set to fail on less', async () => {
    expect((await ends('usage: { file: counts.csv }, failOn: confirmed')).said).toEqual([]);
    expect((await ends('usage: { file: counts.csv }, failOn: potential', { plans: volume() })).said).toEqual([]);
  });
});

describe('assure with OpenMeter', () => {
  const api = fakeApi({
    '/api/v1/meters/tokens': () => ({ slug: 'tokens', aggregation: 'SUM' }),
    '/api/v1/meters/tokens/query': (q) => ({ data: q.getAll('subject').map((s) => ({ value: COUNTED[s], windowStart: '2026-01-10T00:00:00Z', windowEnd: '2026-01-11T00:00:00Z', subject: s, groupBy: {} })) }),
    '/api/v1/customers': (q) => ({ items: [{ id: `cust_${q.get('key')}`, key: q.get('key') }] }),
    '/api/v1/billing/invoices': (q) => {
      const c = q.get('customers')!.replace('cust_', '');
      const period = { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' };
      const lines = [
        { id: `${c}_base`, name: 'Pro', type: 'flat_fee', totals: { amount: '0.01' }, period },
        ...(INVOICED[c] === null ? [] : [{ id: `${c}_usage`, name: 'Tokens', type: 'usage_based', featureKey: 'tokens', meteredQuantity: String(INVOICED[c]), quantity: String(INVOICED[c]), totals: { amount: (INVOICED[c]! / 100).toFixed(2) }, period }]),
      ];
      return { totalCount: 1, page: 1, pageSize: 100, items: [{ id: `inv_${c}`, number: `OM-${c}`, currency: 'USD', status: 'issued', lines }] };
    },
  });

  it('finds the planted faults and leaves the control alone', async () => {
    const cfg = setup(`${plan('openmeter: { meter: tokens }')}assure: { ledger: ledger.csv, period: 2026-01, usage: openmeter, invoices: openmeter, allowLiveRead: true, failOn: potential }\n`);
    const r = await assure(cfg, { OPENMETER_API_KEY: 'om_key' }, api);
    expect(r.err).toContain('Reading OpenMeter data, read-only.');
    expect(r.code).toBe(1);
    expect(findings(r.report)).toEqual(PLANTED);
    expect(lacks(r.report)).toMatchObject(LACKS);
    expect(r.report!.discrepancies.find((x) => x.customer === 'dune')!.notKnown).toEqual(['subscribed', 'discount', 'credit', 'reader']);
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

describe('assure with Chargebee', () => {
  const api = fakeApi({
    '/api/v2/subscriptions': (q) => ({ list: [{ subscription: { id: `sub_${q.get('customer_id[is]')}`, status: 'active' } }] }),
    '/api/v2/item_prices/tokens-USD': () => ({ item_price: { item_id: 'tokens' } }),
    '/api/v2/items/tokens': () => ({ item: { metered: true, usage_calculation: 'sum_of_usages' } }),
    '/api/v2/usages': (q) => ({ list: [{ usage: { quantity: String(COUNTED[q.get('subscription_id[is]')!.replace('sub_', '')]), item_price_id: 'tokens-USD' } }] }),
    '/api/v2/invoices': (q) => {
      const c = q.get('customer_id[is]')!;
      const line_items = [
        { id: `${c}_base`, date_from: JAN_START, date_to: JAN_END - 1, quantity: 1, amount: 1, entity_type: 'plan_item_price', entity_id: 'pro-USD-monthly' },
        ...(INVOICED[c] === null ? [] : [{ id: `${c}_usage`, date_from: JAN_START, date_to: JAN_END - 1, quantity_in_decimal: String(INVOICED[c]), amount: INVOICED[c], metered: true, entity_type: 'addon_item_price', entity_id: 'tokens-USD' }]),
      ];
      return { list: [{ invoice: { id: `cb_${c}`, status: 'paid', currency_code: 'USD', line_items } }] };
    },
  });

  it('finds the planted faults and leaves the control alone', async () => {
    const cfg = setup(`${plan('chargebee: { itemPrice: tokens-USD }')}assure: { ledger: ledger.csv, period: 2026-01, usage: chargebee, invoices: chargebee, failOn: potential }\n`);
    const r = await assure(cfg, { CHARGEBEE_API_KEY: 'cb_key', CHARGEBEE_SITE: 'acme-test' }, api);
    expect(r.err).toContain('Reading Chargebee data (test data), read-only.');
    expect(r.code).toBe(1);
    expect(findings(r.report)).toEqual(PLANTED);
    expect(lacks(r.report)).toMatchObject(LACKS);
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

describe('assure with Polar', () => {
  // Polar order items carry amounts, not quantities: the invoice side is compared by money.
  const quantities = (meterCounts: Record<string, number>) => (q: URLSearchParams) => ({ total: 0, quantities: [{ timestamp: '2026-01-10T00:00:00Z', quantity: meterCounts[q.get('external_customer_id')!] ?? 0 }] });
  const orders = (items: (c: string) => unknown[]) => (q: URLSearchParams) => {
    const c = q.get('external_customer_id')!;
    return { pagination: { total_count: 1, max_page: 1 }, items: [{ id: `o_${c}`, status: 'paid', product_id: 'prod_1', currency: 'usd', invoice_number: `POL-${c}`, billing_reason: 'subscription_cycle', discount_amount: 0, subtotal_amount: 0, items: items(c) }] };
  };
  const item = (id: string, amount: number, price: string) => ({ id, label: id, amount, proration: false, product_price_id: price, start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-02-01T00:00:00Z' });
  const env = { POLAR_ACCESS_TOKEN: 'polar_oat', POLAR_API_URL: 'https://sandbox-api.polar.sh' };

  it('finds the planted faults and leaves the control alone', async () => {
    const api = fakeApi({
      '/v1/meters/m1': () => ({ id: 'm1', aggregation: { func: 'sum', property: 'tokens' } }),
      '/v1/meters/m1/quantities': quantities(COUNTED),
      // The base price is a fixed one: an order with nothing else on it does not bill usage.
      '/v1/products/prod_1': () => ({ id: 'prod_1', prices: [{ id: 'price_base', amount_type: 'fixed' }, { id: 'price_metered', amount_type: 'metered_unit', meter_id: 'm1' }] }),
      '/v1/orders/': orders((c) => [item(`${c}_base`, 1, 'price_base'), ...(INVOICED[c] === null ? [] : [item(`${c}_usage`, INVOICED[c]!, 'price_metered')])]),
    });
    const cfg = setup(`${plan('polar: { meter: m1, price: price_metered }')}assure: { ledger: ledger.csv, period: 2026-01, usage: polar, invoices: polar, failOn: potential }\n`);
    const r = await assure(cfg, env, api);
    expect(r.err).toContain('Reading Polar data (test data), read-only.');
    expect(r.code).toBe(1);
    // With no invoice quantities, a short usage charge is a pricing difference, priced at what Polar counted.
    expect(findings(r.report)).toEqual([
      ['acme', 'pricing', 'potential', '2.00'],
      ['bolt', 'missing_usage', 'potential', '1.00'],
      ['dune', 'invoice_quantity', 'potential', '3.00'],
    ]);
    expect(lacks(r.report)).toMatchObject(LACKS);
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  // Pricing by model with Polar: one meter and one metered price per model, each read on its own.
  const DIM_LEDGER = ['id,customer,quantity,timestamp,model', 'a1,acme,1000,2026-01-10T00:00:00Z,small', 'a2,acme,100,2026-01-11T00:00:00Z,large'].join('\n') + '\n';
  const dimConfig = (largeMeter: string) => `version: 1
meter: { eventName: tokens, unit: tokens }
plans:
  small: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" }, polar: { meter: m_small, price: price_small } }
  large: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, polar: { meter: ${largeMeter}, price: price_large } }
dimension: { key: model, plans: { small: small, large: large } }
assure: { ledger: ledger.csv, period: 2026-01, usage: polar, invoices: polar, failOn: confirmed }
`;

  it('with a dimension, reads each value\'s own meter: no finding when every count matches', async () => {
    const counts: Record<string, number> = { small: 1000, large: 100 };
    const api = fakeApi({
      '/v1/meters/m_(?:small|large)': () => ({ id: 'm', aggregation: { func: 'sum', property: 'tokens' } }),
      '/v1/meters/m_(small|large)/quantities': (q, m) => ({ total: 0, quantities: [{ timestamp: '2026-01-10T00:00:00Z', quantity: q.get('external_customer_id') === 'acme' ? counts[m[1]!] : 0 }] }),
      // Polar bills what it counted: 1,000 small at 1¢ and the large count at 10¢.
      '/v1/orders/': orders(() => [item('small', 1000, 'price_small'), item('large', counts.large! * 10, 'price_large')]),
    });
    const r = await assure(setup(dimConfig('m_large'), DIM_LEDGER), env, api);
    expect(r.code).toBe(0);
    expect(findings(r.report)).toEqual([]);
    expect(r.report!.sources.billed).toBe('Polar m_small, m_large, one per model');

    // A planted loss on one value is found on that value only.
    counts.large = 60;
    const lost = await assure(setup(dimConfig('m_large'), DIM_LEDGER), env, api);
    // Each model has a meter of its own: that the small one agrees says nothing of the unit the large one counts in.
    expect(findings(lost.report)).toEqual([['acme', 'missing_usage', 'potential', '4.00']]);
    expect(lost.report!.discrepancies[0]!.notKnown).toEqual(['unit', 'reader', 'pricing']);
    expect(lost.report!.discrepancies[0]!.dimension).toEqual({ key: 'model', value: 'large' });
  });

  it('with a dimension and one meter for every value, refuses: Polar cannot group usage by a key', async () => {
    const api = fakeApi({});
    const r = await assure(setup(dimConfig('m_small'), DIM_LEDGER), env, api);
    expect(r.code).toBe(2);
    expect(r.err).toContain('Polar usage cannot be grouped by model: give each plan in dimension.plans its own polar: { meter: <id>, price: <id> }');
    expect(api.calls).toEqual([]);
  });
});
