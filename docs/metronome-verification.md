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
| `GET /v1/customers/{id}/invoices?starting_on=1 Dec` | Also returns November's invoice (it ends on 1 December) | **Bug found and fixed:** invoices whose period ended at or before the run's start are now skipped |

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
