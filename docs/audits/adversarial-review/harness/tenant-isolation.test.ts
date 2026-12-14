/**
 * Cross-tenant and cross-project isolation, and report-ingestion integrity (audit, 2026-12-06).
 * Two synthetic organizations on one hub (PGlite, real Postgres RLS). Tenant A knows tenant B's identifiers and tries
 * to read or change B's data through every route that takes an ID. Every expectation is what a correct hub must do.
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { startHub } from '../../../../apps/hub/test/helpers.js';

type Hub = Awaited<ReturnType<typeof startHub>>;
let hub: Hub;
let A: { orgId: string; base: string; token: string };
let B: { orgId: string; base: string; token: string };
let browserA: InstanceType<Hub['Browser']>;
let browserB: InstanceType<Hub['Browser']>;
let runB: string; let discB: string; let projectB: string; let tokenIdB: string;

const report = (over: Record<string, unknown> = {}, discs: Record<string, unknown>[] = []) => JSON.stringify({
  version: 1, generatedAt: '2026-02-02T00:00:00Z', period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: { usage: 'ledger' },
  summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '10', billedUnits: '0', discrepancies: discs.length, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  customers: [{ customer: 'cus_x', ledgerUsage: '10', billedUsage: '0', invoicedUsage: null, expectedChargeMinor: 100, invoicedTotalMinor: null }],
  discrepancies: discs, warnings: [], notChecked: [], ...over,
});
const disc = (id: string, over: Record<string, unknown> = {}) => ({
  id, category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer: 'cus_x', period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' },
  title: 't', expected: '10', actual: '0', measure: 'units', units: '10', impact: { amountMinor: 100, amount: '1.00', currency: 'usd', direction: 'under_billed', method: 'm' },
  evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open', ...over,
});
const upload = (token: string, body: string) => hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });

beforeAll(async () => {
  hub = await startHub();
  browserA = await new hub.Browser().signIn('alice@a.example');
  browserB = await new hub.Browser().signIn('bob@b.example');
  A = await browserA.setUp('Org A');
  B = await browserB.setUp('Org B');
  const r = await upload(B.token, report({}, [disc('disc_00000000000000b1')]));
  expect(r.status).toBe(201);
  runB = ((await r.json()) as { runId: string }).runId;
  discB = 'disc_00000000000000b1';
  [{ id: projectB }] = await hub.db.system((tx) => tx.query<{ id: string }>('select id from projects where org_id = $1', [B.orgId]));
  [{ id: tokenIdB }] = await hub.db.system((tx) => tx.query<{ id: string }>('select id from api_tokens where org_id = $1', [B.orgId]));
}, 60_000);

describe('TEN: tenant A cannot reach tenant B', () => {
  it('B\'s organization pages are 404 for A', async () => {
    for (const p of ['', '/p/production-billing', '/settings', '/audit', '/audit.csv', '/settings/export', '/coverage', `/p/production-billing/runs/${runB}`, `/p/production-billing/discrepancies/${discB}`, '/p/production-billing/discrepancies.csv']) {
      const { res } = await browserA.get(`/o/${B.orgId}${p}`);
      expect([302, 303, 404], `GET /o/B${p}`).toContain(res.status);
    }
  });
  it('B\'s run and finding IDs under A\'s own org URL are 404', async () => {
    expect((await browserA.get(`${A.base}/runs/${runB}`)).res.status).toBe(404);
    expect((await browserA.get(`${A.base}/discrepancies/${discB}`)).res.status).toBe(404);
  });
  it('A\'s API token cannot read B\'s run or finding', async () => {
    expect((await hub.api(A.token, `/api/v1/runs/${runB}`)).status).toBe(404);
    expect((await hub.api(A.token, `/api/v1/discrepancies/${discB}`)).status).toBe(404);
    const list = (await (await hub.api(A.token, '/api/v1/discrepancies')).json()) as { data: unknown[] };
    expect(list.data).toHaveLength(0);
  });
  it('A\'s token cannot attach an evidence pack to B\'s run', async () => {
    const csv = 'id,customer\n';
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update(csv).digest('hex');
    const res = await hub.app.request(`http://hub.test/api/v1/runs/${runB}/evidence`, { method: 'POST', headers: { Authorization: `Bearer ${A.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ customer: 'cus_x', markdown: `pack ${sha}`, eventsCsv: csv, eventsSha256: sha }) });
    expect(res.status).toBe(404);
  });
  it('A (admin) cannot revoke B\'s API token or change B\'s project through A\'s org URL', async () => {
    await browserA.post(`/o/${A.orgId}/settings/tokens/${tokenIdB}/revoke`, {});
    await browserA.post(`/o/${A.orgId}/settings/projects/${projectB}/schedule`, { hours: '1' });
    expect((await hub.api(B.token, '/api/v1/runs')).status).toBe(200);
  });
  it('A\'s finding status change aimed at B\'s finding does not land', async () => {
    await browserA.post(`${A.base}/discrepancies/${discB}/status`, { status: 'ignored', note: 'x' });
    const [row] = await hub.db.system((tx) => tx.query<{ status: string }>('select status from discrepancies where org_id = $1 and id = $2', [B.orgId, discB]));
    expect(row!.status).toBe('open');
  });
  it('RLS: a tenant transaction for A sees none of B\'s rows and cannot write rows for B', async () => {
    const seen = await hub.db.tenant(A.orgId, (tx) => tx.query('select id::text as id from runs union all select id from discrepancies union all select id::text from projects where org_id <> $1', [A.orgId]));
    expect(seen.filter((r) => (r as { id: string }).id === runB || (r as { id: string }).id === discB)).toHaveLength(0);
    await expect(hub.db.tenant(A.orgId, (tx) => tx.query("insert into audit_log (org_id, actor_type, actor_id, action, target) values ($1, 'user', 'x', 'forged', 'x')", [B.orgId]))).rejects.toThrow();
  });
  it('RLS: tables without row-level security are not readable by the tenant role', async () => {
    for (const t of ['sessions', 'login_tokens', 'passkeys', 'user_identities', 'auth_flows', 'security_events', 'webhook_events', 'rate_limit_hits', 'scheduled_jobs', 'known_devices']) {
      await expect(hub.db.tenant(A.orgId, (tx) => tx.query(`select 1 from ${t} limit 1`)), t).rejects.toThrow();
    }
  });
});

describe('TEN: cross-project inside one organization', () => {
  it('a token for project 1 cannot read project 2\'s run', async () => {
    // The trial plan allows one project: lift it for this synthetic org.
    await hub.db.system((tx) => tx.query("update organizations set plan = 'growth' where id = $1", [B.orgId]));
    const created = await browserB.post(`/o/${B.orgId}/settings/projects`, { name: 'Second' });
    const loc = created.res.headers.get('location')!;
    const tok = /(kbk_[0-9A-Za-z]{43})/.exec((await browserB.post(`${loc}/connect/token`, { name: 'CI2' })).text)![1]!;
    expect((await hub.api(tok, `/api/v1/runs/${runB}`)).status).toBe(404);
    expect((await hub.api(tok, `/api/v1/discrepancies/${discB}`)).status).toBe(404);
  });
});

describe('ING: report ingestion integrity (a compromised or buggy write token)', () => {
  it('ING-01 a future generatedAt freezes the period: later honest uploads can no longer update or retire findings', async () => {
    const S = await new hub.Browser().signIn('carol@c.example').then((b) => b.setUp('Org C'));
    // Honest run 1 finds disc_c1. A poisoned upload, dated 2099, lists nothing new.
    await upload(S.token, report({}, [disc('disc_00000000000000c1')]));
    await upload(S.token, report({ generatedAt: '2099-01-01T00:00:00Z' }, [disc('disc_00000000000000c1')]));
    // Honest run 3 (the truth now): disc_c1 is fixed, so it is not in the report. It must be marked no longer detected.
    const r3 = await upload(S.token, report({ generatedAt: '2026-02-05T00:00:00Z', warnings: ['run 3'] }, []));
    expect(r3.status).toBe(201);
    const [row] = await hub.db.system((tx) => tx.query<{ still_detected: boolean }>('select still_detected from discrepancies where org_id = $1 and id = $2', [S.orgId, 'disc_00000000000000c1']));
    expect(row!.still_detected).toBe(false);
  });
  it('ING-02 an upload can mark a new finding resolved with any recovered amount (no bound by its impact)', async () => {
    const S = await new hub.Browser().signIn('dave@d.example').then((b) => b.setUp('Org D'));
    const r = await upload(S.token, report({}, [disc('disc_00000000000000d1', { status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: 9_000_000_000_000, reference: 'in_fake' } })]));
    expect(r.status).toBe(201);
    const [row] = await hub.db.system((tx) => tx.query<{ status: string; recovered_minor: string }>('select status, recovered_minor from discrepancies where org_id = $1', [S.orgId]));
    // Correct behaviour: recovered ≤ impact (100), or the decision is not taken from an upload without review.
    expect(Number(row!.recovered_minor ?? 0)).toBeLessThanOrEqual(100);
  });
  it('ING-03 a summary that contradicts its findings is accepted', async () => {
    const S = await new hub.Browser().signIn('erin@e.example').then((b) => b.setUp('Org E'));
    const body = JSON.parse(report({}, [disc('disc_00000000000000e1')])) as { summary: Record<string, unknown> };
    body.summary.confirmedUnderBilledMinor = 99_999_999; // findings say 100
    const r = await upload(S.token, JSON.stringify(body));
    // Either remedy is correct: refuse the report, or store a summary recomputed from its findings (the hub does this).
    if (r.status === 201) {
      const [run] = await hub.db.system((tx) => tx.query<{ summary: { confirmedUnderBilledMinor: number } }>('select summary from runs where org_id = $1', [S.orgId]));
      expect(run!.summary.confirmedUnderBilledMinor).toBe(100);
    } else expect(r.status).toBe(400);
  });
  it('ING-04 an amount beyond 2^53 is refused', async () => {
    const S = await new hub.Browser().signIn('fay@f.example').then((b) => b.setUp('Org F'));
    const r = await upload(S.token, report({}, [disc('disc_00000000000000f1', { impact: { amountMinor: 2 ** 60, amount: 'x', currency: 'usd', direction: 'under_billed', method: 'm' } })]));
    expect(r.status).toBe(400);
  });
  it('ING-05 a period not in ISO-8601 (Date.parse accepts it, Postgres reads it in its own zone) is refused', async () => {
    const S = await new hub.Browser().signIn('gus@g.example').then((b) => b.setUp('Org G'));
    const r = await upload(S.token, report({ period: { start: 'January 1, 2026', end: 'February 1, 2026' } }, []));
    expect(r.status).toBe(400);
  });
  it('ING-06 a finding whose currency differs from the run\'s is refused', async () => {
    const S = await new hub.Browser().signIn('hal@h.example').then((b) => b.setUp('Org H'));
    const r = await upload(S.token, report({}, [disc('disc_00000000000000a1', { impact: { amountMinor: 100, amount: '1.00', currency: 'jpy', direction: 'under_billed', method: 'm' } })]));
    expect(r.status).toBe(400);
  });
  it('ING-07 replaying an identical report is idempotent', async () => {
    const S = await new hub.Browser().signIn('ivy@i.example').then((b) => b.setUp('Org I'));
    const body = report({}, [disc('disc_00000000000000a2')]);
    expect((await upload(S.token, body)).status).toBe(201);
    expect((await upload(S.token, body)).status).toBe(200);
  });
});

describe('ING-08 hosted/uploaded Stripe scan findings never retire', () => {
  it('a scan finding absent from the next scan is marked no longer detected', async () => {
    const { scanToReports } = await import('@kirbege/stripe');
    const S = await new hub.Browser().signIn('jay@j.example').then((b) => b.setUp('Org J'));
    const f = { confidence: 'confirmed' as const, customer: 'cus_1', invoice: 'in_1', invoiceUrl: '', meter: 'mtr_1', period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, counted: '10', invoiced: '5', amountMinor: 50, currency: 'usd', why: 'x' };
    const result = (findings: typeof f[]) => ({ scannedFrom: '2025-11-01T00:00:00Z', scannedTo: '2026-02-04T00:00:00Z', invoices: 1, lines: 1, compared: 1, notCompared: 0, findings, totals: {}, skipped: [], requests: 1, mode: 'test' as const });
    const day1 = scanToReports(result([f]), '2026-02-04T00:00:00Z')[0]!;
    expect((await upload(S.token, JSON.stringify(day1))).status).toBe(201);
    // Next day: the invoice was corrected, the scan finds nothing. The window moved by one day, as the hosted scan's does.
    const day2 = { ...scanToReports({ ...result([]), scannedFrom: '2025-11-02T00:00:00Z', scannedTo: '2026-02-05T00:00:00Z' }, '2026-02-05T00:00:00Z')[0]!, period: { start: '2025-11-02T00:00:00Z', end: '2026-02-05T00:00:00Z' } };
    expect((await upload(S.token, JSON.stringify(day2))).status).toBe(201);
    const [row] = await hub.db.system((tx) => tx.query<{ still_detected: boolean }>('select still_detected from discrepancies where org_id = $1', [S.orgId]));
    expect(row!.still_detected).toBe(false);
  });
});
