/**
 * How a provider's meter counts, and what that leaves of a difference (src/providers.ts, countsUnlike): whose count is in
 * doubt, where plans have meters of their own, where IDs are mapped, where usage is split by a property, and where the
 * run reads invoices alone (2026-12-17 review). Each provider's own words for it are in right-bill-every-reader.test.ts.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '@kirbege/core';
import { meterKind } from '@kirbege/providers';
import { main } from '../src/cli.js';
import { asRecorded, countsUnlike, eachIsOne, type UsageResult } from '../src/providers.js';

describe('what a meter\'s number can be set against', () => {
  const alike = (said: string | undefined, ours: 'sum' | 'count' | 'last', ones = false) => countsUnlike(meterKind(said), 'Meter m', ours, () => ones) === null;
  it('a sum with a sum, a count with a count, the last with the last', () => {
    for (const ours of ['sum', 'count', 'last'] as const) expect(['sum', 'count', 'last'].filter((said) => alike(said, ours)), ours).toEqual([ours]);
  });
  it('a sum and a count are one where every record is one unit, and the last value is neither', () => {
    expect([alike('sum', 'count', true), alike('count', 'sum', true), alike('last', 'sum', true), alike('sum', 'last', true)]).toEqual([true, true, false, false]);
    expect(eachIsOne([{ quantity: '1' }, { quantity: '1.0' }, { quantity: '3', count: 3 }, { quantity: '9', billable: false }])).toBe(true);
    expect(eachIsOne([{ quantity: '1' }, { quantity: '2' }])).toBe(false);
  });
  it('a largest or a unique value is nothing your records add up to, not even where each is one', () => {
    for (const said of ['max', 'MAX', 'max_agg', 'unique', 'UNIQUE_COUNT', 'unique_count_agg', 'avg', 'min', 'weighted_sum_agg']) for (const ours of ['sum', 'count', 'last'] as const) expect(alike(said, ours, true), `${said} ${ours}`).toBe(false);
  });
  it('days that add up are a sum, or a count of events or of unique values no two days share: compared, and the unit not known', () => {
    const total = { kind: 'total' as const, words: 'adds its days up' };
    for (const ours of ['sum', 'count'] as const) for (const ones of [true, false]) expect(countsUnlike(total, 'Meter m', ours, () => ones)).toEqual({ why: 'Meter m adds its days up, as a sum does, and as a count of events or of unique values can' });
    expect(countsUnlike(total, 'Meter m', 'last', () => false)).toMatchObject({ could: '' });
  });
  const read: UsageResult = { totals: { a: '7' }, byValue: { eu: { b: '3' } }, unread: { c: 'no such customer' }, warnings: ['w'] };
  it('a number of another thing is nobody\'s count, for everybody who was read', () => {
    const r = asRecorded({ ...read, counts: meterKind('max')! }, 'Meter m', 'sum', () => false);
    const why = 'Meter m takes the largest value, and your records are added up';
    expect([r.totals, r.byValue, r.unread, r.unitUnknown]).toEqual([{}, {}, { a: why, b: why, c: 'no such customer' }, {}]);
    expect(r.warnings).toEqual(['w', `${why}: the two numbers are not of one thing, so your usage is not compared with this count.`]);
    expect(asRecorded({ ...read, counts: meterKind('count')! }, 'Meter m', 'sum', () => false).warnings[1]).toContain('set meter.aggregation: count.');
  });
  it('one that does not say is compared, and its unit is not known', () => {
    const r = asRecorded(read, 'Meter m', 'sum', () => true);
    expect([r.totals, Object.keys(r.unitUnknown)]).toEqual([{ a: '7' }, ['a', 'b']]);
  });
});

/** OpenMeter, whose reader has not run against a real account: what would be confirmed lacks that and nothing else. January, 0.10 a unit on every plan. `says`: how each meter counts; DENIED: the key may not read it. */
const DENIED = 'denied';
interface Run { says: Record<string, string | undefined>; plans: Record<string, string>; counted: Record<string, Record<string, number>>; ledger: string; usage?: boolean; config?: object; files?: Record<string, string>; args?: string[] }
async function run(o: Run) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-meter-kinds-'));
  const plans = Object.fromEntries(Object.entries(o.plans).map(([name, meter]) => [name, { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' }, openmeter: { meter } }]));
  writeFileSync(join(dir, 'kirbege.yml'), JSON.stringify({ version: 1, meter: { eventName: 'tokens' }, plans, ...o.config,
    assure: { ledger: 'ledger.csv', period: '2026-01', ...(o.config ? {} : { plan: Object.keys(plans)[0] }), ...(o.usage === false ? {} : { usage: 'openmeter' }), invoices: 'openmeter', allowLiveRead: true, failOn: 'never' } }));
  writeFileSync(join(dir, 'ledger.csv'), o.ledger);
  for (const [f, text] of Object.entries(o.files ?? {})) writeFileSync(join(dir, f), text);
  const period = { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' };
  const providerFetch = async (url: string) => {
    const u = new URL(url);
    const reply = (body: unknown, status = 200) => ({ status, text: async () => JSON.stringify(body) });
    const meter = /\/meters\/([^/]+)(\/query)?$/.exec(u.pathname);
    if (meter && !meter[2]) return o.says[meter[1]!] === DENIED ? reply({ title: 'Forbidden' }, 403) : reply({ aggregation: o.says[meter[1]!] });
    if (meter) return reply({ data: u.searchParams.getAll('subject').map((subject) => ({ subject, value: o.counted[subject]?.[meter[1]!] ?? 0, windowStart: '2026-01-10T00:00:00Z', windowEnd: '2026-01-11T00:00:00Z' })) });
    if (u.pathname.endsWith('/customers')) return reply({ items: [{ id: `cust_${u.searchParams.get('key')}`, key: u.searchParams.get('key') }] });
    const c = u.searchParams.get('customers')!.replace('cust_', '');
    return reply({ totalCount: 1, page: 1, pageSize: 100, items: [{ id: `inv_${c}`, number: `OM-${c}`, currency: 'USD', status: 'paid', lines: Object.entries(o.counted[c]!).map(([featureKey, n]) => (
      { id: `l_${featureKey}`, name: featureKey, type: 'usage_based', featureKey, meteredQuantity: String(n), quantity: String(n), totals: { amount: (n / 10).toFixed(2) }, period })) }] });
  };
  let out = '', err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-20T09:00:00Z'), env: { OPENMETER_API_KEY: 'k' }, providerFetch };
  const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json', ...(o.args ?? []).map((a) => (a.endsWith('.csv') ? join(dir, a) : a))], io as never);
  if (code !== 0) throw new Error(`assure ended with ${code}: ${err}`);
  const report = JSON.parse(out) as AssuranceReport;
  return { report, found: report.discrepancies.filter((d) => d.confidence !== 'investigate').map((d) => [d.customer, d.dimension?.value, d.confidence, d.impact.amountMinor, d.notKnown]) };
}
const rows = (...r: string[]) => `id,customer,quantity,timestamp${r[0]!.split(',').length > 4 ? ',model' : ''}\n${r.join('\n')}\n`;
const T = '2026-01-10T12:00:00Z';

describe('monthly active users: one record a user and day, and a meter that counts each user once', () => {
  it('is no lost usage, though every record is one unit and another customer\'s numbers agree', async () => {
    const ledger = rows(...Array.from({ length: 30 }, (_, i) => `a${i},acme,1,${T}`), `b1,bolt,1,${T}`, `c1,cove,1,${T}`);
    const of = (aggregation: string, usage: boolean) => run({ says: { mau: aggregation }, plans: { p: 'mau' }, counted: { acme: { mau: 10 }, bolt: { mau: 1 }, cove: { mau: 1 } }, ledger, usage });
    for (const usage of [true, false]) {
      expect((await of('UNIQUE_COUNT', usage)).found.filter((d) => String(d[4]) === 'reader'), String(usage)).toEqual([]);
      // The same numbers from a meter that counts events are 20 events short.
      expect((await of('COUNT', usage)).found, String(usage)).toEqual([['acme', undefined, 'potential', 200, ['reader']]]);
    }
  });
});

describe('plans with meters of their own', () => {
  // a1 and b1 are 300 short; a2's and b2's totals agree with the records, each on its plan's meter.
  const two = (says: Run['says'], o: Partial<Run> = {}) => run({ says, plans: { one: 'm_one', two: 'm_two' }, counted: { a1: { m_one: 700 }, a2: { m_one: 700 }, b1: { m_two: 700 }, b2: { m_two: 700 } },
    ledger: rows(`1,a1,1000,${T}`, `2,a2,700,${T}`, `3,b1,1000,${T}`, `4,b2,700,${T}`), ...o });
  const sure = (c: string) => [c, undefined, 'potential', 3000, ['reader']];
  const doubt = (c: string) => [c, undefined, 'potential', 3000, ['unit', 'reader']];
  it('what one of them says of itself is said of its customers alone', async () => {
    for (const usage of [true, false]) {
      expect((await two({ m_one: 'SUM', m_two: 'SUM' }, { usage })).found, String(usage)).toEqual([sure('a1'), sure('b1')]);
      expect((await two({ m_one: 'SUM' }, { usage })).found, String(usage)).toEqual([sure('a1'), doubt('b1')]);
      expect((await two({ m_two: 'SUM' }, { usage })).found, String(usage)).toEqual([doubt('a1'), sure('b1')]);
    }
  });
  it('a key that may not read the meter leaves it unknown, and the invoices are compared all the same', async () => {
    const { found, report } = await two({ m_one: 'SUM', m_two: DENIED }, { usage: false });
    expect(found).toEqual([sure('a1'), doubt('b1')]);
    expect(report.discrepancies.find((d) => d.customer === 'b1')!.evidence.map((e) => e.detail).join()).toContain('OpenMeter m_two does not say how it counts');
  });
  it('through a customer map, under your own IDs', async () => {
    const map = { args: ['--customer-map', 'map.csv'], files: { 'map.csv': 'app_customer,provider_customer\nours_a1,a1\nours_a2,a2\nours_b1,b1\nours_b2,b2\n' }, ledger: rows(`1,ours_a1,1000,${T}`, `2,ours_a2,700,${T}`, `3,ours_b1,1000,${T}`, `4,ours_b2,700,${T}`) };
    for (const usage of [true, false]) expect((await two({ m_one: 'SUM' }, { usage, ...map })).found, String(usage)).toEqual([sure('ours_a1'), doubt('ours_b1')]);
  });
});

describe('priced by a property, with the invoices alone', () => {
  it('a meter that takes the largest value confirms nothing for the value it counts', async () => {
    const of = (large: string) => run({ says: { m_small: 'SUM', m_large: large }, plans: { small: 'm_small', large: 'm_large' }, config: { dimension: { key: 'model', plans: { small: 'small', large: 'large' } } }, usage: false,
      counted: { acme: { m_small: 1000, m_large: 600 }, bolt: { m_small: 500, m_large: 400 } }, ledger: rows(`1,acme,1000,${T},small`, `2,acme,900,${T},large`, `3,bolt,500,${T},small`, `4,bolt,400,${T},large`) });
    expect((await of('SUM')).found).toEqual([['acme', 'large', 'potential', 3000, ['reader', 'pricing']]]);
    expect((await of('MAX')).found).toEqual([['acme', 'large', 'potential', 3000, ['unit', 'reader', 'pricing']]]);
  });
});
