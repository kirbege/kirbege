import { describe, expect, it } from 'vitest';
import { applyPreviousReport, discrepancyId, formatAssurance, formatAssuranceMarkdown, parseLedger, parseTestFile, submittedFromRecording, type AssuranceInput, type NormalizedInvoice, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
/** A ledger in the period: every row dated T (an undated row is never proof of this period's usage). */
const dated = (csv: string) => csv.split('\n').map((l, i) => (i === 0 ? `${l},timestamp` : `${l},${T}`)).join('\n');
const detectedAt = '2026-02-02T00:00:00Z';

// $0.10 per unit after 10 free units: price(u) = max(0, u − 10) × 10 cents. Easy to check by hand.
const file = parseTestFile({
  version: 1,
  meter: { eventName: 'api_calls', profile: 'stripe' },
  plans: { std: { currency: 'usd', includedUnits: 10, usage: { type: 'per_unit', unitPrice: '0.10' } } },
});
const plan = { name: 'std', model: { currency: 'usd', includedUnits: 10, usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };

const rec = (id: string, customer: string, quantity: string, extra: Partial<RecordedEvent> = {}): RecordedEvent => ({ id, customer, eventName: 'api_calls', quantity, timestamp: T, receivedAt: T, ...extra });
const base = (over: Partial<AssuranceInput>): AssuranceInput => ({ period, plan, aggregation: 'sum', usage: [], detectedAt, ...over });
const byCat = (r: ReturnType<typeof reconcileRevenue>, category: string) => r.discrepancies.filter((d) => d.category === category);

describe('reconcileRevenue: a difference sent again, larger, under an identifier already counted', () => {
  // The application sends "units since the last report" under an identifier made from where the last report ended.
  // Its first send of 100 was counted, but it never learned so; half an hour later it sent 130 under the same
  // identifier, the provider refused it as a duplicate, and the application took that as delivered.
  const usage = parseLedger(['customer,quantity,timestamp', `cus_a,100,${T}`, `cus_a,30,${T}`, `cus_a,25,${T}`, `cus_b,40,${T}`].join('\n'), 'ledger.csv');
  const sent = (id: string, customer: string, quantity: string, over: Partial<RecordedEvent> = {}) => rec(id, customer, quantity, over);
  const refused = (id: string, customer: string, quantity: string): RecordedEvent => ({ ...rec(id, customer, quantity), refused: { outcome: 'rejected', status: 400, ref: 'send.jsonl:3' } });
  const noAllowance = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
  const run = (recorded: RecordedEvent[]) => reconcileRevenue(base({ plan: noAllowance, usage, submitted: submittedFromRecording(file, recorded, period, 'send.jsonl'), submittedSource: 'send.jsonl' }));

  it('names the growth as not counted, as potential, and leaves the rest of the difference to investigate', () => {
    // cus_a: 100 counted, 130 refused (30 lost), then 20 of the last 25 sent: 5 more are missing with no explanation.
    const r = run([sent('org:0', 'cus_a', '100'), refused('org:0', 'cus_a', '130'), sent('org:130', 'cus_a', '20'), sent('b:0', 'cus_b', '40')]);
    expect(r.discrepancies.map((d) => [d.customer, d.cause, d.confidence, d.impact.amountMinor]).sort()).toEqual([
      ['cus_a', 'resend_grew', 'potential', 300],
      ['cus_a', 'unexplained', 'investigate', 50],
    ]);
    const d = r.discrepancies.find((x) => x.cause === 'resend_grew')!;
    expect(d.title).toBe('A send for cus_a repeated an identifier already counted, with more units than the first (org:0: 100 counted, 130 sent again): 30 units were not counted');
    expect(d.evidence.map((e) => e.detail)).toContain('cus_a: org:0 sent again at 2026-01-10T12:00:00Z with 130 units, after 100 were counted under it: not counted');
    expect(r.summary.byConfidence.confirmed).toBe(0);
    expect(formatAssurance(r)).toContain('1 customer had sends refused as duplicates that carried more units than the first');
  });

  it('says nothing when the repeat carried the same or less, was counted, or belongs to another customer', () => {
    const same = run([sent('org:0', 'cus_a', '100'), refused('org:0', 'cus_a', '100'), sent('org:100', 'cus_a', '55'), sent('b:0', 'cus_b', '40')]);
    expect(same.discrepancies).toEqual([]);
    const less = run([sent('org:0', 'cus_a', '100'), refused('org:0', 'cus_a', '60'), sent('org:100', 'cus_a', '50'), sent('b:0', 'cus_b', '40')]);
    expect(less.discrepancies.map((d) => d.cause)).toEqual(['unexplained']);
    const other = run([sent('org:0', 'cus_a', '100'), refused('org:0', 'cus_b', '130'), sent('org:100', 'cus_a', '50'), sent('b:0', 'cus_b', '40')]);
    expect(other.discrepancies.map((d) => d.cause)).toEqual(['unexplained']);
  });

  it('never explains more than the difference, and takes the largest repeat of an identifier once', () => {
    // Two refused repeats of one identifier (130, then 150): the growth is 50 at most, and the difference is 30.
    const r = run([sent('org:0', 'cus_a', '100'), refused('org:0', 'cus_a', '130'), refused('org:0', 'cus_a', '150'), sent('org:130', 'cus_a', '25'), sent('b:0', 'cus_b', '40')]);
    expect(r.discrepancies.map((d) => [d.cause, d.expected, d.actual, d.impact.amountMinor])).toEqual([['resend_grew', '155', '125', 300]]);
    expect(r.discrepancies[0]!.title).toContain('(org:0: 100 counted, 150 sent again): 30 units were not counted');
  });

  it('is found by the model too, when the send log has no answers: a repeat inside the provider\'s memory is a duplicate', () => {
    const r = run([sent('org:0', 'cus_a', '100'), sent('org:0', 'cus_a', '130'), sent('org:130', 'cus_a', '25'), sent('b:0', 'cus_b', '40')]);
    expect(r.discrepancies.map((d) => [d.cause, d.confidence, d.impact.amountMinor])).toEqual([['resend_grew', 'potential', 300]]);
  });
});

describe('reconcileRevenue: a meter that keeps the last value, sent a running total', () => {
  const lastFile = parseTestFile({ version: 1, meter: { eventName: 'api_calls', profile: 'stripe', aggregation: 'last' }, plans: { std: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } } });
  const lastPlan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
  const day = (d: string) => `2026-01-${d}T09:00:00Z`;
  const total = (id: string, customer: string, quantity: string, d: string): RecordedEvent => ({ id, customer, eventName: 'api_calls', quantity, timestamp: day(d), receivedAt: day(d) });
  // The ledger is the customer's running total in the provider's period. cus_a's application started its count again
  // on the 28th, three days before the period ended; cus_b's did not.
  const usage = parseLedger(['customer,quantity,timestamp', `cus_a,300,${day('10')}`, `cus_a,900,${day('27')}`, `cus_a,940,${day('28')}`, `cus_a,975,${day('30')}`, `cus_b,60,${day('20')}`].join('\n'), 'ledger.csv');
  const recorded = [total('auto:1', 'cus_a', '300', '10'), total('auto:2', 'cus_a', '900', '27'), total('auto:3', 'cus_a', '40', '28'), total('auto:4', 'cus_a', '75', '30'), total('auto:5', 'cus_b', '60', '20')];
  const r = reconcileRevenue(base({ plan: lastPlan, aggregation: 'last', usage, submitted: submittedFromRecording(lastFile, recorded, period, 'rec.jsonl'), submittedSource: 'rec.jsonl' }));

  it('names the fall as the cause of the shortfall, to investigate, with the fall as evidence', () => {
    expect(r.discrepancies.map((d) => [d.customer, d.cause, d.confidence, d.expected, d.actual])).toEqual([['cus_a', 'total_reset', 'investigate', '975', '75']]);
    const d = r.discrepancies[0]!;
    expect(d.title).toBe('The running total sent for cus_a fell from 900 to 40 at 2026-01-28T09:00:00Z, inside the period: the meter keeps the last value, so 900 units in the ledger are not in what it bills');
    expect(d.evidence.at(-1)).toEqual({ kind: 'submitted', ref: 'rec.jsonl', detail: 'cus_a: the total sent fell once inside the period (900 → 40 at 2026-01-28T09:00:00Z); the totals before the fall come to 900 units' });
    // An inferred amount: never counted as a confirmed loss.
    expect([r.summary.byConfidence.confirmed, r.summary.byConfidence.potential, r.summary.byConfidence.investigate]).toEqual([0, 0, 1]);
  });

  it('groups it under its own cause, with advice about where the count starts', () => {
    expect(r.groups.map((g) => [g.cause, g.findings])).toEqual([['total_reset', 1]]);
    expect(formatAssurance(r)).toContain("1 customer's running total fell before the period ended");
    expect(r.discrepancies[0]!.recovery?.action).toBe('investigate');
  });

  it('a total that only rises is compared as before', () => {
    const steady = reconcileRevenue(base({ plan: lastPlan, aggregation: 'last', usage, submitted: submittedFromRecording(lastFile, [total('auto:1', 'cus_a', '300', '10'), total('auto:2', 'cus_a', '900', '27'), total('auto:5', 'cus_b', '60', '20')], period, 'rec.jsonl'), submittedSource: 'rec.jsonl' }));
    expect(steady.discrepancies.map((d) => [d.customer, d.cause])).toEqual([['cus_a', 'unexplained']]);
  });
});

describe('reconcileRevenue: events matched one by one (ledger + recording)', () => {
  const usage = parseLedger(
    ['id,customer,quantity,timestamp', `e1,cus_a,5,${T}`, `e2,cus_a,5,${T}`, `e3,cus_a,4,${T}`, `e4,cus_a,5,${T}`, `b1,cus_b,10,${T}`].join('\n'),
    'ledger.csv',
  );
  const recorded = [
    rec('e1', 'cus_a', '5'),
    rec('e2', 'cus_a', '5'),
    rec('e2', 'cus_a', '5', { receivedAt: '2026-01-10T12:00:05Z' }), // a retry with the same identifier: deduplicated, fine
    // e3 never sent
    rec('e4', 'cus_a', '3'), // wrong quantity
    rec('e5', 'cus_a', '5'), // a retry of e1 under a NEW identifier: counted twice
    rec('b1', 'cus_a', '10'), // cus_b's usage billed to cus_a
  ];
  const r = reconcileRevenue(base({ usage, submitted: submittedFromRecording(file, recorded, period, 'rec.jsonl'), submittedSource: 'rec.jsonl' }));

  it('finds each kind of fault with the right confidence', () => {
    expect(r.discrepancies.map((d) => [d.customer, d.category, d.confidence, d.units])).toEqual([
      ['cus_a', 'missing_usage', 'confirmed', '4'],
      ['cus_a', 'quantity_mismatch', 'confirmed', '2'],
      ['cus_a', 'customer_attribution', 'potential', '-10'], // no invoice shows that they were charged for it
      ['cus_a', 'duplicate_usage', 'potential', '-5'],
      ['cus_b', 'customer_attribution', 'confirmed', '10'],
    ]);
  });

  it('prices findings at the margin so they add up to price(ledger) − price(billed)', () => {
    // cus_a billed 28 (5+5+3+5+10), ledger 19. Waterfall from 28: +4 → 32 (+40¢), +2 → 34 (+20¢), −10 → 24 (−100¢), −5 → 19 (−50¢).
    const a = r.discrepancies.filter((d) => d.customer === 'cus_a').map((d) => d.impact.amountMinor);
    expect(a).toEqual([40, 20, -100, -50]);
    expect(a.reduce((s, x) => s! + x!, 0)).toBe(90 - 180); // price(19) − price(28)
    // cus_b's 10 units fall inside its free allowance: the misattribution is real but costs cus_b nothing.
    const b = r.discrepancies.find((d) => d.customer === 'cus_b')!;
    expect(b.impact).toMatchObject({ amountMinor: 0, direction: 'none' });
    expect(b.severity).toBe('low');
  });

  it('keeps confirmed and potential exposure apart', () => {
    expect(r.summary).toMatchObject({
      confirmedUnderBilledMinor: 60,
      confirmedOverBilledMinor: 0,
      potentialUnderBilledMinor: 0,
      potentialOverBilledMinor: 150,
      investigateMinor: 0,
      byConfidence: { confirmed: 3, potential: 2, investigate: 0 },
    });
    expect(r.customers.find((c) => c.customer === 'cus_a')).toMatchObject({ ledgerUsage: '19', billedUsage: '28', billedSource: 'model', expectedChargeMinor: 90 });
  });

  it('explains everything at event level, so no unexplained difference is left', () => {
    expect(byCat(r, 'unexplained_difference')).toEqual([]);
  });

  it('cites the evidence', () => {
    const dup = byCat(r, 'duplicate_usage')[0]!;
    expect(dup.title).toMatch(/e5 repeats ledger event e1/);
    expect(dup.evidence.map((e) => e.ref)).toEqual(['e1', 'rec.jsonl #5']);
    expect(byCat(r, 'missing_usage')[0]!.title).toBe('Event e3 was never sent to the provider');
  });

  it('gives the same IDs on every run, so status can be tracked', () => {
    const again = reconcileRevenue(base({ usage, submitted: submittedFromRecording(file, recorded, period, 'rec.jsonl'), submittedSource: 'rec.jsonl', detectedAt: '2026-03-01T00:00:00Z' }));
    expect(again.discrepancies.map((d) => d.id)).toEqual(r.discrepancies.map((d) => d.id));
    expect(r.discrepancies[0]!.id).toBe(discrepancyId('missing_usage', 'cus_a', period, 'e3'));
    expect(new Set(r.discrepancies.map((d) => d.id)).size).toBe(r.discrepancies.length);
  });
});

describe('reconcileRevenue: provider totals', () => {
  const usage = parseLedger(['id,customer,quantity,timestamp', `a1,cus_a,5,${T}`, `a2,cus_a,5,${T}`].join('\n'), 'l');
  // a2 is sent 40 days after it happened: Stripe rejects events older than 35 days.
  const recorded = [rec('a1', 'cus_a', '5'), rec('a2', 'cus_a', '5', { receivedAt: '2026-02-19T12:00:00Z' })];
  const submitted = submittedFromRecording(file, recorded, period);

  it('a predicted drop stays potential without the provider\'s totals', () => {
    const r = reconcileRevenue(base({ usage, submitted }));
    expect(r.discrepancies.map((d) => [d.category, d.confidence])).toEqual([['delayed_usage', 'potential']]);
  });

  it('is confirmed when the provider\'s own total shows the shortfall', () => {
    const r = reconcileRevenue(base({ usage, submitted, providerTotals: { cus_a: '5' }, providerSource: 'stripe' }));
    expect(r.discrepancies.map((d) => [d.category, d.confidence])).toEqual([['delayed_usage', 'confirmed']]);
    expect(r.discrepancies[0]!.evidence.at(-1)).toMatchObject({ kind: 'provider_total' });
  });

  it('flags the model being wrong when the provider counted the event anyway', () => {
    const r = reconcileRevenue(base({ usage, submitted, providerTotals: { cus_a: '10' } }));
    expect(r.discrepancies.map((d) => [d.category, d.confidence])).toEqual([['delayed_usage', 'potential'], ['unexplained_difference', 'investigate']]);
    expect(r.discrepancies[1]!.title).toBe('5 units billed to cus_a beyond what the requests sent predict, and no event explains it');
    // Investigate items are sized but never counted as exposure.
    // The model's drop (worth 50¢ from the provider's 10) and the contradiction are both reported; neither is confirmed.
    expect(r.summary.potentialUnderBilledMinor).toBe(50);
    expect(r.summary.investigateMinor).toBe(50);
    expect(r.summary.confirmedUnderBilledMinor + r.summary.confirmedOverBilledMinor).toBe(0);
  });

  it('without events, a provider shortfall is confirmed missing usage', () => {
    const r = reconcileRevenue(base({
      usage: parseLedger(dated('customer,quantity\ncus_a,100\ncus_b,30'), 'l'),
      providerTotals: { cus_a: '80', cus_b: '30' },
    }));
    expect(r.discrepancies).toHaveLength(1);
    expect(r.discrepancies[0]).toMatchObject({ category: 'missing_usage', confidence: 'confirmed', customer: 'cus_a', expected: '100', actual: '80', units: '20' });
    expect(r.discrepancies[0]!.impact).toMatchObject({ amountMinor: 200, amount: '2.00', direction: 'under_billed' });
    expect(r.warnings).toEqual([]);
  });

  it('undated rows are never confirmed: they may belong to another period', () => {
    const r = reconcileRevenue(base({ usage: parseLedger('customer,quantity\ncus_a,100\ncus_b,30', 'l'), providerTotals: { cus_a: '80', cus_b: '30' } }));
    expect(r.discrepancies.map((d) => [d.customer, d.category, d.confidence, d.units])).toEqual([['cus_a', 'unexplained_difference', 'investigate', '20']]);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
    expect(r.warnings).toEqual(['2 ledger rows have no timestamp and were assumed to fall in the period; differences they could explain are reported to investigate, never as confirmed.']);
  });

  it('a customer with no provider total is unknown, not zero: to investigate, never confirmed', () => {
    const r = reconcileRevenue(base({ usage: parseLedger(dated('customer,quantity\ncus_a,100\ncus_b,30'), 'l'), providerTotals: { cus_b: '30' }, providerUnread: {} }));
    expect(r.discrepancies.map((d) => [d.customer, d.cause, d.confidence])).toEqual([['cus_a', 'provider_unread', 'investigate']]);
    expect(r.customers.find((c) => c.customer === 'cus_a')!.billedUsage).toBeNull();
    const said = reconcileRevenue(base({ usage: parseLedger(dated('customer,quantity\ncus_a,100'), 'l'), providerTotals: { cus_a: '0' }, providerUnread: { cus_a: 'no such Stripe customer' } }));
    expect(said.discrepancies[0]!.title).toMatch(/no such Stripe customer/);
    expect(said.summary.confirmedUnderBilledMinor).toBe(0);
  });

  it('respects a tolerance in units', () => {
    const r = reconcileRevenue(base({ usage: parseLedger(dated('customer,quantity\ncus_a,100'), 'l'), providerTotals: { cus_a: '99' }, tolerance: '1' }));
    expect(r.discrepancies).toEqual([]);
  });
});

describe('reconcileRevenue: ledger handling', () => {
  it('ignores non-billable rows and rows outside the period', () => {
    const usage = parseLedger(
      ['customer,quantity,timestamp,billable', `cus_a,50,${T},true`, `cus_a,500,${T},false`, 'cus_a,7,2026-02-01T00:00:00Z,', 'cus_a,9,2025-12-31T23:59:59Z,'].join('\n'),
      'l',
    );
    const r = reconcileRevenue(base({ usage, providerTotals: { cus_a: '50' } }));
    expect(r.customers[0]).toMatchObject({ ledgerUsage: '50', billedUsage: '50' });
    expect(r.discrepancies).toEqual([]);
  });

  it('falls back to totals when the ledger IDs are not the identifiers sent', () => {
    const usage = parseLedger(`id,customer,quantity,timestamp\nrow-1,cus_a,15,${T}`, 'l');
    const r = reconcileRevenue(base({ usage, submitted: submittedFromRecording(file, [rec('evt_x', 'cus_a', '12')], period) }));
    expect(r.warnings.join(' ')).toMatch(/No ledger ID matches/);
    expect(r.discrepancies.map((d) => [d.category, d.confidence, d.units])).toEqual([['unexplained_difference', 'investigate', '3']]);
  });

  it('rejects a billable value it cannot read', () => {
    expect(() => parseLedger('customer,quantity,billable\ncus_a,1,maybe', 'l')).toThrow(/billable "maybe"/);
  });
});

describe('reconcileRevenue: invoices', () => {
  // Graduated: 10¢ for the first 100 units, 5¢ after; $20 base fee.
  const tiered = { name: 'tiered', model: { currency: 'usd', baseFee: '20', usage: { type: 'graduated' as const, tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf' as const, unitPrice: '0.05' }] } } };
  const inv = (customer: string, quantity: string, usageMinor: number, extra: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({
    id: `in_${customer}`, customer, period, currency: 'usd', source: 'test',
    lines: [{ id: 'il_base', kind: 'base_fee', amountMinor: 2000 }, { id: 'il_usage', kind: 'usage', quantity, amountMinor: usageMinor }],
    totalMinor: 2000 + usageMinor, ...extra,
  });
  const usage = parseLedger(dated('customer,quantity\ncus_a,150\ncus_b,60\ncus_c,10\ncus_d,40'), 'l');
  const r = reconcileRevenue(base({
    plan: tiered,
    usage,
    providerTotals: { cus_a: '150', cus_b: '60', cus_c: '10', cus_d: '40' },
    invoices: [
      inv('cus_a', '150', 1500), // flat 10¢: should be 100×10¢ + 50×5¢ = 12.50
      inv('cus_b', '50', 500), // invoiced 50 of the 60 units the provider counted
      inv('cus_d', '40', 0), // usage line at zero
      inv('cus_x', '1', 10, { period: { start: '2026-03-01T00:00:00Z', end: '2026-04-01T00:00:00Z' } }), // another period: ignored
    ],
  }));

  it('re-prices the invoice\'s own quantity with the plan', () => {
    const p = byCat(r, 'pricing');
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ customer: 'cus_a', confidence: 'confirmed', expected: '1250', actual: '1500', measure: 'amount_minor' });
    expect(p[0]!.impact).toMatchObject({ amountMinor: -250, amount: '-2.50', direction: 'over_billed' });
    expect(p[0]!.impact.method).toContain('Tier 1');
  });

  it('flags an invoice quantity that differs from the provider\'s count', () => {
    const q = byCat(r, 'invoice_quantity')[0]!;
    expect(q).toMatchObject({ customer: 'cus_b', confidence: 'confirmed', expected: '60', actual: '50' });
    expect(q.impact.amountMinor).toBe(100); // price(60) − price(50) = 10 × 10¢
  });

  it('flags usage that was never charged', () => {
    const o = byCat(r, 'unbilled_overage')[0]!;
    expect(o).toMatchObject({ customer: 'cus_d', expected: '400', actual: '0' });
    expect(o.impact.amountMinor).toBe(400);
  });

  it('flags a customer with usage but no invoice as potential, priced at the plan, never confirmed', () => {
    const m = byCat(r, 'missing_invoice')[0]!;
    expect(m).toMatchObject({ customer: 'cus_c', confidence: 'potential' });
    expect(m.impact).toMatchObject({ amountMinor: 2100, direction: 'under_billed' });
    expect(m.impact.method).toMatch(/Potential: the invoice may not be issued yet/);
    expect(m.title).toMatch(/charges 21.00 USD/);
  });

  it('totals confirmed exposure by direction', () => {
    expect(r.summary.confirmedUnderBilledMinor).toBe(500);
    expect(r.summary.confirmedOverBilledMinor).toBe(250);
    expect(r.customers.map((c) => c.customer)).toEqual(['cus_a', 'cus_b', 'cus_c', 'cus_d']);
  });

  it('flags a wrong base fee and a wrong currency', () => {
    const r2 = reconcileRevenue(base({
      plan: tiered,
      usage: parseLedger(dated('customer,quantity\ncus_a,10\ncus_b,10'), 'l'),
      invoices: [
        { ...inv('cus_a', '10', 100), lines: [{ id: 'b', kind: 'base_fee', amountMinor: 2500 }, { id: 'u', kind: 'usage', quantity: '10', amountMinor: 100 }] },
        inv('cus_b', '10', 100, { currency: 'eur' }),
      ],
    }));
    expect(r2.discrepancies.map((d) => [d.customer, d.category, d.confidence, d.impact.amountMinor])).toEqual([
      ['cus_a', 'pricing', 'confirmed', -500],
      ['cus_b', 'pricing', 'investigate', null],
    ]);
  });

  it('compares the minimum top-up, and says how much discounts and credits took off', () => {
    const withMin = { name: 'min', model: { currency: 'usd', minimumCharge: '50', usage: { type: 'per_unit' as const, unitPrice: '1' } } };
    const ledger = parseLedger(dated('customer,quantity\ncus_a,10\ncus_b,10\ncus_c,10\ncus_d,80'), 'l');
    const line = (c: string, extra: NormalizedInvoice['lines']) => ({ id: `in_${c}`, customer: c, period, currency: 'usd', source: 'test', totalMinor: 0,
      lines: [{ id: 'u', kind: 'usage' as const, quantity: c === 'cus_d' ? '80' : '10', amountMinor: c === 'cus_d' ? 8000 : 1000 }, ...extra] });
    const r4 = reconcileRevenue(base({
      plan: withMin, usage: ledger,
      invoices: [
        line('cus_a', [{ id: 'm', kind: 'minimum', amountMinor: 4000 }, { id: 'd', kind: 'discount', amountMinor: -500 }]), // right: 10 + 40 = 50
        line('cus_b', [{ id: 'm', kind: 'minimum', amountMinor: 3000 }]), // 10 short
        line('cus_c', [{ id: 'c', kind: 'credit', amountMinor: -250 }]), // no minimum line at all
        line('cus_d', []), // above the minimum: nothing due
      ],
    }));
    expect(r4.discrepancies.map((d) => [d.customer, d.cause, d.confidence, d.impact.amountMinor])).toEqual([
      ['cus_b', 'minimum', 'confirmed', 1000],
      ['cus_c', 'minimum', 'potential', 4000],
    ]);
    expect(r4.notChecked.join(' ')).toContain('these invoices carry discounts 5.00 and credits 2.50 USD');
  });

  it('uses invoice usage as what was billed when nothing else is given', () => {
    const r3 = reconcileRevenue(base({ plan: tiered, usage: parseLedger(dated('customer,quantity\ncus_a,150'), 'l'), invoices: [inv('cus_a', '120', 1100)] }));
    expect(r3.discrepancies.map((d) => [d.category, d.units ?? d.expected, d.impact.amountMinor])).toEqual([
      ['missing_usage', '30', 150], // price(150) − price(120) = 30 × 5¢
    ]);
  });
});

describe('applyPreviousReport', () => {
  const usage = parseLedger(dated('customer,quantity\ncus_a,100\ncus_b,50'), 'l');
  const first = reconcileRevenue(base({ usage, providerTotals: { cus_a: '80', cus_b: '40' } }));

  it('keeps status, note and first detection for the same finding; lists findings that went away', () => {
    const marked = { ...first, discrepancies: first.discrepancies.map((d) => (d.customer === 'cus_a' ? { ...d, status: 'resolved' as const, note: 'backfilled' } : d)) };
    const second = reconcileRevenue(base({ usage, providerTotals: { cus_a: '80', cus_b: '50' }, detectedAt: '2026-03-01T00:00:00Z' }));
    const merged = applyPreviousReport(second, marked);
    expect(merged.discrepancies).toHaveLength(1);
    expect(merged.discrepancies[0]).toMatchObject({ customer: 'cus_a', status: 'resolved', note: 'backfilled', detectedAt });
    expect(merged.noLongerDetected).toEqual([first.discrepancies.find((d) => d.customer === 'cus_b')!.id]);
    const text = formatAssurance(merged);
    expect(text).toContain('1 discrepancy marked resolved or ignored is not shown');
    expect(text).toContain('No longer detected');
  });
});

describe('formatAssurance', () => {
  it('leads with money, separates confirmed from potential, and says what was not checked', () => {
    const r = reconcileRevenue(base({ usage: parseLedger(dated('customer,quantity\ncus_a,100'), 'l'), providerTotals: { cus_a: '80' }, providerSource: 'stripe meter mtr_1' }));
    const text = formatAssurance(r);
    expect(text).toContain('Confirmed, not billed     2.00 USD');
    expect(text).toContain('[high] Confirmed · Missing usage · cus_a · not billed 2.00 USD');
    expect(text).toContain('Not compared:');
    expect(text).toContain('Invoices: none were given.');
  });
});

describe('reconcileRevenue: per-customer plans and line periods', () => {
  const cheap = { name: 'cheap', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.01' } } };

  it('prices each customer with their own plan', () => {
    const r = reconcileRevenue(base({
      usage: parseLedger(dated('customer,quantity\ncus_a,100\ncus_b,100'), 'l'),
      providerTotals: { cus_a: '50', cus_b: '50' },
      customerPlans: { cus_b: cheap },
    }));
    // cus_a on std: price(100) − price(50) = 50 × 10¢. cus_b on cheap: 50 × 1¢.
    expect(r.discrepancies.map((d) => [d.customer, d.impact.amountMinor])).toEqual([['cus_a', 500], ['cus_b', 50]]);
    expect(r.customers.map((c) => c.plan)).toEqual(['std', 'cheap']);
    expect(r.notChecked.join(' ')).toMatch(/1 customer has no known plan and is priced with "std" \(cus_a\)/);
  });

  it('refuses to add up different currencies', () => {
    expect(() => reconcileRevenue(base({ usage: [], customerPlans: { x: { name: 'eur', model: { currency: 'eur', usage: { type: 'per_unit', unitPrice: '1' } } } } })))
      .toThrow(/one currency per run/);
  });

  it('uses only the invoice lines whose own period is this one (usage in arrears, fees in advance)', () => {
    const plan2 = { name: 'p', model: { currency: 'usd', baseFee: '10', usage: { type: 'per_unit' as const, unitPrice: '1' } } };
    const feb = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
    const dec = { start: '2025-12-01T00:00:00Z', end: '2026-01-01T00:00:00Z' };
    const invoices: NormalizedInvoice[] = [
      // Issued Jan 1: December usage + January base fee.
      { id: 'in_jan1', customer: 'cus_a', period: dec, currency: 'usd', source: 't', totalMinor: 1500, lines: [
        { id: 'u', kind: 'usage', quantity: '5', amountMinor: 500, period: dec }, { id: 'b', kind: 'base_fee', amountMinor: 1000, period },
      ] },
      // Issued Feb 1: January usage + February base fee.
      { id: 'in_feb1', customer: 'cus_a', period, currency: 'usd', source: 't', totalMinor: 1700, lines: [
        { id: 'u', kind: 'usage', quantity: '7', amountMinor: 700, period }, { id: 'b', kind: 'base_fee', amountMinor: 1000, period: feb },
      ] },
    ];
    const r = reconcileRevenue(base({ plan: plan2, usage: parseLedger(dated('customer,quantity\ncus_a,7'), 'l'), invoices }));
    expect(r.discrepancies).toEqual([]);
    expect(r.customers[0]).toMatchObject({ invoicedUsage: '7', invoicedTotalMinor: 1700 }); // January's usage + January's fee
  });

  it('warns when an invoice line spans a different period', () => {
    const r = reconcileRevenue(base({
      usage: parseLedger(dated('customer,quantity\ncus_a,7'), 'l'),
      invoices: [{ id: 'in_x', customer: 'cus_a', period, currency: 'usd', source: 't', totalMinor: 0, lines: [
        { id: 'u', kind: 'usage', quantity: '7', amountMinor: 0, period: { start: '2026-01-15T00:00:00Z', end: '2026-02-15T00:00:00Z' } },
      ] }],
    }));
    expect(r.warnings.join(' ')).toMatch(/not inside the reconciliation period/);
  });
});

describe('formatAssuranceMarkdown and new findings', () => {
  it('lists new findings since the previous run, largest impact first', () => {
    const usage = parseLedger(dated('customer,quantity\ncus_a,100\ncus_b,50\ncus_c,7'), 'l');
    const first = reconcileRevenue(base({ usage, providerTotals: { cus_a: '100', cus_b: '40', cus_c: '7' } }));
    const second = applyPreviousReport(reconcileRevenue(base({ usage, providerTotals: { cus_a: '20', cus_b: '40', cus_c: '7' } })), first);
    expect(second.newSincePrevious).toEqual([second.discrepancies.find((d) => d.customer === 'cus_a')!.id]);
    const md = formatAssuranceMarkdown(second);
    expect(md).toContain('| **Confirmed** | **0.00 USD** | **9.00 USD** |');
    expect(md).toContain('**1 new since the last run**');
    const rows = md.split('\n').filter((l) => l.startsWith('| high'));
    expect(rows[0]).toContain('| cus_a | 8.00 USD not billed | 🆕 ');
    expect(rows[1]).toContain('| cus_b | 1.00 USD not billed | The provider');
    expect(formatAssurance(second)).toContain('cus_a · not billed 8.00 USD · NEW');
  });

  it('escapes table cells and says when all is clear', () => {
    const r = reconcileRevenue(base({ usage: parseLedger(dated('customer,quantity\ncus|x,5'), 'l'), providerTotals: { 'cus|x': '5' } }));
    expect(formatAssuranceMarkdown(r)).toContain('No open discrepancies across 1 customer');
    const bad = reconcileRevenue(base({ usage: parseLedger(dated('customer,quantity\ncus|x,50'), 'l'), providerTotals: { 'cus|x': '5' } }));
    expect(formatAssuranceMarkdown(bad)).toContain('| cus\\|x |');
  });
});

describe('reconcileRevenue: events sharing an identifier', () => {
  // An ID generator that repeats itself: three distinct images, one transaction ID.
  const usage = parseLedger(['id,customer,quantity,timestamp', `tx-1,cus_a,20,${T}`, 'tx-1,cus_a,20,2026-01-10T12:00:01Z', 'tx-1,cus_a,20,2026-01-10T12:00:02Z', `tx-2,cus_a,20,${T}`].join('\n'), 'l');
  const recorded = [rec('tx-1', 'cus_a', '20'), rec('tx-1', 'cus_a', '20', { receivedAt: '2026-01-10T12:01:00Z' }), rec('tx-1', 'cus_a', '20', { receivedAt: '2026-01-10T12:02:00Z' }), rec('tx-2', 'cus_a', '20')];
  const submitted = submittedFromRecording(file, recorded, period);

  it('reports the dropped events as missing usage and prices them', () => {
    const r = reconcileRevenue(base({ usage, submitted }));
    expect(r.discrepancies).toHaveLength(1);
    expect(r.discrepancies[0]).toMatchObject({
      category: 'missing_usage', confidence: 'potential', units: '40', expected: '60', actual: '20',
      title: '3 usage events share identifier tx-1; the provider keeps 1 and drops 2 as duplicates',
    });
    expect(r.discrepancies[0]!.impact.amountMinor).toBe(400); // 40 units at 10¢, all above the allowance
    expect(r.warnings).toEqual([]);
  });

  it('is confirmed when the provider\'s total shows the shortfall', () => {
    const r = reconcileRevenue(base({ usage, submitted, providerTotals: { cus_a: '40' } }));
    expect(r.discrepancies.map((d) => [d.category, d.confidence])).toEqual([['missing_usage', 'confirmed']]);
  });

  it('events never sent under a shared identifier are confirmed missing together', () => {
    const r = reconcileRevenue(base({ usage, submitted: submittedFromRecording(file, [rec('tx-2', 'cus_a', '20')], period) }));
    expect(r.discrepancies[0]).toMatchObject({ category: 'missing_usage', confidence: 'confirmed', units: '60', title: '3 events with identifier tx-1 were never sent to the provider' });
  });
});

describe('reconcileRevenue: rows repeated exactly in the ledger', () => {
  // Same ID, customer, quantity and time: an export that repeats rows (nothing lost) or distinct usage under an ID that
  // repeats (lost). Neither the ledger nor the provider's count tells them apart, so they are never confirmed.
  const row = `tx-1,cus_a,20,${T}`;
  const usage = parseLedger(['id,customer,quantity,timestamp', row, row, `tx-2,cus_a,20,${T}`].join('\n'), 'l');
  it('sent once and counted once: potential, and a provider total that matches the repeat does not confirm it', () => {
    const submitted = submittedFromRecording(file, [rec('tx-1', 'cus_a', '20'), rec('tx-2', 'cus_a', '20')], period);
    const r = reconcileRevenue(base({ usage, submitted, providerTotals: { cus_a: '40' } }));
    expect(r.discrepancies.map((d) => [d.cause, d.confidence, d.units])).toEqual([['ledger_duplicate', 'potential', '20']]);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
  });
  it('never sent: one event is confirmed missing, the repeat is potential', () => {
    const r = reconcileRevenue(base({ usage, submitted: submittedFromRecording(file, [rec('tx-2', 'cus_a', '20')], period) }));
    expect(r.discrepancies.map((d) => [d.cause, d.confidence, d.units])).toEqual([['never_sent', 'confirmed', '20'], ['ledger_duplicate', 'potential', '20']]);
  });
  it('without a send log, the shortfall the repeats could explain is potential and the rest confirmed', () => {
    const r = reconcileRevenue(base({ usage: parseLedger(['id,customer,quantity,timestamp', row, row, `tx-2,cus_a,20,${T}`, `tx-3,cus_a,15,${T}`].join('\n'), 'l'), providerTotals: { cus_a: '40' } }));
    expect(r.discrepancies.map((d) => [d.cause, d.confidence, d.units])).toEqual([['ledger_duplicate', 'potential', '20'], ['provider_shortfall', 'confirmed', '15']]);
  });
});

describe('reconcileRevenue: events sent under another identifier', () => {
  const usage = parseLedger(['id,customer,quantity,timestamp', `e1,cus_a,20,${T}`, `e2,cus_a,30,${T}`].join('\n'), 'l');

  it('is not reported as never sent when the same usage went out under a new identifier', () => {
    // The first attempt never reached the provider; the retry made a new identifier.
    const r = reconcileRevenue(base({ usage, submitted: submittedFromRecording(file, [rec('e1-retry2', 'cus_a', '20'), rec('e2', 'cus_a', '30')], period) }));
    expect(r.discrepancies.map((d) => [d.category, d.confidence, d.impact.amountMinor])).toEqual([['identifier_mismatch', 'investigate', 0]]);
    expect(r.discrepancies[0]!.title).toMatch(/Event e1 was sent under identifier e1-retry2 instead/);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
  });

  it('a lost response retried under a new identifier is a double count', () => {
    const r = reconcileRevenue(base({ usage, submitted: submittedFromRecording(file, [rec('e1', 'cus_a', '20'), rec('e1-retry2', 'cus_a', '20'), rec('e2', 'cus_a', '30')], period) }));
    expect(r.discrepancies.map((d) => [d.category, d.confidence, d.units])).toEqual([['duplicate_usage', 'potential', '-20']]);
  });
});

describe('findings grouped by cause', () => {
  it('one ID generator bug is one cause, however many findings it makes', () => {
    const rows = ['id,customer,quantity,timestamp'];
    const recorded = [];
    for (let i = 1; i <= 4; i++) {
      rows.push(`tx-${i},cus_a,10,${T}`, `tx-${i},cus_a,10,2026-01-10T12:00:0${i}Z`); // each identifier used twice, by distinct events
      recorded.push(rec(`tx-${i}`, 'cus_a', '10'), rec(`tx-${i}`, 'cus_a', '10', { receivedAt: '2026-01-10T12:00:09Z' }));
    }
    const r = reconcileRevenue(base({ usage: parseLedger(rows.join('\n'), 'l'), submitted: submittedFromRecording(file, recorded, period) }));
    expect(r.discrepancies).toHaveLength(4);
    expect(new Set(r.discrepancies.map((d) => d.group)).size).toBe(1);
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]).toMatchObject({
      cause: 'shared_identifier', findings: 4, customers: 1, potentialMinor: 400,
      title: '4 identifiers were each used by several events, so the extra events were dropped (cus_a)',
    });
    expect(r.groups[0]!.advice).toMatch(/Derive identifiers from the event itself/);
    const text = formatAssurance(r);
    expect(text).toContain('Causes, largest first:\n  1. [medium] 4 identifiers were each used by several events');
    expect(text).toContain('→ Your ID generator repeated itself');
    expect(formatAssuranceMarkdown(r)).toContain('**Causes**');
  });

  it('different causes are different groups, largest confirmed money first, with stable IDs', () => {
    const r = reconcileRevenue(base({ usage: parseLedger(dated('customer,quantity\ncus_a,100\ncus_b,50'), 'l'), providerTotals: { cus_a: '80', cus_b: '50' }, invoices: [] }));
    expect(r.groups.map((g) => g.cause)).toEqual(['provider_shortfall', 'missing_invoice']); // confirmed money before unpriced
    expect(r.groups[0]!.title).toBe('1 customer was billed for less usage than your records show (cus_a)');
    const again = reconcileRevenue(base({ usage: parseLedger(dated('customer,quantity\ncus_a,100\ncus_b,50'), 'l'), providerTotals: { cus_a: '80', cus_b: '50' }, invoices: [] }));
    expect(again.groups[0]!.id).toBe(r.groups[0]!.id);
  });
});

describe('reconcileRevenue: invoices already finalized, and periods not over yet', () => {
  const LAGO = { provider: 'lago', maxEventAgeDays: 3650, cancelWindowHours: null, lateArrivalGraceSeconds: 0 };
  const usage = parseLedger(dated('customer,quantity\ncus_a,100\ncus_b,50'), 'l');
  const finalized = (customer: string, quantity: string, status = 'finalized'): NormalizedInvoice => ({
    id: `in_${customer}`, customer, period, currency: 'usd', source: 'test', status,
    lines: [{ id: 'u', kind: 'usage', quantity, amountMinor: (Number(quantity) - 10) * 10, period: { start: period.start, end: '2026-01-20T14:21:12Z' } }],
    totalMinor: (Number(quantity) - 10) * 10,
  });

  // Lago, measured on a real instance: a terminated subscription is invoiced at once, mid-period. Usage sent
  // after that is not billed on it, so "send it again before the period ends" would be wrong advice.
  it('does not advise sending usage again once its invoice is finalized', () => {
    const r = reconcileRevenue(base({ usage, rules: LAGO, detectedAt: '2026-01-21T00:00:00Z', providerTotals: { cus_a: '80', cus_b: '50' }, invoices: [finalized('cus_a', '80'), finalized('cus_b', '50')] }));
    const d = byCat(r, 'missing_usage')[0]!;
    expect(d.recovery).toMatchObject({ action: 'invoice_item' });
    expect(d.recovery!.deadline).toBeUndefined();
    expect(d.recovery!.text).toBe('Too late to send it the normal way: Lago has already finalized the invoice for this period, so usage sent now is not billed on it. Bill 2.00 USD by hand, as a one-off charge on the next invoice for cus_a.');
  });

  it('still advises sending it while the invoice is a draft', () => {
    const r = reconcileRevenue(base({ usage, rules: LAGO, detectedAt: '2026-01-21T00:00:00Z', providerTotals: { cus_a: '80', cus_b: '50' }, invoices: [finalized('cus_a', '80', 'draft'), finalized('cus_b', '50', 'draft')] }));
    expect(byCat(r, 'missing_usage')[0]!.recovery).toMatchObject({ action: 'resend', deadline: '2026-02-01T00:00:00Z' });
  });

  it('does not flag missing invoices before the period ends, and says so', () => {
    const r = reconcileRevenue(base({ usage, detectedAt: '2026-01-21T00:00:00Z', providerTotals: { cus_a: '100', cus_b: '50' }, invoices: [] }));
    expect(byCat(r, 'missing_invoice')).toEqual([]);
    expect(r.notChecked).toContain('Invoices for 2 customers: the period has not ended, so their usage is not invoiced yet.');
    const after = reconcileRevenue(base({ usage, providerTotals: { cus_a: '100', cus_b: '50' }, invoices: [] }));
    expect(byCat(after, 'missing_invoice')).toHaveLength(2);
    // Counting customers already says how many: no "across 2 customers" after it.
    expect(after.groups[0]!.title).toBe('2 customers have billable usage but no invoice for the period');
  });
});
