/**
 * What a project's pages compare across billing periods, with a daily Stripe scan running beside the monthly
 * reconciliation; and what "found" holds once a report takes a finding back. (2026-12-16 review.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { closeCsv, closeSummary } from '../src/close.js';
import { customerDetail, trend } from '../src/queries.js';
import { ingestReport } from '../src/reports.js';
import { NO_THRESHOLD } from '../src/totals.js';
import { startHub } from './helpers.js';

const NOW = new Date('2026-12-16T00:00:00Z');
const month = (m: number) => ({ start: new Date(Date.UTC(2026, m - 1, 1)).toISOString(), end: new Date(Date.UTC(2026, m, 1)).toISOString() });
interface C { customer: string; used: number; invoicedMinor?: number | null }
interface F { n: number; minor: number; confidence?: string }
const money = (minor: number) => (minor / 100).toFixed(2);
/** Every unit costs 0.10. */
const report = (period: { start: string; end: string }, generatedAt: string, customers: C[], findings: F[] = [], plan = 'std') => JSON.stringify({
  version: 1, generatedAt, period, plan, currency: 'usd', minorUnitDigits: 2, sources: {},
  summary: { customers: customers.length, ledgerRecords: 1, ledgerUnits: '10', billedUnits: null, discrepancies: findings.length, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  customers: customers.map((c) => ({ customer: c.customer, plan: 'std', ledgerUsage: String(c.used), billedUsage: null, billedSource: null, invoicedUsage: null, expectedChargeMinor: c.used * 10, expectedCharge: money(c.used * 10), invoicedTotalMinor: c.invoicedMinor ?? null })),
  discrepancies: findings.map((f) => ({
    id: `disc_${String(f.n).padStart(16, '0')}`, category: f.minor > 0 ? 'missing_usage' : 'duplicate_usage', cause: 'never_sent', confidence: f.confidence ?? 'confirmed', severity: 'high', customer: customers[0]?.customer ?? 'a', period,
    title: `Finding ${f.n}`, expected: '10', actual: '0', measure: 'units', units: '10', impact: { amountMinor: f.minor, amount: money(f.minor), currency: 'usd', direction: f.minor > 0 ? 'under_billed' : 'over_billed', method: 'm' },
    evidence: [], detectedAt: generatedAt, status: 'open',
  })),
  noLongerDetected: [], newSincePrevious: [], warnings: [], notChecked: [], compared: [],
});
/** A scan on this day: the 95 days before it, and no customer's usage. */
const scan = (day: Date) => report({ start: new Date(day.getTime() - 95 * 86_400_000).toISOString(), end: day.toISOString() }, day.toISOString(), [], [], 'stripe scan');

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ now: () => NOW }); }, 60_000);
async function company(name: string) {
  const b = await new hub.Browser().signIn(`owner@${name}.test`);
  const org = await b.setUp(name);
  const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
  const projectId = p!.id;
  return {
    b, org, projectId, upload: (body: string) => ingestReport(hub.db, { orgId: org.orgId, projectId }, body, { now: NOW }),
    read: <T>(f: (tx: Parameters<Parameters<typeof hub.db.tenant>[1]>[0]) => Promise<T>) => hub.db.tenant(org.orgId, f),
  };
}
const at = (m: number, d: number) => new Date(Date.UTC(2026, m - 1, d));

describe('usage that drops or stops', () => {
  const USED: C[] = [{ customer: 'a', used: 1000 }, { customer: 'b', used: 1000 }, { customer: 'c', used: 1000 }];

  it('is still noticed with six daily scans between two months', async () => {
    const c = await company('dropped');
    await c.upload(report(month(9), at(10, 2).toISOString(), USED));
    for (let d = 3; d < 9; d++) await c.upload(scan(at(10, d)));
    const r = await c.upload(report(month(11), at(12, 2).toISOString(), [{ customer: 'a', used: 1000 }, { customer: 'b', used: 100 }]));
    expect(r.anomalies.map((x) => [x.customer, x.kind, x.previous])).toEqual([['b', 'dropped', '1000'], ['c', 'stopped', '1000']]);
  });

  it('is never read into a scan, which holds nobody\'s usage', async () => {
    const c = await company('noscan');
    await c.upload(report(month(6), at(7, 2).toISOString(), USED)); // ended before the window of the scan below began
    expect((await c.upload(scan(at(12, 10)))).anomalies).toEqual([]);
    expect(await c.read((tx) => tx.query('select 1 from usage_anomalies'))).toEqual([]);
  });
});

it('a customer\'s page keeps their billing periods with sixty daily scans after them', async () => {
  const c = await company('history');
  for (const m of [5, 6]) await c.upload(report(month(m), at(m + 1, 2).toISOString(), [{ customer: 'a', used: 100 * m }]));
  for (let d = 0; d < 60; d++) await c.upload(scan(new Date(at(10, 10).getTime() + d * 86_400_000)));
  const x = await c.read((tx) => customerDetail(tx, c.projectId, 'a'));
  expect(x.periods.map((p) => p.ledgerUsage)).toEqual(['600', '500']);
});

describe('what a period found', () => {
  const read = async (c: Awaited<ReturnType<typeof company>>) => {
    const s = (await c.read((tx) => closeSummary(tx, c.projectId, { start: new Date(month(11).start), end: new Date(month(11).end) }, NOW, NO_THRESHOLD)))!;
    const t = (await c.read((tx) => trend(tx, c.projectId))).at(-1)!;
    expect([t.found, t.over]).toEqual([s.found.underMinor, s.found.overMinor]);
    return { found: [s.found.underMinor, s.found.overMinor], rates: [s.rates.foundBp, s.rates.overBp], open: s.open.confirmedUnderMinor };
  };
  const used: C[] = [{ customer: 'a', used: 10_000, invoicedMinor: 100_000 }];

  it('is nothing once a corrected report takes it back, and still holds what someone settled', async () => {
    const c = await company('takenback');
    await c.upload(report(month(11), at(12, 2).toISOString(), used, [{ n: 1, minor: 10_000 }, { n: 2, minor: -4_000 }, { n: 3, minor: 2_500 }]));
    expect(await read(c)).toEqual({ found: [12_500, 4_000], rates: [1250, 400], open: 12_500 });
    const settled = await c.b.post(`${c.org.base}/discrepancies/disc_0000000000000003/status`, { status: 'recovered', resolution: 'usage_corrected', recovered: '', reference: '', note: '' });
    expect(settled.res.status).toBe(303);
    // The export was wrong: with the right one nothing is missing. Only the one somebody corrected stays found.
    await c.upload(report(month(11), at(12, 3).toISOString(), used));
    expect(await read(c)).toEqual({ found: [2_500, 0], rates: [250, 0], open: 0 });
  });
});

it('the close file adds up what was invoiced below and above the plan apart, over the customers whose invoices were read', async () => {
  const c = await company('apart');
  await c.upload(report(month(11), at(12, 2).toISOString(), [{ customer: 'less', used: 1000, invoicedMinor: 5_000 }, { customer: 'more', used: 1000, invoicedMinor: 15_000 }, { customer: 'unread', used: 1000, invoicedMinor: null }]));
  const s = (await c.read((tx) => closeSummary(tx, c.projectId, { start: new Date(month(11).start), end: new Date(month(11).end) }, NOW, NO_THRESHOLD)))!;
  const rows = closeCsv(s).trim().split('\n').map((l) => l.split(','));
  const col = (name: string) => rows[0]!.indexOf(name);
  const of = (customer: string) => { const r = rows.find((x) => x[col('customer')] === customer)!; return [r[col('expected')], r[col('invoiced')], r[col('invoiced_below_expected')], r[col('invoiced_above_expected')]]; };
  // 100.00 expected of each. Before: the total said "-100.00", the unread customer's, with the other two cancelled out.
  expect([of('less'), of('more'), of('unread'), of('TOTAL')]).toEqual([['100.00', '50.00', '50.00', '0.00'], ['100.00', '150.00', '0.00', '50.00'], ['100.00', '', '', ''], ['300.00', '200.00', '50.00', '50.00']]);
});
