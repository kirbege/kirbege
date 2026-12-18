/**
 * What an upload token (a CI secret) can and cannot make the hub show (adversarial review 2026-12-06, docs/audits/adversarial-review: ING-01 … ING-08).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { scanToReports } from '../../../packages/stripe/src/index.js';
import { setStatus } from '../src/queries.js';
import { startHub } from './helpers.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const disc = (id: string, over: Record<string, unknown> = {}) => ({
  id, category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer: 'cus_x', period,
  title: 't', expected: '10', actual: '0', measure: 'units', units: '10', impact: { amountMinor: 100, amount: '1.00', currency: 'usd', direction: 'under_billed', method: 'm' },
  evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open', ...over,
});
const report = (over: Record<string, unknown>, discs: Record<string, unknown>[]) => JSON.stringify({
  version: 1, generatedAt: '2026-02-02T00:00:00Z', period, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: {},
  summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '10', billedUnits: '0', discrepancies: 0, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  customers: [], discrepancies: discs, warnings: [], notChecked: [], ...over,
});

let hub: Awaited<ReturnType<typeof startHub>>;
const NOW = new Date('2026-02-10T00:00:00Z');
beforeAll(async () => { hub = await startHub({ now: () => NOW }); });
const org = async (email: string) => (await new hub.Browser().signIn(email)).setUp(email.split('@')[1]!);
const upload = (token: string, body: string) => hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body, headers: { Authorization: `Bearer ${token}` } });
const row = async (orgId: string, id: string) => (await hub.db.system((tx) => tx.query<{ still_detected: boolean; status: string; recovered_minor: string | null }>('select still_detected, status, recovered_minor from discrepancies where org_id = $1 and id = $2', [orgId, id])))[0]!;

describe('report ingestion integrity', () => {
  it('refuses a report dated after the hub\'s clock, so it cannot freeze its period', async () => {
    const s = await org('a@future.test');
    expect((await upload(s.token, report({ generatedAt: '2099-01-01T00:00:00Z' }, []))).status).toBe(400);
    expect((await upload(s.token, report({}, [disc('disc_00000000000000a1')]))).status).toBe(201);
    expect((await upload(s.token, report({ generatedAt: '2026-02-05T00:00:00Z' }, []))).status).toBe(201);
    expect((await row(s.orgId, 'disc_00000000000000a1')).still_detected).toBe(false);
  });

  it('does not take a recovered amount larger than the finding from an upload, nor from the dashboard', async () => {
    const s = await org('b@recovered.test');
    await upload(s.token, report({}, [disc('disc_00000000000000b1', { status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: 9_000_000, reference: 'in_1' } })]));
    expect(await row(s.orgId, 'disc_00000000000000b1')).toMatchObject({ status: 'open', recovered_minor: null });
    const [{ id: projectId }] = await hub.db.system((tx) => tx.query<{ id: string }>('select id from projects where org_id = $1', [s.orgId]));
    const [{ id: userId }] = await hub.db.system((tx) => tx.query<{ id: string }>("select id from users where email = 'b@recovered.test'"));
    await expect(hub.db.tenant(s.orgId, (tx) => setStatus(tx, s.orgId, projectId!, userId!, 'disc_00000000000000b1', { status: 'resolved', resolution: 'invoiced', reference: 'in_1', recovered: 101n, note: '' }), userId))
      .rejects.toThrow(/at most the issue's amount/);
    await hub.db.tenant(s.orgId, (tx) => setStatus(tx, s.orgId, projectId!, userId!, 'disc_00000000000000b1', { status: 'resolved', resolution: 'invoiced', reference: 'in_1', recovered: 100n, note: '' }), userId);
    expect(Number((await row(s.orgId, 'disc_00000000000000b1')).recovered_minor)).toBe(100);
  });

  it('stores a summary computed from the findings, whatever the report says', async () => {
    const s = await org('c@summary.test');
    const body = JSON.parse(report({}, [disc('disc_00000000000000c1')])) as { summary: Record<string, unknown> };
    body.summary.confirmedUnderBilledMinor = 99_999_999;
    expect((await upload(s.token, JSON.stringify(body))).status).toBe(201);
    const [run] = await hub.db.system((tx) => tx.query<{ summary: { confirmedUnderBilledMinor: number; discrepancies: number } }>('select summary from runs where org_id = $1', [s.orgId]));
    expect(run!.summary).toMatchObject({ confirmedUnderBilledMinor: 100, discrepancies: 1 });
  });

  it('refuses periods that are not ISO-8601 with a zone, and findings in another currency', async () => {
    const s = await org('d@format.test');
    expect((await upload(s.token, report({ period: { start: 'January 1, 2026', end: 'February 1, 2026' } }, []))).status).toBe(400);
    expect((await upload(s.token, report({}, [disc('disc_00000000000000d1', { impact: { amountMinor: 100, amount: '1.00', currency: 'jpy', direction: 'under_billed', method: 'm' } })]))).status).toBe(400);
  });

  it('retires a Stripe-scan finding the next scan of its window no longer finds', async () => {
    const s = await org('e@scan.test');
    const f = { confidence: 'confirmed' as const, customer: 'cus_1', invoice: 'in_1', invoiceUrl: '', meter: 'mtr_1', period, counted: '10', invoiced: '5', amountMinor: 50, currency: 'usd', why: 'x' };
    const scan = (from: string, to: string, findings: typeof f[], at: string) => scanToReports({ scannedFrom: from, scannedTo: to, invoices: 1, lines: 1, compared: 1, notCompared: 0, findings, currencies: ['usd'], totals: {}, skipped: [], requests: 1, mode: 'test' }, at)[0]!;
    expect((await upload(s.token, JSON.stringify(scan('2025-11-01T00:00:00Z', '2026-02-04T00:00:00Z', [f], '2026-02-04T00:00:00Z')))).status).toBe(201);
    const [{ id }] = await hub.db.system((tx) => tx.query<{ id: string }>('select id from discrepancies where org_id = $1', [s.orgId]));
    // A finding of another kind (an assure run) in the same window is not the scan's to retire.
    await upload(s.token, report({ generatedAt: '2026-02-04T01:00:00Z' }, [disc('disc_00000000000000e1')]));
    expect((await upload(s.token, JSON.stringify(scan('2025-11-02T00:00:00Z', '2026-02-05T00:00:00Z', [], '2026-02-05T00:00:00Z')))).status).toBe(201);
    expect((await row(s.orgId, id!)).still_detected).toBe(false);
    expect((await row(s.orgId, 'disc_00000000000000e1')).still_detected).toBe(true);
  });
});
