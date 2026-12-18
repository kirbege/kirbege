/**
 * An event the records hold that went out under another identifier, or with another value of the field that prices it.
 * Both were read as never sent, or refused, and confirmed at the full price: billed again, the customer pays twice
 * (2026-12-16, the tenth financial review). What is right is worked out in each case; every unit costs 0.10, or 0.02
 * for the model "small".
 */
import { describe, expect, it } from 'vitest';
import { buildCorrections, parseLedger, type AssuranceInput, type AssuranceReport, type SubmittedEvent } from '../src/index.js';
import { charged, reconcileRevenue, reconcileRevenueByDimension } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
const T2 = '2026-01-11T12:00:00Z';
type Rules = NonNullable<AssuranceInput['rules']>;
const rules: Rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' };
const per = (unitPrice: string) => ({ currency: 'usd', usage: { type: 'per_unit' as const, unitPrice } });
const detectedAt = '2026-02-03T00:00:00Z';

let line = 0;
const sent = (id: string, quantity: string, over: Partial<SubmittedEvent> = {}): SubmittedEvent => ({ id, customer: 'a', quantity, timestamp: T, receivedAt: over.timestamp ?? T, status: 'counted', message: 'counted', ref: `sent.jsonl:${++line}`, ...over });
const refused = (id: string, quantity: string, code = 429, over: Partial<SubmittedEvent> = {}) => sent(id, quantity, { status: 'rejected', reason: `http:${code}`, message: `HTTP ${code}`, reportedBy: 'sent.jsonl', refusedOnSend: true, ...over });
const found = (r: AssuranceReport) => r.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]);
const confirmed = (r: AssuranceReport) => [r.summary.confirmedUnderBilledMinor, r.summary.confirmedOverBilledMinor];

describe('refused under its own identifier, and accepted under a new one', () => {
  const rows = (...xs: string[]) => parseLedger(['id,customer,quantity,timestamp', ...xs].join('\n'), 'ledger.csv');
  const run = (usage: ReturnType<typeof rows>, submitted: SubmittedEvent[], over: Partial<AssuranceInput> = {}) =>
    reconcileRevenue({ period, plan: { name: 'p', model: per('0.10') }, aggregation: 'sum', usage, submitted, submittedSource: 'sent.jsonl', detectedAt, rules, ...over });

  it.each([429, 400, 503])('HTTP %i, then accepted as evt_1b: it was billed once, and nothing is owed (before: 10.00 confirmed)', (code) => {
    const usage = rows(`evt_1,a,100,${T}`);
    const r = run(usage, [refused('evt_1', '100', code, code === 503 ? { outcomeUnknown: true } : {}), sent('evt_1b', '100')]);
    expect(found(r)).toEqual([['investigate', 'identifier_mismatch', 0]]);
    expect(r.discrepancies[0]!.title).toContain(`Event evt_1 was not accepted (HTTP ${code}) and was sent again under identifier evt_1b`);
    expect(confirmed(r)).toEqual([0, 0]);
    expect(buildCorrections(r, { provider: 'stripe', eventName: 'api', usage, now: Date.parse('2026-01-12T00:00:00Z') }).resend).toEqual([]);
  });
  it('the provider counted neither: that is a loss', () => {
    const r = run(rows(`evt_1,a,100,${T}`, `evt_2,a,120,${T2}`), [refused('evt_1', '100'), sent('evt_1b', '100'), sent('evt_2', '120', { timestamp: T2 })], { providerTotals: { a: '120' } });
    expect(confirmed(r)).toEqual([1000, 0]);
  });
  it('an accepted send stands for one event: a second refused event of the same size and time is still missing', () => {
    const r = run(rows(`evt_1,a,100,${T}`, `evt_2,a,100,${T}`), [refused('evt_1', '100'), refused('evt_2', '100'), sent('evt_1b', '100')]);
    expect(found(r)).toEqual(expect.arrayContaining([['investigate', 'identifier_mismatch', 0], ['confirmed', 'dropped:rejected:http:429', 1000]]));
    expect(confirmed(r)).toEqual([1000, 0]);
  });
  it('an export that repeats the row: the event was billed, and only the repeat is left to check', () => {
    const usage = rows(`evt_0,a,5,${T2}`, `evt_1,a,100,${T}`, `evt_1,a,100,${T}`);
    for (const log of [[sent('evt_1b', '100')], [refused('evt_1', '100'), sent('evt_1b', '100')]]) {
      const r = run(usage, [sent('evt_0', '5', { timestamp: T2 }), ...log]);
      expect(found(r)).toEqual(expect.arrayContaining([['investigate', 'identifier_mismatch', 0], ['potential', 'ledger_duplicate', 1000]]));
      expect(confirmed(r)).toEqual([0, 0]);
    }
  });
  it('never sent as evt_1, refused as x1 and accepted as x2: the accepted one is the event, in either order (before: 10.00 potential)', () => {
    for (const log of [[refused('x1', '100'), sent('x2', '100')], [sent('x2', '100'), refused('x1', '100')]]) {
      expect(found(run(rows(`evt_0,a,5,${T2}`, `evt_1,a,100,${T}`), [sent('evt_0', '5', { timestamp: T2 }), ...log]))).toEqual([['investigate', 'identifier_mismatch', 0]]);
    }
  });
});

describe('sent with another value of the field that prices it', () => {
  const plans = { large: { name: 'large', model: per('0.10') }, small: { name: 'small', model: per('0.02') } };
  const rows = (...xs: string[]) => parseLedger(['id,customer,quantity,timestamp,model', ...xs].join('\n'), 'ledger.csv');
  const usage = rows(`e0,a,10,${T},large`, `e1,a,1000,${T},large`);
  const run = (submitted: SubmittedEvent[], over: Partial<Parameters<typeof reconcileRevenueByDimension>[0]> = {}) =>
    reconcileRevenueByDimension({ period, aggregation: 'sum', usage, submitted, submittedSource: 'sent.jsonl', detectedAt, rules, dimension: { key: 'model', plans }, ...over });
  const e0 = sent('e0', '10', { dimension: 'large' });
  /** The invoices that charged these units under these values. */
  const billed = (units: Record<string, string>, customer = 'a', of: Record<string, { model: ReturnType<typeof per> }> = plans) =>
    Object.entries(units).map(([value, q]) => ({ ...charged(of[value]!.model, { [customer]: q }, value)[0]!, id: `in_${customer}_${value}` }));

  it('large sent as small: owed the difference, 100.00 − 20.00, with or without counts (before: 100.00 confirmed, never sent)', () => {
    const log = [e0, sent('e1', '1000', { dimension: 'small' })];
    for (const providerTotals of [undefined, { large: { a: '10' }, small: { a: '1000' } }]) {
      const r = run(log, { invoices: billed({ large: '10', small: '1000' }), ...(providerTotals ? { providerTotals, providerSource: 'meter' } : {}) });
      expect(found(r)).toEqual([['confirmed', 'wrong_value', 8000]]);
      const d = r.discrepancies[0]!;
      expect(d.title).toBe('Event e1 has model "large" in your records and was sent with model "small"');
      expect(d.impact.method).toContain('less 20.00 charged for it as "small"');
      expect(d.dimension).toEqual({ key: 'model', value: 'large' });
      expect(d.evidence.map((e) => e.kind)).toEqual(expect.arrayContaining(['ledger', 'submitted']));
      expect(confirmed(r)).toEqual([8000, 0]);
      expect(r.groups!.map((g) => g.cause)).toEqual(['wrong_value']);
      // Its identifier is used up: the difference is billed by hand, and the event is never sent again as it is.
      const pack = buildCorrections(r, { provider: 'stripe', eventName: 'api', usage });
      expect([pack.resend.length, pack.charges.map((c) => [c.kind, c.amount])]).toEqual([0, [['charge', '80.00']]]);
      expect(d.recovery?.text).toContain('80.00 USD');
    }
    // With no invoice, what they were charged for it as "small" is not known, and so neither is the difference.
    const open = run(log);
    expect(found(open)).toEqual([['potential', 'wrong_value', 8000]]);
    expect(open.discrepancies[0]!.evidence.at(-1)!.detail).toBe('potential, not confirmed: what was charged for it as "small" is not certain (not known: whether they were charged for it)');
  });
  it('small sent as large: over-billed by the difference', () => {
    const r = run([sent('e0', '10', { dimension: 'large' })], { usage: rows(`e0,a,10,${T},small`), invoices: billed({ large: '10' }) });
    expect(found(r)).toEqual([['confirmed', 'wrong_value', -80]]);
    expect(r.discrepancies[0]!.recovery?.action).toBe('credit');
  });
  it('the count shows it under neither value: the event was lost, at its own price', () => {
    const r = run([e0, sent('e1', '1000', { dimension: 'small' })], { providerTotals: { large: { a: '10' }, small: { a: '0' } } });
    expect(confirmed(r)).toEqual([10000, 0]);
  });
  it('the count shows it under its own value: nothing is confirmed', () => {
    const r = run([e0, sent('e1', '1000', { dimension: 'small' })], { providerTotals: { large: { a: '1010' }, small: { a: '0' } } });
    expect(confirmed(r)).toEqual([0, 0]);
  });
  it('refused as small: it was billed nowhere, and the reason is the refusal', () => {
    const r = run([e0, refused('e1', '1000', 400, { dimension: 'small' })]);
    expect(found(r)).toEqual([['confirmed', 'dropped:rejected:http:400', 10000]]);
  });
  it('refused as large and accepted as small: the difference', () => {
    expect(found(run([e0, refused('e1', '1000', 400, { dimension: 'large' }), sent('e1', '1000', { dimension: 'small' })], { invoices: billed({ large: '10', small: '1000' }) }))).toEqual([['confirmed', 'wrong_value', 8000]]);
  });
  it('sent as small after the invoice closed: it is on no invoice, so the whole price is owed, and nothing was charged as small', () => {
    const r = run([e0, sent('e1', '1000', { dimension: 'small', status: 'late', message: 'late' })]);
    expect(found(r)).toEqual([['confirmed', 'wrong_value', 10000]]);
    expect(r.discrepancies[0]!.title).toContain('it is on no invoice');
  });
  it('accepted as large, and dropped as a repeat as small: nothing', () => {
    expect(found(run([e0, sent('e1', '1000', { dimension: 'large' }), sent('e1', '1000', { dimension: 'small', status: 'duplicate', message: 'duplicate' })]))).toEqual([]);
  });
  it('under a new identifier too: the same difference, potential', () => {
    expect(found(run([e0, sent('e1-retry', '1000', { dimension: 'small' })]))).toEqual([['potential', 'wrong_value', 8000]]);
  });
  it('no identifier in common at all: nothing is paired by its size and time, and only totals are compared', () => {
    const r = run([sent('x0', '10', { dimension: 'large' }), sent('x1', '1000', { dimension: 'small' })]);
    expect(r.discrepancies.filter((d) => d.cause === 'wrong_value' || d.cause === 'identifier_mismatch')).toEqual([]);
    expect(r.warnings.join('\n')).toContain('No ledger ID matches an identifier sent to the provider');
  });
  it('sent with a value that has no plan, or with none: what it was billed at is not known, so nothing is confirmed', () => {
    for (const dimension of ['huge', undefined]) {
      const r = run([e0, sent('e1', '1000', dimension ? { dimension } : {})]);
      expect(confirmed(r)).toEqual([0, 0]);
      const d = r.discrepancies.find((x) => x.cause === 'wrong_value')!;
      expect([d.confidence, d.title]).toEqual(['investigate', `Event e1 has model "large" in your records and was sent with ${dimension ? `model "${dimension}"` : 'no model'}, which has no plan here`]);
    }
  });
  it('for another customer and as another model: one was not billed, the other was, each at their own price', () => {
    const r = run([e0, sent('e1', '1000', { dimension: 'small', customer: 'b' })], { invoices: [...billed({ large: '10' }), ...billed({ small: '1000' }, 'b')] });
    expect(r.discrepancies.map((d) => [d.customer, d.confidence, d.cause, d.impact.amountMinor])).toEqual([['a', 'confirmed', 'wrong_customer', 10000], ['b', 'confirmed', 'wrong_customer', -2000]]);
  });
  it('an event in the records under both models is two events: each send is its own', () => {
    const both = rows(`e0,a,10,${T},large`, `e0,a,10,${T},small`);
    const r = run([sent('e0', '10', { dimension: 'small' })], { usage: both });
    expect(r.discrepancies.filter((d) => d.cause === 'wrong_value')).toEqual([]);
  });
  it('under a minimum charge, only what it changes in the total', () => {
    // 101.00 was due and 21.00 billed, both under a minimum of 90.00: 11.00 is owed.
    const minimum = { large: { name: 'large', model: { ...per('0.10'), minimumCharge: '90' } }, small: { name: 'small', model: { ...per('0.02'), minimumCharge: '90' } } };
    const line = (dimension: string, quantity: string, amountMinor: number) => ({ id: dimension, kind: 'usage' as const, dimension, quantity, amountMinor, period });
    const r = run([e0, sent('e1', '1000', { dimension: 'small' })], { dimension: { key: 'model', plans: minimum }, invoicesSource: 'invoices.json', providerTotals: { large: { a: '10' }, small: { a: '1000' } },
      invoices: [{ id: 'in_1', customer: 'a', status: 'paid', period, currency: 'usd', totalMinor: 9000, source: 'invoices.json', lines: [line('large', '10', 100), line('small', '1000', 2000), { id: 'm', kind: 'minimum', amountMinor: 6900, period }] }] });
    expect(r.discrepancies.filter((d) => d.cause === 'wrong_value').map((d) => d.impact.amountMinor)).toEqual([1100]);
  });
  it('priced by time: sent dated after a price change, the event is owed at the price of when it happened', () => {
    const [before, after] = ['2026-01-01T00:00:00Z', '2026-01-11T00:00:00Z'];
    const u = parseLedger(`id,customer,quantity,timestamp,price from\ne0,a,10,${T},${before}\ne1,a,1000,${T},${before}`, 'ledger.csv');
    const r = run([sent('e0', '10', { dimension: before }), sent('e1', '1000', { dimension: after, timestamp: T2 })], { usage: u, dimension: { key: 'price from', plans: { [before]: plans.large, [after]: plans.small } }, invoices: billed({ [before]: '10', [after]: '1000' }, 'a', { [before]: plans.large, [after]: plans.small }) });
    expect(found(r)).toEqual([['confirmed', 'wrong_value', 8000]]);
    expect(r.discrepancies[0]!.title).toBe(`Event e1 happened on ${T} and was sent dated ${T2}, when another price was in force`);
  });
  it('under another identifier too, with the same customer, quantity and time: potential, every word of it', () => {
    const r = run([e0, sent('x1', '1000', { dimension: 'small' })], { invoices: billed({ large: '10', small: '1000' }) });
    expect(r.discrepancies.map((d) => [d.confidence, d.cause, d.title, d.impact.amountMinor, d.evidence.map((e) => e.detail)])).toMatchInlineSnapshot(`
      [
        [
          "potential",
          "wrong_value",
          "Event e1 has model "large" in your records and was sent with model "small", under identifier x1",
          8000,
          [
            "a: 1000 at 2026-01-10T12:00:00Z",
            "a: 1000 at 2026-01-10T12:00:00Z → counted: counted",
            "potential, not confirmed: the send has the customer, quantity and time of this event, and another identifier",
          ],
        ],
      ]
    `);
  });
});
