/**
 * What was settled: every amount found is in exactly one line of the close, only a decision that fits the finding is
 * taken, and the files finance bills from leave out what someone already decided. (2026-12-16 review, the ninth.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { restId, type Exposure } from '@kirbege/core';
import { closeSummary } from '../src/close.js';
import { customerDetail, overview } from '../src/queries.js';
import { NO_THRESHOLD } from '../src/totals.js';
import { startHub } from './helpers.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const NOW = new Date('2026-02-12T00:00:00Z');
const text = (page: string) => page.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
const id = (n: number) => `disc_${String(n).padStart(16, '0')}`;

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ now: () => NOW }); }, 60_000);

async function company(name: string) {
  const b = await new hub.Browser().signIn(`owner@${name}.test`);
  const org = await b.setUp(name);
  const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
  const found = (n: number, amountMinor: number, over: object = {}) => ({
    id: id(n), category: amountMinor < 0 ? 'duplicate_usage' : 'missing_usage', confidence: 'confirmed', severity: 'high', customer: `cus_${n}`, period, title: `finding ${n}`, expected: '10', actual: '20', measure: 'units', units: '10',
    impact: { amountMinor, amount: (amountMinor / 100).toFixed(2), currency: 'usd', direction: amountMinor < 0 ? 'over_billed' : 'under_billed', method: 'm' }, evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open',
    recovery: { action: amountMinor < 0 ? 'credit' : 'invoice_item', text: 'By hand.' }, ...over,
  });
  let hour = 0;
  return {
    b, org, found,
    upload: async (discrepancies: unknown[]) => {
      const r = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify({
        version: 1, generatedAt: `2026-02-02T${String(hour++).padStart(2, '0')}:00:00Z`, period, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: {}, warnings: [], notChecked: [],
        customers: [{ customer: 'cus_1', ledgerUsage: '10', billedUsage: '10', invoicedUsage: '10', expectedChargeMinor: 110_000, invoicedTotalMinor: 100_000, discrepancies: 1 }], discrepancies,
        summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '10', billedUnits: '20', discrepancies: discrepancies.length, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
      }) });
      expect(r.status, await r.clone().text()).toBe(201);
    },
    decide: (n: number, body: Record<string, string>) => b.post(`${org.base}/discrepancies/${id(n)}/status`, { note: '', ...body }),
    close: async () => (await hub.db.tenant(org.orgId, (tx) => closeSummary(tx, p!.id, { start: new Date(period.start), end: new Date(period.end) }, NOW, NO_THRESHOLD)))!,
    exposure: async () => ((await (await hub.api(org.token, '/api/v1/exposure')).json()) as { data: Exposure }).data,
    totals: () => hub.db.tenant(org.orgId, async (tx) => ({ home: await overview(tx, p!.id), customer: await customerDetail(tx, p!.id, 'cus_1') })),
    api: async (n: number) => ((await (await hub.api(org.token, `/api/v1/discrepancies/${id(n)}`)).json()) as { data: { status: string; recoveredMinor: number | null; countedRecoveredMinor: number | null } }).data,
  };
}

describe('every amount found is in one line of the close', () => {
  it('what a settled issue did not recover is shown, and counts as unrecovered', async () => {
    const c = await company('partly');
    await c.upload([c.found(1, 10_000), c.found(2, -5_000), c.found(3, 700), c.found(4, -300)]);
    expect((await c.decide(1, { status: 'recovered', resolution: 'invoiced', reference: 'in_1', recovered: '60.00' })).res.status).toBe(303);
    expect((await c.decide(2, { status: 'recovered', resolution: 'credited', reference: 'cn_1', recovered: '20.00' })).res.status).toBe(303);
    expect((await c.decide(3, { status: 'accepted_risk' })).res.status).toBe(303);
    expect((await c.decide(4, { status: 'accepted_risk' })).res.status).toBe(303);
    const s = await c.close();
    const o = s.outcomes;
    expect([s.found.underMinor, o.preventedMinor + o.billedAfterMinor + o.writtenOffUnderMinor + o.notRecoveredMinor + s.open.confirmedUnderMinor]).toEqual([10_700, 10_700]);
    expect([s.found.overMinor, o.overPreventedMinor + o.creditedMinor + o.writtenOffOverMinor + o.notCreditedMinor + s.open.confirmedOverMinor]).toEqual([5_300, 5_300]);
    expect([o.notRecoveredMinor, o.notCreditedMinor, o.writtenOffUnderMinor, o.writtenOffOverMinor]).toEqual([4_000, 3_000, 700, 300]);
    expect(s.rates.unrecoveredBp).toBe(470); // 47.00 of 1,000.00 invoiced: 40.00 not recovered and 7.00 written off
    const page = text((await c.b.get(`${c.org.base}/close`)).text);
    expect(page).toContain('Settled, and not recovered 40.00 USD');
    expect(page).toContain('Settled, and not credited 30.00 USD');
    expect(page).toContain('unrecovered so far (open, written off or settled without it): 4.70% of invoiced');
  });

  it('nothing settled for less: no such line', async () => {
    const c = await company('whole');
    await c.upload([c.found(1, 10_000), c.found(2, -5_000)]);
    await c.decide(1, { status: 'recovered', resolution: 'invoiced', reference: 'in_1' });
    const s = await c.close();
    expect([s.outcomes.billedAfterMinor, s.outcomes.notRecoveredMinor, s.outcomes.notCreditedMinor, s.rates.unrecoveredBp]).toEqual([10_000, 0, 0, 0]);
    expect(text((await c.b.get(`${c.org.base}/close`)).text)).not.toContain('Settled, and not');
  });

  it('a decision carried over by the command line without its document is in that line, and in the sign-off\'s numbers', async () => {
    const c = await company('nodocument');
    await c.upload([c.found(1, 10_000, { status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: 10_000 } })]);
    const s = await c.close();
    expect([s.found.underMinor, s.outcomes.billedAfterMinor, s.outcomes.notRecoveredMinor, s.outcomes.unevidencedMinor, s.rates.unrecoveredBp]).toEqual([10_000, 0, 10_000, 10_000, 1_000]);
    expect(s.snapshot.notRecoveredMinor).toBe(10_000);
    // A finding worth less than was recorded for it: nothing is owed the other way.
    const d = await company('worthless');
    await d.upload([d.found(1, 10_000)]);
    await d.decide(1, { status: 'recovered', resolution: 'invoiced', reference: 'in_1' });
    await d.upload([d.found(1, 4_000)]);
    expect((await d.close()).outcomes.notRecoveredMinor).toBe(0);
    // And what was billed beyond it is said, in the close and on the issue, without changing what is recorded (2026-12-16 review).
    const now = await d.close();
    expect([now.found.underMinor, now.outcomes.billedAfterMinor, now.outcomes.billedBeyondMinor, now.outcomes.creditedBeyondMinor]).toEqual([4_000, 10_000, 6_000, 0]);
    expect([now.snapshot.billedBeyondMinor, now.snapshot.creditedBeyondMinor]).toEqual([6_000, 0]);
    const said = text((await d.b.get(`${d.org.base}/close`)).text);
    expect(said).toContain('60.00 USD was billed by hand beyond what those issues come to now');
    expect(text((await d.b.get(`${d.org.base}/discrepancies/${id(1)}`)).text)).toContain('That is 60.00 USD more than this issue comes to now');
    // The other way, and one without its document, which is in no amount.
    const e = await company('beyond-credit');
    await e.upload([e.found(1, -10_000), e.found(2, 10_000), e.found(3, 10_000, { status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: 10_000 } })]);
    await e.decide(1, { status: 'recovered', resolution: 'credited', reference: 'cn_1' });
    await e.decide(2, { status: 'recovered', resolution: 'usage_corrected' });
    expect((await e.close()).outcomes.creditedBeyondMinor).toBe(0);
    expect(text((await e.b.get(`${e.org.base}/close`)).text)).not.toContain('beyond what those issues');
    await e.upload([e.found(1, -7_000), e.found(2, 1_000), e.found(3, 1_000)]);
    const after = (await e.close()).outcomes;
    expect([after.creditedBeyondMinor, after.billedBeyondMinor]).toEqual([3_000, 0]);
    expect(text((await e.b.get(`${e.org.base}/close`)).text)).toContain('30.00 USD was credited beyond what those issues come to now');
    for (const n of [2, 3]) expect(text((await e.b.get(`${e.org.base}/discrepancies/${id(n)}`)).text)).not.toContain('more than this issue comes to now');
  });
});

describe('a decision fits what the issue found', () => {
  it('usage not billed is not credited, and over-billing is not billed after all: one by one and together', async () => {
    const c = await company('direction');
    await c.upload([c.found(1, 10_000), c.found(2, -5_000), c.found(3, 0)]);
    const credited = await c.decide(1, { status: 'recovered', resolution: 'credited', reference: 'cn_1' });
    expect(credited.res.status).toBe(400);
    expect(text(credited.text)).toContain('This issue is usage that was not billed, so a credit does not settle it');
    const billed = await c.decide(2, { status: 'recovered', resolution: 'invoiced', reference: 'in_1' });
    expect(billed.res.status).toBe(400);
    expect(text(billed.text)).toContain('This issue is over-billing, so billing more does not settle it');
    const bulk = (n: number, resolution: string) => c.b.post(`${c.org.base}/discrepancies/bulk`, { id: id(n), status: 'recovered', resolution, reference: 'x_1', note: '' });
    expect((await bulk(1, 'credited')).res.status).toBe(400);
    expect((await bulk(2, 'invoiced')).res.status).toBe(400);
    expect((await c.totals()).home.open).toBe(3);
    expect((await bulk(1, 'invoiced')).res.status).toBe(303);
    expect((await bulk(2, 'credited')).res.status).toBe(303);
    const e = await c.exposure();
    expect([e.recoveredMinor, e.refundedMinor]).toEqual([10_000, 5_000]);
  });

  it('a credit on an issue that a later report cannot price, or finds to be nothing, is still credited money wherever that is added up', async () => {
    // Before: counted nowhere once the amount was gone, though the credit note is still with the issue (2026-12-16 code review).
    const c = await company('unpriced');
    await c.upload([c.found(1, -5_000), c.found(2, -2_000), c.found(3, -300)]);
    for (const n of [1, 2, 3]) expect((await c.decide(n, { status: 'recovered', resolution: 'credited', reference: `cn_${n}` })).res.status).toBe(303);
    await c.upload([c.found(1, -5_000), c.found(2, 0, { impact: { amountMinor: null, amount: null, currency: 'usd', direction: 'over_billed', method: 'm' } }), c.found(3, 0)]);
    const [e, { home }, s] = [await c.exposure(), await c.totals(), await c.close()];
    expect([e.refundedMinor, home.refundedMinor, s.outcomes.creditedMinor, (await c.api(2)).countedRecoveredMinor, (await c.api(3)).countedRecoveredMinor]).toEqual([7_300, 7_300, 7_300, 2_000, 300]);
    // It settles no amount found now, and is said to be beyond what the issues come to.
    expect([s.found.overMinor, s.outcomes.notCreditedMinor, s.outcomes.creditedBeyondMinor]).toEqual([5_000, 0, 2_300]);
  });

  it('one that arrives with a report is not taken over either: it stays open and says why', async () => {
    for (const second of [false, true]) {
      const c = await company(`carried${second ? 'second' : ''}`);
      if (second) await hub.db.system((tx) => tx.query('update organizations set require_second_approval = true where id = $1', [c.org.orgId]));
      await c.upload([c.found(1, 10_000, { status: 'resolved', resolution: { kind: 'credited', recoveredMinor: 10_000, reference: 'cn_1' } }), c.found(2, -5_000, { status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: 5_000, reference: 'in_1' } })]);
      const s = await c.close();
      expect([s.open.confirmedUnderMinor, s.open.confirmedOverMinor, s.outcomes.creditedMinor, s.outcomes.billedAfterMinor], String(second)).toEqual([10_000, 5_000, 0, 0]);
      expect(text((await c.b.get(`${c.org.base}/discrepancies/${id(1)}`)).text)).toContain('a credit does not settle it');
    }
  });

  it('settled one way, then found the other way round: the decision stands on what it was made on, and the new amount is open', async () => {
    const c = await company('turned');
    await c.upload([c.found(1, -10_000), c.found(2, 6_000)]);
    await c.decide(1, { status: 'recovered', resolution: 'credited', reference: 'cn_1' });
    await c.decide(2, { status: 'recovered', resolution: 'invoiced', reference: 'in_1' });
    await c.upload([c.found(1, 8_000), c.found(2, -4_000)]);
    const s = await c.close();
    // 100.00 was credited and 60.00 billed, each for what was found then. Nobody has decided about 80.00 and 40.00.
    expect([s.outcomes.creditedMinor, s.outcomes.billedAfterMinor, s.outcomes.notRecoveredMinor, s.outcomes.notCreditedMinor]).toEqual([10_000, 6_000, 0, 0]);
    expect([s.open.confirmedUnderMinor, s.open.confirmedOverMinor, s.found.underMinor, s.found.overMinor]).toEqual([8_000, 4_000, 14_000, 14_000]);
    const e = await c.exposure();
    const { home } = await c.totals();
    expect([e.recoveredMinor, e.refundedMinor, home.recoveredMinor, home.refundedMinor]).toEqual([6_000, 10_000, 6_000, 10_000]);
    expect(text((await c.b.get(`${c.org.base}/discrepancies/${restId(id(1))}`)).text)).toContain('The opposite was settled here before, 100 USD over-billed');
  });
});

describe('the files finance works from', () => {
  it('charges.csv leaves out an issue with a decision waiting for a second person, and names the customer', async () => {
    const c = await company('waiting');
    await hub.db.system((tx) => tx.query('update organizations set require_second_approval = true where id = $1', [c.org.orgId]));
    await c.upload([c.found(1, 10_000), c.found(2, -5_000), c.found(3, 700)]);
    const rows = async () => (await c.b.get(`${c.org.base}/charges.csv?preamble=0`)).text.trim().split('\n').slice(1).map((l) => l.split(',')[1]);
    expect(await rows()).toEqual(['cus_1', 'cus_2', 'cus_3']);
    await c.decide(1, { status: 'recovered', resolution: 'invoiced', reference: 'in_1' });
    await c.decide(2, { status: 'recovered', resolution: 'credited', reference: 'cn_1' });
    expect(await rows()).toEqual(['cus_3']);
    expect((await c.b.get(`${c.org.base}/charges.csv`)).text).toContain('Left out for 2 customers (cus_1, cus_2): a decision on the issue is waiting for a second approval');
    expect((await c.b.get(`${c.org.base}/charges.csv`)).text).not.toContain('the amount was already decided');

    // The command line writes the same file from the statuses it reads here, and is told.
    const statuses = (await (await hub.api(c.org.token, `/api/v1/statuses?start=${period.start}&end=${period.end}`)).json()) as { discrepancies: { id: string; status: string; hold?: string }[] };
    expect(Object.fromEntries(statuses.discrepancies.map((d) => [d.id, [d.status, d.hold]]))).toEqual({
      [id(1)]: ['open', expect.stringContaining('waiting for a second approval')], [id(2)]: ['open', expect.stringContaining('waiting for a second approval')], [id(3)]: ['open', undefined],
    });
  });

  it('the recovered column, and the API, add up to what the hub counts', async () => {
    const c = await company('columns');
    await c.upload([
      c.found(1, 10_000), c.found(2, -5_000), c.found(3, 700), c.found(4, 900, { status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: 900 } }), c.found(5, 300),
    ]);
    await c.decide(1, { status: 'recovered', resolution: 'invoiced', reference: 'in_1', recovered: '60.00' });
    await c.decide(2, { status: 'recovered', resolution: 'credited', reference: 'cn_1' });
    await c.decide(3, { status: 'recovered', resolution: 'usage_corrected' });
    const [head, ...lines] = (await c.b.get(`${c.org.base}/discrepancies.csv?preamble=0`)).text.trim().split('\n').map((l) => l.split(','));
    const of = Object.fromEntries(lines.map((l) => [l[0], l[head!.indexOf('recovered')]]));
    expect(of).toEqual({ [id(1)]: '60.00', [id(2)]: '50.00', [id(3)]: '7.00', [id(4)]: '0.00', [id(5)]: '' });
    const { home } = await c.totals();
    expect([home.recoveredMinor, home.refundedMinor, home.unevidencedMinor]).toEqual([6_700, 5_000, 900]);
    expect((await c.api(4))).toMatchObject({ recoveredMinor: 900, countedRecoveredMinor: 0 });
    expect((await c.api(1))).toMatchObject({ recoveredMinor: 6_000, countedRecoveredMinor: 6_000 });
    expect((await c.api(5))).toMatchObject({ recoveredMinor: null, countedRecoveredMinor: null });
  });
});
