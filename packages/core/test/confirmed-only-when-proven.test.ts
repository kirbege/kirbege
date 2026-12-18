/**
 * A finding is confirmed only when everything its proof needs is known (src/proof.ts). For each kind of proof: a run in
 * which the finding is confirmed, and the same run with one needed thing taken away through the inputs, which makes it
 * potential and says what is missing. A fact added to NEEDS with no case here fails the first test (2026-12-16).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCorrections, countShown, COUNT_ONLY, decide, FACTS, FILES_SAY, NEEDS, nothingKnown, parseLedger, reconcileRevenue, reconcileRevenueByDimension, reportSchema, type AssuranceInput, type Fact, type Facts, type NormalizedInvoice, type NormalizedInvoiceLine, type Proof, type SourceSays } from '../src/index.js';

const JAN = '2026-01-01T00:00:00Z', FEB = '2026-02-01T00:00:00Z', T = '2026-01-10T12:00:00Z';
const period = { start: JAN, end: FEB };
const plan = { name: 'std', model: { currency: 'usd', baseFee: '20', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };

/** As Stripe's readers state it: the count says nothing of billing, the invoices of everything but when they bill nothing. */
const USAGE: SourceSays = { tried: true, subscriptions: 'a meter counts whether or not a subscription is billed', ...COUNT_ONLY };
const INVOICES: SourceSays = { tried: true, subscriptions: 'only usage lines show when a customer was billed', givenBack: true, discounts: true, credit: true };
const says = { usage: USAGE, invoices: INVOICES };
/** The same prices, said as volume tiers. */
const byVolume = { ...plan, model: { ...plan.model, usage: { type: 'volume' as const, tiers: [{ upTo: '100000', unitPrice: '0.10' }, { upTo: 'inf' as const, unitPrice: '0.10' }] } } };

const line = (quantity: number, over: Partial<NormalizedInvoiceLine> = {}): NormalizedInvoiceLine => ({ id: 'u', kind: 'usage', quantity: String(quantity), amountMinor: quantity * 10, ...over });
const fee: NormalizedInvoiceLine = { id: 'f', kind: 'base_fee', amountMinor: 2000 };
const invoice = (customer: string, lines: NormalizedInvoiceLine[], over: Partial<NormalizedInvoice> = {}): NormalizedInvoice =>
  ({ id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', lines, totalMinor: lines.reduce((s, l) => s + l.amountMinor, 0), ...over });
const ledger = (rows: string[]) => parseLedger(['id,customer,quantity,timestamp', ...rows].join('\n'), 'ledger.csv');

/** `a` is the customer the finding is about. `ok` used, was counted and was billed the same 500 units. */
const run = (o: { a: string[]; counted: number; lines: NormalizedInvoiceLine[]; over?: Partial<NormalizedInvoice>; input?: Partial<AssuranceInput> }) => reconcileRevenue({
  period, plan, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z', says,
  usage: ledger([...o.a, `ok1,ok,500,${T}`]), providerTotals: { a: String(o.counted), ok: '500' }, providerSource: 'meter',
  invoices: [invoice('a', o.lines, o.over), invoice('ok', [fee, line(500)])], ...o.input,
});
type Run = Parameters<typeof run>[0];
const found = (o: Run) => run(o).discrepancies.filter((d) => d.customer === 'a');

/** For each proof, a run that confirms one finding. */
const BASE: Record<Proof, Run> = {
  usage_under: { a: [`e1,a,1000,${T}`], counted: 900, lines: [fee, line(900)] },
  usage_over: { a: [`e1,a,1000,${T}`], counted: 1100, lines: [fee, line(1100)], input: {
    // Sent once with a larger quantity than was recorded: the send log shows what the 100 more are.
    submitted: [{ id: 'e1', customer: 'a', quantity: '1100', timestamp: T, status: 'counted', message: 'counted', ref: 'e1', receivedAt: T }, { id: 'ok1', customer: 'ok', quantity: '500', timestamp: T, status: 'counted', message: 'counted', ref: 'ok1', receivedAt: T }], submittedSource: 'send.jsonl',
  } },
  quantity_under: { a: [`e1,a,1000,${T}`], counted: 1000, lines: [fee, line(900)] },
  quantity_over: { a: [`e1,a,1000,${T}`], counted: 1000, lines: [fee, line(1100)] },
  price_under: { a: [`e1,a,1000,${T}`], counted: 1000, lines: [fee, line(1000, { amountMinor: 8000 })] },
  price_over: { a: [`e1,a,1000,${T}`], counted: 1000, lines: [fee, line(1000, { amountMinor: 12000 })] },
};
const AMOUNT: Record<Proof, number> = { usage_under: 1000, usage_over: -1000, quantity_under: 1000, quantity_over: -1000, price_under: 2000, price_over: -2000 };

const inTens = (l: NormalizedInvoiceLine): NormalizedInvoiceLine => (l.quantity === undefined ? l : { ...l, quantity: String(Number(l.quantity) / 10) });
const unplaced: NormalizedInvoiceLine = { id: 'x', kind: 'other', description: 'Usage', quantity: '40', amountMinor: 400, unmatchedUsage: 'unknown' };

/** Takes one thing away. The finding stays, and is not confirmed. */
const WITHOUT: Record<Fact, (o: Run, proof: Proof) => Run> = {
  // The records name the customer by another ID than everybody on the provider's side: not shown by this run, so taken from the decision itself below.
  customer: (o) => o,
  // Nobody's totals agree any more, and no event was sent as recorded. Of the invoice: it is in tens, at the right price.
  unit: (o, proof) => (proof.startsWith('usage') ? { ...o, input: { ...o.input, providerTotals: { a: String(o.counted), ok: '310' }, invoices: [invoice('a', o.lines), invoice('ok', [fee, line(310)])], ...(o.input?.submitted ? { submitted: o.input.submitted.filter((e) => e.customer === 'a') } : {}) } } : {
    ...o, lines: o.lines.map(inTens), input: { ...o.input, providerTotals: { a: String(o.counted / 10), ok: '50' }, invoices: [invoice('a', o.lines.map(inTens)), invoice('ok', [fee, inTens(line(500))])] },
  }),
  time: (o) => ({ ...o, a: o.a.map((r) => r.replace(T, '')) }),
  // A usage line for a part of the month, and nothing that says when the rest of their usage was.
  subscribed: (o) => ({ ...o, lines: [fee] }),
  counted: (o) => ({ ...o, input: { ...o.input, providerUnread: { a: 'the count could not be read in full' } } }),
  elsewhere: (o) => ({ ...o, lines: [...o.lines, unplaced] }),
  charged: (o) => ({ ...o, lines: [fee] }),
  invoiced: (o) => ({ ...o, lines: [...o.lines, unplaced] }),
  final: (o) => ({ ...o, over: { status: 'draft' } }),
  plan: (o) => ({ ...o, input: { ...o.input, priceUnknown: { a: 'two plans fit them' } } }),
  discount: (o) => ({ ...o, lines: [...o.lines, { id: 'd', kind: 'discount', amountMinor: -300, discountOn: 'usage' }] }),
  credit: (o) => ({ ...o, lines: [...o.lines, { id: 'c', kind: 'credit', amountMinor: -300 }] }),
  given_back: (o) => ({ ...o, over: { creditNotesMinor: 300 } }),
  // Topped up to a minimum that covers it. The other way: what they were charged is less than their records cost in all,
  // and that is not confirmed, as a line may hold the rest.
  whole: (o, proof) => (proof.endsWith('_under') ? { ...o, lines: [...o.lines, { id: 'm', kind: 'minimum', amountMinor: 50000 }] }
    : proof === 'price_over' ? { ...o, a: [`e1,a,1500,${T}`], lines: [...o.lines, unplaced] } : { ...o, lines: [fee, line(1100, { amountMinor: 5500 }), unplaced] }),
  reader: (o) => ({ ...o, input: { ...o.input, says: { usage: { ...USAGE, tried: 'no account of theirs' }, invoices: INVOICES } } }),
  pricing: (o) => ({ ...o, input: { ...o.input, plan: byVolume, pricingShown: false } }),
};

describe('each proof, and each thing it needs', () => {
  for (const proof of Object.keys(NEEDS) as Proof[]) {
    it(`${proof}: confirmed when all of it is known`, () => {
      expect(found(BASE[proof]).map((d) => [d.confidence, d.impact.amountMinor, d.notKnown])).toEqual([['confirmed', AMOUNT[proof], undefined]]);
    });

    for (const fact of NEEDS[proof]) {
      it(`${proof}: with "${fact}" not known, the decision is potential and names it`, () => {
        const all = Object.fromEntries(FACTS.map((f) => [f, null])) as Facts;
        expect(decide(proof, all)).toEqual({ confidence: 'confirmed', missing: [] });
        expect(decide(proof, { ...all, [fact]: 'not looked at' })).toEqual({ confidence: 'potential', missing: [{ fact, why: 'not looked at' }] });
      });
      if (fact === 'customer') continue;
      it(`${proof}: a run that lacks "${fact}" confirms nothing for them`, () => {
        const without = found(WITHOUT[fact](BASE[proof], proof));
        expect(without.length).toBeGreaterThan(0);
        expect(without.filter((d) => d.confidence === 'confirmed')).toEqual([]);
        // Each finding that still claims an amount says why it is not confirmed.
        for (const d of without.filter((x) => x.confidence === 'potential')) expect([d.impact.method, ...d.evidence.map((e) => e.detail)].join(' | ')).toMatch(/potential: |potential, not confirmed: /);
      });
    }
  }

  it('nothing known confirms nothing, and no proof confirms nothing', () => {
    for (const proof of Object.keys(NEEDS) as Proof[]) expect(decide(proof, nothingKnown()).missing.map((m) => m.fact)).toEqual([...NEEDS[proof]]);
    expect(decide(undefined, Object.fromEntries(FACTS.map((f) => [f, null])) as Facts)).toEqual({ confidence: 'potential', missing: [] });
  });

  it('a provider nobody has run it against, and volume pricing: potential at the same amount, and nothing else is missing', () => {
    for (const proof of Object.keys(NEEDS) as Proof[]) {
      for (const fact of ['reader', 'pricing'] as const) expect(found(WITHOUT[fact](BASE[proof], proof)).map((d) => [d.confidence, d.impact.amountMinor, d.notKnown]), `${proof} ${fact}`).toEqual([['potential', AMOUNT[proof], [fact]]]);
      // Either reader is enough: the usage from one provider, the invoices from another.
      expect(found({ ...BASE[proof], input: { ...BASE[proof].input, says: { usage: USAGE, invoices: { ...INVOICES, tried: 'not run' } } } }).map((d) => d.notKnown)).toEqual([['reader']]);
    }
    // One volume tier for everything is a price a unit.
    const one = { ...plan, model: { ...plan.model, usage: { type: 'volume' as const, tiers: [{ upTo: 'inf' as const, unitPrice: '0.10' }] } } };
    expect(found({ ...BASE.usage_under, input: { plan: one } })[0]!.confidence).toBe('confirmed');
    // It is the customer's own plan that counts.
    expect(found({ ...BASE.usage_under, input: { plan: byVolume, customerPlans: { a: plan } } })[0]!.confidence).toBe('confirmed');
    expect(found({ ...BASE.usage_under, input: { customerPlans: { a: byVolume } } })[0]!.notKnown).toEqual(['pricing']);
  });

  it('volume pricing, where too few units cost too much: 1,100 counted at 0.05, 990 billed at 0.10, and 44.00 credited since (2026-12-17 review)', () => {
    const tiers = { name: 'v', model: { currency: 'usd', usage: { type: 'volume' as const, tiers: [{ upTo: '1000', unitPrice: '0.10' }, { upTo: 'inf' as const, unitPrice: '0.05' }] } } };
    const of = (counted: number, billed: number, amountMinor: number, more: NormalizedInvoiceLine[] = [], creditNotesMinor = 0) => run({ a: [`e1,a,${counted},${T}`], counted, lines: [line(billed, { amountMinor }), ...more], over: { creditNotesMinor }, input: { plan: tiers, invoices: [invoice('a', [line(billed, { amountMinor }), ...more], { creditNotesMinor }), invoice('ok', [line(500)])] } });
    const given = of(1100, 990, 9900, [], 4400);
    expect(given.discrepancies.filter((d) => d.cause !== 'credit_note').map((d) => [d.confidence, d.impact.amountMinor])).toEqual([['potential', -4400]]);
    expect(buildCorrections(given, { provider: 'stripe', eventName: 'api', usage: ledger([`e1,a,1100,${T}`]), now: 0 }).manual).toEqual([]);
    // The mirror: 1,001 billed at 0.05 for 990 at 0.10, with prepaid credit that may have paid the rest.
    expect(of(990, 1001, 5005, [{ id: 'c', kind: 'credit', amountMinor: -5005 }]).discrepancies.filter((d) => d.confidence === 'confirmed')).toEqual([]);
  });

  const confirmed = (r: ReturnType<typeof run>) => r.discrepancies.filter((d) => d.confidence === 'confirmed').map((d) => [d.customer, d.cause, d.impact.amountMinor]);
  const used = (customer: string, quantity: number) => `${customer}1,${customer},${quantity},${T}`;
  /** Two customers: what each used, what was counted, what was billed, and for how much. */
  const pair = (a: [string[], number, number, number], b: [string[], number, number, number], input: Partial<AssuranceInput> = {}) => run({ a: [], counted: 0, lines: [], input: {
    usage: ledger([...a[0], ...b[0]]), providerTotals: { a: String(a[1]), ok: String(b[1]) },
    invoices: [invoice('a', [fee, line(a[2], { amountMinor: a[3] })]), invoice('ok', [fee, line(b[2], { amountMinor: b[3] })])], ...input,
  } });

  it('the unit of an invoice: a price that fits its quantity shows it only where another quantity would not fit', () => {
    const free = { ...plan, model: { ...plan.model, includedUnits: '100' } };
    // Both are billed right, in tens: 20 for 200 units, and 3 for 30, which are free in tens and in units.
    expect(confirmed(pair([[used('a', 200)], 200, 20, 1000], [[used('ok', 30)], 30, 3, 0], { plan: free }))).toEqual([]);
  });
  it('the unit of an invoice: shown by another customer\'s quantity, where everybody is charged a wrong price', () => {
    // 0.12 a unit for both, and 100 units of a's are not billed.
    expect(confirmed(pair([[used('a', 1000)], 1000, 900, 10800], [[used('ok', 500)], 500, 500, 6000]))).toEqual([['a', 'invoice_quantity', 1000], ['a', 'usage_price', -1800], ['ok', 'usage_price', -1000]]);
  });
  it('the unit of the count, where it is held against an invoice at the plan\'s price', () => {
    // The count is in tens. a is in nobody's records: 100 counted and 1,000 billed are one amount of usage.
    expect(confirmed(pair([[], 100, 1000, 10000], [[used('ok', 500)], 50, 500, 5000]))).toEqual([]);
  });
  it('what is owed in all: a fee for a part of the month counts as charged, as nobody says what it should be', () => {
    const half = { start: JAN, end: '2026-01-16T12:00:00Z' };
    const r = (units: number) => run({ a: [used('a', units)], counted: 200, lines: [{ ...fee, amountMinor: 400, period: half }, line(200, { amountMinor: 0 })] });
    expect(confirmed(r(200))).toEqual([['a', 'unbilled_overage', 2000]]);
    // 150 units are 15.00, and the fee may be right: 20.00 is more than they are sure to owe.
    expect(confirmed(r(150))).toEqual([]);
  });
  it('what is owed in all, in a run with a tolerance: a count within it is the same usage', () => {
    const r = (tolerance?: string) => confirmed(pair([[used('a', 1000)], 1010, 910, 9100], [[used('ok', 500)], 500, 500, 5000], tolerance ? { tolerance } : {}));
    expect(r('10')).toEqual([['a', 'invoice_quantity', 1000]]);
  });

  it('an invoice that charges in another unit than money: what a difference is worth in money is not shown', () => {
    const inTokens = (quantity: number) => line(quantity, { amountMinor: 0, amountUnit: 'tokens' });
    for (const [proof, quantity] of [['quantity_under', 900], ['quantity_over', 1100]] as const) {
      expect(found({ ...BASE[proof], lines: [fee, inTokens(quantity)] }).map((d) => [d.confidence, d.impact.amountMinor])).toEqual([['potential', AMOUNT[proof]]]);
    }
  });

  it('a customer named on one side only', () => {
    // The records say "acme"; the provider counts cus_1. They may be one.
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z', says, usage: ledger([`e1,acme,1000,${T}`, `ok1,ok,500,${T}`]), providerTotals: { cus_1: '1000', ok: '500' }, invoices: [invoice('cus_1', [fee, line(1000)]), invoice('ok', [fee, line(500)])] });
    expect(r.discrepancies.length).toBeGreaterThan(0);
    expect(r.discrepancies.filter((d) => d.confidence === 'confirmed')).toEqual([]);
  });
});

describe('what a source did not look at is not "none"', () => {
  const quiet = (what: keyof SourceSays): AssuranceInput['says'] => ({ usage: USAGE, invoices: { ...INVOICES, [what]: 'this reader does not read it' } });
  it.each([['givenBack', 'given_back', ['usage_over', 'quantity_over', 'price_over']], ['discounts', 'discount', Object.keys(NEEDS)], ['credit', 'credit', ['usage_under', 'quantity_under', 'price_under']]] as [keyof SourceSays, Fact, Proof[]][])('%s', (what, fact, proofs) => {
    for (const proof of Object.keys(NEEDS) as Proof[]) {
      const [d] = found({ ...BASE[proof], input: { ...BASE[proof].input, says: quiet(what)! } });
      expect([proof, d!.confidence, d!.notKnown]).toEqual(proofs.includes(proof) ? [proof, 'potential', [fact]] : [proof, 'confirmed', undefined]);
      if (proofs.includes(proof)) expect(d!.evidence.at(-1)).toEqual({ kind: 'not_known', ref: fact, detail: expect.stringContaining('(this reader does not read it)') });
    }
  });

  it('with no statement from any source, nothing is confirmed', () => {
    for (const proof of Object.keys(NEEDS) as Proof[]) {
      const { says: _, ...bare } = { says, ...BASE[proof].input };
      const r = reconcileRevenue({ period, plan, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z', usage: ledger([...BASE[proof].a, `ok1,ok,500,${T}`]), providerTotals: { a: String(BASE[proof].counted), ok: '500' }, invoices: [invoice('a', BASE[proof].lines), invoice('ok', [fee, line(500)])], ...bare });
      expect(r.discrepancies.map((d) => d.confidence), proof).toEqual(['potential']);
    }
  });

  it('an invoice file says what was credited, or the finding says that it does not', () => {
    const over = (creditNotesMinor?: number) => found({ ...BASE.price_over, over: creditNotesMinor === undefined ? {} : { creditNotesMinor }, input: { says: FILES_SAY } })[0]!;
    expect(over(0).confidence).toBe('confirmed');
    expect(over().notKnown).toEqual(['given_back']);
    expect(over().evidence.at(-1)!.detail).toContain('creditNotesMinor');
  });
});

/** The same run, priced by model, with everything on one of them: what a split knows of the whole invoice (2026-12-17). */
describe('each proof in a run split by a property, with its pricing taken as shown', () => {
  const split = (o: Run) => {
    const input = o.input ?? {};
    const onSmall = (inv: NormalizedInvoice): NormalizedInvoice => ({ ...inv, lines: inv.lines.map((l) => (l.kind === 'usage' ? { ...l, dimension: 'small' } : l)) });
    const { providerTotals, submitted, invoices, usage: _u, plan: _p, customerPlans: _c, ledgerDuplicates: _l, scope: _s, providerAfterBillingEnded: _e, ...rest } = input as AssuranceInput;
    return reconcileRevenueByDimension({
      period, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z', says, oneMeter: true, pricingShown: true, dimension: { key: 'model', plans: { small: plan, large: plan } },
      usage: parseLedger(['id,customer,quantity,timestamp,model', ...[...o.a, `ok1,ok,500,${T}`].map((r) => `${r},small`)].join('\n'), 'ledger.csv'),
      providerTotals: { small: providerTotals ?? { a: String(o.counted), ok: '500' } }, providerSource: 'meter',
      ...(submitted ? { submitted: submitted.map((e) => ({ ...e, dimension: 'small' })) } : {}),
      invoices: (invoices ?? [invoice('a', o.lines, o.over), invoice('ok', [fee, line(500)])]).map(onSmall), ...rest,
    }).discrepancies.filter((d) => d.customer === 'a');
  };
  for (const proof of Object.keys(NEEDS) as Proof[]) {
    it(`${proof}: confirmed when all of it is known`, () => {
      expect(split(BASE[proof]).map((d) => [d.confidence, d.impact.amountMinor, d.dimension?.value])).toEqual([['confirmed', AMOUNT[proof], 'small']]);
    });
    // (What a customer owes in all is worked out for a whole run only: a part of a split one is never confirmed.)
    for (const fact of NEEDS[proof].filter((f) => f !== 'customer' && f !== 'whole')) {
      it(`${proof}: without "${fact}" it confirms nothing for them`, () => {
        const without = split(WITHOUT[fact](BASE[proof], proof));
        expect(without.length).toBeGreaterThan(0);
        expect(without.filter((d) => d.confidence === 'confirmed')).toEqual([]);
      });
    }
  }

  it('as anybody runs it, the pricing is not shown: the same amounts, and none confirmed', () => {
    for (const proof of Object.keys(NEEDS) as Proof[]) expect(split({ ...BASE[proof], input: { ...BASE[proof].input, pricingShown: false } }).map((d) => [d.confidence, d.impact.amountMinor, d.notKnown])).toEqual([['potential', AMOUNT[proof], ['pricing']]]);
  });

  it('a discount or prepaid credit is on no model\'s line, and is off all of them: each is named', () => {
    const named = (fact: 'discount' | 'credit', proof: Proof) => split(WITHOUT[fact](BASE[proof], proof)).map((d) => [d.confidence, d.impact.amountMinor, d.notKnown]);
    expect(named('discount', 'usage_under')).toEqual([['potential', 1000, ['discount']]]);
    expect(named('discount', 'quantity_over')).toEqual([['potential', -1000, ['discount']]]);
    expect(named('credit', 'usage_under')).toEqual([['potential', 1000, ['credit']]]);
  });

  it('split at a price change too', () => {
    const half = { start: JAN, end: '2026-01-15T00:00:00Z' };
    const r = (more: NormalizedInvoiceLine[]) => reconcileRevenueByDimension({
      period: half, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z', says, oneMeter: true, pricingShown: true, dimension: { key: 'price from', plans: { [JAN]: plan } },
      usage: parseLedger(`id,customer,quantity,timestamp,price from\ne1,a,1000,${T},${JAN}\nok1,ok,500,${T},${JAN}\n`, 'ledger.csv'), providerTotals: { [JAN]: { a: '900', ok: '500' } },
      invoices: [invoice('a', [line(900, { dimension: JAN }), ...more], { period: half }), invoice('ok', [line(500, { dimension: JAN })], { period: half })],
    }).discrepancies.filter((d) => d.customer === 'a').map((d) => [d.confidence, d.notKnown]);
    expect(r([])).toEqual([['confirmed', undefined]]);
    expect(r([{ id: 'd', kind: 'discount', amountMinor: -300 }])).toEqual([['potential', ['discount']]]);
    expect(r([{ id: 'c', kind: 'credit', amountMinor: -300 }])).toEqual([['potential', ['credit']]]);
  });
});

describe('what the run was told of a customer\'s terms', () => {
  const under = (input: Partial<AssuranceInput>) => found({ ...BASE.usage_under, input }).filter((d) => d.cause === 'provider_shortfall').map((d) => [d.confidence, d.impact.amountMinor, d.notKnown]);
  it('an agreed discount the invoice leaves out is still off what they owe', () => {
    expect(under({ customerTerms: { a: { discountPercent: '20' } } })).toEqual([['potential', 1000, ['discount']]]);
    expect(under({ customerTerms: { a: { discountPercent: '0' }, ok: { discountPercent: '20' } } })).toEqual([['confirmed', 1000, undefined]]);
  });
  it('prepaid credit they hold would have paid for the usage', () => {
    expect(under({ creditBalances: { a: { balance: '50' } } })).toEqual([['potential', 1000, ['credit']]]);
    expect(under({ creditBalances: { a: { balance: '0' }, ok: { balance: '50' } } })).toEqual([['confirmed', 1000, undefined]]);
  });
});

describe('a usage line with no quantity', () => {
  it('for a time that runs out of the period is not this period\'s charge: too much or too little, neither is confirmed', () => {
    const of = (amountMinor: number, start: string) => found({ a: [`e1,a,1000,${T}`], counted: 1000, lines: [fee, { id: 'u', kind: 'usage', amountMinor, period: { start, end: FEB } }] }).map((d) => [d.confidence, d.impact.amountMinor]);
    expect(of(12000, JAN)).toEqual([['confirmed', -2000]]);
    expect(of(8000, JAN)).toEqual([['confirmed', 2000]]);
    for (const amount of [12000, 8000]) expect(of(amount, '2025-12-15T00:00:00Z').filter(([c]) => c === 'confirmed')).toEqual([]);
    // For a part of the period, inside it, it charges too much for all of it all the same.
    const part = (amountMinor: number) => found({ a: [`e1,a,900,${T}`, 'e2,a,100,2026-01-02T00:00:00Z'], counted: 1000, lines: [fee, { id: 'u', kind: 'usage', amountMinor, period: { start: '2026-01-05T00:00:00Z', end: FEB } }] }).map((d) => [d.confidence, d.impact.amountMinor]);
    expect(part(12000)).toEqual([['confirmed', -2000]]);
    expect(part(8000).filter(([c]) => c === 'confirmed')).toEqual([]);
  });
});

describe('refunds on an invoice\'s payments', () => {
  const over = (o: Partial<NormalizedInvoice>) => found({ ...BASE.price_over, over: o })[0]!;
  it('one made without a credit note may have given the money back, and one that could not be read may be there', () => {
    expect(over({ refundedMinor: 0 }).confidence).toBe('confirmed');
    expect([over({ refundedMinor: 2000 }).notKnown, over({ refundedMinor: 2000 }).evidence.at(-1)!.detail]).toEqual([['given_back'], expect.stringContaining('20.00 was refunded on their payments since')]);
    expect([over({ refundsUnread: 'the key may not read them' }).notKnown, over({ refundsUnread: 'the key may not read them' }).evidence.at(-1)!.detail]).toEqual([['given_back'], expect.stringContaining('the key may not read them')]);
  });
  it('take nothing from what was not billed', () => {
    expect(found({ ...BASE.price_under, over: { refundedMinor: 2000 } })[0]!.confidence).toBe('confirmed');
  });
});

describe('a meter nothing says how it counts', () => {
  it('shows no unit, though another customer\'s totals agree', () => {
    const [d] = found({ ...BASE.usage_under, input: { unitUnknown: { a: 'how the meter counts could not be read' } } });
    expect([d!.confidence, d!.notKnown]).toEqual(['potential', ['unit']]);
    expect(d!.evidence.at(-1)!.detail).toContain('how the meter counts could not be read');
    expect(found({ ...BASE.usage_under, input: { unitUnknown: { ok: 'x' } } })[0]!.confidence).toBe('confirmed');
  });
});

describe('a discount and a lost amount', () => {
  it('a 20% coupon on the usage: the 10.00 at list price is worth 8.00, so it is not confirmed as 10.00', () => {
    const [d] = found(WITHOUT.discount(BASE.usage_under, 'usage_under'));
    expect([d!.confidence, d!.impact.amountMinor, d!.notKnown]).toEqual(['potential', 1000, ['discount']]);
  });
  it('a line of no known kind that takes money off counts as one', () => {
    const [d] = found({ ...BASE.usage_under, lines: [fee, line(900), { id: 'o', kind: 'other', description: 'Promo', amountMinor: -900 }] });
    expect(d!.notKnown).toEqual(['discount']);
  });
  it('an invoice that charges nothing for usage shows neither a coupon nor credit', () => {
    const free = { name: 'free', model: { ...plan.model, includedUnits: '1000' } };
    const of = (counted: number) => reconcileRevenue({
      period, plan: free, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z', says, usage: ledger([`e1,a,2000,${T}`, `ok1,ok,500,${T}`]), providerTotals: { a: String(counted), ok: '500' },
      invoices: [invoice('a', [fee, line(counted, { amountMinor: Math.max(0, counted - 1000) * 10 })]), invoice('ok', [fee, line(500, { amountMinor: 0 })])],
    }).discrepancies.map((d) => [d.confidence, d.impact.amountMinor, d.notKnown]);
    expect(of(900)).toEqual([['potential', 10000, ['discount', 'credit']]]);
    expect(of(1100)).toEqual([['confirmed', 9000, undefined]]);
  });
});

describe('a wrong fee', () => {
  it('is confirmed on an invoice that charges it and bills 0 units: a coupon or credit would show on the fee', () => {
    const of = (amountMinor: number, more: NormalizedInvoiceLine[] = []) => found({ a: [], counted: 0, lines: [{ ...fee, amountMinor }, line(0), ...more] }).map((d) => [d.cause, d.confidence, d.impact.amountMinor, d.notKnown]);
    expect(of(1500)).toEqual([['base_fee', 'confirmed', 500, undefined]]);
    expect(of(2500)).toEqual([['base_fee', 'confirmed', -500, undefined]]);
    expect(of(1500, [{ id: 'c', kind: 'credit', amountMinor: -700 }])).toEqual([['base_fee', 'potential', 500, ['credit']]]);
    expect(of(2500, [{ id: 'd', kind: 'discount', amountMinor: -500 }])).toEqual([['base_fee', 'potential', -500, ['discount']]]);
  });
});

describe('a finding on an invoice with many lines', () => {
  it('keeps to the 50 pieces of evidence a report may hold, with what is not known among them', () => {
    const many = Array.from({ length: 60 }, (_, i) => line(10, { id: `u${i}`, amountMinor: 120 }));
    for (const [over, confidence] of [[{}, 'confirmed'], [{ creditNotesMinor: 300 }, 'potential']] as const) {
      const r = run({ a: [`e1,a,600,${T}`], counted: 600, lines: [fee, ...many], over });
      const d = r.discrepancies.find((x) => x.cause === 'usage_price');
      expect([d!.cause, d!.confidence, d!.evidence.length <= 50]).toEqual(['usage_price', confidence, true]);
      expect(d!.evidence.some((e) => e.detail === 'and 27 more like these, left out here')).toBe(true);
      if (confidence === 'potential') expect(d!.evidence.map((e) => `${e.kind} ${e.ref}`)).toContain('not_known given_back');
      expect(reportSchema.safeParse(JSON.parse(JSON.stringify(r))).success).toBe(true);
    }
  });
});

describe('the unit, per meter', () => {
  it('a customer whose totals agree on one meter says nothing of another meter\'s unit', () => {
    const of = (countedBy?: Record<string, string>) => found({ ...BASE.usage_under, input: countedBy ? { countedBy } : {} })[0]!;
    expect(of().confidence).toBe('confirmed');
    expect(of({ a: 'm1', ok: 'm1' }).confidence).toBe('confirmed');
    expect(of({ a: 'm1', ok: 'm2' }).notKnown).toEqual(['unit']);
  });
  it('priced by model: one meter for all of them shows its unit once, a meter each does not', () => {
    const of = (oneMeter: boolean, small = T, large = small) => reconcileRevenueByDimension({
      period, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z', says, oneMeter, pricingShown: true, dimension: { key: 'model', plans: { small: plan, large: plan } },
      usage: parseLedger(`id,customer,quantity,timestamp,model\ne1,b,1000,${small},small\ne2,a,700,${large},large\n`, 'ledger.csv'),
      providerTotals: { small: { b: '1000' }, large: { a: '600' } },
      invoices: [invoice('b', [line(1000, { id: 's', dimension: 'small' })]), invoice('a', [line(600, { id: 'l', dimension: 'large' })])],
    }).discrepancies.filter((d) => d.cause === 'provider_shortfall').map((d) => [d.dimension!.value, d.confidence, d.notKnown]);
    expect(of(true)).toEqual([['large', 'confirmed', undefined]]);
    expect(of(false)).toEqual([['large', 'potential', ['unit']]]);
    // Totals that agree show nothing where the records have no time: they may be another month's.
    expect(of(true, '')).toEqual([]);
    expect(of(true, '', T)).toEqual([['large', 'potential', ['unit']]]);
  });
});

describe('what is written to send, and what is charged', () => {
  const rules = { provider: 'stripe', verified: true, maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
  const lost = (input: Partial<AssuranceInput>) => {
    const usage = ledger([`e1,a,100,${T}`, `e2,a,40,${T}`]);
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', detectedAt: '2026-01-20T00:00:00Z', says, rules, usage, submitted: [{ id: 'e1', customer: 'a', quantity: '100', timestamp: T, status: 'counted', message: 'counted', ref: 'e1', receivedAt: T }, { id: 'e9', customer: 'a', quantity: '0', timestamp: '2026-01-19T00:00:00Z', status: 'counted', message: 'counted', ref: 'e9', receivedAt: '2026-01-19T00:00:00Z' }], providerTotals: { a: '100' }, ...input });
    return { report: r, usage, d: r.discrepancies.find((x) => x.evidence.some((e) => e.ref === 'e2'))!, pack: buildCorrections(r, { provider: 'stripe', eventName: 'api', usage, now: Date.parse('2026-01-20T00:00:00Z') }) };
  };
  it('an event that was not counted is written to send again before any invoice, and charged to nobody', () => {
    const { d, pack } = lost({});
    expect([d.confidence, d.notKnown, countShown(d)]).toEqual(['potential', ['subscribed', 'discount', 'credit'], true]);
    expect([pack.resend.length, pack.manual.length]).toEqual([1, 0]);
    expect(d.recovery.text).toContain('That the count is wrong is certain');
  });
  it('with the count itself in doubt, it is written nowhere', () => {
    const { d, pack } = lost({ providerTotals: { a: '140' } });
    expect(d === undefined || !countShown(d)).toBe(true);
    expect(pack.resend).toEqual([]);
  });
  it('nor with the count read in full and its unit not shown: it goes to what has to be confirmed first', () => {
    const { report, usage } = lost({});
    const doubted = { ...report, discrepancies: report.discrepancies.map((x) => ({ ...x, notKnown: ['unit' as const, ...(x.notKnown ?? [])] })) };
    const pack = buildCorrections(doubted, { provider: 'stripe', eventName: 'api', usage, now: Date.parse('2026-01-20T00:00:00Z') });
    expect([pack.resend.length, pack.toConfirm.length]).toEqual([0, 1]);
  });
  it('read by a reader that was never run for real, it is written nowhere; split by a property, it is still right to send', () => {
    expect([countShown({ confidence: 'potential', notKnown: ['reader'] }), countShown({ confidence: 'potential', notKnown: ['pricing'] })]).toEqual([false, true]);
    const { pack } = lost({ says: { usage: { ...USAGE, tried: 'no account of theirs' } } });
    expect([pack.resend.length, pack.toConfirm.length]).toEqual([0, 1]);
  });
  it('counts as shown only for a finding that lacks nothing of the count', () => {
    const of = (...notKnown: Fact[]) => countShown({ confidence: 'potential', notKnown });
    expect([of('subscribed'), of('credit', 'discount'), of('unit'), of('counted', 'credit'), of('customer'), of('time'), of()]).toEqual([true, true, false, false, false, false, false]);
    expect([countShown({ confidence: 'confirmed' }), countShown({ confidence: 'investigate', notKnown: ['credit'] })]).toEqual([true, false]);
  });
});

describe('nothing else says "confirmed"', () => {
  const root = join(__dirname, '../../..');
  it('and the table in the docs is the one in proof.ts', () => {
    const doc = readFileSync(join(root, 'docs/revenue-assurance.md'), 'utf8');
    const rows = [...doc.matchAll(/^\| `(\w+)`: [^|]+\|(.*)\|$/gm)].map(([, fact, cells]) => [fact, cells!.split('|').map((c) => c.trim() === '✓')]);
    const order: Proof[] = ['usage_under', 'usage_over', 'quantity_under', 'quantity_over', 'price_under', 'price_over'];
    expect(Object.fromEntries(rows)).toEqual(Object.fromEntries(FACTS.map((f) => [f, order.map((p) => NEEDS[p].includes(f))])));
  });
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []; });
  it('of a finding it makes: only proof.ts does', () => {
    // An assignment or a property; comparisons, types and labels (kind: 'confirmed' counts) are not one.
    const says = /confidence\s*[:=]\s*(?![=>])[^=\n]*'confirmed'(?!\s*\|)/;
    const typed = /confidence\??:\s*(?:Exclude<|z\.|'confirmed' \| )|confidence\s*===|confidence\s*!==|\.confidence === 'confirmed'/;
    const bad = ['core', 'stripe', 'metronome', 'providers', 'cli'].flatMap((p) => files(join(root, 'packages', p, 'src'))).flatMap((f) => readFileSync(f, 'utf8').split('\n').flatMap((l, i) => (says.test(l) && !typed.test(l) && !/^\s*(?:\*|\/\/)/.test(l) ? [`${f.slice(root.length + 1)}:${i + 1}: ${l.trim().slice(0, 120)}`] : [])));
    expect(bad.filter((b) => !b.startsWith('packages/core/src/proof.ts'))).toEqual([]);
  });
});
