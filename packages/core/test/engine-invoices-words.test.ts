/**
 * The invoices (engine/invoices.ts), every word of what is found in months whose cause is known: a duplicate set aside,
 * subscriptions billed apart, usage that costs nothing, a draft, fees billed several times over, part of a period, a
 * missing invoice, a count that was not read. Each finding is stated whole: title, amount, how it was worked out and its
 * evidence. Written to kill the mutants Stryker found surviving (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import { parseLedger, type AssuranceInput, type AssuranceReport, type NormalizedInvoice } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
type Model = AssuranceInput['plan']['model'];
type Line = NormalizedInvoice['lines'][number];
const flat: Model = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
const rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' as const };
const ledger = (...rows: string[]) => parseLedger(['id,customer,quantity,timestamp', ...rows].join('\n'), 'ledger.csv');
const usage = (q: number, customer = 'a') => ledger(`e${customer},${customer},${q},${T}`);
const use = (quantity: string | undefined, amountMinor: number, over: Partial<Line> = {}): Line => ({ id: 'u', kind: 'usage', ...(quantity === undefined ? {} : { quantity }), amountMinor, ...over });
const fee = (amountMinor: number, over: Partial<Line> = {}): Line => ({ id: 'f', kind: 'base_fee', amountMinor, ...over });
const invoice = (lines: Line[], over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: 'in_1', customer: 'a', status: 'paid', period, currency: 'usd', totalMinor: lines.reduce((s, l) => s + l.amountMinor, 0), source: 'invoices.json', lines, ...over });

function run(model: Model, records: AssuranceInput['usage'], over: Partial<AssuranceInput> = {}): AssuranceReport {
  return reconcileRevenue({ period, plan: { name: 'std', model }, aggregation: 'sum', usage: records, detectedAt: '2026-02-03T00:00:00Z', rules, usageSource: 'ledger.csv', providerSource: 'stripe meter', invoicesSource: 'invoices.json', ...over });
}
const COMMON = new Set(['Discounts, credits, proration and tax on invoices are not compared with the plan.', 'Plans per customer: every customer is priced with plan "std".']);
/** Every word of each finding, and the notes of what was not checked, but the two every run has. */
const whole = (r: AssuranceReport) => ({
  found: r.discrepancies.map((d) => ({ [`${d.confidence} ${d.cause} ${d.customer}`]: [d.title, d.impact.amountMinor, d.impact.method, ...d.evidence.map((e) => `${e.kind} ${e.ref}: ${e.detail}`)] })),
  notChecked: r.notChecked.filter((n) => !COMMON.has(n)),
});

describe('where the units the count lacks may be billed all the same', () => {
  it('on an invoice set aside as a possible duplicate', () => {
    const lines = [use('100', 1000, { period })];
    expect(whole(run(flat, usage(150), { providerTotals: { a: '100' }, invoices: [invoice(lines), invoice(lines, { id: 'in_2' })] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_shortfall a": [
              "The provider counted 50 units less than the ledger for a",
              500,
              "price(150) − price(100) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (100), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
              "invoice invoices.json: potential, not confirmed: invoice in_2 is set aside as a possible duplicate, and bills more of these units if it is a charge of its own",
            ],
          },
          {
            "potential duplicate_invoice a": [
              "Invoice in_2 repeats invoice in_1 for a: the same lines for the same period, 10.00 USD",
              -1000,
              "the duplicate invoice's lines in the period (10.00); matched on quantities, amounts and periods only (the invoices name no subscription or price); potential until the provider shows both invoices stand (not voided, not two subscriptions billed on purpose)",
              "invoice in_1: paid: quantity 100, 10.00",
              "invoice in_2: paid: quantity 100, 10.00",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });

  it('on a subscription billed apart that has no line, inside its allowance', () => {
    const allowance: Model = { ...flat, includedUnits: '50' };
    expect(whole(run(allowance, usage(100), { providerTotals: { a: '100' }, billedApart: { a: { parts: ['s1', 's2'] } }, invoices: [invoice([use('80', 300, { subscription: 's1' })])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential invoice_quantity a": [
              "The invoice bills 80 units; the provider counted 100",
              null,
              "Not priced: a is billed on 2 subscriptions, the tiers, allowance or minimum of plan std start again on each, and which of them these units are on is not known; potential: a is billed on 2 subscriptions and the invoice has a usage line for 1: usage that costs nothing on its own (inside an allowance) may have none",
              "invoice in_1/u: usage: quantity 80, 3.00 USD",
            ],
          },
        ],
        "notChecked": [
          "What single units are worth for 1 customer billed on several subscriptions (a: 2): the plan's tiers, allowance or minimum start again on each, and which of them a difference falls on is not known. Their usage is compared, findings on it carry no amount, and what the invoices charge is compared with the price of each subscription's own usage.",
        ],
      }
    `);
  });

  it('nowhere: no usage line, on a plan that charges nothing for this usage', () => {
    const allowance: Model = { ...flat, baseFee: '20', includedUnits: '200' };
    expect(whole(run(allowance, usage(150), { providerTotals: { a: '150' }, invoices: [invoice([fee(2000)])] }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [],
      }
    `);
    expect(whole(run(allowance, usage(150), { providerTotals: { a: '150' }, invoices: [invoice([fee(2000)])], priceUnknown: { a: 'a contract override' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential invoice_quantity a": [
              "The invoice bills 0 units; the provider counted 150",
              null,
              "Not priced: a contract override, so plan std may not be this customer's price; potential: the invoice has no usage line, and on a plan that charges nothing for this usage it would have none",
            ],
          },
        ],
        "notChecked": [
          "Prices for 1 customer, which the plan may not describe (a: a contract override): their price comparisons are only to investigate and amounts priced with the plan are left out.",
        ],
      }
    `);
  });
});

describe('a usage charge, and the fees beside it', () => {
  it('on a draft: it can be corrected before it is final', () => {
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1200)], { status: 'draft' })] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential usage_price a": [
              "The invoice charges 12.00 for 100 units; plan std prices them at 10.00 (100 units × 0.1)",
              -200,
              "plan std applied to the invoice's own quantity (100): 100 units × 0.1 = 10.00; minus the invoiced usage amount; potential: the invoice is still a draft, and can be corrected before it is final",
              "invoice in_1/u: usage: quantity 100, 12.00 USD",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });

  it('a fee billed several times over, a multiple of it with no quantity, one for longer than the period, and the fees of two invoices', () => {
    const withFee: Model = { ...flat, baseFee: '20' };
    const fees = (lines: Line[], more: NormalizedInvoice[] = []) => whole(run(withFee, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1000), ...lines]), ...more] }));
    expect(fees([fee(6600, { quantity: '3' })])).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate base_fee a": [
              "The invoice charges a base fee of 66.00; plan std says 60.00 for the 3 it bills, and it bills 3 of it, and the plan does not say what several cost",
              -600,
              "plan base fee times the quantity on the invoice minus invoiced base fee lines",
              "invoice in_1/f: base fee: quantity 3, 66.00",
            ],
          },
        ],
        "notChecked": [
          "How many base fees a customer owes: one is billed for several (seats, or units of the fee: a: 3). The price of each is compared with the plan; the number is taken from the invoice.",
        ],
      }
    `);
    expect(fees([fee(4000)])).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate base_fee a": [
              "The invoice charges a base fee of 40.00; plan std says 20.00, and it is exactly 2 times the plan's, and the line gives no quantity: that many may have been billed",
              -2000,
              "plan base fee minus invoiced base fee lines",
              "invoice in_1/f: base fee: 40.00",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
    expect(fees([fee(3000, { period: { start: '2025-12-01T00:00:00Z', end: period.end } })])).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate base_fee a": [
              "The invoice charges a base fee of 30.00; plan std says 20.00, and the line covers a longer time than the period compared",
              -1000,
              "plan base fee minus invoiced base fee lines",
              "invoice in_1/f: base fee: 30.00",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
    expect(fees([fee(2000)], [invoice([fee(2500)], { id: 'in_2' })])).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate base_fee a": [
              "The invoice charges a base fee of 45.00; plan std says 40.00, and nothing on invoice in_2 says that its fee is for the plan whose usage is billed",
              -500,
              "plan base fee minus invoiced base fee lines",
              "invoice in_1/f: base fee: 20.00",
              "invoice in_2/f: base fee: 25.00",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });

  it('an invoice with no quantity that bills part of the period', () => {
    const part = use(undefined, 600, { period: { start: '2026-01-15T00:00:00Z', end: period.end } });
    expect(whole(run(flat, ledger(`e1,a,50,2026-01-05T00:00:00Z`, `e2,a,50,2026-01-20T00:00:00Z`), { providerTotals: { a: '100' }, invoices: [invoice([part])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate usage_price a": [
              "The invoice charges 6.00 for 100 units; plan std prices them at 10.00, and the invoice bills usage for part of the period only (2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z): the two cannot be compared",
              400,
              "plan std applied to what the provider counted (100; the invoice shows no quantity): 100 units × 0.1 = 10.00; minus the invoiced usage amount",
              "invoice in_1/u: usage: quantity ?, 6.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
        ],
      }
    `);
  });

  it('a duplicate paid in part with prepaid credit', () => {
    const lines = [use('100', 1000, { period }), { id: 'c', kind: 'credit' as const, amountMinor: -400 }];
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, invoices: [invoice(lines), invoice(lines, { id: 'in_2' })] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential duplicate_invoice a": [
              "Invoice in_2 repeats invoice in_1 for a: the same lines for the same period, 10.00 USD",
              -1000,
              "the duplicate invoice's lines in the period (10.00, 4.00 of it paid with prepaid credit); matched on quantities, amounts and periods only (the invoices name no subscription or price); potential until the provider shows both invoices stand (not voided, not two subscriptions billed on purpose)",
              "invoice in_1: paid: quantity 100, 10.00",
              "invoice in_2: paid: quantity 100, 10.00",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan (these invoices carry credits 4.00 USD).",
        ],
      }
    `);
  });
});

describe('no invoice, or nothing to compare it with', () => {
  it('no invoice, for a customer whose subscription is billed for part of the period', () => {
    const b = invoice([use('10', 100)], { id: 'in_b', customer: 'b' });
    expect(whole(run(flat, [...usage(100), ...usage(10, 'b')], { invoices: [b], providerSubscribedFor: { a: [{ start: '2026-01-20T00:00:00Z', end: period.end }] } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate missing_invoice a": [
              "No invoice for a covers the period, and their subscription is billed for part of it only (2026-01-20T00:00:00Z to 2026-02-01T00:00:00Z): some or all of their usage may be nobody's to pay",
              null,
              "Not priced: how much of this usage is from the time their subscription was billed is not known.",
              "ledger ledger.csv: a: 100 units",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });

  it('no invoice, for a customer billed on several subscriptions, with what each counted', () => {
    const tiered: Model = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] } };
    const b = invoice([use('10', 100)], { id: 'in_b', customer: 'b' });
    expect(whole(run(tiered, [...usage(150), ...usage(10, 'b')], { providerTotals: { a: '150', b: '10' }, invoices: [b], billedApart: { a: { parts: ['s1', 's2'], counted: { s1: '75', s2: '75' } } } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential missing_invoice a": [
              "No invoice for a covers the period, but the plan charges 15.00 USD for its usage",
              1500,
              "The plan's charge for what the provider counted on each of their 2 subscriptions, which no invoice for the period bills. Potential: the invoice may be issued later, or be in another period's file.",
              "ledger ledger.csv: a: 150 units",
            ],
          },
        ],
        "notChecked": [
          "What single units are worth for 1 customer billed on several subscriptions (a: 2): the plan's tiers, allowance or minimum start again on each, and which of them a difference falls on is not known. Their usage is compared, findings on it carry no amount, and what the invoices charge is compared with the price of each subscription's own usage.",
        ],
      }
    `);
  });

  it('invoiced, and the provider gave no count for the customer, who has no records', () => {
    expect(whole(run(flat, usage(10, 'b'), { providerTotals: { b: '10' }, providerUnread: { a: 'the meter could not be read for them' }, invoices: [invoice([use('100', 1000)]), invoice([use('10', 100)], { id: 'in_b', customer: 'b' })] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate provider_unread a": [
              "The invoice bills 100 units to a, and stripe meter gave no usage to compare for them (the meter could not be read for them): the two could not be compared",
              null,
              "Not priced: what the provider counted for this customer is not known, so nothing shows the invoice is wrong.",
              "invoice in_1/u: usage: quantity 100, 10.00 USD",
              "provider_total stripe meter: a: the meter could not be read for them",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });

  it('a one-off charge beside the usage', () => {
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1000), { id: 'o', kind: 'other', origin: 'one_off', description: 'Setup', amountMinor: 5000 }])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate one_off_charge a": [
              "Invoice in_1 carries a one-off charge of 50.00 USD ("Setup") that no plan describes",
              -5000,
              "the line's own amount: a charge added outside the subscription, which no plan prices",
              "invoice in_1/o: Setup: 50.00 USD, not from the subscription",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });
});

describe('more of what an invoice is compared with, and what it is not', () => {
  it('the fees of two invoices that both bill the usage', () => {
    const withFee: Model = { ...flat, baseFee: '20' };
    const two = [invoice([use('50', 500), fee(2000)]), invoice([use('50', 500, { id: 'u2' }), fee(2500, { id: 'f2' })], { id: 'in_2' })];
    expect(whole(run(withFee, usage(100), { providerTotals: { a: '100' }, invoices: two }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate base_fee a": [
              "The invoice charges a base fee of 45.00; plan std says 40.00, and it is the fees of 2 invoices, and one of them may be another plan's",
              -500,
              "plan base fee minus invoiced base fee lines",
              "invoice in_1/f: base fee: 20.00",
              "invoice in_2/f2: base fee: 25.00",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });

  it('usage lines that bill none of the period, on an invoice with no quantity', () => {
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, usageBilledFor: { a: [{ start: '2025-12-01T00:00:00Z', end: '2026-01-01T00:00:00Z' }] }, invoices: [invoice([use(undefined, 600)])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate usage_price a": [
              "The invoice charges 6.00 for 100 units; plan std prices them at 10.00, and the customer's usage lines bill none of this time: the two cannot be compared",
              400,
              "plan std applied to what the provider counted (100; the invoice shows no quantity): 100 units × 0.1 = 10.00; minus the invoiced usage amount",
              "invoice in_1/u: usage: quantity ?, 6.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
        ],
      }
    `);
  });

  it('no invoice, for a customer whose subscription is billed for none of the period', () => {
    const b = invoice([use('10', 100)], { id: 'in_b', customer: 'b' });
    expect(whole(run(flat, [...usage(100), ...usage(10, 'b')], { invoices: [b], providerSubscribedFor: { a: [{ start: '2025-11-01T00:00:00Z', end: '2025-12-01T00:00:00Z' }] } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate missing_invoice a": [
              "No invoice for a covers the period, and their subscription is billed for none of it: some or all of their usage may be nobody's to pay",
              null,
              "Not priced: how much of this usage is from the time their subscription was billed is not known.",
              "ledger ledger.csv: a: 100 units",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });

  it('units counted on a subscription whose usage costs nothing, with no line', () => {
    const allowance: Model = { ...flat, includedUnits: '50' };
    expect(whole(run(allowance, usage(130), { providerTotals: { a: '130' }, billedApart: { a: { parts: ['s1', 's2'], counted: { s1: '30', s2: '100' } } }, invoices: [invoice([use('90', 400, { subscription: 's2' })])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "confirmed invoice_quantity a": [
              "The invoice bills 90 units; the provider counted 100",
              null,
              "Not priced: a is billed on 2 subscriptions, the tiers, allowance or minimum of plan std start again on each, and which of them these units are on is not known",
              "invoice in_1/u: usage: quantity 90, 4.00 USD",
              "provider_total stripe meter: 30 more units were counted and have no line on the invoice: the plan charges nothing for them, so they are not compared",
            ],
          },
        ],
        "notChecked": [
          "What single units are worth for 1 customer billed on several subscriptions (a: 2): the plan's tiers, allowance or minimum start again on each, and which of them a difference falls on is not known. Their usage is compared, findings on it carry no amount, and what the invoices charge is compared with the price of each subscription's own usage.",
        ],
      }
    `);
  });

  it('a usage charge priced on each subscription', () => {
    const tiered: Model = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] } };
    expect(whole(run(tiered, usage(150), { providerTotals: { a: '150' }, invoices: [invoice([use('75', 750, { subscription: 's1' }), use('75', 800, { id: 'u2', subscription: 's2' })])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential usage_price a": [
              "The invoice charges 15.50 for 150 units; plan std prices them at 15.00 (billed on 2 subscriptions: one of them on another plan may explain it)",
              -50,
              "plan std applied to each subscription's own quantity (2 subscriptions): Tier 1 (up to 100): 75 units × 0.1 = 7.50 + Tier 1 (up to 100): 75 units × 0.1 = 7.50; minus the invoiced usage amount",
              "invoice in_1/u: usage: quantity 75, 7.50 USD",
              "invoice in_1/u2: usage: quantity 75, 8.00 USD",
            ],
          },
        ],
        "notChecked": [
          "What single units are worth for 1 customer billed on several subscriptions (a: 2): the plan's tiers, allowance or minimum start again on each, and which of them a difference falls on is not known. Their usage is compared, findings on it carry no amount, and what the invoices charge is compared with the price of each subscription's own usage.",
        ],
      }
    `);
  });

  it('a minimum charge that covers part of a difference, or all of it', () => {
    const minimum: Model = { ...flat, minimumCharge: '15' };
    expect(whole(run(minimum, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1600)])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "confirmed usage_price a": [
              "The invoice charges 16.00 for 100 units; plan std prices them at 10.00 (100 units × 0.1)",
              -100,
              "plan std applied to the invoice's own quantity (100): 100 units × 0.1 = 10.00; minus the invoiced usage amount (-6.00), less the part the plan's minimum charge of 15.00 covers either way",
              "invoice in_1/u: usage: quantity 100, 16.00 USD",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
    const r = run(minimum, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1200), { id: 'm', kind: 'minimum', amountMinor: 300 }])] });
    expect([whole(r), r.warnings]).toMatchInlineSnapshot(`
      [
        {
          "found": [],
          "notChecked": [],
        },
        [
          "1 customer is charged another price than the plan's (a: the invoice charges 12.00 for 100 units, where plan std says 10.00). The minimum charge makes up for it here, so nothing is reported as owed for it. Correct the price: it will be wrong on an invoice above the minimum.",
        ],
      ]
    `);
  });

  it('after the period, before its invoices are final: usage missing from them is not unbilled yet', () => {
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use(undefined, 500)])], detectedAt: '2026-02-01T00:30:00Z' }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Invoices for 1 customer: the period's invoices are not final until 2026-02-01T01:00:00Z, so usage missing from them is not reported as unbilled yet.",
        ],
      }
    `);
  });

  it('usage billed on a line that is matched to no plan, beside one with no quantity', () => {
    const lines = [use(undefined, 500), { id: 'x', kind: 'other' as const, description: 'API calls (legacy price)', amountMinor: 500, unmatchedUsage: 'same_meter' as const }];
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, invoices: [invoice(lines)] }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Invoices for 1 customer: they bill usage on a line that is matched to no plan, so usage missing from their other lines is not reported as unbilled (a: in_1/x "API calls (legacy price)"). Link its price, metric or product to a plan, and run again.",
        ],
      }
    `);
  });
});

describe('fees and minimums the plan and the invoices do not agree on', () => {
  it('a fee in the plan that no invoice charges, and a minimum on the invoices that the plan does not have', () => {
    expect(whole(run({ ...flat, baseFee: '20' }, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1000)])] }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "The base fee of 1 customer (a): their plan has one, and no invoice read for the period charges it. It may be on an invoice of its own, billed in advance, or it may be missing: look for it there.",
        ],
      }
    `);
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1000), { id: 'm', kind: 'minimum', amountMinor: 500 }])] }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "A minimum charge on the invoices of 1 customer (a: 5.00): their plan here has no minimumCharge, so the top-up is not compared with anything.",
        ],
      }
    `);
  });

  it('a top-up to the minimum that is wrong, beside a usage charge wrong the other way', () => {
    const minimum: Model = { ...flat, minimumCharge: '15' };
    expect(whole(run(minimum, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1100), { id: 'm', kind: 'minimum', amountMinor: 200 }])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "confirmed minimum a": [
              "The invoice tops up to the minimum by 2.00; plan std calls for 5.00",
              200,
              "plan minimum charge 15.00 minus the charges before it; minus the invoice's minimum lines; less 1.00 that the invoice's other charges are off by the other way",
              "invoice in_1/m: minimum: 2.00",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });

  it('a top-up where nothing says whether the fee counts towards the minimum', () => {
    const both: Model = { ...flat, baseFee: '5', minimumCharge: '15' };
    // On the invoice, the plan's fee counts towards it.
    expect(whole(run(both, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1000), fee(500), { id: 'm', kind: 'minimum', amountMinor: 300 }])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "confirmed minimum a": [
              "The invoice tops up to the minimum by 3.00; plan std calls for 0.00",
              -300,
              "plan minimum charge 15.00 minus the charges before it; minus the invoice's minimum lines",
              "invoice in_1/m: minimum: 3.00",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
    // On none: it may be on another invoice, or not count.
    expect(whole(run(both, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1000), { id: 'm', kind: 'minimum', amountMinor: 300 }])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential minimum a": [
              "The invoice tops up to the minimum by 3.00; plan std calls for 0.00",
              -300,
              "plan minimum charge 15.00 minus the charges before it; minus the invoice's minimum lines; potential: nothing read says which of the other charges count towards the minimum",
              "invoice in_1/m: minimum: 3.00",
            ],
          },
        ],
        "notChecked": [
          "The base fee of 1 customer (a): their plan has one, and no invoice read for the period charges it. It may be on an invoice of its own, billed in advance, or it may be missing: look for it there.",
        ],
      }
    `);
  });
});

describe('prepaid credit, credit notes and commitments', () => {
  const credit = (amountMinor: number): Line => ({ id: 'c', kind: 'credit', amountMinor });
  const withCredit = (balance: AssuranceInput['creditBalances'], lines: Line[], over: Partial<AssuranceInput> = {}) => whole(run(flat, usage(100), { providerTotals: { a: '100' }, creditBalances: balance, invoices: [invoice(lines)], ...over }));

  it('not compared: a discount not said to be off the usage, or a credit the invoice does not itemize', () => {
    expect(withCredit({ a: { balance: '5' } }, [use('100', 1000), fee(2000), { id: 'd', kind: 'discount', amountMinor: -100 }])).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Prepaid credit for a: the invoices take a discount off, and do not say how much of it is off the usage, so how much usage the credit could pay for is not known; not compared.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan (these invoices carry discounts 1.00 USD).",
        ],
      }
    `);
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, creditBalances: { a: { balance: '5' } }, invoices: [invoice([use('100', 1000)], { creditUnknown: 'the credit applied is not itemized' })] }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Prepaid credit for a: the credit applied is not itemized (invoice in_1), so how much of it paid for usage is not known; not compared.",
        ],
      }
    `);
  });

  it('read from the provider as of the invoices: credit held back while the customer paid', () => {
    const grants = [{ ref: 'credgr_1', detail: 'effective from 2026-02-01' }];
    expect(withCredit({ a: { balance: '0', asOfInvoices: true, held: '3', heldOtherCurrencies: ['EUR'], grants } }, [use('100', 1000)])).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate credit_held_back a": [
              "a paid 10.00 for usage while holding 3.00 of prepaid credit (and credit in EUR) that the provider's rules kept from this invoice",
              -300,
              "the smaller of the credit held in grants the provider did not use on these invoices and the usage the customer paid for; credit in EUR is not added in; to investigate: the grant may be meant for another period, currency or price",
              "model credgr_1: effective from 2026-02-01",
              "invoice in_1: usage 10.00, credit applied 0.00",
            ],
          },
        ],
        "notChecked": [
          "Prepaid credit is checked for 1 customer against the provider's credit records, as of the invoices' finalization and on usage charges only: it shows usage billed while credit was there to use, and nothing about whether a grant's amount is the one you agreed.",
        ],
      }
    `);
    expect(withCredit({ a: { balance: '0', asOfInvoices: true, heldOtherCurrencies: ['EUR'], grants } }, [use('100', 1000)])).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate credit_held_back a": [
              "a paid 10.00 for usage while holding prepaid credit in EUR, which the provider's rules kept from this invoice in USD",
              null,
              "Not priced: the credit held is in another currency (EUR). To investigate: the grant may be meant for other invoices, or made in the wrong currency",
              "model credgr_1: effective from 2026-02-01",
              "invoice in_1: usage 10.00, credit applied 0.00",
            ],
          },
        ],
        "notChecked": [
          "Prepaid credit is checked for 1 customer against the provider's credit records, as of the invoices' finalization and on usage charges only: it shows usage billed while credit was there to use, and nothing about whether a grant's amount is the one you agreed.",
        ],
      }
    `);
    expect(withCredit({ a: { balance: '2', asOfInvoices: true } }, [use('100', 1000), credit(-500)])).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Prepaid credit for a: the invoices use 5.00 of credit, more than the 2.00 Kirbege reads from credit balances for 10.00 of this plan's usage (credit on other charges, or a rule Kirbege does not read): not compared.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan (these invoices carry credits 5.00 USD).",
        ],
      }
    `);
  });

  it('a balance at the start of the period: used on other charges, or expiring inside it', () => {
    expect(withCredit({ a: { balance: '5' } }, [use('100', 1000), fee(2000), credit(-500)], { plan: { name: 'std', model: { ...flat, baseFee: '20' } } })).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Prepaid credit is checked against the balance at the start of the period for 1 customer, on usage charges only: credit granted during the period is not known.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan (these invoices carry credits 5.00 USD).",
        ],
      }
    `);
    expect(withCredit({ a: { balance: '5', expiresAt: '2026-01-15T00:00:00Z' } }, [use('100', 1000)])).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Prepaid credit for a: it expires inside the period, so how much the invoice could use is not checked.",
        ],
      }
    `);
  });

  it('credit notes on two invoices, and credit notes that were not read', () => {
    const two = [invoice([use('50', 500)], { creditNotesMinor: 200 }), invoice([use('50', 500, { id: 'u2' })], { id: 'in_2', creditNotesMinor: 100 })];
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, invoices: two }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate credit_note a": [
              "2 invoices were credited 3.00 USD on credit notes after being issued",
              300,
              "the credit notes on the invoices: money given back after they were issued, which no plan prices",
              "invoice in_1: credit notes 2.00 on an invoice of 5.00",
              "invoice in_2: credit notes 1.00 on an invoice of 5.00",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 1000)], { creditNotesUnread: true })] })).notChecked).toMatchInlineSnapshot(`
      [
        "Credit notes and refunds made on the invoices of a: they were not read. What this report finds over-billed may have been given back already, so look for one before you credit it.",
      ]
    `);
  });

  it('commitments whose true-up cannot be checked: due later, usage on a line no plan names, invoices not final, a line across the term\'s end', () => {
    const k = { id: 'k1', name: 'Annual', amountMinor: 100000, usedBeforeMinor: 50000, trueUpMinor: null, source: 'contracts' };
    const notes = (termEnd: string, lines: Line[], over: Partial<AssuranceInput> = {}) => whole(run(flat, usage(100), { providerTotals: { a: '100' }, commitments: { a: [{ ...k, termEnd }] }, invoices: [invoice(lines)], ...over })).notChecked;
    expect(notes('2026-06-30T00:00:00Z', [use('100', 1000)])).toMatchInlineSnapshot(`
      [
        "Commitment "Annual" for a: its term ends 2026-06-30, after this run, so its true-up is not due yet.",
      ]
    `);
    expect(notes(period.end, [use('100', 1000), { id: 'x', kind: 'other', amountMinor: 200, unmatchedUsage: 'other_meter' }])).toMatchInlineSnapshot(`
      [
        "Commitment "Annual" for a: invoice line in_1/x bills usage that is matched to no plan, so what was used in its term is not known and its true-up is not checked.",
      ]
    `);
    expect(notes('2026-01-31T00:00:00Z', [use('100', 1000)], { detectedAt: '2026-02-01T00:30:00Z' })).toMatchInlineSnapshot(`
      [
        "Commitment "Annual" for a: the period's invoices are not final, so what was used in its term is not known yet and its true-up is not checked.",
      ]
    `);
    expect(notes('2026-01-15T00:00:00Z', [use('100', 1000, { period })])).toMatchInlineSnapshot(`
      [
        "Commitment "Annual" for a: its term ends 2026-01-15T00:00:00Z, inside the time invoice in_1 bills usage for (2026-01-01T00:00:00Z – 2026-02-01T00:00:00Z), so how much of that usage falls in the term is not known and its true-up is not checked.",
      ]
    `);
  });
});

describe('no invoice for a customer, where the subscription or the plan says more', () => {
  const tiered: Model = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] } };
  const others = [invoice([use('10', 100)], { id: 'in_b', customer: 'b' })];
  const rows = ledger(`ea,a,150,${T}`, `eb,b,10,${T}`);

  it('their subscription was billed for part of the period only: their usage may be nobody\'s to pay', () => {
    expect(whole(run(flat, rows, { invoices: others, providerSubscribedFor: { a: [{ start: '2026-01-20T00:00:00Z', end: period.end }] } })).found).toMatchInlineSnapshot(`
      [
        {
          "investigate missing_invoice a": [
            "No invoice for a covers the period, and their subscription is billed for part of it only (2026-01-20T00:00:00Z to 2026-02-01T00:00:00Z): some or all of their usage may be nobody's to pay",
            null,
            "Not priced: how much of this usage is from the time their subscription was billed is not known.",
            "ledger ledger.csv: a: 150 units",
          ],
        },
      ]
    `);
  });

  it('billed on two subscriptions, each priced on its own: with the count of each, or without', () => {
    expect(whole(run(tiered, rows, { invoices: others, billedApart: { a: { parts: ['s1', 's2'], counted: { s1: '100', s2: '50' } } } })).found).toMatchInlineSnapshot(`
      [
        {
          "potential missing_invoice a": [
            "No invoice for a covers the period, but the plan charges 15.00 USD for its usage",
            1500,
            "The plan's charge for what the provider counted on each of their 2 subscriptions, which no invoice for the period bills. Potential: the invoice may be issued later, or be in another period's file.",
            "ledger ledger.csv: a: 150 units",
          ],
        },
      ]
    `);
    expect(whole(run(tiered, rows, { invoices: others, billedApart: { a: { parts: ['s1', 's2'] } } })).found).toMatchInlineSnapshot(`
      [
        {
          "investigate missing_invoice a": [
            "No invoice for a covers the period, but the plan charges for its usage (150 units)",
            null,
            "Not priced: a is billed on 2 subscriptions, the tiers, allowance or minimum of plan std start again on each, and which of them these units are on is not known",
            "ledger ledger.csv: a: 150 units",
          ],
        },
      ]
    `);
  });
});

describe('usage an invoice bills in a unit that is not money, or on a line no plan names', () => {
  it('charged in credits: the quantity is compared, and the charge is not', () => {
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, invoices: [invoice([use('100', 0, { amountUnit: 'credits' })])] })).notChecked).toMatchInlineSnapshot(`
      [
        "Usage charged in "credits" (not money) for 1 customer: the invoiced quantity is compared; the charge, and how prepaid amounts in that unit were drawn down or converted to money, are not, and neither are that customer's minimum charge, agreed discount, prepaid credit and commitments, which are worked out from the usage charge.",
      ]
    `);
  });

  it('a line no plan names beside the usage line, and the count short of the records', () => {
    const lines = [use('80', 800), { id: 'x', kind: 'other', amountMinor: 200, unmatchedUsage: 'same_meter' } as Line];
    expect(whole(run(flat, usage(100), { providerTotals: { a: '80' }, invoices: [invoice(lines)] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_shortfall a": [
              "The provider counted 20 units less than the ledger for a",
              200,
              "price(100) − price(80) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (80), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 100 billable units in the period",
              "provider_total stripe meter: a: 80 units billed",
              "invoice invoices.json: potential, not confirmed: the invoice also bills usage that is matched to no plan, on line in_1/x, and the missing units may be there",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
    const unknown = [use('80', 800), { id: 'x', kind: 'other', amountMinor: 200, unmatchedUsage: 'unknown' } as Line];
    expect(whole(run(flat, usage(100), { invoices: [invoice(unknown)] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_shortfall a": [
              "The invoice bills 20 units less than the ledger for a",
              200,
              "price(100) − price(80) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the invoice usage (80), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 100 billable units in the period",
              "invoice invoices.json: a: 80 units billed",
              "invoice in_1/u: usage: quantity 80",
              "invoice invoices.json: potential, not confirmed: the invoice also bills usage that is matched to no plan, on line in_1/x, and the missing units may be there",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });
});

describe('a usage charge off, while the period\'s invoices are still to come', () => {
  it('the minimum charge is worked out when the rest is billed, and may cover it either way', () => {
    const minimum: Model = { ...flat, minimumCharge: '15' };
    expect(whole(run(minimum, usage(100), { providerTotals: { a: '100' }, detectedAt: '2026-02-01T00:30:00Z', invoices: [invoice([use('100', 1100)], { status: 'draft' })] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential usage_price a": [
              "The invoice charges 11.00 for 100 units; plan std prices them at 10.00 (100 units × 0.1)",
              -100,
              "plan std applied to the invoice's own quantity (100): 100 units × 0.1 = 10.00; minus the invoiced usage amount; potential: the plan's minimum charge of 15.00 is worked out when the rest of the period is billed, and may cover this either way; potential: the invoice is still a draft, and can be corrected before it is final",
              "invoice in_1/u: usage: quantity 100, 11.00 USD",
            ],
          },
        ],
        "notChecked": [],
      }
    `);
  });

  it('held back by the provider for this customer', () => {
    expect(whole(run(flat, usage(100), { providerTotals: { a: '100' }, invoicesHeldBack: { a: 'a threshold invoice is pending' }, invoices: [invoice([use('60', 600)])] }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Invoices for 1 customer: one is not final, could not be read, or bills usage across the period's edge, so usage missing from the others is not reported as unbilled (a: a threshold invoice is pending). Run again when it is final, or on the period it bills (--customer-periods).",
        ],
      }
    `);
  });
});

