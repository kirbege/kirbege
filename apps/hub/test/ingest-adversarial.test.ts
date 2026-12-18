/**
 * Report uploads from a token that is hostile, broken or simply racing itself: the same report many times at once,
 * runs arriving out of order, an old report played back, and bodies that are not reports at all. What the hub shows
 * afterwards must be what the newest honest report says, once, to the last minor unit.
 * (ingest-integrity.test.ts holds the earlier review's cases; money-precision.test.ts the limits of exact amounts.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const disc = (id: string, over: Record<string, unknown> = {}) => ({
  id, category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer: 'cus_x', period,
  title: 't', expected: '10', actual: '0', measure: 'units', units: '10', impact: { amountMinor: 100, amount: '1.00', currency: 'usd', direction: 'under_billed', method: 'm' },
  evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open', ...over,
});
const amount = (minor: number) => ({ impact: { amountMinor: minor, amount: (minor / 100).toFixed(2), currency: 'usd', direction: 'under_billed', method: 'm' } });
const reportObject = (over: Record<string, unknown>, discs: Record<string, unknown>[]) => ({
  version: 1, generatedAt: '2026-02-02T00:00:00Z', period, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: {},
  summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '10', billedUnits: '0', discrepancies: 0, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  customers: [], discrepancies: discs, warnings: [], notChecked: [], ...over,
});
const report = (over: Record<string, unknown>, discs: Record<string, unknown>[]) => JSON.stringify(reportObject(over, discs));

let hub: Awaited<ReturnType<typeof startHub>>;
const NOW = new Date('2026-02-10T00:00:00Z');
beforeAll(async () => { hub = await startHub({ now: () => NOW }); });
const org = async (email: string) => (await new hub.Browser().signIn(email)).setUp(email.split('@')[1]!);
const upload = (token: string, body: string | Uint8Array) => hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body, headers: { Authorization: `Bearer ${token}` } });
const sys = <T>(sql: string, params: unknown[] = []) => hub.db.system((tx) => tx.query<T>(sql, params));
const runs = async (orgId: string) => (await sys<{ n: number }>('select count(*)::int as n from runs where org_id = $1', [orgId]))[0]!.n;

describe('uploads racing each other', () => {
  it('the same report sent eight times at once is one run, and seven answers say so', async () => {
    const s = await org('a@same.test');
    const body = report({}, [disc('disc_00000000000000a1')]);
    const answers = await Promise.all(Array.from({ length: 8 }, () => upload(s.token, body).then(async (r) => ({ status: r.status, body: await r.json() as { runId: string; duplicate: boolean } }))));
    expect(answers.every((a) => a.status === 200 || a.status === 201), JSON.stringify(answers.map((a) => a.status))).toBe(true);
    expect(answers.filter((a) => !a.body.duplicate)).toHaveLength(1);
    expect(new Set(answers.map((a) => a.body.runId)).size).toBe(1);
    expect(await runs(s.orgId)).toBe(1);
    expect(await sys('select 1 from discrepancies where org_id = $1', [s.orgId])).toHaveLength(1);
    expect(await sys('select 1 from run_findings where org_id = $1', [s.orgId])).toHaveLength(1);
  }, 60_000);

  it('runs for one period arriving together and out of order leave each finding once, as the newest run has it', async () => {
    const s = await org('a@order.test');
    // Six runs, generated a minute apart, each pricing the same finding differently; sent newest first and all at once.
    const bodies = [1, 2, 3, 4, 5, 6].map((i) => report({ generatedAt: `2026-02-02T00:0${i}:00Z` }, [disc('disc_00000000000000b1', amount(i * 1000 + 7)), ...(i < 6 ? [disc(`disc_00000000000000c${i}`, amount(50))] : [])]));
    const answers = await Promise.all([...bodies].reverse().map((b) => upload(s.token, b).then((r) => r.status)));
    expect(answers).toEqual([201, 201, 201, 201, 201, 201]);
    expect(await runs(s.orgId)).toBe(6);
    const rows = await sys<{ id: string; impact_minor: string; still_detected: boolean }>('select id, impact_minor::text, still_detected from discrepancies where org_id = $1 order by id', [s.orgId]);
    expect(rows.find((r) => r.id === 'disc_00000000000000b1')).toEqual({ id: 'disc_00000000000000b1', impact_minor: '6007', still_detected: true });
    // Findings only older runs had are no longer detected; none is stored twice.
    expect(rows.filter((r) => r.id.startsWith('disc_00000000000000c')).map((r) => r.still_detected)).toEqual([false, false, false, false, false]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    // An old report played back afterwards (changed by a byte, so not the same upload) is kept as a run and changes nothing shown.
    const replay = report({ generatedAt: '2026-02-02T00:01:00Z', plan: 'p ' }, [disc('disc_00000000000000b1', amount(1)), disc('disc_00000000000000c1', amount(999_999))]);
    expect((await upload(s.token, replay)).status).toBe(201);
    const after = await sys<{ id: string; impact_minor: string; still_detected: boolean }>('select id, impact_minor::text, still_detected from discrepancies where org_id = $1 order by id', [s.orgId]);
    expect(after).toEqual(rows);
    // The API's figures are those of the newest run: one confirmed finding of 60.07.
    const exposure = await (await hub.api(s.token, '/api/v1/discrepancies?active=1')).json() as { data: { id: string; impactMinor: number; stillDetected: boolean }[] };
    expect(exposure.data.filter((d) => d.stillDetected).map((d) => [d.id, d.impactMinor])).toEqual([['disc_00000000000000b1', 6007]]);
  }, 60_000);

  it('a late run without a finding the newest has does not close it', async () => {
    const s = await org('a@late-clean.test');
    expect((await upload(s.token, report({ generatedAt: '2026-02-05T00:00:00Z' }, [disc('disc_0000000000000ab1', amount(700))]))).status).toBe(201);
    const late = await upload(s.token, report({ generatedAt: '2026-02-04T00:00:00Z' }, []));
    expect([late.status, (await late.json() as { noLongerDetected: number }).noLongerDetected]).toEqual([201, 0]);
    expect(await sys('select still_detected from discrepancies where org_id = $1', [s.orgId])).toEqual([{ still_detected: true }]);
  }, 60_000);

  it('a late run (older than one already here) adds nothing to what is open, and alerts nobody', async () => {
    const s = await org('a@late.test');
    const send = async (body: string) => { const r = await upload(s.token, body); return { status: r.status, body: await r.json() as { newConfirmed: number; new: number } }; };
    expect((await send(report({ generatedAt: '2026-02-05T00:00:00Z' }, [disc('disc_0000000000000aa1', amount(700))]))).body).toMatchObject({ new: 1, newConfirmed: 1 });
    // Yesterday's job finishes late: it still lists a finding today's run no longer has, and prices the shared one differently.
    const late = await send(report({ generatedAt: '2026-02-04T00:00:00Z' }, [disc('disc_0000000000000aa1', amount(900)), disc('disc_0000000000000aa2', amount(123_456))]));
    expect(late).toMatchObject({ status: 201, body: { newConfirmed: 0 } });
    expect(await sys('select id, impact_minor::text, still_detected from discrepancies where org_id = $1 order by id', [s.orgId])).toEqual([
      { id: 'disc_0000000000000aa1', impact_minor: '700', still_detected: true },
      { id: 'disc_0000000000000aa2', impact_minor: '123456', still_detected: false },
    ]);
    // The open total is the newest run's: 7.00, not 1,241.56.
    const { data } = await (await hub.api(s.token, '/api/v1/exposure')).json() as { data: unknown };
    expect(JSON.stringify(data)).not.toContain('123456');
    expect(JSON.stringify(data)).not.toContain('124156');
    // The next run decides again: if it finds the late one's finding, it is open once more.
    await send(report({ generatedAt: '2026-02-06T00:00:00Z' }, [disc('disc_0000000000000aa1', amount(700)), disc('disc_0000000000000aa2', amount(50))]));
    expect(await sys('select id, impact_minor::text, still_detected from discrepancies where org_id = $1 order by id', [s.orgId])).toEqual([
      { id: 'disc_0000000000000aa1', impact_minor: '700', still_detected: true },
      { id: 'disc_0000000000000aa2', impact_minor: '50', still_detected: true },
    ]);
  }, 60_000);

  it('a report for another period neither retires nor rewrites this period\'s findings', async () => {
    const s = await org('a@periods.test');
    expect((await upload(s.token, report({}, [disc('disc_00000000000000d1')]))).status).toBe(201);
    const feb = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
    expect((await upload(s.token, report({ generatedAt: '2026-02-09T00:00:00Z', period: feb }, [disc('disc_00000000000000d2', { period: feb })]))).status).toBe(201);
    expect(await sys('select id, still_detected from discrepancies where org_id = $1 order by id', [s.orgId])).toEqual([{ id: 'disc_00000000000000d1', still_detected: true }, { id: 'disc_00000000000000d2', still_detected: true }]);
  }, 60_000);
});

describe('bodies that are not reports', () => {
  it('are refused whole, with a 4xx, and leave nothing behind', async () => {
    const s = await org('a@junk.test');
    expect((await upload(s.token, report({}, [disc('disc_00000000000000e1')]))).status).toBe(201);
    const before = { runs: await runs(s.orgId), findings: await sys('select id, impact_minor::text, status from discrepancies where org_id = $1', [s.orgId]) };
    const d = (over: Record<string, unknown>) => report({ generatedAt: '2026-02-03T00:00:00Z' }, [disc('disc_00000000000000e2', over)]);
    const impact = (over: Record<string, unknown>) => d({ impact: { amountMinor: 100, amount: '1.00', currency: 'usd', direction: 'under_billed', method: 'm', ...over } });
    const bad: [string, string | Uint8Array][] = [
      ['empty', ''], ['null', 'null'], ['an array', '[]'], ['a string', '"report"'], ['cut short', report({}, []).slice(0, -5)],
      ['not UTF-8', new Uint8Array([0xff, 0xfe, 0x7b, 0x7d])],
      ['nested a hundred thousand deep', '['.repeat(100_000)],
      ['a fractional amount', impact({ amountMinor: 100.5 })], ['an amount as text', impact({ amountMinor: '100' })], ['an amount past exact integers', impact({ amountMinor: 9007199254740992 })],
      ['an amount in exponent form past them', impact({ amountMinor: 1e21 })], ['another currency', impact({ currency: 'eur' })],
      ['a negative recovered amount', d({ status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: -1, reference: 'in_1' } })],
      ['a fractional recovered amount', d({ status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: 0.5, reference: 'in_1' } })],
      ['an unknown status', d({ status: 'paid' })], ['an unknown confidence', d({ confidence: 'certain' })], ['an id that is not one', d({ id: 'disc_<script>alert(1)</script>' })],
      ['an id in capitals', d({ id: 'DISC_00000000000000E2' })], ['a title past its limit', d({ title: 'x'.repeat(1001) })],
      ['a link that is not to the Stripe Dashboard', d({ evidence: [{ kind: 'invoice', ref: 'in_1', detail: 'x', url: 'javascript:alert(1)' }] })],
      ['a link to another site', d({ evidence: [{ kind: 'invoice', ref: 'in_1', detail: 'x', url: 'https://dashboard.stripe.com.evil.example/invoices/in_1' }] })],
      ['a time that is no time', d({ detectedAt: 'yesterday' })], ['a time without a zone', d({ detectedAt: '2026-02-02T00:00:00' })],
      ['a currency in capitals', report({ currency: 'USD' }, [])], ['a currency of four letters', report({ currency: 'usdx' }, [])], ['seven minor digits', report({ minorUnitDigits: 7 }, [])],
      ['a period that ends before it starts', report({ period: { start: period.end, end: period.start } }, [])], ['a period of no length', report({ period: { start: period.start, end: period.start } }, [])],
      ['another version', report({ version: 2 }, [])], ['the same finding twice', report({ generatedAt: '2026-02-03T00:00:00Z' }, [disc('disc_00000000000000e3'), disc('disc_00000000000000e3')])],
      ['a customer total that is not a number', report({ customers: [{ customer: 'c', ledgerUsage: 'NaN', billedUsage: null, invoicedUsage: null, expectedChargeMinor: 1, invoicedTotalMinor: null }] }, [])],
      ['a customer total that is infinite', report({ customers: [{ customer: 'c', ledgerUsage: 'Infinity', billedUsage: null, invoicedUsage: null, expectedChargeMinor: 1, invoicedTotalMinor: null }] }, [])],
      ['a customer charge with a fraction', report({ customers: [{ customer: 'c', ledgerUsage: '1', billedUsage: null, invoicedUsage: null, expectedChargeMinor: 1.25, invoicedTotalMinor: null }] }, [])],
    ];
    for (const [what, body] of bad) {
      const res = await upload(s.token, body);
      expect(res.status, what).toBeGreaterThanOrEqual(400);
      expect(res.status, what).toBeLessThan(500);
    }
    // Past 10 MB the body is not read.
    expect((await upload(s.token, report({ plan: 'p' }, []).replace('"warnings":[]', `"warnings":["${'x'.repeat(1900)}"${`,"${'x'.repeat(1900)}"`.repeat(5600)}]`))).status).toBe(413);
    expect({ runs: await runs(s.orgId), findings: await sys('select id, impact_minor::text, status from discrepancies where org_id = $1', [s.orgId]) }).toEqual(before);
    // Keys that would reach an object's prototype are data like any other: nothing global changes, the report is refused or stored as is.
    const polluted = `${report({ generatedAt: '2026-02-04T00:00:00Z' }, []).slice(0, -1)},"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}`;
    expect((await upload(s.token, polluted)).status).toBeLessThan(500);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  }, 120_000);

  it('a read-only token, a revoked one and no token upload nothing', async () => {
    const s = await org('a@scope.test');
    const b = await new hub.Browser().signIn('a@scope.test');
    const [{ id: projectId }] = await sys<{ id: string }>('select id from projects where org_id = $1', [s.orgId]) as [{ id: string }];
    const made = await b.post(`/o/${s.orgId}/settings/tokens`, { name: 'reader', project: projectId, scope: 'read' });
    const reader = /(kbk_[0-9A-Za-z]{43})/.exec(made.text)![1]!;
    expect((await hub.api(reader, '/api/v1/runs')).status).toBe(200);
    const body = report({}, [disc('disc_00000000000000f1')]);
    expect((await upload(reader, body)).status).toBe(403);
    expect((await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body })).status).toBe(401);
    expect((await upload('kbk_' + 'A'.repeat(43), body)).status).toBe(401);
    for (const path of ['/api/v1/failures', '/api/v1/drills', '/api/v1/runs/00000000-0000-4000-8000-000000000000/evidence']) {
      expect((await hub.app.request(`http://hub.test${path}`, { method: 'POST', body: '{}', headers: { Authorization: `Bearer ${reader}`, 'Content-Type': 'application/json' } })).status, path).toBe(403);
    }
    expect(await runs(s.orgId)).toBe(0);
  }, 60_000);
});
