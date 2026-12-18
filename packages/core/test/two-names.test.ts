/**
 * What is only a difference in how the two sides write things down is never confirmed as money: one customer under two
 * IDs, one quantity in two units, one event exported twice with no ID to show it.
 */
import { describe, expect, it } from 'vitest';
import { parseLedger, type AssuranceInput, type NormalizedInvoice, type SubmittedEvent } from '../src/index.js';
import { charged, reconcileRevenue } from './known.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T00:00:00Z';
const ledger = (...rows: string[]) => parseLedger(['id,customer,quantity,timestamp', ...rows].join('\n'), 'ledger.csv');
const rec = (id: string, customer: string, quantity: string, over: Partial<SubmittedEvent> = {}): SubmittedEvent => ({ id, customer, quantity, timestamp: T, status: 'counted', ...over });
const model = { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } };
const run = (usage: AssuranceInput['usage'], submitted: SubmittedEvent[] | undefined, over: Partial<AssuranceInput> = {}) => {
  const r = reconcileRevenue({
    period: JAN, plan: { name: 'pro', model }, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z',
    usage, ...(submitted ? { submitted, submittedSource: 'sent.jsonl' } : {}), ...over,
  });
  return { r, found: r.discrepancies.map((d) => [d.customer, d.confidence, d.cause, d.impact.amountMinor]).sort() };
};
const firm = (x: ReturnType<typeof run>) => x.found.filter(([, confidence]) => confidence !== 'investigate');

describe('the send log names the customers by IDs the records do not have', () => {
  const usage = ledger(`e1,acct_1,100,${T}`, `e2,acct_2,200,${T}`, `e3,acct_3,300,${T}`);
  const sent = [rec('e1', 'cus_1', '100'), rec('e2', 'cus_2', '200'), rec('e3', 'cus_3', '300')];
  const notMapped = ['acct_1', 'acct_2', 'acct_3'].map((c) => [c, 'investigate', 'other_customer_id', null]);

  it('one finding each, to investigate, with no amount (before: every event confirmed both ways)', () => {
    const x = run(usage, sent);
    expect(x.found).toEqual(notMapped);
    expect(x.r.discrepancies[0]!.title).toContain('cus_');
    expect(x.r.summary).toMatchObject({ confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0 });
    expect(x.r.partlyChecked).toEqual(['acct_1', 'acct_2', 'acct_3']);
  });
  it.each([
    ['the provider counts under its own IDs', { providerTotals: { cus_1: '100', cus_2: '200', cus_3: '300' } }],
    ['a count that is short', { providerTotals: { cus_1: '100', cus_2: '150', cus_3: '300' } }],
  ] as const)('%s: still nothing confirmed or potential for them', (_name, over) => {
    const x = run(usage, sent, over);
    expect(firm(x)).toEqual([]);
    expect(x.found).toEqual(expect.arrayContaining(notMapped));
  });
  it('invoices under the provider\'s IDs: no missing invoice is claimed either', () => {
    const bill = (customer: string, quantity: string): NormalizedInvoice => ({ id: `in_${customer}`, customer, currency: 'usd', period: JAN, totalMinor: Number(quantity) * 10, source: 'x', lines: [{ id: 'l', kind: 'usage', quantity, amountMinor: Number(quantity) * 10 }] });
    const x = run(usage, sent, { invoices: [bill('cus_1', '100'), bill('cus_2', '200'), bill('cus_3', '300')] });
    expect(x.found.filter(([c]) => String(c).startsWith('acct'))).toEqual(notMapped);
    expect(x.r.summary.confirmedOverBilledMinor).toBe(0);
  });
  it('the count is under the records\' IDs and agrees: only the send log names them otherwise, and nothing is lost', () => {
    expect(firm(run(usage, sent, { providerTotals: { acct_1: '100', acct_2: '200', acct_3: '300' } }))).toEqual([]);
  });
  it('the same, and the count is short: the shortfall is one, of the totals', () => {
    const x = run(usage, sent, { providerTotals: { acct_1: '100', acct_2: '170', acct_3: '300' } });
    expect(x.found).toEqual([['acct_2', 'confirmed', 'provider_shortfall', 300]]);
    expect(x.r.warnings.join()).toContain('The send log names 3 customers by an ID your records do not have');
  });
  it('invoices under the records\' IDs say the same as a count', () => {
    const bill = (customer: string, quantity: string): NormalizedInvoice => ({ id: `in_${customer}`, customer, currency: 'usd', period: JAN, totalMinor: Number(quantity) * 10, source: 'x', lines: [{ id: 'l', kind: 'usage', quantity, amountMinor: Number(quantity) * 10 }] });
    expect(firm(run(usage, sent, { invoices: [bill('acct_1', '100'), bill('acct_2', '200'), bill('acct_3', '300')] }))).toEqual([]);
  });
  it('the count for the records\' own ID lacks the event: it went to somebody else', () => {
    const x = run(ledger(`e1,a,100,${T}`, `e2,a,33,${T}`), [rec('e1', 'x', '100')], { providerTotals: { a: '33', x: '100' } });
    expect(x.found).toContainEqual(['a', 'confirmed', 'wrong_customer', 1000]);
  });
  it('an event that was never sent, where the count is under the other ID: the count does not show it lost', () => {
    const x = run(ledger(`e1,acct_1,100,${T}`, `e2,acct_1,50,${T}`), [rec('e1', 'cus_1', '100')], { providerTotals: { cus_1: '150' } });
    expect(firm(x).filter(([c]) => c === 'acct_1')).toEqual([['acct_1', 'potential', 'never_sent', 500]]);
    expect(x.r.discrepancies.find((d) => d.cause === 'never_sent')!.evidence.map((e) => e.detail).join()).toContain('the provider\'s count for acct_1 may be under another ID (cus_1)');
  });
  it('with another value sent, still the same customer under another name', () => {
    expect(firm(run(ledger(`e1,acct_1,100,${T}`), [rec('e1', 'cus_1', '900')]))).toEqual([]);
  });
  it('a customer map was applied: two IDs are two customers, and the event was billed to the wrong one', () => {
    expect(run(ledger(`e1,a,100,${T}`), [rec('e1', 'cus_9', '100')], { customersMapped: true, invoices: charged(model, { a: '0', cus_9: '100' }) }).found).toEqual([['a', 'confirmed', 'wrong_customer', 1000], ['cus_9', 'confirmed', 'wrong_customer', -1000]]);
  });
  it.each([
    ['the records know the other customer', ledger(`e1,a,100,${T}`, `e2,b,50,${T}`), [rec('e1', 'b', '100'), rec('e2', 'b', '50')], 'b', { a: '0', b: '150' }],
    ['the send log names the owner elsewhere', ledger(`e1,a,100,${T}`, `e2,a,50,${T}`), [rec('e1', 'x', '100'), rec('e2', 'a', '50')], 'x', { a: '50', x: '100' }],
  ] as const)('%s: one event for the wrong customer is confirmed as before, and their side of it once an invoice shows the charge', (_name, rows, log, to, billed) => {
    expect(run([...rows], [...log]).found).toEqual([['a', 'confirmed', 'wrong_customer', 1000], [to, 'potential', 'wrong_customer', -1000]]);
    expect(run([...rows], [...log], { invoices: charged(model, billed) }).found).toEqual([['a', 'confirmed', 'wrong_customer', 1000], [to, 'confirmed', 'wrong_customer', -1000]]);
  });
});

describe('one or two customers whose count may be in another unit', () => {
  const only = (recorded: string, counted: string) => run(ledger(`e1,a,${recorded},${T}`), undefined, { providerTotals: { a: counted } });

  it.each([
    ['tokens against thousands', '60000', '60'], ['seconds against minutes', '60000', '1000'], ['rounded up to thousands', '60500', '61'], ['half', '1000', '500'], ['seconds against minutes, with an event of 600 seconds lost', '60000', '990'],
  ])('%s: potential, and the evidence says why (before: confirmed)', (_name, recorded, counted) => {
    const x = only(recorded, counted);
    expect(x.found.map(([, confidence, cause]) => [confidence, cause])).toEqual([['potential', 'provider_shortfall']]);
    expect(x.r.discrepancies[0]!.evidence.map((e) => e.detail).join()).toMatch(/potential, not confirmed: a was counted at .* times what your records hold/);
  });
  it('two customers at one ratio, whole or not', () => {
    for (const [a, b] of [['100', '200'], ['250', '500']]) {
      const x = run(ledger(`e1,a,6000,${T}`, `e2,b,12000,${T}`), undefined, { providerTotals: { a: a!, b: b! } });
      expect(x.r.summary.confirmedUnderBilledMinor).toBe(0);
      expect(x.r.discrepancies.length).toBeGreaterThan(0);
    }
    const odd = run(ledger(`e1,a,1000,${T}`, `e2,b,2000,${T}`), undefined, { providerTotals: { a: '730', b: '1460' } });
    expect(odd.found.map(([, confidence]) => confidence)).toEqual(['potential', 'potential']);
    expect(odd.r.discrepancies[0]!.evidence.map((e) => e.detail).join()).toContain('none of the 2 customers compared was counted at what your records hold, and both were counted at 0.73 times');
  });
  it('two at one ratio and a third who lost usage as well: nothing is confirmed for any of them', () => {
    const x = run(ledger(`e1,a,100,${T}`, `e2,b,200,${T}`, `e3,c,300,${T}`), undefined, { providerTotals: { a: '200', b: '400', c: '240' } });
    expect(x.found).toContainEqual(['c', 'potential', 'provider_shortfall', 600]);
    expect(x.r.discrepancies.find((d) => d.customer === 'c')!.evidence.map((e) => e.detail).join()).toContain('none of the 3 customers compared was counted at what your records hold, and 2 were counted at 2 times');
    // The same of two, with no ratio between them.
    expect(run(ledger(`e1,a,100,${T}`, `e2,c,300,${T}`), undefined, { providerTotals: { a: '200', c: '240' } }).found).toContainEqual(['c', 'potential', 'provider_shortfall', 600]);
    // One whose totals agree shows that the two sides count the same thing.
    const four = run(ledger(`e1,a,100,${T}`, `e2,b,200,${T}`, `e3,c,300,${T}`, `e4,d,50,${T}`), undefined, { providerTotals: { a: '200', b: '400', c: '240', d: '50' } });
    expect(four.found).toContainEqual(['c', 'confirmed', 'provider_shortfall', 600]);
  });
  it('a difference that an event explains in full is no unit: it stays confirmed', () => {
    const x = run(ledger(`e1,a,1,${T}`, `e2,a,600,${T}`), [rec('e1', 'a', '1')], { providerTotals: { a: '1' } });
    expect(x.found).toEqual([['a', 'confirmed', 'never_sent', 6000]]);
  });
  it('a shortfall that no unit explains is confirmed, and so is a whole fraction beside a customer who agrees', () => {
    expect(only('1000', '730').found).toEqual([['a', 'confirmed', 'provider_shortfall', 2700]]);
    const beside = run(ledger(`e1,a,1000,${T}`, `e2,b,70,${T}`), undefined, { providerTotals: { a: '500', b: '70' } });
    expect(beside.found).toEqual([['a', 'confirmed', 'provider_shortfall', 5000]]);
  });
});

describe('what the send log says of one event, where most customers share a ratio', () => {
  it('counted at twice the records: an event the log lacks is to investigate, with no amount and the ratio named', () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    const usage = ledger(...names.flatMap((c) => Array.from({ length: 10 }, (_, i) => `${c}${i},${c},10,${T}`)));
    const log = names.flatMap((c) => Array.from({ length: 10 }, (_, i) => rec(`${c}${i}`, c, '10'))).filter((e) => e.id !== 'a1');
    const x = run(usage, log, { providerTotals: Object.fromEntries(names.map((c) => [c, '200'])) });
    expect(firm(x)).toEqual([]);
    expect(x.r.summary).toMatchObject({ confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0 });
    const lost = x.r.discrepancies.find((d) => d.cause === 'never_sent')!;
    expect([lost.customer, lost.confidence, lost.impact.amountMinor]).toEqual(['a', 'investigate', null]);
    expect(lost.evidence.map((e) => e.detail).join()).toMatch(/5 of the 5 customers compared were counted at 2 times|4 of the 5 customers compared were counted at 2 times/);
  });
  it('seconds sent and minutes counted: the event of 600 seconds is not 600 units owed', () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    const usage = ledger(...names.flatMap((c) => Array.from({ length: 10 }, (_, i) => `${c}${i},${c},600,${T}`)));
    const log = names.flatMap((c) => Array.from({ length: 10 }, (_, i) => rec(`${c}${i}`, c, '600'))).filter((e) => e.id !== 'a1');
    const x = run(usage, log, { providerTotals: { a: '90', b: '100', c: '100', d: '100', e: '100' } });
    expect(firm(x)).toEqual([]);
    expect(x.r.discrepancies.map((d) => d.customer)).toContain('a');
  });
  it('every event sent at a thousandth of what was recorded: no event is a confirmed loss', () => {
    const usage = ledger(...['1', '2', '3', '4', '5', '6'].map((i) => `e${i},a,${i}000,${T}`));
    const log = ['1', '2', '3', '4', '5', '6'].map((i) => rec(`e${i}`, 'a', i));
    expect(firm(run(usage, log))).toEqual([]);
    expect(run(usage.slice(0, 1), log.slice(0, 1)).found.every(([, confidence]) => confidence !== 'confirmed')).toBe(true);
  });
  it('one event of 90 seconds sent as 2 minutes: a unit, rounded', () => {
    expect(run(ledger(`e1,a,90,${T}`), [rec('e1', 'a', '2')]).found).toEqual([['a', 'potential', 'wrong_quantity', 880]]);
    expect(run(ledger(`e1,a,90,${T}`), [rec('e1', 'a', '80')]).found).toEqual([['a', 'confirmed', 'wrong_quantity', 100]]);
  });
  it('nearly every event sent in another unit: one the log lacks is not priced, but for a customer whose events were sent as recorded', () => {
    const usage = ledger(...Array.from({ length: 30 }, (_, i) => `e${i},a,${(i + 1) * 60},${T}`), `c0,c,5,${T}`, `c1,c,70,${T}`);
    const log = [...Array.from({ length: 29 }, (_, i) => rec(`e${i}`, 'a', String(i + 1))), rec('c0', 'c', '5')];
    const x = run(usage, log);
    const lost = x.found.filter(([, , cause]) => cause === 'never_sent');
    expect(lost).toEqual([['a', 'investigate', 'never_sent', null], ['c', 'confirmed', 'never_sent', 700]]);
  });
});

describe('rows that repeat another, with no ID', () => {
  const rows = (...xs: string[]) => parseLedger(['customer,quantity,timestamp', ...xs].join('\n'), 'ledger.csv');
  const twice = [`a,10,${T}`, `a,10,${T}`];
  it('an export doubled by a join: potential, never confirmed', () => {
    const x = run(rows(`a,7,2026-01-03T00:00:00Z`, ...twice), undefined, { providerTotals: { a: '17' } });
    expect(x.found).toEqual([['a', 'potential', 'ledger_duplicate', 100]]);
    expect(x.r.warnings.join()).toContain('1 ledger row repeats another row exactly');
  });
  it('five more units that really are missing: only those are confirmed', () => {
    const x = run(rows(`a,7,2026-01-03T00:00:00Z`, `a,5,2026-01-04T00:00:00Z`, ...twice), undefined, { providerTotals: { a: '17' } });
    expect(x.found).toEqual([['a', 'confirmed', 'provider_shortfall', 50], ['a', 'potential', 'ledger_duplicate', 100]]);
  });
  it('rows that cannot be told apart from others are no repeats: with no time either, or a line that stands for many', () => {
    const repeats = (usage: AssuranceInput['usage']) => run(usage, undefined, { providerTotals: { a: '20' } }).r.warnings.filter((w) => w.includes('another row exactly'));
    expect(repeats(parseLedger('customer,quantity\na,10\na,10\n', 'ledger.csv'))).toEqual([]);
    expect(repeats([1, 2].map(() => ({ customer: 'a', quantity: '10', timestamp: T, count: 4 })))).toEqual([]);
    expect(repeats([1, 2].map(() => ({ customer: 'a', quantity: '10', timestamp: T })))).toHaveLength(1);
  });
  it('beside events that are compared one by one, the rows with no ID are still held', () => {
    const mixed = parseLedger(['id,customer,quantity,timestamp', `e1,a,7,${T}`, `,a,10,${T}`, `,a,10,${T}`].join('\n'), 'ledger.csv');
    const x = run(mixed, [rec('e1', 'a', '7')], { providerTotals: { a: '17' } });
    expect(x.r.summary.confirmedUnderBilledMinor).toBe(0);
  });
});
