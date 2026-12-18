/**
 * Usage that came too late for an invoice, and invoices that repeat another: the same money in the report once, and all of
 * it (2026-12-17 review).
 */
import { describe, expect, it } from 'vitest';
import type { PricingModel } from '@kirbege/pricing-engine';
import { parseLedger, parseTestFile, submittedFromRecording, type AssuranceInput, type AssuranceReport, type NormalizedInvoice, type NormalizedInvoiceLine } from '../src/index.js';
import { reconcileRevenue, reconcileRevenueByDimension } from './known.js';

const JAN = '2026-01-01T00:00:00Z', FEB = '2026-02-01T00:00:00Z';
const period = { start: JAN, end: FEB };
const flat: PricingModel = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
const rules = { provider: 'stripe', verified: true, maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' as const };
const usage = (quantity: string | undefined, amountMinor: number, over: Partial<NormalizedInvoiceLine> = {}): NormalizedInvoiceLine => ({ id: 'u', kind: 'usage', amountMinor, ...(quantity === undefined ? {} : { quantity }), ...over });
const fee = (amountMinor: number): NormalizedInvoiceLine => ({ id: 'f', kind: 'base_fee', amountMinor });
const invoice = (lines: NormalizedInvoiceLine[], over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: 'in_1', customer: 'a', period, currency: 'usd', status: 'paid', totalMinor: lines.reduce((s, l) => s + l.amountMinor, 0), lines, ...over });
const found = (r: AssuranceReport) => r.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]);
const total = (r: AssuranceReport) => r.summary.potentialUnderBilledMinor + r.summary.confirmedUnderBilledMinor;

describe('usage that came too late for an invoice', () => {
  /** 100 units: 90 on the 5th, and 10 on the 28th that reached the provider after the invoice closed. The provider counted them all. */
  const late = (invoices: NormalizedInvoice[], over: Partial<AssuranceInput> = {}, model = flat) => {
    const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe', lateArrivalGraceSeconds: 3600 }, plans: { std: model } });
    const sent = (id: string, quantity: string, day: string, receivedAt: string) => ({ id, customer: 'a', eventName: 'api', quantity, timestamp: `2026-01-${day}T00:00:00Z`, receivedAt });
    return reconcileRevenue({
      period, plan: { name: 'std', model }, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', rules,
      usage: parseLedger('id,customer,quantity,timestamp\ne1,a,90,2026-01-05T00:00:00Z\ne2,a,10,2026-01-28T00:00:00Z\n', 'ledger.csv'),
      submitted: submittedFromRecording(file, [sent('e1', '90', '05', '2026-01-05T00:00:01Z'), sent('e2', '10', '28', '2026-02-03T00:00:00Z')], period),
      providerTotals: { a: '100' }, invoices: [...invoices, invoice([usage('5', 50)], { id: 'in_b', customer: 'b' })], ...over,
    });
  };
  const ofA = (r: AssuranceReport) => ({ ...r, discrepancies: r.discrepancies.filter((d) => d.customer === 'a') });

  it('is priced once where the customer has no invoice at all: 9.00 and 1.00 of 10.00', () => {
    const r = ofA(late([]));
    expect(found(r)).toEqual([['potential', 'late_not_invoiced', 100], ['potential', 'missing_invoice', 900]]);
    expect(r.discrepancies[1]!.impact.method).toContain("The plan's charge for 90 units (without 10 that came too late for an invoice, which have a finding of their own)");
  });

  it('with tiers, at what the last units cost: what the two come to is the price of all of it', () => {
    const tiers: PricingModel = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: '95', unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.02' }] } };
    expect(found(ofA(late([], {}, tiers)))).toEqual([['potential', 'late_not_invoiced', 60], ['potential', 'missing_invoice', 900]]); // 9.50 and 0.10
  });

  it('a customer whose invoice was held back is still said to be waited for, if all their usage came late', () => {
    const r = late([], { invoicesHeldBack: { a: 'in_9 could not be read' } });
    expect(ofA(r).discrepancies.some((d) => d.cause === 'missing_invoice')).toBe(false);
    // The 10 late units are all they used.
    const all = late([], { invoicesHeldBack: { a: 'in_9 could not be read' }, usage: parseLedger('id,customer,quantity,timestamp\ne2,a,10,2026-01-28T00:00:00Z\n', 'ledger.csv'), providerTotals: { a: '10' } });
    expect(all.notChecked.filter((n) => n.includes('in_9 could not be read'))).toHaveLength(1);
  });

  // An invoice that shows its charge and no quantity (Polar's orders): what it lacks is told by the amount.
  it('on an invoice with no quantity: a charge short by all of it, by some of it, and by none', () => {
    const billed = (amountMinor: number) => ofA(late([invoice([usage(undefined, amountMinor)])]));
    expect(found(billed(900)).map(([, cause, minor]) => [cause, minor])).toEqual([['late_not_invoiced', 100]]);
    expect(found(billed(1000))).toEqual([]);
    const some = billed(960);
    expect([some.discrepancies.some((d) => d.cause === 'late_not_invoiced'), some.discrepancies.reduce((s, d) => s + (d.impact.amountMinor ?? 0), 0)]).toEqual([false, 40]);
    // Short by more than it: theirs, and the rest.
    expect(billed(700).discrepancies.reduce((s, d) => s + (d.impact.amountMinor ?? 0), 0)).toBe(300);
    expect(total(late([invoice([usage(undefined, 700)])]))).toBe(300);
  });
});

describe('a base fee the plan has', () => {
  const run = (lines: NormalizedInvoiceLine[]) => reconcileRevenue({
    period, plan: { name: 'std', model: { ...flat, baseFee: '10' } }, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', usage: parseLedger('id,customer,quantity,timestamp\ne1,a,100,2026-01-05T00:00:00Z\n', 'ledger.csv'),
    providerTotals: { a: '100' }, invoices: [invoice(lines)],
  }).notChecked.filter((n) => n.startsWith('The base fee of'));
  it('is named where no invoice charges it, and only there', () => {
    expect(run([usage('100', 1000)])).toEqual([expect.stringContaining('The base fee of 1 customer (a): their plan has one, and no invoice read for the period charges it')]);
    expect(run([usage('100', 1000), fee(1000)])).toEqual([]);
  });
});

describe('an invoice that repeats another', () => {
  const run = (invoices: NormalizedInvoice[], quantity = '0', model: PricingModel = { ...flat, baseFee: '10' }) => reconcileRevenue({
    period, plan: { name: 'std', model }, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', usage: parseLedger(`id,customer,quantity,timestamp\ne1,a,${quantity},2026-01-05T00:00:00Z\n`, 'ledger.csv'), providerTotals: { a: quantity }, invoices,
  });
  it('is for the same time: two half months with the same lines, none of them dated, are two invoices', () => {
    const half = (id: string, start: string, end: string) => invoice([usage('0', 0), fee(1000)], { id, period: { start, end } });
    const halves = run([half('in_1', JAN, '2026-01-15T00:00:00Z'), half('in_2', '2026-01-15T00:00:00Z', FEB)]);
    expect(halves.discrepancies.filter((d) => d.cause === 'duplicate_invoice')).toEqual([]);
    const same = run([half('in_1', JAN, FEB), half('in_2', JAN, FEB)]);
    expect(found(same)).toEqual([['potential', 'duplicate_invoice', -1000]]);
    // A date on the lines of one, and the same on the invoice of the other, is one time.
    const dated = run([half('in_1', JAN, FEB), invoice([usage('0', 0, { period }), { ...fee(1000), period }], { id: 'in_2' })]);
    expect(found(dated)).toEqual([['potential', 'duplicate_invoice', -1000]]);
  });

  it('in a run split by model is one finding over the whole invoice, its fee with it: 60.00, and not 10.00', () => {
    const plans = { x: { name: 'x', model: { ...flat, baseFee: '50' } }, y: { name: 'y', model: { ...flat, baseFee: '50' } } };
    const lines = [usage('100', 1000, { id: 'x', dimension: 'x' }), fee(5000)];
    const r = reconcileRevenueByDimension({ period, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', dimension: { key: 'model', plans }, usage: parseLedger('id,customer,quantity,timestamp,model\ne1,a,100,2026-01-05T00:00:00Z,x\n', 'ledger.csv'), providerTotals: { x: { a: '100' } }, invoices: ['in_1', 'in_2'].map((id) => invoice(lines, { id })) });
    expect(found(r)).toEqual([['potential', 'duplicate_invoice', -6000]]);
    expect(r.discrepancies[0]!.dimension).toBeUndefined();
  });
});

describe('usage that was billed by hand since', () => {
  /** 1,000 units and 60 and 40 more that were lost: 10.00 short, on two events. Then these lines, on February's invoice. */
  const february = { start: FEB, end: '2026-03-01T00:00:00Z' };
  const by = (lines: Partial<NormalizedInvoiceLine>[], over: Partial<NormalizedInvoice> = {}, model = flat) => reconcileRevenue({
    period, plan: { name: 'std', model }, aggregation: 'sum', detectedAt: '2026-03-10T00:00:00Z', rules,
    usage: parseLedger('id,customer,quantity,timestamp\ne1,a,1000,2026-01-05T00:00:00Z\ne2,a,60,2026-01-06T00:00:00Z\ne3,a,40,2026-01-07T00:00:00Z\n', 'ledger.csv'),
    submitted: submittedFromRecording(parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe' }, plans: { std: model } }), [{ id: 'e1', customer: 'a', eventName: 'api', quantity: '1000', timestamp: '2026-01-05T00:00:00Z', receivedAt: '2026-01-05T00:00:01Z' }], period),
    providerTotals: { a: '1000' }, invoices: [invoice([usage('1000', 10_000)]), invoice(lines.map((l, i) => ({ id: `x${i}`, kind: 'other', amountMinor: 1000, origin: 'one_off', ...l })), { id: 'in_feb', period: february, ...over })],
  });
  const of = (r: AssuranceReport) => r.discrepancies.map((d) => [d.confidence, d.impact.amountMinor, d.evidence.filter((e) => e.kind === 'charge_since').length]);

  it('is potential where the charge is what one event costs, or all of them together', () => {
    expect(of(by([]))).toEqual([['confirmed', 600, 0], ['confirmed', 400, 0]]);
    expect(of(by([{ amountMinor: 600 }]))).toEqual([['potential', 600, 1], ['confirmed', 400, 1]]);
    expect(of(by([{ amountMinor: 1000 }]))).toEqual([['potential', 600, 1], ['potential', 400, 1]]);
    expect(by([{ amountMinor: 1000, description: 'late usage' }]).discrepancies[0]!.recovery!.text).toMatch(/^Check first what 10\.00 USD on invoice in_feb \("late usage"\) was for: it is exactly what their shortfalls come to\./);
  });

  it('is told from a charge whose origin the provider does not say only by its amount, whichever invoice it is on', () => {
    const unsaid = { origin: undefined } as Partial<NormalizedInvoiceLine>;
    expect(of(by([unsaid]))).toEqual([['potential', 600, 1], ['potential', 400, 1]]);
    // Of another amount it is not named: it may be any product they buy.
    expect(of(by([{ ...unsaid, amountMinor: 999 }]))).toEqual([['confirmed', 600, 0], ['confirmed', 400, 0]]);
    expect(of(by([unsaid], { period }))).toEqual([['potential', 600, 1], ['potential', 400, 1]]);
    expect(of(by([{ ...unsaid, amountMinor: 999 }], { period }))).toEqual([['confirmed', 600, 0], ['confirmed', 400, 0]]);
    expect(of(by([{}], { period })).filter(([c]) => c !== 'investigate')).toEqual([['potential', 600, 1], ['potential', 400, 1]]);
    // Of the period itself, one made by hand is named only where it comes to the amount.
    expect(of(by([{ amountMinor: 999 }], { period })).filter(([c]) => c !== 'investigate')).toEqual([['confirmed', 600, 0], ['confirmed', 400, 0]]);
  });

  it('is found among other charges: one of several on an invoice, or all of one invoice of several', () => {
    const found = (r: AssuranceReport) => r.discrepancies.map((d) => [d.confidence, d.evidence.filter((e) => e.kind === 'charge_since').map((e) => e.ref)]);
    expect(found(by([{ amountMinor: 7777 }, { amountMinor: 1000 }]))).toEqual([['potential', ['in_feb/x1']], ['potential', ['in_feb/x1']]]);
    const later = (id: string, amounts: number[], start = FEB) => invoice(amounts.map((amountMinor, i) => ({ id: `${id}${i}`, kind: 'other' as const, amountMinor, ...(start === FEB ? { origin: 'one_off' as const } : {}) })), { id, period: start === FEB ? february : period });
    const several = (...more: NormalizedInvoice[]) => reconcileRevenue({
      period, plan: { name: 'std', model: flat }, aggregation: 'sum', detectedAt: '2026-03-10T00:00:00Z', usage: parseLedger('id,customer,quantity,timestamp\ne1,a,1100,2026-01-05T00:00:00Z\n', 'ledger.csv'),
      providerTotals: { a: '1000' }, invoices: [invoice([usage('1000', 10_000)]), ...more],
    });
    expect(found(several(later('p', [7777]), later('q', [300, 700])))).toEqual([['potential', ['q/q0', 'q/q1']]]);
    // Three invoices that come to it together, beside a product on the period's own.
    expect(found(several(later('p', [300]), later('q', [300]), later('r', [400]), later('s', [5555], period.start)))).toEqual([['potential', ['p/p0', 'q/q0', 'r/r0']]]);
    // More than three are cut short in the advice too.
    expect(several(later('p', [250, 250, 250, 250])).discrepancies[0]!.recovery!.text).toContain(', and 1 more was for: it is exactly this amount.');
  });

  it('for all that one cause lacks, or for all that they lack, whatever else is wrong on the bill', () => {
    // 100 units never sent on two events (6.00 and 4.00), 50 sent and not counted (5.00), and 1,000 billed at 0.12 (20.00 too much).
    const r = (amountMinor: number) => reconcileRevenue({
      period, plan: { name: 'std', model: flat }, aggregation: 'sum', detectedAt: '2026-03-10T00:00:00Z', rules,
      usage: parseLedger('id,customer,quantity,timestamp\ne1,a,1000,2026-01-05T00:00:00Z\ne2,a,60,2026-01-06T00:00:00Z\ne3,a,40,2026-01-07T00:00:00Z\ne4,a,50,2026-01-08T00:00:00Z\n', 'ledger.csv'),
      submitted: submittedFromRecording(parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe' }, plans: { std: flat } }), [['e1', '1000', '05'], ['e4', '50', '08']].map(([id, quantity, d]) => ({ id: id!, customer: 'a', eventName: 'api', quantity: quantity!, timestamp: `2026-01-${d}T00:00:00Z`, receivedAt: `2026-01-${d}T00:00:01Z` })), period),
      providerTotals: { a: '1000' }, invoices: [invoice([usage('1000', 12_000)]), invoice([{ id: 'x', kind: 'other', origin: 'one_off', amountMinor }], { id: 'in_feb', period: february })],
    }).discrepancies.filter((d) => (d.impact.amountMinor ?? 0) > 0).map((d) => [d.cause, d.impact.amountMinor, d.recovery!.text.includes('exactly what their shortfalls come to')]);
    expect(r(1)).toEqual([['never_sent', 600, false], ['never_sent', 400, false], ['provider_shortfall', 500, false]]);
    expect(r(1000)).toEqual([['never_sent', 600, true], ['never_sent', 400, true], ['provider_shortfall', 500, false]]);
    expect(r(1500)).toEqual([['never_sent', 600, true], ['never_sent', 400, true], ['provider_shortfall', 500, true]]);
  });

  it('for the whole bill, where part of what it lacks is listed to investigate alone', () => {
    // 60 units at 3.00 for every 50 begun: 6.00. Their count could not be read, and 30 were billed for nothing.
    const packs: PricingModel = { currency: 'usd', usage: { type: 'package', packageSize: '50', packagePrice: '3', round: 'up' } };
    const r = (amountMinor: number) => reconcileRevenue({
      period, plan: { name: 'packs', model: packs }, aggregation: 'sum', detectedAt: '2026-03-10T00:00:00Z', usage: parseLedger('id,customer,quantity,timestamp\ne1,a,60,2026-01-05T00:00:00Z\ne2,b,50,2026-01-05T00:00:00Z\n', 'ledger.csv'),
      providerTotals: { b: '50' }, providerUnread: { a: 'timed out' },
      invoices: [invoice([usage('30', 0)]), invoice([usage('50', 300)], { id: 'in_b', customer: 'b' }), invoice([{ id: 'x', kind: 'other', origin: 'one_off', amountMinor }], { id: 'in_feb', period: february })],
    }).discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]);
    expect(r(1)).toEqual([['investigate', 'provider_unread', 600], ['confirmed', 'unbilled_overage', 300]]);
    expect(r(600)[1]).toEqual(['potential', 'unbilled_overage', 300]);
  });

  it('for the whole bill of a customer billed for half the month: what that half lacks, or all the month does', () => {
    // 100 units on the 5th, before they were billed; 40 and 60 on the 20th, and the 60 were never sent. The 40 were billed.
    const half = { start: '2026-01-15T00:00:00Z', end: FEB };
    const r = (amountMinor: number) => reconcileRevenue({
      period, plan: { name: 'std', model: flat }, aggregation: 'sum', detectedAt: '2026-03-10T00:00:00Z', rules,
      usage: parseLedger('id,customer,quantity,timestamp\ne1,a,100,2026-01-05T00:00:00Z\ne2,a,40,2026-01-20T00:00:00Z\ne3,a,60,2026-01-20T00:00:00Z\n', 'ledger.csv'),
      submitted: submittedFromRecording(parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe' }, plans: { std: flat } }), [['e1', '100', '05'], ['e2', '40', '20']].map(([id, quantity, d]) => ({ id: id!, customer: 'a', eventName: 'api', quantity: quantity!, timestamp: `2026-01-${d}T00:00:00Z`, receivedAt: `2026-01-${d}T00:00:01Z` })), period),
      providerTotals: { a: '140' }, invoices: [invoice([usage('40', 400, { period: half })], { period: half }), invoice([{ id: 'x', kind: 'other', origin: 'one_off', amountMinor }], { id: 'in_feb', period: february })],
    }).discrepancies.filter((d) => d.cause === 'never_sent').map((d) => [d.confidence, d.impact.amountMinor]);
    expect([r(1), r(600), r(1600)]).toEqual([[['confirmed', 600]], [['potential', 600]], [['potential', 600]]]);
  });

  it('is not a subscription\'s line, usage of another meter, a line in credits, or a charge in another currency', () => {
    for (const r of [by([{ origin: 'subscription' }]), by([{ unmatchedUsage: 'other_meter' }]), by([{ amountUnit: 'credits' }]), by([{ kind: 'base_fee' }]), by([{ amountMinor: -1000 }]), by([{}], { currency: 'eur' })]) expect(of(r)).toEqual([['confirmed', 600, 0], ['confirmed', 400, 0]]);
  });

  it('together with what was given back, where the whole invoice was credited and billed again', () => {
    // 100.00 credited, and 110.00 billed on an invoice of its own.
    const r = reconcileRevenue({
      period, plan: { name: 'std', model: flat }, aggregation: 'sum', detectedAt: '2026-03-10T00:00:00Z', usage: parseLedger('id,customer,quantity,timestamp\ne1,a,1100,2026-01-05T00:00:00Z\n', 'ledger.csv'),
      providerTotals: { a: '1000' }, invoices: [invoice([usage('1000', 10_000)], { creditNotesMinor: 10_000 }), invoice([{ id: 'x', kind: 'other', origin: 'one_off', amountMinor: 11_000 }], { id: 'in_again', period: february })],
    });
    const d = r.discrepancies.find((x) => x.cause === 'provider_shortfall')!;
    expect([d.confidence, d.impact.amountMinor]).toEqual(['potential', 1000]);
    expect(d.recovery!.text).toContain('it is exactly what is missing and the 100.00 that was given back');
  });

  it('a long list of charges is cut short in the advice and in the evidence', () => {
    const r = by([1, 2, 3, 4, 5].map((n) => ({ amountMinor: n * 1111 })));
    expect(of(r)).toEqual([['confirmed', 600, 3], ['confirmed', 400, 3]]);
  });
});
