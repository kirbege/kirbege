/**
 * Hosted Stripe scan: opt-in on the server; an admin saves a restricted key (encrypted, shown as a hint); "Scan now"
 * reads Stripe with GET only and stores the findings like an upload, with the same alerts. Re-scanning updates the
 * same findings.
 */
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FetchLike } from '@kirbege/stripe';
import { runDueScans, runHostedScan, SCAN_TOO_LONG, scanAlerts, scanCappedNote } from '../src/hosted-scan.js';
import { closePeriods } from '../src/close.js';
import { trend } from '../src/queries.js';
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

  it('is not a billing period to close: its window is never offered, shown as 0.00 or signed off', async () => {
    // The window's own period holds none of the findings (each keeps its line's), so it read as a period with nothing open.
    const text = (page: string) => page.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
    const owner = await new hub.Browser().signIn('owner@closescan.test');
    const org = await owner.setUp('Close Scan Co');
    const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    expect((await owner.post(`/o/${org.orgId}/settings/projects/${p!.id}/stripe-key`, { key: RK })).res.status).toBe(303);
    expect((await owner.post(`/o/${org.orgId}/settings/projects/${p!.id}/scan`, {})).res.status).toBe(303);
    const [run] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; period_start: Date; period_end: Date }>('select id, period_start, period_end from runs'));
    const window = `${new Date(run!.period_start).toISOString()}/${new Date(run!.period_end).toISOString()}`;
    const read = () => hub.db.tenant(org.orgId, async (tx) => ({ periods: (await closePeriods(tx, p!.id)).length, trend: (await trend(tx, p!.id)).length }));

    const close = await owner.get(`${org.base}/close`);
    expect(close.res.status).toBe(200);
    expect(text(close.text)).toContain('No billing period has been reconciled yet. The Stripe scan reads a moving window');
    expect(close.text).not.toContain('0.00 USD');
    expect(await read()).toEqual({ periods: 0, trend: 0 });
    expect((await owner.get(`${org.base}/close?period=${encodeURIComponent(window)}`)).res.status).toBe(404);
    expect((await owner.get(`${org.base}/close.csv?period=${encodeURIComponent(window)}`)).res.status).toBe(404);
    expect((await owner.post(`${org.base}/close/sign-off`, { period: window, note: 'all good' })).res.status).toBe(404);
    expect(await hub.db.tenant(org.orgId, (tx) => tx.query('select 1 from period_signoffs'))).toEqual([]);
    // What the scan found is on Home and in the list, and its own page points there, not at an empty list for the window.
    const home = text((await owner.get(org.base)).text);
    expect(home).toContain('10.00 USD is confirmed not billed');
    expect(home).toContain('The latest run is a Stripe scan.');
    expect(home).not.toContain('did not read invoices');
    const page = (await owner.get(`${org.base}/runs/${run!.id}`)).text;
    expect(page).not.toContain('Issues for this period');
    expect(page).toContain(`href="${org.base}/discrepancies?active=1">See open issues</a>`);
    const list = (await owner.get(`${org.base}/discrepancies`)).text;
    expect(list).toContain('2026-01-01T00:00:00.000Z/2026-02-01T00:00:00.000Z'); // the finding's own period can be picked
    expect(list).not.toContain(window);

    // Beside monthly reconciliations, the scans add no period, and the page says where what they found is counted.
    expect((await owner.post(`${org.base}/sample`, {})).res.status).toBe(303);
    expect(await read()).toEqual({ periods: 1, trend: 1 });
    const both = text((await owner.get(`${org.base}/close`)).text);
    expect(both).toMatch(/Month-end close: \w+ 202\d/);
    expect(both).toContain('The Stripe scan reads a moving window, not a billing period, so it is not closed here.');
    expect((await owner.get(`${org.base}/customers`)).text).toContain('cus_cove');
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

  it('a scan has a time limit: a Stripe that never answers is given up on, and the project says why', async () => {
    const owner = await new hub.Browser().signIn('owner@slowscan.test');
    const org = await owner.setUp('Slow Scan Co');
    const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    expect((await owner.post(`/o/${org.orgId}/settings/projects/${p!.id}/stripe-key`, { key: RK })).res.status).toBe(303);
    // Answers only when the request is cancelled, as a real fetch does.
    const never: FetchLike = (_url, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })), { once: true });
    });
    const started = Date.now();
    const err = await runHostedScan({ db: hub.db, encryptionKey: KEY, stripeFetch: never, now: () => new Date('2026-02-10T00:00:00Z'), afterIngest: async () => {}, deadlineMs: 200 },
      org.orgId, p!.id, { type: 'system', id: 'schedule' }).catch((e: unknown) => e as Error);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((err as Error).message).toBe(SCAN_TOO_LONG);
    const [row] = await hub.db.system((tx) => tx.query<{ last_scan_error: string }>('select last_scan_error from projects where id = $1', [p!.id]));
    expect(row!.last_scan_error).toBe(SCAN_TOO_LONG);
    expect(row!.last_scan_error).not.toContain('rk_test');
  }, 60_000);

  it('a scan reads a bounded number of invoices, keeps what it found, and says what it did not read', async () => {
    const owner = await new hub.Browser().signIn('owner@bigscan.test');
    const org = await owner.setUp('Big Scan Co');
    const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    await owner.post(`/o/${org.orgId}/settings/projects/${p!.id}/stripe-key`, { key: RK });
    // Three finalized invoices, all with the same under-count; the scan may read two.
    const invoice = (n: number) => ({ id: `in_${n}`, customer: `cus_${n}`, currency: 'usd', status: 'paid', created: FEB + 3600, livemode: false, status_transitions: { finalized_at: FEB + 3600 },
      lines: { data: [{ id: `il_${n}`, amount: 25000, quantity: 1250, period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_metered' } }, parent: { subscription_item_details: { proration: false } } }], has_more: false } });
    const many: FetchLike = async (url, init) => {
      const u = new URL(url);
      if (u.pathname === '/v1/invoices') return { status: 200, text: async () => JSON.stringify({ data: [invoice(1), invoice(2), invoice(3)], has_more: false }) } as never;
      return stripeFetch(url, init);
    };
    const r = await runHostedScan({ db: hub.db, encryptionKey: KEY, stripeFetch: many, now: () => new Date('2026-02-10T00:00:00Z'), afterIngest: async () => {}, maxInvoices: 2 },
      org.orgId, p!.id, { type: 'system', id: 'schedule' });
    expect(r.findings).toBe(2);
    const stored = async () => (await hub.db.system((tx) => tx.query<{ last_scan_error: string | null; last_scan_note: string | null }>('select last_scan_error, last_scan_note from projects where id = $1', [p!.id])))[0]!;
    expect(await stored()).toEqual({ last_scan_error: null, last_scan_note: scanCappedNote(2) });
    expect(scanCappedNote(2)).toContain('older ones in that window were not checked');
    // The scan worked, and what it found is current: Home says so, and beside it what was not read (2026-12-16 review).
    const home = async () => (await owner.get(org.base)).text;
    expect(await home()).not.toContain('Data is not arriving');
    expect(await home()).toContain('is confirmed not billed');
    expect(await home()).toContain('older ones in that window were not checked');
    // With nothing open, it does not call billing accounted for.
    await hub.db.tenant(org.orgId, (tx) => tx.query("update discrepancies set status = 'resolved', resolution = 'not_an_issue'"));
    expect(await home()).toContain('No open issue was found, but the last Stripe scan did not read every invoice.');
    expect(await home()).not.toContain('Billing is accounted for');
    expect((await owner.get(`/o/${org.orgId}/settings/scan`)).text).toContain('older ones in that window were not checked');
    // Within the limit: the note is cleared.
    await runHostedScan({ db: hub.db, encryptionKey: KEY, stripeFetch: many, now: () => new Date('2026-02-10T00:00:00Z'), afterIngest: async () => {} }, org.orgId, p!.id, { type: 'system', id: 'schedule' });
    expect(await stored()).toEqual({ last_scan_error: null, last_scan_note: null });
    await hub.db.tenant(org.orgId, (tx) => tx.query("update discrepancies set status = 'resolved', resolution = 'not_an_issue'")); // the third invoice's too
    expect(await home()).toContain('Billing is accounted for');
    // One that fails says only that: the note was of the scan before.
    await hub.db.system((tx) => tx.query("update projects set last_scan_note = 'old' where id = $1", [p!.id]));
    const down: FetchLike = async () => { throw new Error('connect ECONNREFUSED'); };
    await runHostedScan({ db: hub.db, encryptionKey: KEY, stripeFetch: down, now: () => new Date('2026-02-10T00:00:00Z'), afterIngest: async () => {} }, org.orgId, p!.id, { type: 'system', id: 'schedule' }).catch(() => undefined);
    expect(await stored()).toEqual({ last_scan_error: expect.any(String), last_scan_note: null });
    expect(await home()).toContain('Data is not arriving');
  }, 60_000);

  it('scheduled scans run side by side: one slow account does not hold the others', async () => {
    const side = await startHub({ encryptionKey: KEY, hostedScan: true, stripeFetch, now: () => new Date('2026-02-10T00:00:00Z') });
    const projects: string[] = [];
    for (const n of [1, 2, 3]) {
      const owner = await new side.Browser().signIn(`owner${n}@side.test`);
      const org = await owner.setUp(`Side ${n}`);
      const [p] = await side.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
      await owner.post(`/o/${org.orgId}/settings/projects/${p!.id}/stripe-key`, { key: RK });
      await owner.post(`/o/${org.orgId}/settings/projects/${p!.id}/scan-schedule`, { hours: '1' });
      projects.push(p!.id);
    }
    await side.db.system((tx) => tx.query("update projects set last_scan_at = '2026-02-09T00:00:00Z' where stripe_key_encrypted is not null"));
    // Every scan's first request waits until all three scans have started: one after another, that never happens.
    let waiting = 0;
    let open: () => void = () => undefined;
    const allStarted = new Promise<void>((r) => { open = r; });
    const gated: FetchLike = async (url, init) => {
      if (new URL(url).pathname === '/v1/invoices') { if (++waiting === 3) open(); await allStarted; }
      return stripeFetch(url, init);
    };
    const n = await Promise.race([
      runDueScans({ db: side.db, encryptionKey: KEY, stripeFetch: gated, now: () => new Date('2026-02-10T02:00:00Z'), afterIngest: async () => {} }),
      new Promise<string>((r) => setTimeout(() => r('scans ran one after another'), 20_000)),
    ]);
    expect(n).toBe(3);
  }, 60_000);
});
