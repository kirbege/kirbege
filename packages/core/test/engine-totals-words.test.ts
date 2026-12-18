/**
 * The totals (engine/totals.ts), every word of what the provider's count says of what the send log reads: corrections
 * (negative sends the ledger does not hold) that took, did not take, or took in part. Each finding is stated whole,
 * with its warnings. Written to kill the mutants Stryker found surviving (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import { parseLedger, parseTestFile, submittedFromRecording, type AssuranceInput, type AssuranceReport, type NormalizedInvoice, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
const AFTER_WINDOW = '2026-01-11T13:00:00Z'; // 25 hours later: past the 24-hour duplicate window
const T3 = '2026-01-12T12:00:00Z';
type Model = AssuranceInput['plan']['model'];
const flat: Model = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
const rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' as const };
const rec = (id: string, quantity: string, customer = 'a', over: Partial<RecordedEvent> = {}): RecordedEvent => ({ id, customer, eventName: 'api', quantity, timestamp: T, receivedAt: T, ...over });
const ledger = (...rows: string[]) => parseLedger(['id,customer,quantity,timestamp', ...rows].join('\n'), 'ledger.csv');
const unnamed = (...rows: string[]) => parseLedger(['customer,quantity,timestamp', ...rows].join('\n'), 'ledger.csv');
type Line = NormalizedInvoice['lines'][number];
const use = (quantity: string, amountMinor: number, over: Partial<Line> = {}): Line => ({ id: 'u', kind: 'usage', quantity, amountMinor, ...over });
const invoice = (lines: Line[], over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: 'in_1', customer: 'a', status: 'paid', period, currency: 'usd', totalMinor: lines.reduce((t, l) => t + l.amountMinor, 0), source: 'invoices.json', lines, ...over });

function run(usage: AssuranceInput['usage'], sent: RecordedEvent[] | null, over: Partial<AssuranceInput> = {}): AssuranceReport {
  const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe', lateArrivalGraceSeconds: 3600 }, plans: { std: flat } });
  return reconcileRevenue({
    period, plan: { name: 'std', model: flat }, aggregation: 'sum', usage, detectedAt: '2026-02-03T00:00:00Z', rules, usageSource: 'ledger.csv', providerSource: 'stripe meter',
    invoicesSource: 'invoices.json', ...(sent ? { submitted: submittedFromRecording(file, sent, period, 'sent.jsonl'), submittedSource: 'sent.jsonl' } : {}), ...over,
  });
}
const COMMON = new Set(['Plans per customer: every customer is priced with plan "std".']);
const whole = (r: AssuranceReport) => ({
  found: r.discrepancies.map((d) => ({ [`${d.confidence} ${d.cause} ${d.customer}`]: [d.title, d.impact.amountMinor, d.impact.method, ...d.evidence.map((e) => `${e.kind} ${e.ref}: ${e.detail}`)] })),
  warnings: r.warnings,
  notChecked: r.notChecked.filter((n) => !COMMON.has(n)),
});

describe('a correction sent for an event counted twice', () => {
  const usage = ledger(`e1,a,10,${T}`);
  const resent = [rec('e1', '10'), rec('e1', '10', 'a', { receivedAt: AFTER_WINDOW })];
  const fix = (q: string) => rec('fix', q, 'a', { timestamp: T3, receivedAt: T3 });

  it('taken: the count is the ledger, and nothing is reported', () => {
    expect(whole(run(usage, [...resent, fix('-10')], { providerTotals: { a: '10' } }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [
          "1 negative send for a (10 units) is not in the ledger, and the provider counted 10 for a, no more and no less than the ledger and the other findings account for: the send counted too high (10 units) has been corrected already, so it is not reported.",
        ],
      }
    `);
  });

  it('not taken: the count still holds the repeat', () => {
    expect(whole(run(usage, [...resent, fix('-10')], { providerTotals: { a: '20' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential resent_after_window a": [
              "Event e1 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
              -100,
              "price(10) − price(20) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (20), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 10 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: a: 10 at 2026-01-10T12:00:00Z → counted: counted",
              "submitted sent.jsonl #2: a: 10 at 2026-01-10T12:00:00Z → counted: counted AGAIN: identifier "e1" repeats event e1 but arrived after the 24h dedupe window",
              "provider_total stripe meter: the provider counted 20 for a, 10 units more than the ledger and the other findings account for, which covers this event",
              "not_known charged: potential, not confirmed: whether they were charged for it is not known (no invoice of theirs was read)",
            ],
          },
        ],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [
          "1 negative send for a (10 units) is not in the ledger, and the provider counted 20 for a, which still holds everything the send counted too high added (10 units): the provider did not take the correction off.",
        ],
      }
    `);
  });

  it('taken in part, or past the excess', () => {
    expect(whole(run(usage, [...resent, fix('-4')], { providerTotals: { a: '16' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential resent_after_window a": [
              "Event e1 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
              -100,
              "price(6) − price(16) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (16), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 10 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: a: 10 at 2026-01-10T12:00:00Z → counted: counted",
              "submitted sent.jsonl #2: a: 10 at 2026-01-10T12:00:00Z → counted: counted AGAIN: identifier "e1" repeats event e1 but arrived after the 24h dedupe window",
              "provider_total stripe meter: the provider counted 16 for a, only 6 units more than the ledger and the other findings account for: negative sends took back 4 of the 10 units counted too high, and nothing shows which",
            ],
          },
          {
            "potential not_in_ledger a": [
              "Event fix was billed but is not in the ledger",
              40,
              "price(10) − price(6) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (16), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "submitted sent.jsonl #3: a: -4 at 2026-01-12T12:00:00Z, identifier fix → counted",
              "provider_total stripe meter: the provider counted 16 for a: it holds this negative send, at least in part. Potential, not confirmed: a correction your records do not hold lowers the bill only if nothing was counted too high before it",
            ],
          },
        ],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [],
      }
    `);
    expect(whole(run(usage, [...resent, fix('-15')], { providerTotals: { a: '5' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential resent_after_window a": [
              "Event e1 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)",
              -50,
              "price(0) − price(5) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (5), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 10 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: a: 10 at 2026-01-10T12:00:00Z → counted: counted",
              "submitted sent.jsonl #2: a: 10 at 2026-01-10T12:00:00Z → counted: counted AGAIN: identifier "e1" repeats event e1 but arrived after the 24h dedupe window",
              "provider_total stripe meter: the provider counted 5 for a, 5 units less than the ledger and the other findings account for: negative sends took back 15 of the 10 units counted too high, and nothing shows which",
            ],
          },
          {
            "potential not_in_ledger a": [
              "Event fix was billed but is not in the ledger",
              100,
              "price(10) − price(0) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (5), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "submitted sent.jsonl #3: a: -15 at 2026-01-12T12:00:00Z, identifier fix → counted",
              "provider_total stripe meter: the provider counted 5 for a: it holds this negative send, at least in part. Potential, not confirmed: a correction your records do not hold lowers the bill only if nothing was counted too high before it",
            ],
          },
        ],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [],
      }
    `);
  });
});

describe('events the send log says were sent with another quantity', () => {
  it('sent low, and the count holds them as recorded: put right since', () => {
    expect(whole(run(ledger(`e1,a,100,${T}`), [rec('e1', '10')], { providerTotals: { a: '100' } }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [
          "1 event for a reads in the send log as sent wrong (another quantity, another customer, or refused: 90 units), but the provider counted 100 for a, which leaves no such difference: it was put right since, or the provider counted something else than the log says, so it is not reported.",
        ],
      }
    `);
  });

  it('sent low, and the count is short by less: not all of it can stand', () => {
    expect(whole(run(ledger(`e1,a,100,${T}`), [rec('e1', '10')], { providerTotals: { a: '55' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential wrong_quantity a": [
              "Event e1 was sent with quantity 10; the ledger says 100",
              900,
              "price(145) − price(55) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (55), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 100 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: a: 10 at 2026-01-10T12:00:00Z → counted: counted",
              "provider_total stripe meter: the provider counted 55 for a, which leaves 45 units of difference for findings that add up to 90: not all of them can still stand",
            ],
          },
        ],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [],
      }
    `);
  });

  it('one sent low and one sent high by as much, and the count is the ledger: they cancel out, or neither stands', () => {
    expect(whole(run(ledger(`e1,a,100,${T}`, `e2,a,50,${T}`), [rec('e1', '10'), rec('e2', '140')], { providerTotals: { a: '150' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential wrong_quantity a": [
              "Event e1 was sent with quantity 10; the ledger says 100",
              900,
              "price(240) − price(150) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (150), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 100 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: a: 10 at 2026-01-10T12:00:00Z → counted: counted",
              "provider_total stripe meter: the provider counted 150 for a, exactly what the ledger holds: this finding and others for a cancel out, or none of them stands",
            ],
          },
          {
            "potential wrong_quantity a": [
              "Event e2 was sent with quantity 140; the ledger says 50",
              -900,
              "price(150) − price(240) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (150), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e2: a: 50 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #2: a: 140 at 2026-01-10T12:00:00Z → counted: counted",
              "provider_total stripe meter: the provider counted 150 for a, exactly what the ledger holds: this finding and others for a cancel out, or none of them stands",
            ],
          },
        ],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [],
      }
    `);
  });
});

describe('what the count lacks, compared in totals', () => {
  it('rows that repeat another exactly, with no ID: all of the shortfall, or part of it', () => {
    const rows = unnamed(`a,50,${T}`, `a,50,${T}`, `a,30,2026-01-11T00:00:00Z`);
    expect(whole(run(rows, null, { providerTotals: { a: '80' } })).found).toMatchInlineSnapshot(`
      [
        {
          "potential ledger_duplicate a": [
            "50 of the units the provider did not count for a come from 1 ledger row that repeats another row exactly (same quantity and time, and the same ID or none)",
            500,
            "price(130) − price(80) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (80), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 130 billable units in the period",
            "provider_total stripe meter: a: 80 units billed",
            "ledger ledger.csv: 1 row repeats another exactly, 50 units: repeated export rows (nothing lost) or distinct usage that looks the same (lost)",
          ],
        },
      ]
    `);
    expect(whole(run(rows, null, { providerTotals: { a: '60' } })).found).toMatchInlineSnapshot(`
      [
        {
          "potential ledger_duplicate a": [
            "50 of the units the provider did not count for a come from 1 ledger row that repeats another row exactly (same quantity and time, and the same ID or none)",
            500,
            "price(110) − price(60) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (60), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 130 billable units in the period",
            "provider_total stripe meter: a: 60 units billed",
            "ledger ledger.csv: 1 row repeats another exactly, 50 units: repeated export rows (nothing lost) or distinct usage that looks the same (lost)",
          ],
        },
        {
          "potential provider_shortfall a": [
            "The provider counted 20 units less than the ledger for a",
            200,
            "price(130) − price(110) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (60), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 130 billable units in the period",
            "provider_total stripe meter: a: 60 units billed",
            "model the count: potential, not confirmed: a was counted at 0.4615 times what your records hold, and no customer's count is close enough to their records to show that the two sides count the same thing: tokens against thousands, or seconds against minutes, look like this too",
          ],
        },
      ]
    `);
    expect(whole(run(rows, null, { invoices: [invoice([use('80', 800, { period })])] })).found).toMatchInlineSnapshot(`
      [
        {
          "potential ledger_duplicate a": [
            "50 of the units the invoice did not bill for a come from 1 ledger row that repeats another row exactly (same quantity and time, and the same ID or none)",
            500,
            "price(130) − price(80) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the invoice usage (80), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 130 billable units in the period",
            "invoice invoices.json: a: 80 units billed",
            "invoice in_1/u: usage: quantity 80",
            "ledger ledger.csv: 1 row repeats another exactly, 50 units: repeated export rows (nothing lost) or distinct usage that looks the same (lost)",
          ],
        },
      ]
    `);
  });

  it('an invoice that bills part of the period, or usage beyond it', () => {
    const rows = ledger(`e1,a,100,${T}`);
    const half = { start: '2026-01-15T00:00:00Z', end: period.end };
    expect(whole(run(rows, null, { invoices: [invoice([use('60', 600, { period: half })], { period: half })] })).found).toMatchInlineSnapshot(`
      [
        {
          "investigate other_period_invoice a": [
            "The invoice bills 40 units less than the ledger for a, and it bills part of the period only (2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z): usage from the rest of it may not be billable, so the two cannot be compared",
            400,
            "price(100) − price(60) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the invoice usage (60), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 100 billable units in the period",
            "invoice invoices.json: a: 60 units billed",
            "invoice in_1/u: usage: quantity 60",
          ],
        },
      ]
    `);
    const wider = { start: '2025-12-15T00:00:00Z', end: period.end };
    expect(whole(run(rows, null, { invoices: [invoice([use('60', 600, { period: wider })], { period: wider })] })).found).toMatchInlineSnapshot(`
      [
        {
          "investigate other_period_invoice a": [
            "The invoice bills 40 units less than the ledger for a, and its usage is not this period's alone: the two cannot be compared",
            400,
            "price(100) − price(60) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the invoice usage (60), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 100 billable units in the period",
            "invoice invoices.json: a: 60 units billed",
            "invoice in_1/u: usage: quantity 60",
          ],
        },
      ]
    `);
  });
});

describe('counts that agree with no customer\'s records', () => {
  it('two customers, each short by another ratio, or three with two of them at one ratio', () => {
    const two = ledger(`e1,a,100,${T}`, `f1,b,100,${T}`);
    expect(whole(run(two, null, { providerTotals: { a: '60', b: '30' } })).found).toMatchInlineSnapshot(`
      [
        {
          "potential provider_shortfall a": [
            "The provider counted 40 units less than the ledger for a",
            400,
            "price(100) − price(60) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (60), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 100 billable units in the period",
            "provider_total stripe meter: a: 60 units billed",
            "model the count: potential, not confirmed: none of the 2 customers compared was counted at what your records hold: a unit, a multiplier or a filter on one side does that, and so do 2 separate losses",
          ],
        },
        {
          "potential provider_shortfall b": [
            "The provider counted 70 units less than the ledger for b",
            700,
            "price(100) − price(30) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (30), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: b: 100 billable units in the period",
            "provider_total stripe meter: b: 30 units billed",
            "model the count: potential, not confirmed: none of the 2 customers compared was counted at what your records hold: a unit, a multiplier or a filter on one side does that, and so do 2 separate losses",
          ],
        },
      ]
    `);
    const both = whole(run(two, null, { providerTotals: { a: '50', b: '50' } })).found;
    expect(both.map((f) => Object.values(f)[0]![Object.values(f)[0]!.length - 1])).toMatchInlineSnapshot(`
      [
        "model the count: potential, not confirmed: none of the 2 customers compared was counted at what your records hold, and both were counted at 0.5 times what your records hold: a unit, a multiplier or a filter on one side does that, and so do 2 separate losses",
        "model the count: potential, not confirmed: none of the 2 customers compared was counted at what your records hold, and both were counted at 0.5 times what your records hold: a unit, a multiplier or a filter on one side does that, and so do 2 separate losses",
      ]
    `);
    const three = ledger(`e1,a,100,${T}`, `f1,b,200,${T}`, `g1,c,100,${T}`);
    expect(whole(run(three, null, { providerTotals: { a: '50', b: '100', c: '30' } })).found.map((f) => Object.values(f)[0]![Object.values(f)[0]!.length - 1])).toMatchInlineSnapshot(`
      [
        "model the count: potential, not confirmed: none of the 3 customers compared was counted at what your records hold, and 2 were counted at 0.5 times what your records hold: a unit, a multiplier or a filter on one side does that, and so do 3 separate losses",
        "model the count: potential, not confirmed: none of the 3 customers compared was counted at what your records hold, and 2 were counted at 0.5 times what your records hold: a unit, a multiplier or a filter on one side does that, and so do 3 separate losses",
        "model the count: potential, not confirmed: none of the 3 customers compared was counted at what your records hold, and 2 were counted at 0.5 times what your records hold: a unit, a multiplier or a filter on one side does that, and so do 3 separate losses",
      ]
    `);
  });
});

describe('an event sent for another customer, whose count was not read', () => {
  it('the other customer has no rows and no count: what it cost them is not known', () => {
    const rows = ledger(`e1,a,10,${T}`, `e2,a,5,${T}`);
    expect(whole(run(rows, [rec('e1', '10', 'b'), rec('e2', '5')], { providerTotals: { a: '5' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "confirmed wrong_customer a": [
              "Event e1 belongs to a but was billed to b",
              100,
              "price(15) − price(5) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (5), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 10 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: b: 10 at 2026-01-10T12:00:00Z → counted: counted",
              "provider_total stripe meter: the provider counted 5 for a, 10 below the ledger, which covers this event",
            ],
          },
          {
            "potential wrong_customer b": [
              "b was billed for event e1, which belongs to a",
              null,
              "Not priced: no usage total was read for b, so what these units cost them is not known.",
              "ledger e1: a: 10 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: b: 10 at 2026-01-10T12:00:00Z → counted: counted",
              "provider_total stripe meter: no usage total was read for b, so the provider's count does not show this",
            ],
          },
        ],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [],
      }
    `);
  });
});

describe('a refund in the records, sent as a negative quantity', () => {
  const rows = ledger(`e1,a,10,${T}`, `r1,a,-4,${T3}`);
  const sent = [rec('e1', '10'), rec('r1', '-4', 'a', { timestamp: T3, receivedAt: T3 })];

  it('sent dated a day ahead of its arrival, which the provider refuses, and the count holds it all the same', () => {
    const ahead = [rec('e1', '10'), rec('r1', '-4', 'a', { timestamp: T3, receivedAt: '2026-01-11T12:00:00Z' })];
    expect(whole(run(rows, ahead, { providerTotals: { a: '6' } }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [
          "1 negative send for a reads in the send log as not counted (4 units given back), but the provider counted 6 for a, which holds it: not reported.",
        ],
      }
    `);
  });

  it('the count holds it, or does not', () => {
    expect(whole(run(rows, sent, { providerTotals: { a: '6' } }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [],
      }
    `);
    expect(whole(run(rows, sent, { providerTotals: { a: '10' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential provider_excess a": [
              "The provider counted 4 units more than the ledger for a, beyond what the event-by-event findings explain",
              -40,
              "price(6) − price(10) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (10), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 6 billable units in the period",
              "provider_total stripe meter: a: 10 units billed",
              "model events: what was billed is 4 units above the ledger, and the event-by-event findings explain 0 of them",
              "model send log: the provider counted more than the requests in the send log predict: usage that reached it another way (a second sender, a manual entry), or a send the log does not hold",
              "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
            ],
          },
        ],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [],
      }
    `);
  });
});

describe('events after the send log\'s end', () => {
  const rows = ledger(`e1,a,10,${T}`, `e2,a,5,2026-01-20T00:00:00Z`, `e3,a,3,2026-01-21T00:00:00Z`);
  const sent = [rec('e1', '10'), rec('x1', '1', 'b', { timestamp: '2026-01-12T00:00:00Z', receivedAt: '2026-01-12T00:00:00Z' })];
  const notes = (count: string) => {
    const r = whole(run(ledger(`e1,a,10,${T}`, `e2,a,5,2026-01-20T00:00:00Z`, `e3,a,3,2026-01-21T00:00:00Z`, `y1,b,1,2026-01-12T00:00:00Z`), sent, { providerTotals: { a: count, b: '1' } }));
    return { found: r.found.map((f) => Object.entries(f).map(([k, v]) => [k, v[0], v[1], v[v.length - 1]])[0]), warnings: r.warnings };
  };

  it('the count lacks them, has them all, or has one of them', () => {
    expect(rows.length).toBe(3);
    expect(notes('10')).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "confirmed never_sent a",
            "Event e2 was never sent to the provider",
            50,
            "provider_total stripe meter: the provider counted 10 for a, 8 below the ledger, which covers this event",
          ],
          [
            "confirmed never_sent a",
            "Event e3 was never sent to the provider",
            30,
            "provider_total stripe meter: the provider counted 10 for a, 8 below the ledger, which covers this event",
          ],
          [
            "investigate identifier_mismatch b",
            "Event y1 was sent under identifier x1 instead (same customer, quantity and time); it was billed, but retries made with a new identifier can bill it twice",
            0,
            "submitted sent.jsonl #2: b: 1 at 2026-01-12T00:00:00Z, identifier x1 → counted: counted",
          ],
        ],
        "warnings": [
          "The send log ends at 2026-01-12T00:00:00Z, but the ledger has 2 later events that are not in it. They are potential, not confirmed, unless what the provider counted shows them missing. If the send log was copied before the ledger, copy both at the same time; if not, sending stopped at 2026-01-12T00:00:00Z.",
        ],
      }
    `);
    expect(notes('18')).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "investigate identifier_mismatch b",
            "Event y1 was sent under identifier x1 instead (same customer, quantity and time); it was billed, but retries made with a new identifier can bill it twice",
            0,
            "submitted sent.jsonl #2: b: 1 at 2026-01-12T00:00:00Z, identifier x1 → counted: counted",
          ],
        ],
        "warnings": [
          "The send log ends at 2026-01-12T00:00:00Z, but the ledger has 2 later events that are not in it. They are potential, not confirmed, unless what the provider counted shows them missing. If the send log was copied before the ledger, copy both at the same time; if not, sending stopped at 2026-01-12T00:00:00Z.",
          "2 events for a after the send log's end are not in the send log, but the provider counted a's full usage: they were sent after the log was copied, so they are not reported.",
        ],
      }
    `);
    expect(notes('15')).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "potential never_sent a",
            "Event e2 was never sent to the provider",
            50,
            "submitted e2: not in the send log, which ends at 2026-01-12T00:00:00Z, before this event",
          ],
          [
            "potential never_sent a",
            "Event e3 was never sent to the provider",
            30,
            "submitted e3: not in the send log, which ends at 2026-01-12T00:00:00Z, before this event",
          ],
          [
            "investigate unexplained a",
            "5 units billed to a beyond what the requests sent predict, and no event explains it",
            -50,
            "model by day: a: the two differ most on 2026-01-20 (UTC): 5 recorded, 0 sent (5 more recorded than sent); in that day, most in the hour from 00:00: 5 recorded, 0 sent (5 more recorded than sent)",
          ],
          [
            "investigate identifier_mismatch b",
            "Event y1 was sent under identifier x1 instead (same customer, quantity and time); it was billed, but retries made with a new identifier can bill it twice",
            0,
            "submitted sent.jsonl #2: b: 1 at 2026-01-12T00:00:00Z, identifier x1 → counted: counted",
          ],
        ],
        "warnings": [
          "The send log ends at 2026-01-12T00:00:00Z, but the ledger has 2 later events that are not in it. They are potential, not confirmed, unless what the provider counted shows them missing. If the send log was copied before the ledger, copy both at the same time; if not, sending stopped at 2026-01-12T00:00:00Z.",
        ],
      }
    `);
  });
});

describe('events the send log lacks, inside its time', () => {
  const rows = ledger(`e1,a,10,${T}`, `e2,a,5,2026-01-11T00:00:00Z`, `e3,a,3,2026-01-11T01:00:00Z`);
  const sent = [rec('e1', '10'), rec('x9', '1', 'b', { timestamp: '2026-01-20T00:00:00Z', receivedAt: '2026-01-20T00:00:00Z' })];
  const brief = (r: ReturnType<typeof whole>) => ({ found: r.found.map((f) => Object.entries(f).map(([k, v]) => [k, v[1], v[v.length - 1]])[0]), warnings: r.warnings });
  const withB = (over: Partial<AssuranceInput>) => brief(whole(run(ledger(`e1,a,10,${T}`, `e2,a,5,2026-01-11T00:00:00Z`, `e3,a,3,2026-01-11T01:00:00Z`, `y9,b,1,2026-01-20T00:00:00Z`), sent, over)));

  it('judged against an invoice: it shows them missing, shows none missing, shows part, or bills part of the period', () => {
    expect(rows.length).toBe(3);
    const bill = (q: string, over: Partial<NormalizedInvoice> = {}) => [invoice([use(q, Number(q) * 10, { period })], over), invoice([use('1', 10, { period })], { id: 'in_b', customer: 'b' })];
    expect(withB({ invoices: bill('10') })).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "confirmed never_sent a",
            50,
            "invoice invoices.json: the invoice bills 10 for a, 8 below the ledger, which covers this event",
          ],
          [
            "confirmed never_sent a",
            30,
            "invoice invoices.json: the invoice bills 10 for a, 8 below the ledger, which covers this event",
          ],
          [
            "investigate identifier_mismatch b",
            0,
            "submitted sent.jsonl #2: b: 1 at 2026-01-20T00:00:00Z, identifier x9 → counted: counted",
          ],
        ],
        "warnings": [],
      }
    `);
    expect(withB({ invoices: bill('18') })).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "investigate count_disagrees a",
            null,
            "model events: explains the count, not the bill, so it is not claimed: Event e3 was never sent to the provider",
          ],
          [
            "investigate identifier_mismatch b",
            0,
            "submitted sent.jsonl #2: b: 1 at 2026-01-20T00:00:00Z, identifier x9 → counted: counted",
          ],
        ],
        "warnings": [],
      }
    `);
    expect(withB({ invoices: bill('14') })).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "confirmed provider_shortfall a",
            40,
            "invoice in_1/u: usage: quantity 14",
          ],
          [
            "investigate count_disagrees a",
            null,
            "model events: explains the count, not the bill, so it is not claimed: Event e3 was never sent to the provider",
          ],
          [
            "investigate identifier_mismatch b",
            0,
            "submitted sent.jsonl #2: b: 1 at 2026-01-20T00:00:00Z, identifier x9 → counted: counted",
          ],
        ],
        "warnings": [],
      }
    `);
    const half = { start: '2026-01-15T00:00:00Z', end: period.end };
    expect(withB({ invoices: [invoice([use('10', 100, { period: half })], { period: half }), invoice([use('1', 10, { period })], { id: 'in_b', customer: 'b' })] })).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "investigate never_sent a",
            50,
            "invoice invoices.json: to investigate, not confirmed: the invoices charge a for part of the period only (2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z), and this event is dated outside it: usage from a trial, or after a cancellation, may not be billable",
          ],
          [
            "investigate never_sent a",
            30,
            "invoice invoices.json: to investigate, not confirmed: the invoices charge a for part of the period only (2026-01-15T00:00:00Z to 2026-02-01T00:00:00Z), and this event is dated outside it: usage from a trial, or after a cancellation, may not be billable",
          ],
          [
            "investigate identifier_mismatch b",
            0,
            "submitted sent.jsonl #2: b: 1 at 2026-01-20T00:00:00Z, identifier x9 → counted: counted",
          ],
        ],
        "warnings": [],
      }
    `);
  });

  it('judged against the count: part of them missing', () => {
    expect(withB({ providerTotals: { a: '14', b: '1' } })).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "potential never_sent a",
            50,
            "provider_total stripe meter: the provider counted 14 for a, only 4 units short of the ledger for these 8: not all of them can be missing, and the send log may have a gap",
          ],
          [
            "potential never_sent a",
            30,
            "provider_total stripe meter: the provider counted 14 for a, only 4 units short of the ledger for these 8: not all of them can be missing, and the send log may have a gap",
          ],
          [
            "investigate identifier_mismatch b",
            0,
            "submitted sent.jsonl #2: b: 1 at 2026-01-20T00:00:00Z, identifier x9 → counted: counted",
          ],
        ],
        "warnings": [],
      }
    `);
  });
});

describe('a send the ledger lacks, which the send log reads as counted', () => {
  const rows = ledger(`e1,a,10,${T}`);
  const sent = [rec('e1', '10'), rec('x1', '5', 'a', { timestamp: T3, receivedAt: T3 })];

  it('the count holds it, holds none of it, or holds part of it', () => {
    expect(whole(run(rows, sent, { providerTotals: { a: '15' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential not_in_ledger a": [
              "Event x1 was billed but is not in the ledger",
              -50,
              "price(10) − price(15) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (15), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "submitted sent.jsonl #2: a: 5 at 2026-01-12T12:00:00Z, identifier x1 → counted",
              "provider_total stripe meter: the provider counted 15 for a, 5 units more than the ledger and the other findings account for, which covers this event",
              "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
            ],
          },
        ],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [],
      }
    `);
    expect(whole(run(rows, sent, { providerTotals: { a: '10' } }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [
          "1 send for a reads in the send log as counted beyond the ledger (5 units: a repeat, or an event the ledger lacks or marks as not billable), but the provider counted 10 for a, no more than the ledger and the other findings account for: the provider did not count it, or it was cancelled since, so it is not reported.",
        ],
      }
    `);
    expect(whole(run(rows, sent, { providerTotals: { a: '12' } })).found).toMatchInlineSnapshot(`
      [
        {
          "investigate not_in_ledger a": [
            "Event x1 was billed but is not in the ledger",
            -50,
            "price(7) − price(12) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (12), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "submitted sent.jsonl #2: a: 5 at 2026-01-12T12:00:00Z, identifier x1 → counted",
            "provider_total stripe meter: the provider counted 12 for a, only 2 units more than the ledger and the other findings account for, against the 5 these sends carry: not all of them can have been counted",
          ],
        },
      ]
    `);
  });

  it('for a customer the ledger has no row for', () => {
    expect(whole(run(rows, [...sent, rec('z1', '5', 'z', { timestamp: T3, receivedAt: T3 })], { providerTotals: { a: '15', z: '5' } })).found.filter((f) => Object.keys(f)[0]!.endsWith(' z'))).toMatchInlineSnapshot(`
      [
        {
          "investigate not_in_ledger z": [
            "Event z1 was billed but is not in the ledger",
            -50,
            "price(0) − price(5) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (5), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "submitted sent.jsonl #3: z: 5 at 2026-01-12T12:00:00Z, identifier z1 → counted",
            "provider_total stripe meter: the provider counted 5 for z, 5 units more than the ledger and the other findings account for, which covers this event",
          ],
        },
      ]
    `);
  });
});

describe('events sent with no identifier: the direction of the difference', () => {
  it('less counted than recorded, or more', () => {
    const rows = unnamed(`a,50,${T}`, `a,30,2026-01-11T00:00:00Z`, `a,20,2026-01-12T00:00:00Z`);
    const sent = [rec('auto:1', '50'), rec('auto:2', '30', 'a', { timestamp: '2026-01-11T00:00:00Z', receivedAt: '2026-01-11T00:00:00Z' })];
    expect(whole(run(rows, sent, { providerTotals: { a: '80' } })).found).toMatchInlineSnapshot(`
      [
        {
          "confirmed provider_shortfall a": [
            "The provider counted 20 units less than the ledger for a",
            200,
            "price(100) − price(80) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (80), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 100 billable units in the period",
            "provider_total stripe meter: a: 80 units billed",
            "ledger ledger.csv: a: 20 units are dated after the last send counted in this period (2026-01-11T00:00:00Z), the size of the difference",
            "model direction: less was sent than recorded: for events sent with no identifier, that is most often usage never sent, at the end of the period or after a failed run",
          ],
        },
      ]
    `);
    const more = [...sent, rec('auto:3', '20', 'a', { timestamp: '2026-01-12T00:00:00Z', receivedAt: '2026-01-12T00:00:00Z' }), rec('auto:4', '20', 'a', { timestamp: '2026-01-12T00:00:00Z', receivedAt: '2026-01-12T00:00:01Z' })];
    expect(whole(run(rows, more, { providerTotals: { a: '120' } })).found).toMatchInlineSnapshot(`
      [
        {
          "potential provider_excess a": [
            "The provider counted 20 units more than the ledger for a",
            -200,
            "price(100) − price(120) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (120), so tiers are applied where the units actually fall and the parts add up to the customer's total",
            "ledger ledger.csv: a: 100 billable units in the period",
            "provider_total stripe meter: a: 120 units billed",
            "model by day: a: the two differ most on 2026-01-12 (UTC): 20 recorded, 40 sent (20 more sent than recorded); in that day, most in the hour from 00:00: 20 recorded, 40 sent (20 more sent than recorded)",
            "model direction: more was sent than recorded: for events sent with no identifier, that is most often one send repeated, which the provider counts twice",
            "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
          ],
        },
      ]
    `);
  });
});

describe('most customers counted at one ratio of their records, beside a finding in units', () => {
  const rows = ledger(`e1,a,1,${T}`, `f1,b,2,${T}`, `g1,c,3,${T}`, `h1,d,4,${T}`, `k1,e,10,${T}`);
  const sent = [rec('e1', '1'), rec('f1', '2', 'b'), rec('g1', '3', 'c'), rec('h1', '4', 'd'), rec('k1', '10', 'e'), rec('x1', '10', 'e', { timestamp: '2026-01-20T00:00:00Z', receivedAt: '2026-01-20T00:00:00Z' })];
  const of = (r: ReturnType<typeof whole>, c: string) => ({ found: r.found.filter((f) => Object.keys(f)[0]!.endsWith(` ${c}`)), warnings: r.warnings });

  it('counted at it, or invoiced for it', () => {
    expect(of(whole(run(rows, sent, { providerTotals: { a: '1000', b: '2000', c: '3000', d: '4000', e: '20' } })), 'e')).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate not_in_ledger e": [
              "Event x1 was billed but is not in the ledger",
              null,
              "Not priced: 4 of the 5 customers compared were counted at 1000 times what your records hold, so the two sides may not count the same thing. What these units are worth is not known until both sides count the same thing.",
              "submitted sent.jsonl #6: e: 10 at 2026-01-20T00:00:00Z, identifier x1 → counted",
              "model all customers: to investigate, and not priced: 4 of the 5 customers compared were counted at 1000 times what your records hold, so the two sides may not count the same thing",
            ],
          },
        ],
        "warnings": [
          "4 of the 5 customers compared were counted at 1000 times what your records hold, each within 0.1% of that ratio. Usage lost or added event by event does not move every customer alike: the two sides most likely count different things (a unit, a multiplier at the provider or in its export, a filter on one side). Their differences are reported to investigate and no amount is claimed. If both sides do count the same thing, each of these customers is billed 1000 times what you recorded.",
        ],
      }
    `);
    // With no send log, the invoices are what is compared: a row exported twice is the finding in units.
    const twice = ledger(`e1,a,1,${T}`, `f1,b,2,${T}`, `g1,c,3,${T}`, `h1,d,4,${T}`, `k1,e,10,${T}`, `k1,e,10,${T}`);
    const bill = (c: string, q: string) => invoice([use(q, Number(q) * 10, { period })], { id: `in_${c}`, customer: c });
    expect(of(whole(run(twice, null, { invoices: [bill('a', '1000'), bill('b', '2000'), bill('c', '3000'), bill('d', '4000'), bill('e', '10')] })), 'e')).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate systematic_difference e": [
              "e was invoiced for 0.5 times the ledger's units, where 4 other customers were invoiced for 1000 times: the two sides may not count the same thing, so this difference cannot be read on its own",
              100,
              "price(20) − price(10) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the invoice usage (10), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: e: 20 billable units in the period",
              "invoice invoices.json: e: 10 units billed",
              "invoice in_e/u: usage: quantity 10",
              "model all customers: 4 of the 5 customers compared with the invoices differ from their records by 1000 times, each within 0.1% of that ratio",
            ],
          },
        ],
        "warnings": [
          "1 ledger row repeats another row exactly (same customer, quantity and time, and the same ID or none): an export that repeats rows, or distinct usage that looks the same. What they add is reported as potential, never confirmed. An ID of its own on every event tells the two apart.",
          "4 of the 5 customers compared were invoiced for 1000 times what your records hold, each within 0.1% of that ratio. Usage lost or added event by event does not move every customer alike: the two sides most likely count different things (a unit, a multiplier at the provider, a filter on one side). Their differences are reported to investigate and no amount is claimed. If both sides do count the same thing, each of these customers is billed 1000 times what you recorded.",
        ],
      }
    `);
  });
});

describe('corrections for two events counted twice, in the plural', () => {
  const usage = ledger(`e1,a,10,${T}`, `e2,a,10,${T}`);
  const resent = ['e1', 'e2'].flatMap((id) => [rec(id, '10'), rec(id, '10', 'a', { receivedAt: AFTER_WINDOW })]);
  const fixes = ['f1', 'f2'].map((id) => rec(id, '-10', 'a', { timestamp: T3, receivedAt: T3 }));
  const said = (r: AssuranceReport) => ({ found: r.discrepancies.map((d) => [`${d.confidence} ${d.cause} ${d.customer}`, ...d.evidence.slice(-1).map((e) => `${e.kind} ${e.ref}: ${e.detail}`)]), warnings: r.warnings });

  it('taken: the count is the ledger', () => {
    expect(said(run(usage, [...resent, ...fixes], { providerTotals: { a: '20' } }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "warnings": [
          "2 negative sends for a (20 units) are not in the ledger, and the provider counted 20 for a, no more and no less than the ledger and the other findings account for: the 2 sends counted too high (20 units) have been corrected already, so they are not reported.",
        ],
      }
    `);
  });
  it('not taken: the count still holds both repeats', () => {
    expect(said(run(usage, [...resent, ...fixes], { providerTotals: { a: '40' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "potential resent_after_window a",
            "not_known charged: potential, not confirmed: whether they were charged for it is not known (no invoice of theirs was read)",
          ],
          [
            "potential resent_after_window a",
            "not_known charged: potential, not confirmed: whether they were charged for it is not known (no invoice of theirs was read)",
          ],
        ],
        "warnings": [
          "2 negative sends for a (20 units) are not in the ledger, and the provider counted 40 for a, which still holds everything the sends counted too high added (20 units): the provider did not take the corrections off.",
        ],
      }
    `);
  });
  it('taken in part, with no name for the provider: nothing shows which send is still billed', () => {
    expect(said(run(usage, [...resent, ...fixes], { providerTotals: { a: '30' }, providerSource: undefined }))).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "potential resent_after_window a",
            "provider_total provider: the provider counted 30 for a, only 10 units more than the ledger and the other findings account for: negative sends took back 20 of the 20 units counted too high, and nothing shows which",
          ],
          [
            "potential resent_after_window a",
            "provider_total provider: the provider counted 30 for a, only 10 units more than the ledger and the other findings account for: negative sends took back 20 of the 20 units counted too high, and nothing shows which",
          ],
          [
            "potential not_in_ledger a",
            "provider_total provider: the provider counted 30 for a: it holds these negative sends, at least in part. Potential, not confirmed: a correction your records do not hold lowers the bill only if nothing was counted too high before it",
          ],
          [
            "potential not_in_ledger a",
            "provider_total provider: the provider counted 30 for a: it holds these negative sends, at least in part. Potential, not confirmed: a correction your records do not hold lowers the bill only if nothing was counted too high before it",
          ],
        ],
        "warnings": [],
      }
    `);
  });
  it('corrections for nothing counted too high, which the provider did not count', () => {
    const sent = [rec('e1', '10'), rec('e2', '10'), ...fixes];
    expect(said(run(usage, sent, { providerTotals: { a: '20' } }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "warnings": [
          "2 negative sends for a (20 units) are not in the ledger, and the provider counted 20 for a, no more and no less than the ledger and the other findings account for: the provider did not count them, so they are not reported.",
        ],
      }
    `);
  });
  it('against an invoice that bills the period\'s usage, with no name for it', () => {
    const inv: NormalizedInvoice = invoice([use('20', 200, { period })], { source: undefined });
    expect(said(run(usage, [...resent, ...fixes], { invoices: [inv], invoicesSource: undefined, providerSource: undefined }))).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "potential resent_after_window a",
            "submitted sent.jsonl #2: a: 10 at 2026-01-10T12:00:00Z → counted: counted AGAIN: identifier "e1" repeats event e1 but arrived after the 24h dedupe window",
          ],
          [
            "potential resent_after_window a",
            "submitted sent.jsonl #4: a: 10 at 2026-01-10T12:00:00Z → counted: counted AGAIN: identifier "e2" repeats event e2 but arrived after the 24h dedupe window",
          ],
          [
            "investigate not_in_ledger a",
            "submitted sent.jsonl #5: a: -10 at 2026-01-12T12:00:00Z, identifier f1 → counted",
          ],
          [
            "investigate not_in_ledger a",
            "submitted sent.jsonl #6: a: -10 at 2026-01-12T12:00:00Z, identifier f2 → counted",
          ],
        ],
        "warnings": [],
      }
    `);
    expect(said(run(usage, [...resent, ...fixes], { invoices: [invoice([use('30', 300, { period })])] }))).toMatchInlineSnapshot(`
      {
        "found": [
          [
            "potential resent_after_window a",
            "submitted sent.jsonl #2: a: 10 at 2026-01-10T12:00:00Z → counted: counted AGAIN: identifier "e1" repeats event e1 but arrived after the 24h dedupe window",
          ],
          [
            "potential resent_after_window a",
            "submitted sent.jsonl #4: a: 10 at 2026-01-10T12:00:00Z → counted: counted AGAIN: identifier "e2" repeats event e2 but arrived after the 24h dedupe window",
          ],
          [
            "investigate not_in_ledger a",
            "submitted sent.jsonl #5: a: -10 at 2026-01-12T12:00:00Z, identifier f1 → counted",
          ],
          [
            "investigate not_in_ledger a",
            "submitted sent.jsonl #6: a: -10 at 2026-01-12T12:00:00Z, identifier f2 → counted",
          ],
          [
            "potential invoice_quantity a",
            "invoice in_1/u: usage: quantity 30, 3.00 USD",
          ],
        ],
        "warnings": [],
      }
    `);
  });
});
