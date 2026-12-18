import { describe, expect, it } from 'vitest';
import { fetchThreescaleInvoices, fetchThreescaleUsage, threescaleClient } from '../src/index.js';
import { reconcileRevenue } from '../../core/test/known.js';
import { fake3scale } from './fake3scale.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const ADMIN = 'https://acme-admin.3scale.net';

describe('3scale reader', () => {
  const api = fake3scale({
    '/admin/api/accounts/7/applications.json': () => ({ applications: [
      { application: { id: 101, state: 'live', created_at: '2025-03-01T00:00:00Z', plan_id: 4, plan_name: 'Pro', service_id: 1, account_id: 7 } },
      { application: { id: 102, state: 'suspended', created_at: '2025-03-01T00:00:00Z', plan_id: 4, plan_name: 'Pro', service_id: 1, account_id: 7 } },
    ] }),
    '/admin/api/services/1/application_plans/4.json': () => ({ application_plan: { id: 4, trial_period_days: 0 } }),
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

describe('3scale: an application in a free trial, whose usage it does not bill', () => {
  /** Units of each application by the day of January they were used on. */
  type App = { id: number; plan?: number; created?: string; used: Record<number, number> };
  const TRIAL = { 4: 0, 5: 60, 6: 14, 7: undefined } as Record<number, number | undefined>;
  const total = (app: App, since: string) => Object.entries(app.used).reduce((s, [d, n]) => (Number(d) >= Number(since.slice(8, 10)) ? s + n : s), 0);
  const read = async (apps: App[], lines: { app: number; units: number }[], which: 'usage' | 'invoices' | 'both' = 'both') => {
    const a = fake3scale({
      '/admin/api/accounts/7/applications.json': () => ({ applications: apps.map((x) => ({ application: { id: x.id, state: 'live', service_id: 1, plan_id: x.plan ?? 4, created_at: x.created ?? '2025-12-28T15:00:00Z' } })) }),
      ...Object.fromEntries(Object.entries(TRIAL).filter(([, days]) => days !== undefined).map(([id, trial_period_days]) => [`/admin/api/services/1/application_plans/${id}.json`, () => ({ application_plan: { id: Number(id), trial_period_days } })])),
      ...Object.fromEntries(apps.map((x) => [`/stats/applications/${x.id}/usage.json`, (q: URLSearchParams) => ({ total: total(x, q.get('since')!), values: [] })])),
      '/admin/api/services.json': () => ({ services: [{ service: { id: 1 } }] }),
      '/admin/api/services/1/metrics.json': () => ({ metrics: [{ metric: { id: 5, system_name: 'hits' } }] }),
      '/api/accounts/7/invoices.json': () => ({ invoices: lines.length ? [{ invoice: { id: 9, friendly_id: '2026-01-9', state: 'paid', currency: 'USD' } }] : [] }),
      '/api/invoices/9/line_items.json': () => ({ line_items: lines.map((l, i) => ({ line_item: { id: i, name: 'Hits', type: 'LineItem::VariableCost', cost: l.units / 100, quantity: l.units, metric_id: 5, contract_id: l.app } })) }),
    });
    const c = threescaleClient('tok_3scale', ADMIN, { fetch: a.fetch, allowLiveRead: true });
    const usage = which === 'invoices' ? undefined : await fetchThreescaleUsage(c, 'hits', ['7'], JAN);
    const bills = which === 'usage' ? undefined : await fetchThreescaleInvoices(c, ['7'], JAN, [{ plan: 'pro', metric: 'hits' }]);
    const subscribed = usage?.subscribed ?? bills?.subscribed;
    const r = reconcileRevenue({
      period: JAN, plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.01' } } }, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z',
      usage: apps.flatMap((x) => Object.entries(x.used).map(([d, n]) => ({ id: `${x.id}-${d}`, customer: '7', quantity: String(n), timestamp: `2026-01-${d.padStart(2, '0')}T12:00:00Z` }))),
      ...(usage ? { providerTotals: usage.totals, ...(usage.unread ? { providerUnread: usage.unread } : {}) } : {}),
      ...(bills ? { invoices: bills.invoices, ...(bills.heldBack ? { invoicesHeldBack: bills.heldBack } : {}) } : {}),
      ...(subscribed ? { providerSubscribedFor: subscribed } : {}),
    });
    return { usage, bills, calls: a.calls, found: r.discrepancies.map((d) => [d.confidence, d.impact.amountMinor]), firm: r.discrepancies.filter((d) => d.confidence !== 'investigate') };
  };
  const inTrial: App = { id: 11, plan: 5, used: { 10: 5000 } };
  const paid: App = { id: 12, used: { 10: 3000 } };

  it.each(['both', 'usage', 'invoices'] as const)('one in a trial all month beside a paid one (%s read): the 5,000 units are no loss (before: 50.00 confirmed)', async (which) => {
    const r = await read([inTrial, paid], [{ app: 12, units: 3000 }], which);
    expect(r.firm).toEqual([]);
    if (r.usage) expect([r.usage.totals, r.usage.unread]).toEqual([{}, { 7: '5000 units were recorded on application 11 while that was not billed, beside a subscription that was' }]);
    if (r.bills) expect(r.bills.heldBack).toEqual({ 7: '5000 units were recorded on application 11 while that was not billed, beside a subscription that was' });
  });
  it.each(['both', 'usage', 'invoices'] as const)('a trial all month and nothing else (%s read): nothing is owed', async (which) => {
    const r = await read([inTrial], [], which);
    expect(r.found).toEqual([['investigate', which === 'invoices' ? null : 5000]]);
    expect(r.usage?.totals ?? {}).toEqual({});
    expect((r.usage ?? r.bills)!.subscribed).toEqual({ 7: [] });
  });
  it('a trial that ends on 11 January, from the start of that day: what came before is left out, and said', async () => {
    const app: App = { id: 11, plan: 6, used: { 5: 700, 11: 40, 20: 300 } };
    const r = await read([app], [{ app: 11, units: 340 }]);
    expect([r.usage!.totals, r.usage!.subscribed]).toEqual([{ 7: '340' }, { 7: [{ start: '2026-01-11T00:00:00Z', end: '2026-02-01T00:00:00Z' }] }]);
    expect(r.usage!.warnings.join()).toContain('application 11 of account 7 was in a free trial until 2026-01-11');
    expect(r.usage!.warnings.join()).toContain('does not bill the 700 units');
    expect(r.firm).toEqual([]);
    expect(r.bills!.heldBack).toEqual({});
  });
  it('the same beside a paid application: only a trial that held usage holds the customer back', async () => {
    expect((await read([{ id: 11, plan: 6, used: { 5: 700, 20: 300 } }, paid], [{ app: 11, units: 300 }, { app: 12, units: 3000 }])).firm).toEqual([]);
    const unused = await read([{ id: 11, plan: 6, used: { 20: 300 } }, paid], [{ app: 11, units: 300 }, { app: 12, units: 2000 }]);
    expect(unused.usage!.totals).toEqual({ 7: '3300' });
    expect(unused.found).toEqual([['potential', 1000]]);
  });
  it('whether there was a trial cannot be read: not compared, where the application has usage', async () => {
    const r = await read([{ id: 11, plan: 7, used: { 10: 5000 } }, paid], [{ app: 12, units: 3000 }]);
    expect(r.firm).toEqual([]);
    expect(r.usage!.unread![7]).toContain('whether application 11 was in a free trial could not be read');
    expect(r.bills!.heldBack[7]).toContain('could not be read');
    const none = await read([{ id: 11, plan: 7, used: {} }, paid], [{ app: 12, units: 3000 }]);
    expect([none.found, none.usage!.totals]).toEqual([[], { 7: '3000' }]);
  });
  it('no trial: usage with no line is reported, potential because 3scale does not show credit, and the plan is asked once', async () => {
    const r = await read([{ id: 11, used: { 10: 5000 } }, paid], [{ app: 12, units: 3000 }], 'usage');
    expect(r.usage!.totals).toEqual({ 7: '8000' });
    expect(r.calls.filter((c) => c.path.endsWith('/application_plans/4.json'))).toHaveLength(1);
    expect((await read([{ id: 11, used: { 10: 5000 } }, paid], [{ app: 12, units: 3000 }])).found).toEqual([['potential', 5000]]);
  });
});
