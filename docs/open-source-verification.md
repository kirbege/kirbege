# Verification against open-source projects

December 2026. Two kinds of checks:

1. **Kirbege's provider readers against the providers' own server code.** Lago, OpenMeter and Polar are open
   source, so what their APIs return can be read from the code that produces it, not just from their
   specifications.
2. **An open-source integration against Kirbege.** LiteLLM ships billing callbacks for Lago and OpenMeter.
   Its Lago callback was read in full, and its payload and error handling were reproduced against the recorder.

Earlier reference runs, of Metronome's tutorial app and vBilling, are in [reference-runs.md](reference-runs.md).

## Running Lago itself

Lago v1.57.0 (getlago/lago @ 6494635, its own `docker-compose.yml`: API, worker, clock, Postgres, Redis) was run
locally, with a billable metric shaped like LiteLLM's (`litellm_tokens`, sum of `total_tokens`), a plan charging
0.001 USD per token, and customers `acme` and `bolt`. See [section 3](#3-against-a-real-lago).

## 1. Readers against the providers' source

| Provider | Source checked | What it confirmed | What it corrected in Kirbege |
|---|---|---|---|
| **Lago** | getlago/lago-api @ 1833318 | `external_customer_id` is your ID. Events deduplicate on `transaction_id` per subscription, and an event without a timestamp is dated on arrival; both match the `lago` meter profile. | **Fee dates** are written by Ruby's `DateTime#iso8601`, as `…T23:59:59+00:00`. The reader only recognised `Z`, so it would have dropped every Lago fee. Fixed: any end on a :59 second, in any zone, counts as the next second. **Units** are BigDecimals (`"1200.0"`, `"0.12e4"`) and are now normalized. **`past_usage` is built from invoiced fees**, not events, so for closed periods Lago's "usage" is what Lago invoiced. The report now says so. |
| **OpenMeter** | openmeterio/openmeter @ 9c8ecdc | Daily windows are ClickHouse `tumbleStart(time, 1 day, tz)`, so `windowTimeZone=UTC` gives UTC days. | The query is `time >= from AND time < to`. **`to` is exclusive**, although the specification says inclusive. Summing whole days inside the period was right either way; this is now documented in the reader. **A minimum (commitment) line keeps its money in `totals.chargesTotal`; its `amount` is always zero**, and OpenMeter's own sanity check enforces this. The reader read `amount`, so every minimum top-up would have looked like $0. Fixed, with a test shaped like OpenMeter's real output. |
| **Polar** | polarsource/polar @ 4dcc4ee | Buckets come from `generate_series(start, end, 1 day)`, and events are filtered with `>= start AND <= end`. The bucket at the period's end holds only events at exactly that instant, so summing `[start, end)` is right. | **A metered order item bills consumed units minus meter credits**, so credits a plan doesn't model show up as a pricing difference. This is now documented in the reader and the README: give the plan the same `includedUnits`. |
| Orb, Chargebee | Not open source | Built from Orb's official SDK and Chargebee's published OpenAPI specification. | Orb doesn't document the sign of adjustment amounts, so the reader treats a minimum as a top-up and a discount as money off, whichever sign arrives. |

Three of these would have produced wrong reports on real data, and none were visible in the specifications. All
three are fixed and covered by tests that use the providers' real formats.

## 2. LiteLLM's Lago billing callback

[LiteLLM](https://github.com/BerriAI/litellm) (commit 1e1aeb1) is a widely used open-source LLM gateway. Its
`lago` callback sends one Lago event per LLM call. Reading `litellm/integrations/lago.py` and the logging layer
that calls it (`litellm_core_utils/litellm_logging.py`) found three defects that lose or misplace billable usage:

1. **A random idempotency key.** `transaction_id` is a fresh `uuid4()` on every send. The response ID is
   computed one line earlier and discarded. Lago deduplicates only on `transaction_id`, so anything that
   re-sends an event (a retrying proxy, a replay after an incident) bills it twice. It also means nobody can
   match a billed event to the request that caused it.
2. **No timestamp.** The current time is computed and discarded, so Lago dates each event by its arrival.
   Delayed or replayed events land in whichever period they arrive in.
3. **No retry.** On a network error or a 5xx, the exception goes up to LiteLLM's logging layer, which logs
   "LiteLLM.LoggingError: [Non-Blocking]", increments a Prometheus counter, and drops the event. Every Lago
   outage or timeout is usage that is never billed.

LiteLLM's **OpenMeter** callback does not have defects 1 and 2. It derives the event ID from the call ID and sends
a timestamp. That suggests the Lago callback's behaviour is an oversight, not a design choice.

**Reproduced through the recorder:** `examples/reference-runs/litellm-lago/run.sh` sends LiteLLM's exact Lago payload and error
handling for five calls through the recorder, with Lago answering 503 to the third. Installing LiteLLM itself
from PyPI was blocked in this environment, so the script reproduces its payload; it is not a run of LiteLLM.
Kirbege reports:

```
1 discrepancy: 1 confirmed, 0 potential, 0 to investigate.
[high] Confirmed · Missing usage · bolt · not billed 0.01 USD
  The provider counted 1500 tokens less than the ledger for bolt
  → How to recover: Find the events that never arrived and send them by 2026-12-02 00:00 UTC …
Warnings:
  - No ledger ID matches an identifier sent to the provider, so events could not be matched one by one …
```

The loss is found, confirmed and priced, with the deadline to recover it. Because LiteLLM's IDs are random,
Kirbege can't name *which* call was lost, and the warning says exactly that. Using the response ID as
`transaction_id` would fix both the double billing and the matching.

Section 3 repeats this against a real Lago, which confirms defects 1 and 3 in Lago itself.

These findings are worth sending to LiteLLM upstream. That is your call, since it would be posted under your
account.

## 3. Against a real Lago

`examples/reference-runs/litellm-lago/run-live.sh` sends LiteLLM's exact payload for the same five calls to the
real Lago. Call 3 (bolt, 1,500 tokens) is sent while Lago is unreachable and is dropped, as LiteLLM drops it. Call
5 (acme, 300 tokens) is sent twice, each time with a new `uuid4`, as any re-send of LiteLLM's event would be.

**What Lago did:**

- It counted the re-sent call twice: acme 2,600 tokens, against 2,300 served (defect 1).
- It never saw the call lost in the outage: bolt 700 tokens, against 2,200 served (defect 3).
- **Control:** an event re-sent with the *same* `transaction_id` is refused with `422 value_already_exist`. A stable
  ID (the response ID LiteLLM discards) would have prevented the double billing.

**What Kirbege reported**, with the invoices Lago issued when the subscriptions ended
(`lago-live-output.txt`):

```
2 customers · 5 records · 4500 tokens recorded · 3300 billed
2 discrepancies: 1 confirmed, 0 potential, 1 to investigate.
[high] Confirmed · Missing usage · bolt · not billed 1.50 USD
  → How to recover: Too late to send it the normal way: Lago has already finalized the invoice for this period,
    so usage sent now is not billed on it. Bill 1.50 USD by hand, as a one-off charge on the next invoice for bolt.
[low] Investigate · Unexplained difference · acme · over-billed 0.30 USD
```

The lost usage is confirmed and priced. The double billing is found but left to investigate, rightly: with random
IDs, nothing shows *which* side is wrong.

**The readers held on real output:** Lago's `+00:00` dates, `"700.0"` units, fee periods ending at the moment a
subscription was terminated (`…T14:21:12+00:00`, not end of day), `past_usage` after termination and
`current_usage` while a period is open. Invoices were read, matched to the period, and raised no false findings.

**What the real run corrected in Kirbege:**

| Found | Fixed |
|---|---|
| Recovery advice said "send it again by 2027-01-01: Lago bills it on this period's invoice", but Lago had already finalized that invoice (terminations are invoiced at once). | When a finalized invoice already carries the customer's usage for the period, the advice is a one-off charge, with no false deadline. |
| A customer with no invoice was flagged "missing invoice" while the period was still open. | Before the period ends, missing invoices are expected: listed under "Not compared" instead. |
| The usage source said "closed periods as Lago invoiced them" when it had read the open period live. | The reader says which it read. |
| "2 customers have … across 2 customers", "1 customers", and "Reading Lago data" printed twice. | Fixed. |

All are covered by tests, one of them shaped like the real `current_usage` response.

### Lago's event rules, measured

Kirbege's `lago` meter profile (what the recorder and the model assume Lago does) was checked event by event
against the same instance:

| Sent | Real Lago | Kirbege before | Now |
|---|---|---|---|
| Same `transaction_id`, same subscription | 422 `value_already_exist`; the first value kept | Second copy not billed | Same; the recorder now also answers 422 |
| Same `transaction_id`, another subscription | 200, billed | Billed | Same |
| A batch with one bad event | 422 for the whole batch; nothing kept | All-or-nothing | Same; the recorder now also answers 422 |
| Timestamp 7 days ahead; from 2020 | 200; each counts in its own period | Counted | Same |
| Negative value (−30) | 200, **subtracted** | Refused as negative | **Subtracted** |
| Decimal value (2.5) | 200, summed | Summed | Same |
| ISO timestamp (`"2026-12-01T10:00:00Z"`) | **422 `invalid_format`**: unix seconds only | **Accepted** | **Refused**, with that reason |
| Unknown subscription or metric code; missing or non-numeric value | **200, never billed** | Missing value refused; subscriptions and codes not modelled | The report warns about customers without a Lago subscription; a value that is not a number is refused in the model (Lago counts it as 0) |

The 200s for events Lago will never bill are the dangerous ones: the app sees success. Reconciliation against
Lago's own count is what catches them.

**Coupons:** a 1.00 USD coupon on a 3.00 USD usage fee. Lago keeps the fee gross and puts the coupon in
`coupons_amount_cents`, as the reader assumes. `assure` found no discrepancy and listed "these invoices carry
discounts 1.00 USD" under Not compared. Credit notes are a paid Lago feature (`403 feature_unavailable` on the free
edition), so the credit-note path is still verified only against Lago's source.

**To run it yourself:** start Lago with its `docker-compose.yml` (set its required secrets, plus
`LAGO_CREATE_ORG=true` and `LAGO_ORG_API_KEY` to get an API key); create the metric, the plan `tokens` and the
customers `acme` and `bolt`, each with a subscription whose `external_id` is the customer ID; then
`LAGO_API_KEY=… LAGO_API_URL=http://localhost:3000/api/v1 ./run-live.sh`.

### More event rules, measured on 9 December 2026

The rules the provider matrix still listed as unknown or unmeasured for Lago, run against the same Lago v1.57.0 with
`examples/reference-runs/lago-rules/run-live.sh`. It creates its own two sum metrics (`a`, `b`), a plan charging 1.00
USD per unit of each, and its own customers and subscriptions.

| Question | Sent | Real Lago | In the matrix |
|---|---|---|---|
| How long may a `transaction_id` be? | IDs of 100, 255, 256, 1,000, 10,000 and 100,000 characters | All 200, all counted (6 events, 6 units) | No limit found: was unknown, now verified. Lago's code has no length check either (`app/models/event.rb`, main @ 4ebd4f0) |
| Is a `transaction_id` shared by two metrics of one subscription? | The same ID on metric `a`, then on metric `b`, same subscription | `a`: 200. `b`: **422 `value_already_exist`**, not counted. A new ID on `b` (control): counted | Per subscription whatever the metric: was inferred, now run. The `lago` profile still compares identifiers within each meter (a stated model gap) |
| Can a sent event be changed or deleted? | `DELETE`, `PUT` and `PATCH` on `/events/{transaction_id}` (`GET` finds it) | **404** for all three. A new event with value −4 was counted: 16 units became 12 | No cancellation: was unknown, now verified. Lago's guide says the same for the Postgres event store ("Use a new `transaction_id` to correct an event") |
| What does usage sent after the invoice is final do? | A subscription ended (Lago invoices it at once: finalized, 17.00 USD), then an event of 7 units dated before the end | 200. The invoice stayed at 17.00 USD and `past_usage` did not change | See below |

**Late usage, after a period that closed on schedule.** Ending a subscription is not how most invoices are made, so
the same question was run on a second subscription (anniversary billing, started a month earlier, so its first period
ended that day) with 10 units dated inside the ended period and 3 in the new one. Lago's clock billed the period at
its next hourly run (07:10 UTC): a finalized invoice for 10.00 USD. An event of 7 units dated inside the billed period
was then accepted with 200, and nothing moved: the invoice stayed finalized at 10.00 USD, `past_usage` for the period
still said 10 units from 1 event, and the open period's `current_usage` stayed at 3. No second invoice appeared. That
is the `lago` profile's `lateEvents: not_counted` (in neither Lago's count nor the invoice), until now read from
Lago's source only. Lago's guide says a late event for a *recurring* metric affects the next cycle; only sum metrics
were run here.

The same day's runs found that v1.57.0 already refuses a timestamp before 1970 or from the year 2300 on
(`422 value_is_out_of_range`).

Read from Lago's documentation and code the same day, not run:

- **Batches** hold at most 100 events (`LAGO_EVENTS_BATCH_MAX_LENGTH` changes it); more gets 422 `too_many_events`.
- **The grace period** is a number of days an invoice stays in draft, set on the billing entity or the customer, and
  a premium feature. No default is documented; the organization run here had 0.
- **Newer Lago can refuse old or future timestamps.** On Lago's main branch (4ebd4f0, 8 December 2026) an operator can
  set `LAGO_EVENTS_MAX_PAST_DAYS` and `LAGO_EVENTS_MAX_FUTURE_HOURS`; both are off unless set, and timestamps before
  1970 or from the year 2300 are always refused (`app/services/events/timestamp_window.rb`). The `lago` profile has no
  such limit, which matches v1.57.0 as run and a newer Lago left at its defaults: set `maxEventAgeDays` and
  `maxFutureSkewMinutes` if yours sets them.
- **With the ClickHouse event store** the deduplication key also includes the timestamp and the metric code, and a
  duplicate replaces the earlier event instead of being refused. The profile models the Postgres store.

## 4. Ingest rules for OpenMeter and Polar, from source

The `openmeter` and `polar` meter profiles, and the recorder's replies for both, come from each project's
ingest code. Neither instance was run.

| Rule | OpenMeter (openmeterio/openmeter @ b39e088) | Polar (polarsource/polar @ 4dcc4ee) |
|---|---|---|
| Endpoint | `POST /api/v1/events`: one CloudEvent, or an array (`application/cloudevents-batch+json`). Same path as Lago; the recorder tells them apart by `specversion`. | `POST /v1/events/ingest` with `{ events: [...] }` |
| Deduplication key | `namespace-source-id` (`openmeter/dedupe/dedupe.go`): the same `id` from another `source` counts. | `external_id` per organization: a unique index, inserted with `ON CONFLICT DO NOTHING` (`models/event.py`, `event/repository.py`). An event without `external_id` is never deduplicated. |
| How long | 24 hours: the Redis deduplicator's default expiration (`app/config/sink.go`). **Self-hosted default: deduplication is off** (`dedupe.enabled: false`), so every retry counts. Set `dedupeWindowHours: 0`, which this change adds. | Forever |
| What a duplicate gets | 204, like any other event; it is dropped afterwards. | 200 with `{ inserted, duplicates }` |
| Timestamps | No age or future limit at ingest; no `time` means arrival. | More than **5 seconds** ahead of Polar's clock is refused (`TIMESTAMP_AHEAD_TOLERANCE`); no age limit; no timestamp means now. |
| A bad event | A body that does not parse refuses the request (400). | Any validation error refuses the whole request (422). |
| Values | `toFloat64OrNull` (or `Decimal128` with decimal precision on): negatives subtract; a non-numeric value is ignored. | Cast to `Numeric` and summed: negatives subtract. |

Chargebee is not open source, so it has no profile yet; the recorder doesn't handle its usage requests.
