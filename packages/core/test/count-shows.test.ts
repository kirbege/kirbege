/**
 * What is confirmed for a customer never exceeds the difference between their records and what was billed. The send log
 * can hold several faults at once, and a count (or an invoice) that shows none of them, or less than they add up to,
 * proves none of them on its own. Each case is worked by hand: 0.10 a unit, January.
 */
import { describe, expect, it } from 'vitest';
import { again, cases, startAt } from '../../../vitest.generated.js';
import { parseLedger, parseTestFile, submittedFromRecording, type AssuranceInput, type AssuranceReport, type NormalizedInvoice, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
const T2 = '2026-01-12T12:00:00Z';
const AFTER_WINDOW = '2026-01-11T13:00:00Z'; // 25 hours later: past the 24-hour duplicate window
const END_OF_LOG = '2026-01-20T12:00:00Z';
const flat = { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } };
const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe', lateArrivalGraceSeconds: 3600 }, plans: { std: flat } });
const rec = (id: string, quantity: number, timestamp = T, receivedAt = timestamp, customer = 'a'): RecordedEvent => ({ id, customer, eventName: 'api', quantity: String(quantity), timestamp, receivedAt });
const ledger = (...rows: string[]) => parseLedger(['id,customer,quantity,timestamp', ...rows].join('\n'), 'ledger.csv');
const bill = (units: number): NormalizedInvoice => ({ id: 'in_1', customer: 'a', status: 'paid', period, currency: 'usd', totalMinor: units * 10, source: 'invoices.json', lines: [{ id: 'u', kind: 'usage', quantity: String(units), amountMinor: units * 10 }] });
const run = (usage: AssuranceInput['usage'], sent: RecordedEvent[], over: Partial<AssuranceInput> = {}) => reconcileRevenue({
  period, plan: { name: 'std', model: flat }, aggregation: 'sum', usage, detectedAt: '2026-02-03T00:00:00Z',
  rules: { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' },
  submitted: submittedFromRecording(file, sent, period, 'sent.jsonl'), submittedSource: 'sent.jsonl', ...over,
});
const counted = (units: number, b?: number) => ({ providerTotals: { a: String(units), ...(b === undefined ? {} : { b: String(b) }) } });
const confirmed = (r: AssuranceReport) => [r.summary.confirmedUnderBilledMinor, r.summary.confirmedOverBilledMinor];
const of = (r: AssuranceReport, customer = 'a') => r.discrepancies.filter((d) => d.customer === customer).map((d) => [d.cause, d.confidence, d.impact.amountMinor]);

describe('a wrong quantity beside another fault, under a count that equals the records', () => {
  it('a repeat: 10 sent as 5, and 5 counted twice: 15 used, 15 counted, nothing confirmed', () => {
    // Before: 0.50 confirmed over-billed.
    const r = run(ledger(`e1,a,10,${T}`, `e2,a,5,${T}`), [rec('e1', 5), rec('e2', 5), rec('e2', 5, T, AFTER_WINDOW)], counted(15));
    expect(confirmed(r)).toEqual([0, 0]);
    expect(of(r)).toEqual(expect.arrayContaining([['wrong_quantity', 'potential', 50], ['resent_after_window', 'potential', -50]]));
    expect(r.discrepancies.find((d) => d.cause === 'resent_after_window')!.evidence.map((e) => e.detail).join()).toContain('exactly what the ledger holds');
  });
  it('an event the log lacks: 5 sent as 10, and 5 never sent: 10 used, 10 counted, nothing confirmed', () => {
    // Before: 0.50 confirmed under-billed.
    const r = run(ledger(`e2,a,5,${T}`, `e1,a,5,${T2}`), [rec('e1', 10, T2)], counted(10));
    expect(confirmed(r)).toEqual([0, 0]);
    expect(of(r)).toEqual(expect.arrayContaining([['never_sent', 'potential', 50], ['wrong_quantity', 'potential', -50]]));
  });
  it('an event after the log\'s end', () => {
    const r = run(ledger(`e1,a,5,${T}`, `e2,a,5,${END_OF_LOG}`), [rec('e1', 10)], counted(10));
    expect(confirmed(r)).toEqual([0, 0]);
  });
  it('two events under one identifier, one of them dropped', () => {
    const r = run(ledger(`e1,a,5,${T}`, `x,a,5,${T}`, `x,a,7,${T2}`), [rec('e1', 10), rec('x', 7, T2), rec('x', 5)], counted(17));
    expect(confirmed(r)).toEqual([0, 0]);
  });
  it('another customer\'s event: b was sent 5 of a\'s and lost 5 of their own, and was counted what they used', () => {
    const r = run(ledger(`e1,a,5,${T}`, `e2,b,5,${T}`, `e3,b,5,${T2}`), [rec('e1', 5, T, T, 'b'), rec('e3', 5, T2, T2, 'b')], counted(0, 10));
    expect(of(r, 'b').filter(([, confidence]) => confidence === 'confirmed')).toEqual([]);
    expect(of(r, 'a')).toEqual([['wrong_customer', 'confirmed', 50]]);
  });
});

describe('a count that shows part of them, or all', () => {
  it('a repeat of 5 beside 3 units too few, counted 2 above the records: 0.50 is more than the count shows', () => {
    const r = run(ledger(`e1,a,10,${T}`, `e2,a,5,${T}`), [rec('e1', 7), rec('e2', 5), rec('e2', 5, T, AFTER_WINDOW)], counted(17));
    expect(confirmed(r)).toEqual([0, 0]);
    expect(r.discrepancies.reduce((s, d) => s + d.impact.amountMinor!, 0)).toBe(-20);
  });
  it('faults the same way are confirmed together', () => {
    const r = run(ledger(`e1,a,10,${T}`, `e2,a,5,${T}`), [rec('e1', 7)], counted(7));
    expect(confirmed(r)).toEqual([80, 0]);
    const over = run(ledger(`e1,a,10,${T}`, `e2,a,5,${T}`), [rec('e1', 12), rec('e2', 5), rec('e2', 5, T, AFTER_WINDOW)], { ...counted(22), invoices: [bill(22)] });
    expect(confirmed(over)).toEqual([0, 70]);
  });
});

describe('with an invoice and no count, the invoice is what shows it', () => {
  it('the invoice bills exactly the records: a wrong quantity in the log is not an over-charge', () => {
    const r = run(ledger(`e1,a,5,${T}`), [rec('e1', 10)], { invoices: [bill(5)] });
    expect(confirmed(r)).toEqual([0, 0]);
  });
  it('the invoice bills what was sent: confirmed, once', () => {
    expect(confirmed(run(ledger(`e1,a,5,${T}`), [rec('e1', 10)], { invoices: [bill(10)] }))).toEqual([0, 50]);
    expect(confirmed(run(ledger(`e1,a,10,${T}`), [rec('e1', 5)], { invoices: [bill(5)] }))).toEqual([50, 0]);
  });
});

it('whatever the faults are, what is confirmed stays inside the difference between the records and what was billed', () => {
  let seed = startAt(11);
  const r = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pick = <X>(xs: readonly X[]): X => xs[Math.floor(r() * xs.length)]!;
  const faults = ['none', 'low', 'high', 'repeat', 'unsent', 'after', 'dropped', 'stranger', 'unknown', 'twice', 'free', 'late', 'correction'] as const;
  let mixed = 0;
  let proven = 0;
  for (let n = 0; n < cases(4000); n++) {
    const rows: string[] = [];
    const sent: RecordedEvent[] = [];
    const freebies: AssuranceInput['usage'] = [];
    let used = 0;
    let reached = 0; // what the provider counts if it counted what the log says
    const planted = Array.from({ length: 4 }, () => pick(faults));
    planted.forEach((fault, i) => {
      const q = pick([3, 5, 8]);
      const id = `e${i}`;
      const t = `2026-01-${String(8 + i).padStart(2, '0')}T12:00:00Z`;
      const by = pick([1, 2, 5]);
      const send = (units: number) => { sent.push(rec(id, units, t)); reached += units; };
      if (fault !== 'unknown') { rows.push(`${id},a,${q},${fault === 'after' ? '2026-01-25T12:00:00Z' : t}`); used += q; }
      if (fault === 'none' || fault === 'unknown') send(q);
      if (fault === 'low') send(Math.max(1, q - by));
      if (fault === 'high') send(q + by);
      if (fault === 'repeat') { send(q); sent.push(rec(id, q, t, `2026-01-${String(9 + i).padStart(2, '0')}T13:00:00Z`)); reached += q; }
      if (fault === 'dropped') { send(q); rows.push(`${id},a,${by + 10},${t}`); used += by + 10; }
      if (fault === 'twice') { rows.push(`${id},a,${q},${t}`); used += q; send(q); }
      if (fault === 'free') { send(q); freebies.push({ id: `f${i}`, customer: 'a', quantity: String(by), timestamp: t, billable: false }); sent.push(rec(`f${i}`, by, t)); reached += by; }
      if (fault === 'late') sent.push(rec(id, q, t, '2026-02-01T02:00:00Z'));
      if (fault === 'correction') { send(q); sent.push(rec(`c${i}`, -by, t)); reached -= by; }
      if (fault === 'stranger') { rows.push(`s${i},b,${by},${t}`); send(q); sent.push(rec(`s${i}`, by, t)); reached += by; }
    });
    sent.push(rec('log-end', 0, '2026-01-20T12:00:00Z'));
    rows.push('log-end,a,0,2026-01-20T12:00:00Z');
    // What the log says was counted, the records, or something between and around them.
    const total = Math.max(0, pick([reached, reached, used, used, reached + 2, used - 3, Math.round((reached + used) / 2)]));
    const against = pick(['count', 'invoice', 'both'] as const);
    const report = run([...ledger(...rows), ...freebies], sent, {
      ...(against === 'invoice' ? {} : counted(total, 100)), ...(against === 'count' ? {} : { invoices: [bill(total)] }),
    });
    const own = report.discrepancies.filter((d) => d.customer === 'a' && d.confidence === 'confirmed').map((d) => d.impact.amountMinor ?? 0);
    const under = own.filter((x) => x > 0).reduce((s, x) => s + x, 0);
    const over = -own.filter((x) => x < 0).reduce((s, x) => s + x, 0);
    const where = `case ${n} (${again}), ${planted.join('+')}: ${used} used, ${total} billed, against the ${against}; ${JSON.stringify(of(report))}`;
    expect(under, where).toBeLessThanOrEqual(Math.max(0, used - total) * 10);
    expect(over, where).toBeLessThanOrEqual(Math.max(0, total - used) * 10);
    if (new Set(planted.filter((f) => f !== 'none')).size > 1) mixed++;
    if (under + over > 0) proven++;
  }
  expect(mixed).toBeGreaterThan(3000);
  expect(proven).toBeGreaterThan(1000);
});
