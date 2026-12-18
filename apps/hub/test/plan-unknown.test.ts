/**
 * A customer whose plan a run could not tell has an expected charge at a plan that may not be theirs (`priceUnknown` in
 * the report). No page or file compares their invoice with it: a customer charged rightly on another plan was shown as
 * invoiced hundreds more than expected.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { closeSummary } from '../src/close.js';
import { customers } from '../src/queries.js';
import { NO_THRESHOLD } from '../src/totals.js';
import { startHub } from './helpers.js';

const period = { start: '2026-01-01T00:00:00.000Z', end: '2026-02-01T00:00:00.000Z' };
const NOW = new Date('2026-02-10T00:00:00Z');
const text = (page: string) => page.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
const row = (customer: string, expected: number, invoiced: number | null, over: Record<string, unknown> = {}) => ({
  customer, ledgerUsage: '1000', billedUsage: '1000', billedSource: 'provider', invoicedUsage: null, plan: 'std', expectedChargeMinor: expected, invoicedTotalMinor: invoiced, discrepancies: 0, ...over,
});
const report = (rows: object[], source?: string, discrepancies: object[] = []) => JSON.stringify({
  version: 1, generatedAt: '2026-02-09T00:00:00Z', period, plan: 'std', currency: 'usd', minorUnitDigits: 2, sources: {},
  summary: { customers: rows.length, ledgerRecords: 1, ledgerUnits: '1000', billedUnits: '1000', discrepancies: 0, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  customers: source ? rows.map((r) => ({ ...r, billedSource: source })) : rows, discrepancies, noLongerDetected: [], newSincePrevious: [], warnings: [], notChecked: [], compared: [],
});

describe('a customer whose plan could not be told', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  let b: InstanceType<typeof hub.Browser>;
  let org: { orgId: string; base: string; token: string };
  let projectId: string;
  const upload = async (body: string) => {
    const r = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body, headers: { Authorization: `Bearer ${org.token}` } });
    expect(r.status, await r.clone().text()).toBe(201);
  };
  beforeAll(async () => {
    hub = await startHub({ now: () => NOW });
    b = await new hub.Browser().signIn('owner@unknown.test');
    org = await b.setUp('Unknown Co');
    // cus_a is charged 90.00 and 100.00 was expected. cus_b was charged 500.00, on a plan nobody named; at the default
    // plan it would be 100.00. cus_c is priced by dimension, and one of its two rows is at a guess.
    await upload(report([row('cus_a', 10_000, 9_000), row('cus_b', 10_000, 50_000, { priceUnknown: true }), row('cus_c', 2_000, 7_000), row('cus_c', 3_000, null, { priceUnknown: true })]));
    projectId = (await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects')))[0]!.id;
  }, 60_000);

  it('the close compares the others only, and says so', async () => {
    const s = (await hub.db.tenant(org.orgId, (tx) => closeSummary(tx, projectId, { start: new Date(period.start), end: new Date(period.end) }, NOW, NO_THRESHOLD)))!;
    expect(s).toMatchObject({ customers: 3, unpricedCustomers: 2, expectedMinor: 10_000, invoicedMinor: 66_000, differences: { lessMinor: 1_000, lessCustomers: 1, moreMinor: 0, moreCustomers: 0 } });
    expect(Object.fromEntries(s.byCustomer.map((c) => [c.customer, c.expectedMinor]))).toEqual({ cus_a: 10_000, cus_b: null, cus_c: null });
    const page = text((await b.get(`${org.base}/close`)).text);
    expect(page).toContain('Which plan 2 customers are billed on could not be told: they are in no expected amount and compared with nothing.');
    expect(page).toMatch(/cus_b not priced 500\.00 /);
    const csv = (await b.get(`${org.base}/close.csv?preamble=0&period=${encodeURIComponent(`${period.start}/${period.end}`)}`)).text;
    expect(csv).toContain(',cus_b,,,500.00,,,0,');
    expect(csv).toContain(',TOTAL,,100.00,660.00,10.00,0.00,0,');
  });

  it('the customer pages show no expected charge and no difference, and do not sort by one', async () => {
    const page = text((await b.get(`${org.base}/customers`)).text);
    expect(page).toMatch(/cus_b std [^c]*not priced 500\.00 /);
    expect(page).not.toMatch(/400\.00 more/);
    expect(text((await b.get(`${org.base}/customers/cus_b`)).text)).toMatch(/January 2026 1000 1000 — not priced 500\.00 USD /);
    for (const dir of ['asc', 'desc'] as const) {
      const { rows } = await hub.db.tenant(org.orgId, (tx) => customers(tx, projectId, { sort: 'difference', dir }));
      expect(rows[0]!.customer).toBe('cus_a');
    }
  });

  it('a customer with a finding and no row in the run has no expected charge, and none is shown as 0 (2026-12-16 review)', async () => {
    const other = await new hub.Browser().signIn('owner@outside.test');
    const o = await other.setUp('Outside Co');
    const finding = { id: 'disc_00000000000000aa', category: 'not_in_ledger', confidence: 'potential', severity: 'medium', customer: 'cus_out', period, title: 'cus_out was billed 10 units', expected: '0', actual: '10', measure: 'units', units: '-10',
      impact: { amountMinor: -100, amount: '-1.00', currency: 'usd', direction: 'over_billed', method: 'm' }, evidence: [{ kind: 'provider_total', ref: 'stripe', detail: '10' }], detectedAt: '2026-02-09T00:00:00Z', status: 'open' };
    const r = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body: report([row('cus_a', 10_000, 10_000)], undefined, [finding]), headers: { Authorization: `Bearer ${o.token}` } });
    expect(r.status, await r.clone().text()).toBe(201);
    expect(text((await other.get(`${o.base}/close`)).text)).toMatch(/cus_out not priced — /);
    const csv = (await other.get(`${o.base}/close.csv?preamble=0&period=${encodeURIComponent(`${period.start}/${period.end}`)}`)).text;
    expect(csv).toContain(',cus_out,,,,,,1,');
  });

  it('a run\'s page says where its provider-side units are from', async () => {
    const latest = async () => text((await b.get(`${org.base}/runs/${(await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from runs order by uploaded_at desc, id limit 1')))[0]!.id}`)).text);
    expect(await latest()).toContain('1000 units counted by the provider');
    await hub.db.tenant(org.orgId, (tx) => tx.query('delete from runs'));
    await upload(report([row('cus_a', 10_000, 9_000)], 'model'));
    expect(await latest()).toContain('1000 units the provider would count, predicted from what was sent');
    await hub.db.tenant(org.orgId, (tx) => tx.query('delete from runs'));
    await upload(report([row('cus_a', 10_000, 9_000)], 'invoice'));
    expect(await latest()).toContain('1000 units on the invoices');
  });
});
