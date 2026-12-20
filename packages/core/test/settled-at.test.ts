/**
 * A decision settles the amount it was made on. 100.00 billed by hand, then 150.00 found: 50.00 is still to bill, and was
 * in no total. And what a report shows as still to decide is only that. (2026-12-16 review.)
 */
import { describe, expect, it } from 'vitest';
import { applyPreviousReport, buildCorrections, formatAssurance, formatAssuranceMarkdown, parseLedger, reportInDigits, reportSchema, restId, settledApart, type AssuranceReport, type Discrepancy, type Resolution } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
/** Each customer recorded and counted `used` units at 0.10, and was invoiced for `billed`. */
const run = (customers: Record<string, [used: number, billed: number]>): AssuranceReport => reconcileRevenue({
  period, plan: { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z',
  usage: parseLedger(`id,customer,quantity,timestamp\n${Object.entries(customers).map(([c, [q]]) => `e_${c},${c},${q},2026-01-10T12:00:00Z`).join('\n')}`, 'usage.csv'),
  providerTotals: Object.fromEntries(Object.entries(customers).map(([c, [q]]) => [c, String(q)])), providerSource: 'meter', invoicesSource: 'invoices.json',
  invoices: Object.entries(customers).map(([c, [, q]]) => ({ id: `in_${c}`, customer: c, status: 'paid', period, currency: 'usd', totalMinor: q * 10, source: 'file', lines: [{ id: `l_${c}`, kind: 'usage' as const, quantity: String(q), amountMinor: q * 10 }] })),
});
const decide = (r: AssuranceReport, customer: string, resolution: Resolution): AssuranceReport => ({ ...r, discrepancies: r.discrepancies.map((d) => (d.customer === customer && d.status === 'open' ? { ...d, status: 'resolved' as const, resolution } : d)) });
const invoiced = (minor: number): Resolution => ({ kind: 'invoiced', recoveredMinor: minor, reference: 'in_hand' });
const amounts = (r: AssuranceReport) => r.discrepancies.map((d) => [d.status, d.impact.amountMinor, d.impact.direction]);

describe('a finding settled at one amount and worth more now', () => {
  const first = decide(run({ acme: [2000, 1000] }), 'acme', invoiced(10_000));
  const id = first.discrepancies[0]!.id;

  it('stays settled at that amount; the rest is open, new, and to bill', () => {
    const r = applyPreviousReport(run({ acme: [2500, 1000] }), first);
    expect(amounts(r)).toEqual([['resolved', 10_000, 'under_billed'], ['open', 5_000, 'under_billed']]);
    const [done, rest] = r.discrepancies as [Discrepancy, Discrepancy];
    expect([done.id, rest.id, r.newSincePrevious, r.noLongerDetected]).toEqual([id, restId(id), [restId(id)], []]);
    expect(done.resolution).toEqual({ ...invoiced(10_000), settledMinor: 10_000 });
    expect([rest.resolution, rest.note, rest.units, rest.impact.amount]).toEqual([undefined, undefined, undefined, '50']);
    expect(rest.title).toContain('50 USD more since this was settled: ');
    expect(rest.recovery).toEqual({ action: 'invoice_item', text: `Bill 50 USD by hand. 100 USD not billed (${id}) was settled before: only what is left is still to correct.` });
    expect(done.evidence.at(-1)!.detail).toBe(`Settled at 100 USD. The difference is 150 USD now: the rest is ${rest.id}.`);
    expect(r.summary).toMatchObject({ discrepancies: 2, confirmedUnderBilledMinor: 15_000 });
    expect(reportSchema.safeParse(JSON.parse(JSON.stringify(r))).success).toBe(true);
    expect(buildCorrections(r, { provider: 'stripe', eventName: 'api', usage: [], aggregation: 'sum', now: Date.parse('2026-02-10T00:00:00Z') }).charges.map((c) => c.amount)).toEqual(['50']);
  });

  it('through later runs: grown again, settled again, shrunk and grown back', () => {
    const second = applyPreviousReport(run({ acme: [2500, 1000] }), first);
    expect(amounts(applyPreviousReport(run({ acme: [2700, 1000] }), second))).toEqual([['resolved', 10_000, 'under_billed'], ['open', 7_000, 'under_billed']]);
    const both = decide(second, 'acme', { kind: 'written_off' });
    expect(amounts(applyPreviousReport(run({ acme: [2500, 1000] }), both))).toEqual([['resolved', 10_000, 'under_billed'], ['resolved', 5_000, 'under_billed']]);
    const third = applyPreviousReport(run({ acme: [2600, 1000] }), both);
    expect(amounts(third)).toEqual([['resolved', 10_000, 'under_billed'], ['resolved', 5_000, 'under_billed'], ['open', 1_000, 'under_billed']]);
    expect(third.discrepancies[2]!.id).toBe(restId(restId(id)));
    // Worth less for a while: what was settled is remembered, so growing back is nothing new.
    const less = applyPreviousReport(run({ acme: [1800, 1000] }), first);
    expect([amounts(less), less.discrepancies[0]!.resolution!.settledMinor]).toEqual([[['resolved', 8_000, 'under_billed']], 10_000]);
    expect(amounts(applyPreviousReport(run({ acme: [2000, 1000] }), less))).toEqual([['resolved', 10_000, 'under_billed']]);
    expect(amounts(applyPreviousReport(run({ acme: [2100, 1000] }), less))).toEqual([['resolved', 10_000, 'under_billed'], ['open', 1_000, 'under_billed']]);
  });

  it('not worth more, or a decision about the finding itself: as it was', () => {
    const same = applyPreviousReport(run({ acme: [2000, 1000] }), first);
    expect([amounts(same), same.discrepancies[0]!.title]).toEqual([[['resolved', 10_000, 'under_billed']], first.discrepancies[0]!.title]);
    for (const p of [decide(run({ acme: [2000, 1000] }), 'acme', { kind: 'not_an_issue' }), { ...first, discrepancies: first.discrepancies.map(({ resolution: _r, ...d }) => ({ ...d, status: 'ignored' as const })) }]) {
      expect(applyPreviousReport(run({ acme: [2500, 1000] }), p).discrepancies.map((d) => d.impact.amountMinor)).toEqual([15_000]);
    }
  });

  it('reopened by a person: it has all but what is settled of the rest', () => {
    const both = decide(applyPreviousReport(run({ acme: [2500, 1000] }), first), 'acme', invoiced(5_000));
    const reopened = { ...both, discrepancies: both.discrepancies.map((d) => { if (d.id !== id) return d; const { resolution: _r, ...o } = d; return { ...o, status: 'open' as const }; }) };
    expect(amounts(applyPreviousReport(run({ acme: [2500, 1000] }), reopened)).sort()).toEqual([['open', 10_000, 'under_billed'], ['resolved', 5_000, 'under_billed']]);
  });

  it('statuses read from the hub say the settled amount, in its decimals', () => {
    const hub = { ...first, minorUnitDigits: undefined, discrepancies: [{ id, status: 'resolved', detectedAt: '2026-02-02T00:00:00Z', resolution: { kind: 'invoiced', recoveredMinor: 1_000_000, settledMinor: 1_000_000, minorUnitDigits: 4, reference: 'in_hand' } }] } as unknown as AssuranceReport;
    const r = applyPreviousReport(run({ acme: [2500, 1000] }), hub);
    expect([amounts(r), r.discrepancies[0]!.resolution]).toEqual([[['resolved', 10_000, 'under_billed'], ['open', 5_000, 'under_billed']], { ...invoiced(10_000), settledMinor: 10_000 }]);
    expect(reportInDigits(reportSchema.parse(JSON.parse(JSON.stringify(r))), 3).discrepancies[0]!.resolution).toMatchObject({ recoveredMinor: 100_000, settledMinor: 100_000 });
  });
});

describe('a report in another number of decimals', () => {
  it('what a finding expected and found, where they are amounts, are converted exactly or refused by name', () => {
    const report = reportSchema.parse(JSON.parse(JSON.stringify(run({ acme: [1500, 1000] }))));
    const finding = { ...report.discrepancies[0]!, measure: 'amount_minor' as const, expected: '15000', actual: 'usd' };
    const converted = (expected: string) => reportInDigits({ ...report, discrepancies: [{ ...finding, expected }] }, 3).discrepancies[0]!;
    expect([converted('15000').expected, converted('15000').actual]).toEqual(['150000', 'usd']);
    // 2^53 + 1 is not a number JavaScript holds: read as one, it would come back as 2^53.
    expect(() => converted('9007199254740993')).toThrow('9007199254740993 minor units is outside the range that can be held exactly');
  });
});

describe('settledApart', () => {
  const d = (amountMinor: number | null, action = 'credit', confidence = 'confirmed') => ({
    id: 'disc_00000000000000aa', title: 't', confidence, status: 'open', impact: { amountMinor, amount: null, currency: 'usd', direction: 'x', method: 'm' }, evidence: [], recovery: { action, text: 'all of it', deadline: '2026-03-01T00:00:00Z' },
  });
  const at = (settledMinor: number | null) => (id: string) => (id === 'disc_00000000000000aa' ? { settledMinor } : undefined);

  it('over-billing that grew is credited for what is left; unproven stays unproven', () => {
    const [, rest] = settledApart([d(-15_000)], at(-10_000), 2);
    expect([rest!.impact.amountMinor, rest!.impact.direction, rest!.recovery.text.split('.')[0]]).toEqual([-5_000, 'over_billed', 'Credit 50 USD']);
    expect(settledApart([d(15_000, 'invoice_item', 'potential')], at(10_000), 2)[1]!.recovery.text).toMatch(/^Not proven yet: confirm it with the provider first\. Once confirmed: Bill 50 USD/);
  });

  it('settled while it was worth nothing: all that it is worth since is open', () => {
    const [done, rest] = settledApart([d(4_000, 'invoice_item')], at(0), 2);
    expect([done!.id, done!.impact.amountMinor, done!.impact.direction, rest!.id, rest!.impact.amountMinor]).toEqual(['disc_00000000000000aa', 0, 'none', restId('disc_00000000000000aa'), 4_000]);
    expect(rest!.recovery.text).toBe('Bill 40 USD by hand. 0 USD (disc_00000000000000aa) was settled before: only what is left is still to correct.');
    expect(settledApart([d(0)], at(0), 2)).toEqual([d(0)]);
  });

  it('the rest is open, whatever the finding came in as', () => {
    const came = { ...d(15_000), status: 'resolved', note: 'n', resolution: { kind: 'invoiced' } };
    expect(settledApart([came], at(10_000), 2).map((x) => [x.status, x.resolution, x.note])).toEqual([['resolved', { kind: 'invoiced' }, 'n'], ['open', undefined, undefined]]);
  });

  it('the opposite of what was settled: the decision stands, and all of the new amount is open', () => {
    const [done, rest] = settledApart([d(4_000, 'invoice_item')], at(-10_000), 2);
    expect([done!.impact.amountMinor, done!.impact.direction, rest!.impact.amountMinor]).toEqual([-10_000, 'over_billed', 4_000]);
    expect(rest!.recovery.text).toContain('The opposite was settled here before, 100 USD over-billed (disc_00000000000000aa): check whether that has to be undone as well.');
  });

  it('each settled part says what it was settled at and what the run finds now', () => {
    const [turned] = settledApart([d(4_000, 'invoice_item')], at(-10_000), 2);
    expect(turned!.recovery).toEqual({ action: 'invoice_item', text: `Settled at 100 USD over-billed. This run finds the opposite, 40 USD not billed: that is ${restId('disc_00000000000000aa')}.` });
    expect(turned!.evidence.at(-1)).toEqual({ kind: 'model', ref: 'settled before', detail: turned!.recovery.text });
    const [grew] = settledApart([d(15_000)], at(10_000), 2);
    expect(grew!.recovery.text).toBe(`Settled at 100 USD. The difference is 150 USD now: the rest is ${restId('disc_00000000000000aa')}.`);
  });

  it('settled in two parts that make up all of it: both stand, in the order they were settled, and nothing is left open', () => {
    const rest = restId('disc_00000000000000aa');
    const known = (id: string) => (id === 'disc_00000000000000aa' ? { settledMinor: 10_000 } : id === rest ? { settledMinor: 5_000 } : undefined);
    const parts = settledApart([d(15_000)], known, 2);
    expect(parts.map((x) => [x.id, x.impact.amountMinor, x.recovery.text])).toEqual([
      ['disc_00000000000000aa', 10_000, 'Settled at 100 USD. The difference is 150 USD now.'],
      [rest, 5_000, 'Settled at 50 USD. The difference is 150 USD now.'],
    ]);
    // A third part is what nobody has decided about, and names the two before it.
    const more = settledApart([d(18_000, 'invoice_item')], known, 2);
    expect(more.map((x) => [x.id, x.impact.amountMinor])).toEqual([['disc_00000000000000aa', 10_000], [rest, 5_000], [restId(rest), 3_000]]);
    expect(more[2]!.recovery.text).toBe(`Bill 30 USD by hand. 100 USD not billed (disc_00000000000000aa), 50 USD not billed (${rest}) was settled before: only what is left is still to correct.`);
    // One of the two settled the other way: that is said of the rest, though the other part was not.
    const mixed = (id: string) => (id === 'disc_00000000000000aa' ? { settledMinor: 10_000 } : id === rest ? { settledMinor: -5_000 } : undefined);
    expect(settledApart([d(18_000, 'invoice_item')], mixed, 2)[2]!.recovery.text).toContain('The opposite was settled here before, 100 USD not billed (disc_00000000000000aa), 50 USD over-billed');
  });

  it('usage to send or cancel is not sent or cancelled for the rest: that would correct the settled part again', () => {
    for (const action of ['resend', 'cancel', 'fix_setup']) expect(settledApart([d(15_000, action)], at(10_000), 2)[1]!.recovery).toEqual({ action: 'investigate', text: expect.stringContaining('the other 50 USD') });
  });

  it('no price, no decision on an amount, or already in two: as given', () => {
    expect(settledApart([d(null)], at(10_000), 2)).toEqual([d(null)]);
    expect(settledApart([d(15_000)], at(null), 2)).toEqual([d(15_000)]);
    expect(settledApart([d(0)], at(10_000), 2)).toEqual([d(0)]);
    const two = [d(10_000), { ...d(5_000), id: restId('disc_00000000000000aa') }];
    expect(settledApart(two, at(8_000), 2)).toEqual(two);
  });
});

describe('what a report shows as still to decide', () => {
  const r = applyPreviousReport(run({ a: [1400, 1000], b: [1100, 1000] }), decide(run({ a: [1400, 1000], b: [1100, 1000] }), 'a', invoiced(4_000)));

  it('leaves settled findings out of the causes and the amounts, and says how many there are', () => {
    const text = formatAssurance(r);
    expect(text).toContain('2 discrepancies: 2 confirmed, 0 potential, 0 to investigate. 1 settled or ignored, not in the amounts below.');
    expect(text).toContain('Confirmed, not billed     10.00 USD');
    expect(text).toMatch(/Causes, largest first:\n {2}1\. \[\w+\] 1 .*\(b\).*: confirmed 10\.00 USD not billed/);
    expect(text).not.toContain('50.00 USD');
    const md = formatAssuranceMarkdown(r);
    expect(md).toContain('| **Confirmed** | **0.00 USD** | **10.00 USD** |');
    expect(md).toMatch(/\| 1 \| 10\.00 USD not billed \|/);
    expect(md).not.toContain('50.00 USD');
  });

  it('with nothing settled, nothing is said of it', () => {
    const all = formatAssurance(run({ a: [1400, 1000], b: [1100, 1000] }));
    expect([all.includes('settled or ignored'), all.includes('Confirmed, not billed     50.00 USD'), all.includes('confirmed 50.00 USD not billed')]).toEqual([false, true, true]);
  });
});
