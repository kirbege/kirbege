# Stripe test-mode verification

_Run: 2026-11-30 UTC, `kirbege stripe probe`, against a Stripe sandbox (test mode)._

The probe creates a throwaway meter and one customer per case and sends edge-case meter events. It reads
back what Stripe **recorded** (meter event summaries) and compares it with Kirbege's `stripe` profile
for the same events at the same arrival times. A 200 from the API is never treated as proof. Afterwards it
deletes the customers and deactivates the meter (Stripe meters cannot be deleted).

| Case | Stripe's response | Recorded | Kirbege before | Now |
|---|---|---|---|---|
| Same identifier twice | 2nd: HTTP 400 "An event already exists with identifier …" | 10 (once) | match | match |
| Same identifier, different value | 2nd: HTTP 400 | first value kept (10) | match | match |
| Second customer reuses an identifier | HTTP 400 | 2nd customer 0: **identifiers are account-wide** | match | match |
| No identifier, two identical events | both 200 | 10 (both counted) | match | match |
| Value 1.5 | 200 | 1.5 | match | match |
| Value 0 | 200 | 0 | match | match |
| **Value -5** | **200** | **-5 (subtracted)** | **predicted 0 (rejected)** | **match**: profile now accepts negatives |
| Timestamp 34 days old | 200 | 3 | match | match |
| 35 days + 1 h old | HTTP 400; limit = send time - exactly 35 days | 0 | match | match |
| 4 minutes ahead | 200 | 2 | match | match |
| 6 minutes ahead | HTTP 400; limit = send time + exactly 300 s | 0 | match | match |

Recorded totals appeared about 50 s after sending.

**Change made:** `stripe` profile `allowNegative: true`. Before, a scenario with a negative correction predicted a
higher bill than Stripe actually produces. The starter template and `examples/basic-usage` now show negatives
being subtracted, and the basic-usage baseline was updated for it.

### Second run: 9 December 2026

Four cases were added to the probe and the whole set run again in test mode: 15 cases, all matching, the eleven above
with the same answers. The probe now makes a second meter for the first of the new ones.

| Case | Stripe's response | Recorded | Kirbege |
|---|---|---|---|
| One identifier on two meters, same customer | 2nd meter: HTTP 400 "An event already exists with identifier …" | 1st meter 10, 2nd meter 0: **identifiers are unique across meters** | match (`identifiersAcrossMeters: true`, until now assumed) |
| Identifier of 100 characters | 200 | 4 | match |
| Identifier of 101 characters | HTTP 400 "Invalid string: …; must be at most 100 characters" | 0 | match (`maxIdLength: 100`, added from the documentation the same day) |
| Two events, then a meter event adjustment cancelling the first (sent 75 s later) | all 200 | 4: **the cancelled event's 10 is gone**, the other stays | match |

The meter's summary showed the cancellation within about 70 seconds of it being sent. Stripe "asynchronously
processes" meter events, and a cancellation is no faster: reading the summary straight after cancelling still shows
the event.

**Still unverified for Stripe:**
- The **length** of the identifier window (documented as at least 24 hours; testing it needs two runs a day apart).
- The **24-hour limit on cancelling** ("You can only cancel events sent to Stripe within the last 24 hours"): the
  probe cancels within two minutes. It needs an event a day old.
- The **v2 stream** (up to 100 events per request, validated after the request returns): the probe uses the v1
  endpoint, one event per request, and the stream works in live mode only, which Kirbege never writes to.
- Invoice-level rounding.

Late usage against invoice finalization, which the first run left open, was measured on 3 and 5 December (below).

## Running it

```bash
export STRIPE_SECRET_KEY=rk_test_...    # test mode only; sk_live_/rk_live_ are refused before any request
npx kirbege stripe probe              # --keep to leave the objects, --json for machine output
```

A restricted key needs write access to Billing meters, meter events, meter event adjustments and customers. The probe
makes two meters (the second for the case that sends one identifier to both) and cancels one of its own events; it
creates no price, subscription or invoice, so nothing it sends is billed. The key is read from the
environment, never written to disk, and redacted from every error. Any live-mode object in a response aborts the run.

## Pricing drift (`kirbege drift --from stripe`)

Separate from the probe above: the probe checks Kirbege's *event* model against Stripe; `drift --from stripe` checks that
a team's *catalog* (the prices and meters each plan links to with `plan.stripe`) still matches its scenario file.
Read-only (GET /v1/prices, GET /v1/billing/meters), test mode only. Tested offline against fake catalog objects;
the request shapes follow Stripe's API reference (`expand[0]=tiers`, `lookup_keys[0]=...`) and have not yet been
run against a real account.

## Full-chain fixture (`scripts/setup-test-env.sh stripe`), 2026-12-03

_Run against a Stripe sandbox (test mode) with a test clock: a meter, a 0.10 USD metered price, customers acme and
bolt, an invoice finalized by advancing the clock, then a late event and events for a customer Stripe doesn't know._

| What | Stripe did | Kirbege |
|---|---|---|
| `kirbege scan` (first real run) | Late event (700 units, after finalization) counted in the meter summary (1800) but not on the invoice (1100): Stripe's documented behaviour, now observed | Found it: **confirmed 70.00 USD**, the exact planted amount |
| `kirbege drift --from stripe` (first real run) | | No drift; usage charges match at 4 quantities |
| v1 `POST /v1/billing/meter_events`, invalid events | Refused **at once**: unknown customer **404**; no customer key, no value, value "abc", unknown event name, 12 payload keys **400** | The guide said Stripe accepts first and reports later. Corrected: that is the v2 stream only. A send log line with `"outcome":"rejected","status":404` is now reported as *sent, refused (HTTP 404)*, confirmed, not as "never sent" |
| v2 meter event stream, invalid events | Accepted (**200 `{}`**): unknown customer, missing value, unknown event name | |
| Error report for the v2 unknown-customer event | `v1.billing.meter.error_report_triggered`, created ~2 min after sending, listed by `GET /v2/core/events?object_id=<meter>` (v2 needs a `Stripe-Version` header); layout as documented; sample `request` held `identifier` only | Parsed with no changes; the event became **confirmed 15.00 USD** with Stripe's message |
| Meter summaries or invoices for an unknown customer ID | **400 `resource_missing`** "No such customer" (not 404) | Used to abort `assure`; now counts 0 and warns |
| Account-wide `GET /v1/invoices` | Leaves out test-clock invoices; with `customer=` they appear. Its `created` filter compares real creation time, not the clock's | New `scan --test-clock <id>` |
| Identifiers | Unique across the whole account, also after a test clock is deleted | The fixture prefixes every ID with a random tag |

**Fixed from this run:** `assure` aborting on an unknown customer; customer plans read from Stripe invoices not being
translated through the customer map ("no known plan" for every mapped customer); refused requests in the send log
reported as "never sent"; scan blind to test clocks.

**Resolved (same day):** a late event used to show up three times in `assure` (invoice quantity, late-usage
prediction, unexplained difference), because the model assumed a late event is counted nowhere. Each meter profile
now says what its provider does with late usage (`meter.lateEvents`, see `kirbege providers`): Stripe counts it in
the meter and bills it on no invoice, so `assure` reports it once, confirmed by the invoice against the meter. Re-run
on this fixture: 4 findings, 135.00 USD confirmed, 0 potential, 0 to investigate; the late event is 70.00 USD, the
same as `kirbege scan`.

## Draft invoices and price changes, 2026-12-05 (roadmap V8 and V2)

_Run against a Stripe sandbox (test mode, the account's default API version) with two test clocks: a meter (sum of
`value`), one product with two metered prices on it (A at 10¢, B at 20¢), subscriptions with
`collection_method: send_invoice`. Built and read with the API; Kirbege itself only read it._

**Draft invoices (V8).** Three customers, period 1 January to 1 February 2027.

| What | Stripe did | Used in |
|---|---|---|
| Invoice created at the period end (00:00) | `status: draft`, `auto_advance: true`, `automatically_finalizes_at` **01:00**: one hour after creation (the account's default grace) | `kirbege scan --drafts` printed "finalizes 01:00 (50m left)" for all three |
| Finalization | At exactly `automatically_finalizes_at` (01:00); the field is then null | `scan --drafts`: "No draft invoices" after 01:00 |
| 50 January units sent at 00:10, while the invoice was a draft | Counted by the meter at once; the draft's lines **did not change** before finalizing. At finalization the line went from 200 to 250 units: **billed on it** | `scan --drafts` notes that a draft's lines are recomputed when it finalizes |
| 25 January units sent after finalization | Counted by the meter (375), billed on **no** invoice: January's stays at 60.00 USD, February's is 0 | Matches the `stripe` profile's `lateEvents: counted_not_billed` |
| A plan-change invoice (`always_invoice`, below) | Also finalized one hour after it was created | — |

**A price change mid-period (V2).** The subscription item's price changed from A to B on 15 January, with 100 units
on 5 January and 200 on 20 January, once per `proration_behavior`:

| `proration_behavior` | What Stripe billed for January |
|---|---|
| `create_prorations` (the default) | One invoice at the period end: **100 × A** on a line marked as a proration, 1–15 January; **200 × B**, 15 January – 1 February |
| `always_invoice` | An invoice **at the change** (15 January, `billing_reason: subscription_update`) for 100 × A, 1–15 January; then 200 × B on the period's invoice |
| `none` | Only **200 × B** (15 January – 1 February). The 100 units before the change were **never billed** |

Then, on a second test clock (`create_prorations`, change on 10 March): 100 units on 5 March, sent before the change;
after the change, **40 units timestamped 8 March** and 200 on 15 March. The meter counted 340. March's invoice billed
100 × A (1–10 March) and 200 × B: the 40 units from before the change, sent after it, **were never billed**. Stripe
prices the line before the change when the change is made, and usage for that part arriving later is not added to it.

So each event is billed at the price in force at its timestamp, and the part before a change is billed when the change
is made: usage for it must reach the meter before the change. Kirbege now:

- counts a metered price's proration line as usage (it used to leave every proration out of the comparison, which
  would have made a correctly billed customer look under-billed);
- accepts `priceChanges` with Stripe (it was refused until this check), reading the meter per part;
- advises billing by hand for findings in a part before a change once the change has happened, and gives the change
  as the deadline before it (`stripePriceChangeRecovery`).

`kirbege assure` against this account (with the clocks' time as "now"): March, **confirmed 4.00 USD** (the 40 late
units at A); January, **confirmed 10.00 USD** for `none` (100 units at A, never billed) and **confirmed 5.00 USD**
for `create_prorations` (the 25 units sent after finalization, at B); `always_invoice` matched. No other findings.
Covered by `packages/cli/test/price-changes.test.ts` (a fake shaped like these answers),
`packages/core/test/price-changes.test.ts` and `packages/stripe/test/invoices.test.ts`.

**Found on the way:** with `priceChanges`, the next period's invoice (read within the grace window) stopped `assure`
with "No plan for price from (outside)". Usage lines of other periods are now left out first, as they are without a
price change. And, as on 2026-12-03, `GET /v1/invoices?created[...]` compares a test-clock invoice's real creation
time, not the clock's: to run `assure` against test-clock invoices, the check above dropped that filter in its harness.
Live accounts have no test clocks.

**Not checked:** changing to a price on a different meter; a quantity change without a price change; several changes
in one period; tiered prices across a change (each part is priced on its own in Kirbege); the grace period set
to anything but the default hour.

## Amount scale, by currency, 2026-12-06

_Run against a Stripe sandbox (test mode). A PaymentIntent too small to charge, or not a whole unit, is refused, and
the refusal's own text shows how Stripe read the amount. Nothing is created._

| Sent | Stripe's refusal | So |
|---|---|---|
| 10 JPY | `amount_too_small`: "¥10 converts to approximately $0.06" | JPY amounts are whole units (zero-decimal) |
| 100 UGX | `amount_too_small`: "1.00 USh converts to approximately $0.00" | **UGX amounts carry two decimals**: 100 is 1 shilling |
| 150 UGX | "Currency UGX has become effectively zero-decimal and charged amounts must be evenly divisible by 100" | the two decimals are always 00 |
| 100 ISK, 150 ISK | "kr1.00 converts …"; "… ISK … must be evenly divisible by 100" | ISK: the same as UGX |
| 5124 KWD (and BHD, JOD, OMR, TND) | "Invalid currency: kwd": this account cannot use it | **not measured** |

UGX and ISK have no minor unit in ISO 4217, so Stripe's scale is not the ISO one. Kirbege had UGX in its list of
Stripe's zero-decimal currencies, which read every UGX amount as 100 times what Stripe meant: `import --from stripe` wrote a
5-shilling price as 500, and `drift --from stripe` and the scan printed amounts 100 times too large.

The three-decimal currencies (BHD, JOD, KWD, OMR, TND) rest on Stripe's documentation, not on a measurement: amounts
are in the currency's minor unit, and Stripe names these five as its three-decimal currencies
(support.stripe.com, "Which payments methods and products are available in the UAE?"). Kirbege read them with two
decimals, so 5.120 KWD was printed as 51.20. They are now read in thousandths. An account that can charge in one of
them is needed to measure this.

**Changes made:** one function, `stripeMinorDigits` (`packages/stripe/src/drift.ts`), gives the scale wherever a Stripe
amount is read (`import --from stripe`, `drift --from stripe`, the scan and its reports). `import --from stripe` writes `minorUnitDigits`
whenever it is not 2. `drift --from stripe` and `assure --stripe-invoices` warn when a plan's `minorUnitDigits` is not
Stripe's scale for its currency, since the amounts would be out by 10 or 100 times. The measured rows are re-run by
`scripts/verify.sh stripe` (the contract test `packages/stripe/test/live/stripe.live.test.ts`).

## Meter time windows (`event_time_window`), 2026-12-12

_Run against a Stripe sandbox (test mode) at about 03:00 UTC on 12 December: seven meters and two customers made for it, no price, subscription or
invoice, so nothing was billed. What Stripe counted was read from the meters' event summaries. The meters were
deactivated and the customers deleted afterwards._

A meter can be created with `event_time_window: hour` or `day`. Stripe's API reference describes it as the window
events "have been pre-aggregated for". What it does to events that share a window was measured.

**First**, five events to one customer on each meter, sent in the order of their timestamps: 3, 4 and 5 dated the
day before (10:00, 10:20 and 14:00 UTC), then 7 and 9 dated a few minutes before sending.

| Meter | Counted in all | By day | By hour |
|---|---|---|---|
| `sum`, no window | 28 | 12, 16 | 7, 5, 16 |
| `sum`, `event_time_window: day` | **14** | 5, 9 | (Stripe refuses a grouping shorter than the meter's window) |
| `sum`, `event_time_window: hour` | **18** | 9, 9 | 4, 5, 9 |
| `last`, no window | 9 | 5, 9 | 4, 5, 9 |

**Then** two more events dated the day before, sent seconds apart about a quarter of an hour later: 100 at 10:40,
then 1000 at 10:10.

| Meter | Counted in all | The 10:00 hour |
|---|---|---|
| `sum`, no window | 1128 | 1107 |
| `sum`, day window | **1009** (that day: 1000) | |
| `sum`, hour window | **1014** | 1000 |
| `last`, no window | 9 | 100 |

**Then**, on two new meters (day and hour), three events in one hour of the day before, sent three seconds apart:
50 dated 10:20, 20 dated 10:40, 30 dated 10:05. Both meters counted **30**.

What this shows:

- **A meter with a time window keeps one event per customer in each window and adds the windows up.** Events of 3,
  4 and 5 in one day count as 5, not 12.
- **The event kept is the last one to arrive**, whatever its timestamp inside the window and whatever its value: 30
  was kept, not 50 (the largest) and not 20 (the latest-dated). A `last` meter without a window keeps the
  latest-dated instead (100 in the second table).
- **Only `sum` meters take a window.** Creating one with `count` or `last` is refused
  (`meter_aggregation_with_event_time_window_not_supported`).
- Summaries updated a few minutes after sending, and for a while showed an earlier event of the window (20, before
  30 was processed).

Not measured: two events of a window with the same arrival second; whether cancelling the kept event brings an
earlier one back.

### On an invoice, and after it is final (2026-12-12)

_Run in test mode with `scripts/verify/stripe-meter-window-invoice.mjs`: one test clock, a day-window and an
hour-window `sum` meter, a metered price of 1 USD a unit on each, one customer and one monthly subscription each.
The clock was deleted (with its customers) and the meters, prices and product deactivated afterwards. All ten of the
script's checks matched the model._

Five events to each customer, sent in the order of their timestamps: 3, 4 and 5 dated 5 January (10:00, 10:20 and
14:00 UTC), then 7 and 9 dated 7 January (09:00 and 10:00). Without a window the meter would count 28.

| | Day window | Hour window |
|---|---|---|
| Meter, January | **14** (5 + 9) | **25** (4 + 5 + 7 + 9) |
| Draft invoice at the period's end | quantity 14, 14.00 USD | quantity 25, 25.00 USD |
| Finalized January invoice | quantity **14**, 14.00 USD | quantity **25**, 25.00 USD |
| Then an event of 100, sent after finalization, for a window already billed (5 January 16:00; 5 January 10:40) | accepted; meter **109** | accepted; meter **121** |
| The finalized January invoice afterwards | unchanged: 14 | unchanged: 25 |
| The February invoice (no usage of its own) | quantity **0**, 0.00 USD | quantity **0**, 0.00 USD |

What this shows:

- **An invoice bills what the meter counted**, one event a window: the draft and the finalized invoice both carried
  the meter's figure.
- **A late event for a window the invoice already billed replaces that window's value in the meter and reaches no
  invoice.** The meter then shows more than was ever billed (109 against 14): the same "counted, not billed" as late
  usage on a meter without a window, and larger, because the event replaces a value instead of adding to it.

In Kirbege this is `meter.eventTimeWindow` (`hour` or `day`), set by `import --from stripe` and checked by
`drift`. The model keeps the last event to arrive in each UTC hour or day, and an event that arrives after the
invoice closed, for a window the invoice already counted, replaces that value in the meter and adds nothing to any
invoice: both now measured.
