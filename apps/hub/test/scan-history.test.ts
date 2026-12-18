/**
 * What a Stripe scan can only tell from invoices that came before: that a meter went silent, and that no line bills one
 * any more. Those invoices leave the scan's 95 days while the problem goes on, and the finding read as fixed, with
 * "Billing is accounted for" on Home (2026-12-16 review). It is over when the scan says that it looked at it again.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { scanStripe, scanToReports, StripeClient, type FetchLike } from '@kirbege/stripe';
import { ingestReport } from '../src/reports.js';
import { startHub } from './helpers.js';

/** Months of 2026 by number: [start, end) in unix seconds. */
const start = (month: number) => Date.UTC(2026, month - 1, 1) / 1000;
const on = (month: number, day: number) => Date.UTC(2026, month - 1, day) / 1000;
const NOW = new Date('2026-07-20T00:00:00Z');
const text = (page: string) => page.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');

/** A month's line for `units` on meter a or b, at 0.10 a unit. */
const line = (meter: 'a' | 'b', month: number, units: number) => ({ id: `il_${meter}${month}`, amount: units * 10, quantity: units, period: { start: start(month), end: start(month + 1) }, pricing: { price_details: { price: `price_${meter}` } },
  parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } } });
/** An invoice finalized an hour into the day after the month, or when said. */
const inv = (month: number, lines: object[], at = start(month + 1) + 3600, id = `in_${month}`) => ({ id, customer: 'cus_a', currency: 'usd', status: 'paid', created: at, livemode: false, status_transitions: { finalized_at: at }, lines: { data: lines, has_more: false } });
/** What each meter counted in each month. */
type Counted = Partial<Record<'a' | 'b', Record<number, number>>>;

async function scan(at: number, counted: Counted, invoices: ReturnType<typeof inv>[], days = 95): Promise<string> {
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });
    if (u.pathname === '/v1/invoices') return reply({ data: invoices.filter((i) => i.created >= Number(u.searchParams.get('created[gte]') ?? 0) && i.created < at).sort((x, y) => y.created - x.created), has_more: false });
    const price = /^\/v1\/prices\/price_(.)$/.exec(u.pathname)?.[1];
    if (price) return reply({ id: `price_${price}`, active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '10', recurring: { interval: 'month', interval_count: 1, usage_type: 'metered', meter: `mtr_${price}` } });
    const meter = /^\/v1\/billing\/meters\/mtr_(.)\/event_summaries$/.exec(u.pathname)?.[1] as 'a' | 'b' | undefined;
    if (meter) {
      const [from, to] = [Number(u.searchParams.get('start_time')), Number(u.searchParams.get('end_time'))];
      return reply({ data: Object.entries(counted[meter] ?? {}).filter(([m]) => start(Number(m)) >= from && start(Number(m) + 1) <= to).map(([m, n]) => ({ id: `s${m}`, aggregated_value: n })), has_more: false });
    }
    return reply({ id: 'mtr_x', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
  };
  const now = new Date(at * 1000);
  const reports = scanToReports(await scanStripe(new StripeClient('rk_test_51FakeRestrictedKeyForHubTests0000000000abcd', { fetch }), { now, days }), now.toISOString());
  expect(reports).toHaveLength(1);
  return JSON.stringify(reports[0]);
}

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ now: () => NOW }); }, 60_000);

async function company(name: string) {
  const b = await new hub.Browser().signIn(`owner@${name}.test`);
  const org = await b.setUp(name);
  const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
  let minute = 0;
  return {
    b, org,
    upload: async (body: Promise<string>) => ingestReport(hub.db, { orgId: org.orgId, projectId: p!.id }, await body, { now: new Date(NOW.getTime() + minute++ * 60_000) }),
    /** The open findings: cause, time and units. */
    open: async () => (await hub.db.tenant(org.orgId, (tx) => tx.query<{ cause: string; s: string; e: string; expected: string }>(`select cause, to_char(period_start at time zone 'UTC', 'MM-DD') as s, to_char(period_end at time zone 'UTC', 'MM-DD') as e, expected
      from discrepancies where status = 'open' and still_detected order by period_start, cause`))).map((r) => [r.cause, r.s, r.e, ...(/^\d+$/.test(r.expected) ? [r.expected] : [])]),
    home: async () => text((await b.get(org.base)).text),
    settle: async () => {
      const [r] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>("select id from discrepancies where status = 'open' and still_detected"));
      expect((await b.post(`${org.base}/discrepancies/${r!.id}/status`, { status: 'accepted_risk', note: 'free by contract' })).res.status).toBe(303);
    },
  };
}

describe('a meter that went silent', () => {
  // Used in January and February, and not since; the price is still invoiced.
  const months = (...units: number[]) => units.map((n, i) => inv(i + 1, [line('a', i + 1, n)]));
  const SILENT = [['usage_stopped', '04-01', '05-01']];

  it('is still silent when the months it was used in are out of the scan\'s window', async () => {
    const c = await company('silent');
    const used = { a: { 1: 500, 2: 500 } };
    await c.upload(scan(on(5, 2), used, months(500, 500, 0, 0)));
    expect(await c.open()).toEqual(SILENT);
    const r = await c.upload(scan(on(5, 8), used, months(500, 500, 0, 0)));
    expect([r.noLongerDetected, await c.open()]).toEqual([0, SILENT]);
    await c.upload(scan(on(6, 2), used, months(500, 500, 0, 0, 0)));
    expect(await c.open()).toEqual(SILENT);
    expect(await c.home()).not.toContain('Billing is accounted for');
    // Used again in June: over.
    const back = await c.upload(scan(on(7, 2), { a: { ...used.a, 6: 300 } }, months(500, 500, 0, 0, 0, 300)));
    expect([back.noLongerDetected, await c.open()]).toEqual([1, []]);
    expect(await c.home()).toContain('Billing is accounted for');
  });

  it('one whose usage arrived late after all is over, and what it counted is its own finding', async () => {
    const c = await company('silent-late');
    await c.upload(scan(on(5, 2), { a: { 1: 500, 2: 500 } }, months(500, 500, 0, 0)));
    await c.upload(scan(on(5, 8), { a: { 1: 500, 2: 500, 4: 70 } }, months(500, 500, 0, 0)));
    expect(await c.open()).toEqual([['late_units_not_invoiced', '04-01', '05-01', '70']]);
  });

  it('a second silent month is the same silence, not two', async () => {
    const c = await company('silent-on');
    const used = { a: { 1: 500, 2: 500, 3: 500 } };
    await c.upload(scan(on(5, 2), used, months(500, 500, 500, 0)));
    expect(await c.open()).toEqual(SILENT);
    await c.upload(scan(on(6, 2), used, months(500, 500, 500, 0, 0)));
    expect(await c.open()).toEqual([['usage_stopped', '05-01', '06-01']]);
  });

  it('customers who never used a meter are not said to be checked in part', async () => {
    const c = await company('never-used');
    await c.upload(scan(on(5, 2), {}, months(0, 0, 0, 0)));
    expect(await c.home()).toContain('Billing is accounted for');
  });
});

describe('a meter no line bills any more', () => {
  // Billed on meter a until March, on meter b all along; the app goes on sending 1,000 a month to a.
  const b = (m: number) => line('b', m, 10);
  const billed = [inv(1, [line('a', 1, 1000), b(1)]), inv(2, [line('a', 2, 1000), b(2)]), ...[3, 4, 5, 6].map((m) => inv(m, [b(m)]))];
  const each = (n: number, ...ms: number[]) => Object.fromEntries(ms.map((m) => [m, n]));
  const counted = { a: each(1000, 1, 2, 3, 4, 5, 6), b: each(10, 1, 2, 3, 4, 5, 6) };

  it('is one finding whose time grows with its units, and stays when the last line of the meter is out of the window', async () => {
    const c = await company('unbilled');
    await c.upload(scan(on(4, 2), counted, billed));
    expect(await c.open()).toEqual([['meter_not_billed', '03-01', '04-01', '1000']]);
    await c.upload(scan(on(5, 2), counted, billed));
    expect(await c.open()).toEqual([['meter_not_billed', '03-01', '05-01', '2000']]);
    const r = await c.upload(scan(on(6, 8), counted, billed));
    expect([r.noLongerDetected, await c.open()]).toEqual([0, [['meter_not_billed', '03-01', '05-01', '2000']]]);
    expect(await c.home()).not.toContain('Billing is accounted for');
  });

  it('is over when its count is taken back, or when an invoice of its own bills it', async () => {
    for (const how of ['cancelled', 'billed'] as const) {
      const c = await company(`unbilled-${how}`);
      await c.upload(scan(on(4, 2), counted, billed));
      await c.upload(how === 'cancelled' ? scan(on(4, 12), { ...counted, a: each(1000, 1, 2) }, billed) : scan(on(4, 12), counted, [...billed, inv(3, [line('a', 3, 1000)], on(4, 10), 'in_hand')]));
      expect(await c.open(), how).toEqual([]);
    }
  });

  it('found over part of its time, it is the same finding; found over more, it is replaced', async () => {
    // Billed again from May on. In July the scan starts after March's invoice: it sees April alone unbilled.
    const again = [...billed.slice(0, 4), ...[5, 6].map((m) => inv(m, [line('a', m, 1000), b(m)]))];
    const c = await company('unbilled-part');
    await c.upload(scan(on(6, 2), counted, again));
    const whole = [['meter_not_billed', '03-01', '05-01', '2000']];
    expect(await c.open()).toEqual(whole);
    const r = await c.upload(scan(on(7, 8), counted, again));
    expect([r.newIds, r.noLongerDetected, await c.open()]).toEqual([[], 0, whole]);
    expect((await hub.db.tenant(c.org.orgId, (tx) => tx.query<{ last_run_id: string }>('select last_run_id from discrepancies')))[0]!.last_run_id).toBe(r.runId); // found by it too
    // Decided about, it is not found anew either.
    await c.settle();
    await c.upload(scan(on(7, 9), counted, again));
    expect(await c.open()).toEqual([]);

    const d = await company('unbilled-more');
    await d.upload(scan(on(7, 8), counted, again));
    expect(await d.open()).toEqual([['meter_not_billed', '04-01', '05-01', '1000']]);
    await d.upload(scan(on(7, 9), counted, again, 150));
    expect(await d.open()).toEqual(whole);
  });
});
