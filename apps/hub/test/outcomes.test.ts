import { beforeAll, describe, expect, it } from 'vitest';
import type { Exposure } from '@kirbege/core';
import { closeSummary } from '../src/close.js';
import { sendWeeklyDigests } from '../src/digest.js';
import { silentLogger } from '../src/log.js';
import { customerDetail, overview, trend } from '../src/queries.js';
import { NO_THRESHOLD } from '../src/totals.js';
import { startHub } from './helpers.js';

const NOW = new Date('2026-02-03T12:00:00Z');
let hub: Awaited<ReturnType<typeof startHub>>;
let org: { orgId: string; base: string; token: string };
let b: InstanceType<typeof hub.Browser>;
const idOf = async (cause: string) => (await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from discrepancies where cause = $1', [cause])))[0]!.id;
const risk = async () => ((await (await hub.api(org.token, '/api/v1/exposure')).json()) as { data: Exposure }).data;

beforeAll(async () => {
  hub = await startHub({ now: () => NOW });
  b = await new hub.Browser().signIn('ops@outcomes.test');
  org = await b.setUp('Outcome Co');
  await b.post(`${org.base}/sample`, {});
}, 60_000);

describe('outcomes and chain coverage on the dashboard', () => {
  it('stores the run\'s coverage and shows which links it checked', async () => {
    const [run] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ coverage: { checked: number; of: number } | null }>('select coverage from runs order by uploaded_at desc limit 1'));
    expect(run!.coverage).toMatchObject({ checked: 4, of: 4 });
    const page = (await b.get(`${org.base}/reports`)).text;
    expect(page).toContain('Chain coverage: 4 of 4 links checked');
    expect(page).toContain('Sent → counted by the provider');
  });

  it('shows no outcomes until a finding is settled, then each outcome with its money and a link to its findings', async () => {
    expect((await b.get(`${org.base}/reports`)).text).not.toContain('<h2>Outcomes</h2>');
    expect((await risk()).outcomes.prevented).toEqual({ minor: 0, count: 0 });
    const sent = await idOf('never_sent');
    await b.post(`${org.base}/discrepancies/${sent}/status`, { status: 'recovered', resolution: 'usage_corrected', note: 'resent before the close' });
    const stale = await idOf('usage_price');
    await b.post(`${org.base}/discrepancies/${stale}/status`, { status: 'accepted_risk', note: 'contract allows it' });
    const o = (await risk()).outcomes;
    expect(o.prevented).toEqual({ minor: 10_000, count: 1 });
    expect(o.writtenOff.count).toBe(1);
    expect(o.writtenOff.minor).toBeGreaterThan(0);
    const page = (await b.get(`${org.base}/reports`)).text;
    expect(page).toContain('<h2>Outcomes</h2>');
    expect(page).toContain('fixed in the provider before the invoice');
    expect(page).toContain('discrepancies?resolution=usage_corrected');
    const list = (await b.get(`${org.base}/discrepancies?resolution=usage_corrected`)).text;
    expect(list).toContain('Event evt_3 was never sent');
    expect((await b.get(`${org.base}/discrepancies?resolution=written_off`)).text).not.toContain('Event evt_3 was never sent');
  });

  it('a report without coverage (an older CLI) still uploads, and shows none', async () => {
    const [run] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from runs order by uploaded_at desc limit 1'));
    await hub.db.tenant(org.orgId, (tx) => tx.query('update runs set coverage = null where id = $1', [run!.id]));
    expect((await b.get(org.base)).text).not.toContain('Chain coverage');
  });

  it('what was recovered on an issue that was not confirmed is never listed under the confirmed ones at the close', async () => {
    const text = (page: string) => page.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
    const own = await new hub.Browser().signIn('ops@apart.test');
    const o = await own.setUp('Apart Co');
    const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
    const found = (id: string, confidence: string, amountMinor: number) => ({
      id, category: amountMinor < 0 ? 'duplicate_usage' : 'missing_usage', confidence, severity: 'high', customer: 'c1', period, title: id, expected: '10', actual: '20', measure: 'units', units: '10',
      impact: { amountMinor, amount: null, currency: 'usd', direction: amountMinor < 0 ? 'over_billed' : 'under_billed', method: 'm' }, evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open',
    });
    const upload = async (generatedAt: string, discrepancies: unknown[]) => (await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', headers: { Authorization: `Bearer ${o.token}` }, body: JSON.stringify({
      version: 1, generatedAt, period, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: {}, warnings: [], notChecked: [], customers: [], discrepancies,
      summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '10', billedUnits: '20', discrepancies: discrepancies.length, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
    }) })).status;
    const guesses = [found('disc_00000000000000f1', 'potential', 10_000), found('disc_00000000000000f2', 'potential', -2_500), found('disc_00000000000000f3', 'potential', -700)];
    expect(await upload('2026-02-02T00:00:00Z', guesses)).toBe(201);
    const settle = async (id: string, resolution: string, reference = '') =>
      expect((await own.post(`${o.base}/discrepancies/${id}/status`, { status: 'recovered', resolution, reference, note: 'settled' })).res.status).toBe(303);
    await settle('disc_00000000000000f1', 'invoiced', 'in_1QxApartTest');
    await settle('disc_00000000000000f2', 'credited', 'cn_1QxApartTest');
    await settle('disc_00000000000000f3', 'usage_corrected');
    const apart = 'Apart from the confirmed issues, issues that were not confirmed were settled for this period: 100.00 USD not billed was recovered, 7.00 USD over-billed was stopped before the invoice closed, 25.00 USD was credited back.';
    // With nothing confirmed the table is not shown, and what was recovered still is.
    const none = text((await own.get(`${o.base}/close`)).text);
    expect(none).toContain('No confirmed issues for this period');
    expect(none).toContain(apart);
    // Beside a confirmed issue, each side of the table adds up to what was confirmed: 50.00 found, 50.00 still open.
    expect(await upload('2026-02-02T06:00:00Z', [...guesses, found('disc_00000000000000f4', 'confirmed', 5_000), found('disc_00000000000000f5', 'confirmed', -300)])).toBe(201);
    const page = text((await own.get(`${o.base}/close`)).text);
    expect(page).toMatch(/Not billed, found 50\.00 USD Prevented : fixed before the invoice closed 0\.00 USD Billed after , with the provider's invoice 0\.00 USD Written off 0\.00 USD Still open 50\.00 USD/);
    expect(page).toMatch(/Over-billed, found 3\.00 USD Stopped before the invoice closed 0\.00 USD not revenue recovered Credited back , with the credit note 0\.00 USD Written off 0\.00 USD Still open 3\.00 USD/);
    expect(page).toContain(apart);
  });

  it('over-billing stopped before the invoice is shown as that, and never as revenue recovered', async () => {
    const own = await new hub.Browser().signIn('ops@stopped.test');
    const o = await own.setUp('Stopped Co');
    const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
    const found = (id: string, amountMinor: number) => ({
      id, category: 'duplicate_usage', confidence: 'confirmed', severity: 'high', customer: 'c1', period, title: id, expected: '10', actual: '20', measure: 'units', units: '10',
      impact: { amountMinor, amount: null, currency: 'usd', direction: amountMinor < 0 ? 'over_billed' : 'under_billed', method: 'm' }, evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open',
    });
    const up = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', headers: { Authorization: `Bearer ${o.token}` }, body: JSON.stringify({
      version: 1, generatedAt: '2026-02-02T00:00:00Z', period, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: {}, warnings: [], notChecked: [], customers: [],
      discrepancies: [found('disc_00000000000000d1', -5_000), found('disc_00000000000000d2', 1_200)],
      summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '10', billedUnits: '20', discrepancies: 2, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
    }) });
    expect(up.status).toBe(201);
    const exposureNow = async () => ((await (await hub.api(o.token, '/api/v1/exposure')).json()) as { data: Exposure }).data;
    const settle = (id: string) => own.post(`${o.base}/discrepancies/${id}/status`, { status: 'recovered', resolution: 'usage_corrected', note: 'fixed in time' });
    await settle('disc_00000000000000d1');
    const e = await exposureNow();
    expect([e.recoveredMinor, e.outcomes.prevented, e.outcomes.overPrevented]).toEqual([0, { minor: 0, count: 0 }, { minor: 5_000, count: 1 }]);
    expect((await own.get(o.base)).text).toContain('None yet'); // Recovered, on Home
    expect((await own.get(`${o.base}/discrepancies/disc_00000000000000d1`)).text).toContain('over-billing stopped, not revenue recovered');
    const [p] = await hub.db.tenant(o.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    const at = { start: new Date(period.start), end: new Date(period.end) };
    const numbers = async () => {
      const [view, t, customer, close] = await hub.db.tenant(o.orgId, async (tx) => [await overview(tx, p!.id), await trend(tx, p!.id), await customerDetail(tx, p!.id, 'c1'), await closeSummary(tx, p!.id, at, NOW, NO_THRESHOLD)] as const);
      return { home: view.recoveredMinor, chart: t.map((x) => x.recovered), customer: customer.recoveredMinor, closeRecovered: close!.snapshot.recoveredMinor, prevented: close!.outcomes.preventedMinor, stopped: close!.outcomes.overPreventedMinor };
    };
    expect(await numbers()).toEqual({ home: 0, chart: [0], customer: 0, closeRecovered: 0, prevented: 0, stopped: 5_000 });
    // Usage that was not billed, corrected in time, is.
    await settle('disc_00000000000000d2');
    expect(await numbers()).toEqual({ home: 1_200, chart: [1_200], customer: 1_200, closeRecovered: 1_200, prevented: 1_200, stopped: 5_000 });
    expect((await exposureNow()).recoveredMinor).toBe(1_200);
    // No invoice shows it, so the customer's page does not say that one does.
    expect((await own.get(`${o.base}/customers/c1`)).text.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ')).toContain("Recovered 12.00 USD billed after all, with the provider's invoice, or corrected before one");
    hub.mailer.sent.length = 0;
    await hub.db.system((tx) => tx.query('update memberships set digest = true where org_id = $1', [o.orgId]));
    await sendWeeklyDigests(hub.db, hub.mailer, silentLogger, 'http://hub.test', NOW);
    expect(hub.mailer.sent.find((m) => m.subject.includes('Stopped Co'))!.text).toContain('Recovered this week: 12.00 USD');
  });
});
