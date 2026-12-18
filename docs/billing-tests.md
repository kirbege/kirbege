# Billing integration tests

Scenario files describe usage events, a plan and what each customer should be billed; `kirbege run` prices them with the same engine `assure` uses and fails when the result differs. Deterministic, offline, no account. To test the events your own code sends, see [Recorder](recorder.md).

## Scenario file

```yaml
version: 1
meter:
  eventName: api_call
  aggregation: sum              # sum | count | last
plans:
  pro:
    currency: usd
    baseFee: "29"
    includedUnits: 10000
    usage:
      type: graduated           # per_unit | package | graduated | volume
      tiers:
        - { upTo: 90000, unitPrice: "0.001" }
        - { upTo: inf, unitPrice: "0.0008" }
scenarios:
  - name: retried request is billed once
    plan: pro
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    credits: { cus_a: "5" }      # optional
    events:
      - { id: evt_1, idempotencyKey: req_1, quantity: 100, timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_2, idempotencyKey: req_1, quantity: 100, timestamp: "2026-01-05T10:00:00Z", receivedAt: "2026-01-05T10:00:30Z" }
    expect:
      usage: 100                 # or per customer: customers: { cus_a: { usage, billableUnits, total } }
      total: "29.00"
      events: { counted: 1, duplicate: 1 }   # also: rejected, outside_period, late
      eventStatus: { evt_2: duplicate }      # exact outcome per event; a list for repeated IDs
```

With `expect.customers`, usage attributed to any customer *not* listed fails the scenario. Unknown keys are rejected, so a typo such as `expected:` instead of `expect:` causes an error instead of being silently ignored. Timestamps must include a timezone.

## Event semantics (meter)

These are applied in arrival order (`receivedAt`, which defaults to `timestamp`):

| Rule | Default | Source of default |
|---|---|---|
| Dedupe on `idempotencyKey` (falls back to `id`) within `dedupeWindowHours`, inclusive, **account-wide** (across customers) | 24h (`null` = forever) | Stripe meter `identifier` |
| Reject when the timestamp is older than `maxEventAgeDays` relative to arrival | 35 days | Stripe |
| Reject when the timestamp is more than `maxFutureSkewMinutes` ahead of arrival | 5 min | Stripe |
| Reject non-numeric quantities; subtract negatives if `allowNegative`, else reject; reject fractions if `integerOnly` | `stripe`, `metronome`: negatives subtracted | Stripe: verified in test mode. Metronome: verified in a sandbox (a sum metric) |
| Billing period is `[start, end)` | — | — |
| Events arriving after `end + lateArrivalGraceSeconds` are `late` and not billed | 0s; `stripe` and `openmeter`: 1h; `orb`: 12h; `metronome`: 24h | Stripe's documented finalization grace period (1 hour by default, up to 72); set it to your account's |
| `batchAtomic`: one invalid event (bad timestamp, too old, too far ahead, identifier too long) refuses every event with the same `batch` label | off | Metronome: 400 for the whole request |
| `maxIdLength`: reject identifiers longer than this | none; `stripe`: 100 | Stripe: 100 characters (documented); Metronome: 128 |
| `eventTimeWindow: hour` or `day`: the meter keeps one event per customer in each UTC hour or day, the last to arrive, and adds those up. `sum` meters only | unset (every event counts) | Stripe meter `event_time_window`: measured in test mode ([stripe-verification.md](stripe-verification.md)). `import --from stripe` writes it and `drift` checks it |
| `metricActiveFrom`: events *arriving* before it are stored but never counted, and still use up their identifier | unset | Metronome streaming metrics do not backfill |

`meter.profile: metronome` switches the defaults to Metronome's documented rules: 34-day `transaction_id` dedupe, 34-day backdating, 24 hours of future skew, all-or-nothing requests (`batchAtomic`) and 128-character IDs. Label the events of one ingest request with `event.batch`; they must share a `receivedAt`. Timestamps are validated as real calendar instants, so `2026-02-29` is rejected instead of rolling over to March 1.

Dedupe runs before period assignment, because identifiers are global and not per period. A rejected event does not reserve its identifier. Any meter setting can be overridden for a single scenario with `scenario.meter`.

## Regression baselines

Expectations check what you *decided* a scenario should cost. A baseline catches what you *didn't* decide: any change to computed totals or usage across every scenario and customer.

```bash
kirbege run -b billing-baseline.json -u      # create it, then commit the file
kirbege run -b billing-baseline.json         # in CI: fails if anything drifted
```

```
Baseline changes vs billing-baseline.json:
  ✗ customer exceeds free allowance › cus_a total: 44.00 → 47.00 (+3.00, +6.82%)
  ✗ usage crosses a graduated tier boundary › cus_a total: 127.00 → 145.00 (+18.00, +14.17%)
2 change(s) exceed the 0% tolerance. If intended, accept them with --update-baseline.
```

- `-t/--tolerance <percent>` allows small changes. A change away from zero always fails.
- `-u/--update-baseline` accepts the current results. Combined with `--only`, it updates only those scenarios and keeps the rest. Scenarios deleted from the config are removed from the baseline.
- New or removed scenarios and customers are reported but don't fail the run.
- The baseline file is sorted, stable JSON that doesn't include timings, so its git diffs are easy to review. JSON and JUnit reports include the comparison, with a separate `kirbege.baseline` suite in JUnit.

## GitHub Action

```yaml
- uses: Kirbege/action@v1
  with:
    config: billing-tests.yml
    baseline: billing-baseline.json
```

The action fails the check on failing scenarios or baseline drift, writes a job summary and annotations, and keeps one PR comment updated ("2 invoices changed, largest +14.17%"). See [packages/github-action](../packages/github-action/README.md).

For the daily revenue check no action is needed: a scheduled workflow runs `npx kirbege assure` (see
[Run it every day](https://kirbege.com/guides/run-it-every-day/)).

GitLab: [examples/gitlab-ci](../examples/gitlab-ci/README.md) runs the billing tests on every merge request (with `--faults flaky-network`, results as a JUnit report) and the daily `assure` job on a schedule.

The whole story, from lost usage to the test that prevents it: [examples/demo-company](../examples/demo-company/README.md) (`node examples/demo-company/demo.mjs`).

## Out-of-order delivery, backfills and corrections

`kirbege record --delay-requests 2=3600` (or `"delayRequests": {"2": 3600}` on `/__kirbege/reset`) delivers a
request an hour late, so later requests overtake it. An event with `cancels: <identifier>` is a correction
(Stripe's meter event adjustment, which the recorder also records): it removes the earlier event's usage if it
arrives within `cancelWindowHours` and before the invoice cutoff. On the Stripe profile a cancellation removing the
event was measured in test mode on 2026-12-09 ([stripe-verification.md](stripe-verification.md)); the 24-hour limit
itself is from Stripe's docs and has not been measured, because that needs an event a day old. [examples/backfill-and-corrections](../examples/backfill-and-corrections/billing-tests.yml)
covers the cases: which copy wins when delivery is reordered, gauges, the 35-day backfill limit, closed periods,
backfill re-runs inside and outside the dedupe window, and corrections that are on time, too late or after the
invoice closed.

## Import plans from Stripe

Instead of copying prices into the scenario file, import them:

```bash
npx kirbege import --from stripe --plan api=price_123 --base-price api=price_base   # or api=<lookup key>
```

It reads (GET only, test mode) each price, its meter and the optional flat base price, and writes the plans into
`billing-tests.yml`, creating it with a starter scenario if it does not exist. An existing file is edited in place:
comments, other plans and scenarios are kept, and so are settings a Stripe price cannot express (`rounding`,
`minimumCharge`, `maxBillableUnits`). A graduated price whose first tier is free is written as `includedUnits`.
Each plan gets its `stripe` link, so the drift check below works immediately. `--dry-run` prints the result
instead of writing it. Re-run it when a price change is intended, like updating a baseline.

The file is then left holding only what Stripe cannot know: what each customer should owe.

## Check for pricing drift

Plans in the scenario file are written by hand. If someone edits a price in the Stripe dashboard, every
scenario keeps passing against the old numbers. Link each plan to its Stripe price:

```yaml
plans:
  api:
    currency: usd
    includedUnits: 1000
    usage: { type: per_unit, unitPrice: "0.01" }
    stripe: { lookupKey: api_usage, basePrice: price_base }   # or { price: price_... }
```

`kirbege drift --from stripe billing-tests.yml` reads (GET only) those prices and the meter they bill from, and fails
when they disagree with the file:

- **Structure:** the price is metered, active and in the same currency. The meter is active, and its event name,
  aggregation and payload keys match what your app sends (the `eventsFile` `customerKey`/`valueKey`). The base
  fee matches `basePrice`.
- **Charges:** the usage charge is computed for the file's plan and for the Stripe price at 0, 1, a fraction, every
  tier boundary and its neighbours, and far above. Equivalent shapes agree (`includedUnits: 1000` equals a $0
  first tier up to 1,000); each quantity where they differ is listed.

```
✗ api → price_1Qx (meter mtr_1)
    ✗ usage charges differ at 4 of 11 quantities
        at 1001 units: file 0.01, Stripe 0.02
```

Exit code 1 on drift, so it can run in CI next to the scenarios. Recordings do not need to exist. `minimumCharge`
and `maxBillableUnits` are not part of a Stripe price and are listed as not checked. Both sides are priced by
Kirbege's engine, so this finds configuration drift, not differences in Stripe's own rounding.

It checks the test-mode catalog by default. To check the live catalog, use a restricted `rk_live_` key with read
access to Prices and Billing meters and pass `--allow-live-read`.

## Webhook failures: `kirbege stripe webhooks`

Stripe delivers each event at least once, in any order, and retries until it gets a 2xx. This command plays Stripe
against your endpoint in a test environment, signing events with the endpoint's test secret
(`STRIPE_WEBHOOK_SECRET`), and checks:
- signed events are accepted, quickly;
- forged signatures, tampered bodies and replayed old signatures are refused;
- event types the handler doesn't know are still acknowledged.

With two test-only endpoints of your app, a state URL (what the handler did, as JSON) and a reset URL, it also
checks that a duplicate delivery, a redelivery after a timeout, and an older subscription update arriving late
change nothing.

```bash
STRIPE_WEBHOOK_SECRET=whsec_... npx kirbege stripe webhooks --url http://localhost:4242/webhooks \
  --state-url http://localhost:4242/test/state --reset-url http://localhost:4242/test/reset
```

It is a side tool: it checks your webhook handler, not your usage reporting, so `kirbege --help` does not list
it. `kirbege stripe webhooks --help` shows its options.

Each failure comes with the fix. Only local and private addresses are accepted unless you pass
`--test-environment`, because signed events can trigger real side effects. [examples/webhook-handler](../examples/webhook-handler/app.mjs)
is a dependency-free handler that passes every check; `NAIVE=1` shows the mistakes it catches.

## Verify against Stripe test mode

`kirbege stripe probe` sends edge-case meter events to your Stripe **test-mode** account. It compares what Stripe records with this model and then cleans up. It reads `STRIPE_SECRET_KEY` and refuses live keys. A restricted `rk_test_` key is best. Results: [docs/stripe-verification.md](stripe-verification.md).

## Pricing semantics

Applied in this order:

1. `maxBillableUnits` caps usage. Units above the cap are reported as `unitsOverLimit` and not billed.
2. The `includedUnits` allowance is subtracted. **Tiers measure the billable units left after the allowance.** If you want tiers to count from total usage, use a `$0` first tier instead.
3. Usage price:
   - **graduated:** each tier prices only the units that fall inside it.
   - **volume:** the tier that contains the total prices *all* units. Bounds are inclusive.
   - Tier flat fees are charged only when billable units are greater than 0.
4. `baseFee` is added.
5. Each line is rounded to minor units separately (`half_up` by default, `half_even` optional).
6. `minimumCharge` adds a top-up line if the subtotal falls short.
7. `credits` are applied last. The total never goes below 0.

Money math uses an isolated `decimal.js` instance and never uses floats. Every invoice line includes `exactAmount` (before rounding).

## Not yet supported

- **Mid-cycle plan changes in scenario files.** `kirbege run` prices a scenario with one plan. Price changes are reconciled by `assure` (`priceChanges`, Stripe and Metronome), measured in a Stripe sandbox: each event is billed at the price in force at its timestamp, several changes in one period included, and tiers start again after a change ([stripe-verification.md](stripe-verification.md#billing-window-edges-2026-12-14)).
- **Prepaid credit and commitments from a provider, in scenario files.** A scenario takes a credit balance per customer (`credits`). `assure` checks invoices against balances you give (`--credits`) or that it reads from Stripe credit grants and Metronome contracts (see [Revenue assurance](revenue-assurance.md#several-meters-price-changes-and-discounts)).
- **Carrying tiers across meters or price periods:** each part is priced on its own, which is what Stripe does across a price change (measured 2026-12-14).
