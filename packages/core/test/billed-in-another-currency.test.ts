/**
 * A customer invoiced in another currency than the plan's: a Stripe price can be sold in several, at an amount of its own
 * in each. Usage missing for them was confirmed at the plan's price, in the plan's currency (2026-12-17 review).
 */
import { describe, expect, it } from 'vitest';
import { buildCorrections, COUNT_ONLY, parseLedger, parseTestFile, reconcileRevenue, reconcileRevenueByDimension, submittedFromRecording, type AssuranceInput, type NormalizedInvoice } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const model = { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } };
const says: AssuranceInput['says'] = { usage: { tried: true, subscriptions: 'a count', ...COUNT_ONLY }, invoices: { tried: true, subscriptions: 'their usage lines', givenBack: true, discounts: true, credit: true } };
const invoice = (customer: string, currency: string, quantity: number, amountMinor: number, over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: `in_${customer}`, customer, period, currency, status: 'paid', source: 'i', totalMinor: amountMinor, lines: [{ id: 'u', kind: 'usage', quantity: String(quantity), amountMinor }], ...over });
const usage = parseLedger('id,customer,quantity,timestamp\ne1,a,100,2026-01-05T00:00:00Z\ne2,a,50,2026-01-06T00:00:00Z\ne3,b,500,2026-01-05T00:00:00Z\n', 'ledger.csv');
/** `a` used 150 units, and 100 were billed for 9.00 EUR. `b` is billed right, in dollars. */
const run = (over: Partial<AssuranceInput> = {}, ofA = invoice('a', 'eur', 100, 900)) => reconcileRevenue({
  period, aggregation: 'sum', plan: { name: 'p', model }, detectedAt: '2026-02-10T00:00:00Z', says, usage, providerTotals: { a: '100', b: '500' }, invoices: [ofA, invoice('b', 'usd', 500, 5000)], ...over,
});
const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe' }, plans: { p: model } });
const sent = submittedFromRecording(file, [{ id: 'e1', customer: 'a', eventName: 'api', quantity: '100', timestamp: '2026-01-05T00:00:00Z', receivedAt: '2026-01-05T00:00:01Z' }, { id: 'e3', customer: 'b', eventName: 'api', quantity: '500', timestamp: '2026-01-05T00:00:00Z', receivedAt: '2026-01-05T00:00:01Z' }], period, 'sent.jsonl');

describe('usage missing for a customer invoiced in euros, on a plan in dollars', () => {
  it('in dollars it is confirmed: 5.00', () => {
    expect(run({}, invoice('a', 'usd', 100, 1000)).discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual([['confirmed', 'provider_shortfall', 500]]);
  });

  it('has its units and no amount, and is potential: with the provider\'s count, without it, and event by event', () => {
    for (const [over, cause] of [[{}, 'provider_shortfall'], [{ providerTotals: undefined }, 'provider_shortfall'], [{ submitted: sent }, 'never_sent']] as [Partial<AssuranceInput>, string][]) {
      const r = run(over);
      const d = r.discrepancies.find((x) => x.cause === cause)!;
      expect([d.customer, d.confidence, d.units, d.impact.amountMinor, d.notKnown]).toEqual(['a', 'potential', '50', null, ['pricing']]);
      expect(d.evidence.find((e) => e.kind === 'not_known')!.detail).toContain('their invoice in_a is in EUR, and the plan in USD');
      expect(r.summary).toMatchObject({ confirmedUnderBilledMinor: 0, potentialUnderBilledMinor: 0 });
      expect(r.discrepancies.filter((x) => x.customer === 'a').map((x) => x.impact.amountMinor)).toEqual(r.discrepancies.filter((x) => x.customer === 'a').map(() => null));
      expect(r.notChecked.join('\n')).toMatch(/^Prices for 1 customer, .*their invoice in_a is in EUR, and the plan in USD/m);
      expect(buildCorrections(r, { provider: 'stripe', eventName: 'api', usage }).charges).toEqual([]);
    }
  });

  it('too much counted for them is no amount either', () => {
    const r = run({ providerTotals: { a: '200', b: '500' } }, invoice('a', 'eur', 200, 1800));
    expect(r.discrepancies.filter((d) => d.customer === 'a').every((d) => d.confidence !== 'confirmed' && d.impact.amountMinor === null)).toBe(true);
  });

  it('one invoice in each currency: the same, as which of them the usage is missing from is not known', () => {
    const r = run({ invoices: [invoice('a', 'usd', 50, 500), invoice('a', 'eur', 50, 450, { id: 'in_a2' }), invoice('b', 'usd', 500, 5000)] });
    expect(r.discrepancies.filter((d) => d.customer === 'a').every((d) => d.confidence !== 'confirmed' && d.impact.amountMinor === null)).toBe(true);
  });

  it('another month\'s invoice in euros changes nothing, and the customer\'s row still gives the plan\'s charge', () => {
    const march = { start: '2026-03-01T00:00:00Z', end: '2026-04-01T00:00:00Z' };
    expect(run({ invoices: [invoice('a', 'usd', 100, 1000), invoice('a', 'eur', 1, 9, { id: 'in_mar', period: march }), invoice('b', 'usd', 500, 5000)] }).discrepancies.map((d) => [d.confidence, d.impact.amountMinor])).toEqual([['confirmed', 500]]);
    const row = run().customers.find((c) => c.customer === 'a')!;
    expect([row.expectedChargeMinor, row.priceUnknown, row.otherInvoiceCurrencies]).toEqual([1500, undefined, ['eur']]);
  });

  it('in a run split by model, two like invoices in euros are not told apart by the plan\'s price in dollars', () => {
    const twice = (currency: string) => reconcileRevenueByDimension({
      period, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', says, dimension: { key: 'model', plans: { x: { name: 'x', model } } },
      usage: parseLedger('id,customer,quantity,timestamp,model\ne1,a,150,2026-01-05T00:00:00Z,x\n', 'ledger.csv'), providerTotals: { x: { a: '150' } },
      invoices: ['in_1', 'in_2'].map((id) => invoice('a', currency, 0, 750, { id, lines: [{ id: 'u', kind: 'usage', amountMinor: 750, dimension: 'x' }] })),
    }).warnings.join('\n');
    expect(twice('usd')).toContain('Together they bill no more than was used');
    expect(twice('eur')).toContain('Invoice in_2 is set aside as a possible duplicate of in_1');
  });

  it('in a run split by model, no value of theirs has an amount, also one their invoice does not bill', () => {
    const r = reconcileRevenueByDimension({
      period, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', says, dimension: { key: 'model', plans: { x: { name: 'x', model }, y: { name: 'y', model } } },
      usage: parseLedger('id,customer,quantity,timestamp,model\ne1,a,150,2026-01-05T00:00:00Z,x\ne2,a,70,2026-01-06T00:00:00Z,y\n', 'ledger.csv'), providerTotals: { x: { a: '100' }, y: { a: '40' } },
      invoices: [invoice('a', 'eur', 100, 900, { lines: [{ id: 'u', kind: 'usage', quantity: '100', amountMinor: 900, dimension: 'x' }] })],
    });
    expect(r.discrepancies.filter((d) => d.measure === 'units').length).toBeGreaterThan(1);
    expect(r.discrepancies.map((d) => d.impact.amountMinor)).toEqual(r.discrepancies.map(() => null));
  });
});
