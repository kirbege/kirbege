/**
 * A customer priced by dimension has one row of totals per value; the customer page adds them up. Usage can be
 * fractional, so the sum is in exact decimals: floating point would show 0.1 + 0.2 as 0.30000000000000004.
 */
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { customerDetail } from '../src/queries.js';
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
  });
});
