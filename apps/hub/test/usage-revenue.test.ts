/**
 * Usage revenue watched, which hosted plans are priced by (approved 2026-12-05): the latest run of each period, sample
 * data left out, per currency, averaged over the last three complete months; two months above the band ask for an
 * upgrade and stop nothing.
 */
import { describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';
import { usageRevenueWatched } from '../src/usage-revenue.js';
import { limitsFor, PLAN_LIMITS } from '../src/orgs.js';

describe('usage revenue watched', () => {
  it('measures each month from the latest run of each period, per currency, and asks for an upgrade after two months above the band', async () => {
    const at = new Date('2026-12-05T00:00:00Z');
    const hub = await startHub({ now: () => at });
    const b = await new hub.Browser().signIn('owner@bands.test');
    const org = await b.setUp('Bands Co');
    const [{ id: projectId }] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects')) as [{ id: string }];
    const run = (start: string, end: string, currency: string, charges: number[], extra: { sample?: boolean; generated?: string } = {}) => hub.db.tenant(org.orgId, (tx) => tx.query(
      `insert into runs (id, org_id, project_id, content_hash, period_start, period_end, currency, minor_unit_digits, generated_at, plan, customers, summary, sources, warnings, not_checked, sample)
       values (gen_random_uuid(), $1, $2, md5(random()::text), $3, $4, $5, 2, $6, 'p', $7, '{}', '{}', '[]', '[]', $8)`,
      [org.orgId, projectId, start, end, currency, extra.generated ?? end, JSON.stringify(charges.map((c, i) => ({ customer: `c${i}`, ledgerUsage: '1', expectedChargeMinor: c }))), extra.sample ?? false]));
    // September to November 2026 in USD: the band of Starter is $100,000 (10,000,000 cents).
    await run('2026-09-01T00:00:00Z', '2026-10-01T00:00:00Z', 'usd', [5_000_000]);
    await run('2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z', 'usd', [6_000_000, 5_000_000], { generated: '2026-11-01T00:00:00Z' });
    await run('2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z', 'usd', [1], { generated: '2026-10-15T00:00:00Z' }); // an earlier run of October
    await run('2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 'usd', [12_000_000]);
    await run('2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 'eur', [700]);
    await run('2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 'gbp', [999_999_999], { sample: true });
    await run('2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 'usd', [999_999_999]); // this month: not complete
    await hub.db.system((tx) => tx.query("update organizations set plan = 'starter' where id = $1", [org.orgId]));
    const u = await hub.db.tenant(org.orgId, (tx) => usageRevenueWatched(tx, 'starter', at));
    expect(u.months.map((m) => [m.month, m.currency, m.expectedMinor])).toEqual([['2026-09', 'usd', 5_000_000n], ['2026-10', 'usd', 11_000_000n], ['2026-11', 'eur', 700n], ['2026-11', 'usd', 12_000_000n]]);
    expect(u.averageUsdMinor).toBe(9_333_333n);
    expect([u.bandUsd, u.monthsAbove, u.upgradeTo, u.otherCurrencies]).toEqual([100_000, 2, 'growth', ['eur']]);
    const page = (await b.get(`/o/${org.orgId}/settings`)).text;
    expect(page).toContain('Starter: $99 a month, up to $100,000 of usage revenue watched a month.');
    expect(page).toContain('Usage revenue watched has been above the Starter band for 2 months in a row.');
    expect(page).toContain('Please move to Growth ($399 a month, up to $1,000,000). Nothing stops: monitoring and alerts carry on as before.');
    expect(page).toContain('Average of the last three complete months: <b>93,333.33 USD</b>');
    expect(page).toContain('EUR is shown as measured and compared by hand, not converted.');
    // A customer whose plan the run could not tell is priced at a guess: it counts toward no band.
    await hub.db.tenant(org.orgId, (tx) => tx.query(`update runs set customers = customers || '[{"customer":"guess","ledgerUsage":"1","expectedChargeMinor":900000000,"priceUnknown":true}]'::jsonb`));
    expect((await hub.db.tenant(org.orgId, (tx) => usageRevenueWatched(tx, 'starter', at))).averageUsdMinor).toBe(9_333_333n);
    // One month above is not enough; a plan without a band never asks.
    expect((await hub.db.tenant(org.orgId, (tx) => usageRevenueWatched(tx, 'growth', at))).upgradeTo).toBeNull();
    expect((await hub.db.tenant(org.orgId, (tx) => usageRevenueWatched(tx, 'enterprise', at))).monthsAbove).toBe(0);
  }, 60_000);

  it('the approved plans: prices, bands and limits; nothing limits invoices or events', () => {
    expect(Object.fromEntries(Object.entries(PLAN_LIMITS).map(([k, p]) => [k, [p.priceUsd, p.usageRevenueUsd, p.projects, p.members]]))).toEqual({
      trial: [null, null, 1, 3], starter: [99, 100_000, 1, 3], growth: [399, 1_000_000, 5, 20], business: [999, 5_000_000, 20, 100], enterprise: [null, null, 200, 1000],
    });
    expect(Object.keys(limitsFor('starter'))).not.toContain('invoices');
    expect(limitsFor('unknown').label).toBe('Trial');
  });
});
