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

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const periodEnd = Date.parse(period.end);
// 0.10 a unit up to 100, 0.05 beyond: a waterfall that crosses the tier shows where units are priced.
const plan = { name: 'tiered', model: { currency: 'usd', usage: { type: 'graduated' as const, tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf' as const, unitPrice: '0.05' }] } } };
const STRIPE = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
const base = (over: Partial<AssuranceInput> = {}): AssuranceInput => ({ period, plan, aggregation: 'sum', usage: [], detectedAt: '2026-01-20T00:00:00Z', ...over });
const draft = (over: Partial<Draft>): Draft => ({
  category: 'missing_usage', cause: 'never_sent', confidence: 'confirmed', customer: 'a', key: 'k', title: 't', expected: '1', actual: '0', measure: 'units', units: new D(1), evidence: [], ...over,
});
const m = (o: Record<string, number>) => new Map(Object.entries(o).map(([k, v]) => [k, new D(v)] as [string, Decimal]));
function run(input: AssuranceInput, drafts: Draft[], opts: { customers?: string[]; ledger?: Record<string, number>; billedSource?: 'provider' | 'invoice' | 'model' | null; billed?: Record<string, number>; closed?: string[] } = {}) {
  const ctx = createContext(input);
  ctx.drafts.push(...drafts);
  return priceFindings(ctx, opts.customers ?? [...new Set(drafts.map((d) => d.customer))], m(opts.ledger ?? {}), opts.billedSource === undefined ? 'provider' : opts.billedSource, m(opts.billed ?? {}), new Set(opts.closed ?? []));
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
      [100, '1.00', "price(100) − price(90) with plan tiered: this customer's usage findings are priced one after another in report order, starting from the provider usage (90), so tiers are applied where the units actually fall and the parts add up to the customer's total"],
      [100, '1.00', "price(120) − price(100) with plan tiered: this customer's usage findings are priced one after another in report order, starting from the provider usage (90), so tiers are applied where the units actually fall and the parts add up to the customer's total"],
    ]);
  });

  it('starts from the ledger when nothing was billed, and never prices below zero', () => {
    const out = run(base(), [draft({ units: new D(-5) })], { billedSource: null, ledger: { a: 2 }, billed: { a: 50 } }).discrepancies;
    expect(out[0]!.impact).toEqual({
      amountMinor: -20, amount: '-0.20', currency: 'usd', direction: 'over_billed',
      method: "price(0) − price(2) with plan tiered: this customer's usage findings are priced one after another in report order, starting from the ledger usage (2), so tiers are applied where the units actually fall and the parts add up to the customer's total",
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
    const usage = [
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
    const at = (key: string, cause = 'shared_identifier') => run(base({ rules }), [draft({ key, cause })], { billed: { a: 0 } }).discrepancies[0]!.recovery!;
    expect(at('evt_9:shared').identifier).toBe('evt_9');
    expect(at('evt_9:same-id').identifier).toBe('evt_9');
    expect(at('evt_9:quantity').identifier).toBe('evt_9');
    expect(at('evt_9:cus_x:from').identifier).toBe('evt_9');
    expect(at('evt_9:cus_x:to').identifier).toBe('evt_9');
    expect(at('evt_9:shared:x').identifier).toBe('evt_9:shared:x');
    for (const key of ['key', 'total', 'invoice', 'unmapped', 'currency', 'invoice-quantity', 'usage-amount', 'base-fee']) expect(at(key, 'never_sent'), key).not.toHaveProperty('identifier');
  });

  it('a duplicate: when the provider received it sets the cancel deadline (by identifier, or by key)', () => {
    const submitted = [
      { id: 'evt_d', customer: 'a', quantity: '1', timestamp: '2026-01-19T00:00:00Z', status: 'accepted', message: '', receivedAt: '2026-01-19T12:00:00Z' },
      { id: 'k2', customer: 'a', quantity: '1', timestamp: '2026-01-19T00:00:00Z', status: 'accepted', message: '', receivedAt: '2026-01-19T06:00:00Z' },
      { id: 'evt_x', customer: 'a', quantity: '1', timestamp: '2026-01-19T00:00:00Z', status: 'accepted', message: '' },
    ] as AssuranceInput['submitted'];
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
