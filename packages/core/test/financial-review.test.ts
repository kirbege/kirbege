/**
 * Wrong amounts the AI financial review of 2026-12-15 found reported as confirmed (gitlab-only/scripts/financial-review.sh).
 * Each case is worked out by hand in its comment: what is right, and what was reported before. Beside each, the
 * nearest case that is a real fault, which must stay confirmed.
 */
import { describe, expect, it } from 'vitest';
import { cases, startAt } from '../../../vitest.generated.js';
import { checkRecordedEvents, parseRecording } from '../src/index.js';
import { buildAudit, buildCorrections, buildEvidencePack, closeWindow, compareMigration, exposureFromReport, formatAssurance, formatAssuranceMarkdown, parseLedger, parseTestFile, submittedFromRecording, type AssuranceInput, type AssuranceReport, type NormalizedInvoice, type RecordedEvent } from '../src/index.js';
import { charged, reconcileRevenue, reconcileRevenueByDimension } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
const AFTER_WINDOW = '2026-01-11T13:00:00Z'; // 25 hours later: past the 24-hour duplicate window
const T3 = '2026-01-12T12:00:00Z';
const LATE = '2026-02-01T02:00:00Z'; // past the one-hour grace
type Model = AssuranceInput['plan']['model'];
const flat: Model = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
const rec = (id: string, quantity: string, timestamp = T, receivedAt = timestamp, customer = 'a'): RecordedEvent => ({ id, customer, eventName: 'api', quantity, timestamp, receivedAt });
const ledger = (...rows: string[]) => parseLedger(['id,customer,quantity,timestamp', ...rows].join('\n'), 'ledger.csv');
const invoice = (lines: NormalizedInvoice['lines'], over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: 'in_1', customer: 'a', status: 'open', period, currency: 'usd', totalMinor: lines.reduce((s, l) => s + l.amountMinor, 0), source: 'invoices.json', lines, ...over });
const rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' as const };

function run(model: Model, usage: AssuranceInput['usage'], sent: RecordedEvent[] | null, over: Partial<AssuranceInput> = {}): AssuranceReport {
  const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe', lateArrivalGraceSeconds: 3600 }, plans: { std: model } });
  return reconcileRevenue({
    period, plan: { name: 'std', model }, aggregation: 'sum', usage, detectedAt: '2026-02-03T00:00:00Z', rules,
    ...(sent ? { submitted: submittedFromRecording(file, sent, period, 'sent.jsonl'), submittedSource: 'sent.jsonl' } : {}), ...over,
  });
}
const found = (r: AssuranceReport) => r.discrepancies.map((d) => [d.customer, d.confidence, d.cause, d.impact.amountMinor]);
const confirmed = (r: AssuranceReport) => [r.summary.confirmedUnderBilledMinor, r.summary.confirmedOverBilledMinor];

describe('1. a correction already sent is not more over-billing', () => {
  const usage = ledger(`e1,a,10,${T}`);
  const resent = [rec('e1', '10'), rec('e1', '10', T, AFTER_WINDOW)];
  const fixed = [...resent, rec('fix', '-10', T3)];

  it('counted twice, taken back once, total equal to the ledger: nothing owed, nothing reported', () => {
    // 10 + 10 − 10 = 10 = ledger. Before: 1.00 confirmed over-billed.
    const r = run(flat, usage, fixed, { providerTotals: { a: '10' } });
    expect(found(r)).toEqual([]);
    expect(r.warnings.join()).toContain('corrected already');
  });
  it('with no correction it is confirmed, once an invoice shows that they were charged for it', () => {
    expect(found(run(flat, usage, resent, { providerTotals: { a: '20' }, invoices: charged(flat, { a: '20' }) }))).toEqual([['a', 'confirmed', 'resent_after_window', -100]]);
    expect(found(run(flat, usage, resent, { providerTotals: { a: '20' } }))).toEqual([['a', 'potential', 'resent_after_window', -100]]);
  });
  it('a correction the provider did not take: the count still holds the repeat, so it is confirmed', () => {
    const r = run(flat, usage, fixed, { providerTotals: { a: '20' }, invoices: charged(flat, { a: '20' }) });
    expect(found(r)).toEqual([['a', 'confirmed', 'resent_after_window', -100]]);
    expect(r.warnings.join()).toContain('did not take the correction off');
  });
  it('corrected in part: 6 of 10 units are still billed, and no finding is confirmed', () => {
    const r = run(flat, usage, [...resent, rec('fix', '-4', T3)], { providerTotals: { a: '16' } });
    expect(confirmed(r)).toEqual([0, 0]);
    expect(r.summary.byConfidence.potential).toBe(2);
    expect(r.discrepancies.reduce((s, d) => s + d.impact.amountMinor!, 0)).toBe(-60);
  });
  it('corrected past the excess: under-billed by 5 units, never confirmed', () => {
    const r = run(flat, usage, [...resent, rec('fix', '-15', T3)], { providerTotals: { a: '5' } });
    expect(confirmed(r)).toEqual([0, 0]);
    expect(r.discrepancies.reduce((s, d) => s + d.impact.amountMinor!, 0)).toBe(50);
  });
  it('a negative send the provider did not count changes nothing', () => {
    expect(found(run(flat, usage, [rec('e1', '10'), rec('fix', '-10', T3)], { providerTotals: { a: '10' } }))).toEqual([]);
  });
});

describe('2. the count decides a wrong quantity and a wrong customer', () => {
  it('sent 10 of 100, and the provider counted 100: put right since, nothing owed', () => {
    // Before: 9.00 confirmed under-billed.
    const r = run(flat, ledger(`e1,a,100,${T}`), [rec('e1', '10')], { providerTotals: { a: '100' } });
    expect(found(r)).toEqual([]);
    expect(r.warnings.join()).toContain('put right since');
  });
  it('sent 100 of 10, corrected by −90, counted 10: nothing owed', () => {
    expect(found(run(flat, ledger(`e1,a,10,${T}`), [rec('e1', '100'), rec('fix', '-90', T3)], { providerTotals: { a: '10' } }))).toEqual([]);
  });
  it('the count shows the difference: confirmed, both ways', () => {
    expect(found(run(flat, ledger(`e1,a,100,${T}`), [rec('e1', '10')], { providerTotals: { a: '10' } }))).toEqual([['a', 'confirmed', 'wrong_quantity', 900]]);
    expect(found(run(flat, ledger(`e1,a,10,${T}`), [rec('e1', '100')], { providerTotals: { a: '100' }, invoices: charged(flat, { a: '100' }) }))).toEqual([['a', 'confirmed', 'wrong_quantity', -900]]);
  });
  it('the count shows part of it: potential, for no more than the plan charges', () => {
    const r = run(flat, ledger(`e1,a,100,${T}`), [rec('e1', '10')], { providerTotals: { a: '60' } });
    expect(confirmed(r)).toEqual([0, 0]);
    expect(found(r)).toEqual([['a', 'potential', 'wrong_quantity', 900]]);
  });
  it('two opposite faults under a count equal to the ledger: the total is right, so neither is confirmed', () => {
    const r = run(flat, ledger(`e1,a,10,${T}`, `e2,a,10,${T3}`), [rec('e1', '5'), rec('e2', '15', T3)], { providerTotals: { a: '20' } });
    expect(confirmed(r)).toEqual([0, 0]);
  });
  it('billed to another customer and moved back since: neither side is reported', () => {
    const usage = ledger(`e1,a,10,${T}`, `e2,b,5,${T}`);
    const sent = [rec('e1', '10', T, T, 'b'), rec('e2', '5', T, T, 'b')];
    expect(found(run(flat, usage, sent, { providerTotals: { a: '10', b: '5' } }))).toEqual([]);
    const b = { providerTotals: { a: '0', b: '15' } };
    expect(found(run(flat, usage, sent, { ...b, invoices: charged(flat, { a: '0', b: '15' }) }))).toEqual([['a', 'confirmed', 'wrong_customer', 100], ['b', 'confirmed', 'wrong_customer', -100]]);
    // With no invoice, b may never have been charged for it.
    expect(found(run(flat, usage, sent, b))).toEqual([['a', 'confirmed', 'wrong_customer', 100], ['b', 'potential', 'wrong_customer', -100]]);
  });
  it('a customer the provider gave no total for is never confirmed over-billed', () => {
    const r = run(flat, ledger(`e1,a,10,${T}`), [rec('e1', '10', T, T, 'b')], { providerTotals: { a: '0' } });
    expect(found(r)).toEqual([['a', 'confirmed', 'wrong_customer', 100], ['b', 'potential', 'wrong_customer', null]]);
  });
});

describe('3. usage counted and not invoiced is priced as the last units of the count', () => {
  const late = (model: Model, onTime: number, lateUnits: number, amountMinor: number, currency = 'usd') => {
    const r = run(model, ledger(`e1,a,${onTime},${T}`, `e2,a,${lateUnits},${T3}`), [rec('e1', String(onTime)), rec('e2', String(lateUnits), T3, LATE)],
      { providerTotals: { a: String(onTime + lateUnits) }, invoices: [invoice([{ id: 'l1', kind: 'usage', quantity: String(onTime), amountMinor }], { currency })] });
    return found(r);
  };
  it('inside the allowance: 1,000 included, 900 invoiced, 100 late cost nothing (before: 10.00)', () => {
    const model: Model = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: '1000', unitPrice: '0' }, { upTo: 'inf', unitPrice: '0.10' }] } };
    expect(late(model, 900, 100, 0)).toEqual([['a', 'confirmed', 'late_not_invoiced', 0]]);
    // Above it: 1,100 units cost 10.00 and the invoice bills 1,000 for 0.00.
    expect(late(model, 1000, 100, 0)).toEqual([['a', 'confirmed', 'late_not_invoiced', 1000]]);
  });
  it('volume pricing: 1,000 units cost 100.00, 990 were billed 99.00 (before: 49.50 over-billed)', () => {
    const model: Model = { currency: 'usd', usage: { type: 'volume', tiers: [{ upTo: '1000', unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] } };
    expect(late(model, 990, 10, 9900)).toEqual([['a', 'confirmed', 'late_not_invoiced', 100]]);
  });
  it('packages: 90 and 100 units are the same package of 100 (before: 300 JPY)', () => {
    const model: Model = { currency: 'jpy', usage: { type: 'package', packageSize: '100', packagePrice: '300', round: 'up' } };
    expect(late(model, 90, 10, 300, 'jpy')).toEqual([['a', 'confirmed', 'late_not_invoiced', 0]]);
  });
  it('beside usage the provider never counted, each starts where it should and the two add up', () => {
    // Graduated at 1,000: ledger 1,200, counted 1,100 (100 late), invoiced 1,000. Owed: 20.00 in all.
    const model: Model = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: '1000', unitPrice: '0.01' }, { upTo: 'inf', unitPrice: '0.10' }] } };
    const r = run(model, ledger(`e1,a,1000,${T}`, `e2,a,100,${T3}`, `e3,a,100,${T}`), [rec('e1', '1000'), rec('e2', '100', T3, LATE)],
      { providerTotals: { a: '1100' }, invoices: [invoice([{ id: 'l1', kind: 'usage', quantity: '1000', amountMinor: 1000 }])] });
    expect(confirmed(r)).toEqual([2000, 0]);
  });
});

describe('4. repeated ledger rows, and 8. a customer with no count, when pricing by dimension', () => {
  const plans = { a: { name: 'pa', model: flat }, z: { name: 'pz', model: flat } };
  const byModel = (rows: string[], providerTotals: Record<string, Record<string, string>>) => {
    const values = new Map<string, Map<string, { rows: number; quantity: { toString(): string } }>>();
    const usage = parseLedger(['id,customer,quantity,timestamp,model', ...rows].join('\n'), 'l.csv', { compact: { period }, keepFields: ['model'], duplicatesByValue: { key: 'model', values: values as never } });
    return reconcileRevenueByDimension({
      period, aggregation: 'sum', usage, detectedAt: '2026-02-03T00:00:00Z', dimension: { key: 'model', plans }, providerTotals,
      ledgerDuplicates: Object.fromEntries([...values].map(([v, of]) => [v, Object.fromEntries([...of].map(([c, d]) => [c, { rows: d.rows, units: d.quantity.toString() }]))])),
    });
  };
  it('a row exported twice is potential, for the value it is in (before: 10.00 confirmed on z)', () => {
    const r = byModel([`b1,c,50,${T},a`, `z1,c,100,${T},z`, `z1,c,100,${T},z`], { a: { c: '50' }, z: { c: '100' } });
    expect(found(r)).toEqual([['c', 'potential', 'ledger_duplicate', 1000]]);
    expect(r.warnings).toEqual([expect.stringContaining('model=z: 1 ledger row repeats')]);
  });
  it('a real shortfall on another value stays confirmed beside it', () => {
    const r = byModel([`b1,c,50,${T},a`, `z1,c,100,${T},z`, `z1,c,100,${T},z`], { a: { c: '30' }, z: { c: '100' } });
    expect(found(r)).toEqual([['c', 'confirmed', 'provider_shortfall', 200], ['c', 'potential', 'ledger_duplicate', 1000]]);
  });
  it('a customer under no value at all is unknown (before: everything they used was confirmed lost)', () => {
    const rows = [`b1,c,50,${T},a`, `b2,d,50,${T},a`];
    expect(found(byModel(rows, { a: { d: '50' } }))).toEqual([['c', 'investigate', 'provider_unread', 500]]);
    // Read, and counted nothing: lost.
    expect(found(byModel(rows, { a: { c: '0', d: '50' } }))).toEqual([['c', 'confirmed', 'provider_shortfall', 500]]);
    // Counted under one value and not the other: none of the other was counted.
    expect(found(byModel([...rows, `b3,c,5,${T},z`], { a: { c: '50', d: '50' } }))).toEqual([['c', 'confirmed', 'provider_shortfall', 50]]);
  });
});

describe('5. an invoice for another period proves nothing about this one', () => {
  const span = { start: '2026-01-15T00:00:00Z', end: '2026-02-15T00:00:00Z' };
  const line = (quantity: string, p = span) => ({ id: 'l1', kind: 'usage' as const, quantity, amountMinor: Number(quantity) * 10, period: p });
  it('15 January to 15 February against a count for January: to investigate (before: 5.00 confirmed over-billed)', () => {
    const r = run(flat, ledger(`e1,a,100,${T}`), null, { providerTotals: { a: '100' }, invoices: [invoice([line('150')], { period: span })] });
    expect(found(r)).toEqual([['a', 'investigate', 'other_period_invoice', -500]]);
    expect(r.discrepancies[0]!.recovery.text).toContain('--customer-periods');
  });
  it('the same against the ledger, with no count read', () => {
    const r = run(flat, ledger(`e1,a,100,${T}`), null, { invoices: [invoice([line('60')], { period: span })] });
    expect(found(r)).toEqual([['a', 'investigate', 'other_period_invoice', 400]]);
  });
  it('late usage is not confirmed by it either', () => {
    const r = run(flat, ledger(`e1,a,100,${T}`, `e2,a,50,${T3}`), [rec('e1', '100'), rec('e2', '50', T3, LATE)], { providerTotals: { a: '150' }, invoices: [invoice([line('100')], { period: span })] });
    expect(confirmed(r)).toEqual([0, 0]);
  });
  it('the same quantities for this period are confirmed', () => {
    const r = run(flat, ledger(`e1,a,100,${T}`), null, { providerTotals: { a: '100' }, invoices: [invoice([line('150', period)])] });
    expect(found(r)).toEqual([['a', 'confirmed', 'invoice_quantity', -500]]);
  });
});

describe('6. a prorated base fee is not a wrong one', () => {
  const model: Model = { ...flat, baseFee: '100' };
  const fee = (amountMinor: number, p?: { start: string; end: string }, currencyModel = model) => run(currencyModel, ledger(`e1,a,10,2026-01-20T00:00:00Z`), null, {
    providerTotals: { a: '10' }, invoices: [invoice([{ id: 'u', kind: 'usage', quantity: '10', amountMinor: 100 }, { id: 'f', kind: 'base_fee', amountMinor, ...(p ? { period: p } : {}) }])],
  });
  const half = { start: '2026-01-16T00:00:00Z', end: period.end };
  it('joined on 16 January: 16 of 31 days of 100.00 is 51.61, as charged (before: 48.39 confirmed)', () => {
    expect(found(fee(5161, half))).toEqual([]);
  });
  it('another share than the days say: to investigate, for the difference from that share', () => {
    expect(found(fee(5000, half))).toEqual([['a', 'investigate', 'base_fee', 161]]);
  });
  it('a full cycle at another price is confirmed, also when the month is shorter than the run', () => {
    expect(found(fee(9000))).toEqual([['a', 'confirmed', 'base_fee', 1000]]);
    // 31 January to 28 February: one month.
    expect(found(fee(9000, { start: '2026-01-31T00:00:00Z', end: '2026-02-28T00:00:00Z' }))).toEqual([['a', 'confirmed', 'base_fee', 1000]]);
  });
  it('a minimum for part of a cycle is to investigate', () => {
    const min: Model = { ...flat, minimumCharge: '50' };
    const r = run(min, ledger(`e1,a,10,2026-01-20T00:00:00Z`), null, { providerTotals: { a: '10' }, invoices: [invoice([{ id: 'u', kind: 'usage', quantity: '10', amountMinor: 100 }, { id: 'm', kind: 'minimum', amountMinor: 2481, period: half }])] });
    expect(found(r)).toEqual([['a', 'investigate', 'minimum', 2419]]);
  });
});

describe('7. one ratio between what was recorded and what was sent is a unit', () => {
  const cs = ['a', 'b', 'c', 'd', 'e'];
  const usage = ledger(...cs.map((c) => `e${c},${c},60,${T}`));
  const sent = cs.map((c) => rec(`e${c}`, '1', T, T, c));
  it('seconds recorded, minutes sent: to investigate, once a customer (before: 5.90 confirmed on each)', () => {
    const r = run(flat, usage, sent, { providerTotals: Object.fromEntries(cs.map((c) => [c, '1'])) });
    expect(found(r)).toEqual(cs.map((c) => [c, 'investigate', 'systematic_difference', 590]));
    expect(r.warnings.join()).toContain('5 of the 5 events compared were sent with 0.01667 times');
    // On the send log's word alone, and where the provider multiplies it back, it is no more than that.
    expect(confirmed(run(flat, usage, sent))).toEqual([0, 0]);
    expect(found(run(flat, usage, sent, { providerTotals: Object.fromEntries(cs.map((c) => [c, '60'])) }))).toEqual([]);
  });
  it('single events with their own wrong quantities stay confirmed', () => {
    const mostlyRight = cs.map((c, i) => rec(`e${c}`, i < 2 ? '30' : '60', T, T, c));
    const r = run(flat, usage, mostlyRight, { providerTotals: { a: '30', b: '30', c: '60', d: '60', e: '60' } });
    expect(found(r)).toEqual([['a', 'confirmed', 'wrong_quantity', 300], ['b', 'confirmed', 'wrong_quantity', 300]]);
  });
});

describe('what a report says about a cause, and what a corrections pack sends', () => {
  it('9. a charge to one customer and a credit to another are two amounts, not "no money impact"', () => {
    const r = run(flat, ledger(`e1,a,10,${T}`, `e2,b,5,${T}`), [rec('e1', '10', T, T, 'b'), rec('e2', '5', T, T, 'b')], { providerTotals: { a: '0', b: '15' }, invoices: charged(flat, { a: '0', b: '15' }) });
    expect(formatAssurance(r)).toContain('confirmed 1.00 USD not billed, confirmed 1.00 USD over-billed');
    expect(formatAssuranceMarkdown(r)).toContain('| 1.00 USD not billed, 1.00 USD over-billed |');
    // And by customer, in words, before the causes: who was billed too little, who too much.
    const text = formatAssurance(r);
    expect(text).toContain('By customer, largest first:\n  a  confirmed 1.00 USD not billed\n  b  confirmed 1.00 USD over-billed\n\nCauses, largest first:');
  });
  it('9b. the by-customer lines: largest first, ten at most, and none for a single customer', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`);
    // Customer i has 10·i units recorded and none counted: i.00 USD not billed each.
    const many = run(flat, ledger(...ids.map((c, i) => `e${i},${c},${(i + 1) * 10},${T}`)), null, { providerTotals: Object.fromEntries(ids.map((c) => [c, '0'])) });
    const lines = formatAssurance(many).split('\n');
    const at = lines.indexOf('By customer, largest first:');
    expect(lines.slice(at + 1, at + 4)).toEqual(['  c12  confirmed 12.00 USD not billed', '  c11  confirmed 11.00 USD not billed', '  c10  confirmed 10.00 USD not billed']);
    expect(lines[at + 10]).toBe('  c03  confirmed 3.00 USD not billed');
    expect(lines[at + 11]).toBe('  …and 2 more: --markdown <file> lists every finding in a table');
    const single = run(flat, ledger(`e1,a,10,${T}`), null, { providerTotals: { a: '0' } });
    expect(formatAssurance(single)).not.toContain('By customer');
  });

  it('10. different events under one identifier are not written as resends the provider would drop', () => {
    const usage = ledger(`x,a,10,${T}`, `x,a,20,${T3}`, `x,a,99,2025-12-20T00:00:00Z`, `ok,a,7,${T}`, `r,a,4,${T}`, `r,a,4,${T}`);
    const r = run(flat, usage, [rec('other', '1')], { providerTotals: { a: '1' } });
    const matched = run(flat, [...usage, ...ledger(`other,a,1,${T}`)], [rec('other', '1')], { providerTotals: { a: '1' } });
    expect(r.discrepancies.length).toBeGreaterThan(0);
    const pack = buildCorrections({ ...matched, discrepancies: matched.discrepancies.map((d) => ({ ...d, confidence: 'confirmed' as const, recovery: { ...d.recovery, action: 'resend' as const } })).filter((d) => d.cause === 'never_sent') }, { provider: 'stripe', eventName: 'api', usage });
    expect(pack.manual.map((m) => m.why)).toEqual([expect.stringContaining('2 different events share identifier x')]);
    // One line each for the event of its own and for the row exported twice.
    expect(pack.resend.map((l) => JSON.parse(l.line).body.identifier ?? JSON.parse(l.line).body.payload?.identifier).sort()).toEqual(['ok', 'r']);
  });
});

/*
 * The second review of the same day, on 15ce8f6: what was not read, or not billed yet, was taken as 0 units.
 */
const feeLine = { id: 'fee', kind: 'base_fee' as const, amountMinor: 5000, period };
const withFee: Model = { ...flat, baseFee: '50.00' };
const used = ledger(`e1,a,1000,${T}`);
const notes = (r: AssuranceReport) => r.notChecked.join('\n');

describe('9. an invoice for the fee alone is not an invoice for 0 units', () => {
  const feeOnly = [invoice([feeLine], { status: 'paid' })];
  const at = (detectedAt: string, over: Partial<AssuranceInput> = {}) => run(withFee, used, null, { detectedAt, invoices: feeOnly, ...over });

  it('before the period ends, its usage is not invoiced yet: nothing is reported (before: 100.00 confirmed unbilled)', () => {
    for (const over of [{ providerTotals: { a: '1000' } }, {}]) {
      const r = at('2026-01-20T00:00:00Z', over);
      expect(found(r)).toEqual([]);
      expect(notes(r)).toContain('Invoices for 1 customer: the period has not ended, so their usage is not invoiced yet.');
    }
  });
  it('nor until the provider closes the invoice, an hour after the period here', () => {
    const r = at('2026-02-01T00:30:00Z', { providerTotals: { a: '1000' } });
    expect(found(r)).toEqual([]);
    expect(notes(r)).toContain("the period's invoices are not final until 2026-02-01T01:00:00Z");
    expect(found(at('2026-02-01T00:30:00Z', { providerTotals: { a: '1000' }, invoices: [] }))).toEqual([]);
  });
  it('once it is closed, usage on no line is confirmed unbilled', () => {
    expect(found(at('2026-02-01T01:00:00Z', { providerTotals: { a: '1000' } }))).toEqual([['a', 'confirmed', 'invoice_quantity', 10000]]);
    expect(found(at('2026-02-01T01:00:00Z'))).toEqual([['a', 'confirmed', 'provider_shortfall', 10000]]);
  });
  it('usage the provider has not counted is still reported while the period is open: it can be fixed', () => {
    expect(found(at('2026-01-20T00:00:00Z', { providerTotals: { a: '900' } }))).toEqual([['a', 'confirmed', 'provider_shortfall', 1000]]);
  });
  it('an invoice cut early for part of the usage (a threshold) is short only until the next one; one that bills too much is not', () => {
    const cut = (quantity: string, amountMinor: number) => [invoice([feeLine, { id: 'u', kind: 'usage', quantity, amountMinor }], { status: 'paid' })];
    for (const over of [{ providerTotals: { a: '1000' } }, {}]) expect(found(at('2026-01-20T00:00:00Z', { ...over, invoices: cut('400', 4000) }))).toEqual([]);
    expect(found(at('2026-01-20T00:00:00Z', { providerTotals: { a: '1000' }, invoices: cut('1200', 12000) }))).toEqual([['a', 'potential', 'invoice_quantity', -2000]]); // more may be counted before the last invoice, which settles it
  });
  it('a minimum is topped up when the usage is billed, so no line for it is expected before', () => {
    const model: Model = { ...withFee, minimumCharge: '80.00' };
    const when = (detectedAt: string) => found(run(model, ledger(`e1,a,10,${T}`), null, { detectedAt, providerTotals: { a: '10' }, invoices: feeOnly }));
    expect(when('2026-01-20T00:00:00Z')).toEqual([]);
    // After it: 1.00 of usage is inside the minimum, so it costs nothing more; the top-up (80.00 − 50.00) is missing.
    expect(when('2026-02-03T00:00:00Z')).toEqual([['a', 'confirmed', 'invoice_quantity', 0], ['a', 'potential', 'minimum', 3000]]);
  });
  it('an invoice that is short for now is no evidence for an event the send log lacks; one that bills more than the log is', () => {
    const usage = ledger(`e1,a,10,${T}`, `e2,a,90,${AFTER_WINDOW}`, `e3,a,10,${T3}`);
    const when = (detectedAt: string, quantity: number) => run(flat, usage, [rec('e1', '10'), rec('e3', '10', T3)], { detectedAt, invoices: [invoice([{ id: 'u', kind: 'usage', quantity: String(quantity), amountMinor: quantity * 10 }])] }).discrepancies.filter((d) => d.cause === 'never_sent');
    const says = (d: { evidence: { detail: string }[] }) => d.evidence.map((e) => e.detail).join();
    const early = when('2026-01-20T00:00:00Z', 15);
    expect(early.map((d) => d.confidence)).toEqual(['confirmed']); // on the send log's word, as with no invoice
    expect(says(early[0]!)).not.toContain('the invoice bills');
    expect(says(when('2026-02-03T00:00:00Z', 15)[0]!)).toContain('the invoice bills 15 for a');
    // 60 billed, and the log holds 20: at least 40 of the 90 were sent after all, and the rest may be on the invoice to come.
    expect(when('2026-01-20T00:00:00Z', 60)).toEqual([]);
    expect(when('2026-01-20T00:00:00Z', 110)).toEqual([]);
  });
  it('a commitment ending in the period is not checked against usage that is not billed yet', () => {
    const commitments = { a: [{ id: 'c1', name: 'Q1', amountMinor: 10000, termEnd: '2026-01-15T00:00:00Z', usedBeforeMinor: 0, trueUpMinor: null, source: 'contract' }] };
    const when = (detectedAt: string) => at(detectedAt, { providerTotals: { a: '1000' }, commitments });
    expect(found(when('2026-01-20T00:00:00Z'))).toEqual([]);
    expect(notes(when('2026-01-20T00:00:00Z'))).toContain('Commitment "Q1" for a: the period\'s invoices are not final');
    expect(when('2026-02-03T00:00:00Z').discrepancies.map((d) => d.cause)).toContain('commitment_shortfall');
  });
});

describe('10. an invoice that was left out, or is a draft, is not an invoice for 0 units', () => {
  const held = { invoicesHeldBack: { a: 'invoice in_2 is pending' } };
  const at = (over: Partial<AssuranceInput>) => run(withFee, used, null, { invoices: [invoice([feeLine], { status: 'paid' })], ...over });

  it('usage missing from the others is said as not compared (before: 100.00 confirmed unbilled)', () => {
    for (const over of [{ providerTotals: { a: '1000' } }, {}, { invoices: [] }]) {
      const r = at({ ...held, ...over });
      expect(found(r)).toEqual([]);
      expect(notes(r)).toContain("Invoices for 1 customer: one is not final, could not be read, or bills usage across the period's edge, so usage missing from the others is not reported as unbilled (a: invoice in_2 is pending). Run again when it is final, or on the period it bills (--customer-periods).");
    }
  });
  it('only for that customer', () => {
    const r = at({ ...held, usage: ledger(`e1,a,1000,${T}`, `e2,b,1000,${T}`), providerTotals: { a: '1000', b: '1000' }, invoices: ['a', 'b'].map((customer) => invoice([feeLine], { id: `in_${customer}`, customer, status: 'paid' })) });
    expect(found(r)).toEqual([['b', 'confirmed', 'invoice_quantity', 10000]]);
  });
  it('late usage is not confirmed as on no invoice while one is left out', () => {
    const r = run(flat, ledger(`e1,a,10,${T}`, `e2,a,5,${T3}`), [rec('e1', '10'), rec('e2', '5', T3, LATE)], { ...held, providerTotals: { a: '15' }, invoices: [invoice([{ id: 'u', kind: 'usage', quantity: '10', amountMinor: 100 }])] });
    expect(found(r)).toEqual([['a', 'potential', 'late_not_invoiced', 50]]);
  });
  it('usage billed as an amount alone is not priced against everything counted', () => {
    const part = [invoice([{ id: 'u', kind: 'usage', amountMinor: 4000 }])];
    const when = (over: Partial<AssuranceInput>) => found(run(flat, used, null, { providerTotals: { a: '1000' }, invoices: part, ...over }));
    expect(when(held)).toEqual([]);
    expect(when({})).toEqual([['a', 'confirmed', 'usage_price', 6000]]);
  });
  it('a draft that was read is compared, and its quantity is potential: it can change until it is final', () => {
    const bills = (status: string, over: Partial<AssuranceInput> = {}) => found(run(flat, used, null, { providerTotals: { a: '1000' }, invoices: [invoice([{ id: 'u', kind: 'usage', quantity: '900', amountMinor: 9000 }], { status })], ...over }));
    expect(bills('draft')).toEqual([['a', 'potential', 'invoice_quantity', 1000]]);
    expect(bills('open')).toEqual([['a', 'confirmed', 'invoice_quantity', 1000]]);
    expect(bills('draft', { providerTotals: undefined })).toEqual([['a', 'potential', 'provider_shortfall', 1000]]);
    expect(bills('open', { providerTotals: undefined })).toEqual([['a', 'confirmed', 'provider_shortfall', 1000]]);
  });
});

describe('11. an invoiced customer the provider gave no total for is unknown, not counted at 0', () => {
  const bill = (customer: string, quantity: string | undefined, amountMinor: number) => invoice([{ id: 'u', kind: 'usage', ...(quantity === undefined ? {} : { quantity }), amountMinor }], { id: `in_${customer}`, customer });
  const usage = ledger(`e1,a,100,${T}`);

  it('is to investigate, with no amount (before: 5.00 confirmed over-billed)', () => {
    const r = run(flat, usage, null, { providerTotals: { a: '100' }, invoices: [bill('a', '100', 1000), bill('b', '50', 500)] });
    expect(found(r)).toEqual([['b', 'investigate', 'provider_unread', null]]);
    expect(r.discrepancies[0]!.title).toContain('The invoice bills 50 units to b');
    expect(r.customers.find((c) => c.customer === 'b')!.billedUsage).toBeNull();
    expect(buildCorrections(r, { provider: 'stripe', eventName: 'api', usage }).charges).toEqual([]);
  });
  it('the same for an invoice that shows no quantity', () => {
    expect(found(run(flat, usage, null, { providerTotals: { a: '100' }, invoices: [bill('a', '100', 1000), bill('b', undefined, 500)] }))).toEqual([['b', 'investigate', 'provider_unread', null]]);
  });
  it('a count of 0 is a count: billed for usage nobody counted is confirmed', () => {
    expect(found(run(flat, usage, null, { providerTotals: { a: '100', b: '0' }, invoices: [bill('a', '100', 1000), bill('b', '50', 500)] }))).toEqual([['b', 'confirmed', 'invoice_quantity', -500]]);
  });
  it('by dimension: unknown under every value, and 0 under one value where the provider counted another', () => {
    const plans = { x: { name: 'px', model: flat }, z: { name: 'pz', model: flat } };
    const line = (dimension: string, quantity: string, amountMinor: number) => ({ id: `u-${dimension}`, kind: 'usage' as const, quantity, amountMinor, dimension });
    const r = (providerTotals: Record<string, Record<string, string>>) => found(reconcileRevenueByDimension({
      period, aggregation: 'sum', detectedAt: '2026-02-03T00:00:00Z', rules, dimension: { key: 'model', plans },
      usage: parseLedger(`id,customer,model,quantity,timestamp\ne1,a,x,100,${T}`, 'ledger.csv'), providerTotals,
      invoices: [invoice([line('x', '100', 1000)]), invoice([line('z', '50', 500)], { id: 'in_b', customer: 'b' })],
    }));
    expect(r({ x: { a: '100' } })).toEqual([['b', 'investigate', 'provider_unread', null]]);
    expect(r({ x: { a: '100', b: '0' } })).toEqual([['b', 'confirmed', 'invoice_quantity', -500]]);
  });
});

describe('12. an event counted for the wrong customer is sent again under a new identifier', () => {
  const usage = ledger(`e1,a,10,${T}`);
  const wrong = (provider: string, over: Partial<AssuranceInput> = {}) => run(flat, usage, [rec('e1', '10', T, T, 'b')], { detectedAt: '2026-01-12T00:00:00Z', providerTotals: { a: '0', b: '10' }, rules: { ...rules, provider }, ...over });

  it('the provider has used the first: the advice and the resend line say e1:corrected (before: e1, dropped as a duplicate)', () => {
    for (const provider of ['stripe', 'metronome', 'polar', 'openmeter']) {
      const r = wrong(provider);
      const a = r.discrepancies.find((d) => d.customer === 'a')!;
      expect([a.cause, a.recovery.action, a.recovery.identifier], provider).toEqual(['wrong_customer', 'resend', 'e1:corrected']);
      expect(a.recovery.text).not.toContain('original identifier');
      const pack = buildCorrections(r, { provider, eventName: 'api', usage, quantityProperty: 'value' });
      expect(pack.resend.map((l) => l.line.includes('"e1:corrected"')), provider).toEqual([true]);
    }
  });
  it('by the meter model, after the event already sent, the line is counted for the right customer', () => {
    const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe' }, plans: { std: flat } });
    const pack = buildCorrections(wrong('stripe'), { provider: 'stripe', eventName: 'api', usage });
    const first = { provider: 'stripe', sentAt: T, body: { event_name: 'api', identifier: 'e1', timestamp: String(Date.parse(T) / 1000), payload: { stripe_customer_id: 'b', value: '10' } } };
    const sentAgain = (line: string) => checkRecordedEvents(file, parseRecording([JSON.stringify(first), JSON.stringify({ ...(JSON.parse(line) as object), sentAt: '2026-01-10T13:00:00Z' })].join('\n'), 'r.jsonl'), { period }).notCounted.filter((n) => n.status !== 'counted');
    expect(sentAgain(pack.resend[0]!.line)).toEqual([]);
    expect(sentAgain(pack.resend[0]!.line.replace('e1:corrected', 'e1'))).toHaveLength(1);
  });
  it('once sent, the next run leaves only the credit owed to the other customer', () => {
    const r = run(flat, usage, [rec('e1', '10', T, T, 'b'), rec('e1:corrected', '10', T, T3)], { detectedAt: '2026-01-13T00:00:00Z', providerTotals: { a: '10', b: '10' } });
    // No invoice shows that b was charged for it yet: potential until one does.
    expect(confirmed(r)).toEqual([0, 0]);
    expect(r.discrepancies.filter((d) => d.customer === 'b').map((d) => [d.confidence, d.impact.amountMinor, d.notKnown])).toEqual([['potential', -100, ['charged']]]);
    const billed = run(flat, usage, [rec('e1', '10', T, T, 'b'), rec('e1:corrected', '10', T, T3)], { detectedAt: '2026-01-13T00:00:00Z', providerTotals: { a: '10', b: '10' }, invoices: [{ ...invoice([{ id: 'u', kind: 'usage', quantity: '10', amountMinor: 100 }]), customer: 'b' }] });
    expect(confirmed(billed)).toEqual([0, 100]);
  });
  it('by hand when the new identifier is taken, or longer than the provider allows', () => {
    const taken = ledger(`e1,a,10,${T}`, `e1:corrected,a,5,${T}`);
    const pack = (o: Partial<Parameters<typeof buildCorrections>[1]>) => buildCorrections(wrong('stripe'), { provider: 'stripe', eventName: 'api', usage, ...o });
    expect(pack({ usage: taken })).toMatchObject({ resend: [], manual: [{ customer: 'a', why: expect.stringContaining('the ledger already has e1:corrected') }] });
    expect(pack({ maxIdLength: 10 })).toMatchObject({ resend: [], manual: [{ customer: 'a', why: expect.stringContaining('at most 10 characters') }] });
  });
  it('an Orb backfill uses it too', () => {
    const r = wrong('orb', { rules: { ...rules, provider: 'orb', maxEventAgeDays: 0.5 } });
    expect(r.discrepancies.find((d) => d.customer === 'a')!.recovery.text).toContain('under a new identifier (e1:corrected');
    const pack = buildCorrections(r, { provider: 'orb', eventName: 'api', usage, now: Date.parse('2026-01-12T00:00:00Z') });
    expect(pack.backfill.map((b) => b.line.includes('"idempotency_key":"e1:corrected"'))).toEqual([true]);
  });
});

describe('13. usage after the last line ended: the subscription may have ended or renewed', () => {
  it('says both, and that the next invoice may bill it', () => {
    const jan15 = '2026-01-15T00:00:00Z';
    const r = run(flat, ledger(`e1,a,100,${T}`, 'e2,a,500,2026-01-20T00:00:00Z'), null, {
      providerTotals: { a: '600' }, providerAfterBillingEnded: { a: { from: jan15, units: '500' } },
      invoices: [invoice([{ id: 'u', kind: 'usage', quantity: '100', amountMinor: 1000, period: { start: period.start, end: jan15 } }])],
    });
    expect(found(r)).toEqual([['a', 'investigate', 'usage_after_billing_ended', 5000]]);
    const d = r.discrepancies[0]!;
    expect(d.title).toContain('the subscription ended, or it renewed then and its next invoice bills them');
    expect(d.recovery.text).toContain('its next invoice bills this usage: do nothing, or it is charged twice');
  });
});

describe('14. usage totals across values keep every digit', () => {
  it('1000000000000.123456789 + 1 (before: 1000000000001.1234568)', () => {
    const r = reconcileRevenueByDimension({
      period, aggregation: 'sum', detectedAt: '2026-02-03T00:00:00Z', rules, dimension: { key: 'model', plans: { x: { name: 'px', model: flat }, z: { name: 'pz', model: flat } } },
      usage: parseLedger(`id,customer,model,quantity,timestamp\ne1,a,x,1000000000000.123456789,${T}\ne2,a,z,1,${T}`, 'ledger.csv'),
    });
    expect(r.summary.ledgerUnits).toBe('1000000000001.123456789');
  });
});

/** The second run of the review, on the fixes for the first (90f84dc): what a run could not place was still read as 0. */
describe('15. a line that bills usage under a price no plan names is not a bill for 0 units', () => {
  const usage = ledger(`e1,a,1000,${T}`);
  const loose = (unmatchedUsage: 'same_meter' | 'other_meter' | 'unknown', over: object = {}) => ({ id: 'old', kind: 'other' as const, description: 'API calls (old price)', priceRef: 'price_old', amountMinor: 10000, unmatchedUsage, ...over });
  const matched = (quantity: string) => ({ id: 'new', kind: 'usage' as const, quantity, amountMinor: Number(quantity) * 10 });
  const against = { counted: { providerTotals: { a: '1000' } }, 'the ledger only': {} };

  for (const [name, over] of Object.entries(against)) {
    it(`${name}: alone on the invoice, the 1,000 units may be on it, so nothing is claimed and the line is named`, () => {
      // Before: 100.00 confirmed as not billed, on an invoice that bills 100.00 for those units.
      for (const which of ['same_meter', 'other_meter', 'unknown'] as const) {
        const r = run(flat, usage, null, { ...over, invoices: [invoice([loose(which)])] });
        expect(found(r), which).toEqual([]);
        expect(r.notChecked.join('\n')).toContain('Invoices for 1 customer: they bill usage on a line that is matched to no plan, so usage missing from their other lines is not reported as unbilled (a: in_1/old "API calls (old price)" (price_old)). Link its price, metric or product to a plan, and run again.');
      }
    });
    it(`${name}: beside a line of the plan's, it depends on what the provider says it bills`, () => {
      const at = (which: 'same_meter' | 'other_meter' | 'unknown') => run(flat, usage, null, { ...over, invoices: [invoice([matched('900'), loose(which)])] });
      const cause = name === 'counted' ? 'invoice_quantity' : 'provider_shortfall';
      expect(found(at('same_meter'))).toEqual([]);
      expect(found(at('unknown'))).toEqual([['a', 'potential', cause, 1000]]);
      expect(JSON.stringify(at('unknown').discrepancies)).toContain('the missing units may be there');
      // Another metric's line: what is missing from this one is missing.
      expect(found(at('other_meter'))).toEqual([['a', 'confirmed', cause, 1000]]);
    });
    it(`${name}: an invoice that bills nothing but its fee is still a bill for 0 units`, () => {
      const r = run(flat, usage, null, { ...over, invoices: [invoice([{ id: 'f', kind: 'base_fee', amountMinor: 5000 }])] });
      expect(found(r).map((f) => [f[1], f[3]])).toEqual([['confirmed', 10000]]);
    });
  }

  it('an invoice that bills more than was counted is too high, whatever else is on it', () => {
    for (const which of ['same_meter', 'unknown'] as const) {
      const r = run(flat, usage, null, { providerTotals: { a: '1000' }, invoices: [invoice([matched('1100'), loose(which)])] });
      expect(found(r), which).toEqual([['a', 'confirmed', 'invoice_quantity', -1000]]);
    }
  });
  it('an event missing from the send log is not proven by an invoice with such a line', () => {
    // 900 sent, 1,000 recorded. The invoice bills 900 and something else: it does not show that e2 is on no invoice.
    const r = run(flat, ledger(`e1,a,900,${T}`, `e2,a,100,${T3}`), [rec('e1', '900')], { invoices: [invoice([matched('900'), loose('same_meter')])] });
    expect(r.discrepancies.filter((d) => d.evidence.some((e) => e.kind === 'invoice' && e.detail.includes('covers this event')))).toEqual([]);
  });
  it('a commitment is not trued up against usage that may count towards it', () => {
    const commitments = { a: [{ id: 'k', name: 'Annual', amountMinor: 20000, termEnd: period.end, usedBeforeMinor: 0, trueUpMinor: null, source: 'contract' }] };
    const r = run(flat, usage, null, { providerTotals: { a: '1000' }, commitments, invoices: [invoice([matched('1000'), loose('other_meter')])] });
    expect(r.discrepancies.filter((d) => d.cause === 'commitment_shortfall')).toEqual([]);
    expect(r.notChecked.join('\n')).toContain('Commitment "Annual" for a: invoice line in_1/old bills usage that is matched to no plan');
  });
});

describe('16. priced by value: a usage line that names no value may bill any of them', () => {
  const plans = { large: { name: 'large', model: flat }, small: { name: 'small', model: flat } };
  const usage = [{ id: 'e1', customer: 'a', quantity: '1000', timestamp: T, fields: { model: 'small' } }, { id: 'e2', customer: 'a', quantity: '500', timestamp: T, fields: { model: 'large' } }];
  const split = (lines: NormalizedInvoice['lines'], counted = true) => reconcileRevenueByDimension({
    period, aggregation: 'sum', detectedAt: '2026-02-03T00:00:00Z', dimension: { key: 'model', plans }, usage,
    ...(counted ? { providerTotals: { small: { a: '1000' }, large: { a: '500' } } } : {}), invoices: [invoice(lines)],
  });
  const line = (id: string, quantity: string, dimension?: string) => ({ id, kind: 'usage' as const, quantity, amountMinor: Number(quantity) * 10, ...(dimension ? { dimension } : {}) });
  const rows = (r: AssuranceReport) => r.discrepancies.map((d) => [d.dimension?.value, d.confidence, d.impact.amountMinor]);

  for (const counted of [true, false]) {
    it(`${counted ? 'against the provider\'s count' : 'against the ledger'}: no value reads as billed 0, and the lines are named once`, () => {
      // Before: 100.00 and 50.00 confirmed as not billed, on an invoice for 150.00.
      const r = split([line('l1', '1000'), line('l2', '500')], counted);
      expect(rows(r)).toEqual([]);
      const said = r.notChecked.filter((n) => n.includes('names no model'));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('(a: in_1/l1, in_1/l2). Give the line its model');
    });
  }
  it('one value named and one line not: what is short is potential, for the value it is short on', () => {
    expect(rows(split([line('l1', '900', 'small'), line('l2', '500', 'large'), line('l3', '100')]))).toEqual([['small', 'potential', 1000]]);
  });
  it('every line named, and one value on none of them: that value is not billed, and it is confirmed', () => {
    expect(rows(split([line('l1', '1000', 'small')]))).toEqual([['large', 'confirmed', 5000]]);
  });
  it('the amount of an unnamed line is counted once, with the invoice as a whole', () => {
    const r = split([line('l1', '1000', 'small'), line('l2', '500', 'large'), { ...line('l3', '10'), origin: 'one_off' as const }]);
    expect(r.customers.map((c) => c.invoicedTotalMinor)).toEqual([5000, 10000]);
    expect(r.discrepancies).toEqual([]);
  });
});

describe('17. what is confirmed is priced on its own, not on top of what is only potential', () => {
  // The first 1,000 units are free, then 0.10. The provider counted 900; two rows of 100 are one row exported twice.
  const free: Model = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 1000, unitPrice: '0' }, { upTo: 'inf', unitPrice: '0.10' }] } };
  const rows = [`e1,a,800,${T}`, `d,a,100,${T}`, `e2,a,100,${T}`];

  it('a row exported twice does not push a confirmed shortfall into the next tier', () => {
    // 900 → 1,000 is free, whether or not the repeat is there. Before: 10.00 confirmed with it.
    const alone = run(free, ledger(...rows), null, { providerTotals: { a: '900' } });
    const beside = run(free, ledger(...rows, `d,a,100,${T}`), null, { providerTotals: { a: '900' } });
    expect(confirmed(alone)).toEqual([0, 0]);
    expect(confirmed(beside)).toEqual([0, 0]);
    expect(found(beside)).toEqual([['a', 'potential', 'ledger_duplicate', 1000], ['a', 'confirmed', 'provider_shortfall', 0]]);
    expect(beside.discrepancies[0]!.impact.method).toContain('price(1100) − price(1000)');
  });
  it('the findings still add up to the difference, in the report\'s own order', () => {
    const r = run(free, ledger(...rows, `d,a,100,${T}`, `e3,a,50,${T3}`), null, { providerTotals: { a: '900' } });
    // 1,150 recorded, 900 counted: price(1150) − price(900) = 15.00, of which 5.00 is confirmed.
    expect(r.discrepancies.map((d) => d.impact.amountMinor)).toEqual([1000, 500]);
    expect(confirmed(r)).toEqual([500, 0]);
  });
});

describe('18. an invoice that bills part of the period is not short of the whole of it', () => {
  // The subscription started on 10 January. 300 units on the 5th, before it; 700 after, all billed.
  const from = { start: '2026-01-10T00:00:00Z', end: period.end };
  const before = `e0,a,300,2026-01-05T00:00:00Z`;
  const bill = (quantity: string, span = from) => [invoice([{ id: 'u', kind: 'usage', quantity, amountMinor: Number(quantity) * 10, period: span }])];
  const usage = ledger(before, `e1,a,700,${T3}`);

  it('usage from before the subscription is to investigate, with the period to run instead', () => {
    for (const over of [{ providerTotals: { a: '1000' } }, {}]) {
      const r = run(flat, usage, null, { ...over, invoices: bill('700') });
      // Before: 30.00 confirmed as not billed.
      expect(found(r)).toEqual([['a', 'investigate', 'other_period_invoice', 3000]]);
      expect(r.discrepancies[0]!.title).toContain('part of the period only (2026-01-10T00:00:00Z to 2026-02-01T00:00:00Z)');
      expect(r.discrepancies[0]!.recovery!.text).toContain('--customer-periods invoices');
    }
  });
  it('every record inside the time billed: the 100 units missing are missing, and confirmed', () => {
    const inside = ledger(`e1,a,700,${T3}`);
    expect(found(run(flat, inside, null, { providerTotals: { a: '700' }, invoices: bill('600') }))).toEqual([['a', 'confirmed', 'invoice_quantity', 1000]]);
    expect(found(run(flat, inside, null, { invoices: bill('600') }))).toEqual([['a', 'confirmed', 'provider_shortfall', 1000]]);
    // The provider counted 100 more than the records hold: those may be from before the 10th.
    const more = run(flat, inside, null, { providerTotals: { a: '800' }, invoices: bill('700') });
    expect(more.summary.confirmedUnderBilledMinor).toBe(0);
  });
  it('reads the same when the ledger was summed while reading', () => {
    const text = (...rows: string[]) => ['id,customer,quantity,timestamp', ...rows].join('\n');
    for (const rows of [[before, `e1,a,700,${T3}`], [`e1,a,300,${T}`, `e2,a,400,${T3}`]]) {
      const whole = run(flat, parseLedger(text(...rows), 'l'), null, { invoices: bill('600') });
      const summed = run(flat, parseLedger(text(...rows), 'l', { compact: { period } }), null, { invoices: bill('600') });
      expect(found(summed)).toEqual(found(whole));
    }
    // A sum that does not say when its rows start (an older totals export) proves nothing about them.
    const old = [{ customer: 'a', quantity: '700', timestamp: T3, count: 2 }];
    expect(found(run(flat, old, null, { invoices: bill('600') }))[0]![1]).toBe('investigate');
  });
  it('billed too much for part of the period is still billed too much', () => {
    expect(found(run(flat, usage, null, { providerTotals: { a: '1000' }, invoices: bill('1100') }))).toEqual([['a', 'confirmed', 'invoice_quantity', -1000]]);
  });
  it('two lines that meet cover the period, and an end written as 23:59:59 is the next midnight', () => {
    const lines = [{ id: 'u1', kind: 'usage' as const, quantity: '300', amountMinor: 3000, period: { start: period.start, end: '2026-01-09T23:59:59Z' } }, { id: 'u2', kind: 'usage' as const, quantity: '600', amountMinor: 6000, period: { start: from.start, end: '2026-01-31T23:59:59Z' } }];
    expect(found(run(flat, usage, null, { providerTotals: { a: '1000' }, invoices: [invoice(lines)] }))).toEqual([['a', 'confirmed', 'invoice_quantity', 1000]]);
  });
  it('an invoice with no quantity is priced at everything counted: short for part of the period is to investigate', () => {
    const at = (span: typeof from) => run(flat, usage, null, { providerTotals: { a: '1000' }, invoices: [invoice([{ id: 'u', kind: 'usage', amountMinor: 7000, period: span }])] });
    expect(found(at(from))).toEqual([['a', 'investigate', 'usage_price', 3000]]);
    expect(found(at(period))).toEqual([['a', 'confirmed', 'usage_price', 3000]]);
  });
});

// The rest are from the review of the first fourteen fixes (same day), in code that was there before them.
const perUnit: Model = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } };
const usageLine = (quantity: string, amountMinor: number, over: Partial<NormalizedInvoice['lines'][number]> = {}) => ({ id: 'u', kind: 'usage' as const, quantity, amountMinor, period, ...over });

describe('19. events that share an identifier are told apart by what they hold, not by their order', () => {
  const NEXT = '2026-01-11T00:00:00Z';
  const usage = ledger(`x,a,5,${T}`, `x,a,7,${NEXT}`);
  it('7 was counted and 5 dropped: 5 units were lost, and none was sent wrong', () => {
    // Before: 7.00 lost and a confirmed wrong quantity (5 recorded, 7 sent), 2.00 over-billed.
    const r = run(perUnit, usage, [rec('x', '7', NEXT), rec('x', '5', T, '2026-01-11T00:10:00Z')], { providerTotals: { a: '7' } });
    expect(found(r)).toEqual([['a', 'confirmed', 'shared_identifier', 500]]);
  });
  it('5 was counted and 7 dropped: 7 units were lost', () => {
    const r = run(perUnit, usage, [rec('x', '5'), rec('x', '7', NEXT, '2026-01-10T12:10:00Z')], { providerTotals: { a: '5' } });
    expect(found(r)).toEqual([['a', 'confirmed', 'shared_identifier', 700]]);
  });
  it('both counted, listed in another order than they were sent: nothing is wrong', () => {
    // Before: two confirmed wrong quantities, one each way.
    for (const over of [{}, { providerTotals: { a: '12' } }]) expect(found(run(perUnit, ledger(`x,a,5,${T3}`, `x,a,7,${T}`), [rec('x', '7'), rec('x', '5', T3)], over))).toEqual([]);
  });
  it('one identifier for two customers, counted for the second: the first lost theirs, and the second was billed rightly', () => {
    // Before: b confirmed as billed for a's event.
    const rows = ledger(`1,a,5,${T}`, `1,b,5,${T}`);
    const sent = [rec('1', '5', T, T, 'b'), rec('1', '5', T, '2026-01-10T12:10:00Z', 'a')];
    expect(found(run(perUnit, rows, sent))).toEqual([['a', 'potential', 'shared_identifier', 500]]);
    expect(found(run(perUnit, rows, sent, { providerTotals: { a: '0', b: '5' } }))).toEqual([['a', 'confirmed', 'shared_identifier', 500]]);
  });
  it('a send with a quantity neither event has is potential: which of them it was cannot be told', () => {
    const r = run(perUnit, usage, [rec('x', '9', '2026-01-10T12:30:00Z')]);
    expect(r.summary.byConfidence.confirmed).toBe(0);
    expect(r.discrepancies.find((d) => d.cause === 'wrong_quantity')!.evidence.map((e) => e.detail).join()).toContain('several events share identifier x');
  });
  it('an identifier used once, sent with another quantity or for another customer, is confirmed', () => {
    const one = ledger(`x,a,5,${T}`);
    expect(found(run(perUnit, one, [rec('x', '7')], { providerTotals: { a: '7' }, invoices: charged(perUnit, { a: '7' }) }))).toEqual([['a', 'confirmed', 'wrong_quantity', -200]]);
    const two = ledger(`x,a,5,${T}`, `y,b,3,${T}`);
    expect(found(run(perUnit, two, [rec('x', '5', T, T, 'b'), rec('y', '3', T, T, 'b')], { invoices: charged(perUnit, { a: '0', b: '8' }) })).sort()).toEqual([['a', 'confirmed', 'wrong_customer', 500], ['b', 'confirmed', 'wrong_customer', -500]]);
  });
  it('two events under one identifier both sent wrong are two findings, each with its own ID', () => {
    const r = run(perUnit, ledger(`x,a,5,${T}`, `x,a,7,${T3}`), [rec('x', '6'), rec('x', '9', T3)]);
    const wrong = r.discrepancies.filter((d) => d.cause === 'wrong_quantity');
    expect(wrong.map((d) => [d.confidence, d.impact.amountMinor]).sort()).toEqual([['potential', -100], ['potential', -200]]);
    expect(new Set(wrong.map((d) => d.id)).size).toBe(2);
  });
  it('among events that differ, a row that repeats another exactly may be the export\'s: potential, on its own', () => {
    const r = run(perUnit, ledger(`x,a,5,${T}`, `x,a,5,${T}`, `x,a,7,${NEXT}`), [rec('x', '5'), rec('x', '7', NEXT, '2026-01-10T12:10:00Z')], { providerTotals: { a: '5' } });
    expect(found(r).sort()).toEqual([['a', 'confirmed', 'shared_identifier', 700], ['a', 'potential', 'ledger_duplicate', 500]]);
  });
});

describe('20. under a minimum charge, a difference is what it changes in the total', () => {
  // 500 units at 0.10 are 50.00; the plan's minimum is 150.00.
  const min: Model = { ...flat, minimumCharge: '150.00' };
  const fee: Model = { ...min, baseFee: '20.00' };
  const usage = ledger(`e,a,500,${T}`);
  const bill = (model: Model, units: string, lines: NormalizedInvoice['lines'], over: Partial<AssuranceInput> = {}) =>
    run(model, units === '500' ? usage : ledger(`e,a,${units},${T}`), null, { providerTotals: { a: units }, invoices: [invoice(lines)], ...over });
  const topUp = (amountMinor: number) => ({ id: 'm', kind: 'minimum' as const, amountMinor, period });
  const base = (amountMinor: number) => ({ id: 'b', kind: 'base_fee' as const, amountMinor, period });

  it('charged at 0.20 and topped up to the same 150.00: nothing is owed, and the report says the price is wrong', () => {
    // Before: 50.00 confirmed over-billed and 50.00 confirmed not billed.
    const r = bill(min, '500', [usageLine('500', 10000), topUp(5000)]);
    expect(found(r)).toEqual([]);
    expect(r.warnings.join()).toContain('a: the invoice charges 100.00 for 500 units, where plan std says 50.00');
  });
  it('charged at 0.05 and topped up, and a wrong base fee the same: nothing is owed', () => {
    expect(found(bill(min, '500', [usageLine('500', 2500), topUp(12500)]))).toEqual([]);
    const r = bill(fee, '500', [usageLine('500', 5000), base(3000), topUp(7000)]);
    expect(found(r)).toEqual([]);
    expect(r.warnings.join()).toContain('a base fee of 30.00, where plan std says 20.00');
  });
  it('charged at 0.40: 200.00 where the minimum makes it 150.00, so 50.00 is confirmed, not 150.00', () => {
    expect(found(bill(min, '500', [usageLine('500', 20000)]))).toEqual([['a', 'confirmed', 'usage_price', -5000]]);
  });
  it('above the minimum on both sides, the whole difference is confirmed', () => {
    expect(found(bill(min, '2000', [usageLine('2000', 18000)]))).toEqual([['a', 'confirmed', 'usage_price', 2000]]);
    expect(found(bill(min, '2000', [usageLine('2000', 24000)]))).toEqual([['a', 'confirmed', 'usage_price', -4000]]);
  });
  it('a top-up that is too small or too large is confirmed, with the right price and with a wrong one', () => {
    expect(found(bill(min, '500', [usageLine('500', 5000), topUp(8000)]))).toEqual([['a', 'confirmed', 'minimum', 2000]]);
    expect(found(bill(min, '500', [usageLine('500', 5000), topUp(12000)]))).toEqual([['a', 'confirmed', 'minimum', -2000]]);
    // 100.00 + 100.00 where 150.00 is due: the top-up is the plan's, and the price is what is wrong.
    expect(found(bill(min, '500', [usageLine('500', 10000), topUp(10000)]))).toEqual([['a', 'confirmed', 'usage_price', -5000]]);
  });
  it('whatever is wrong, the findings add up to what the plan charges minus what the invoice does', () => {
    for (const u of [2000, 5000, 9000, 16000]) {
      for (const b of [0, 2000, 4000]) {
        for (const m of [0, 1000, 8000, 11000]) {
          const r = bill(fee, '500', [usageLine('500', u), base(b), ...(m ? [topUp(m)] : [])]);
          expect(r.discrepancies.reduce((s, d) => s + d.impact.amountMinor!, 0), `usage ${u}, base ${b}, top-up ${m}`).toBe(15000 - u - b - m);
          // Below the minimum, never money owed in both directions: one total is due.
          expect(new Set(r.discrepancies.map((d) => Math.sign(d.impact.amountMinor!))).size, `usage ${u}, base ${b}, top-up ${m}`).toBeLessThanOrEqual(1);
        }
      }
    }
  });
  it('the plan above the minimum, a price too low made up by a top-up it does not call for: the same total, nothing owed', () => {
    // 2,000 units are 200.00. Charged 100.00, and a top-up of 100.00.
    const r = bill(min, '2000', [usageLine('2000', 10000), topUp(10000)]);
    expect(found(r)).toEqual([]);
    expect(r.warnings.join()).toContain('Correct the price');
  });
  it('a price and a base fee wrong in opposite directions above the minimum are two faults, both confirmed', () => {
    expect(found(bill(fee, '2000', [usageLine('2000', 18000), base(3000)])).sort()).toEqual([['a', 'confirmed', 'base_fee', -1000], ['a', 'confirmed', 'usage_price', 2000]]);
  });
  it('before the top-up is billed, a price that is wrong is potential: the rest of the period may pass the minimum or not', () => {
    // A draft is left out by the readers and named in invoicesHeldBack: the top-up may be on it.
    const waiting = { invoicesHeldBack: { a: 'invoice in_2 is a draft' } };
    const r = bill(min, '500', [usageLine('500', 10000)], waiting);
    expect(found(r)).toEqual([['a', 'potential', 'usage_price', -5000]]);
    expect(r.discrepancies[0]!.impact.method).toContain('is worked out when the rest of the period is billed');
    // Above the minimum already: no top-up can change it.
    expect(found(bill(min, '2000', [usageLine('2000', 24000)], waiting))).toEqual([['a', 'confirmed', 'usage_price', -4000]]);
  });
  it('no minimum line at all is potential; a base fee on no invoice may or may not count', () => {
    expect(found(bill(min, '500', [usageLine('500', 5000)]))).toEqual([['a', 'potential', 'minimum', 10000]]);
    for (const m of [8000, 10000]) expect(found(bill(fee, '500', [usageLine('500', 5000), topUp(m)])), String(m)).toEqual([]);
  });
  it('usage on a line no plan is matched to may count towards it: the same total is fine, another one potential', () => {
    const other = { id: 'o', kind: 'other' as const, amountMinor: 3000, period, unmatchedUsage: 'other_meter' as const };
    expect(found(bill(min, '500', [usageLine('500', 5000), other, topUp(7000)]))).toEqual([]);
    expect(found(bill(min, '500', [usageLine('500', 5000), other, topUp(6000)]))).toEqual([['a', 'potential', 'minimum', 4000]]);
  });
});

describe('21. priced by value, a minimum charge and a base fee are not counted once per value', () => {
  const min: Model = { ...flat, minimumCharge: '150.00' };
  const fee: Model = { ...flat, baseFee: '50.00' };
  const rows = parseLedger(['id,customer,quantity,timestamp,model', `e1,a,500,${T},one`, `e2,a,500,${T},two`].join('\n'), 'ledger.csv', { fields: ['model'] });
  const split = (one: Model, two: Model, lines: NormalizedInvoice['lines'] | null, over: Record<string, unknown> = {}) => reconcileRevenueByDimension({
    period, aggregation: 'sum', usage: rows, detectedAt: '2026-02-03T00:00:00Z', dimension: { key: 'model', plans: { one: { name: 'p1', model: one }, two: { name: 'p2', model: two } } },
    providerTotals: { one: { a: '500' }, two: { a: '500' } },
    invoices: lines ? [invoice(lines)] : [invoice([], { id: 'in_b', customer: 'b' })], ...over,
  });
  const of = (value: string, quantity: string, amountMinor: number) => usageLine(quantity, amountMinor, { id: value, dimension: value });
  const topUp = (amountMinor: number) => ({ id: 'm', kind: 'minimum' as const, amountMinor, period });
  const each = (r: AssuranceReport) => r.discrepancies.map((d) => [d.dimension?.value ?? null, d.confidence, d.cause, d.impact.amountMinor]);

  it('two values of 50.00 each, topped up by 50.00: 150.00 is right, and nothing is reported', () => {
    // Before: each value was priced with the whole minimum, 200.00 not billed.
    const r = split(min, min, [of('one', '500', 5000), of('two', '500', 5000), topUp(5000)]);
    expect(each(r)).toEqual([]);
    expect(r.notChecked.join()).toContain('A minimum charge is compared over the whole invoice');
  });
  it('each value topped up to its own 150.00 is right too: the plans do not say which, and the invoice does', () => {
    const r = split(min, min, [of('one', '500', 5000), of('two', '500', 5000), topUp(10000), { ...topUp(10000), id: 'm2' }]);
    expect(each(r)).toEqual([]);
    // With one value's minimum at 100.00, 50.00 tops it up.
    expect(each(split(min, { ...flat, minimumCharge: '100.00' }, [of('one', '500', 5000), of('two', '500', 5000), topUp(10000), { ...topUp(5000), id: 'm2' }]))).toEqual([]);
  });
  it('topped up by 30.00, which is neither: 20.00 against the nearer one, and potential', () => {
    expect(each(split(min, min, [of('one', '500', 5000), of('two', '500', 5000), topUp(3000)]))).toEqual([[null, 'potential', 'minimum', 2000]]);
  });
  it('100 units short below the minimum change nothing in the total; above it they are owed', () => {
    // 1,000 recorded, 900 counted and billed: 90.00 + 60.00 is the same 150.00.
    const short = { providerTotals: { one: { a: '400' }, two: { a: '500' } } };
    const below = split(min, min, [of('one', '400', 4000), of('two', '500', 5000), topUp(6000)], short);
    expect(each(below)).toEqual([['one', 'confirmed', 'provider_shortfall', 0]]);
    expect(below.discrepancies[0]!.impact.method).toContain('it changes nothing in the total');
    const low: Model = { ...flat, minimumCharge: '50.00' };
    expect(each(split(low, low, [of('one', '400', 4000), of('two', '500', 5000)], short))).toEqual([['one', 'confirmed', 'provider_shortfall', 1000]]);
    // A minimum of 95.00 covers half of it: 100.00 is due, and 95.00 was charged.
    const half: Model = { ...flat, minimumCharge: '95.00' };
    expect(each(split(half, half, [of('one', '400', 4000), of('two', '500', 5000), topUp(500)], short))).toEqual([['one', 'confirmed', 'provider_shortfall', 500]]);
  });
  it('a shortfall under each value\'s own minimum is worth what it changes in that value\'s charge', () => {
    const short = { providerTotals: { one: { a: '400' }, two: { a: '2000' } }, usage: parseLedger(['id,customer,quantity,timestamp,model', `e1,a,500,${T},one`, `e2,a,2000,${T},two`].join('\n'), 'ledger.csv', { fields: ['model'] }) };
    // Value one: 40.00, topped up to 150.00. Value two: 200.00. Together they are above 150.00, so a minimum on both
    // together would have no top-up: the 110.00 says it is each value's, and 100 units more would change nothing.
    expect(each(split(min, min, [of('one', '400', 4000), of('two', '2000', 20000), topUp(11000)], short))).toEqual([['one', 'confirmed', 'provider_shortfall', 0]]);
    // No top-up: it is on both together, and 10.00 more is due.
    expect(each(split(min, min, [of('one', '400', 4000), of('two', '2000', 20000)], short))).toEqual([['one', 'confirmed', 'provider_shortfall', 1000]]);
    // No invoice read: either could apply, so the smaller, as potential.
    const { invoices: _i, ...none } = { ...short, invoices: undefined };
    const r = reconcileRevenueByDimension({ period, aggregation: 'sum', detectedAt: '2026-02-03T00:00:00Z', dimension: { key: 'model', plans: { one: { name: 'p1', model: min }, two: { name: 'p2', model: min } } }, ...none });
    expect(each(r)).toEqual([['one', 'potential', 'provider_shortfall', 0]]);
    expect(r.discrepancies[0]!.evidence.at(-1)!.detail).toContain('potential, not confirmed: nothing read says whether the minimum is due on every value\'s charges together or on each value\'s, and the amount is the smaller of the two');
  });
  it('no invoice at all: each value\'s usage, and the base fee or the minimum once', () => {
    // Before: the base fee of 50.00 was counted for each value, 200.00 in all; 150.00 is what the plan charges.
    for (const model of [fee, min]) {
      const r = split(model, model, null);
      expect(each(r)).toEqual(expect.arrayContaining([['one', 'potential', 'missing_invoice', 5000], ['two', 'potential', 'missing_invoice', 5000], [null, 'potential', 'missing_invoice', 5000]]));
      expect(r.discrepancies.reduce((s, d) => s + d.impact.amountMinor!, 0)).toBe(15000);
    }
    expect(split(flat, flat, null).discrepancies).toHaveLength(2);
    // A fee on one plan only, as the docs advise, is the customer's too.
    expect(split(fee, flat, null).discrepancies.reduce((s, d) => s + d.impact.amountMinor!, 0)).toBe(15000);
    // Minimums of 150.00 and 100.00 are each value's own: 250.00.
    expect(split(min, { ...flat, minimumCharge: '100.00' }, null).discrepancies.reduce((s, d) => s + d.impact.amountMinor!, 0)).toBe(25000);
  });
});

describe('22. invoices are read in the decimals their provider writes', () => {
  const isk = (over: Partial<Model> = {}): Model => ({ currency: 'isk', usage: { type: 'per_unit', unitPrice: '1' }, ...over }) as Model;
  const usage = ledger(`e,a,1000,${T}`);
  const bill = (amountMinor: number, minorUnitDigits?: number, over: Partial<NormalizedInvoice> = {}) => invoice([usageLine('1000', amountMinor)], { currency: 'isk', ...(minorUnitDigits === undefined ? {} : { minorUnitDigits }), ...over });
  const at = (model: Model, i: NormalizedInvoice) => run(model, usage, null, { providerTotals: { a: '1000' }, invoices: [i] });

  it('1,000 krónur written with no decimals is 1,000 krónur', () => {
    // The plan counts ISK in two decimals, as Stripe does. Before: 990 krónur confirmed as not billed.
    expect(found(at(isk(), bill(1000, 0)))).toEqual([]);
    expect(found(at(isk(), bill(100000, 2)))).toEqual([]);
    expect(found(at(isk(), bill(100000)))).toEqual([]);
  });
  it('a price that is really wrong is confirmed, in the plan\'s decimals', () => {
    const r = at(isk(), bill(900, 0));
    expect(found(r)).toEqual([['a', 'confirmed', 'usage_price', 10000]]);
    expect(r.discrepancies[0]!.impact.amount).toBe('100.00');
  });
  it('an amount that does not fit the plan\'s decimals is refused, with what to set', () => {
    expect(() => at(isk({ minorUnitDigits: 0 }), bill(100050, 2))).toThrow('Set minorUnitDigits: 2 on the plans');
    expect(found(at(isk({ minorUnitDigits: 0 }), bill(100000, 2)))).toEqual([]);
  });
  it('an invoice in another currency is left as it is, and never compared by amount', () => {
    expect(found(at(isk(), bill(1005, 3, { currency: 'kwd' }))).every(([, confidence]) => confidence !== 'confirmed')).toBe(true);
  });
  it('credit notes, evidence packs and the total are converted too, once', () => {
    const i = bill(1000, 0, { creditNotesMinor: 100 });
    const r = at(isk(), i);
    expect(found(r)).toEqual([['a', 'investigate', 'credit_note', 10000]]);
    expect(r.customers[0]!.invoicedTotalMinor).toBe(100000);
    const pack = buildEvidencePack({ report: r, customer: 'a', usage, invoices: [i], generatedAt: '2026-02-03T00:00:00Z', version: 'test' });
    expect(pack.markdown).toContain('| Charged on the invoices for this period | 1,000.00 ISK |');
    expect(pack.markdown).not.toContain('100,000.00 ISK');
  });
  it('a migration compares two providers that write the currency differently', () => {
    const old = [bill(100000, 2, { id: 'stripe_1' })];
    const opts = { period, from: 'stripe', to: 'lago' };
    // Before: 99,000 hundredths less at the new provider.
    expect(compareMigration(old, [bill(1000, 0, { id: 'lago_1' })], opts).customers.map((c) => [c.status, c.diffMinor])).toEqual([['match', 0]]);
    expect(compareMigration(old, [bill(900, 0, { id: 'lago_1' })], opts).customers.map((c) => [c.status, c.diffMinor])).toEqual([['mismatch', -10000]]);
  });
});

describe('23. what a credit note may already have given back is not written up as a credit to issue', () => {
  const usage = ledger(`e,a,100,${T}`);
  const report = (creditNotesMinor?: number) => run(flat, usage, null, { providerTotals: { a: '100' }, invoices: [invoice([usageLine('100', 1200)], creditNotesMinor === undefined ? {} : { creditNotesMinor })] });
  const pack = (r: AssuranceReport) => buildCorrections(r, { usage, provider: 'stripe', eventName: 'api' });

  it('2.00 over-billed and 2.00 credited: left to a person, naming the credit note\'s invoice', () => {
    // Before: charges.csv asked for a second credit of 2.00.
    const p = pack(report(200));
    expect(p.charges).toEqual([]);
    expect(p.toConfirm).toHaveLength(1);
    expect(p.toConfirm[0]!.why).toContain('credit notes of 2.00 USD were already issued on this customer\'s invoices (in_1)');
  });
  it('with no credit note it is in the file', () => {
    expect(pack(report()).charges).toMatchObject([{ customer: 'a', kind: 'credit', amount: '2.00' }]);
  });
});

describe('24. records, count and invoice: what is owed is the difference between the first and the last', () => {
  const usage = (q: number) => ledger(`e,a,${q},${T}`);
  const bills = (q: number, over: Partial<NormalizedInvoice> = {}) => ({ invoices: [invoice([usageLine(String(q), q * 10)], { status: 'paid', ...over })] });
  const three = (recorded: number, counted: number, invoiced: number, over: Partial<AssuranceInput> = {}) => run(flat, usage(recorded), null, { providerTotals: { a: String(counted) }, ...bills(invoiced), ...over });
  const charges = (r: AssuranceReport, rows: AssuranceInput['usage']) => buildCorrections(r, { usage: rows, provider: 'stripe', eventName: 'api' }).charges.map((c) => [c.kind, c.amount]);
  const twice = [rec('e1', '50'), rec('e2', '50'), rec('e2', '50', T, AFTER_WINDOW)];
  const two = ledger(`e1,a,50,${T}`, `e2,a,50,${T}`);

  it('the invoice bills what was recorded, and only the count is off: nothing owed either way', () => {
    // 150 recorded, 100 counted, 150 billed. Before: 5.00 confirmed unbilled and 5.00 confirmed over-billed, and
    // charges.csv held one of each.
    const r = three(150, 100, 150);
    expect(found(r)).toEqual([['a', 'investigate', 'count_disagrees', null]]);
    expect(r.discrepancies[0]!.title).toBe('The provider counted 100 units for a; your records and the invoice agree on 150');
    expect(charges(r, usage(150))).toEqual([]);
    // And the other way round: 100, 150, 100. Before: 5.00 confirmed unbilled.
    expect(found(three(100, 150, 100))).toEqual([['a', 'investigate', 'count_disagrees', null]]);
    // The report still says what the provider counted.
    expect(r.customers[0]).toMatchObject({ ledgerUsage: '150', billedUsage: '100', invoicedUsage: '150' });
  });
  it('an event counted twice that the invoice does not bill is not over-billing; it is named beside the count', () => {
    const r = run(flat, two, twice, { providerTotals: { a: '150' }, ...bills(100) });
    expect(found(r)).toEqual([['a', 'investigate', 'count_disagrees', null]]);
    expect(r.discrepancies[0]!.evidence.map((e) => e.detail).join()).toContain('Event e2 was counted 2 times');
    // Billed as well, it is: 150 on the invoice.
    expect(found(run(flat, two, twice, { providerTotals: { a: '150' }, ...bills(150) }))).toEqual([['a', 'confirmed', 'resent_after_window', -500]]);
    // Billed in part: 20 units over the records, potential as any count above them is.
    expect(found(run(flat, two, twice, { providerTotals: { a: '150' }, ...bills(120) }))).toEqual([['a', 'potential', 'provider_excess', -200], ['a', 'investigate', 'count_disagrees', null]]);
  });
  it('with no invoice for the customer, nothing is confirmed as over-billed', () => {
    const other = { invoices: [invoice([usageLine('1', 10)], { id: 'in_b', customer: 'b', status: 'paid' })] };
    const r = run(flat, two, twice, { providerTotals: { a: '150', b: '1' }, ...other });
    expect(found(r).filter(([c]) => c === 'a')).toEqual([['a', 'potential', 'resent_after_window', -500], ['a', 'potential', 'missing_invoice', 1000]]);
    expect(r.discrepancies[0]!.evidence.at(-1)!.detail).toContain('no invoice for the period was read for a');
    // Nor with one that is still a draft, nor in a run given no invoices: the count is wrong, and nobody is known to have paid for it.
    expect(found(run(flat, two, twice, { providerTotals: { a: '150', b: '1' }, ...other, invoicesHeldBack: { a: 'in_2 is a draft' } }))).toContainEqual(['a', 'potential', 'resent_after_window', -500]);
    expect(found(run(flat, two, twice, { providerTotals: { a: '150' } }))).toEqual([['a', 'potential', 'resent_after_window', -500]]);
  });
  it('the invoice between the two: only what it leaves out of the records is owed, once', () => {
    // 150 recorded, 120 billed: 30 units. Before: 5.00 unbilled and 2.00 over-billed, both confirmed.
    const r = three(150, 100, 120);
    expect(found(r)).toEqual([['a', 'confirmed', 'provider_shortfall', 300], ['a', 'investigate', 'count_disagrees', null]]);
    expect(charges(r, usage(150))).toEqual([['charge', '3.00']]);
  });
  it('the invoice beyond the records: only the part beyond them', () => {
    // 100 recorded, 80 counted, 130 billed: 30 units too many against the records, and 50 against the count.
    const over = three(100, 80, 130);
    expect(found(over)).toEqual([['a', 'investigate', 'count_disagrees', null], ['a', 'confirmed', 'invoice_quantity', -300]]);
    expect(over.discrepancies[1]!.title).toBe('The invoice bills 130 units; your records hold 100, and the provider counted 80');
    expect(found(three(100, 120, 80))).toContainEqual(['a', 'confirmed', 'invoice_quantity', 200]);
  });
  it('the count between the two, or equal to one: each step is a finding, as before', () => {
    expect(found(three(150, 100, 100))).toEqual([['a', 'confirmed', 'provider_shortfall', 500]]);
    expect(found(three(100, 100, 150))).toEqual([['a', 'confirmed', 'invoice_quantity', -500]]);
    expect(found(three(150, 120, 100)).map(([, , cause, minor]) => [cause, minor])).toEqual([['provider_shortfall', 300], ['invoice_quantity', 200]]);
    expect(found(three(100, 120, 150)).map(([, confidence, cause, minor]) => [confidence, cause, minor])).toEqual([['potential', 'provider_excess', -200], ['confirmed', 'invoice_quantity', -300]]);
  });
  it('tiers are priced where the units fall: from the invoice, not from the count', () => {
    const tiers: Model = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: '110', unitPrice: '1' }, { upTo: 'inf', unitPrice: '0.10' }] } };
    // 150 recorded, 100 counted, 120 billed: the 30 units owed are all above 110, at 0.10.
    const r = run(tiers, usage(150), null, { providerTotals: { a: '100' }, invoices: [invoice([usageLine('120', 11100)])] });
    expect(found(r)[0]).toEqual(['a', 'confirmed', 'provider_shortfall', 300]);
    expect(r.discrepancies[0]!.impact.method).toContain('starting from the invoice usage (120)');
  });
  it('an invoice that may not be complete shows what was billed, and never what was not', () => {
    const open = { detectedAt: '2026-01-20T00:00:00Z' };
    // 100 recorded, 150 counted, 60 billed so far: the count may all be billed yet.
    expect(found(run(flat, two, twice, { providerTotals: { a: '150' }, ...bills(60), ...open }))).toEqual([['a', 'confirmed', 'resent_after_window', -500]]);
    // A draft can still change: the repeat is not shown as billed, so it is not confirmed.
    expect(found(run(flat, two, twice, { providerTotals: { a: '150' }, ...bills(60, { status: 'draft' }) })).filter(([, confidence]) => confidence === 'confirmed')).toEqual([]);
    // 120 billed is more than the 100 counted: the rest may be on the next invoice, and is not reported as lost.
    expect(found(three(150, 100, 120, open))).toEqual([['a', 'investigate', 'count_disagrees', null]]);
  });
  it('usage counted after billing ended is on no invoice by design, and does not make the count look wrong', () => {
    const ended = { providerAfterBillingEnded: { a: { from: '2026-01-25T00:00:00Z', units: '50' } } };
    const r = three(100, 150, 100, ended);
    expect(r.discrepancies.map((d) => d.cause)).not.toContain('count_disagrees');
    expect(found(r)).toContainEqual(['a', 'investigate', 'usage_after_billing_ended', 500]);
    // 150 recorded, 130 counted (50 of them after it ended), 100 billed: right if the records hold those 50. Nothing says
    // so, so neither the 20 units not counted nor the 20 billed above the rest of the count is confirmed.
    const unclear = three(150, 130, 100, ended);
    expect(confirmed(unclear)).toEqual([0, 0]);
    expect(found(unclear)).toEqual(expect.arrayContaining([['a', 'potential', 'provider_shortfall', 200], ['a', 'potential', 'invoice_quantity', -200]]));
    expect(unclear.discrepancies.find((d) => d.cause === 'invoice_quantity')!.impact.method).toContain('whether those are in your records as well is not known');
  });
  it('records that may not all be usage of the period do not clear an invoice above the count; they make it potential', () => {
    const rows = [...ledger(`e,a,100,${T}`), { id: 'x', customer: 'a', quantity: '50' }];
    const undated = run(flat, rows, null, { providerTotals: { a: '100' }, ...bills(150) });
    expect(found(undated)).toContainEqual(['a', 'potential', 'invoice_quantity', -500]);
    expect(undated.discrepancies.find((d) => d.cause === 'invoice_quantity')!.impact.method).toContain('some of their rows have no time');
    const repeated = run(flat, ledger(`e,a,50,${T}`, `f,a,50,${T}`, `f,a,50,${T}`), null, { providerTotals: { a: '100' }, ...bills(150) });
    expect(found(repeated)).toContainEqual(['a', 'potential', 'invoice_quantity', -500]);
  });
  it('a customer the records have no row for: the count and the invoice are all there is', () => {
    expect(found(run(flat, ledger(`e,b,1,${T}`), null, { providerTotals: { a: '100', b: '1' }, ...bills(150) })).filter(([c]) => c === 'a')).toContainEqual(['a', 'confirmed', 'invoice_quantity', -500]);
  });
  it('an invoice without a quantity: its charge says which of the two it bills', () => {
    const charged = (minor: number) => run(flat, usage(150), null, { providerTotals: { a: '100' }, invoices: [invoice([{ id: 'u', kind: 'usage', amountMinor: minor }])] });
    // 15.00 is the price of the 150 recorded. Before: 5.00 unbilled and 5.00 over-charged, both confirmed.
    expect(found(charged(1500))).toEqual([['a', 'investigate', 'count_disagrees', null]]);
    expect(found(charged(1000))).toEqual([['a', 'confirmed', 'provider_shortfall', 500]]);
    // 13.00 is the price of neither: 2.00 is owed, and how many units were billed is not known.
    expect(confirmed(charged(1300))).toEqual([0, 0]);
    expect(charged(1300).discrepancies.reduce((s, d) => s + (d.impact.amountMinor ?? 0), 0)).toBe(200);
    // 18.00 is above both: 3.00 more than the records.
    expect(found(charged(1800))).toContainEqual(['a', 'confirmed', 'usage_price', -300]);
  });
  it('every customer counted in another unit, and invoiced on the records: the invoices are right', () => {
    const customers = ['a', 'b', 'c', 'd'];
    const rows = ledger(...customers.map((c, i) => `e${c},${c},${(i + 1) * 1000},${T}`));
    const at = (count: number, bill: (i: number) => number) => run(flat, rows, null, {
      providerTotals: Object.fromEntries(customers.map((c, i) => [c, String((i + 1) * 1000 * count)])),
      invoices: customers.map((c, i) => invoice([usageLine(String(bill(i)), bill(i) * 10)], { id: `in_${c}`, customer: c, status: 'paid' })),
    });
    // Counted in thousands. Before: one over-billing finding a customer, confirmed, for almost the whole invoice.
    expect(confirmed(at(0.001, (i) => (i + 1) * 1000))).toEqual([0, 0]);
    // Invoiced on the count, at twice the records: the records are in another unit. One invoice is 10 short of its count,
    // and by the records it bills twice what it should: the 1.00 is not certain.
    const r = at(2, (i) => (i + 1) * 2000 - (i === 0 ? 10 : 0));
    expect(confirmed(r)).toEqual([0, 0]);
    expect(found(r)).toContainEqual(['a', 'potential', 'invoice_quantity', 100]);
    expect(r.discrepancies.find((d) => d.cause === 'invoice_quantity')!.notKnown).toEqual(['whole']);
  });
  it('whatever the three are, what is confirmed stays inside the difference between the records and the invoice', () => {
    let seed = startAt(7);
    const r = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const pick = (xs: number[]) => xs[Math.floor(r() * xs.length)]!;
    const tiers: Model = { currency: 'usd', includedUnits: '20', usage: { type: 'graduated', tiers: [{ upTo: '90', unitPrice: '0.30' }, { upTo: 'inf', unitPrice: '0.10' }] } };
    const priceOf = (model: Model, q: number) => (model === flat ? q * 10 : Math.min(Math.max(q - 20, 0), 90) * 30 + Math.max(q - 110, 0) * 10);
    let opposed = 0;
    for (let n = 0; n < cases(600); n++) {
      const model = n % 2 ? flat : tiers;
      const recorded = pick([40, 100, 130]);
      const counted = Math.max(0, recorded + pick([-60, -30, 0, 0, 30, 60]));
      const billed = Math.max(0, pick([recorded, counted, counted + 25, counted - 25, recorded + 10]));
      const first = recorded / 2;
      const rows = ledger(`e1,a,${first},${T}`, `e2,a,${first},${T}`);
      // Half of the runs have a send log that agrees with the count where one event can explain it.
      const sent = n % 4 < 2 ? null : counted === recorded ? [rec('e1', String(first)), rec('e2', String(first))]
        : counted < recorded ? [rec('e1', String(first)), rec('e2', String(Math.max(1, first - (recorded - counted))))]
          : [rec('e1', String(first)), rec('e2', String(first)), rec('e2', String(first), T, AFTER_WINDOW)];
      const report = run(model, rows, sent, { providerTotals: { a: String(counted) }, invoices: [invoice([usageLine(String(billed), priceOf(model, billed))], { status: 'paid' })] });
      const owed = priceOf(model, recorded) - priceOf(model, billed);
      const [under, overBilled] = confirmed(report);
      const where = `${recorded}/${counted}/${billed} ${sent ? 'with' : 'without'} a send log`;
      expect(under, where).toBeLessThanOrEqual(Math.max(0, owed));
      expect(overBilled, where).toBeLessThanOrEqual(Math.max(0, -owed));
      if ((recorded - counted) * (counted - billed) < 0) opposed++;
    }
    expect(opposed).toBeGreaterThan(100);
  });
});

describe('25. a duplicate invoice in another currency is named, and never priced in the run\'s', () => {
  const usage = ledger(`e,a,100,${T}`);
  const pair = (currency: string, minor: number, over: Partial<NormalizedInvoice> = {}) => ['in_1', 'in_2'].map((id) => invoice([usageLine('100', minor)], { id, currency, subscription: 'sub', status: 'paid', ...over }));
  const at = (invoices: NormalizedInvoice[]) => run(flat, usage, null, { providerTotals: { a: '100' }, invoices });
  const duplicate = (r: AssuranceReport) => r.discrepancies.find((d) => d.cause === 'duplicate_invoice')!;

  it('10,000 yen twice, in a run in dollars (before: 100.00 potential over-billing, "100.00 JPY")', () => {
    const r = at(pair('jpy', 10000));
    expect(duplicate(r)).toMatchObject({ confidence: 'potential', impact: { amountMinor: null, amount: null, direction: 'unknown' }, actual: '10000 JPY' });
    expect(duplicate(r).title).toContain('the same lines for the same period, 10000 JPY');
    expect(duplicate(r).impact.method).toContain('Not priced: different currencies');
    expect(duplicate(r).recovery.text).not.toContain('the amount');
    expect(r.summary.potentialOverBilledMinor).toBe(0);
    expect(JSON.stringify(r)).not.toContain('100.00 JPY');
  });
  it('euros have the run\'s decimals and are still not dollars; a currency with three is written with three', () => {
    expect(duplicate(at(pair('eur', 1000)))).toMatchObject({ impact: { amountMinor: null }, actual: '10.00 EUR' });
    expect(duplicate(at(pair('kwd', 10000)))).toMatchObject({ impact: { amountMinor: null }, actual: '10.000 KWD' });
  });
  it('in the run\'s currency it is priced, as before', () => {
    expect(duplicate(at(pair('usd', 1000)))).toMatchObject({ confidence: 'potential', impact: { amountMinor: -1000, amount: '-10.00' }, actual: '1000' });
  });
});

describe('26. one identifier, several customers: each event sent again gets an identifier of its own', () => {
  const NOW = '2026-01-10T18:00:00Z';
  const usage = ledger(`1,a,5,${T}`, `1,b,5,${T}`, `1,c,5,${T}`);
  const later = (minutes: number) => `2026-01-10T12:${minutes}:00Z`;
  const options = (provider: string) => ({ provider, eventName: 'api', usage, quantityProperty: 'value', now: Date.parse(NOW) });
  const identifiers = (lines: { line: string }[]) => lines.map(({ line }) => /"(?:identifier|transaction_id|idempotency_key|external_id|id)":"([^"]+)"/.exec(line)![1]);

  it('b\'s was counted, a\'s and c\'s dropped: neither goes out under the identifier the provider has used, nor under one name', () => {
    // Before: both under 1, which the provider drops again. 5.00 each was believed recovered.
    const sent = [rec('1', '5', T, T, 'b'), rec('1', '5', T, later(10), 'a'), rec('1', '5', T, later(20), 'c')];
    for (const provider of ['stripe', 'metronome', 'polar', 'openmeter']) {
      const r = run(flat, usage, sent, { detectedAt: NOW, providerTotals: { a: '0', b: '5', c: '0' }, rules: { ...rules, provider } });
      expect(found(r), provider).toEqual([['a', 'confirmed', 'shared_identifier', 50], ['c', 'confirmed', 'shared_identifier', 50]]);
      for (const d of r.discrepancies) expect([d.recovery.action, d.recovery.identifier], provider).toEqual(['resend', undefined]);
      const pack = buildCorrections(r, options(provider));
      expect(identifiers(pack.resend), provider).toEqual(['1:corrected:a', '1:corrected:c']);
    }
  });
  it('by the meter model, after the events already sent, both lines are counted', () => {
    const r = run(flat, usage, [rec('1', '5', T, T, 'b'), rec('1', '5', T, later(10), 'a'), rec('1', '5', T, later(20), 'c')], { detectedAt: NOW, providerTotals: { a: '0', b: '5', c: '0' } });
    const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe' }, plans: { std: flat } });
    const first = { provider: 'stripe', sentAt: T, body: { event_name: 'api', identifier: '1', timestamp: String(Date.parse(T) / 1000), payload: { stripe_customer_id: 'b', value: '5' } } };
    const again = buildCorrections(r, options('stripe')).resend.map(({ line }) => JSON.stringify({ ...(JSON.parse(line) as object), sentAt: NOW }));
    expect(checkRecordedEvents(file, parseRecording([JSON.stringify(first), ...again].join('\n'), 'r.jsonl'), { period }).notCounted.filter((n) => n.status !== 'counted')).toEqual([]);
  });
  it('none was sent at all: the file sends each under its own', () => {
    const r = run(flat, usage, [], { detectedAt: NOW, providerTotals: { a: '0', b: '0', c: '0' } });
    expect(identifiers(buildCorrections(r, options('stripe')).resend).sort()).toEqual(['1:corrected:a', '1:corrected:b', '1:corrected:c']);
  });
  it('an identifier one customer uses is kept, and one that would be too long is left to a person', () => {
    const own = ledger(`e1,a,5,${T}`);
    const r = run(flat, own, [], { detectedAt: NOW, providerTotals: { a: '0' } });
    expect(identifiers(buildCorrections(r, { ...options('stripe'), usage: own }).resend)).toEqual(['e1']);
    const pack = buildCorrections(run(flat, usage, [rec('1', '5', T, T, 'b'), rec('1', '5', T, later(10), 'a')], { detectedAt: NOW, providerTotals: { a: '0', b: '5', c: '5' } }), { ...options('stripe'), maxIdLength: 8 });
    expect(pack.resend).toEqual([]);
    expect(pack.manual[0]!.why).toContain('other customers\' events share identifier 1, so it needs a new identifier of at most 8 characters');
  });
});

describe('27. one finding for each send counted, each with its own ID', () => {
  const twice = [rec('f1', '10'), rec('f1', '10', T, AFTER_WINDOW)];
  const ids = (r: AssuranceReport) => new Set(r.discrepancies.map((d) => d.id)).size;

  it('an event marked not billable, counted twice: two findings of 1.00, and their identifier is f1', () => {
    // Before: one ID for both. The summary said 2.00, the exposure 1.00, and the hub refused the report.
    const usage = ledger(`x,a,5,${T}`).concat(parseLedger(`id,customer,quantity,timestamp,billable\nf1,a,10,${T},false`, 'ledger.csv'));
    const r = run(flat, usage, [...twice, rec('x', '5')], { providerTotals: { a: '25' }, invoices: charged(flat, { a: '25' }) });
    expect(found(r)).toEqual([['a', 'confirmed', 'billed_non_billable', -100], ['a', 'confirmed', 'billed_non_billable', -100]]);
    expect(ids(r)).toBe(2);
    expect(confirmed(r)).toEqual([0, 200]);
    expect(exposureFromReport(r, new Date('2026-02-03T00:00:00Z')).confirmed.overMinor).toBe(200);
    // The first keeps the ID it has when it is the only one.
    expect(r.discrepancies.map((d) => d.id)).toContain(run(flat, usage, [twice[0]!, rec('x', '5')], { providerTotals: { a: '15' } }).discrepancies[0]!.id);
  });
  it('an event the ledger does not know, counted twice, and a retry under a new identifier counted twice', () => {
    const usage = ledger(`x,a,5,${T}`);
    const unknown = run(flat, usage, [rec('x', '5'), rec('u', '3', T3), rec('u', '3', T3, '2026-01-14T00:00:00Z')]);
    expect([unknown.discrepancies.map((d) => d.cause), ids(unknown)]).toEqual([['not_in_ledger', 'not_in_ledger'], 2]);
    const retried = run(flat, usage, [rec('x', '5'), rec('x-2', '5'), rec('x-2', '5', T, AFTER_WINDOW)]);
    expect([retried.discrepancies.map((d) => d.cause), ids(retried)]).toEqual([['retry_new_identifier', 'retry_new_identifier'], 2]);
  });
  it('whatever is recorded and sent, no two findings of a report have one ID', () => {
    let seed = startAt(11);
    const pick = <X>(xs: X[]): X => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return xs[Math.floor((seed / 0x7fffffff) * xs.length)]!; };
    const times = [T, '2026-01-10T12:30:00Z', AFTER_WINDOW, T3, '2026-01-20T00:00:00Z'];
    let most = 0;
    for (let n = 0; n < cases(1500); n++) {
      const rows = Array.from({ length: 4 }, () => `${pick(['x', 'y', 'z'])},${pick(['a', 'b'])},${pick(['5', '7'])},${pick(times)},${pick(['true', 'true', 'false'])}`);
      const usage = parseLedger(['id,customer,quantity,timestamp,billable', ...rows].join('\n'), 'ledger.csv');
      const sent = Array.from({ length: 6 }, () => { const at = pick(times); return rec(pick(['x', 'y', 'z', 'u']), pick(['5', '7']), at, pick(times.filter((t) => t >= at)), pick(['a', 'b'])); }).sort((p, q) => p.receivedAt!.localeCompare(q.receivedAt!));
      const r = run(flat, usage, sent, pick([{}, { providerTotals: { a: pick(['0', '10', '24']), b: pick(['0', '7', '12']) } }]));
      expect(ids(r), JSON.stringify({ rows, sent })).toBe(r.discrepancies.length);
      most = Math.max(most, r.discrepancies.length);
    }
    expect(most).toBeGreaterThan(4);
  });
});

describe('28. units given back are read by their size, in their own direction', () => {
  // A refund or a correction is a row with a negative quantity: the ledger subtracts it, and so do the providers.
  // (2026-12-16 review: the tests for used units, asked about these, said the opposite of what the count shows.)
  const usage = ledger(`e1,a,100,${T}`, `r1,a,-10,${T3}`);
  const later = rec('z', '0', '2026-01-20T00:00:00Z'); // the log goes on after the refund
  it.each([['inside the log\'s time', [rec('e1', '100'), later]], ['after the log\'s end', [rec('e1', '100')]]])('a refund the log lacks (%s), and the count and the invoice hold: nothing (before: 1.00 confirmed under-billed)', (_n, sent) => {
    const r = run(flat, usage, sent, { providerTotals: { a: '90' }, invoices: [invoice([usageLine('90', 900)])] });
    expect(r.discrepancies.filter((d) => d.impact.amountMinor !== 0)).toEqual([]);
    expect(r.warnings.join()).toContain('not in the send log');
  });
  it('a refund that never arrived: confirmed over-billed by it, and by nothing else', () => {
    const r = run(flat, usage, [rec('e1', '100'), later], { providerTotals: { a: '100' }, invoices: [invoice([usageLine('100', 1000)])] });
    expect(confirmed(r)).toEqual([0, 100]);
    expect(found(r).filter((x) => x[3] !== 0)).toEqual([['a', 'confirmed', 'never_sent', -100]]);
    expect(r.discrepancies[0]!.evidence.map((e) => e.detail).join()).toContain('10 above the ledger');
  });
  it('a refund the count holds in part: not confirmed, and no shortfall beside it (before: 0.60 confirmed under-billed)', () => {
    const r = run(flat, usage, [rec('e1', '100'), later], { providerTotals: { a: '94' }, invoices: [invoice([usageLine('94', 940)])] });
    expect(confirmed(r)).toEqual([0, 0]);
    expect(r.discrepancies.filter((d) => d.impact.direction === 'under_billed')).toEqual([]);
  });

  const L = '2026-01-31T23:00:00Z'; // in the period, received two hours after its end
  const onTime = rec('e1', '100');
  it('a late refund the invoice holds: nothing (before: 1.00 confirmed each way)', () => {
    const r = run(flat, ledger(`e1,a,100,${T}`, `r1,a,-10,${L}`), [onTime, rec('r1', '-10', L, LATE)], { providerTotals: { a: '90' }, invoices: [invoice([usageLine('90', 900)])] });
    expect(r.discrepancies).toEqual([]);
    expect(r.warnings.join()).toContain('arrived after the invoice was closed, and the invoice bills it');
  });
  it('a late refund the invoice lacks: 1.00 confirmed over-billed, once', () => {
    const r = run(flat, ledger(`e1,a,100,${T}`, `r1,a,-10,${L}`), [onTime, rec('r1', '-10', L, LATE)], { providerTotals: { a: '90' }, invoices: [invoice([usageLine('100', 1000)])] });
    expect(found(r)).toEqual([['a', 'confirmed', 'late_not_invoiced', -100]]);
  });
  it('late usage and a late refund of the same size, both on the invoice: nothing (before: both confirmed)', () => {
    const r = run(flat, ledger(`e1,a,100,${T}`, `p1,a,10,${L}`, `r1,a,-10,${L}`), [onTime, rec('p1', '10', L, LATE), rec('r1', '-10', L, LATE)], { providerTotals: { a: '100' }, invoices: [invoice([usageLine('100', 1000)])] });
    expect(r.discrepancies).toEqual([]);
  });
});

describe('29. the ninth review (2026-12-16)', () => {
  const minimum = (amountMinor: number, span = period): NormalizedInvoice['lines'][number] => ({ id: 'm', kind: 'minimum', amountMinor, period: span });
  const quarter = { start: '2026-01-01T00:00:00Z', end: '2026-04-01T00:00:00Z' };
  const floor: Model = { ...flat, minimumCharge: '100' };

  it.each([['the line says so', quarter, period], ['the invoice does', undefined, quarter]])('a minimum billed for a quarter is not held against one month of it: %s (before: 200.00 confirmed over-billed)', (_n, span, of) => {
    // 500 units at 0.10 are 50.00. Three minimums of 100.00 less that are 250.00; one month's would be 50.00.
    const r = run(floor, ledger(`e1,a,500,${T}`), null, { providerTotals: { a: '500' }, invoices: [invoice([usageLine('500', 5000), { ...minimum(25000), ...(span ? { period: span } : { period: undefined }) } as never], { period: of })] });
    expect(confirmed(r)).toEqual([0, 0]);
    expect(r.discrepancies.filter((d) => d.cause === 'minimum').map((d) => d.confidence)).toEqual(['investigate']);
    // For the month itself, the same top-up is a wrong one.
    const month = run(floor, ledger(`e1,a,500,${T}`), null, { providerTotals: { a: '500' }, invoices: [invoice([usageLine('500', 5000), minimum(25000)])] });
    expect(confirmed(month)).toEqual([0, 20000]);
  });

  it('a duplicate on an invoice that is final already is credited, not cancelled, and is not counted as fixable', () => {
    const events = [rec('e1', '100', '2026-01-20T10:00:00Z'), rec('e1-retry', '100', '2026-01-20T10:00:00Z')];
    const at = (status: string) => run(flat, ledger('e1,a,100,2026-01-20T10:00:00Z'), events, { providerTotals: { a: '200' }, detectedAt: '2026-01-20T18:00:00Z', invoices: [invoice([usageLine('200', 2000)], { status })] });
    const [final, draft] = [at('paid'), at('draft')];
    expect(final.discrepancies.map((d) => [d.cause, d.recovery?.action])).toEqual([['retry_new_identifier', 'credit']]);
    expect(draft.discrepancies.map((d) => [d.cause, d.recovery?.action])).toEqual([['retry_new_identifier', 'cancel']]);
    const fixable = (r: AssuranceReport) => closeWindow(r, { rules, now: new Date('2026-01-20T18:00:00Z') }).fixable.length;
    expect([fixable(final), fixable(draft)]).toEqual([0, 1]);
    // Also where the advice was written before the invoice was final.
    expect(fixable({ ...draft, customers: final.customers })).toBe(0);
  });

  it('a total under a millionth of a unit is a number like any other (before: the run stopped)', () => {
    const r = run(flat, ledger(`e1,a,0.00000005,${T}`, `e2,b,100,${T}`), null, { providerTotals: { a: '0.00000005', b: '90' } });
    expect(r.customers.map((c) => [c.customer, c.ledgerUsage, c.expectedChargeMinor])).toEqual([['a', '0.00000005', 0], ['b', '100', 1000]]);
    expect(found(r).map((x) => x[0])).toEqual(['b']);
  });

  it('the audit adds up units as exactly as the engine does (before: a right report failed its own check)', () => {
    const r = run(flat, ledger(`e1,a,1234567.12345678901234,${T}`, `e2,b,1,${T}`), null, { providerTotals: { a: '1234567.12345678901234', b: '1' } });
    expect(buildAudit(r, { version: '0', inputs: [], parameters: {} }).ties.filter((t) => !t.ok)).toEqual([]);
  });
});
