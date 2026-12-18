import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';
import { fake3scale } from '../../providers/test/fake3scale.js';

/**
 * 3scale-shaped records with planted billing faults. Four developer accounts on one plan, 0.01 EUR per hit:
 *   7  Acme   counted 12,000 hits, invoiced 10,000         (invoice quantity short)
 *   8  Bolt   sent 5,000 hits, 3scale counted only 4,000   (hits lost before 3scale counted them)
 *   9  Dune   counted 3,000 hits,  no usage line at all     (its plan has no trial: hits nobody billed)
 *   12 Gale   counted 1,500 hits, no usage line at all     (in a free trial all month: 3scale bills none of it)
 *   10 Echo   2,000 hits, counted and invoiced right       (the control)
 *   11 Fern   2,000 hits, counted right, invoiced 2,500    (overbilled: a refund case, never sent automatically)
 * The ledger is the API's own record of each customer's hits, e.g. from gateway access logs.
 */
const d = mkdtempSync(join(tmpdir(), 'kirbege-3scale-'));
writeFileSync(join(d, 'kirbege.yml'), `version: 1
meter: { eventName: hits, unit: hits }
plans:
  pro:
    currency: eur
    usage: { type: per_unit, unitPrice: "0.01" }
    threescale: { metric: hits }
assure: { ledger: ledger.csv, period: 2026-01, usage: threescale, invoices: threescale, allowLiveRead: true, failOn: confirmed }
`);
writeFileSync(join(d, 'ledger.csv'), ['transaction_id,customer,quantity,timestamp',
  'a1,7,12000,2026-01-10T00:00:00Z', 'b1,8,5000,2026-01-11T00:00:00Z', 'c1,9,3000,2026-01-12T00:00:00Z', 'e1,10,2000,2026-01-13T00:00:00Z', 'f1,11,2000,2026-01-14T00:00:00Z', 'g1,12,1500,2026-01-15T00:00:00Z'].join('\n') + '\n');

const counted: Record<string, number> = { 7: 12000, 8: 4000, 9: 3000, 10: 2000, 11: 2000, 12: 1500 };
const billed: Record<string, number | null> = { 7: 10000, 8: 4000, 9: null, 10: 2000, 11: 2500, 12: null };
const routes: Record<string, (q: URLSearchParams) => unknown> = {
  '/admin/api/services.json': () => ({ services: [{ service: { id: 1, system_name: 'api' } }] }),
  '/admin/api/services/1/application_plans/4.json': () => ({ application_plan: { id: 4, trial_period_days: 0 } }),
  '/admin/api/services/1/application_plans/5.json': () => ({ application_plan: { id: 5, trial_period_days: 60 } }),
  '/admin/api/services/1/metrics.json': () => ({ metrics: [{ metric: { id: 5, system_name: 'hits' } }] }),
};
for (const acct of Object.keys(counted)) {
  const app = Number(acct) * 100;
  routes[`/admin/api/accounts/${acct}/applications.json`] = () => ({ applications: [{ application: { id: app, state: 'live', created_at: '2025-12-20T00:00:00Z', plan_id: acct === '12' ? 5 : 4, service_id: 1, account_id: Number(acct) } }] });
  routes[`/stats/applications/${app}/usage.json`] = () => ({ metric: { id: 5, system_name: 'hits' }, total: counted[acct], values: [] });
  routes[`/api/accounts/${acct}/invoices.json`] = () => ({ invoices: [{ invoice: { id: app, friendly_id: `2026-01-000000${acct}`, state: 'paid', currency: 'EUR', period: '2026-01' } }] });
  const q = billed[acct];
  routes[`/api/invoices/${app}/line_items.json`] = () => ({ line_items: q === null ? [] : [
    { line_item: { id: app + 1, name: 'Hits', type: 'LineItem::VariableCost', quantity: q, cost: q / 100, metric_id: 5, contract_id: app } },
  ] });
}
const api = fake3scale(routes);

async function cli(args: string[]) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-03T09:00:00Z'), providerFetch: api.fetch };
  return { code: await main(args, { ...io, env: { THREESCALE_ACCESS_TOKEN: 'tok_3scale', THREESCALE_ADMIN_URL: 'https://acme-admin.3scale.net' } } as never), out, err };
}

describe('kirbege assure with 3scale', () => {
  it('finds the planted faults and leaves the control alone', async () => {
    const { code, out, err } = await cli(['assure', '-c', join(d, 'kirbege.yml'), '--json']);
    expect(err).toContain('Reading 3scale data, read-only.');
    expect(code).toBe(0); // failOn: confirmed, which nothing read from 3scale is: it shows neither credit nor credit notes
    const r = JSON.parse(out) as AssuranceReport;
    // Customers sort as text, so account 11 comes first.
    expect(r.discrepancies.map((x) => [x.customer, x.category, x.confidence, x.impact.amount])).toEqual([
      ['11', 'invoice_quantity', 'potential', '-5.00'], // 500 hits invoiced that were never used
      ['12', 'unexplained_difference', 'investigate', '15.00'], // 1,500 hits in a trial: nobody owes them
      ['7', 'invoice_quantity', 'potential', '20.00'], // 2,000 hits counted but not invoiced, at 0.01
      ['8', 'missing_usage', 'potential', '10.00'], // 1,000 hits 3scale never counted
      ['9', 'invoice_quantity', 'potential', '30.00'], // 3,000 counted hits with no usage line
    ]);
    expect(r.discrepancies.some((x) => x.customer === '10')).toBe(false);
    expect(r.summary).toMatchObject({ customers: 6, ledgerUnits: '25500', potentialUnderBilledMinor: 6000, potentialOverBilledMinor: 500 });
    expect(r.discrepancies.filter((x) => x.confidence === 'potential').map((x) => x.notKnown)).toEqual([['discount', 'given_back', 'reader'], ['discount', 'credit', 'reader'], ['discount', 'credit', 'reader'], ['discount', 'credit', 'reader']]);
    expect(r.compared.join(' ')).toContain('3scale');
    expect(api.calls.every((c) => c.method === 'GET' && !c.query.has('access_token'))).toBe(true);
  });
});
