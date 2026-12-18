/**
 * Records, count and invoice (engine/settle.ts), every word of what is found: the months of financial-review.test.ts
 * section 24, where the cause and the amount of each finding are stated, with the titles, the evidence and how each amount
 * was worked out. Written to kill the mutants Stryker found surviving (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import { parseLedger, parseTestFile, submittedFromRecording, type AssuranceInput, type AssuranceReport, type NormalizedInvoice, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
const AFTER_WINDOW = '2026-01-11T13:00:00Z';
type Model = AssuranceInput['plan']['model'];
const flat: Model = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
const rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' as const };
const rec = (id: string, quantity: string, timestamp = T, receivedAt = timestamp): RecordedEvent => ({ id, customer: 'a', eventName: 'api', quantity, timestamp, receivedAt });
const ledger = (...rows: string[]) => parseLedger(['id,customer,quantity,timestamp', ...rows].join('\n'), 'ledger.csv');
const usageLine = (quantity: string | undefined, amountMinor: number): NormalizedInvoice['lines'][number] => ({ id: 'u', kind: 'usage', ...(quantity === undefined ? {} : { quantity }), amountMinor, period });
const invoice = (lines: NormalizedInvoice['lines'], over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: 'in_1', customer: 'a', status: 'paid', period, currency: 'usd', totalMinor: lines.reduce((s, l) => s + l.amountMinor, 0), source: 'invoices.json', lines, ...over });

function run(usage: AssuranceInput['usage'], sent: RecordedEvent[] | null, over: Partial<AssuranceInput> = {}): AssuranceReport {
  const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe', lateArrivalGraceSeconds: 3600 }, plans: { std: flat } });
  return reconcileRevenue({
    period, plan: { name: 'std', model: flat }, aggregation: 'sum', usage, detectedAt: '2026-02-03T00:00:00Z', rules, usageSource: 'ledger.csv', providerSource: 'stripe meter', invoicesSource: 'invoices.json',
    ...(sent ? { submitted: submittedFromRecording(file, sent, period, 'sent.jsonl'), submittedSource: 'sent.jsonl' } : {}), ...over,
  });
}
/** Every word of each finding, and the notes of what was not checked. */
const whole = (r: AssuranceReport) => ({
  found: r.discrepancies.map((d) => ({ [`${d.confidence} ${d.cause} ${d.customer}`]: [d.title, d.impact.amountMinor, d.impact.method, ...d.evidence.map((e) => `${e.kind} ${e.ref}: ${e.detail}`)] })),
  ...(r.notChecked.length ? { notChecked: r.notChecked } : {}),
});
const usage = (q: number) => ledger(`e,a,${q},${T}`);
const bills = (q: number, over: Partial<NormalizedInvoice> = {}) => ({ invoices: [invoice([usageLine(String(q), q * 10)], over)] });
const three = (recorded: number, counted: number, invoiced: number, over: Partial<AssuranceInput> = {}) => run(usage(recorded), null, { providerTotals: { a: String(counted) }, ...bills(invoiced), ...over });
const twice = [rec('e1', '50'), rec('e2', '50'), rec('e2', '50', T, AFTER_WINDOW)];
const two = ledger(`e1,a,50,${T}`, `e2,a,50,${T}`);

describe('settleCounts: the count is not the middle one', () => {
  it('the invoice bills what was recorded: a note, in both directions', () => {
    expect(whole(three(150, 100, 150))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate count_disagrees a": [
              "The provider counted 100 units for a; your records and the invoice agree on 150",
              null,
              "Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units counted",
              "invoice in_1/u: usage: quantity 150, 15.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    expect(whole(three(100, 150, 100))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate count_disagrees a": [
              "The provider counted 150 units for a; your records and the invoice agree on 100",
              null,
              "Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.",
              "ledger ledger.csv: a: 100 billable units in the period",
              "provider_total stripe meter: a: 150 units counted",
              "invoice in_1/u: usage: quantity 100, 10.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('the events that explain the count are named in the note, and claim no money', () => {
    expect(whole(run(two, twice, { providerTotals: { a: '150' }, ...bills(100) }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate count_disagrees a": [
              "The provider counted 150 units for a; your records and the invoice agree on 100",
              null,
              "Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.",
              "ledger ledger.csv: a: 100 billable units in the period",
              "provider_total stripe meter: a: 150 units counted",
              "invoice in_1/u: usage: quantity 100, 10.00 USD",
              "model events: explains the count, not the bill, so it is not claimed: Event e2 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('with a send log and no count, the requests sent are the count', () => {
    const sent = [rec('e1', '50'), rec('e2', '50'), rec('e3', '50')];
    expect(whole(run(ledger(`e1,a,50,${T}`, `e2,a,50,${T}`, `e3,a,50,${T}`, `e4,a,50,${T}`), sent, bills(200)))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate count_disagrees a": [
              "The requests sent predict 150 units for a; your records and the invoice agree on 200",
              null,
              "Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.",
              "ledger ledger.csv: a: 200 billable units in the period",
              "model sent.jsonl: a: 150 units predicted from the requests sent",
              "invoice in_1/u: usage: quantity 200, 20.00 USD",
              "model send log: the invoice bills usage the send log does not show as counted: the send log has a gap (a crash or a failed write between sending and logging), or the usage reached the provider another way",
              "model events: explains the count, not the bill, so it is not claimed: Event e4 was never sent to the provider",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "The provider's own totals: billed usage is Kirbege's prediction from the requests sent, so drops are "potential" until checked against the provider.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('the invoice between the two, and beyond the records', () => {
    expect(whole(three(150, 100, 120))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "confirmed provider_shortfall a": [
              "The invoice bills 30 units less than the ledger for a",
              300,
              "price(150) − price(120) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the invoice usage (120), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 150 billable units in the period",
              "invoice invoices.json: a: 120 units billed, where the provider counted 100",
              "invoice in_1/u: usage: quantity 120",
            ],
          },
          {
            "investigate count_disagrees a": [
              "The provider counted 100 units for a; your records hold 150 and the invoice bills 120, and those two are compared with each other",
              null,
              "Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units counted",
              "invoice in_1/u: usage: quantity 120, 12.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    expect(whole(three(100, 80, 130))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate count_disagrees a": [
              "The provider counted 80 units for a; your records hold 100 and the invoice bills 130, and those two are compared with each other",
              null,
              "Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.",
              "ledger ledger.csv: a: 100 billable units in the period",
              "provider_total stripe meter: a: 80 units counted",
              "invoice in_1/u: usage: quantity 130, 13.00 USD",
            ],
          },
          {
            "confirmed invoice_quantity a": [
              "The invoice bills 130 units; your records hold 100, and the provider counted 80",
              -300,
              "price(100) − price(130) with plan std",
              "ledger ledger.csv: a: 100 billable units in the period, nearer to the invoice than the 80 counted",
              "invoice in_1/u: usage: quantity 130, 13.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });
});

describe('settleCounts: when the invoice cannot settle it', () => {
  it('one that may not be complete, or is a draft', () => {
    expect(whole(three(150, 100, 120, { detectedAt: '2026-01-20T00:00:00Z' }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate count_disagrees a": [
              "The provider counted 100 units for a; your records hold 150 and the invoice bills 120, and those two are compared with each other",
              null,
              "Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units counted",
              "invoice in_1/u: usage: quantity 120, 12.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Invoices for 1 customer: the period has not ended, so their usage is not invoiced yet.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    expect(whole(three(100, 150, 60, { detectedAt: '2026-01-20T00:00:00Z' }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_excess a": [
              "The provider counted 50 units more than the ledger for a",
              -500,
              "price(100) − price(150) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (150), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 100 billable units in the period",
              "provider_total stripe meter: a: 150 units billed",
              "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
            ],
          },
        ],
        "notChecked": [
          "Invoices for 1 customer: the period has not ended, so their usage is not invoiced yet.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    expect(whole(run(two, twice, { providerTotals: { a: '150' }, ...bills(60, { status: 'draft' }) }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential resent_after_window a": [
              "Event e2 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
              -500,
              "price(100) − price(150) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (150), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e2: a: 50 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #2: a: 50 at 2026-01-10T12:00:00Z → counted: counted",
              "submitted sent.jsonl #3: a: 50 at 2026-01-10T12:00:00Z → counted: counted AGAIN: identifier "e2" repeats event e2 but arrived after the 24h dedupe window",
              "provider_total stripe meter: the provider counted 150 for a, 50 units more than the ledger and the other findings account for, which covers this event",
              "invoice invoices.json: potential, not confirmed: the invoice does not show these units billed: it bills 60 units, less than the 150 counted, and it may not be complete",
            ],
          },
          {
            "potential invoice_quantity a": [
              "The invoice bills 60 units; the provider counted 150",
              900,
              "price(150) − price(60) with plan std; potential: an invoice is still a draft, and its lines can change until it is final",
              "invoice in_1/u: usage: quantity 60, 6.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('usage counted after billing ended', () => {
    const ended = { providerAfterBillingEnded: { a: { from: '2026-01-25T00:00:00Z', units: '50' } } };
    expect(whole(three(100, 150, 100, ended))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate usage_after_billing_ended a": [
              "50 units were counted for a after its last billed usage line ended (2026-01-25T00:00:00Z), and no invoice read bills them: the subscription ended, or it renewed then and its next invoice bills them",
              500,
              "price(150) − price(100) with plan std: the provider's count includes these units, so they are priced as the last units of it",
              "provider_total stripe meter: counted 50 units from 2026-01-25T00:00:00Z to the period's end",
              "invoice in_1/u: usage: quantity 100, 2026-01-01T00:00:00Z to 2026-02-01T00:00:00Z",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    expect(whole(three(150, 130, 100, ended))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_shortfall a": [
              "The provider counted 20 units less than the ledger for a",
              200,
              "price(150) − price(130) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (130), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 130 units billed",
              "invoice invoices.json: potential, not confirmed: the provider counted 130 units, 50 of them after the last usage line on the invoice ended, and your records hold 150: whether those are in your records as well is not known, so what is owed for the time that was billed is not either",
            ],
          },
          {
            "investigate usage_after_billing_ended a": [
              "50 units were counted for a after its last billed usage line ended (2026-01-25T00:00:00Z), and no invoice read bills them: the subscription ended, or it renewed then and its next invoice bills them",
              500,
              "price(130) − price(80) with plan std: the provider's count includes these units, so they are priced as the last units of it",
              "provider_total stripe meter: counted 50 units from 2026-01-25T00:00:00Z to the period's end",
              "invoice in_1/u: usage: quantity 100, 2026-01-01T00:00:00Z to 2026-02-01T00:00:00Z",
            ],
          },
          {
            "potential invoice_quantity a": [
              "The invoice bills 100 units; the provider counted 80",
              -200,
              "price(80) − price(100) with plan std; potential: the provider counted 130 units, 50 of them after the last usage line on the invoice ended, and your records hold 150: whether those are in your records as well is not known, so what is owed for the time that was billed is not either",
              "invoice in_1/u: usage: quantity 100, 10.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('records that may not all be usage of the period', () => {
    expect(whole(run([...usage(100), { id: 'x', customer: 'a', quantity: '50' }], null, { providerTotals: { a: '100' }, ...bills(150) }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate unexplained a": [
              "50 units in the ledger for a are not billed, but some of a's ledger rows have no time and may belong to another period",
              500,
              "price(150) − price(100) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (100), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
            ],
          },
          {
            "potential invoice_quantity a": [
              "The invoice bills 150 units; the provider counted 100",
              -500,
              "price(100) − price(150) with plan std; potential: your records hold 150 units, more than was counted, though some of their rows have no time: if they are all usage of this period, the invoice does not bill too much",
              "invoice in_1/u: usage: quantity 150, 15.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    expect(whole(run(ledger(`e,a,50,${T}`, `f,a,50,${T}`, `f,a,50,${T}`), null, { providerTotals: { a: '100' }, ...bills(150) }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential ledger_duplicate a": [
              "50 of the units the provider did not count for a come from 1 ledger row that repeats another row exactly (same quantity and time, and the same ID or none)",
              500,
              "price(150) − price(100) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (100), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
              "ledger ledger.csv: 1 row repeats another exactly, 50 units: repeated export rows (nothing lost) or distinct usage that looks the same (lost)",
            ],
          },
          {
            "potential invoice_quantity a": [
              "The invoice bills 150 units; the provider counted 100",
              -500,
              "price(100) − price(150) with plan std; potential: your records hold 150 units, more than was counted, though 1 of their rows repeats another exactly: if they are all usage of this period, the invoice does not bill too much",
              "invoice in_1/u: usage: quantity 150, 15.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('usage the count lacks may be on a line matched to no plan', () => {
    const lines = [usageLine('100', 1000), { id: 'x', kind: 'other' as const, description: 'API calls (legacy price)', amountMinor: 500, unmatchedUsage: 'same_meter' as const }];
    expect(whole(run(usage(150), null, { providerTotals: { a: '100' }, invoices: [invoice(lines)] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_shortfall a": [
              "The provider counted 50 units less than the ledger for a",
              500,
              "price(150) − price(100) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (100), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
              "invoice invoices.json: potential, not confirmed: the invoice also bills usage that is matched to no plan, on line in_1/x "API calls (legacy price)", and the missing units may be there",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });
});

describe('settleCounts: an invoice that shows no quantity', () => {
  const charged = (minor: number, over: Partial<AssuranceInput> = {}) => run(usage(150), null, { providerTotals: { a: '100' }, invoices: [invoice([usageLine(undefined, minor)])], ...over });

  it('its charge says which of the two it bills, or that it is neither', () => {
    expect(whole(charged(1500))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate count_disagrees a": [
              "The provider counted 100 units for a; your records hold 150, and the invoice, which charges 15.00 for usage, is compared with those",
              null,
              "Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units counted",
              "invoice in_1/u: usage: quantity ?, 15.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    expect(whole(charged(1300))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_shortfall a": [
              "The provider counted 50 units less than the ledger for a",
              500,
              "price(150) − price(100) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (100), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
              "invoice invoices.json: potential, not confirmed: the provider counted 100 units and your records hold 150, and the invoice, which shows no quantity, charges 13.00: more than the price of the one (10.00) and less than the price of the other (15.00). Only the difference between the records and the invoice is owed, and how many units it bills is not known",
            ],
          },
          {
            "potential usage_price a": [
              "The invoice charges 13.00 for 100 units; plan std prices them at 10.00",
              -300,
              "plan std applied to what the provider counted (100; the invoice shows no quantity): 100 units × 0.1 = 10.00; minus the invoiced usage amount; potential: the provider counted 100 units and your records hold 150, and the invoice, which shows no quantity, charges 13.00: more than the price of the one (10.00) and less than the price of the other (15.00). Only the difference between the records and the invoice is owed, and how many units it bills is not known",
              "invoice in_1/u: usage: quantity ?, 13.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('above the count, not complete yet', () => {
    expect(whole(run(usage(100), null, { providerTotals: { a: '150' }, invoices: [invoice([usageLine(undefined, 600)])], detectedAt: '2026-01-20T00:00:00Z' }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_excess a": [
              "The provider counted 50 units more than the ledger for a",
              -500,
              "price(100) − price(150) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (150), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 100 billable units in the period",
              "provider_total stripe meter: a: 150 units billed",
              "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Invoices for 1 customer: the period has not ended, so their usage is not invoiced yet.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('not compared: in another currency, a price the plan may not describe, or units the same price either way', () => {
    expect(whole(charged(1500, { invoices: [invoice([usageLine(undefined, 1500)], { currency: 'eur' })] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_shortfall a": [
              "The provider counted 50 units less than the ledger for a",
              null,
              "Not priced: their invoice in_1 is in EUR, and the plan in USD, so plan std may not be this customer's price",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
              "not_known pricing: potential, not confirmed: what a difference is worth under this pricing is not known (their invoice in_1 is in EUR, and the plan in USD)",
            ],
          },
          {
            "investigate currency a": [
              "Invoice in_1 is in EUR, the plan is in USD",
              null,
              "Not priced: different currencies.",
              "invoice in_1/u: usage: quantity ?, 15.00 EUR",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Prices for 1 customer, which the plan may not describe (a: their invoice in_1 is in EUR, and the plan in USD): their price comparisons are only to investigate and amounts priced with the plan are left out.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    expect(whole(charged(1500, { priceUnknown: { a: 'two plans fit' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "confirmed provider_shortfall a": [
              "The provider counted 50 units less than the ledger for a",
              null,
              "Not priced: two plans fit, so plan std may not be this customer's price",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
            ],
          },
          {
            "investigate usage_price a": [
              "The invoice charges 15.00 for 100 units; plan std prices them at 10.00 (to investigate: two plans fit)",
              -500,
              "plan std applied to what the provider counted (100; the invoice shows no quantity): 100 units × 0.1 = 10.00; minus the invoiced usage amount",
              "invoice in_1/u: usage: quantity ?, 15.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Prices for 1 customer, which the plan may not describe (a: two plans fit): their price comparisons are only to investigate and amounts priced with the plan are left out.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    const allowance: Model = { currency: 'usd', includedUnits: '200', usage: { type: 'per_unit', unitPrice: '0.10' } };
    expect(whole(charged(0, { plan: { name: 'std', model: allowance } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "confirmed provider_shortfall a": [
              "The provider counted 50 units less than the ledger for a",
              0,
              "price(150) − price(100) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (100), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });
});

describe('holdUnshown, holdOutsideBilledTime and whom the records know', () => {
  it('too much counted, and no invoice read for the customer: nothing shows they were charged for it', () => {
    const forB = invoice([usageLine('100', 1000)], { id: 'in_b', customer: 'b' });
    expect(whole(run(ledger(`e,a,100,${T}`, `f,b,100,${T}`), null, { providerTotals: { a: '150', b: '100' }, invoices: [forB] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_excess a": [
              "The provider counted 50 units more than the ledger for a",
              -500,
              "price(100) − price(150) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (150), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 100 billable units in the period",
              "provider_total stripe meter: a: 150 units billed",
              "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
            ],
          },
          {
            "potential missing_invoice a": [
              "No invoice for a covers the period, but the plan charges 10.00 USD for its usage",
              1000,
              "The plan's charge for 100 units, which no invoice for the period bills. Potential: the invoice may not be issued yet.",
              "ledger ledger.csv: a: 100 units",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    // An event counted twice, which is proven: held back all the same.
    expect(whole(run(ledger(`e1,a,50,${T}`, `e2,a,50,${T}`, `f,b,100,${T}`), [...twice, { ...rec('f', '100'), customer: 'b' }], { providerTotals: { a: '150', b: '100' }, invoices: [forB] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential resent_after_window a": [
              "Event e2 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
              -500,
              "price(100) − price(150) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (150), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e2: a: 50 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #2: a: 50 at 2026-01-10T12:00:00Z → counted: counted",
              "submitted sent.jsonl #3: a: 50 at 2026-01-10T12:00:00Z → counted: counted AGAIN: identifier "e2" repeats event e2 but arrived after the 24h dedupe window",
              "provider_total stripe meter: the provider counted 150 for a, 50 units more than the ledger and the other findings account for, which covers this event",
              "invoice invoices.json: potential, not confirmed: no invoice for the period was read for a, so nothing shows that they were charged for these units",
            ],
          },
          {
            "potential missing_invoice a": [
              "No invoice for a covers the period, but the plan charges 10.00 USD for its usage",
              1000,
              "The plan's charge for 100 units, which no invoice for the period bills. Potential: the invoice may not be issued yet.",
              "ledger ledger.csv: a: 100 units",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('a customer with no row in the records is not settled from them, unless the records say they hold the customer', () => {
    const forB = invoice([usageLine('20', 200)], { id: 'in_b', customer: 'b' });
    const both = { providerTotals: { a: '100', b: '50' }, invoices: [...bills(100).invoices, forB] };
    expect(whole(run(usage(100), null, both))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate unexplained b": [
              "50 units billed to b beyond the ledger and no event explains it",
              -500,
              "price(0) − price(50) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (50), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: b: 0 billable units in the period",
              "provider_total stripe meter: b: 50 units billed",
            ],
          },
          {
            "potential invoice_quantity b": [
              "The invoice bills 20 units; the provider counted 50",
              300,
              "price(50) − price(20) with plan std",
              "invoice in_b/u: usage: quantity 20, 2.00 USD",
              "not_known whole: potential, not confirmed: whether as much is owed in all is not known (the plan charges 0.00 for their records and they were invoiced 2.00, and what is found missing from their bill comes to 3.00)",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    expect(whole(run(usage(100), null, { ...both, customersInRecords: ['a', 'b'] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate count_disagrees b": [
              "The provider counted 50 units for b; your records hold 0 and the invoice bills 20, and those two are compared with each other",
              null,
              "Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.",
              "ledger ledger.csv: b: 0 billable units in the period",
              "provider_total stripe meter: b: 50 units counted",
              "invoice in_b/u: usage: quantity 20, 2.00 USD",
            ],
          },
          {
            "investigate unexplained b": [
              "20 units billed to b beyond the ledger and no event explains it",
              -200,
              "price(0) − price(20) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the invoice usage (20), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: b: 0 billable units in the period",
              "invoice invoices.json: b: 20 units billed, where the provider counted 50",
              "invoice in_b/u: usage: quantity 20",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('usage dated before the time the invoice bills: nothing shows it was owed', () => {
    const late = { ...usageLine('50', 500), period: { start: '2026-01-15T00:00:00Z', end: period.end } };
    const sent = [rec('e2', '50', '2026-01-20T00:00:00Z')];
    expect(whole(run(ledger('e1,a,50,2026-01-05T00:00:00Z', 'e2,a,50,2026-01-20T00:00:00Z'), sent, { providerTotals: { a: '50' }, invoices: [invoice([late])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate never_sent a": [
              "Event e1 was never sent to the provider",
              500,
              "price(100) − price(50) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (50), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 50 at 2026-01-05T00:00:00Z",
              "submitted e1: no request with this identifier was sent",
              "provider_total stripe meter: the provider counted 50 for a, 50 below the ledger, which covers this event",
              "invoice invoices.json: to investigate, not confirmed: the invoices charge a for part of the period only (2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z), and this event is dated outside it: usage from a trial, or after a cancellation, may not be billable",
            ],
          },
        ],
        "notChecked": [
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });

  it('an invoice with no quantity that cannot be priced here: a line in another unit, one outside the period, or a customer billed apart', () => {
    const charged = (line: Partial<NormalizedInvoice['lines'][number]>, over: Partial<AssuranceInput> = {}) => whole(run(usage(150), null, { providerTotals: { a: '100' }, invoices: [invoice([{ ...usageLine(undefined, 1300), ...line }])], ...over }));
    // (A charge in a unit that is not money is read as nothing.)
    expect(charged({ amountUnit: 'credits', amountMinor: 0 })).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_shortfall a": [
              "The provider counted 50 units less than the ledger for a",
              500,
              "price(150) − price(100) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (100), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
              "not_known pricing: potential, not confirmed: what a difference is worth under this pricing is not known (their usage is charged in "credits", not in money)",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Usage charged in "credits" (not money) for 1 customer: the invoiced quantity is compared; the charge, and how prepaid amounts in that unit were drawn down or converted to money, are not, and neither are that customer's minimum charge, agreed discount, prepaid credit and commitments, which are worked out from the usage charge.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    expect(charged({ period: { start: '2025-12-01T00:00:00Z', end: '2026-01-15T00:00:00Z' } })).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_shortfall a": [
              "The provider counted 50 units less than the ledger for a",
              500,
              "price(150) − price(100) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (100), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
              "not_known whole: potential, not confirmed: whether as much is owed in all is not known (the plan charges 15.00 for their records and they were invoiced 13.00, and what is found missing from their bill comes to 5.00)",
            ],
          },
          {
            "investigate usage_price a": [
              "The invoice charges 13.00 for 100 units; plan std prices them at 10.00, and the invoice's usage is not this period's alone: the two cannot be compared",
              -300,
              "plan std applied to what the provider counted (100; the invoice shows no quantity): 100 units × 0.1 = 10.00; minus the invoiced usage amount",
              "invoice in_1/u: usage: quantity ?, 13.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
    const tiered: Model = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] } };
    expect(charged({}, { plan: { name: 'std', model: tiered }, billedApart: { a: { parts: ['s1', 's2'] } } })).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "confirmed provider_shortfall a": [
              "The provider counted 50 units less than the ledger for a",
              null,
              "Not priced: a is billed on 2 subscriptions, the tiers, allowance or minimum of plan std start again on each, and which of them these units are on is not known",
              "ledger ledger.csv: a: 150 billable units in the period",
              "provider_total stripe meter: a: 100 units billed",
            ],
          },
          {
            "potential usage_price a": [
              "The invoice charges 13.00 for 100 units; plan std prices them at 10.00 (billed on 2 subscriptions, each priced on its own, and the invoice does not say which of them these units are on: priced on each, they may cost more or less)",
              -300,
              "plan std applied to what the provider counted (100; the invoice shows no quantity): Tier 1 (up to 100): 100 units × 0.1 = 10.00; minus the invoiced usage amount",
              "invoice in_1/u: usage: quantity ?, 13.00 USD",
            ],
          },
        ],
        "notChecked": [
          "Invoice quantities for 1 customer: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.",
          "Discounts, credits, proration and tax on invoices are not compared with the plan.",
          "What single units are worth for 1 customer billed on several subscriptions (a: 2): the plan's tiers, allowance or minimum start again on each, and which of them a difference falls on is not known. Their usage is compared, findings on it carry no amount, and what the invoices charge is compared with the price of each subscription's own usage.",
          "Plans per customer: every customer is priced with plan "std".",
        ],
      }
    `);
  });
});

describe('settleCounts: most customers counted at one ratio of their records', () => {
  const cs = ['a', 'b', 'c', 'd', 'e'];
  const usage60 = ledger(...cs.map((c) => `e${c},${c},60,${T}`));
  const each = (q: number) => cs.map((c) => invoice([usageLine(String(q), q * 10)], { id: `in_${c}`, customer: c }));
  const causes = (r: AssuranceReport) => r.discrepancies.map((d) => `${d.customer} ${d.confidence} ${d.cause}`);

  it('invoiced on the count: the records are in another unit, and nothing is settled from them', () => {
    expect(causes(run(usage60, null, { providerTotals: Object.fromEntries(cs.map((c) => [c, '1'])), invoices: each(1) }))).toEqual(cs.map((c) => `${c} investigate systematic_difference`));
  });

  it('invoiced on the records: it is the count that is, and each count is a note', () => {
    expect(causes(run(usage60, null, { providerTotals: Object.fromEntries(cs.map((c) => [c, '1'])), invoices: each(60) }))).toEqual(cs.map((c) => `${c} investigate count_disagrees`));
  });

  it('most of them invoiced on the count, one on its records: the one is not settled from its records either', () => {
    const invoices = cs.map((c) => invoice([usageLine(c === 'e' ? '60' : '1', 10)], { id: `in_${c}`, customer: c }));
    expect(causes(run(usage60, null, { providerTotals: Object.fromEntries(cs.map((c) => [c, '1'])), invoices }))).toMatchInlineSnapshot(`
      [
        "a investigate systematic_difference",
        "b investigate systematic_difference",
        "c investigate systematic_difference",
        "d investigate systematic_difference",
        "e investigate systematic_difference",
        "e confirmed invoice_quantity",
        "e confirmed usage_price",
      ]
    `);
  });

  it('as many invoiced on the count as on the records, and one with no quantity: each count on the records is a note', () => {
    const on = { a: '1', b: '1', c: '60', d: '60', e: undefined } as Record<string, string | undefined>;
    const invoices = cs.map((c) => invoice([usageLine(on[c], 10)], { id: `in_${c}`, customer: c }));
    expect(causes(run(usage60, null, { providerTotals: Object.fromEntries(cs.map((c) => [c, '1'])), invoices }))).toMatchInlineSnapshot(`
      [
        "a investigate systematic_difference",
        "b investigate systematic_difference",
        "c investigate count_disagrees",
        "c confirmed usage_price",
        "d investigate count_disagrees",
        "d confirmed usage_price",
        "e investigate systematic_difference",
      ]
    `);
  });
});

describe('settle.ts: more of what each note and hold says', () => {
  it('a count six events explain, beside six invoice lines: five of each named, then how many more', () => {
    const ids = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'];
    const sent = ids.flatMap((id) => [rec(id, '10'), rec(id, '10', T, AFTER_WINDOW)]);
    const lines = ids.map((id) => ({ ...usageLine('10', 100), id: `u_${id}` }));
    const r = run(ledger(...ids.map((id) => `${id},a,10,${T}`)), sent, { providerTotals: { a: '120' }, invoices: [invoice(lines)] });
    const note = r.discrepancies.find((d) => d.cause === 'count_disagrees')!;
    expect([note.category, note.confidence, note.expected, note.actual, note.measure, note.evidence.map((e) => `${e.kind} ${e.ref}: ${e.detail}`)]).toMatchInlineSnapshot(`
      [
        "unexplained_difference",
        "investigate",
        "60",
        "120",
        "units",
        [
          "ledger ledger.csv: a: 60 billable units in the period",
          "provider_total stripe meter: a: 120 units counted",
          "invoice in_1/u_e1: usage: quantity 10, 1.00 USD",
          "invoice in_1/u_e2: usage: quantity 10, 1.00 USD",
          "invoice in_1/u_e3: usage: quantity 10, 1.00 USD",
          "invoice in_1/u_e4: usage: quantity 10, 1.00 USD",
          "invoice in_1/u_e5: usage: quantity 10, 1.00 USD",
          "model events: explains the count, not the bill, so it is not claimed: Event e1 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
          "model events: explains the count, not the bill, so it is not claimed: Event e2 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
          "model events: explains the count, not the bill, so it is not claimed: Event e3 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
          "model events: explains the count, not the bill, so it is not claimed: Event e4 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
          "model events: explains the count, not the bill, so it is not claimed: Event e5 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
          "model events: and 1 more like these",
        ],
      ]
    `);
  });
  it('with no names for the sources, the refs say what they are', () => {
    const r = run(usage(150), null, { providerTotals: { a: '100' }, ...bills(150), usageSource: undefined, providerSource: undefined, invoicesSource: undefined });
    expect(r.discrepancies.map((d) => d.evidence.map((e) => `${e.kind} ${e.ref}`))).toMatchInlineSnapshot(`
      [
        [
          "ledger ledger",
          "provider_total provider",
          "invoice in_1/u",
        ],
      ]
    `);
  });
  it('records above the count by rows that repeat another: two of them', () => {
    const r = run(ledger(`e1,a,50,${T}`, `e2,a,50,${T}`, `e2,a,50,${T}`, `e2,a,50,${T}`), null, { providerTotals: { a: '100' }, ...bills(200) });
    expect(r.discrepancies.flatMap((d) => [d.impact.method, ...d.evidence.map((e) => e.detail)]).filter((x) => x.includes('rows repeat'))).toMatchInlineSnapshot(`
      [
        "2 rows repeat another exactly, 100 units: repeated export rows (nothing lost) or distinct usage that looks the same (lost)",
        "price(100) − price(200) with plan std; potential: your records hold 200 units, more than was counted, though 2 of their rows repeat another exactly: if they are all usage of this period, the invoice does not bill too much",
      ]
    `);
  });
  it('a count above the records, on an invoice that may not be complete: what it does not show billed', () => {
    const above = (inv: NormalizedInvoice, over: Partial<AssuranceInput> = {}) => whole(run(usage(100), null, { providerTotals: { a: '150' }, invoices: [inv], providerAfterBillingEnded: { z: { from: T, units: '1' } }, ...over })).found;
    expect(above(invoice([usageLine('100', 1000)], { status: 'draft' }))).toMatchInlineSnapshot(`
      [
        {
          "potential provider_excess a": [
            "The provider counted 50 units more than the ledger for a",
            -500,
            "price(100) − price(150) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (150), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 100 billable units in the period",
            "provider_total stripe meter: a: 150 units billed",
            "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
          ],
        },
        {
          "potential invoice_quantity a": [
            "The invoice bills 100 units; the provider counted 150",
            500,
            "price(150) − price(100) with plan std; potential: an invoice is still a draft, and its lines can change until it is final",
            "invoice in_1/u: usage: quantity 100, 10.00 USD",
          ],
        },
      ]
    `);
    expect(above(invoice([usageLine(undefined, 1000)], { status: 'draft' }))).toMatchInlineSnapshot(`
      [
        {
          "potential provider_excess a": [
            "The provider counted 50 units more than the ledger for a",
            -500,
            "price(100) − price(150) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (150), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 100 billable units in the period",
            "provider_total stripe meter: a: 150 units billed",
            "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
          ],
        },
        {
          "potential usage_price a": [
            "The invoice charges 10.00 for 150 units; plan std prices them at 15.00",
            500,
            "plan std applied to what the provider counted (150; the invoice shows no quantity): 150 units × 0.1 = 15.00; minus the invoiced usage amount; potential: an invoice is still a draft, and its lines can change until it is final",
            "invoice in_1/u: usage: quantity ?, 10.00 USD",
          ],
        },
      ]
    `);
    expect(above(invoice([usageLine('100', 1000)], { status: 'draft' }), { invoicesHeldBack: { a: 'a threshold invoice is pending' } })).toMatchInlineSnapshot(`
      [
        {
          "potential provider_excess a": [
            "The provider counted 50 units more than the ledger for a",
            -500,
            "price(100) − price(150) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (150), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 100 billable units in the period",
            "provider_total stripe meter: a: 150 units billed",
            "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
          ],
        },
      ]
    `);
    // Billed for part of the period, and some of the records are dated outside it: not settled from the records.
    const part = { ...usageLine('100', 1000), period: { start: period.start, end: '2026-01-20T00:00:00Z' } };
    expect(whole(run(ledger(`e1,a,50,${T}`, 'e2,a,50,2026-01-25T00:00:00Z'), null, { providerTotals: { a: '150' }, invoices: [invoice([part])] })).found.map((f) => Object.keys(f)[0])).toMatchInlineSnapshot(`
      [
        "potential provider_excess a",
        "investigate other_period_invoice a",
      ]
    `);
  });
  it('an invoice with no quantity: where its charge lies between the price of the records and of the count, to a cent', () => {
    /** What became of it: settled (a note), between the two (unclear), or neither. */
    const at = (recorded: number, counted: number, charge: number) => {
      const r = run(usage(recorded), null, { providerTotals: { a: String(counted) }, invoices: [invoice([usageLine(undefined, charge)])] });
      const said = r.discrepancies.flatMap((d) => [d.impact.method, ...d.evidence.map((e) => e.detail)]);
      return r.discrepancies.some((d) => d.cause === 'count_disagrees') ? 'settled' : said.some((x) => x.includes('which shows no quantity, charges')) ? 'between' : 'neither';
    };
    expect([1499, 1500, 1498, 1002, 1001].map((c) => at(100, 150, c))).toEqual(['neither', 'neither', 'between', 'between', 'settled']);
    expect([1001, 1002, 1498, 1499].map((c) => at(150, 100, c))).toEqual(['neither', 'between', 'between', 'settled']);
  });
  it('against the requests sent, the note says what they predict', () => {
    const sent = [rec('e1', '50'), rec('e2', '50')];
    const r = run(ledger(`e1,a,50,${T}`, `e2,a,50,${T}`, `e3,a,50,${T}`), sent, { invoices: [invoice([usageLine(undefined, 1200)])] });
    expect(r.discrepancies.flatMap((d) => [d.impact.method, ...d.evidence.map((e) => e.detail)]).filter((x) => x.includes('predict'))).toMatchInlineSnapshot(`
      [
        "potential, not confirmed: the requests sent predict 100 units and your records hold 150, and the invoice, which shows no quantity, charges 12.00: more than the price of the one (10.00) and less than the price of the other (15.00). Only the difference between the records and the invoice is owed, and how many units it bills is not known",
        "plan std applied to what the requests sent predict (100; the invoice shows no quantity): 100 units × 0.1 = 10.00; minus the invoiced usage amount; potential: the requests sent predict 100 units and your records hold 150, and the invoice, which shows no quantity, charges 12.00: more than the price of the one (10.00) and less than the price of the other (15.00). Only the difference between the records and the invoice is owed, and how many units it bills is not known",
      ]
    `);
  });
  it('events of one identifier, some dated outside the time the invoice bills: potential, with how many', () => {
    const late = { ...usageLine('50', 500), period: { start: '2026-01-15T00:00:00Z', end: period.end } };
    const r = run(ledger('e1,a,30,2026-01-05T00:00:00Z', 'e1,a,20,2026-01-20T00:00:00Z', 'e2,a,50,2026-01-20T00:00:00Z'), [rec('e2', '50', '2026-01-20T00:00:00Z')], { providerTotals: { a: '50' }, invoices: [invoice([late])] });
    expect(r.discrepancies.map((d) => [d.confidence, d.cause, d.evidence.at(-1)!.detail])).toMatchInlineSnapshot(`
      [
        [
          "potential",
          "never_sent",
          "potential, not confirmed: the invoices charge a for part of the period only (2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z), and 1 of these 2 events is dated outside it: usage from a trial, or after a cancellation, may not be billable",
        ],
      ]
    `);
  });
  it('by the provider\'s dates for the subscription, with no name for the provider', () => {
    const r = run(ledger('e1,a,50,2026-01-05T00:00:00Z', 'e2,a,50,2026-01-20T00:00:00Z'), [rec('e2', '50', '2026-01-20T00:00:00Z')], { providerTotals: { a: '50' }, ...bills(50), providerSource: undefined, providerSubscribedFor: { a: [{ start: '2026-01-15T00:00:00Z', end: period.end }] } });
    expect(r.discrepancies.map((d) => [d.confidence, d.cause, `${d.evidence.at(-1)!.kind} ${d.evidence.at(-1)!.ref}: ${d.evidence.at(-1)!.detail}`])).toMatchInlineSnapshot(`
      [
        [
          "investigate",
          "never_sent",
          "provider_total provider: to investigate, not confirmed: a's subscription is billed for part of the period only (2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z), and this event is dated outside it: usage from a trial, or after a cancellation, may not be billable",
        ],
      ]
    `);
  });
  it('a settled count beside another customer\'s finding: only the customer\'s own findings go into the note', () => {
    const r = run(ledger(`e1,a,150,${T}`, `e2,b,50,${T}`), null, {
      providerTotals: { a: '100', b: '50' },
      invoices: [invoice([usageLine('150', 1500)]), invoice([usageLine('40', 400)], { id: 'in_b', customer: 'b' })],
    });
    expect(r.discrepancies.map((d) => `${d.customer} ${d.confidence} ${d.cause}`)).toMatchInlineSnapshot(`
      [
        "a investigate count_disagrees",
        "b confirmed invoice_quantity",
      ]
    `);
  });
  it('an event counted late and on no invoice stays a finding of its own beside a settled count', () => {
    const sent = (id: string, status: 'counted' | 'late') => ({ id, customer: 'a', quantity: '50', timestamp: T, status, message: status, ref: `sent.jsonl:${id}` });
    const r = run(two, null, { providerTotals: { a: '150' }, ...bills(50), submitted: [sent('e1', 'counted'), sent('e2', 'late')], submittedSource: 'sent.jsonl' });
    expect(whole(r).found).toMatchInlineSnapshot(`
      [
        {
          "confirmed late_not_invoiced a": [
            "Event e2 reached Stripe after this period's invoice was finalized: counted, but not billed",
            500,
            "price(100) − price(50) with plan std: the provider's count includes these units, so they are priced as the last units of it",
            "ledger e2: a: 50 at 2026-01-10T12:00:00Z",
            "submitted sent.jsonl:e2: a: 50 at 2026-01-10T12:00:00Z → late: late",
            "model meter model: Stripe counts events that arrive after the invoice is finalized in its usage totals, but bills them on no invoice",
            "invoice in_1/u: the invoice bills 50 units; the provider counted 150, which includes this event",
          ],
        },
        {
          "investigate count_disagrees a": [
            "The provider counted 150 units for a; your records hold 100 and the invoice bills 50, and those two are compared with each other",
            null,
            "Not priced: what a customer owes is the difference between your records and the invoice, and the count changes neither.",
            "ledger ledger.csv: a: 100 billable units in the period",
            "provider_total stripe meter: a: 150 units counted",
            "invoice in_1/u: usage: quantity 50, 5.00 USD",
          ],
        },
      ]
    `);
  });
  it('an invoice with no quantity, beside a base fee: only its usage lines are the charge, and the plan\'s fee is not either', () => {
    const withFee: Model = { ...flat, baseFee: '20.00' };
    const at = (charge: number) => {
      const r = run(usage(100), null, { plan: { name: 'std', model: withFee }, providerTotals: { a: '150' }, invoices: [invoice([{ id: 'f', kind: 'base_fee', amountMinor: 2000, period }, usageLine(undefined, charge)])] });
      return r.discrepancies.map((d) => `${d.confidence} ${d.cause}`);
    };
    expect([at(1000), at(1200), at(1500)]).toMatchInlineSnapshot(`
      [
        [
          "investigate count_disagrees",
        ],
        [
          "potential provider_excess",
          "potential usage_price",
        ],
        [
          "potential provider_excess",
        ],
      ]
    `);
  });
  it('an invoice with no quantity whose usage lines are partly in credits: not priced against the plan', () => {
    const lines = [usageLine(undefined, 1000), { ...usageLine(undefined, 0), id: 'u2', amountUnit: 'credits' }];
    const r = run(usage(100), null, { providerTotals: { a: '150' }, invoices: [invoice(lines)] });
    expect(r.discrepancies.map((d) => `${d.confidence} ${d.cause}`)).toMatchInlineSnapshot(`
      [
        "potential provider_excess",
      ]
    `);
  });
  it('a potential finding held for the invoice is not held again, and the default ref of the invoices is "invoice"', () => {
    const r = run(usage(100), null, { providerTotals: { a: '150' }, invoices: [invoice([usageLine('100', 1000)], { status: 'draft' })], invoicesSource: undefined });
    expect(r.discrepancies.map((d) => [d.confidence, d.cause, d.evidence.map((e) => `${e.kind} ${e.ref}`)])).toMatchInlineSnapshot(`
      [
        [
          "potential",
          "provider_excess",
          [
            "ledger ledger.csv",
            "provider_total stripe meter",
            "model assumption",
          ],
        ],
        [
          "potential",
          "invoice_quantity",
          [
            "invoice in_1/u",
          ],
        ],
      ]
    `);
  });
});
