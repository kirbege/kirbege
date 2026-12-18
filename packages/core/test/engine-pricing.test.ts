/**
 * Pricing and recovery of findings (engine/pricing.ts), called directly. Each case states the output in full, and the
 * recovery advice is checked against recoveryFor called with the inputs pricing should hand it, so the deadlines,
 * identifiers and amounts it passes on are pinned. Written to kill the mutants Stryker found surviving (roadmap B3).
 */
import { describe, expect, it } from 'vitest';
import { createContext, D, type Draft } from '../src/engine/context.js';
import { discrepancyId, groupId } from '../src/engine/ids.js';
import { priceFindings } from '../src/engine/pricing.js';
import { recoveryFor } from '../src/recovery.js';
import type { AssuranceInput } from '../src/assurance.js';
import type { Decimal } from 'decimal.js';
import type { FactsOf } from '../src/engine/facts.js';
import type { WholeOf } from '../src/engine/whole.js';
import type { NormalizedInvoice } from '../src/index.js';
import { allKnown } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const periodEnd = Date.parse(period.end);
// 0.10 a unit up to 100, 0.05 beyond: a waterfall that crosses the tier shows where units are priced.
const plan = { name: 'tiered', model: { currency: 'usd', usage: { type: 'graduated' as const, tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf' as const, unitPrice: '0.05' }] } } };
const STRIPE = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
const base = (over: Partial<AssuranceInput> = {}): AssuranceInput => ({ period, plan, aggregation: 'sum', usage: [], detectedAt: '2026-01-20T00:00:00Z', ...over });
/** Proven, with everything known, unless the case says another confidence. */
const draft = (over: Partial<Draft>): Draft => ({
  category: 'missing_usage', cause: 'never_sent', confidence: 'potential', ...(over.confidence ? {} : { proof: 'usage_under' as const }), customer: 'a', key: 'k', title: 't', expected: '1', actual: '0', measure: 'units', units: new D(1), evidence: [], ...over,
});
const m = (o: Record<string, number>) => new Map(Object.entries(o).map(([k, v]) => [k, new D(v)] as [string, Decimal]));
function run(input: AssuranceInput, drafts: Draft[], opts: { customers?: string[]; ledger?: Record<string, number>; billedSource?: 'provider' | 'invoice' | 'model' | null; billed?: Record<string, number>; closed?: string[]; facts?: FactsOf; whole?: WholeOf } = {}) {
  const ctx = createContext(input);
  ctx.drafts.push(...drafts);
  return priceFindings(ctx, opts.facts ?? allKnown, opts.customers ?? [...new Set(drafts.map((d) => d.customer))], m(opts.ledger ?? {}), opts.billedSource === undefined ? 'provider' : opts.billedSource, m(opts.billed ?? {}), new Set(opts.closed ?? []), undefined, undefined, opts.whole);
}

describe('priceFindings: order and the waterfall', () => {
  it('sorts by customer, then category order, then key', () => {
    const out = run(base(), [
      draft({ customer: 'b', key: '1' }), draft({ customer: 'a', category: 'duplicate_usage', key: '1' }), draft({ customer: 'a', key: '2' }), draft({ customer: 'a', key: '1' }),
    ]).discrepancies;
    expect(out.map((d) => [d.customer, d.category, d.id])).toEqual([
      ['a', 'missing_usage', discrepancyId('missing_usage', 'a', period, '1')], ['a', 'missing_usage', discrepancyId('missing_usage', 'a', period, '2')],
      ['a', 'duplicate_usage', discrepancyId('duplicate_usage', 'a', period, '1')], ['b', 'missing_usage', discrepancyId('missing_usage', 'b', period, '1')],
    ]);
  });

  it('prices each usage finding from what was billed, one after another, across the tier', () => {
    const out = run(base(), [draft({ key: '1', units: new D(10) }), draft({ key: '2', units: new D(20) })], { billed: { a: 90 }, ledger: { a: 120 } }).discrepancies;
    expect(out.map((d) => [d.impact.amountMinor, d.impact.amount, d.impact.method])).toEqual([
      [100, '1.00', "price(100) − price(90) with plan tiered: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (90), so tiers are applied where the units actually fall and the parts add up to the customer's total"],
      [100, '1.00', "price(120) − price(100) with plan tiered: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (90), so tiers are applied where the units actually fall and the parts add up to the customer's total"],
    ]);
  });

  it('starts from the ledger when nothing was billed, and never prices below zero', () => {
    const out = run(base(), [draft({ units: new D(-5) })], { billedSource: null, ledger: { a: 2 }, billed: { a: 50 } }).discrepancies;
    expect(out[0]!.impact).toEqual({
      amountMinor: -20, amount: '-0.20', currency: 'usd', direction: 'over_billed',
      method: "price(0) − price(2) with plan tiered: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the ledger usage (2), so tiers are applied where the units actually fall and the parts add up to the customer's total",
    });
    // A customer in neither layer starts from zero.
    const fresh = run(base(), [draft({ customer: 'z', units: new D(3) })], { billedSource: null, customers: [] }).discrepancies;
    expect(fresh[0]!.impact.method).toContain('starting from the ledger usage (0)');
    expect(fresh[0]!.impact.amountMinor).toBe(30);
  });

  it('keeps an amount finding as it is, with its own method, or none', () => {
    const out = run(base(), [
      draft({ key: '1', measure: 'amount_minor', units: undefined, amountMinor: -250, method: 'invoice line − plan price' }),
      draft({ key: '2', measure: 'amount_minor', units: undefined, amountMinor: null }),
      draft({ key: '3', units: new D(7), amountMinor: 999 }),
    ]).discrepancies;
    expect(out.map((d) => [d.impact.amountMinor, d.impact.method, d.impact.direction])).toEqual([[-250, 'invoice line − plan price', 'over_billed'], [null, '', 'unknown'], [999, '', 'under_billed']]);
    expect(out[0]).not.toHaveProperty('units');
    expect(out[2]!.units).toBe('7');
  });
});

describe('priceFindings: severity, direction and the rest of the record', () => {
  it('investigate and zero are low, potential is medium, confirmed is critical from the threshold up', () => {
    const at = (over: Partial<Draft>, input: Partial<AssuranceInput> = {}) => run(base(input), [draft({ measure: 'amount_minor', units: undefined, ...over })]).discrepancies[0]!;
    expect(at({ confidence: 'investigate', amountMinor: 1_000_000 }).severity).toBe('low');
    expect(at({ amountMinor: 0 })).toMatchObject({ severity: 'low', impact: { direction: 'none' } });
    expect(at({ confidence: 'potential', amountMinor: 1_000_000 }).severity).toBe('medium');
    expect(at({ amountMinor: 10_000 }).severity).toBe('critical');
    expect(at({ amountMinor: -10_000 }).severity).toBe('critical');
    expect(at({ amountMinor: 9_999 }).severity).toBe('high');
    expect(at({ amountMinor: null }).severity).toBe('high');
    expect(at({ amountMinor: 500 }, { criticalAmount: '5' }).severity).toBe('critical');
    expect(at({ amountMinor: 499 }, { criticalAmount: '5' }).severity).toBe('high');
  });

  it('writes the whole record: id, period, group, status, detection time', () => {
    const [d] = run(base(), [draft({ cause: 'never_sent', title: 'T', expected: '3', actual: '1', units: new D(2), evidence: [{ kind: 'ledger', ref: 'l', detail: 'x' }] })], { billed: { a: 0 } }).discrepancies;
    expect(d).toMatchObject({
      id: discrepancyId('missing_usage', 'a', period, 'k'), category: 'missing_usage', confidence: 'confirmed', customer: 'a', period, title: 'T', expected: '3', actual: '1',
      measure: 'units', units: '2', evidence: [{ kind: 'ledger', ref: 'l', detail: 'x' }], detectedAt: '2026-01-20T00:00:00Z', status: 'open', cause: 'never_sent', group: groupId('never_sent', period),
    });
    expect(d).not.toHaveProperty('dimension');
    expect(d).not.toHaveProperty('customerName');
  });

  it('a scoped run puts the dimension in the ID and on the finding', () => {
    const [d] = run(base({ scope: { key: 'model', value: 'gpt' } }), [draft({})]).discrepancies;
    expect(d!.id).toBe(discrepancyId('missing_usage', 'a', period, 'model=gpt\u0000k'));
    expect(d!.dimension).toEqual({ key: 'model', value: 'gpt' });
  });
});

describe('priceFindings: names and wording', () => {
  it('names customers from the config first, then the first name column the ledger fills', () => {
    const usage: AssuranceInput['usage'] = [
      { customer: 'a', quantity: '1', fields: { name: '', customer_name: 'Acme Ltd' } }, { customer: 'a', quantity: '1', fields: { name: 'Later name' } },
      { customer: 'b', quantity: '1', fields: { account_name: 'Bolt' } }, { customer: 'c', quantity: '1', fields: { name: 'From ledger' } }, { customer: 'd', quantity: '1' },
    ];
    const { discrepancies, names } = run(base({ usage, customerNames: { c: 'From config' } }), ['a', 'b', 'c', 'd'].map((customer) => draft({ customer })));
    expect(discrepancies.map((d) => d.customerName ?? null)).toEqual(['Acme Ltd', 'Bolt', 'From config', null]);
    expect([...names.entries()]).toEqual([['c', 'From config'], ['a', 'Acme Ltd'], ['b', 'Bolt']]);
  });

  it('says the meter\'s unit instead of "units", in titles and evidence; a blank unit stays "units"', () => {
    const mk = () => draft({ title: '3 units not billed', evidence: [{ kind: 'ledger', ref: 'l', detail: '3 units recorded' }] });
    const [d] = run(base({ unit: '  tokens ' }), [mk()]).discrepancies;
    expect([d!.title, d!.evidence[0]!.detail]).toEqual(['3 tokens not billed', '3 tokens recorded']);
    const [e] = run(base({ unit: '  ' }), [mk()]).discrepancies;
    expect([e!.title, e!.evidence[0]!.detail]).toEqual(['3 units not billed', '3 units recorded']);
  });

  it('says whose rules predicted an outcome, and how far they were checked', () => {
    const predicted = () => draft({ evidence: [{ kind: 'model', ref: 'meter model', detail: 'outcome predicted by x' }, { kind: 'model', ref: 'events', detail: 'outcome predicted by y' }, { kind: 'ledger', ref: 'meter model', detail: 'outcome predicted by z' }, { kind: 'model', ref: 'meter model', detail: 'other' }] });
    const details = (rules?: AssuranceInput['rules']) => run(base(rules ? { rules } : {}), [predicted()]).discrepancies[0]!.evidence.map((e) => e.detail);
    expect(details()).toEqual(["outcome predicted by Kirbege's model of the provider's rules", 'outcome predicted by y', 'outcome predicted by z', 'other']);
    expect(details({ ...STRIPE, verified: true })[0]).toBe("outcome predicted by Stripe's rules, as confirmed in test mode");
    expect(details({ ...STRIPE, provider: 'metronome' })[0]).toBe("outcome predicted by Metronome's documented rules (not verified against a live account)");
    expect(details({ ...STRIPE, provider: 'acme' })[0]).toBe("outcome predicted by the provider's documented rules (not verified against a live account)");
    for (const [p, w] of [['lago', 'Lago'], ['orb', 'Orb'], ['openmeter', 'OpenMeter'], ['polar', 'Polar']]) expect(run(base({ rules: { ...STRIPE, provider: p! } }), [draft({})]).providerWord).toBe(w);
  });
});

describe('priceFindings: recovery advice gets the right inputs', () => {
  const now = Date.parse('2026-01-20T00:00:00Z');

  it('a never-sent event: its earliest time in the ledger sets the deadline, and its identifier is named', () => {
    const usage = [{ customer: 'a', quantity: '1', id: 'evt_1', timestamp: '2026-01-10T00:00:00Z' }, { customer: 'a', quantity: '1', id: 'evt_1', timestamp: '2026-01-05T00:00:00Z' }, { customer: 'a', quantity: '1', id: 'evt_1', timestamp: '2026-01-08T00:00:00Z' }, { customer: 'a', quantity: '1', id: 'evt_2' }, { customer: 'a', quantity: '1', timestamp: '2026-01-01T00:00:00Z' }];
    const [d] = run(base({ usage, rules: { ...STRIPE, maxEventAgeDays: 20 } }), [draft({ key: 'evt_1', units: new D(10) })], { billed: { a: 0 } }).discrepancies;
    const expected = recoveryFor('never_sent', { now, periodEnd, rules: { ...STRIPE, maxEventAgeDays: 20 }, eventTime: Date.parse('2026-01-05T00:00:00Z'), identifier: 'evt_1', customer: 'a', amount: '1.00 USD', amountMinor: 100, unitsText: '10 units' });
    expect(d!.recovery).toEqual(expected);
    expect(d!.recovery!.deadline).toBe('2026-01-25T00:00:00Z');
  });

  it('strips suffixes to find the identifier, and names none for totals', () => {
    const rules = STRIPE;
    const at = (key: string, cause = 'never_sent') => run(base({ rules }), [draft({ key, cause })], { billed: { a: 0 } }).discrepancies[0]!.recovery!;
    expect(at('evt_9:shared').identifier).toBe('evt_9');
    expect(at('evt_9:same-id').identifier).toBe('evt_9');
    expect(at('evt_9:quantity').identifier).toBe('evt_9');
    expect(at('evt_9:again#2').identifier).toBe('evt_9');
    expect(at('evt_9:again#12').identifier).toBe('evt_9');
    expect(at('evt_9:cus_x:from').identifier).toBe('evt_9');
    expect(at('evt_9:cus_x:to').identifier).toBe('evt_9');
    expect(at('evt_9:shared:x').identifier).toBe('evt_9:shared:x');
    expect(at('evt_9:cus_x:from:y').identifier).toBe('evt_9:cus_x:from:y');
    for (const key of ['key', 'total', 'invoice', 'unmapped', 'currency', 'invoice-quantity', 'usage-amount', 'base-fee', 'repeated', 'credit-notes', 'sent-ratio', 'other-id', 'provider-count']) expect(at(key, 'never_sent'), key).not.toHaveProperty('identifier');
    // Several events share this one, and the provider has used it: to send any of them under it again would be dropped.
    expect(at('evt_9:shared', 'shared_identifier')).not.toHaveProperty('identifier');
  });

  it('a duplicate: when the provider received it sets the cancel deadline (by identifier, or by key)', () => {
    const submitted = [
      { id: 'evt_d', customer: 'a', quantity: '1', timestamp: '2026-01-19T00:00:00Z', status: 'counted', message: '', receivedAt: '2026-01-19T12:00:00Z' },
      { id: 'k2', customer: 'a', quantity: '1', timestamp: '2026-01-19T00:00:00Z', status: 'counted', message: '', receivedAt: '2026-01-19T06:00:00Z' },
      { id: 'evt_x', customer: 'a', quantity: '1', timestamp: '2026-01-19T00:00:00Z', status: 'counted', message: '' },
    ] satisfies AssuranceInput['submitted'];
    const input = base({ submitted, rules: STRIPE });
    const out = run(input, [draft({ key: 'evt_d:shared', cause: 'retry_new_identifier', category: 'duplicate_usage', units: new D(-10) }), draft({ key: 'k2', cause: 'retry_new_identifier', category: 'duplicate_usage', units: new D(-10) })], { billed: { a: 50 } }).discrepancies;
    expect(out[0]!.recovery).toEqual(recoveryFor('retry_new_identifier', { now, periodEnd, rules: STRIPE, receivedAt: Date.parse('2026-01-19T12:00:00Z'), identifier: 'evt_d', customer: 'a', amount: '−1.00 USD', amountMinor: -100, unitsText: '10 units' }));
    expect(out[0]!.recovery!.deadline).toBe('2026-01-20T12:00:00Z');
    expect(out[1]!.recovery!.deadline).toBe('2026-01-20T06:00:00Z');
  });

  it('names the customer with their name, says when the invoice closed, and prefixes advice that is not proven', () => {
    const [d] = run(base({ rules: STRIPE, customerNames: { a: 'Acme' } }), [draft({ key: 'total', cause: 'provider_shortfall' })], { billed: { a: 0 }, closed: ['a'] }).discrepancies;
    expect(d!.recovery).toEqual(recoveryFor('provider_shortfall', { now, periodEnd, rules: STRIPE, invoiceClosed: true, customer: 'Acme (a)', amount: '0.10 USD', amountMinor: 10, unitsText: '1 units' }));
    expect(d!.recovery!.text).toContain('Acme (a)');
    const [p] = run(base({ rules: STRIPE }), [draft({ confidence: 'potential', key: 'evt_1' })], { billed: { a: 0 } }).discrepancies;
    expect(p!.recovery!.text).toMatch(/^Not proven yet: confirm it with the provider first\. Once confirmed: Send it now/);
    const [i] = run(base({ rules: STRIPE }), [draft({ confidence: 'potential', cause: 'unexplained', key: 'total' })], { billed: { a: 0 } }).discrepancies;
    expect(i!.recovery!.text).toMatch(/^Investigate before acting/);
  });

  it('passes the units with the meter\'s unit, as a positive count, and no amount when the finding has none', () => {
    const [d] = run(base({ rules: STRIPE, unit: 'tokens' }), [draft({ cause: 'wrong_quantity', key: 'evt_q:quantity', units: new D(-4), category: 'quantity_mismatch' })], { billed: { a: 50 } }).discrepancies;
    expect(d!.recovery).toEqual(recoveryFor('wrong_quantity', { now, periodEnd, rules: STRIPE, identifier: 'evt_q', customer: 'a', amount: '−0.40 USD', amountMinor: -40, unitsText: '4 tokens' }));
    const [n] = run(base({ rules: STRIPE }), [draft({ cause: 'base_fee', key: 'base-fee', measure: 'amount_minor', units: undefined, amountMinor: null })]).discrepancies;
    expect(n!.recovery).toEqual(recoveryFor('base_fee', { now, periodEnd, rules: STRIPE, customer: 'a', amount: null, amountMinor: null, unitsText: null }));
  });
});

describe('priceFindings: units worth less than the smallest unit of the currency', () => {
  const tiny = (unitPrice: string, model: object = {}) => ({ name: 'tiny', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice }, ...model } });
  const now = Date.parse('2026-01-20T00:00:00Z');

  it('says so, rather than that they cost nothing, and passes it on to the advice', () => {
    const [d] = run(base({ plan: tiny('0.001'), rules: STRIPE }), [draft({ key: 'evt_1' })]).discrepancies;
    expect(d!.impact).toEqual({
      amountMinor: 0, amount: '0.00', currency: 'usd', direction: 'none', belowMinorUnit: true,
      method: expect.stringMatching(/ On its own this is less than 0\.01 USD, so it shows as nothing; this customer's findings together carry the amount, and the total for the cause is right\.$/),
    });
    expect(d!.recovery).toEqual(recoveryFor('never_sent', { now, periodEnd, rules: STRIPE, identifier: 'evt_1', customer: 'a', amount: 'less than 0.01 USD', amountMinor: 0, belowMinorUnit: true, unitsText: '1 units' }));
    // Less than a cent of usage not billed is checked with the provider, as any other: it is no over-charge.
    const [p] = run(base({ plan: tiny('0.001'), rules: STRIPE }), [draft({ key: 'evt_1', confidence: 'potential' })]).discrepancies;
    expect(p!.recovery!.text).toMatch(/^Not proven yet: confirm it with the provider first/);
  });

  it('units that do cost nothing are not "less than a cent"', () => {
    const free = { name: 'free', model: { currency: 'usd', includedUnits: 100, usage: { type: 'per_unit' as const, unitPrice: '1' } } };
    const [d] = run(base({ plan: free }), [draft({ units: new D(5) })]).discrepancies;
    expect(d!.impact).toMatchObject({ amountMinor: 0, direction: 'none' });
    expect(d!.impact).not.toHaveProperty('belowMinorUnit');
    expect(d!.impact.method).not.toContain('less than');
  });

  it('a currency of three decimals has room for three more: the amount is still said to be less than a minor unit', () => {
    const [d] = run(base({ plan: tiny('0.0001', { minorUnitDigits: 3 }) }), [draft({})]).discrepancies;
    expect(d!.impact).toMatchObject({ amountMinor: 0, amount: '0.000', belowMinorUnit: true });
  });

  it('a currency with too many digits to price finer is left at nothing, not failed', () => {
    const [d] = run(base({ plan: tiny('0.0000001', { minorUnitDigits: 6 }) }), [draft({})]).discrepancies;
    expect(d!.impact).toMatchObject({ amountMinor: 0, amount: '0.000000' });
    expect(d!.impact).not.toHaveProperty('belowMinorUnit');
  });
});

describe('priceFindings: a customer whose price the plan may not describe', () => {
  const why = 'contract override not modelled';
  const at = (over: Partial<Draft>) => run(base({ priceUnknown: { a: why } }), [draft({ measure: 'amount_minor', units: undefined, amountMinor: 700, method: 'm', ...over })]).discrepancies[0]!;

  it('what compares prices is only to investigate, and says why; its amount is the invoice\'s and stays', () => {
    for (const over of [{ key: 'usage-amount' }, { key: 'minimum' }, { key: 'base-fee' }, { key: 'x', category: 'unbilled_overage' as const }]) {
      const d = at({ category: 'pricing', ...over });
      expect([d.confidence, d.title, d.impact.amountMinor], JSON.stringify(over)).toEqual(['investigate', `t (to investigate: ${why})`, 700]);
    }
  });

  it('what is priced with the plan loses its amount, not its confidence', () => {
    for (const over of [{ measure: 'units' as const, units: new D(3), amountMinor: undefined }, { key: 'invoice-quantity' }, { category: 'missing_invoice' as const }]) {
      const d = at(over);
      expect([d.confidence, d.title, d.impact.amountMinor, d.impact.method], JSON.stringify(over)).toEqual(['confirmed', 't', null, `Not priced: ${why}, so plan tiered may not be this customer's price`]);
    }
  });

  it('leaves every other finding, and every other customer, as it was', () => {
    expect(at({ category: 'duplicate_invoice', key: 'in_2' })).toMatchObject({ confidence: 'confirmed', title: 't', impact: { amountMinor: 700, method: 'm' } });
    const other = run(base({ priceUnknown: { a: why } }), [draft({ customer: 'b', key: 'usage-amount', measure: 'amount_minor', units: undefined, amountMinor: 700 })]).discrepancies[0]!;
    expect(other).toMatchObject({ confidence: 'confirmed', title: 't', impact: { amountMinor: 700 } });
  });
});

describe('priceFindings: what is priced, and what it is read from', () => {
  it('prices units only for a finding measured in units', () => {
    const [amount, noUnits] = run(base(), [draft({ key: '1', measure: 'amount_minor', units: new D(3) }), draft({ key: '2', units: undefined })]).discrepancies;
    expect(amount!.impact).toMatchObject({ amountMinor: null, method: '', direction: 'unknown' });
    expect(noUnits!.impact).toMatchObject({ amountMinor: null, method: '', direction: 'unknown' });
  });

  it('an amount that is not known is never critical, even when every amount would be', () => {
    expect(run(base({ criticalAmount: '0' }), [draft({ measure: 'amount_minor', units: undefined, amountMinor: null })]).discrepancies[0]!.severity).toBe('high');
  });

  it('a time that cannot be read sets no deadline', () => {
    const usage = [{ customer: 'a', quantity: '1', id: 'evt_1', timestamp: 'soon' }, { customer: 'a', quantity: '1', id: 'evt_1', timestamp: '2026-01-05T00:00:00Z' }];
    expect(run(base({ usage, rules: { ...STRIPE, maxEventAgeDays: 20 } }), [draft({ key: 'evt_1' })]).discrepancies[0]!.recovery!.deadline).toBe('2026-01-25T00:00:00Z');
    const over = { key: 'evt_d', cause: 'retry_new_identifier', category: 'duplicate_usage' as const, units: new D(-10) };
    const received = (receivedAt: string) => ({ id: 'evt_d', customer: 'a', quantity: '1', timestamp: '2026-01-19T00:00:00Z', status: 'counted' as const, message: '', receivedAt });
    expect(run(base({ rules: STRIPE, submitted: [received('soon')] }), [draft(over)], { billed: { a: 50 } }).discrepancies[0]!.recovery)
      .toEqual(run(base({ rules: STRIPE }), [draft(over)], { billed: { a: 50 } }).discrepancies[0]!.recovery);
    // With a time, a duplicate not yet proven is still cancelled only after a check.
    const [p] = run(base({ rules: STRIPE, submitted: [received('2026-01-19T12:00:00Z')] }), [draft({ ...over, confidence: 'potential' })], { billed: { a: 50 } }).discrepancies;
    expect(p!.recovery).toMatchObject({ action: 'cancel', deadline: '2026-01-20T12:00:00Z', text: expect.stringMatching(/^Not proven yet: check it before crediting anyone \(the evidence says what it rests on\)\. Once it holds: Cancel/) });
  });

  it('a credit note is named on what the same customer is over-billed, and on nothing else', () => {
    const note = draft({ category: 'pricing', cause: 'credit_note', key: 'credit-notes', confidence: 'investigate', measure: 'amount_minor', units: undefined, amountMinor: 500, evidence: [{ kind: 'invoice', ref: 'in_1', detail: 'x' }, { kind: 'invoice', ref: 'in_2', detail: 'y' }] });
    const out = run(base(), [
      note, draft({ key: 'over', category: 'duplicate_usage', units: new D(-5) }), draft({ key: 'under', units: new D(5) }), draft({ customer: 'b', key: 'over', category: 'duplicate_usage', units: new D(-5) }),
    ], { billed: { a: 50, b: 50 } }).discrepancies;
    expect(out.map((d) => [d.customer, d.cause, d.impact.direction, d.evidence.length])).toEqual([['a', 'never_sent', 'under_billed', 0], ['a', 'never_sent', 'over_billed', 1], ['a', 'credit_note', 'under_billed', 2], ['b', 'never_sent', 'over_billed', 0]]);
    expect(out[1]!.evidence).toEqual([{ kind: 'invoice', ref: 'in_1, in_2', detail: "credit notes of 5.00 USD were issued on this customer's invoices after they were issued: if they were for this, it is already credited" }]);
  });
});

describe('priceFindings: advice that waits on a check', () => {
  const now = Date.parse('2026-01-20T00:00:00Z');
  const one = (over: Partial<NormalizedInvoice['lines'][number]> = {}, inv: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({
    id: 'in_2', customer: 'a', status: 'open', period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, currency: 'usd', totalMinor: 250, source: 'invoices.json',
    lines: [{ id: 'il_9', kind: 'other', origin: 'one_off', description: 'Usage adjustment', amountMinor: 250, ...over }], ...inv,
  });
  const usagePrice = (over: Partial<Draft> = {}) => draft({ category: 'pricing', cause: 'usage_price', key: 'usage-amount', measure: 'amount_minor', units: undefined, amountMinor: 300, proof: 'price_under', ...over });
  const advice = (cause: string, amountMinor: number, over: Partial<Parameters<typeof recoveryFor>[1]> = {}) => recoveryFor(cause, { now, periodEnd, customer: 'a', amount: `${amountMinor < 0 ? '−' : ''}${(Math.abs(amountMinor) / 100).toFixed(2)} USD`, amountMinor, unitsText: null, ...over }).text;
  const since = { kind: 'charge_since', ref: 'in_2/il_9', detail: 'charged apart from the plan: 2.50 USD ("Usage adjustment")' };

  it('a confirmed charge to bill by hand: check first that a one-off charge made since is not it', () => {
    const [d] = run(base({ invoices: [one()] }), [usagePrice()]).discrepancies;
    expect(d!.recovery!.text).toBe(`Check first that it is not in a charge made since: 2.50 USD on invoice in_2 ("Usage adjustment"). Then: ${advice('usage_price', 300)}`);
    expect(d!.evidence).toEqual([since]);
    // Not proven yet: that comes first, and the charge is still cited.
    const [p] = run(base({ invoices: [one()] }), [usagePrice({ confidence: 'potential', proof: undefined })]).discrepancies;
    expect(p!.recovery!.text).toBe(`Not proven yet: confirm it with the provider first. Once confirmed: ${advice('usage_price', 300)}`);
    expect(p!.evidence).toEqual([since]);
  });

  it('only what is missing and not to investigate cites a charge made since, and only a one-off one', () => {
    const cites = (d: Draft, inv = one()) => run(base({ invoices: [inv] }), [d], { billed: { a: 50 } }).discrepancies[0]!.evidence.filter((e) => e.kind === 'charge_since');
    expect(cites(usagePrice({ confidence: 'investigate', proof: undefined }))).toEqual([]);
    expect(cites(usagePrice({ amountMinor: 0 }))).toEqual([]);
    expect(cites(usagePrice({ amountMinor: -300, proof: 'price_over' }))).toEqual([]);
    expect(cites(usagePrice(), one({ origin: undefined }))).toEqual([]);
    expect(cites(usagePrice(), one({}, { period }))).toEqual([]);
    // Sent again, not billed by hand: the advice is the provider's, and the charge is cited all the same.
    const [n] = run(base({ invoices: [one()], rules: STRIPE }), [draft({ key: 'evt_1', units: new D(10) })], { billed: { a: 50 } }).discrepancies;
    expect(n!.recovery!.action).toBe('resend');
    expect(n!.recovery!.text).not.toContain('Check first');
    expect(n!.evidence).toEqual([since]);
  });

  it('a charge that comes to exactly what is missing: what it was for is checked first', () => {
    const [d] = run(base({ invoices: [one({ amountMinor: 300 })] }), [usagePrice()]).discrepancies;
    expect(d!.confidence).toBe('potential');
    expect(d!.recovery!.text).toBe(`Check first what 3.00 USD on invoice in_2 ("Usage adjustment") was for: it is exactly this amount. If it bills this, nothing more is due. If not: ${advice('usage_price', 300)}`);
    // Only to investigate: nothing is missing for certain, so no charge is said to be for it.
    const [i] = run(base({ invoices: [one({ amountMinor: 300 })] }), [usagePrice({ confidence: 'investigate', proof: undefined })]).discrepancies;
    expect(i!.recovery!.text).toBe(`Not proven yet: confirm it with the provider first. Once confirmed: ${advice('usage_price', 300)}`);
  });

  it('a charge that comes to all a customer lacks, on the whole bill, where some of it is confirmed', () => {
    const whole: WholeOf = (c) => (c === 'a' ? { least: 700, most: 700, give: 0, charged: 5000 } : null);
    const fee = (over: Partial<Draft> = {}) => draft({ category: 'pricing', cause: 'base_fee', key: 'base-fee', measure: 'amount_minor', units: undefined, amountMinor: 200, confidence: 'potential', ...over });
    const shortfalls = (cause: string, minor: number) => `Check first what 7.00 USD on invoice in_2 ("Usage adjustment") was for: it is exactly what their shortfalls come to. If it bills this, nothing more is due. If not: ${advice(cause, minor)}`;
    const both = run(base({ invoices: [one({ amountMinor: 700 })] }), [usagePrice(), fee()], { whole }).discrepancies;
    expect(both.map((x) => x.recovery!.text)).toEqual([shortfalls('base_fee', 200), shortfalls('usage_price', 300)]);
    // None of it confirmed: the whole bill is not looked at.
    const out = run(base({ invoices: [one({ amountMinor: 700 })] }), [usagePrice({ confidence: 'potential', proof: undefined }), fee()], { whole }).discrepancies;
    expect(out.map((x) => x.recovery!.text.startsWith('Check first what'))).toEqual([false, false]);
  });

  it('over-billed and not proven: what was given back is checked first, where that is not known', () => {
    const over = draft({ cause: 'retry_new_identifier', category: 'duplicate_usage', key: 'evt_d', units: new D(-10), proof: 'usage_over' });
    const unknown = (fact: string): FactsOf => (d) => ({ ...allKnown(d), [fact]: 'not read' });
    const [d] = run(base(), [over], { billed: { a: 50 }, facts: unknown('given_back') }).discrepancies;
    expect([d!.confidence, d!.notKnown, d!.recovery!.action]).toEqual(['potential', ['given_back'], 'credit']);
    expect(d!.recovery!.text).toBe(`Not proven yet. Check first that it was not given back since: by a credit note, a refund, a balance credit, a credit on a later invoice or a dispute. Once nothing was, and the rest of the evidence holds: ${advice('retry_new_identifier', -100, { identifier: 'evt_d', unitsText: '10 units' })}`);
    const [o] = run(base(), [over], { billed: { a: 50 }, facts: unknown('discount') }).discrepancies;
    expect(o!.recovery!.text).toBe(`Not proven yet: check it before crediting anyone (the evidence says what it rests on). Once it holds: ${advice('retry_new_identifier', -100, { identifier: 'evt_d', unitsText: '10 units' })}`);
    // A duplicate to cancel, where what is not known is not of the count: the count is wrong for certain.
    const submitted = [{ id: 'evt_d', customer: 'a', quantity: '1', timestamp: '2026-01-19T00:00:00Z', status: 'counted' as const, message: '', receivedAt: '2026-01-19T12:00:00Z' }];
    const [c] = run(base({ rules: STRIPE, submitted }), [over], { billed: { a: 50 }, facts: unknown('given_back') }).discrepancies;
    expect(c!.recovery!.action).toBe('cancel');
    expect(c!.recovery!.text).toBe(`${advice('retry_new_identifier', -100, { rules: STRIPE, identifier: 'evt_d', unitsText: '10 units', receivedAt: Date.parse('2026-01-19T12:00:00Z') })} That the count is wrong is certain; what it changes on the invoice is not (the evidence says what is not known).`);
  });

  it('an amount that is nothing has no minus sign in the advice', () => {
    const [d] = run(base({ rules: STRIPE }), [draft({ cause: 'billed_next_period', key: 'k', measure: 'amount_minor', units: undefined, amountMinor: 0 })]).discrepancies;
    expect(d!.recovery!.text).toContain('Bill 0.00 USD by hand only if');
  });
});

describe('priceFindings: units the provider counted and no invoice bills', () => {
  const late = (key: string) => draft({ cause: 'usage_after_billing_ended', key, units: new D(50) });

  it('are the last units of its count: each one below the one before, from the count, not from the records', () => {
    const out = run(base(), [late('k1'), late('k2')], { billed: { a: 150 }, ledger: { a: 120 } }).discrepancies;
    expect(out.map((d) => [d.impact.amountMinor, d.impact.method])).toEqual([
      [250, "price(150) − price(100) with plan tiered: the provider's count includes these units, so they are priced as the last units of it"],
      [500, "price(100) − price(50) with plan tiered: the provider's count includes these units, so they are priced as the last units of it"],
    ]);
  });

  it('are priced the same when everything is priced again', () => {
    // A charge by hand of exactly what the never-sent event costs: the findings are certified and priced a second time.
    const charge: NormalizedInvoice = { id: 'in_2', customer: 'a', status: 'open', period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, currency: 'usd', totalMinor: 50, source: 'invoices.json', lines: [{ id: 'il_9', kind: 'other', origin: 'one_off', amountMinor: 50 }] };
    const out = run(base({ invoices: [charge] }), [late('k1'), late('k2'), draft({ key: 'k3', units: new D(10) })], { billed: { a: 150 }, ledger: { a: 120 } }).discrepancies;
    expect(out.map((d) => [d.impact.amountMinor, d.recovery?.text.startsWith('Check first what')])).toEqual([[250, false], [500, false], [50, true]]);
  });
});

describe('priceFindings: what is confirmed for a customer, held to what they owe in all', () => {
  const whole = (least: number, most = least): WholeOf => () => ({ least, most, give: 0, charged: 1000 });
  const said = (d: { confidence: string; notKnown?: unknown; evidence: { kind: string; ref: string; detail: string }[] }) => [d.confidence, d.notKnown, d.evidence.map((e) => `${e.kind} ${e.ref}: ${e.detail}`)];

  it('more missing than they lack in all: not confirmed, and why', () => {
    const [d] = run(base(), [draft({ units: new D(10) })], { billed: { a: 50 }, whole: whole(50) }).discrepancies;
    expect(said(d!)).toMatchInlineSnapshot(`
      [
        "potential",
        [
          "whole",
        ],
        [
          "not_known whole: potential, not confirmed: whether as much is owed in all is not known (the plan charges 10.50 for their records and they were invoiced 10.00, and what is found missing from their bill comes to 1.00)",
        ],
      ]
    `);
  });

  it('more too much than they paid over in all: not confirmed, and why', () => {
    const [d] = run(base(), [draft({ cause: 'retry_new_identifier', category: 'duplicate_usage', units: new D(-10), proof: 'usage_over' })], { billed: { a: 60 }, whole: whole(-50) }).discrepancies;
    expect(said(d!)).toMatchInlineSnapshot(`
      [
        "potential",
        [
          "whole",
        ],
        [
          "not_known whole: potential, not confirmed: whether as much is owed in all is not known (the plan charges 9.50 for their records and they were invoiced 10.00, and what is found too much on their bill comes to 1.00)",
        ],
      ]
    `);
  });

  it('as much missing as too much, on a bill that is right in all: both stay confirmed', () => {
    const out = run(base(), [draft({ key: '1', units: new D(10) }), draft({ key: '2', cause: 'retry_new_identifier', category: 'duplicate_usage', units: new D(-10), proof: 'usage_over' })], { billed: { a: 50 }, whole: whole(0) }).discrepancies;
    expect(out.map((d) => [d.impact.amountMinor, d.confidence])).toEqual([[100, 'confirmed'], [-100, 'confirmed']]);
  });
});

describe('priceFindings: amounts settled with the whole, and minimums on several subscriptions', () => {
  it('an amount worked out with the run as a whole replaces the one priced here, and says why it is not confirmed', () => {
    const d = draft({ units: new D(10) });
    const id = discrepancyId('missing_usage', 'a', period, 'k');
    const [f] = run(base({ amountsInTotal: { [id]: { amountMinor: 80, note: 'Shared with b.', unsure: 'the total is split by usage' } } }), [d], { billed: { a: 50 } }).discrepancies;
    expect([f!.confidence, f!.impact.amountMinor, f!.impact.method, f!.evidence]).toEqual(['potential', 80, expect.stringMatching(/ Shared with b\.$/), [{ kind: 'model', ref: 'the amount', detail: 'potential, not confirmed: the total is split by usage' }]]);
    // An amount not known here stays not known.
    const [n] = run(base({ amountsInTotal: { [id]: { amountMinor: 80, note: 'Shared with b.' } } }), [draft({ measure: 'amount_minor', units: undefined, amountMinor: null })]).discrepancies;
    expect([n!.impact.amountMinor, n!.impact.method]).toEqual([null, '']);
  });

  it('a minimum not charged, for a customer billed on several subscriptions, is only to investigate', () => {
    const minimum = (over: Partial<Draft> = {}) => draft({ category: 'pricing', cause: 'minimum', key: 'minimum', title: 'The minimum is not charged', measure: 'amount_minor', units: undefined, amountMinor: 500, proof: 'price_under', ...over });
    const apart = base({ billedApart: { a: { parts: ['sub_1', 'sub_2'] } } });
    const [d] = run(apart, [minimum()]).discrepancies;
    expect([d!.confidence, d!.title, d!.impact.amountMinor]).toEqual(['investigate', 'The minimum is not charged (to investigate: they are billed on several subscriptions, and each may have a minimum of its own)', 500]);
    expect(run(apart, [minimum({ confidence: 'investigate', proof: undefined })]).discrepancies[0]!.title).toBe('The minimum is not charged');
    expect(run(base(), [minimum()]).discrepancies[0]!.title).toBe('The minimum is not charged');
    expect(run(apart, [minimum({ key: 'base-fee', cause: 'base_fee' })]).discrepancies[0]!.title).toBe('The minimum is not charged');
  });
});
