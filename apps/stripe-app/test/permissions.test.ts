/**
 * The app asks for what its scan reads, and for nothing else. Stripe is played by a client that refuses a request the
 * app's own definition (stripe-app.json) has no permission for. The scan was given a read of subscriptions, to tell a
 * free trial, that the app did not ask for (2026-12-17): nothing failed, and trial usage was reported.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanStripe, StripeClient } from '@kirbege/stripe';
import { dashboardFetch, type DashboardHttpClient } from '../src/scan/dashboardFetch.js';

const ROOT = join(import.meta.dirname, '../../..');
const ASKED = (JSON.parse(readFileSync(join(ROOT, 'apps/stripe-app/stripe-app.json'), 'utf8')) as { permissions: { permission: string }[] }).permissions.map((p) => p.permission);
const JAN = 1767225600, FEB = 1769904000;

/** What each request needs, by Stripe's permissions reference. A request not listed here fails the test. */
function needs(path: string, q: URLSearchParams): string[] {
  const expands = [...q].filter(([k]) => k.startsWith('expand')).map(([, v]) => v);
  if (path.startsWith('/v1/invoices')) return ['invoice_read', ...(expands.some((e) => /(^|\.)subscription$/.test(e)) ? ['subscription_read'] : [])];
  if (path.startsWith('/v1/prices/')) return ['plan_read'];
  if (path.endsWith('/event_summaries')) return ['billing_meter_read', 'billing_meter_event_read'];
  if (path.startsWith('/v1/billing/meters/')) return ['billing_meter_read'];
  throw new Error(`The scan reads ${path}: say which permission it needs, here and in stripe-app.json`);
}

/** 1,000 units counted in January, on an invoice line that charges nothing; the subscription was in a trial all month. */
async function scan(granted: string[]) {
  const used = new Set<string>();
  const answer = (path: string): unknown => {
    if (path === '/v1/invoices') return { data: [{ id: 'in_1', customer: 'cus_a', currency: 'usd', status: 'paid', created: FEB, status_transitions: { finalized_at: FEB }, lines: { has_more: false, data: [{ id: 'il_1', quantity: 0, amount: 0, period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_1' } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } } }] } }], has_more: false };
    if (path === '/v1/invoices/in_1') return { id: 'in_1', parent: { subscription_details: { subscription: { id: 'sub_1', trial_start: JAN, trial_end: FEB } } } };
    if (path.startsWith('/v1/prices/')) return { id: 'price_1', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '10', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } };
    if (path.endsWith('/event_summaries')) return { data: [{ id: 's', aggregated_value: 1000 }], has_more: false };
    return { id: 'mtr_1', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } };
  };
  const http: DashboardHttpClient = {
    async makeRequest(_host, _port, path) {
      const u = new URL(path, 'https://api.stripe.com');
      const need = needs(u.pathname, u.searchParams);
      for (const p of need) used.add(p);
      const lacks = need.find((p) => !granted.includes(p));
      return { getStatusCode: () => (lacks ? 403 : 200), getHeaders: () => ({}), toJSON: async () => (lacks ? { error: { type: 'invalid_request_error', message: `The app lacks permission ${lacks}` } } : answer(u.pathname)) };
    },
  };
  const client = new StripeClient('DO_NOT_PASS_A_REAL_API_KEY', { fetch: dashboardFetch(http, 'x'), oauth: { livemode: false }, retry: { retries: 0 } });
  const r = await scanStripe(client, { now: new Date((FEB + 86_400) * 1000), days: 60 });
  return { r, used: [...used].sort() };
}

describe('the Stripe App\'s permissions', () => {
  it('are the reads its scan makes: usage in a free trial is recognised, and not reported', async () => {
    const { r, used } = await scan(ASKED);
    expect(r.findings).toEqual([]);
    expect(r.skipped.join('\n')).toContain('in a free trial');
    expect(used).toEqual([...ASKED].sort());
  });

  it('without the one for subscriptions, the same usage is reported, as potential', async () => {
    const { r } = await scan(ASKED.filter((p) => p !== 'subscription_read'));
    expect(r.findings.map((f) => [f.confidence, f.amountMinor, f.missing?.[0]?.fact])).toEqual([['potential', 10000, 'subscribed']]);
  });

  it('are the ones the check before a submission expects', () => {
    const out = mkdtempSync(join(tmpdir(), 'kirbege-app-'));
    const { stdout } = spawnSync(process.execPath, [join(ROOT, 'scripts/stripe-app-review.mjs'), '--offline', '--out', out], { cwd: ROOT, encoding: 'utf8' });
    for (const ok of ['Asks for read permissions only', 'Asks for nothing the scan does not read', 'Asks for every read the scan makes', 'Every permission explains why it is needed']) expect(stdout).toContain(`✓ ${ok}`);
    for (const p of ASKED) expect(readFileSync(join(out, 'listing.md'), 'utf8')).toContain(`\`${p}\``);
  });
});
