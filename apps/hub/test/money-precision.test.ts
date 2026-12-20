/**
 * Money at the edge of what a JSON integer holds exactly (2^53 - 1 minor units), through the hub: upload, storage as
 * BIGINT, sums in SQL and in code, and the read API. An amount is exact everywhere or it is refused; never rounded.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { closeSummary } from '../src/close.js';
import { formatMinor, parseMajorToMinor } from '../src/money.js';
import { customers as customerRows, overview } from '../src/queries.js';
import { parseReport } from '../src/reports.js';
import { startHub } from './helpers.js';

const MAX = Number.MAX_SAFE_INTEGER; // 9007199254740991
const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const FEB = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
const disc = (id: string, amountMinor: number | string, over: Record<string, unknown> = {}) => ({
  id, category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer: 'cus_x', period: JAN, cause: 'never_sent', group: 'grp_00000000000000aa',
  title: 't', expected: '10', actual: '0', measure: 'units', units: '10', impact: { amountMinor, amount: '1.00', currency: 'usd', direction: 'under_billed', method: 'm' },
  evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open', ...over,
});
const customer = (name: string, expectedChargeMinor: number | string, invoicedTotalMinor: number | string | null = null) =>
  ({ customer: name, ledgerUsage: '1', billedUsage: null, invoicedUsage: null, expectedChargeMinor, invoicedTotalMinor });
/** The report as JSON text. Amounts given as strings are written as bare digits, so a value no number can hold reaches the hub as sent. */
const report = (over: Record<string, unknown>, discs: Record<string, unknown>[], customers: Record<string, unknown>[] = []) => JSON.stringify({
  version: 1, generatedAt: '2026-02-02T00:00:00Z', period: JAN, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: {},
  summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '10', billedUnits: '0', discrepancies: 0, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  customers, discrepancies: discs, warnings: [], notChecked: [], ...over,
}).replace(/"(amountMinor|expectedChargeMinor|invoicedTotalMinor|recoveredMinor)":"(-?\d+)"/g, '"$1":$2');

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ now: () => new Date('2026-03-10T00:00:00Z') }); });
const org = async (email: string) => {
  const s = await (await new hub.Browser().signIn(email)).setUp(email.split('@')[1]!);
  const [{ id: projectId }] = await hub.db.system((tx) => tx.query<{ id: string }>('select id from projects where org_id = $1', [s.orgId])) as [{ id: string }];
  return { ...s, projectId };
};
const upload = async (token: string, body: string) => {
  const res = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body, headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, text: await res.text() };
};
const get = async (token: string, path: string) => { const res = await hub.api(token, path); return { status: res.status, text: await res.text() }; };

describe('a cause with money in both directions', () => {
  it('gives the charge to one customer and the credit to another as two amounts, and no single number for the two', async () => {
    const s = await org('a@bothways.test');
    const credit = disc('disc_00000000000000b2', -10_000, { customer: 'cus_y', impact: { amountMinor: -10_000, amount: '-100.00', currency: 'usd', direction: 'over_billed', method: 'm' } });
    expect((await upload(s.token, report({}, [disc('disc_00000000000000b1', 10_000), credit]))).status).toBe(201);
    const { data } = JSON.parse((await get(s.token, '/api/v1/causes')).text) as { data: Record<string, unknown>[] };
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ findings: 2, confirmedUnderMinor: 10_000, confirmedOverMinor: 10_000, potentialUnderMinor: 0, potentialOverMinor: 0 });
    // One taken from the other, 100.00 each way read 0: a cause with nothing confirmed (known issue 3, 2026-12-17).
    expect(Object.keys(data[0]!).filter((k) => /Minor$/.test(k)).sort()).toEqual(['confirmedOverMinor', 'confirmedUnderMinor', 'investigateMinor', 'potentialOverMinor', 'potentialUnderMinor']);
  });
});

describe('amounts at the limit of exact numbers', () => {
  it('Number.MAX_SAFE_INTEGER is taken, stored and returned to the last unit; negative too', async () => {
    const s = await org('a@max.test');
    const sent = report({}, [disc('disc_00000000000000a1', MAX)], [customer('cus_x', MAX, MAX)]);
    expect(sent).toContain('"amountMinor":9007199254740991');
    expect((await upload(s.token, sent)).status).toBe(201);
    const [row] = await hub.db.system((tx) => tx.query<{ impact_minor: string }>('select impact_minor::text from discrepancies where org_id = $1', [s.orgId]));
    expect(row!.impact_minor).toBe('9007199254740991');
    const list = await get(s.token, '/api/v1/discrepancies');
    expect(list.text).toContain('"impactMinor":9007199254740991');
    expect((JSON.parse(list.text) as { data: { impactMinor: number }[] }).data[0]!.impactMinor).toBe(MAX);
    const runs = JSON.parse((await get(s.token, '/api/v1/runs')).text) as { data: { summary: { confirmedUnderBilledMinor: number } }[] };
    expect(runs.data[0]!.summary.confirmedUnderBilledMinor).toBe(MAX);
    expect((await get(s.token, '/api/v1/causes')).text).toContain('"confirmedUnderMinor":9007199254740991');
    expect((await get(s.token, '/api/v1/exposure')).text).toContain('"underMinor":9007199254740991');
    // Over-billing is a negative amount: the same limit on the other side.
    const o = await org('a@negative.test');
    expect((await upload(o.token, report({}, [disc('disc_00000000000000a2', -MAX, { impact: { amountMinor: -MAX, amount: '-1', currency: 'usd', direction: 'over_billed', method: 'm' } })]))).status).toBe(201);
    expect((await get(o.token, '/api/v1/discrepancies')).text).toContain('"impactMinor":-9007199254740991');
    expect((JSON.parse((await get(o.token, '/api/v1/runs')).text) as { data: { summary: { confirmedOverBilledMinor: number } }[] }).data[0]!.summary.confirmedOverBilledMinor).toBe(MAX);
  });

  it('Number.MAX_SAFE_INTEGER + 1 is refused wherever a report carries money, as is anything larger', async () => {
    const s = await org('b@over.test');
    for (const big of ['9007199254740992', '9007199254740993', '-9007199254740992', '9223372036854775807', '1e21', '12.5']) {
      const bodies = [
        report({}, [disc('disc_00000000000000b1', big)]),
        report({}, [], [customer('c', big)]),
        report({}, [], [customer('c', 1, big)]),
        report({}, [disc('disc_00000000000000b2', 100, { status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: big, reference: 'in_1' } })]),
      ].map((b) => b.replace(/"(amountMinor|expectedChargeMinor|invoicedTotalMinor|recoveredMinor)":"([^"]+)"/g, '"$1":$2'));
      for (const body of bodies) {
        expect(body).toContain(big);
        const res = await upload(s.token, body);
        expect([res.status, big]).toEqual([400, big]);
        expect(res.text).toMatch(/Not a kirbege assure report/);
      }
    }
    expect(await hub.db.system((tx) => tx.query('select 1 from runs where org_id = $1', [s.orgId]))).toHaveLength(0);
  });

  it('amounts that each fit but together do not are refused on upload, with the reason', async () => {
    const s = await org('c@sum.test');
    const two = await upload(s.token, report({}, [disc('disc_00000000000000c1', MAX), disc('disc_00000000000000c2', 1)]));
    expect(two.status).toBe(400);
    expect(two.text).toContain('The findings\' amounts together: 9007199254740992 minor units is outside the range that can be held exactly');
    // Opposite signs do not cancel: under- and over-billing are reported side by side, and every sum must hold.
    expect((await upload(s.token, report({}, [disc('disc_00000000000000c1', MAX), disc('disc_00000000000000c2', -MAX)]))).status).toBe(400);
    expect((await upload(s.token, report({}, [], [customer('a', MAX), customer('b', 1)]))).text).toContain('The customers\' expected charges together');
    expect((await upload(s.token, report({}, [], [customer('a', 1, MAX), customer('b', 1, 1)]))).text).toContain('The customers\' invoiced totals together');
    expect((await upload(s.token, report({}, [disc('disc_00000000000000c1', MAX - 1), disc('disc_00000000000000c2', 1)]))).status).toBe(201);
  });

  it('adds up 20,000 customers exactly, in the close and on the customers page', async () => {
    const s = await org('d@many.test');
    const each = 450_359_962_737; // 20,000 of these are 9,007,199,254,740,000: 991 below the limit
    const many = Array.from({ length: 20_000 }, (_, i) => customer(`cus_${i}`, each, each - (i % 3)));
    const expected = 20_000n * BigInt(each);
    const invoiced = many.reduce((t, c) => t + BigInt(c.invoicedTotalMinor as number), 0n);
    expect((await upload(s.token, report({}, [], many))).status).toBe(201);
    const close = await hub.db.tenant(s.orgId, (tx) => closeSummary(tx, s.projectId, { start: new Date(JAN.start), end: new Date(JAN.end) }, new Date('2026-03-10T00:00:00Z'), 0));
    expect(BigInt(close!.expectedMinor)).toBe(expected);
    expect(BigInt(close!.invoicedMinor!)).toBe(invoiced);
    expect(formatMinor(close!.expectedMinor, 2)).toBe('90071992547400.00');
    expect((await hub.db.tenant(s.orgId, (tx) => customerRows(tx, s.projectId))).rows).toHaveLength(20_000);
    // One more customer takes the total past the limit: refused whole, nothing stored.
    const over = await upload(s.token, report({ generatedAt: '2026-02-03T00:00:00Z' }, [], [...many, customer('cus_last', 1000)]));
    expect(over.status).toBe(400);
    expect(over.text).toContain('The customers\' expected charges together: 9007199254741000 minor units');
  }, 60_000);

  it('a total across runs that no number holds is refused by the API and the dashboard, not rounded', async () => {
    const s = await org('e@across.test');
    expect((await upload(s.token, report({}, [disc('disc_00000000000000e1', MAX)]))).status).toBe(201);
    expect((await upload(s.token, report({ period: FEB, generatedAt: '2026-03-02T00:00:00Z' }, [disc('disc_00000000000000e2', 2, { period: FEB })]))).status).toBe(201);
    // Each finding alone is still stored exactly.
    const stored = await hub.db.system((tx) => tx.query<{ v: string }>('select impact_minor::text as v from discrepancies where org_id = $1 order by 1', [s.orgId]));
    expect(stored.map((r) => r.v)).toEqual(['2', '9007199254740991']);
    // Their sum is 2^53 + 1, which a number would show as 2^53. Every read that carries the project's totals says no.
    for (const path of ['/api/v1/causes', '/api/v1/exposure', '/api/v1/discrepancies']) {
      const res = await get(s.token, path);
      expect([path, res.status]).toEqual([path, 500]);
      expect(res.text).toMatch(/larger than 9007199254740991 minor units and cannot be shown exactly/);
      expect(res.text).not.toContain('9007199254740992');
    }
    await expect(hub.db.tenant(s.orgId, (tx) => overview(tx, s.projectId))).rejects.toThrow(/9007199254740993 minor units is outside the range/);
  });

  it('a BIGINT in the database past the limit is never returned as a rounded number', async () => {
    const s = await org('f@bigint.test');
    expect((await upload(s.token, report({}, [disc('disc_00000000000000f1', 100)]))).status).toBe(201);
    for (const stored of ['9223372036854775807', '-9223372036854775808', '9007199254740993']) {
      await hub.db.system((tx) => tx.query('update discrepancies set impact_minor = $2::bigint where org_id = $1', [s.orgId, stored]));
      for (const path of ['/api/v1/discrepancies', '/api/v1/discrepancies/disc_00000000000000f1', '/api/v1/causes', '/api/v1/exposure']) {
        const res = await get(s.token, path);
        expect([stored, path, res.status]).toEqual([stored, path, 500]);
        expect(res.text).not.toMatch(/"(impactMinor|confirmedMinor|underMinor)":\d/);
        // The most negative BIGINT has no absolute value in Postgres: there the database itself refuses the sum.
        if (!stored.startsWith('-')) expect(res.text).toContain('cannot be shown exactly');
      }
    }
    await hub.db.system((tx) => tx.query('update discrepancies set impact_minor = 100, status = \'resolved\', resolution = \'invoiced\', recovered_ref = \'in_1\', recovered_minor = $2::bigint where org_id = $1', [s.orgId, '9007199254740993']));
    expect((await get(s.token, '/api/v1/discrepancies')).status).toBe(500);
    expect((await get(s.token, `/api/v1/statuses?start=${JAN.start}&end=${JAN.end}`)).status).toBe(500);
    await hub.db.system((tx) => tx.query('update discrepancies set recovered_minor = 100 where org_id = $1', [s.orgId]));
    expect((await get(s.token, `/api/v1/statuses?start=${JAN.start}&end=${JAN.end}`)).text).toContain('"recoveredMinor":100');
  });
});

describe('amounts typed into the dashboard', () => {
  it('are read by string arithmetic, per currency, up to the limit and no further', () => {
    expect(parseMajorToMinor('12.34', 2)).toBe(1234n);
    expect(parseMajorToMinor('1,234', 0)).toBe(1234n); // yen: no decimals
    expect(parseMajorToMinor('1.5', 0)).toBeNull();
    expect(parseMajorToMinor('1,234,567.89', 2)).toBe(123_456_789n);
    // A decimal comma: 12.34 to whoever typed it. Read as 1,234.00, a threshold would accept findings 100 times its size.
    for (const typed of ['12,34', '12,3', '1,2345', '1234,567', '12,345,6', ',123', '1.234,56', '12.3,4']) expect(parseMajorToMinor(typed, 2), typed).toBeNull();
    expect(parseMajorToMinor('1.234', 3)).toBe(1234n); // dinar: three
    expect(parseMajorToMinor('1.2345', 3)).toBeNull();
    expect(parseMajorToMinor('90071992547409.91', 2)).toBe(BigInt(MAX));
    expect(parseMajorToMinor('90071992547409.92', 2)).toBeNull();
    expect(parseMajorToMinor('999999999999999', 0)).toBe(999_999_999_999_999n); // fifteen digits is the most the form takes
    expect(parseMajorToMinor('999999999999999', 2)).toBeNull(); // 99,999,999,999,999,900 minor units: past the limit
    expect(parseMajorToMinor('999999999999999', 6)).toBeNull(); // would not fit a BIGINT either
    expect(parseMajorToMinor('-1', 2)).toBeNull();
  });

  it('a report\'s summary is recomputed from its findings exactly', () => {
    const r = parseReport(report({}, [disc('disc_00000000000000d1', MAX - 7), disc('disc_00000000000000d2', 7), disc('disc_00000000000000d3', 0, { confidence: 'potential' })]));
    expect(r.summary).toMatchObject({ confirmedUnderBilledMinor: MAX, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, discrepancies: 3 });
    expect(JSON.parse(JSON.stringify(r.summary))).toEqual(r.summary);
  });
});
