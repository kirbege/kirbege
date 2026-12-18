/**
 * A customer priced by dimension has one row of totals per value; the customer page adds them up. Usage can be
 * fractional, so the sum is in exact decimals: floating point would show 0.1 + 0.2 as 0.30000000000000004.
 */
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { customerDetail, customers } from '../src/queries.js';
import { ingestReport } from '../src/reports.js';
import { main } from '../../../packages/cli/src/cli.js';
import type { AssuranceReport } from '../../../packages/core/src/index.js';
import { EX, startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);

describe('a customer\'s totals across dimension values', () => {
  it('adds fractional usage exactly, and whole minor units as integers', async () => {
    const org = await (await new hub.Browser().signIn('owner@totals.test')).setUp('Totals Co');
    const [{ id: projectId }] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects')) as [{ id: string }];
    let out = '';
    await main(['assure', '-c', join(EX, 'kirbege.yml'), '--json', '--fail-on', 'never'], { stdout: (x) => { out += x; }, stderr: () => undefined, color: false });
    const report = JSON.parse(out) as AssuranceReport;
    const row = (value: string, ledgerUsage: string, billedUsage: string | null, expectedChargeMinor: number) => ({
      ...report.customers[0]!, customer: 'cus_split', dimension: { key: 'region', value }, ledgerUsage, billedUsage, invoicedUsage: null, expectedChargeMinor, invoicedTotalMinor: null,
    });
    report.customers = [row('eu', '0.1', '0.1', 10), row('us', '0.2', null, 20), row('ap', '9007199254740993.5', '0.7', 30)];
    await ingestReport(hub.db, { orgId: org.orgId, projectId, actor: { type: 'system' } }, JSON.stringify(report));
    const detail = await hub.db.tenant(org.orgId, (tx) => customerDetail(tx, projectId, 'cus_split'));
    expect(detail.periods).toHaveLength(1);
    // 0.1 + 0.2 + 9007199254740993.5: every digit kept (as numbers this is 9007199254740994).
    expect(detail.periods[0]).toMatchObject({ ledgerUsage: '9007199254740993.8', billedUsage: '0.8', invoicedUsage: null, expectedChargeMinor: 60, invoicedTotalMinor: null });

    // As many digits as the engine keeps, and written out in full well past where it turns to an exponent.
    const stored = (ledgerUsage: string, billedUsage: string, invoicedUsage: string) => hub.db.tenant(org.orgId, (tx) => tx.query('update runs set customers = $1::jsonb', [JSON.stringify([{ ...row('eu', ledgerUsage, billedUsage, 10), invoicedUsage }])]));
    const shown = async () => (await hub.db.tenant(org.orgId, (tx) => customerDetail(tx, projectId, 'cus_split'))).periods[0]!;
    await stored('1234567890123456789012345.678', '1.5e+21', '2.5e-9');
    expect(await shown()).toMatchObject({ ledgerUsage: '1234567890123456789012345.678', billedUsage: '1500000000000000000000', invoicedUsage: '0.0000000025' });
    // An upload past 10^100 is refused (hub.test.ts). A row that holds one all the same is not written out digit by digit.
    await stored('1e3000000', '-1e3000000', '1e-3000000');
    expect(await shown()).toMatchObject({ ledgerUsage: '1e+3000000', billedUsage: '-1e+3000000', invoicedUsage: '1e-3000000' });
  });

  it('the Customers page has one row for the customer, with each open amount once', async () => {
    const b = await new hub.Browser().signIn('owner@rows.test');
    const org = await b.setUp('Rows Co');
    const [{ id: projectId }] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects')) as [{ id: string }];
    const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
    const model = (value: string) => ({ key: 'model', value });
    const found = (n: number, value: string, amountMinor: number) => ({
      id: `disc_00000000000000c${n}`, category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer: 'c1', dimension: model(value), period, title: value, expected: '10', actual: '0', measure: 'units', units: '10',
      impact: { amountMinor, amount: null, currency: 'usd', direction: 'under_billed', method: 'm' }, evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open',
    });
    const row = (value: string, plan: string, ledgerUsage: string, expectedChargeMinor: number) => ({ customer: 'c1', customerName: 'One Co', plan, dimension: model(value), ledgerUsage, billedUsage: '5', invoicedUsage: null, expectedChargeMinor, invoicedTotalMinor: null });
    await ingestReport(hub.db, { orgId: org.orgId, projectId, actor: { type: 'system' } }, JSON.stringify({
      version: 1, generatedAt: '2026-02-02T00:00:00Z', period, plan: 'by model', currency: 'usd', minorUnitDigits: 2, sources: {}, warnings: [], notChecked: [],
      customers: [row('large', 'big', '10.1', 1000), row('small', 'little', '20.2', 500), { ...row('large', 'big', '1', 7), customer: 'c2', customerName: undefined }],
      discrepancies: [found(1, 'large', 1000), found(2, 'small', 500)],
      summary: { customers: 2, ledgerRecords: 2, ledgerUnits: '30.3', billedUnits: '10', discrepancies: 2, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
    }));
    const { rows } = await hub.db.tenant(org.orgId, (tx) => customers(tx, projectId));
    expect(rows.map((c) => [c.customer, c.confirmedUnderMinor, c.open, c.ledgerUsage, c.billedUsage, c.expectedChargeMinor])).toEqual([['c1', 1500, 2, '30.3', '10', 1500], ['c2', 0, 0, '1', '5', 7]]);
    const page = (await b.get(`${org.base}/customers`)).text;
    expect(page.split('One Co').length - 1).toBe(1);
    expect(page.split('15.00').length - 1).toBe(2); // confirmed once, expected once
    expect(page).toContain('by model'); // two plans: the run's own description
  });
});
