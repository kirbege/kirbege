/**
 * The events (engine/events.ts), every word of what is found in months whose cause is known: no identifiers sent,
 * usage sent under a customer ID the records do not have, a ledger row exported twice, an error for an answer. Each
 * finding is stated whole, with its warnings. Written to kill the mutants Stryker found surviving (2026-12-17).
 */
import { describe, expect, it } from 'vitest';
import { parseLedger, parseTestFile, submittedFromRecording, type AssuranceInput, type AssuranceReport, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
type Model = AssuranceInput['plan']['model'];
const flat: Model = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
const rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' as const };
const rec = (id: string, quantity: string, customer = 'a', over: Partial<RecordedEvent> = {}): RecordedEvent => ({ id, customer, eventName: 'api', quantity, timestamp: T, receivedAt: T, ...over });
const ledger = (...rows: string[]) => parseLedger(['id,customer,quantity,timestamp', ...rows].join('\n'), 'ledger.csv');

function run(usage: AssuranceInput['usage'], sent: RecordedEvent[], over: Partial<AssuranceInput> = {}): AssuranceReport {
  const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe', lateArrivalGraceSeconds: 3600 }, plans: { std: flat } });
  return reconcileRevenue({
    period, plan: { name: 'std', model: flat }, aggregation: 'sum', usage, detectedAt: '2026-02-03T00:00:00Z', rules, usageSource: 'ledger.csv', providerSource: 'stripe meter',
    submitted: submittedFromRecording(file, sent, period, 'sent.jsonl'), submittedSource: 'sent.jsonl', ...over,
  });
}
const COMMON = new Set(['Plans per customer: every customer is priced with plan "std".']);
const whole = (r: AssuranceReport) => ({
  found: r.discrepancies.map((d) => ({ [`${d.confidence} ${d.cause} ${d.customer}`]: [d.title, d.impact.amountMinor, d.impact.method, ...d.evidence.map((e) => `${e.kind} ${e.ref}: ${e.detail}`)] })),
  warnings: r.warnings,
  notChecked: r.notChecked.filter((n) => !COMMON.has(n)),
});

describe('events that cannot be matched one by one', () => {
  it('sent without an identifier, and recorded without one', () => {
    const rows = parseLedger(['customer,quantity,timestamp', `a,50,${T}`, `a,50,${T}`].join('\n'), 'ledger.csv');
    expect(whole(run(rows, [rec('auto:1', '50'), rec('auto:2', '50')], { providerTotals: { a: '100' } }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [
          "1 ledger row repeats another row exactly (same customer, quantity and time, and the same ID or none): an export that repeats rows, or distinct usage that looks the same. What they add is reported as potential, never confirmed. An ID of its own on every event tells the two apart.",
          "The usage events were sent to Stripe without an identifier, so they could not be matched one by one; only totals were compared. Without an identifier a repeated send can be counted twice: send one with each event, and export it as the ledger's "id" column.",
        ],
      }
    `);
  });
});

describe('usage sent under a customer ID the records do not have', () => {
  const rows = ledger(`e1,a,50,${T}`, `e2,a,50,${T}`, `e3,a,50,${T}`, `f1,b,10,${T}`);
  const sent = [rec('e1', '50', 'cus_X'), rec('e2', '50', 'cus_X'), rec('f1', '10', 'b')];

  it('and nothing counted or invoiced under theirs: it may be them, or another customer', () => {
    expect(whole(run(rows, sent, { providerTotals: { b: '10' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential never_sent a": [
              "Event e3 was never sent to the provider",
              500,
              "price(50) − price(0) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (0), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e3: a: 50 at 2026-01-10T12:00:00Z",
              "submitted e3: no request with this identifier was sent",
              "provider_total stripe meter: potential, not confirmed: the provider's count for a may be under another ID (cus_X), so it does not show this",
            ],
          },
          {
            "investigate other_customer_id a": [
              "2 events of a (100 units) were sent for cus_X, a customer your records do not have: it may be a under another ID, or this usage went to the wrong customer",
              null,
              "Not priced: nothing read says whether these two IDs are one customer. Map your customer IDs to the provider's and run again.",
              "ledger e1: a: 50 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: cus_X: 50 at 2026-01-10T12:00:00Z → counted: counted",
              "ledger e2: a: 50 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #2: cus_X: 50 at 2026-01-10T12:00:00Z → counted: counted",
              "model customer IDs: nothing in the send log was sent for a, your records have no row for cus_X, the provider's count and invoices do not name them either, and no customer map was given",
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

  it('and what was counted is under theirs: their totals are compared', () => {
    expect(whole(run(rows, sent, { providerTotals: { a: '100', b: '10' } })).warnings).toMatchInlineSnapshot(`
      [
        "The send log names 1 customer by an ID your records do not have, and what was counted or invoiced is under yours: their totals are compared, their events are not, one by one. A customer map would match them.",
      ]
    `);
  });
});

describe('a ledger row exported twice, and an error for an answer', () => {
  it('a row that repeats another exactly, which the provider did not count', () => {
    expect(whole(run(ledger(`e1,a,50,${T}`, `e1,a,50,${T}`), [rec('e1', '50')], { providerTotals: { a: '50' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential ledger_duplicate a": [
              "2 ledger rows repeat event e1 exactly (same quantity and time); the provider counted 1: repeated export rows, or distinct usage under one ID that the provider dropped",
              500,
              "price(100) − price(50) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (50), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 50 at 2026-01-10T12:00:00Z",
              "ledger e1: a: 50 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: a: 50 at 2026-01-10T12:00:00Z → counted: counted",
              "model meter model: the provider deduplicates by identifier: distinct events need distinct identifiers",
            ],
          },
        ],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [
          "1 ledger row repeats another row exactly (same customer, quantity and time, and the same ID or none): an export that repeats rows, or distinct usage that looks the same. What they add is reported as potential, never confirmed. An ID of its own on every event tells the two apart.",
        ],
      }
    `);
  });

  it('a send the provider answered with an error, which may have been taken all the same', () => {
    const failed = rec('e2', '50', 'a', { refused: { outcome: 'failed', status: 503, ref: 'sent.jsonl:2' } });
    expect(whole(run(ledger(`e1,a,50,${T}`, `e2,a,50,${T}`), [rec('e1', '50'), failed], { providerTotals: { a: '50' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "confirmed dropped:rejected:http:503 a": [
              "Event e2 was sent, and the provider answered with an error (HTTP 503)",
              500,
              "price(100) − price(50) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (50), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e2: a: 50 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #2: a: 50 at 2026-01-10T12:00:00Z → rejected: sent, and the provider failed it (HTTP 503), as your send log records",
              "provider_rejected sent.jsonl (line 2): the provider answered the request with an error: sent, and the provider failed it (HTTP 503), as your send log records",
              "provider_total stripe meter: the provider counted 50 for a, 50 below the ledger, which covers this event",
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

  it('an error for an answer, and the count shows it was taken, or shows only part of it missing', () => {
    const failed = rec('e2', '50', 'a', { refused: { outcome: 'failed', status: 503, ref: 'sent.jsonl:2' } });
    const rows = ledger(`e1,a,50,${T}`, `e2,a,50,${T}`);
    expect(whole(run(rows, [rec('e1', '50'), failed], { providerTotals: { a: '100' } }))).toMatchInlineSnapshot(`
      {
        "found": [],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [
          "1 event for a got an error for an answer (a 5xx, a timeout or a conflict), but the provider counted 100 for a, which leaves no usage unaccounted for: the provider had taken it, so it is not reported.",
        ],
      }
    `);
    expect(whole(run(rows, [rec('e1', '50'), failed], { providerTotals: { a: '75' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential dropped:rejected:http:503 a": [
              "Event e2 was sent, and the provider answered with an error (HTTP 503)",
              500,
              "price(125) − price(75) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (75), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e2: a: 50 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #2: a: 50 at 2026-01-10T12:00:00Z → rejected: sent, and the provider failed it (HTTP 503), as your send log records",
              "provider_rejected sent.jsonl (line 2): the provider answered the request with an error: sent, and the provider failed it (HTTP 503), as your send log records",
              "model send log: potential, not confirmed: an error of this kind can come after the event was taken, and a later refusal may only say that the identifier is already held. The provider's count, or the invoice, settles it",
              "provider_total stripe meter: the provider counted 75 for a, only 25 units short of the ledger for these 50: not all of them can be missing",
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

describe('quantities sent other than recorded', () => {
  it('nearly every event at one ratio: a unit or a multiplier, to investigate', () => {
    const rows = ledger(...[1, 2, 3, 4, 5].map((n) => `e${n},${n < 4 ? 'a' : 'b'},${n},${T}`));
    const sent = [1, 2, 3, 4, 5].map((n) => rec(`e${n}`, String(n * 1000), n < 4 ? 'a' : 'b'));
    expect(whole(run(rows, sent, { providerTotals: { a: '6000', b: '9000' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "investigate systematic_difference a": [
              "3 events for a were sent with another quantity than the ledger records, and nearly every event in the run was sent at 1000 times its record: the two sides may not count the same thing",
              -59940,
              "price(6) − price(6000) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (6000), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 1 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: a: 1000 at 2026-01-10T12:00:00Z → counted: counted",
              "ledger e2: a: 2 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #2: a: 2000 at 2026-01-10T12:00:00Z → counted: counted",
              "ledger e3: a: 3 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #3: a: 3000 at 2026-01-10T12:00:00Z → counted: counted",
              "model all events: 5 of the 5 events compared were sent with 1000 times the quantity recorded, each within 0.1% of that ratio: a unit or a multiplier, not 5 separate faults",
              "provider_total stripe meter: the provider counted 6000 for a, 5994 above the ledger, which covers these events",
            ],
          },
          {
            "investigate systematic_difference b": [
              "2 events for b were sent with another quantity than the ledger records, and nearly every event in the run was sent at 1000 times its record: the two sides may not count the same thing",
              -89910,
              "price(9) − price(9000) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (9000), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e4: b: 4 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #4: b: 4000 at 2026-01-10T12:00:00Z → counted: counted",
              "ledger e5: b: 5 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #5: b: 5000 at 2026-01-10T12:00:00Z → counted: counted",
              "model all events: 5 of the 5 events compared were sent with 1000 times the quantity recorded, each within 0.1% of that ratio: a unit or a multiplier, not 5 separate faults",
              "provider_total stripe meter: the provider counted 9000 for b, 8991 above the ledger, which covers these events",
            ],
          },
        ],
        "notChecked": [
          "Invoices: none were given.",
        ],
        "warnings": [
          "5 of the 5 events compared were sent with 1000 times the quantity your records hold, each within 0.1% of that ratio. The two sides most likely count different things (seconds against minutes, tokens against thousands): their differences are reported to investigate and no amount is claimed.",
        ],
      }
    `);
  });

  it('the one event compared, sent at the size of a usual unit', () => {
    expect(whole(run(ledger(`e1,a,2,${T}`), [rec('e1', '120')], { providerTotals: { a: '120' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential wrong_quantity a": [
              "Event e1 was sent with quantity 120; the ledger says 2",
              -1180,
              "price(2) − price(120) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (120), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 2 at 2026-01-10T12:00:00Z",
              "submitted sent.jsonl #1: a: 120 at 2026-01-10T12:00:00Z → counted: counted",
              "provider_total stripe meter: the provider counted 120 for a, 118 above the ledger, which covers this event",
              "model all events: potential, not confirmed: the one event compared was sent with another quantity than recorded, by the size of a usual unit, and no event was sent as recorded: seconds against minutes, or tokens against thousands, look like this too",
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

  it('two events under one identifier, one of them sent with another quantity', () => {
    const rows = ledger(`e1,a,10,${T}`, `e1,a,20,2026-01-11T00:00:00Z`);
    expect(whole(run(rows, [rec('e1', '10'), rec('e1', '25', 'a', { timestamp: '2026-01-11T00:00:00Z', receivedAt: '2026-01-11T00:00:00Z' })], { providerTotals: { a: '35' } }))).toMatchInlineSnapshot(`
      {
        "found": [
          {
            "potential shared_identifier a": [
              "2 usage events share identifier e1; the provider keeps 1 and drops 1 as duplicates",
              200,
              "price(55) − price(35) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (35), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger e1: a: 10 at 2026-01-10T12:00:00Z",
              "ledger e1: a: 20 at 2026-01-11T00:00:00Z",
              "submitted sent.jsonl #1: a: 10 at 2026-01-10T12:00:00Z → counted: counted",
              "submitted sent.jsonl #2: a: 25 at 2026-01-11T00:00:00Z → duplicate: identifier "e1" was already received (event e1); dropped",
              "model meter model: the provider deduplicates by identifier: distinct events need distinct identifiers",
            ],
          },
          {
            "potential provider_excess a": [
              "The provider counted 5 units more than the ledger for a, beyond what the event-by-event findings explain",
              -50,
              "price(50) − price(55) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (35), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 30 billable units in the period",
              "provider_total stripe meter: a: 35 units billed",
              "model events: what was billed is 5 units above the ledger, and the event-by-event findings explain 20 units the other way (missing)",
              "model send log: the provider counted more than the requests in the send log predict: usage that reached it another way (a second sender, a manual entry), or a send the log does not hold",
              "model assumption: potential, not confirmed: it is an over-charge only if your records hold all of a's billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)",
            ],
          },
          {
            "investigate unexplained a": [
              "20 units billed to a beyond what the requests sent predict, and no event explains it",
              -200,
              "price(30) − price(50) with plan std: this customer's usage findings are priced one after another, the confirmed ones first, then the potential ones, then those to investigate, starting from the provider usage (35), so tiers are applied where the units actually fall and the parts add up to the customer's total",
              "ledger ledger.csv: a: 30 billable units in the period",
              "provider_total stripe meter: a: 35 units billed",
              "model events: what was billed is 5 units above the ledger, and the event-by-event findings explain 20 units the other way (missing)",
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

