# Metronome: what was checked against a real sandbox

Checked on 3 December 2026 against a Metronome sandbox. The fixture was built by hand with the API: one SUM billable metric (`value`), a usage product, a rate card at 10 cents per unit, one customer (ingest alias `mt-acme`) and a monthly contract backdated to 1 October 2026. Kirbege itself only read it (`assure --allow-live-read`: GETs and `POST /v1/usage`).

| What | Result | Profile |
|---|---|---|
| Event more than 34 days old | `400` "Timestamp … is more than 34 days in the past" | `maxEventAgeDays: 34` (was from docs) |
| One too-old event in a request | The whole request is refused: an in-range event sent with it was not counted | `batchAtomic: true` (was from docs) |
| Same `transaction_id` sent again with another value | `200`; the first value is kept | dedupe on `transaction_id` |
| Unknown customer (`customer_id` matching no alias) | `200`, not an error | not counted, nothing tells the sender |
| Backdated contract | Invoices for past periods are created and finalized at once | — |
| November event sent on 3 December (after November's invoice finalized) | `/v1/usage` for November: 200. November's invoice: 0 units. December's draft: only December's 50 units | `lateEvents: counted_not_billed` (was `not_counted`, unchecked) |
| `GET /v1/billable-metrics/{id}` | `aggregation_type` comes back in lower case (`"sum"`), with `aggregation_key` | `assure` reads the quantity property from it |
| `GET /v1/customers/{id}/invoices?starting_on=…` | Also returns invoices for later periods (December's draft) | later periods are now skipped |

### Pricing, several meters and a rate change (same sandbox, same day)

Added to the fixture: a TIERED rate for a second product (tiers 1,000 at 0¢, 9,000 at 20¢, then 10¢), a second SUM billable metric (`tokens`, event type `api_tokens`) with its own product at 0.2¢, and later a new rate for that product from 3 December at 0.3¢.

| What | Result | Where it is used |
|---|---|---|
| `POST /v1/contract-pricing/rate-cards/getRates` | A usage product's FLAT rate is a price per unit, in the credit type's units (`USD (cents)`, fractional allowed); TIERED lists tiers by width (`size`, none on the last) | `kirbege drift --from metronome`, `kirbege import --from metronome` |
| 2,050 units on the TIERED product | Two invoice lines: 1,000 × 0 and 1,050 × 20¢. Tiers are **graduated** | the reader maps TIERED to `graduated` |
| `POST /v1/contract-pricing/products/get` | `current.billable_metric_id` names the product's metric | drift checks the plan's metric |
| A rate change on 3 December, events on 2 and 3 December | The draft splits the line at the change: 1,000 at 0.2¢ (to 3 Dec) and 5,000 at 0.3¢ (from 3 Dec), each line with `starting_at` / `ending_before`. Each event is priced at the rate in force at its **timestamp** | `priceChanges` in the config |
| `GET /v1/billable-metrics/{id}` | `event_type_filter.in_values` names the event types it counts | with several meters, each event type's quantity is read from its own metric |
| Invoice `status` | `DRAFT`, `FINALIZED`, in upper case | **Bug found and fixed:** Kirbege compared with `draft` and treated every Metronome draft as finalized, so it said "too late, bill by hand" for usage that could still be sent. Statuses are now compared without case |
| `GET /v1/customers/{id}/invoices?starting_on=1 Dec` | Also returned November's invoice (it ends on 1 December). Not so on 16 December: see [below](#which-invoices-starting_on-returns-16-december-2026) | **Bug found and fixed:** invoices whose period ended at or before the run's start are now skipped |

Runs: two meters (`dimension: { key: event_name }`, one billable metric per plan) found the one token event never sent, 2.00 USD, fixable before the close; the rate change run priced 400 lost tokens from before the change at the old rate (0.80 USD) and matched the new-rate line with no false finding. Covered by `packages/cli/test/metronome-multi.test.ts` and `packages/cli/test/price-changes.test.ts` (fakes shaped like these answers) and re-checked weekly by `npm run test:live`.

`kirbege assure` on November found 2 confirmed discrepancies, 23.00 USD: the late event (20.00 USD, with November's invoice as evidence) and one event that was never sent (3.00 USD). Covered by `packages/cli/test/metronome-late.test.ts`.

Not checked: whether tiers carry across a rate change (each part is priced on its own in Kirbege, as each line is on the invoice), how long the grace period is on this account (the contract was backdated, so both past invoices were already final), and what voiding and regenerating an invoice does with late usage. Also not checked: any way to cancel a sent event (none is documented, as read on 9 December 2026), and the length of the 34-day duplicate window (it needs a 34-day wait).

### Four more ingest rules, 9 December 2026

Run with `scripts/verify/metronome-probe.mjs` in the same sandbox, on the fixture's customer and its two SUM billable metrics. The five ingest rules of 3 December gave the same answers.

| What | Result | Profile |
|---|---|---|
| One `transaction_id` on two billable metrics (5 for `api_requests`, then 7 for `api_tokens`) | Both `200`; the second metric counted only a control event with its own ID (3), not the 7: **a `transaction_id` is unique across billable metrics**, and the repeat is dropped without an error | `identifiersAcrossMeters: true` (was assumed; the documentation gives no scope) |
| `transaction_id` of 128 and of 129 characters | `200`, and `400` | `maxIdLength: 128` (was from docs) |
| Timestamp 23 hours and 25 hours ahead | `200`, and `400` | `maxFutureSkewMinutes: 24 h` (was from docs; the exact boundary still is) |
| A value of -2 | `200`, and **subtracted**: the metric counted 4 for events of 5, 1 and -2 | `allowNegative: true`. **The profile was wrong:** it refused negative values, so a correction sent as a negative event was reported as rejected. Metronome's documentation does not mention negative values; only a SUM metric was run |

### Re-run, 15 December 2026

The same sandbox, with `scripts/verify.sh metronome metronome-contracts`: the contract tests (3) passed, the nine
ingest rules gave the answers above, and the contracts run (overrides, a credit, a prepaid commit and two postpaid
commitments, through `assure`) passed 22 of 22. Then the fixtures were read again, read-only:

| What | Result |
|---|---|
| `assure` on November (the fixture of 3 December) | 2 confirmed findings, 23.00 USD: the late event (20.00) and the event never sent (3.00), as recorded |
| `assure` on December, the rate-change fixture | The 400 tokens lost before the change, 0.80 USD confirmed at the old rate, as recorded. And 9 tokens counted beyond the ledger, **potential** over-billing of 0.03 USD: the events the ingest probe itself sent to this customer in December |
| `assure` on December, the two-meter fixture | 32 units of `api_requests` and 9 of `api_tokens` counted beyond the ledger, **potential** over-billing of 3.22 USD: the probe's events again, usage that reached Metronome from a sender the ledger does not hold (each probe run adds 9 and 3: after one more run that day the same read gave 41 and 12). The token event recorded as never sent (2.00 USD) no longer shows as missing: the 1,000 tokens the rate-change fixture sent on 3 December cover its quantity, and the report says the send log has a gap |
| `drift --from metronome` on the fixture's rate card | A plan at 0.10 matches at 4 quantities; a plan set to 0.12 on purpose differs at 3 of 4 (0.12 against 0.10 at 1 unit) |

Seen on the way, and not changed:

- **A draft carries fractions of a cent.** 5,009 tokens at 0.3¢ are a line of 1,502.7 and an invoice total of
  44,462.7 (in cents). Kirbege does not compare an invoice whose amounts are not whole cents, and says so ("has
  amounts that are not whole cents; it is not compared"): the quantities Metronome counted are still compared with
  the ledger, the invoice is not. A price per token makes such amounts likely. Not known: whether Metronome rounds
  when it finalizes. This draft finalizes on 2 January 2027.
- **Only USD is named "USD (cents)".** `GET /v1/credit-types/list` returns the other currencies by their code alone
  ("EUR", "GBP"; 30 currencies in all on this account). Kirbege compares invoices in a credit type named like "USD (cents)", so
  an invoice in another currency is listed as not compared. Metronome's guide says amounts in those currencies are
  in whole units, not cents; no such invoice was made here.

### Custom pricing units, 15 December 2026 (roadmap V4)

_Run once in the same sandbox with `scripts/verify/metronome-pricing-units.mjs`: a pricing unit ("Kirbege e2e
units"), a rate card that charges 5 units per unit of usage and converts a unit to 2¢, and three customers with 1,000
units of usage each. The customers were archived afterwards; the pricing unit and the rate card stay in the sandbox._

The handling of custom pricing units was written from Metronome's documentation, which does not show these lines.

| Customer | Draft invoice, in USD (cents) | Kirbege |
|---|---|---|
| No credit | A `usage` line in the unit: quantity 1,000, unit price 5, total 5,000. A `cpu_conversion` line in USD: quantity 5,000, unit price 2, total 10,000. Invoice total 10,000 (100.00 USD) | Quantity agrees; no finding |
| A credit of 3,000 units | **Two `usage` lines**, 600 (paid by the credit) and 400; an `applied_commit_or_credit` line of -3,000 in the unit; a conversion of 2,000 units, total 4,000 (40.00 USD) | Adds the two lines up; no finding |
| A prepaid commit of 6,000 units | One `usage` line, an `applied_commit_or_credit` line of -5,000 in the unit, **no conversion line**, total 0 | Quantity agrees; no finding |

- **The reader's assumptions held.** The invoice is in USD, usage lines carry the unit as their `credit_type`, and the
  lines in USD alone add up to the invoice's total on all three. `assure` found nothing, and said the usage is charged
  in the unit and that its amounts are not compared. Control: with 1,200 units in the ledger for one customer, it
  reported that customer's 200 units and nothing else.
- **What the documentation does not say.** Amounts in the unit are whole units, not hundredths. The conversion line's
  quantity is in units and its unit price in cents. It has no field with the unit's ID: only its name ("Kirbege e2e
  units conversion") says which unit it converts.

The run passed 15 of 16 checks. The miss was the script's: it expected one usage line for the customer with a credit.
It now adds the lines up; that corrected check holds on the lines this run recorded, and the script has not been run
again since.

Not checked: a finalized invoice, two pricing units on one invoice, a fractional price or conversion rate, a
conversion to a currency other than USD.

### Which invoices `starting_on` returns, 16 December 2026

_Read once in the same sandbox, with GET requests only: one customer with three usage invoices (October and November,
finalized; December, a draft), asked for with 16 values of `starting_on` around their starts and ends._

| `starting_on` | Invoices returned |
|---|---|
| 1 October 00:00:00, or before | October, November, December |
| 1 October 00:00:01 to 1 November 00:00:00 | November, December |
| 1 November 00:00:01 to 1 December 00:00:00 | December |
| 1 December 00:00:01, or after | none |

- **It compares the invoice's start, not its end.** An invoice that began one second before `starting_on` is not
  returned, though most of its period is after it. For a run that starts inside a billing period (a customer billed from
  the 15th, read for a calendar month), that invoice was missing without a word, and the usage on it read as not billed.
  Kirbege now asks from 400 days before the run's period and places each invoice by its own dates; usage on an invoice
  that crosses the edge of the period is named and not compared.
- **This differs from the note of 3 December above**, where November's invoice came back for 1 December. Kirbege depends
  on neither: it skips what ended before the run starts.

Not checked: a scheduled invoice, which can have no period and is placed by its issue date (from Metronome's
documentation; the sandbox has none).
