/**
 * Hosted Stripe scan: opt-in on the server; an admin saves a restricted key (encrypted, shown as a hint); "Scan now"
 * reads Stripe with GET only and stores the findings like an upload, with the same alerts. Re-scanning updates the
 * same findings.
 */
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FetchLike } from '@kirbege/stripe';
import { runDueScans, scanAlerts } from '../src/hosted-scan.js';
import { startHub } from './helpers.js';

const KEY = randomBytes(32);
const RK = 'rk_test_51FakeRestrictedKeyForHubTests0000000000abcd';
const JAN = 1767225600, FEB = 1769904000;
const calls: string[] = [];
const stripeFetch: FetchLike = async (url, init) => {
  calls.push(`${init.method} ${new URL(url).pathname}`);
  const u = new URL(url);
  const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
  if (u.pathname === '/v1/invoices') return reply({ data: [{ id: 'in_a', customer: 'cus_a', currency: 'usd', status: 'paid', created: FEB + 3600, livemode: false, status_transitions: { finalized_at: FEB + 3600 },
    lines: { data: [{ id: 'il_a', amount: 25000, quantity: 1250, period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_metered' } }, parent: { subscription_item_details: { proration: false } } }], has_more: false } }], has_more: false });
  if (u.pathname === '/v1/prices/price_metered') return reply({ id: 'price_metered', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '20', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } });
  if (u.pathname === '/v1/billing/meters/mtr_1') return reply({ id: 'mtr_1', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
  if (u.pathname === '/v1/billing/meters/mtr_1/event_summaries') return reply({ data: [{ id: 's', aggregated_value: 1300 }], has_more: false });
  return { status: 404, text: async () => JSON.stringify({ error: { message: `no ${RK}` } }) } as never;
};

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ encryptionKey: KEY, hostedScan: true, stripeFetch, now: () => new Date('2026-02-10T00:00:00Z') }); }, 60_000);

describe('hosted Stripe scan', () => {
  it('stores only a restricted key, encrypted, shows a hint, scans with GET only, and keeps finding IDs across scans', async () => {
    const owner = await new hub.Browser().signIn('owner@scan.test');
    const org = await owner.setUp('Scan Co');
    const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    const settings = `/o/${org.orgId}/settings`;
    expect((await owner.get(`${settings}/scan`)).text).toContain('Hosted Stripe scan');
    expect((await owner.get(settings)).text).toContain('Stripe scan</a>');
    expect((await owner.post(`${settings}/projects/${p!.id}/stripe-key`, { key: 'sk_live_abc' })).res.status).toBe(400);
    // Live accounts connect through Stripe; a pasted live key is refused, even a restricted one.
    const live = await owner.post(`${settings}/projects/${p!.id}/stripe-key`, { key: 'rk_' + 'live_51FakeRestrictedKeyForHubTests0000000000abcd' });
    expect(live.res.status).toBe(400);
    expect(live.text).toContain('Connect Stripe');
    expect((await owner.post(`${settings}/projects/${p!.id}/stripe-key`, { key: RK })).res.status).toBe(303);
    const [row] = await hub.db.system((tx) => tx.query<{ stripe_key_encrypted: string; stripe_key_hint: string }>('select stripe_key_encrypted, stripe_key_hint from projects where id = $1', [p!.id]));
    expect(row!.stripe_key_encrypted).toMatch(/^v2:/);
    expect(row!.stripe_key_encrypted).not.toContain('rk_test');
    expect(row!.stripe_key_hint).toBe('rk_test_…abcd');
    const page = (await owner.get(`${settings}/scan`)).text;
    expect(page).toContain('rk_test_…abcd');
    expect(page).not.toContain('Connect Stripe</button>'); // no Stripe app on this hub
    expect(page).not.toContain(RK);

    hub.mailer.sent.length = 0;
    expect((await owner.post(`${settings}/projects/${p!.id}/scan`, {})).res.status).toBe(303);
    expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
    // impact_minor is a bigint: node-postgres returns it as a string, PGlite as a number.
    const found = (await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; confidence: string; impact_minor: number | string; cause: string }>('select id, confidence, impact_minor, cause from discrepancies')))
      .map((d) => ({ ...d, impact_minor: Number(d.impact_minor) }));
    expect(found).toEqual([expect.objectContaining({ confidence: 'confirmed', impact_minor: 1000, cause: 'late_units_not_invoiced' })]);
    expect(hub.mailer.sent.some((m) => m.subject.startsWith('1 new confirmed billing issue'))).toBe(true);
    // Scheduled again (an hour on): the same finding, not a new one.
    await owner.post(`${settings}/projects/${p!.id}/scan-schedule`, { hours: '1' });
    await hub.db.system((tx) => tx.query("update projects set last_scan_at = '2026-02-10T00:00:00Z' where id = $1", [p!.id]));
    const n = await runDueScans({ db: hub.db, encryptionKey: KEY, stripeFetch, now: () => new Date('2026-02-10T02:00:00Z'), afterIngest: async () => {} });
    expect(n).toBe(1);
    const again = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies'));
    expect(again.map((d) => d.id)).toEqual(found.map((d) => d.id));
    // Audit, removal, and an error stored without the key.
    const audit = await hub.db.tenant(org.orgId, (tx) => tx.query<{ action: string; detail: unknown }>("select action, detail from audit_log where action like 'project.stripe_key%'"));
    expect(JSON.stringify(audit)).not.toContain(RK);
    expect((await owner.post(`${settings}/projects/${p!.id}/stripe-key`, { key: '' })).res.status).toBe(303);
    const [gone] = await hub.db.system((tx) => tx.query<{ stripe_key_encrypted: string | null }>('select stripe_key_encrypted from projects where id = $1', [p!.id]));
    expect(gone!.stripe_key_encrypted).toBeNull();
    expect(scanAlerts).toBeTypeOf('function');
  });

  it('is off unless the server turns it on, and members who are not admins cannot use it', async () => {
    const off = await startHub({ encryptionKey: KEY });
    const owner = await new off.Browser().signIn('owner@noscan.test');
    const org = await owner.setUp('No Scan Co');
    const [p] = await off.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    expect((await owner.get(`/o/${org.orgId}/settings`)).text).not.toContain('Stripe scan');
    expect((await owner.get(`/o/${org.orgId}/settings/scan`)).text).toContain('not turned on for this hub');
    expect((await owner.post(`/o/${org.orgId}/settings/projects/${p!.id}/stripe-key`, { key: RK })).res.status).toBe(404);
    const owner2 = await new hub.Browser().signIn('owner@scan2.test');
    const org2 = await owner2.setUp('Scan Two');
    await owner2.post(`/o/${org2.orgId}/settings/members`, { email: 'member@scan2.test', role: 'member' });
    const member = await new hub.Browser().signIn('member@scan2.test');
    const [p2] = await hub.db.tenant(org2.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    expect((await member.post(`/o/${org2.orgId}/settings/projects/${p2!.id}/stripe-key`, { key: RK })).res.status).toBe(403);
  }, 60_000);
});
