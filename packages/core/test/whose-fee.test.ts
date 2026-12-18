/**
 * Whose a fee or a top-up to a minimum is. A customer with a second subscription (support, another product) has its fee
 * on their invoices too: compared with this plan's, it was a wrong base fee, and counted towards this plan's minimum, it
 * made a right top-up too much, both confirmed (2026-12-16 review). And a price that is wrong on a draft is money nobody
 * owes yet.
 */
import { describe, expect, it } from 'vitest';
import { buildCorrections, type NormalizedInvoice, type NormalizedInvoiceLine, type PricingModel } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
type Over = Partial<NormalizedInvoiceLine>;
const usage = (units: number, amountMinor: number, o: Over = {}): NormalizedInvoiceLine => ({ id: 'u', kind: 'usage', quantity: String(units), amountMinor, ...o });
const fee = (amountMinor: number, o: Over = {}): NormalizedInvoiceLine => ({ id: 'f', kind: 'base_fee', quantity: '1', amountMinor, ...o });
const topUp = (amountMinor: number, o: Over = {}): NormalizedInvoiceLine => ({ id: 'm', kind: 'minimum', amountMinor, ...o });
const inv = (id: string, subscription: string | undefined, lines: NormalizedInvoiceLine[], o: Partial<NormalizedInvoice> = {}): NormalizedInvoice =>
  ({ id, customer: 'acme', period: JAN, currency: 'usd', status: 'paid', ...(subscription ? { subscription } : {}), lines, totalMinor: lines.reduce((s, l) => s + l.amountMinor, 0), ...o });

function run(model: Partial<PricingModel>, units: number, invoices: NormalizedInvoice[]) {
  const ledger = [{ id: 'e1', customer: 'acme', quantity: String(units), timestamp: '2026-01-10T00:00:00Z' }];
  const r = reconcileRevenue({
    period: JAN, aggregation: 'sum', detectedAt: '2026-02-10T00:00:00Z', plan: { name: 'api', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' }, ...model } },
    usage: ledger, providerTotals: { acme: String(units) }, invoices, rules: { provider: 'orb' },
  });
  return { r, found: r.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]), charges: buildCorrections(r, { usage: ledger, provider: 'orb', eventName: 'api' }).charges };
}

describe('the base fee', () => {
  it('another subscription\'s is not compared with this plan\'s, whether it is more or less', () => {
    for (const other of [5000, 500]) expect(run({ baseFee: '20.00' }, 100, [inv('I1', 's1', [usage(100, 1000), fee(2000)]), inv('I2', 's2', [fee(other)])]).found, String(other)).toEqual([]);
    // On one invoice, where the lines say whose they are.
    const both = [usage(100, 1000, { subscription: 's1' }), fee(2000, { subscription: 's1' }), fee(5000, { id: 'f2', subscription: 's2' })];
    expect(run({ baseFee: '20.00' }, 100, [inv('I1', 's1+s2', both)]).found).toEqual([]);
  });

  it('this plan\'s own is, on the usage\'s invoice or on one of its own for the same subscription', () => {
    const wrong = [['confirmed', 'base_fee', 500]];
    expect(run({ baseFee: '20.00' }, 100, [inv('I1', 's1', [usage(100, 1000), fee(1500)]), inv('I2', 's2', [fee(5000)])]).found).toEqual(wrong);
    expect(run({ baseFee: '20.00' }, 100, [inv('I0', 's1', [fee(1500)]), inv('I1', 's1', [usage(100, 1000)])]).found).toEqual(wrong);
    expect(run({ baseFee: '20.00' }, 100, [inv('I1', undefined, [usage(100, 1000), fee(1500)])]).found).toEqual(wrong);
  });

  it('where nothing says whose it is, a difference is to investigate, and nothing is proposed', () => {
    const unnamed = run({ baseFee: '20.00' }, 100, [inv('I1', undefined, [usage(100, 1000)]), inv('I2', undefined, [fee(5000)])]);
    expect([unnamed.found, unnamed.charges]).toEqual([[['investigate', 'base_fee', -3000]], []]);
    expect(unnamed.r.discrepancies[0]!.title).toContain('nothing on invoice I2 says that its fee is for the plan whose usage is billed');
    // Two that bill this usage, on plans that may differ.
    const two = run({ baseFee: '20.00' }, 200, [inv('I1', 's1', [usage(100, 1000), fee(2000)]), inv('I2', 's2', [usage(100, 1000), fee(5000)])]);
    expect(two.found).toEqual([['investigate', 'base_fee', -3000]]);
    expect(two.r.discrepancies[0]!.title).toContain('the fees of 2 invoices');
    // An invoice of two subscriptions that does not say whose the fee on it is.
    const joined = run({ baseFee: '20.00' }, 100, [inv('I1', 's1', [usage(100, 1000)]), inv('I2', 's1+s2', [fee(5000)])]);
    expect(joined.found).toEqual([['investigate', 'base_fee', -3000]]);
    // No usage on any invoice: the plan of the one read is not known.
    expect(run({ baseFee: '20.00' }, 0, [inv('I2', 's2', [fee(5000)])]).found).toEqual([['investigate', 'base_fee', -3000]]);
  });
});

describe('the minimum', () => {
  const MIN = { minimumCharge: '100.00' };
  it('another subscription\'s fee does not count towards it, nor is its top-up this plan\'s', () => {
    expect(run(MIN, 600, [inv('I1', 's1', [usage(600, 6000), topUp(4000)]), inv('I2', 's2', [fee(5000)])]).found).toEqual([]);
    expect(run(MIN, 600, [inv('I1', 's1', [usage(600, 6000), topUp(4000)]), inv('I2', 's2', [topUp(5000)])]).found).toEqual([]);
    const one = [usage(600, 6000, { subscription: 's1' }), topUp(4000, { subscription: 's1' }), fee(5000, { subscription: 's2' })];
    expect(run(MIN, 600, [inv('I1', 's1+s2', one)]).found).toEqual([]);
    // A top-up that is wrong is found all the same.
    expect(run(MIN, 600, [inv('I1', 's1', [usage(600, 6000), topUp(3000)]), inv('I2', 's2', [fee(5000)])]).found).toEqual([['confirmed', 'minimum', 1000]]);
    const beside = run(MIN, 600, [inv('I1', 's1', [usage(600, 6000), topUp(3000)]), inv('I2', 's2', [topUp(5000)])]);
    expect(beside.found).toEqual([['confirmed', 'minimum', 1000]]);
    expect(beside.r.discrepancies[0]!.title).toContain('tops up to the minimum by 30.00');
    // Nor is it a minimum that this plan leaves out.
    const none = (s: string) => run({}, 600, [inv('I1', 's1', [usage(600, 6000)]), inv('I2', s, [topUp(5000)])]).r.notChecked.join('\n');
    expect(none('s1')).toContain('their plan here has no minimumCharge');
    expect(none('s2')).not.toContain('minimumCharge');
  });

  it('a fee that may count towards it is taken either way, and a top-up that fits neither is potential', () => {
    const of = (top: number, ...more: NormalizedInvoice[]) => run(MIN, 600, [inv('I1', undefined, [usage(600, 6000), topUp(top)]), ...more]).found;
    const apart = inv('I2', undefined, [fee(3000)]);
    expect([of(4000, apart), of(1000, apart)]).toEqual([[], []]);
    expect(of(2500, apart)).toEqual([['potential', 'minimum', -1500]]);
    // This plan's own fee, billed in advance on an invoice before: it may count, or not.
    const ahead = (top: number) => run({ baseFee: '25.00', ...MIN }, 400, [inv('I0', 's1', [fee(2500)]), inv('I1', 's1', [usage(400, 4000), topUp(top)])]).found;
    expect([ahead(6000), ahead(3500), ahead(5000)]).toEqual([[], [], [['potential', 'minimum', -1500]]]);
    // On the same invoice, and not named by the plan.
    const beside = (top: number) => run(MIN, 600, [inv('I1', 's1', [usage(600, 6000), fee(3000), topUp(top)])]).found;
    expect([beside(4000), beside(1000), beside(2500)]).toEqual([[], [], [['potential', 'minimum', -1500]]]);
  });

  it('one on the usage alone is not doubted for the fee: what is wrong with it is confirmed', () => {
    const own = (top: number) => run({ baseFee: '25.00', ...MIN }, 400, [inv('I1', 's1', [usage(400, 4000), topUp(top, { minimumOn: 'usage' }), fee(2500)])]).found;
    expect([own(6000), own(4000)]).toEqual([[], [['confirmed', 'minimum', 2000]]]);
    // Beside another that is on the charges together, nothing says which the fee counts towards.
    const mixed = run({ baseFee: '25.00', ...MIN }, 400, [inv('I1', 's1', [usage(400, 4000), topUp(1000, { minimumOn: 'usage' }), topUp(1000, { id: 'm2' }), fee(2500)])]).found;
    expect(mixed).toEqual([['potential', 'minimum', 4000]]);
  });

  it('a top-up on an invoice that says nothing of whose it is, is potential', () => {
    const r = run(MIN, 600, [inv('I1', undefined, [usage(600, 6000)]), inv('I2', undefined, [topUp(5000)])]);
    expect(r.found).toEqual([['potential', 'minimum', -1000]]);
    expect(r.r.discrepancies[0]!.impact.method).toContain('nothing on invoice I2 says that its top-up is for the plan');
  });
});

describe('an invoice that is still a draft', () => {
  const wrong: [string, Partial<PricingModel>, NormalizedInvoiceLine[], number][] = [
    ['usage_price', {}, [usage(100, 1200)], -200],
    ['base_fee', { baseFee: '20.00' }, [usage(100, 1000), fee(2500)], -500],
    ['minimum', { minimumCharge: '100.00' }, [usage(100, 1000), topUp(9500)], -500],
    ['unbilled_overage', {}, [usage(100, 0)], 1000],
  ];
  it('a wrong price, fee or minimum on it is potential, with the price to correct and nothing to credit; once issued it is confirmed', () => {
    for (const [cause, model, lines, minor] of wrong) {
      const draft = run(model, 100, [inv('I1', 's1', lines, { status: cause === 'minimum' ? 'DRAFT' : 'draft' })]); // Metronome writes it in capitals
      expect([draft.found, draft.charges], cause).toEqual([[['potential', cause, minor]], []]);
      const d = draft.r.discrepancies[0]!;
      expect(d.impact.method, cause).toContain('still a draft');
      expect(d.recovery, cause).toMatchObject({ action: 'fix_setup', text: expect.stringMatching(/^Nothing to bill or credit yet: acme's invoice is still a draft\. Correct the price in Orb before it is final/) });
      expect(run(model, 100, [inv('I1', 's1', lines)]).found, cause).toEqual([['confirmed', cause, minor]]);
    }
  });

  it('a pending invoice (Chargebee) can change too: the same findings are potential, and say it is pending', () => {
    for (const [cause, model, lines, minor] of wrong) {
      const pending = run(model, 100, [inv('I1', 's1', lines, { status: cause === 'minimum' ? ' PENDING' : 'pending' })]);
      expect([pending.found, pending.charges], cause).toEqual([[['potential', cause, minor]], []]);
      const d = pending.r.discrepancies[0]!;
      expect(d.impact.method, cause).toContain('still pending');
      expect(d.recovery, cause).toMatchObject({ action: 'fix_setup', text: expect.stringMatching(/^Nothing to bill or credit yet: acme's invoice is still pending\. Correct the price/) });
    }
  });

  it('a shortfall in quantity on a pending invoice is potential, as on a draft', () => {
    const quantity = (status: string) => run({}, 100, [inv('I1', 's1', [usage(90, 900)], { status })]).found;
    expect(quantity('paid')).toContainEqual(['confirmed', expect.anything(), 100]);
    for (const status of ['draft', 'pending']) {
      expect(quantity(status), status).not.toContainEqual(['confirmed', expect.anything(), expect.anything()]);
      expect(quantity(status).length, status).toBeGreaterThan(0);
    }
  });

  it('what is wrong on the invoice already issued is potential beside a draft, which may take it back', () => {
    expect(run({ baseFee: '20.00' }, 100, [inv('I0', 's1', [fee(2500)]), inv('I1', 's1', [usage(100, 1000)], { status: 'draft' })]).found).toEqual([['potential', 'base_fee', -500]]);
  });
});
