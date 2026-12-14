import { describe, expect, it } from 'vitest';
import { fetchThreescaleInvoices, fetchThreescaleUsage, threescaleClient } from '../src/index.js';
import { fake3scale } from './fake3scale.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const ADMIN = 'https://acme-admin.3scale.net';

describe('3scale reader', () => {
  const api = fake3scale({
    '/admin/api/accounts/7/applications.json': () => ({ applications: [
      { application: { id: 101, state: 'live', plan_name: 'Pro', service_id: 1, account_id: 7 } },
      { application: { id: 102, state: 'suspended', plan_name: 'Pro', service_id: 1, account_id: 7 } },
    ] }),
    '/stats/applications/101/usage.json': () => ({ metric: { id: 5, system_name: 'hits' }, period: { granularity: 'day' }, total: 120000, values: [] }),
    '/stats/applications/102/usage.json': () => ({ metric: { id: 5, system_name: 'hits' }, total: 500, values: [] }),
    '/admin/api/services.json': () => ({ services: [{ service: { id: 1, system_name: 'api' } }] }),
    '/admin/api/services/1/metrics.json': () => ({ metrics: [{ metric: { id: 5, system_name: 'hits' } }, { metric: { id: 6, system_name: 'storage' } }] }),
    '/api/accounts/7/invoices.json': (q) => ({ invoices: q.get('page') === '1' ? [
      { invoice: { id: 900, friendly_id: '2026-01-00000001', state: 'paid', currency: 'EUR', period: '2026-01' } },
      { invoice: { id: 901, friendly_id: '2026-01-00000002', state: 'cancelled', currency: 'EUR' } },
      { invoice: { id: 902, friendly_id: '2026-01-00000003', state: 'open', currency: 'EUR' } },
    ] : [] }),
    '/api/invoices/900/line_items.json': () => ({ line_items: [
      { line_item: { id: 1, name: 'Fixed fee', type: 'LineItem::PlanCost', cost: 49, quantity: null, contract_id: 101 } },
      { line_item: { id: 2, name: 'Hits', type: 'LineItem::VariableCost', cost: 10.1, quantity: 120000, metric_id: 5, contract_id: 101 } },
      { line_item: { id: 3, name: 'Storage', type: 'LineItem::VariableCost', cost: 0.125, quantity: 4, metric_id: 6, contract_id: 101 } },
    ] }),
  });
  const client = () => threescaleClient('tok_3scale', ADMIN, { fetch: api.fetch, allowLiveRead: true });

  it('needs consent and an admin portal, because 3scale has no test mode', () => {
    expect(() => threescaleClient('tok_3scale', ADMIN)).toThrow(/explicit consent/);
    expect(() => threescaleClient('tok_3scale', undefined, { allowLiveRead: true })).toThrow(/THREESCALE_ADMIN_URL/);
    expect(client().mode).toBe('live');
  });

  it('sums usage across an account\'s applications and flags usage on one that is not live', async () => {
    const r = await fetchThreescaleUsage(client(), 'hits', ['7'], JAN);
    expect(r.totals).toEqual({ 7: '120500' });
    expect(r.warnings.join(' ')).toContain('application 102 of account 7 is suspended but has usage');
    const stats = api.calls.find((c) => c.path === '/stats/applications/101/usage.json')!;
    expect(Object.fromEntries(stats.query)).toMatchObject({ metric_name: 'hits', since: '2026-01-01', until: '2026-01-31 23:59:59', granularity: 'day', timezone: 'UTC' });
  });

  it('reads variable-cost lines as usage, exactly, and skips invoices not yet issued', async () => {
    const r = await fetchThreescaleInvoices(client(), ['7'], JAN, [{ plan: 'pro', metric: 'hits' }]);
    expect(r.invoices).toHaveLength(1);
    const inv = r.invoices[0]!;
    expect(inv).toMatchObject({ id: '2026-01-00000001', currency: 'eur', status: 'paid', source: 'threescale' });
    expect(inv.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([['base_fee', undefined, 4900], ['usage', '120000', 1010], ['other', undefined, 13]]);
    expect(r.customerPlans).toEqual({ 7: 'pro' });
    expect(r.warnings.join(' ')).toContain('2026-01-00000003 for 7 is open, not yet issued');
    expect(r.warnings.join(' ')).toContain('costs 0.125 EUR, finer than');
    expect(api.calls.find((c) => c.path === '/api/accounts/7/invoices.json')!.query.get('month')).toBe('2026-01');
  });

  it('keeps the token out of every URL and sends only GET', () => {
    expect(api.calls.length).toBeGreaterThan(0);
    for (const c of api.calls) {
      expect(c.method).toBe('GET');
      expect(c.query.has('access_token')).toBe(false);
    }
  });

  it('refuses a period that is not a calendar month', async () => {
    await expect(fetchThreescaleUsage(client(), 'hits', ['7'], { start: '2026-01-15T00:00:00Z', end: '2026-02-15T00:00:00Z' })).rejects.toThrow(/calendar month/);
  });
});
