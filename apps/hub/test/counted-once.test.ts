/**
 * A Stripe scan and a reconciliation of the same month can find the same units of the same invoice line. The money is
 * counted once, everywhere, whichever report came first, and nothing either of them found is lost. The reports here are
 * made by the code that makes the real ones, so a change in what either cites as evidence shows here.
 * (2026-12-16 review: 10.00 not billed on one invoice line read as 20.00 on Home, at the close and in charges.csv.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { cases, startAt } from '../../../vitest.generated.js';
import { parseLedger, type NormalizedInvoice } from '@kirbege/core';
import { reconcileRevenue } from '../../../packages/core/test/known.js';
import { scanStripe, scanToReports, StripeClient, type FetchLike } from '@kirbege/stripe';
import { closeSummary, signOffPeriod } from '../src/close.js';
import { countOnce, type Countable } from '../src/counted-once.js';
import { sendWeeklyDigests } from '../src/digest.js';
import { silentLogger } from '../src/log.js';
import { purgeExpired } from '../src/orgs.js';
import { bulkSetStatus, customerDetail, exposure, overview, trend } from '../src/queries.js';
import { ingestReport } from '../src/reports.js';
import { NO_THRESHOLD } from '../src/totals.js';
import { issueCounts, priorityIssues } from '../src/workspace.js';
import { startHub } from './helpers.js';

const JAN = 1767225600, FEB = 1769904000;
const january = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const NOW = new Date('2026-02-12T00:00:00Z');
const text = (page: string) => page.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');

/** Every unit costs 0.10. An invoice's lines: what each bills, on which meter. */
interface Line { id: string; quantity: number; meter?: string; /** When the customer's line starts, where that is not the 1st (unix). */ from?: number }
type Invoices = Record<string, Line[]>;

/** The reports of a scan on `day` of February: `counted` is what each meter says for January. */
async function scan(day: number, counted: Record<string, number>, invoices: Invoices): Promise<string> {
  const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/v1/invoices') return reply({ has_more: false, data: Object.entries(invoices).map(([id, lines]) => ({ id, customer: 'cus_a', currency: 'usd', status: 'paid', created: FEB + 3600, livemode: false, status_transitions: { finalized_at: FEB + 3600 },
      lines: { has_more: false, data: lines.map((l) => ({ id: l.id, amount: l.quantity * 10, quantity: l.quantity, period: { start: l.from ?? JAN, end: FEB }, pricing: { price_details: { price: `price_${l.meter ?? 'api'}` } }, parent: { subscription_item_details: { subscription: `sub_${id}`, proration: false } } })) } })) });
    const price = /^\/v1\/prices\/price_(\w+)$/.exec(u.pathname)?.[1];
    if (price) return reply({ id: `price_${price}`, active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '10', recurring: { interval: 'month', usage_type: 'metered', meter: `mtr_${price}` } });
    const meter = /^\/v1\/billing\/meters\/mtr_(\w+?)(\/event_summaries)?$/.exec(u.pathname);
    if (meter?.[2]) return reply({ data: [{ id: 's', aggregated_value: counted[meter[1]!] ?? 0 }], has_more: false });
    if (meter) return reply({ id: `mtr_${meter[1]}`, event_name: meter[1], status: 'active', default_aggregation: { formula: 'sum' } });
    return reply({ data: [], has_more: false });
  };
  const at = new Date(Date.UTC(2026, 1, day));
  const r = await scanStripe(new StripeClient('rk_test_51FakeRestrictedKeyForHubTests0000000000abcd', { fetch }), { now: at });
  const reports = scanToReports(r, at.toISOString());
  expect(reports).toHaveLength(1);
  return JSON.stringify(reports[0]);
}

/** The report of a reconciliation of January, made on `day` of February. With no `counted`, the records are compared with the invoices. */
function assure(day: number, recorded: number, counted: number | null, invoices: Invoices): string {
  const list = Object.entries(invoices).map(([id, lines]): NormalizedInvoice => ({
    id, customer: 'cus_a', status: 'paid', period: january, currency: 'usd', totalMinor: lines.reduce((t, l) => t + l.quantity * 10, 0), source: 'Stripe invoices',
    lines: lines.map((l) => ({ id: l.id, kind: 'usage', amountMinor: l.quantity * 10, quantity: String(l.quantity), period: l.from ? { start: new Date(l.from * 1000).toISOString(), end: january.end } : january })),
  }));
  return JSON.stringify(reconcileRevenue({
    period: january, plan: { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum',
    usage: parseLedger(`id,customer,quantity,timestamp\ne1,cus_a,${recorded},2026-01-10T12:00:00Z`, 'usage.csv'), detectedAt: new Date(Date.UTC(2026, 1, day)).toISOString(),
    ...(counted === null ? {} : { providerTotals: { cus_a: String(counted) }, providerSource: 'Stripe meters' }), invoices: list, invoicesSource: 'Stripe invoices',
  }));
}

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ now: () => NOW }); }, 60_000);

async function company(name: string) {
  const b = await new hub.Browser().signIn(`owner@${name}.test`);
  const org = await b.setUp(name);
  const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
  const projectId = p!.id;
  const read = <T>(f: (tx: Parameters<Parameters<typeof hub.db.tenant>[1]>[0]) => Promise<T>) => hub.db.tenant(org.orgId, f);
  const upload = (body: string) => ingestReport(hub.db, { orgId: org.orgId, projectId }, body, { now: NOW });
  const csvRows = async (path: string) => (await b.get(`${org.base}/${path}`)).text.trim().split('\n').slice(1);
  return {
    b, org, projectId, read, upload, csvRows,
    rows: () => read((tx) => tx.query<{ id: string; from_scan: boolean; minor: number; status: string; still_detected: boolean; counted_in: string | null; part_counted_in: string | null; conflicts_with: string | null }>(
      'select id, from_scan, impact_minor::int as minor, status, still_detected, counted_in, part_counted_in, conflicts_with from discrepancies order by from_scan, id')),
    january: () => read((tx) => closeSummary(tx, projectId, { start: new Date(january.start), end: new Date(january.end) }, NOW, NO_THRESHOLD)),
    /** The open, confirmed under-billing in minor units, everywhere the hub says it. */
    open: async () => {
      const [o, at, close, counts, first, api] = await read(async (tx) => [
        await overview(tx, projectId), await exposure(tx, projectId, 'usd', NOW), await closeSummary(tx, projectId, { start: new Date(january.start), end: new Date(january.end) }, NOW, NO_THRESHOLD),
        await issueCounts(tx, projectId, NOW), await priorityIssues(tx, projectId, NOW), null] as const);
      expect(api).toBeNull();
      const customer = await read((tx) => customerDetail(tx, projectId, 'cus_a'));
      const listed = (await (await hub.api(org.token, '/api/v1/discrepancies?active=1')).json() as { data: { countedMinor: number; countedIn: string | null }[] }).data.map((d) => d.countedMinor);
      const all = [o.confirmedUnderMinor, at?.confirmed.underMinor ?? 0, ...(close ? [close.open.confirmedUnderMinor] : []), customer.confirmedUnderMinor, listed.reduce((t, d) => t + Math.max(0, d), 0)];
      expect(new Set(all).size, `the pages disagree: ${all.join(', ')}`).toBe(1);
      expect([counts.open, first.length, listed.length]).toEqual([o.open, o.open, o.open]);
      return all[0]!;
    },
  };
}

const ONE: Invoices = { in_jan: [{ id: 'il_jan', quantity: 900 }] };

describe('1,000 units counted and 900 billed at 0.10: 10.00, found by a scan and by a reconciliation', () => {
  it.each([['the scan first', true], ['the reconciliation first', false]])('%s: counted once on every page, in every file and in the alerts', async (name, scanFirst) => {
    const c = await company(scanFirst ? 'scanfirst' : 'ownfirst');
    const reports = [await scan(5, { api: 1000 }, ONE), assure(6, 1000, 1000, ONE)];
    const first = await c.upload(reports[scanFirst ? 0 : 1]!);
    expect([first.newConfirmed.map((d) => d.impactMinor), await c.open()]).toEqual([[1000], 1000]);
    const second = await c.upload(reports[scanFirst ? 1 : 0]!);
    // Found again, and known already: no second alert, and nothing is closed by a report that did not look for it.
    expect([second.newIds.length, second.newConfirmed, second.noLongerDetected]).toEqual([1, [], 0]);
    expect(await c.open(), name).toBe(1000);
    const [own, scanned] = await c.rows();
    expect([own, scanned]).toMatchObject([{ from_scan: false, minor: 1000, counted_in: null, still_detected: true }, { from_scan: true, minor: 1000, counted_in: own!.id, still_detected: true }]);

    expect(await c.csvRows('charges.csv?preamble=0')).toHaveLength(1);
    const csv = await c.csvRows('discrepancies.csv?preamble=0');
    // Both are in the full export: one says where it is counted, and the `counted` column adds up to the money once.
    expect(csv.map((l) => l.split(',').slice(-4).join()).sort()).toEqual([',,10.00,', `${own!.id},,0.00,`].sort());
    expect((await c.read((tx) => trend(tx, c.projectId)))[0]!.found).toBe(1000);
    const close = (await c.csvRows(`close.csv?preamble=0&period=${encodeURIComponent(`${january.start}/${january.end}`)}`)).at(-1)!;
    expect(close).toContain(',1,10.00,0.00,0.00,0.00');

    // Each page says which of the two carries the amount, and only that one can be decided.
    const folded = await c.b.get(`${c.org.base}/discrepancies/${scanned!.id}`);
    expect(text(folded.text)).toContain('Counted in another issue. This is about the same invoice lines as');
    expect(folded.text).toContain(`/discrepancies/${own!.id}"`);
    expect(folded.text).not.toContain('Save decision');
    expect(folded.text).not.toContain('Recommended action');
    expect(text((await c.b.get(`${c.org.base}/discrepancies/${own!.id}`)).text)).toContain('the same invoice lines, counted once, here.');
    expect((await c.b.post(`${c.org.base}/discrepancies/${scanned!.id}/status`, { status: 'false_positive', note: 'no' })).res.status).toBe(409);
    await c.b.post(`${c.org.base}/discrepancies/bulk`, { id: scanned!.id, status: 'false_positive', note: 'no' });
    expect((await c.rows()).map((r) => r.status)).toEqual(['open', 'open']);
    expect(await c.open()).toBe(1000);
  });

  it('is counted once in the weekly digest', async () => {
    const c = await company('digest');
    await c.upload(await scan(9, { api: 1000 }, ONE));
    await c.upload(assure(10, 1000, 1000, ONE));
    await sendWeeklyDigests(hub.db, hub.mailer, silentLogger, 'http://hub.test', NOW);
    const mail = hub.mailer.sent.filter((m) => m.to === 'owner@digest.test').at(-1)!.text;
    expect(mail).toContain('New confirmed issues this week: 1 (10.00 USD not billed)');
    expect(mail).toContain('Still open, confirmed: 10.00 USD not billed');
    // Found not to be an issue since, it is no new issue either.
    const own = (await c.rows()).find((r) => !r.from_scan)!;
    await c.b.post(`${c.org.base}/discrepancies/${own.id}/status`, { status: 'false_positive', note: 'a test customer' });
    await hub.db.system((tx) => tx.query('update organizations set last_digest_at = null'));
    await sendWeeklyDigests(hub.db, hub.mailer, silentLogger, 'http://hub.test', NOW);
    expect(hub.mailer.sent.filter((m) => m.to === 'owner@digest.test').at(-1)!.text).toContain('New confirmed issues this week: 0 (0.00 USD)');
  });

  it('with no provider count read, the records are compared with the same line: still once', async () => {
    const c = await company('nocount');
    await c.upload(await scan(5, { api: 1000 }, ONE));
    await c.upload(assure(6, 1000, null, ONE));
    expect(await c.open()).toBe(1000);
    // 100 units the meter never counted are in the records only: the reconciliation's 20.00 holds the scan's 10.00.
    const d = await company('nocountmore');
    await d.upload(await scan(5, { api: 1000 }, ONE));
    await d.upload(assure(6, 1100, null, ONE));
    expect(await d.open()).toBe(2000);
  });

  it('a customer whose two subscriptions each bill the meter: one finding of the reconciliation holds both of the scan\'s', async () => {
    const two: Invoices = { in_jan: [{ id: 'il_jan', quantity: 900 }], in_jan2: [{ id: 'il_jan2', quantity: 900, meter: 'api' }] };
    const c = await company('twoinvoices');
    await c.upload(await scan(5, { api: 1000 }, two)); // each line is compared with the meter for its own time
    expect(await c.open()).toBe(2000);
    await c.upload(assure(6, 2000, 2000, two));
    expect(await c.open()).toBe(2000);
    const rows = await c.rows();
    expect(rows.map((r) => [r.from_scan, r.counted_in === null])).toEqual([[false, true], [true, false], [true, false]]);
  });

  it('another meter\'s line on the same invoice is other money: both are counted', async () => {
    const both: Invoices = { in_jan: [{ id: 'il_jan', quantity: 900 }, { id: 'il_store', quantity: 50, meter: 'storage' }] };
    const c = await company('twometers');
    await c.upload(await scan(5, { api: 900, storage: 80 }, both)); // storage alone is short: 3.00
    await c.upload(assure(6, 1000, 1000, ONE)); // calls alone are reconciled: 10.00
    expect(await c.open()).toBe(1300);
    expect((await c.rows()).every((r) => r.counted_in === null)).toBe(true);
  });
});

describe('decisions', () => {
  const settle = (c: Awaited<ReturnType<typeof company>>, id: string, over: Record<string, string> = {}) =>
    c.b.post(`${c.org.base}/discrepancies/${id}/status`, { status: 'recovered', resolution: 'invoiced', reference: 'in_fix', recovered: '', note: '', ...over });
  const recovered = (c: Awaited<ReturnType<typeof company>>) => c.read(async (tx) => (await overview(tx, c.projectId)).recoveredMinor);

  it('billed from the scan\'s finding: a reconciliation that still sees the short invoice opens nothing, and reads it as settled', async () => {
    const c = await company('settled');
    await c.upload(await scan(5, { api: 1000 }, ONE));
    const [scanned] = await c.rows();
    expect((await settle(c, scanned!.id)).res.status).toBe(303);
    const r = await c.upload(assure(6, 1000, 1000, ONE));
    expect([await c.open(), await recovered(c), r.newConfirmed]).toEqual([0, 1000, []]);
    const own = (await c.rows())[0]!;
    expect(own.counted_in).toBe(scanned!.id);
    const statuses = await (await hub.api(c.org.token, `/api/v1/statuses?start=${january.start}&end=${january.end}`)).json() as { discrepancies: { id: string; status: string; resolution?: unknown }[] };
    expect(statuses.discrepancies.find((d) => d.id === own.id)).toMatchObject({ status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: 1000, reference: 'in_fix' } });
    // Reopened, the money is open once again: the reconciliation's finding carries it now.
    expect((await c.b.post(`${c.org.base}/discrepancies/${scanned!.id}/status`, { status: 'new', note: 'not billed after all' })).res.status).toBe(303);
    expect([await c.open(), await recovered(c)]).toEqual([1000, 0]);
    expect((await c.rows()).map((x) => x.counted_in)).toEqual([null, own.id]);
  });

  it('and one that finds more than was settled: only what is left is open, the page says so, and it is not proposed for billing in full', async () => {
    const c = await company('partly');
    await c.upload(await scan(5, { api: 1000 }, ONE));
    const [scanned] = await c.rows();
    await settle(c, scanned!.id);
    const r = await c.upload(assure(6, 1050, 1050, ONE)); // 50 more units arrived: 15.00, of which 10.00 was billed
    expect([await c.open(), await recovered(c), (await c.january())!.found.underMinor]).toEqual([500, 1000, 1500]);
    expect(r.newConfirmed.map((d) => d.impactMinor)).toEqual([500]); // and that is what the alert says
    const own = (await c.rows())[0]!;
    expect(own).toMatchObject({ minor: 1500, counted_in: null, part_counted_in: scanned!.id });
    const page = text((await c.b.get(`${c.org.base}/discrepancies/${own.id}`)).text);
    expect(page).toContain('Part of this was already decided.');
    expect(page).toContain('was set to Recovered with 10.00 USD. This issue found 15.00 USD not billed in all; what is left, 5.00 USD not billed , is what counts here.');
    const statuses = await (await hub.api(c.org.token, `/api/v1/statuses?start=${january.start}&end=${january.end}`)).json() as { discrepancies: { id: string; status: string; note?: string }[] };
    expect(statuses.discrepancies.find((d) => d.id === own.id)).toMatchObject({ status: 'open', note: expect.stringContaining(`counted in ${scanned!.id}`) });
    const charges = (await c.b.get(`${c.org.base}/charges.csv`)).text;
    expect(charges).toContain('Left out for 1 customer (cus_a): part of the amount was already decided on another issue');
    expect(await c.csvRows('charges.csv?preamble=0')).toEqual([]);

    // Settled with the amount left empty, it adds what was left, not its 15.00; and no more than that can be entered.
    expect((await settle(c, own.id, { reference: 'in_fix2', recovered: '5.01' })).res.status).toBe(400);
    expect((await settle(c, own.id, { reference: 'in_fix2' })).res.status).toBe(303);
    expect((await (await hub.api(c.org.token, `/api/v1/discrepancies/${own.id}`)).json() as { data: { recoveredMinor: number } }).data.recoveredMinor).toBe(500);
    const close = (await c.january())!;
    expect([await c.open(), await recovered(c), close.found.underMinor, close.outcomes.billedAfterMinor]).toEqual([0, 1500, 1500, 1500]);
    expect((await c.read((tx) => exposure(tx, c.projectId, 'usd', NOW)))!.recoveredMinor).toBe(1500);
    // The first one reopened: its 10.00 is open again, and the 5.00 decided on the other stays decided.
    expect((await c.b.post(`${c.org.base}/discrepancies/${scanned!.id}/status`, { status: 'new', note: 'not billed after all' })).res.status).toBe(303);
    expect([await c.open(), await recovered(c), (await c.january())!.found.underMinor]).toEqual([1000, 500, 1500]);
  });

  it('usage said to be corrected before the invoice is not recovered while the other report still finds the line short', async () => {
    const c = await company('corrected');
    await c.upload(assure(5, 1000, 1000, ONE));
    const [own] = await c.rows();
    expect((await settle(c, own!.id, { resolution: 'usage_corrected', reference: '' })).res.status).toBe(303);
    expect([await c.open(), await recovered(c)]).toEqual([0, 1000]);
    await c.upload(await scan(6, { api: 1000 }, ONE));
    expect([await c.open(), await recovered(c), (await c.january())!.found.underMinor]).toEqual([1000, 0, 1000]);
    // The file's `recovered` column adds up to the same: nothing, while the amount is open in the other one.
    expect((await c.csvRows('discrepancies.csv?preamble=0')).map((l) => l.split(',')).map((l) => [l[0], l[18]]).sort()).toEqual((await c.rows()).map((r) => [r.id, r.id === own!.id ? '0.00' : '']).sort());
    await c.upload(await scan(7, { api: 900 }, ONE)); // and now it does not
    expect([await c.open(), await recovered(c), (await c.january())!.found.underMinor]).toEqual([0, 1000, 1000]);
  });

  it('what a scan finds cannot be settled as corrected usage: its invoice is final', async () => {
    const c = await company('final');
    await c.upload(await scan(5, { api: 1000 }, ONE));
    const [found] = await c.rows();
    const page = await c.b.get(`${c.org.base}/discrepancies/${found!.id}`);
    expect([page.text.includes('value="invoiced"'), page.text.includes('value="usage_corrected"')]).toEqual([true, false]);
    const refused = await settle(c, found!.id, { resolution: 'usage_corrected', reference: '' });
    expect([refused.res.status, refused.text.includes('on an invoice that is already final')]).toEqual([400, true]);
    const bulk = await c.b.post(`${c.org.base}/discrepancies/bulk`, { id: found!.id, status: 'recovered', resolution: 'usage_corrected', note: '' });
    expect([bulk.res.status, text(bulk.text).includes('1 of these issues was found by a Stripe scan on invoices that are already final')]).toEqual([400, true]);
    expect([await c.open(), await recovered(c)]).toEqual([1000, 0]);
    // One that a reconciliation found is offered it: its usage can still be sent before the invoice closes.
    await c.upload(assure(6, 1000, 1000, ONE));
    const own = (await c.rows()).find((r) => !r.from_scan)!;
    expect((await c.b.get(`${c.org.base}/discrepancies/${own.id}`)).text).toContain('value="usage_corrected"');
  });

  it('an uploaded scan cannot carry that decision in either: it arrives open, with a note', async () => {
    const c = await company('carriedin');
    const report = JSON.parse(await scan(5, { api: 1000 }, ONE)) as { discrepancies: object[] };
    Object.assign(report.discrepancies[0]!, { status: 'resolved', resolution: { kind: 'usage_corrected' } });
    await c.upload(JSON.stringify(report));
    expect([await c.open(), await recovered(c)]).toEqual([1000, 0]);
    const [row] = await c.read((tx) => tx.query<{ status: string; status_note: string }>('select status, status_note from discrepancies'));
    expect([row!.status, row!.status_note]).toEqual(['open', expect.stringContaining('marked this usage corrected. A Stripe scan found this on an invoice that is already final')]);
  });

  it('settled that way all the same, and found by a later scan, it is open again: 10.00 to bill, and nothing recovered', async () => {
    const c = await company('reopened');
    await c.upload(await scan(5, { api: 1000 }, ONE));
    await c.read((tx) => tx.query("update discrepancies set status = 'resolved', resolution = 'usage_corrected', recovered_minor = 1000, settled_minor = 1000, status_at = now()"));
    const r = await c.upload(await scan(6, { api: 1000 }, ONE));
    const [found] = await c.rows();
    expect(r.reopened).toEqual([{ id: found!.id, customer: 'cus_a', reason: expect.stringContaining('A later Stripe scan still finds it on the final invoice'), impactMinor: 1000, confidence: 'confirmed' }]);
    expect([await c.open(), await recovered(c), (await c.csvRows('charges.csv?preamble=0')).length]).toEqual([1000, 0, 1]);
    // Any other decision is the person's, and a scan leaves it.
    await settle(c, found!.id);
    expect([(await c.upload(await scan(7, { api: 1000 }, ONE))).reopened, await c.open(), await recovered(c)]).toEqual([[], 0, 1000]);
  });

  it('what was settled is kept past the retention while a scan still finds the line short, and goes with that finding', async () => {
    const c = await company('retained');
    await hub.db.system((tx) => tx.query('update organizations set retention_days = 30 where id = $1', [c.org.orgId]));
    await c.upload(assure(5, 1000, 1000, ONE));
    await c.upload(await scan(5, { api: 1000 }, ONE));
    const own = (await c.rows()).find((r) => !r.from_scan)!;
    await settle(c, own.id);
    expect([await c.open(), await recovered(c)]).toEqual([0, 1000]);
    // Scans go on finding the line; the reconciliation of January is not run again.
    const seen = (scanned: string, rest: string) => c.read((tx) => tx.query('update discrepancies set last_seen_at = case when from_scan then $1::timestamptz else $2::timestamptz end', [scanned, rest]));
    await seen('2026-03-08T00:00:00Z', '2026-02-05T00:00:00Z');
    await purgeExpired(hub.db, new Date('2026-03-10T00:00:00Z'));
    expect((await c.rows()).map((r) => [r.from_scan, r.status, r.counted_in])).toEqual([[false, 'resolved', null], [true, 'open', own.id]]);
    expect([await c.open(), await recovered(c), (await c.csvRows('charges.csv?preamble=0')).length]).toEqual([0, 1000, 0]);
    // The scan's was not seen for as long either: both go.
    await purgeExpired(hub.db, new Date('2026-04-10T00:00:00Z'));
    await purgeExpired(hub.db, new Date('2026-04-10T00:00:00Z'));
    expect(await c.rows()).toEqual([]);
  });

  it('and so is each settled finding about its lines, not only the one it is shown beside', async () => {
    const c = await company('each');
    await hub.db.system((tx) => tx.query('update organizations set retention_days = 30 where id = $1', [c.org.orgId]));
    // A scan finds 100 units missing on one line and 60 on another; both are billed by hand. The month's reconciliation finds 200.
    const two: Invoices = { in_1: [{ id: 'il_1', quantity: 400 }, { id: 'il_2', quantity: 440, meter: 'up' }] };
    await c.upload(await scan(5, { api: 500, up: 500 }, two));
    for (const f of await c.rows()) await settle(c, f.id);
    await c.upload(assure(6, 1040, null, two));
    expect([await c.open(), await recovered(c)]).toEqual([400, 1600]);
    await c.read((tx) => tx.query("update discrepancies set last_seen_at = case when from_scan then '2026-02-05'::timestamptz else '2026-03-08'::timestamptz end"));
    await purgeExpired(hub.db, new Date('2026-03-10T00:00:00Z'));
    expect([(await c.rows()).length, await c.open(), await recovered(c)]).toEqual([3, 400, 1600]);
  });

  it('what was counted in a finding that is deleted is counted again, less what was settled', async () => {
    const c = await company('again');
    await hub.db.system((tx) => tx.query('update organizations set retention_days = 30 where id = $1', [c.org.orgId]));
    // Two lines lack 100 units each, and the reconciliation finds 150 of the 200. One line is billed by hand.
    const two: Invoices = { in_1: [{ id: 'il_1', quantity: 400 }, { id: 'il_2', quantity: 400, meter: 'up' }] };
    await c.upload(await scan(5, { api: 500, up: 500 }, two));
    await c.upload(assure(6, 950, null, two));
    const [, one, other] = await c.rows();
    await settle(c, one!.id);
    expect([await c.open(), await recovered(c)]).toEqual([1000, 1000]);
    // The other line's finding is past the retention, the reconciliation's is not.
    await c.read((tx) => tx.query("update discrepancies set last_seen_at = case when id = $1 then '2026-02-05'::timestamptz else '2026-03-08'::timestamptz end", [other!.id]));
    await purgeExpired(hub.db, new Date('2026-03-10T00:00:00Z'));
    expect([(await c.rows()).length, await c.open(), await recovered(c)]).toEqual([2, 500, 1000]);
  });

  it('what was billed for a finding stays billed when a later report finds less of it', async () => {
    const c = await company('shrank');
    // 100 units missing on the line, billed by hand; the next scan finds 40. The reconciliation finds 130 in all.
    await c.upload(await scan(5, { api: 1000 }, { in_1: [{ id: 'il_1', quantity: 900 }] }));
    await settle(c, (await c.rows())[0]!.id);
    await c.upload(await scan(6, { api: 940 }, { in_1: [{ id: 'il_1', quantity: 900 }] }));
    await c.upload(assure(7, 1030, null, { in_1: [{ id: 'il_1', quantity: 900 }] }));
    expect([await c.open(), await recovered(c)]).toEqual([300, 1000]);
    // A line beside it that lacks 150 units is open in full: what was billed was for the first.
    const two: Invoices = { in_1: [{ id: 'il_1', quantity: 900 }, { id: 'il_2', quantity: 400, meter: 'up' }] };
    await c.upload(await scan(8, { api: 940, up: 550 }, two));
    await c.upload(assure(9, 1400, null, two));
    expect([await c.open(), await recovered(c)]).toEqual([1500, 1000]);
  });

  it('a finding settled for what another left of it keeps that part, settled alone or with others', async () => {
    const c = await company('together');
    // 100 units missing on one line, billed by hand. The reconciliation finds 130: the 30 are written off, from the list.
    const two: Invoices = { in_1: [{ id: 'il_1', quantity: 400 }, { id: 'il_2', quantity: 400, meter: 'up' }] };
    await c.upload(await scan(5, { api: 500, up: 400 }, two));
    await settle(c, (await c.rows())[0]!.id);
    await c.upload(assure(6, 930, null, two));
    expect(await c.open()).toBe(300);
    const own = (await c.rows()).find((x) => !x.from_scan)!;
    const [owner] = await hub.db.system((tx) => tx.query<{ id: string }>('select id from users where email = $1', ['owner@together.test']));
    await c.read((tx) => bulkSetStatus(tx, c.org.orgId, c.projectId, owner!.id, { ids: [own.id] }, { status: 'resolved', resolution: 'written_off', note: 'small' }));
    expect(await c.open()).toBe(0);
    // The scan finds 40 on the first line now, and 150 on the other: 100 and 150 in all, of which 130 are settled.
    await c.upload(await scan(7, { api: 440, up: 550 }, two));
    expect([await c.open(), await recovered(c)]).toEqual([1200, 1000]);
  });

  it('a settled finding nothing points to any more, or an open one, goes at the retention limit', async () => {
    const c = await company('expired');
    await hub.db.system((tx) => tx.query('update organizations set retention_days = 30 where id = $1', [c.org.orgId]));
    await c.upload(assure(5, 1000, 1000, ONE));
    await c.upload(await scan(5, { api: 1000 }, ONE));
    const own = (await c.rows()).find((r) => !r.from_scan)!;
    await c.read((tx) => tx.query("update discrepancies set last_seen_at = case when from_scan then '2026-03-08'::timestamptz else '2026-02-05'::timestamptz end"));
    // Open in both: the scan's carries the amount from then on.
    await purgeExpired(hub.db, new Date('2026-03-10T00:00:00Z'));
    expect((await c.rows()).map((r) => [r.id === own.id, r.counted_in])).toEqual([[false, null]]);
    expect(await c.open()).toBe(1000);
    // And one a scan no longer finds holds nothing back.
    const gone = await company('gone');
    await hub.db.system((tx) => tx.query('update organizations set retention_days = 30 where id = $1', [gone.org.orgId]));
    await gone.upload(assure(5, 1000, 1000, ONE));
    await gone.upload(await scan(5, { api: 1000 }, ONE));
    await settle(gone, (await gone.rows()).find((r) => !r.from_scan)!.id);
    await gone.read((tx) => tx.query("update discrepancies set still_detected = not from_scan, last_seen_at = case when from_scan then '2026-03-08'::timestamptz else '2026-02-05'::timestamptz end"));
    await purgeExpired(hub.db, new Date('2026-03-10T00:00:00Z'));
    expect((await gone.rows()).map((r) => r.from_scan)).toEqual([true]);
  });

  it('a decision waiting for a second person stays where it was made, and is approved there', async () => {
    const c = await company('second');
    const b2 = await new hub.Browser().signIn('second@second.test');
    await hub.db.system(async (tx) => {
      await tx.query('update organizations set require_second_approval = true where id = $1', [c.org.orgId]);
      await tx.query("insert into memberships (org_id, user_id, role) select $1, id, 'member' from users where email = 'second@second.test'", [c.org.orgId]);
    });
    await c.upload(await scan(5, { api: 1000 }, ONE));
    const [scanned] = await c.rows();
    await settle(c, scanned!.id);
    await c.upload(assure(6, 1000, 1000, ONE));
    expect(await c.open()).toBe(1000);
    expect((await c.rows()).map((r) => r.counted_in)).toEqual([scanned!.id, null]);
    expect((await b2.post(`${c.org.base}/discrepancies/${scanned!.id}/approve`, { note: '' })).res.status).toBe(303);
    expect([await c.open(), await recovered(c)]).toEqual([0, 1000]);

    // Proposed on the scan's, then found to be more: the larger one is open, and the proposal can still be approved.
    const d = await company('secondmore');
    await hub.db.system(async (tx) => {
      await tx.query('update organizations set require_second_approval = true where id = $1', [d.org.orgId]);
      await tx.query("insert into memberships (org_id, user_id, role) select $1, id, 'member' from users where email = 'second@second.test'", [d.org.orgId]);
    });
    await d.upload(await scan(5, { api: 1000 }, ONE));
    const [proposed] = await d.rows();
    await settle(d, proposed!.id);
    await d.upload(assure(6, 1050, 1050, ONE));
    expect([await d.open(), (await d.rows())[1]!.counted_in]).toEqual([1500, (await d.rows())[0]!.id]);
    expect((await b2.post(`${d.org.base}/discrepancies/${proposed!.id}/approve`, { note: '' })).res.status).toBe(303);
    expect([await d.open(), await recovered(d)]).toEqual([500, 1000]);
    expect((await d.rows()).map((r) => [r.counted_in, r.part_counted_in])).toEqual([[null, proposed!.id], [null, null]]);
  });

  it('the materiality rule accepts it once, and adds up to what was found once', async () => {
    const c = await company('small');
    await c.read((tx) => tx.query("update projects set materiality_minor = 1500, materiality_currency = 'usd', auto_accept_small = true"));
    await c.upload(await scan(5, { api: 1000 }, ONE));
    await c.upload(assure(6, 1000, 1000, ONE));
    expect(await c.open()).toBe(0);
    const close = await c.read((tx) => closeSummary(tx, c.projectId, { start: new Date(january.start), end: new Date(january.end) }, NOW, NO_THRESHOLD));
    expect([close!.outcomes.writtenOffUnderMinor, close!.found.underMinor]).toEqual([1000, 1000]);
  });
});

/** A hub of their own: one address may ask for 30 sign-in links, and the tests above use them up. */
const freshHub = () => beforeAll(async () => { await hub.db.close(); hub = await startHub({ now: () => NOW }); }, 60_000);

describe('a customer who joined on the 10th: their invoice line covers 10 January to 1 February', () => {
  freshHub();
  const LATE: Invoices = { in_jan: [{ id: 'il_jan', quantity: 900, from: JAN + 9 * 86_400 }] };
  const signOff = (c: Awaited<ReturnType<typeof company>>, note: string) =>
    c.read(async (tx) => signOffPeriod(tx, c.org.orgId, c.projectId, (await tx.query<{ id: string }>('select id from users limit 1'))[0]!.id, { start: new Date(january.start), end: new Date(january.end) }, note, NOW, NO_THRESHOLD));
  const decide = (c: Awaited<ReturnType<typeof company>>, id: string) =>
    c.b.post(`${c.org.base}/discrepancies/${id}/status`, { status: 'recovered', resolution: 'invoiced', reference: 'in_fix', recovered: '', note: '' });

  it('a decision is waiting on the scan\'s finding, which carries the amount: January\'s close has it, and needs a note', async () => {
    const c = await company('joinedwaiting');
    await hub.db.system((tx) => tx.query('update organizations set require_second_approval = true where id = $1', [c.org.orgId]));
    await c.upload(await scan(5, { api: 1000 }, LATE));
    const [scanned] = await c.rows();
    await decide(c, scanned!.id);
    await c.upload(assure(6, 1000, 1000, LATE));
    expect((await c.rows()).map((r) => r.counted_in)).toEqual([scanned!.id, null]);
    const close = (await c.january())!;
    expect([await c.open(), close.open.count, close.found.underMinor, close.byCustomer[0]!.confirmedUnderMinor]).toEqual([1000, 1, 1000, 1000]);
    await expect(signOff(c, '')).rejects.toThrow('1 confirmed issue is still open for this period');
    const period = encodeURIComponent(`${new Date(january.start).toISOString()}/${new Date(january.end).toISOString()}`);
    expect((await c.b.get(`${c.org.base}/discrepancies?active=1&period=${period}`)).text).toContain(scanned!.id);
    expect(text((await c.b.get(`${c.org.base}/discrepancies/${scanned!.id}`)).text)).toContain('Counted in the close of January 2026');
    expect((await c.read((tx) => trend(tx, c.projectId)))[0]!.found).toBe(1000);
  });

  it('the scan\'s finding is settled: January found and recovered it, also once the reconciliation no longer does', async () => {
    const c = await company('joinedsettled');
    await c.upload(await scan(5, { api: 1000 }, LATE));
    await decide(c, (await c.rows())[0]!.id);
    await c.upload(assure(6, 1000, 1000, LATE));
    const of = async () => { const s = (await c.january())!; return [s.found.underMinor, s.outcomes.billedAfterMinor, s.open.confirmedUnderMinor]; };
    expect(await of()).toEqual([1000, 1000, 0]);
    await signOff(c, '');
    const fixed: Invoices = { ...LATE, in_fix: [{ id: 'il_fix', quantity: 100, from: JAN + 9 * 86_400 }] };
    expect((await c.upload(assure(7, 1000, 1000, fixed))).noLongerDetected).toBe(1);
    expect(await of()).toEqual([1000, 1000, 0]);
  });

  it('the scan found more: the larger amount is in January\'s close', async () => {
    const c = await company('joinedmore');
    await c.upload(await scan(5, { api: 1050 }, LATE));
    await c.upload(assure(6, 1000, 1000, LATE));
    expect([await c.open(), (await c.january())!.open.confirmedUnderMinor]).toEqual([1500, 1500]);
    await expect(signOff(c, '')).rejects.toThrow('still open for this period');
  });

  it('the scan\'s finding stays in January once nothing ties it to the reconciliation any more', async () => {
    const c = await company('joinedopposite');
    await c.upload(await scan(5, { api: 1000 }, LATE));
    await c.upload(assure(6, 800, 1000, LATE));
    expect((await c.january())!.open.confirmedUnderMinor).toBe(1000);
    expect((await c.rows()).filter((x) => x.conflicts_with !== null)).toHaveLength(2);
    // The records are loaded again, and the reconciliation finds nothing on the line.
    await c.upload(assure(7, 900, 900, LATE));
    expect((await c.rows()).filter((x) => x.conflicts_with !== null || (!x.from_scan && x.still_detected))).toEqual([]);
    expect([await c.open(), (await c.january())!.open.confirmedUnderMinor]).toEqual([1000, 1000]);
  });
});

describe('two findings about one line that say the opposite', () => {
  it('records of 800, 900 billed, 1,000 counted: both amounts stay, each says so, and neither is proposed for billing', async () => {
    const c = await company('opposite');
    await c.upload(await scan(5, { api: 1000 }, ONE));
    expect(await c.csvRows('charges.csv?preamble=0')).toHaveLength(1);
    const r = await c.upload(assure(6, 800, 1000, ONE));
    const o = await c.read((tx) => overview(tx, c.projectId));
    expect([o.confirmedUnderMinor, o.potentialOverMinor + o.confirmedOverMinor]).toEqual([1000, 1000]);
    const over = (await c.rows()).find((x) => x.minor < 0)!;
    const scanned = (await c.rows()).find((x) => x.from_scan)!;
    expect([over.counted_in, over.conflicts_with, scanned.counted_in, scanned.conflicts_with]).toEqual([null, scanned.id, null, over.id]);
    expect(r.newIds).toContain(over.id);
    for (const id of [over.id, scanned.id]) expect(text((await c.b.get(`${c.org.base}/discrepancies/${id}`)).text)).toContain('Another issue says the opposite.');
    expect(await c.csvRows('charges.csv?preamble=0')).toEqual([]);
    expect((await c.b.get(`${c.org.base}/charges.csv`)).text).toContain('Left out for 1 customer (cus_a): another issue about the same invoice line says the opposite.');
    // Once someone says the over-billing is not an issue, the charge is proposed again.
    await c.b.post(`${c.org.base}/discrepancies/${over.id}/status`, { status: 'false_positive', note: 'the records had not loaded' });
    expect(await c.csvRows('charges.csv?preamble=0')).toHaveLength(1);
    expect((await c.rows()).map((x) => x.conflicts_with)).toEqual((await c.rows()).map(() => null));
  });
});

describe('one kind of report says nothing about what the other found', () => {
  it('a scan\'s finding stored without saying so is one again when the scan finds it again', async () => {
    const c = await company('oldrow');
    await c.upload(await scan(5, { api: 1000 }, ONE));
    await c.read((tx) => tx.query('update discrepancies set from_scan = false'));
    await c.upload(await scan(6, { api: 1000 }, ONE));
    await c.upload(assure(7, 1000, 1000, ONE));
    expect(await c.open()).toBe(1000);
    // Still there beside the reconciliation's, which is not its successor.
    expect((await c.rows()).map((r) => [r.from_scan, r.still_detected, r.counted_in !== null])).toEqual([[false, true, false], [true, true, true]]);
  });

  it('a reconciliation that does not repeat a scan\'s finding leaves it open, and the other way round', async () => {
    const c = await company('kinds');
    await c.upload(await scan(5, { api: 1000 }, ONE));
    // Records compared with the provider's count only: this run reads no invoice, so it cannot see what the line lacks.
    const usageOnly = JSON.parse(assure(6, 1000, 1000, {})) as { discrepancies: unknown[]; invoices?: unknown };
    const r = await c.upload(JSON.stringify({ ...usageOnly, discrepancies: [] }));
    expect([r.noLongerDetected, await c.open()]).toEqual([0, 1000]);
    await c.upload(assure(7, 1000, 1000, ONE));
    const late = await c.upload(await scan(8, { api: 900 }, ONE)); // usage cancelled after the invoice: the scan sees no gap now
    expect(late.noLongerDetected).toBe(1);
    expect((await c.rows()).map((x) => [x.from_scan, x.still_detected, x.counted_in])).toEqual([[false, true, null], [true, false, null]]);
    expect(await c.open()).toBe(1000);
  });

  it('a finding the reconciliation withdraws leaves the scan\'s counted, as a scan of the line still shows it', async () => {
    const c = await company('withdrawn');
    await c.upload(await scan(5, { api: 1000 }, ONE));
    await c.upload(assure(6, 1000, 1000, ONE));
    const r = await c.upload(assure(7, 900, 900, ONE));
    expect([r.noLongerDetected, await c.open()]).toEqual([1, 1000]);
    expect((await c.rows()).map((x) => [x.from_scan, x.still_detected, x.counted_in])).toEqual([[false, false, null], [true, true, null]]);
  });

  it('the one that carries the amount is deleted: the other is counted again', async () => {
    const c = await company('deleted');
    await c.upload(await scan(5, { api: 1000 }, ONE));
    await c.upload(assure(6, 1000, 1000, ONE));
    await c.read((tx) => tx.query('delete from discrepancies where not from_scan'));
    expect(await c.read(async (tx) => (await overview(tx, c.projectId)).confirmedUnderMinor)).toBe(1000);
  });
});

describe('countOnce', () => {
  const f = (id: string, scan: boolean, size: number, lines: string[], over: Partial<Countable> = {}): Countable =>
    ({ id, scan, sign: 1, size: BigInt(size), rank: 2, state: 'open', dismissed: false, settled: null, settledAt: null, pending: false, elsewhere: 0n, lines, period: 'jan', countedPeriod: null, ...over });
  /** What is counted of each, and where the rest is. */
  const of = (...xs: Countable[]) => {
    const out = countOnce(xs);
    return Object.fromEntries(xs.map((x) => { const c = out.get(x.id); return [x.id, c?.countedIn ? `in ${c.countedIn}` : c?.partCountedIn ? `${c.counted}, rest in ${c.partCountedIn}` : Number(c?.counted ?? x.size)]; }));
  };

  it('only a shared line ties two findings together, never an equal amount or a kind of its own', () => {
    expect(of(f('a', false, 10, ['i/1']), f('s', true, 10, ['i/2']))).toEqual({ a: 10, s: 10 });
    expect(of(f('a', false, 10, ['i/1']), f('b', false, 10, ['i/1']))).toEqual({ a: 10, b: 10 });
    expect(of(f('a', false, 10, []), f('s', true, 10, []))).toEqual({ a: 10, s: 10 });
    expect(of(f('a', false, 10, ['i/1']), f('s', true, 10, ['i/1']))).toEqual({ a: 10, s: 'in a' });
  });
  it('several events of one line are together what the scan found', () => {
    expect(of(f('e1', false, 4, ['i/1']), f('e2', false, 6, ['i/1']), f('s', true, 10, ['i/1']))).toEqual({ e1: 4, e2: 6, s: 'in e2' });
    expect(of(f('e1', false, 4, ['i/1']), f('e2', false, 3, ['i/1']), f('s', true, 10, ['i/1']))).toEqual({ e1: 'in s', e2: 'in s', s: 10 });
  });
  it('an estimate never takes the place of a confirmed amount, however large, and what it has beyond it stays an estimate', () => {
    expect(of(f('a', false, 90, ['i/1'], { rank: 1 }), f('s', true, 10, ['i/1']))).toEqual({ a: '80, rest in s', s: 10 });
  });
  it('one that could not be priced is counted in one that was, and of two that were not, one is left', () => {
    expect(of(f('a', false, 0, ['i/1']), f('s', true, 10, ['i/1']))).toEqual({ a: 'in s', s: 10 });
    expect(of(f('a', false, 10, ['i/1']), f('s', true, 0, ['i/1']))).toEqual({ a: 10, s: 'in a' });
    expect(of(f('a', false, 0, ['i/1']), f('s', true, 0, ['i/1']))).toEqual({ a: 0, s: 'in a' });
  });
  it('what was decided stays where it was, in the order it was', () => {
    const settled = { state: 'settled' as const };
    expect(of(f('a', false, 15, ['i/1']), f('s', true, 10, ['i/1'], settled))).toEqual({ a: '5, rest in s', s: 10 });
    expect(of(f('e1', false, 4, ['i/1'], settled), f('e2', false, 3, ['i/1']), f('s', true, 10, ['i/1']))).toEqual({ e1: 4, e2: 'in s', s: '6, rest in e1' });
    expect(of(f('a', false, 15, ['i/1'], { ...settled, settledAt: 2, elsewhere: 10n }), f('s', true, 10, ['i/1'], { ...settled, settledAt: 1 }))).toEqual({ a: '5, rest in s', s: 10 });
    expect(of(f('a', false, 15, ['i/1'], { ...settled, settledAt: 2, elsewhere: 10n }), f('s', true, 10, ['i/1']))).toEqual({ a: '5, rest in s', s: 10 });
  });
  it('what was settled here stays what it was, whatever each is worth since', () => {
    const settled = (size: number, at: number) => ({ state: 'settled' as const, settled: BigInt(size), settledAt: at });
    // 30 billed on one finding, 20 on the other for what it had beyond it. Both shrink: nothing is open, and what was billed was.
    expect(of(f('a', false, 30, ['i/1', 'i/2'], settled(30, 1)), f('s', true, 20, ['i/2'], settled(20, 2)), f('t', true, 10, ['i/1']))).toEqual({ a: 30, s: 20, t: 'in a' });
    // 5 of 30 settled, the rest on the scan's. Found at 10 now, beside another of 30: 40 less 30.
    expect(of(f('a', false, 10, ['i/1'], settled(5, 2)), f('b', false, 30, ['i/1']), f('s', true, 25, ['i/1'], settled(25, 1)))).toEqual({ a: '5, rest in s', b: '10, rest in s', s: 25 });
  });
  it('the other direction is other money, and the two contradict each other', () => {
    const [over, under] = [f('a', false, 10, ['i/1'], { sign: -1 }), f('s', true, 10, ['i/1'])];
    expect(of(over, under)).toEqual({ a: 10, s: 10 });
    expect([...countOnce([over, under])].map(([id, c]) => [id, c.conflictsWith])).toEqual([['a', 's'], ['s', 'a']]);
    expect(countOnce([{ ...over, state: 'settled', dismissed: true }, under]).get('s')?.conflictsWith).toBeUndefined();
    expect(countOnce([{ ...over, state: 'settled' }, under]).get('s')?.conflictsWith).toBe('a');
    // The reconciliation found the shortfall as well: the scan says nothing new, and nothing against the other.
    expect(countOnce([over, under, f('b', false, 10, ['i/1'])]).get('a')?.conflictsWith).toBeUndefined();
  });

  it('for any set of findings: together they are worth the larger of the two sides, confirmed and in all, whatever was decided and in any order', () => {
    let seed = startAt(7);
    const rand = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return Math.floor((seed / 0x7fffffff) * n); };
    const sum = (xs: Countable[], by: (x: Countable) => bigint = (x) => x.size) => xs.reduce((t, x) => t + by(x), 0n);
    const most = (a: bigint, b: bigint) => (a > b ? a : b);
    for (let n = 0; n < cases(4000); n++) {
      // All about one line and in one direction, or spread over three lines and both.
      const one = rand(2) === 0;
      const set = Array.from({ length: 2 + rand(5) }, (_, i) => f(`d${i}`, rand(2) === 1, rand(5) * 100, one ? ['i/1'] : Array.from({ length: 1 + rand(2) }, () => `i/${rand(3)}`), { rank: rand(3), sign: one || rand(3) ? 1 : -1 }));
      let now = set;
      for (let step = 0; step < 4; step++) {
        const out = countOnce(now);
        const at = JSON.stringify(now, (_, v) => (typeof v === 'bigint' ? Number(v) : v));
        const counted = (x: Countable) => out.get(x.id)?.counted ?? x.size;
        for (const x of now) {
          const c = out.get(x.id);
          expect(counted(x) >= 0n && counted(x) <= x.size, at).toBe(true);
          const other = now.find((y) => y.id === (c?.countedIn ?? c?.partCountedIn));
          if (other) expect([other.scan, other.sign, out.get(other.id)?.countedIn], at).toEqual([!x.scan, x.sign, undefined]);
          if (counted(x) < x.size) expect(other, at).toBeDefined();
        }
        if (one) {
          const side = (scan: boolean, rank: number) => sum(now.filter((x) => x.scan === scan && x.rank >= rank));
          expect(sum(now, counted), at).toBe(most(side(false, 0), side(true, 0)));
          if (now.every((x) => x.state === 'open')) for (const rank of [2, 1]) expect(sum(now.filter((x) => x.rank >= rank), counted), at).toBe(most(side(false, rank), side(true, rank)));
        }
        expect(new Map([...countOnce([...now].reverse())].sort()), at).toEqual(new Map([...out].sort()));
        // Someone decides one that carries an amount, or reopens one; what is decided is then what it counted.
        const pick = now[rand(now.length)]!;
        if (out.get(pick.id)?.countedIn) continue;
        const decided = pick.state === 'settled' ? { state: 'open' as const, settled: null, settledAt: null, elsewhere: 0n } : { state: 'settled' as const, settled: counted(pick), settledAt: step, elsewhere: pick.size - counted(pick) };
        const before = new Map(now.map((x) => [x.id, counted(x)]));
        now = now.map((x) => (x.id === pick.id ? { ...x, ...decided } : x));
        const after = countOnce(now);
        for (const x of now) if (x.state === 'settled') expect(after.get(x.id)?.counted ?? x.size, `${at} then ${pick.id}`).toBe(before.get(x.id));
      }
    }
  });
});
