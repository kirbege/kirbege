/** A fake Stripe catalog (prices and meters) shaped like Stripe's API objects, for the drift and import tests. */
import type { FetchLike } from '../src/index.js';

export const KEY = 'sk_test_51FakeKeyForUnitTestsOnly000000000000000000000000000000';

export const meter = (over: Record<string, unknown> = {}) => ({
  id: 'mtr_1', object: 'billing.meter', event_name: 'api_requests', status: 'active', livemode: false,
  default_aggregation: { formula: 'sum' }, customer_mapping: { event_payload_key: 'stripe_customer_id', type: 'by_id' },
  value_settings: { event_payload_key: 'value' }, ...over,
});
export const metered = (over: Record<string, unknown> = {}) => ({
  id: 'price_usage', object: 'price', active: true, currency: 'usd', type: 'recurring', livemode: false, lookup_key: 'api_usage',
  billing_scheme: 'per_unit', tiers_mode: null, tiers: null, unit_amount_decimal: '1', transform_quantity: null,
  recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' }, ...over,
});

export function fakeCatalog(prices: Record<string, unknown>[], meters: Record<string, unknown>[] = [meter()]) {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}${u.search}`);
    const ok = (b: unknown) => ({ status: 200, text: async () => JSON.stringify(b) });
    const missing = () => ({ status: 404, text: async () => JSON.stringify({ error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such object' } }) });
    const parts = u.pathname.split('/');
    if (u.pathname === '/v1/prices') {
      const key = u.searchParams.get('lookup_keys[0]');
      return ok({ object: 'list', data: prices.filter((p) => p.lookup_key === key) });
    }
    if (u.pathname.startsWith('/v1/prices/')) return prices.find((p) => p.id === parts[3]) ? ok(prices.find((p) => p.id === parts[3])) : missing();
    if (u.pathname.startsWith('/v1/billing/meters/')) return meters.find((m) => m.id === parts[4]) ? ok(meters.find((m) => m.id === parts[4])) : missing();
    return missing();
  };
  return { fetch, calls };
}

