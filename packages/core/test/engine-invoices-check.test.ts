/**
 * checkInvoices (engine/invoices.ts) called directly, for what the other invoice tests leave unsaid: the notes that list
 * customers (five named, then "…"), a missing invoice where the subscription was billed for part of the period, an
 * invoice the provider gave no usage beside, invoices in several currencies, late usage the invoice bills, and a usage
 * charge beside an invoice set aside as a duplicate. Written for the mutants Stryker found surviving (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import type { PricingModel } from '@kirbege/pricing-engine';
import { createContext, D, type Draft } from '../src/engine/context.js';
import { checkInvoices, collectInvoices } from '../src/engine/invoices.js';
import type { AssuranceInput, NormalizedInvoice, NormalizedInvoiceLine } from '../src/index.js';
import { decided } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const perUnit: PricingModel = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
const line = (over: Partial<NormalizedInvoiceLine> = {}): NormalizedInvoiceLine => ({ id: 'u', kind: 'usage', quantity: '10', amountMinor: 100, ...over });
const inv = (customer: string, lines: NormalizedInvoiceLine[] = [line()], over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', lines, totalMinor: 0, source: 'test', ...over });
const six = ['a', 'b', 'c', 'd', 'e', 'f'];
const each = (cs: string[], n: number) => Object.fromEntries(cs.map((c) => [c, n]));
const m = (o: Record<string, number>) => new Map(Object.entries(o).map(([k, v]) => [k, new D(v)]));
const late = (units: number, customer = 'a'): Draft => ({ category: 'delayed_usage', cause: 'late_not_invoiced', confidence: 'potential', customer, key: `late${units}`, title: 'late', expected: '0', actual: '0', measure: 'units', units: new D(units), evidence: [] });

function check(over: Partial<AssuranceInput>, o: { model?: PricingModel; ledger?: Record<string, number>; billed?: Record<string, number>; billedSource?: 'provider' | 'invoice' | 'model' | null; late?: Map<string, Draft[]>; unread?: Record<string, string> } = {}) {
  const ctx = createContext({ period, plan: { name: 'p', model: o.model ?? perUnit }, aggregation: 'sum', usage: [], detectedAt: '2026-02-05T00:00:00Z', ...over });
  const billedSource = o.billedSource === undefined ? 'provider' : o.billedSource;
  const layer = collectInvoices(ctx, billedSource);
  const customers = [...new Set([...Object.keys(o.ledger ?? {}), ...layer.invoicesFor.keys()])].sort();
  // Late events are findings of their own already (engine/events.ts): the invoice may take them off.
  for (const ds of o.late?.values() ?? []) ctx.drafts.push(...ds);
  const out = checkInvoices(ctx, customers, m(o.ledger ?? {}), billedSource, m(o.billed ?? {}), layer, o.late, new Map(Object.entries(o.unread ?? {})));
  const found = ctx.drafts.map((d) => { const x = decided(d); return { ...x, ...(x.units ? { units: x.units.toString() } : {}) }; });
  return { ...out, ctx, found };
}

describe('notes that name the customers: five of them, then "…"', () => {
  it('base fees billed for several', () => {
    const model: PricingModel = { ...perUnit, baseFee: '50.00' };
    const seats = (cs: string[]) => check({ invoices: cs.map((c) => inv(c, [line(), line({ id: 'f', kind: 'base_fee', quantity: '2', amountMinor: 10000 })])) }, { model, ledger: each(cs, 10), billed: each(cs, 10) }).ctx.notChecked.filter((n) => n.startsWith('How many'));
    expect(seats(six)).toEqual(['How many base fees a customer owes: 6 are billed for several (seats, or units of the fee: a: 2, b: 2, c: 2, d: 2, e: 2, …). The price of each is compared with the plan; the number is taken from the invoice.']);
    expect(seats(six.slice(0, 5))).toEqual(['How many base fees a customer owes: 5 are billed for several (seats, or units of the fee: a: 2, b: 2, c: 2, d: 2, e: 2). The price of each is compared with the plan; the number is taken from the invoice.']);
  });
  it('another price than the plan\'s, made up for by the minimum charge', () => {
    const model: PricingModel = { ...perUnit, minimumCharge: '50.00' };
    const covered = (cs: string[]) => check({ invoices: cs.map((c) => inv(c, [line({ amountMinor: 200 }), line({ id: 'm', kind: 'minimum', quantity: undefined, amountMinor: 4800 })])) }, { model, ledger: each(cs, 10), billed: each(cs, 10) });
    const r = covered(six);
    expect([r.found, r.ctx.warnings]).toMatchInlineSnapshot(`
      [
        [],
        [
          "6 customers are charged another price than the plan's (a: the invoice charges 2.00 for 10 units, where plan p says 1.00 / b: the invoice charges 2.00 for 10 units, where plan p says 1.00 / c: the invoice charges 2.00 for 10 units, where plan p says 1.00 / d: the invoice charges 2.00 for 10 units, where plan p says 1.00 / e: the invoice charges 2.00 for 10 units, where plan p says 1.00 / …). The minimum charge makes up for it here, so nothing is reported as owed for it. Correct the price: it will be wrong on an invoice above the minimum.",
        ],
      ]
    `);
    expect(covered(['a']).ctx.warnings).toMatchInlineSnapshot(`
      [
        "1 customer is charged another price than the plan's (a: the invoice charges 2.00 for 10 units, where plan p says 1.00). The minimum charge makes up for it here, so nothing is reported as owed for it. Correct the price: it will be wrong on an invoice above the minimum.",
      ]
    `);
  });
  it('invoices still to come, and usage on a line no plan names: each note its own customers', () => {
    const held = six.map((c) => `h${c}`);
    const unplaced = six.map((c) => `x${c}`);
    const r = check({
      invoices: unplaced.map((c) => inv(c, [line({ id: 'x', kind: 'other', unmatchedUsage: 'unknown' })])),
      invoicesHeldBack: Object.fromEntries(held.map((c) => [c, 'not final'])),
    }, { ledger: each([...held, ...unplaced], 10), billed: each([...held, ...unplaced], 10) });
    expect([r.found, r.ctx.notChecked]).toMatchInlineSnapshot(`
      [
        [],
        [
          "Invoices for 6 customers: one is not final, could not be read, or bills usage across the period's edge, so usage missing from the others is not reported as unbilled (ha: not final; hb: not final; hc: not final; hd: not final; he: not final; …). Run again when it is final, or on the period it bills (--customer-periods).",
          "Invoices for 6 customers: they bill usage on a line that is matched to no plan, so usage missing from their other lines is not reported as unbilled (xa: in_xa/x; xb: in_xb/x; xc: in_xc/x; xd: in_xd/x; xe: in_xe/x; …). Link its price, metric or product to a plan, and run again.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
        ],
      ]
    `);
  });
  it('usage that came after the invoice was closed, and that the invoice bills', () => {
    const cs = six;
    const r = check({ invoices: cs.map((c) => inv(c, [line({ quantity: undefined, amountMinor: 120 })])) }, { ledger: each(cs, 12), billed: each(cs, 12), late: new Map(cs.map((c) => [c, [late(2, c)]])) });
    expect([r.found, r.ctx.warnings]).toMatchInlineSnapshot(`
      [
        [],
        [
          "The send log shows usage that arrived after the invoice was closed, and the invoice bills it, in part or in full (events by customer: a: 1, b: 1, c: 1, d: 1, e: 1, …). Nothing is reported as unbilled for the events themselves: what an invoice lacks is said of the invoice.",
        ],
      ]
    `);
  });
});

describe('usage that came after the invoice was closed, where the invoice shows no quantity', () => {
  const run = (amounts: number[]) => {
    const l = late(2);
    const r = check({ invoices: [inv('a', amounts.map((amountMinor, i) => line({ id: `u${i}`, quantity: undefined, amountMinor })))] }, { ledger: { a: 12 }, billed: { a: 12 }, late: new Map([['a', [l]]]) });
    return { billed: r.ctx.warnings.length > 0, late: r.ctx.drafts.includes(l), found: r.found.map((d) => `${d.confidence} ${d.cause} ${d.amountMinor}`) };
  };
  it('billed where the charge is short of all of it by less than a cent a line under what the late units cost', () => {
    expect(run([120])).toEqual({ billed: true, late: false, found: [] });
    // Billing some of them: what the charge lacks is the invoice's own finding.
    expect(run([102])).toEqual({ billed: true, late: false, found: ['confirmed usage_price 18'] });
    expect(run([101])).toEqual({ billed: false, late: true, found: ['potential late_not_invoiced undefined', 'potential rounding -1'] });
    expect(run([60, 42])).toEqual({ billed: false, late: true, found: ['potential late_not_invoiced undefined', 'potential rounding -2'] });
    expect(run([60, 43])).toEqual({ billed: true, late: false, found: ['confirmed usage_price 17'] });
  });
});

describe('a missing invoice where the provider billed the subscription for part of the period', () => {
  const partly = { providerSubscribedFor: { a: [{ start: '2026-01-20T00:00:00Z', end: period.end }] } };
  it('without a count: to investigate, unpriced, in units', () => {
    expect(check({ ...partly, invoices: [inv('b')] }, { ledger: { a: 150, b: 10 }, billedSource: 'model', billed: { a: 150, b: 10 } }).found).toMatchInlineSnapshot(`
      [
        {
          "actual": "no invoice",
          "amountMinor": null,
          "category": "missing_invoice",
          "cause": "missing_invoice",
          "confidence": "investigate",
          "customer": "a",
          "evidence": [
            {
              "detail": "a: 150 units",
              "kind": "ledger",
              "ref": "ledger",
            },
          ],
          "expected": "150 units",
          "key": "invoice",
          "measure": "units",
          "method": "Not priced: how much of this usage is from the time their subscription was billed is not known.",
          "title": "No invoice for a covers the period, and their subscription is billed for part of it only (2026-01-20T00:00:00Z to 2026-02-01T00:00:00Z): some or all of their usage may be nobody's to pay",
        },
      ]
    `);
  });
  it('with the provider\'s count, it is what the provider counted, priced; with no usage, or a provider that gave none, nothing', () => {
    expect(check({ ...partly, invoices: [inv('b')] }, { ledger: { a: 150, b: 10 }, billed: { a: 150, b: 10 } }).found.map((d) => [d.confidence, d.title])).toEqual([['potential', 'No invoice for a covers the period, but the plan charges 15.00 USD for its usage']]);
    expect(check({ ...partly, invoices: [inv('b')] }, { ledger: { a: 0, b: 10 }, billedSource: 'model', billed: { b: 10 } }).found).toEqual([]);
    expect(check({ ...partly, invoices: [inv('b')] }, { ledger: { a: 150, b: 10 }, billedSource: 'model', billed: { a: 150, b: 10 }, unread: { a: 'the meter was not read' } }).found).toEqual([]);
  });
});

describe('an invoice for usage the provider gave no count beside, and the records hold none of', () => {
  it('is to investigate, unpriced, with the lines and why there is no count', () => {
    const r = check({ invoices: [inv('a', [line({ description: 'API calls' })])] }, { ledger: { a: 0 }, unread: { a: 'the meter was not read' } });
    expect(r.found).toMatchInlineSnapshot(`
      [
        {
          "actual": "10",
          "amountMinor": null,
          "category": "unexplained_difference",
          "cause": "provider_unread",
          "confidence": "investigate",
          "customer": "a",
          "evidence": [
            {
              "detail": "API calls: quantity 10, 1.00 USD",
              "kind": "invoice",
              "ref": "in_a/u",
            },
            {
              "detail": "a: the meter was not read",
              "kind": "provider_total",
              "ref": "the provider",
            },
          ],
          "expected": "unknown",
          "key": "invoice-unread",
          "measure": "units",
          "method": "Not priced: what the provider counted for this customer is not known, so nothing shows the invoice is wrong.",
          "title": "The invoice bills 10 units to a, and the provider gave no usage to compare for them (the meter was not read): the two could not be compared",
        },
      ]
    `);
    const noQty = check({ invoices: [inv('a', [line({ quantity: undefined })])] }, { ledger: { a: 0 }, unread: { a: 'the meter was not read' } });
    expect(noQty.found.map((d) => [d.title, d.actual])).toMatchInlineSnapshot(`
      [
        [
          "The invoice bills usage to a, and the provider gave no usage to compare for them (the meter was not read): the two could not be compared",
          "unknown",
        ],
      ]
    `);
  });
  it('is nothing where the invoice bills no units, or the records hold some', () => {
    expect(check({ invoices: [inv('a', [line({ quantity: '0', amountMinor: 0 })])] }, { ledger: { a: 0 }, unread: { a: 'the meter was not read' } }).found).toEqual([]);
    expect(check({ invoices: [inv('a')] }, { ledger: { a: 10 }, unread: { a: 'the meter was not read' } }).found.map((d) => d.cause)).not.toContain('provider_unread');
  });
});

describe('invoices in several currencies', () => {
  it('names each other currency once, in order, and totals only those in the plan\'s', () => {
    const r = check({ invoices: [
      inv('a', [line()], { id: 'in_1' }), inv('a', [line()], { id: 'in_2', currency: 'gbp' }), inv('a', [line()], { id: 'in_3', currency: 'eur' }), inv('a', [line()], { id: 'in_4', currency: 'gbp' }),
      inv('b', [line({ amountMinor: 700 })], { currency: 'eur' }),
      inv('c'),
    ] }, { ledger: { a: 10, b: 10, c: 10 }, billed: { a: 10, b: 10, c: 10 } });
    expect([Object.fromEntries(r.otherCurrencies), Object.fromEntries(r.invoiceTotals)]).toEqual([{ a: ['eur', 'gbp'], b: ['eur'] }, { a: 100, c: 100 }]);
  });
});

describe('a plan with a base fee that no invoice charges', () => {
  it('is noted, unless the customer\'s price is not known', () => {
    const model: PricingModel = { ...perUnit, baseFee: '50.00' };
    const run = (over: Partial<AssuranceInput>) => check({ invoices: [inv('a')], ...over }, { model, ledger: { a: 10 }, billed: { a: 10 } }).ctx.notChecked.filter((n) => !n.startsWith('Discounts'));
    expect(run({})).toMatchInlineSnapshot(`
      [
        "The base fee of 1 customer (a): their plan has one, and no invoice read for the period charges it. It may be on an invoice of its own, billed in advance, or it may be missing: look for it there.",
      ]
    `);
    expect(run({ priceUnknown: { a: 'a contract override' } })).toEqual([]);
  });
});

describe('against the model, before the period\'s invoices are final', () => {
  it('an invoice short of what was sent is still to come, not short', () => {
    const r = check({ invoices: [inv('a')], detectedAt: '2026-01-20T00:00:00Z' }, { billedSource: 'model', ledger: { a: 20 }, billed: { a: 20 } });
    expect([r.found, r.ctx.notChecked]).toMatchInlineSnapshot(`
      [
        [],
        [
          "Invoices for 1 customer: the period has not ended, so their usage is not invoiced yet.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
        ],
      ]
    `);
  });
});

describe('a usage charge beside an invoice set aside as a possible duplicate', () => {
  const tiered: PricingModel = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] } };
  const twice = (quantity: string, amountMinor: number, ledger: number) => check({ invoices: [inv('a', [line({ quantity, amountMinor })], { id: 'in_1' }), inv('a', [line({ quantity, amountMinor })], { id: 'in_2' })] }, { model: tiered, ledger: { a: ledger }, billed: { a: ledger } }).found;
  it('the two may be parts of one charge, the plan\'s tiers run across both: then the difference is not sure', () => {
    expect(twice('100', 750, 200).map((d) => [d.confidence, d.cause, d.amountMinor, d.title, d.method])).toMatchInlineSnapshot(`
      [
        [
          "potential",
          "duplicate_invoice",
          -750,
          "Invoice in_2 repeats invoice in_1 for a: the same lines for the same period, 7.50 USD",
          "the duplicate invoice's lines in the period (7.50); matched on quantities, amounts and periods only (the invoices name no subscription or price); potential until the provider shows both invoices stand (not voided, not two subscriptions billed on purpose)",
        ],
        [
          "potential",
          "invoice_quantity",
          500,
          "The invoice bills 100 units; the provider counted 200",
          "price(200) − price(100) with plan p; potential: invoice in_2 is set aside as a possible duplicate, and bills more of these units if it is a charge of its own",
        ],
        [
          "potential",
          "usage_price",
          250,
          "The invoice charges 7.50 for 100 units; plan p prices them at 10.00",
          "plan p applied to the invoice's own quantity (100): Tier 1 (up to 100): 100 units × 0.1 = 10.00; minus the invoiced usage amount; potential: invoice in_2 is set aside as a possible duplicate, and the two may be parts of one charge",
        ],
      ]
    `);
  });
  it('a difference that stays with both of them counted is the invoice\'s own', () => {
    expect(twice('100', 1200, 200).map((d) => [d.confidence, d.cause, d.amountMinor, d.title])).toMatchInlineSnapshot(`
      [
        [
          "potential",
          "duplicate_invoice",
          -1200,
          "Invoice in_2 repeats invoice in_1 for a: the same lines for the same period, 12.00 USD",
        ],
        [
          "potential",
          "invoice_quantity",
          500,
          "The invoice bills 100 units; the provider counted 200",
        ],
        [
          "confirmed",
          "usage_price",
          -200,
          "The invoice charges 12.00 for 100 units; plan p prices them at 10.00",
        ],
      ]
    `);
  });
});

describe('late events the invoice is short by: confirmed only where the invoice and the count are of the same time, and sure', () => {
  const short = (over: Partial<NormalizedInvoice> = {}, l: Partial<NormalizedInvoiceLine> = {}, billedSource: 'provider' | 'model' = 'provider') => {
    const d = late(2);
    const r = check({ invoices: [inv('a', [line(l)], over)] }, { billedSource, ledger: { a: 12 }, billed: { a: 12 }, late: new Map([['a', [d]]]) });
    return [decided(d).confidence, d.evidence.map((e) => e.detail), r.found.filter((x) => x.cause !== 'late_not_invoiced').map((x) => `${x.confidence} ${x.cause}`)];
  };
  it('the invoice bills the period, is final and bills all of its time', () => {
    expect(short()).toEqual(['confirmed', ['the invoice bills 10 units; the provider counted 12, which includes this event'], []]);
  });
  it('a usage line reaching past the period, a draft, or a line for part of the period: potential', () => {
    expect(short({}, { period: { start: '2026-01-15T00:00:00Z', end: '2026-02-15T00:00:00Z' } })[0]).toBe('potential');
    expect(short({ status: 'draft' })[0]).toBe('potential');
    expect(short({}, { period: { start: period.start, end: '2026-01-20T00:00:00Z' } })[0]).toBe('potential');
    expect(short({}, {}, 'model')[0]).toBe('potential');
  });
  it('short by less than the late events: the invoice bills some of them, and its own finding names them', () => {
    const run = (units: number[]) => check({ invoices: [inv('a')] }, { ledger: { a: 15 }, billed: { a: 15 }, late: new Map([['a', units.map((n) => late(n))]]) }).found.map((x) => [x.cause, x.evidence.map((e) => e.detail)]);
    expect(run([6])).toMatchInlineSnapshot(`
      [
        [
          "invoice_quantity",
          [
            "usage: quantity 10, 1.00 USD",
            "1 event (6 units) arrived after the invoice was closed, by the send log: that may be why it is short",
          ],
        ],
      ]
    `);
    expect(run([6, 1])).toMatchInlineSnapshot(`
      [
        [
          "invoice_quantity",
          [
            "usage: quantity 10, 1.00 USD",
            "2 events (7 units) arrived after the invoice was closed, by the send log: that may be why it is short",
          ],
        ],
      ]
    `);
  });
});

describe('what a usage charge is compared with, and how sure the difference is', () => {
  const charge = (lines: NormalizedInvoiceLine[], o: { model?: PricingModel; over?: Partial<AssuranceInput>; billed?: number } = {}) =>
    check({ invoices: [inv('a', lines)], ...o.over }, { ...(o.model ? { model: o.model } : {}), ledger: { a: o.billed ?? 10 }, billed: { a: o.billed ?? 10 } });
  const usage = (r: ReturnType<typeof check>) => r.found.filter((d) => d.key === 'usage-amount').map((d) => `${d.confidence} ${d.category} ${d.amountMinor}`);
  it('charged too little: a pricing finding, not unbilled overage', () => {
    expect(usage(charge([line({ amountMinor: 50 })]))).toEqual(['confirmed pricing 50']);
    expect(usage(charge([line({ amountMinor: 0 })]))).toEqual(['confirmed unbilled_overage 100']);
  });
  it('on one subscription, named or not, a different price is the plan\'s to answer for; on lines that name one and lines that do not, too', () => {
    expect(usage(charge([line({ amountMinor: 50, subscription: 's1' })]))).toEqual(['confirmed pricing 50']);
    expect(usage(charge([line({ quantity: '5', amountMinor: 25, subscription: 's1' }), line({ id: 'u2', quantity: '5', amountMinor: 25 })]))).toEqual(['confirmed pricing 50']);
  });
  it('with no quantity: a line outside the period makes it to investigate, whichever of the lines it is', () => {
    const outside = { period: { start: '2025-12-15T00:00:00Z', end: '2026-01-15T00:00:00Z' } };
    expect(usage(charge([line({ quantity: undefined, amountMinor: 30 }), line({ id: 'u2', quantity: undefined, amountMinor: 20, ...outside })]))).toEqual(['investigate pricing 50']);
  });
  it('with no quantity and a line no plan names beside it: what is charged too little is not sure; what is charged too much is', () => {
    const x = line({ id: 'x', kind: 'other', unmatchedUsage: 'unknown', amountMinor: 30 });
    expect(usage(charge([line({ quantity: undefined, amountMinor: 50 }), x]))).toEqual(['potential pricing 50']);
    expect(usage(charge([line({ quantity: undefined, amountMinor: 150 }), x]))).toEqual(['confirmed pricing -50']);
  });
  it('a cent of rounding the minimum makes up for is not another price', () => {
    const model: PricingModel = { ...perUnit, minimumCharge: '50.00' };
    const r = charge([line({ amountMinor: 101 }), line({ id: 'm', kind: 'minimum', quantity: undefined, amountMinor: 4899 })], { model });
    expect([r.found, r.ctx.warnings]).toEqual([[], []]);
  });
  it('before the period ends, a charge with no quantity that is what the count costs is no reason to wait', () => {
    const notes = (amountMinor: number) => charge([line({ quantity: undefined, amountMinor })], { over: { detectedAt: '2026-01-20T00:00:00Z' } }).ctx.notChecked.filter((n) => n.startsWith('Invoices for'));
    expect([notes(100), notes(60)]).toEqual([[], ['Invoices for 1 customer: the period has not ended, so their usage is not invoiced yet.']]);
  });
  it('usage charged in a unit that is not money: no minimum is worked out from it', () => {
    const model: PricingModel = { ...perUnit, minimumCharge: '50.00' };
    const r = charge([line({ amountMinor: 0, amountUnit: 'credits' })], { model });
    expect(r.found).toEqual([]);
  });
  it('a duplicate whose charge, with this one, is nearer to the plan\'s for both: the two may be one charge', () => {
    const tiered: PricingModel = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] } };
    const r = check({ invoices: [inv('a', [line({ quantity: '100', amountMinor: 700 })], { id: 'in_1' }), inv('a', [line({ quantity: '100', amountMinor: 700 })], { id: 'in_2' })] }, { model: tiered, ledger: { a: 200 }, billed: { a: 200 } });
    expect(usage(r)).toEqual(['potential pricing 300']);
  });
});

describe('the base fee, more of what it says', () => {
  const model: PricingModel = { ...perUnit, baseFee: '50.00' };
  const fee = (over: Partial<NormalizedInvoiceLine>, i: Partial<NormalizedInvoice> = {}) => check({ invoices: [inv('a', [line(), line({ id: 'f', kind: 'base_fee', quantity: undefined, ...over })], i)] }, { model, ledger: { a: 10 }, billed: { a: 10 } }).found
    .filter((d) => d.key === 'base-fee').map((d) => ({ confidence: d.confidence, amount: d.amountMinor, method: d.method, evidence: d.evidence.map((e) => e.detail), ...(d.stillDraft ? { stillDraft: true } : {}) }));
  const part = { start: period.start, end: '2026-01-16T00:00:00Z' };
  it('a cent off on a prorated line is how it was rounded', () => {
    expect([fee({ period: part, amountMinor: 2420 }), fee({ period: part, amountMinor: 2421 }).map((d) => d.amount)]).toEqual([[], [-2]]);
  });
  it('on a draft: potential, said so, where nothing else makes it to investigate', () => {
    expect(fee({ amountMinor: 4000 }, { status: 'draft' })).toEqual([{ confidence: 'potential', amount: 1000, method: 'plan base fee minus invoiced base fee lines; potential: the invoice is still a draft, and can be corrected before it is final', evidence: ['base fee: 40.00'], stillDraft: true }]);
    expect(fee({ period: part, amountMinor: 3000 }, { status: 'draft' })).toEqual([{ confidence: 'investigate', amount: -581, method: 'plan base fee, by the share of the billing cycle each line covers, minus invoiced base fee lines', evidence: ['base fee: 30.00'] }]);
  });
  it('seats: the method says so, and the evidence shows a quantity only where it is more than one', () => {
    expect(fee({ quantity: '2', amountMinor: 12000, description: 'Platform fee' })).toEqual([{ confidence: 'investigate', amount: -2000, method: 'plan base fee times the quantity on the invoice minus invoiced base fee lines', evidence: ['Platform fee: quantity 2, 120.00'] }]);
    expect(fee({ quantity: '1', amountMinor: 4000 }).map((d) => d.evidence)).toEqual([['base fee: 40.00']]);
  });
});

describe('a subscription whose usage costs nothing on its own, and has no line', () => {
  it('what it counted is taken off the count, and said so', () => {
    const allowance: PricingModel = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0' }, { upTo: 'inf', unitPrice: '0.10' }] } };
    const r = check({ invoices: [inv('a', [line({ quantity: '150', amountMinor: 500, subscription: 's1' })])], billedApart: { a: { parts: ['s1', 's2'], counted: { s1: '160', s2: '60' } } } }, { model: allowance, ledger: { a: 220 }, billed: { a: 220 } });
    expect(r.found.map((d) => [d.cause, d.title, d.evidence.map((e) => e.detail)])).toMatchInlineSnapshot(`
      [
        [
          "invoice_quantity",
          "The invoice bills 150 units; the provider counted 160",
          [
            "usage: quantity 150, 5.00 USD",
            "60 more units were counted and have no line on the invoice: the plan charges nothing for them, so they are not compared",
          ],
        ],
      ]
    `);
  });
});

describe('the invoice quantity and the usage charge: what else their findings say', () => {
  it('a usage line reaching back past the period start, short of the count: of another period, not of this one\'s part', () => {
    const r = check({ invoices: [inv('a', [line({ period: { start: '2025-12-15T00:00:00Z', end: '2026-01-15T00:00:00Z' } })])] }, { ledger: { a: 20 }, billed: { a: 20 } });
    expect(r.found.filter((d) => d.key === 'invoice-quantity').map((d) => [d.confidence, d.cause, d.title])).toEqual([[
      'investigate', 'other_period_invoice', 'The invoice bills 10 units; the provider counted 20 in this period, and the invoice\'s usage is not this period\'s alone: the two cannot be compared',
    ]]);
  });
  it('billing more than was counted, beside a draft: potential, and the draft says why', () => {
    const r = check({ invoices: [inv('a', [line()], { id: 'in_1' }), inv('a', [line({ quantity: '5', amountMinor: 50 })], { id: 'in_2', status: 'draft' })] }, { ledger: { a: 12 }, billed: { a: 12 } });
    expect(r.found.filter((d) => d.key === 'invoice-quantity').map((d) => [d.confidence, d.amountMinor, d.method])).toEqual([[
      'potential', -30, 'price(12) − price(15) with plan p; potential: an invoice is still a draft, and its lines can change until it is final',
    ]]);
  });
  it('with no quantity, the charge is priced at what the provider counted, and the method says so', () => {
    const r = check({ invoices: [inv('a', [line({ quantity: undefined, amountMinor: 50 })])] }, { ledger: { a: 10 }, billed: { a: 10 } });
    expect(r.found.map((d) => d.method)).toEqual(['plan p applied to what the provider counted (10; the invoice shows no quantity): 10 units × 0.1 = 1.00; minus the invoiced usage amount']);
  });
  it('on a draft: a price difference is still a draft\'s, a rounding difference is not', () => {
    const draft = (amountMinor: number) => check({ invoices: [inv('a', [line({ amountMinor })], { status: 'draft' })] }, { ledger: { a: 10 }, billed: { a: 10 } }).found.map((d) => [d.cause, d.confidence, Boolean(d.stillDraft)]);
    expect([draft(50), draft(99)]).toEqual([[['usage_price', 'potential', true]], [['rounding', 'potential', false]]]);
  });
  it('usage on two invoices, one of them a draft: the method says so, and it is still a draft\'s', () => {
    const r = check({ invoices: [inv('a', [line({ quantity: '5', amountMinor: 25 })], { id: 'in_1' }), inv('a', [line({ quantity: '5', amountMinor: 25 })], { id: 'in_2', status: 'draft' })] }, { ledger: { a: 10 }, billed: { a: 10 } });
    expect(r.found.filter((d) => d.key === 'usage-amount').map((d) => [d.confidence, d.amountMinor, d.method, Boolean(d.stillDraft)])).toMatchInlineSnapshot(`
      [
        [
          "potential",
          50,
          "plan p applied to the invoice's own quantity (10): 10 units × 0.1 = 1.00; minus the invoiced usage amount; potential: the invoice is still a draft, and can be corrected before it is final",
          true,
        ],
      ]
    `);
  });
});

describe('notes on fees and minimums that name the customers', () => {
  const notes = (cs: string[], model: PricingModel, lines: NormalizedInvoiceLine[], start: string) => check({ invoices: cs.map((c) => inv(c, lines)) }, { model, ledger: each(cs, 10), billed: each(cs, 10) }).ctx.notChecked.filter((n) => n.startsWith(start));
  it('a base fee no invoice charges', () => {
    const model: PricingModel = { ...perUnit, baseFee: '50.00' };
    expect([notes(six, model, [line()], 'The base fee'), notes(six.slice(0, 5), model, [line()], 'The base fee')]).toMatchInlineSnapshot(`
      [
        [
          "The base fee of 6 customers (a, b, c, d, e, …): their plan has one, and no invoice read for the period charges it. It may be on an invoice of its own, billed in advance, or it may be missing: look for it there.",
        ],
        [
          "The base fee of 5 customers (a, b, c, d, e): their plan has one, and no invoice read for the period charges it. It may be on an invoice of its own, billed in advance, or it may be missing: look for it there.",
        ],
      ]
    `);
  });
  it('a minimum charge on invoices whose plan has none', () => {
    const lines = [line(), line({ id: 'm', kind: 'minimum', quantity: undefined, amountMinor: 900 })];
    expect([notes(six, perUnit, lines, 'A minimum charge'), notes(six.slice(0, 5), perUnit, lines, 'A minimum charge')]).toMatchInlineSnapshot(`
      [
        [
          "A minimum charge on the invoices of 6 customers (a: 9.00, b: 9.00, c: 9.00, d: 9.00, e: 9.00, …): their plan here has no minimumCharge, so the top-up is not compared with anything.",
        ],
        [
          "A minimum charge on the invoices of 5 customers (a: 9.00, b: 9.00, c: 9.00, d: 9.00, e: 9.00): their plan here has no minimumCharge, so the top-up is not compared with anything.",
        ],
      ]
    `);
  });
});
