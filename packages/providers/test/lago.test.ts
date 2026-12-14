import { describe, expect, it } from 'vitest';
import { fetchLagoInvoices, fetchLagoUsage, lagoClient } from '../src/index.js';
import { fakeApi } from './fake.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const KEY = 'secret_key_123';
const charge = (code: string, units: string, amount: number) => ({ units, total_aggregated_units: units, events_count: 3, amount_cents: amount, amount_currency: 'USD', charge: { lago_id: 'c1', code, charge_model: 'standard' }, billable_metric: { lago_id: 'bm1', name: code, code, aggregation_type: 'sum_agg' }, filters: [], grouped_usage: [] });
const usagePeriod = (from: string, to: string, units: string) => ({ from_datetime: from, to_datetime: to, issuing_date: to.slice(0, 10), lago_invoice_id: null, currency: 'USD', amount_cents: 0, taxes_amount_cents: 0, total_amount_cents: 0, charges_usage: [charge('api_calls', units, 0), charge('storage', '99', 0)] });
const meta = { current_page: 1, next_page: null, prev_page: null, total_pages: 1, total_count: 1 };

const api = fakeApi({
  '/subscriptions': (q) => ({
    subscriptions: q.get('external_customer_id') === 'acme' ? [{ external_id: 'sub_acme', status: 'active', plan_code: 'startup' }]
      : q.get('external_customer_id') === 'bolt' ? [{ external_id: 'sub_bolt', status: 'active', plan_code: 'startup' }] : [],
    meta,
  }),
  '/customers/acme/past_usage': () => ({ usage_periods: [usagePeriod('2026-01-01T00:00:00Z', '2026-01-31T23:59:59Z', '0.12e4'), usagePeriod('2025-12-01T00:00:00Z', '2025-12-31T23:59:59Z', '5')], meta }),
  // Anniversary billing: a period from the 15th only partly overlaps January.
  '/customers/bolt/past_usage': () => ({ usage_periods: [usagePeriod('2026-01-15T00:00:00Z', '2026-02-14T23:59:59Z', '700')], meta }),
  '/invoices': (q) => ({ invoices: q.get('external_customer_id') === 'acme' ? [{ lago_id: 'inv_feb', status: 'finalized', invoice_type: 'subscription' }, { lago_id: 'inv_draft', status: 'draft', invoice_type: 'subscription' }] : [], meta }),
  '/invoices/inv_feb': () => ({ invoice: {
    lago_id: 'inv_feb', number: 'LAG-0002', issuing_date: '2026-02-01', currency: 'USD', status: 'finalized', invoice_type: 'subscription',
    coupons_amount_cents: 500, credit_notes_amount_cents: 0, taxes_amount_cents: 0, total_amount_cents: 0,
    fees: [
      // As Lago's FeeSerializer writes them: DateTime#iso8601 dates and BigDecimal units.
      { lago_id: 'fee_usage', amount_cents: 2400, units: '1200.0', from_date: '2026-01-01T00:00:00+00:00', to_date: '2026-01-31T23:59:59+00:00', invoiceable: true, item: { type: 'charge', code: 'api_calls', name: 'API calls' } },
      { lago_id: 'fee_min', amount_cents: 600, units: '1', from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z', invoiceable: true, item: { type: 'commitment', code: 'minimum_commitment', name: 'Minimum commitment' } },
      // February's subscription fee, billed in advance on the same invoice: not January's.
      { lago_id: 'fee_sub', amount_cents: 4900, units: '1', from_date: '2026-02-01T00:00:00Z', to_date: '2026-02-28T23:59:59Z', invoiceable: true, item: { type: 'subscription', code: 'startup', name: 'Startup' } },
    ],
  } }),
  '/invoices/inv_draft': () => ({ invoice: { lago_id: 'inv_draft', number: 'LAG-0003', issuing_date: '2026-02-02', currency: 'USD', status: 'draft', invoice_type: 'subscription', coupons_amount_cents: 0, credit_notes_amount_cents: 0, taxes_amount_cents: 0, total_amount_cents: 0,
    fees: [{ lago_id: 'f', amount_cents: 1, units: '1', from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z', item: { type: 'charge', code: 'api_calls', name: 'API calls' } }] } }),
}, KEY);
const client = () => lagoClient(KEY, { fetch: api.fetch, allowLiveRead: true, baseUrl: 'http://localhost:3000/api/v1' });

describe('Lago reader', () => {
  it('sums the billable metric over billing periods inside the period, and says when a period only partly overlaps', async () => {
    const r = await fetchLagoUsage(client(), 'api_calls', ['acme', 'bolt', 'nobody'], JAN, { now: new Date('2026-03-10T00:00:00Z') });
    // A period that does not line up, and a customer with no subscription, are unknown: never read as zero.
    expect(r.totals).toEqual({ acme: '1200' });
    expect(r.unread).toEqual({ bolt: 'Lago\'s billing period does not line up with this run\'s period', nobody: 'no Lago subscription' });
    expect(r.warnings.join('\n')).toContain('Lago bills bolt (subscription sub_bolt) for 2026-01-15T00:00:00Z – 2026-02-14T23:59:59Z, which only partly overlaps');
    expect(r.warnings.join('\n')).toContain('nobody has no Lago subscription');
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
    expect(api.calls.find((c) => c.path.endsWith('/past_usage'))!.query.get('billable_metric_code')).toBe('api_calls');
  });

  it('takes the period\'s fees from the invoice that carries them, by their own dates', async () => {
    const r = await fetchLagoInvoices(client(), ['acme'], JAN, [{ plan: 'startup', billableMetric: 'api_calls' }]);
    expect(r.invoices).toHaveLength(1);
    expect(r.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([
      ['usage', '1200', 2400], ['minimum', undefined, 600], ['discount', undefined, -500],
    ]);
    expect(r.invoices[0]!.lines[0]!.period).toEqual({ start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' });
    expect(r.customerPlans).toEqual({ acme: 'startup' });
    expect(r.warnings).toEqual(['Lago invoice LAG-0003 for acme is still draft; it is not compared until it is finalized.']);
  });

  it('needs consent, refuses plain http off this machine, and never shows the key', async () => {
    expect(() => lagoClient(KEY, { fetch: api.fetch })).toThrow(/explicit consent/);
    expect(() => lagoClient(KEY, { allowLiveRead: true, baseUrl: 'http://lago.example.com/api/v1' })).toThrow(/must use https/);
    const failing = lagoClient(KEY, { allowLiveRead: true, fetch: async () => { throw new Error(`connect failed for ${KEY}`); } });
    await expect(fetchLagoUsage(failing, 'api_calls', ['acme'], JAN)).rejects.toThrow(/\[REDACTED\]/);
  });
});

describe('Lago reader: which usage it read', () => {
  // Shaped like a real Lago v1.57.0 response (captured 2026-12-01): units "1000.0", end …T23:59:59Z.
  const DEC = { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z' };
  const live = fakeApi({
    '/subscriptions': () => ({ subscriptions: [{ external_id: 'cora', status: 'active', plan_code: 'tokens' }], meta }),
    '/customers/cora/past_usage': () => ({ usage_periods: [], meta }),
    '/customers/cora/current_usage': () => ({ customer_usage: { ...usagePeriod('2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z', '1000.0'), charges_usage: [charge('litellm_tokens', '1000.0', 100)] } }),
  }, KEY);

  it('says when it read the open period live, not invoiced periods', async () => {
    const c = lagoClient(KEY, { fetch: live.fetch, allowLiveRead: true, baseUrl: 'http://localhost:3300/api/v1' });
    const r = await fetchLagoUsage(c, 'litellm_tokens', ['cora'], DEC, { now: new Date('2026-12-01T15:00:00Z') });
    expect(r.totals).toEqual({ cora: '1000' });
    expect(r.note).toBe('the open period as Lago counts it now');
  });

  it('says when it read closed periods, as Lago invoiced them', async () => {
    const r = await fetchLagoUsage(client(), 'api_calls', ['acme'], JAN, { now: new Date('2026-03-10T00:00:00Z') });
    expect(r.note).toBe('closed periods as Lago invoiced them');
  });
});
