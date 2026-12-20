# Reference workloads: reconciliation tested against an independent oracle

This suite checks whether Kirbege finds known billing defects in usage that comes from open-source applications.
It generates repeatable usage for three workloads (PostHog, Trigger.dev and QuestDB) and bills that usage through a
simulated pipeline and a simulated Stripe test-mode account. It injects one defect at a time, runs
`kirbege assure`, and scores the findings against a billing oracle that shares no code with Kirbege.

> **Everything here is synthetic.** The customers, usage, prices and amounts are invented. The "leakage" figures
> measure defects the suite injected on purpose. They are not losses of any real business, and must not be quoted as
> evidence of what Kirbege finds in production.

## Running it

You need Node 22+ and `npm ci`. The Docker run also needs Docker with Compose v2.

```sh
npm test                                  # includes this suite, with an in-memory QuestDB stand-in (~15 s)
npm run test:reference                    # the same suite with a real QuestDB 9.2.2 container (~25 s)
npm run test:reference -- --keep          # leave QuestDB running afterwards; prints the command that removes it
npm run test:reference -- --update        # rewrite expected-outcomes.json from this run (on purpose only)
```

**Startup** (`integration/reference/run.mjs`) works like this:
1. Picks a free port.
2. Starts `integration/reference/compose.yaml` under its own project name (`bc-ref-<random>`), so it never touches
   the root `compose.yaml` stack or another run.
3. Waits for QuestDB to answer.
4. Runs `vitest -c integration/reference/vitest.config.ts` with `REF_QUESTDB_URL` set.

**Teardown**: `docker compose down -v --remove-orphans` runs after a pass, a failure, an error or Ctrl-C. QuestDB keeps
its data on tmpfs, so nothing remains on disk. With `--keep`, the runner prints the exact `down -v` command to run
later.

**Output**: `reports/reference/reference-report.md` and `.json` (ignored by git). `reports/reference/runs/<scenario>/`
holds every input Kirbege was given: the ledger per meter, the send log, the customer map, the credits and the
config, plus each report. You can re-run any of them by hand with `kirbege assure`.

**Isolation**:
- Production configuration is not read: no `.env` file and no real key.
- The Stripe key is a fixed test-mode placeholder (`sk_test_…`), accepted only by the local stub.
- QuestDB is published on `127.0.0.1` only, with telemetry turned off; `test/compose.test.ts` checks both.
- The emulators and the Stripe stub listen on `127.0.0.1` on ephemeral ports.
- Nothing contacts PostHog, Trigger.dev, QuestDB or Stripe on the internet.

An example report from the Docker run is in [reference-reports/](reference-reports/reference-report.md).

## What runs for real, and what is emulated

| Part | In this suite | Why |
|---|---|---|
| **QuestDB** | The real `questdb/questdb:9.2.2` container, pinned by digest. The workload is written over ILP/HTTP (`/write`) and read back with SQL (`/exp`). Without Docker, an in-memory stand-in answers the same requests. | It is one container. |
| **PostHog** | An emulator of the HogQL query API (`POST /api/projects/:id/query`) holding the generated events. It answers only the query the adapter sends. | A self-hosted PostHog needs ClickHouse, Kafka, Redis, Postgres, object storage and several app services. That is too heavy and slow for a test run from a clean checkout. |
| **Trigger.dev** | An emulator of `GET /api/v1/runs` (cursor pagination, `createdAt` filters) holding the generated runs. | Self-hosting needs the webapp, a supervisor, Postgres, Redis, Electric, a registry and ClickHouse. |
| **Stripe** | A simulated test-mode account (`livemode: false` objects) served by a **read-only** local stub. Kirbege reads it through its own Stripe client. | See below: the safety rules forbid creating invoices at a provider, test mode included. |
| **Kirbege** | The real `kirbege assure` command (`packages/cli`, run in-process), with its real Stripe client, ledger reader, recording parser and reconciliation engine. | Nothing is bypassed. `STRIPE_API_URL` points its Stripe client at the stub, over a real socket. |

**What this shows and what it doesn't.** The suite shows that Kirbege's reconciliation finds these defects in
usage shaped like these applications' data, read the way the adapters read it. It does **not** show that Kirbege
supports PostHog Cloud, Trigger.dev Cloud, QuestDB Enterprise or any other commercial product. The PostHog and
Trigger.dev adapters have not been run against a real instance; they follow the public API documentation. Every
report states which source was an emulator.

### Why Stripe is simulated, not seeded in test mode

The brief asked for Stripe test-mode customers, subscriptions and invoices. Creating them needs `POST` requests that
create and finalize invoices. [DEVELOPMENT_SAFETY_RULES.md](../legal/DEVELOPMENT_SAFETY_RULES.md) rules 1–3 forbid
that at any billing provider, test mode included, without the owner's written approval and a review. The rules are
enforced by `packages/core/test/safety-rules.test.ts`. So the simulated provider (`src/stripe-sim.ts`) builds the same
objects in Stripe's API shapes:
- customers and metered prices (per unit, graduated and volume tiers, in cents)
- meters and subscriptions
- invoices with `pricing.price_details.price`, `quantity_decimal`, subscription parents and pretax credit amounts
- meter event summaries

It also applies Stripe's documented meter rules: account-wide identifier deduplication, the 35-day and 5-minute
limits, and finalization one hour after the period, with late usage counted in summaries but billed on no invoice.
The stub answers `GET` only, refuses anything else with 405, and the suite asserts no other method arrived.

**One assumption is not verified:** that identifiers are unique across all of an account's meters. Stripe's
account-wide deduplication was verified across customers of one meter (`docs/stripe-verification.md`), not across
two meters. The `shared_identifier` fault and Kirbege's `stripe` profile (`identifiersAcrossMeters`) both assume
it. A `stripe probe` case that sends one identifier to two meters would settle it.

**The send log.** The pipeline's send log is in `kirbege record` format. By default each line carries Stripe's
answer (`outcome` and `status`), as the recorder writes it: 400 for a repeated identifier and for an event outside
the age limits, as `docs/stripe-verification.md` recorded. Scenarios marked `requests_only` leave the answers out, as a
pipeline's own log might. Kirbege then predicts what Stripe did with each event from its meter model.

A seeder that writes to a real test-mode account could plug in where `simulateStripe` sits. It would be a new
write-capable file under rule 3 and needs that approval first.

## Architecture

```
            seed
             │
        workloads.ts ──── native records ───▶ QuestDB (container) / PostHog, Trigger.dev (API emulators)
             │                                              │
             │                                     adapters.ts (HogQL, /api/v1/runs, SQL /exp)
             │                                              │  ledger CSV per meter
             ├── bus copy A ─▶ pipeline.ts (+ faults) ──────┼─▶ send log (kirbege record format) ─┐
             │                     │ meter events            │                                       │
             │                     ▼                         ▼                                       ▼
             │                stripe-sim.ts (+ invoice faults) ─▶ read-only Stripe stub ─GET─▶ kirbege assure
             │                                                                                       │
             └── bus copy B ─▶ oracle/ (expected charges) ─▶ expectations.ts (expected defects)        │
                                                                    │                                │
                                                                assess.ts ◀──────── findings ───────┘
                                                                    │
                                                              report.ts → reference-report.md / .json
```

**Independent copies.** Each consumer reads its own copy of the usage:
- The applications hold the native records. Kirbege reads them back over each app's API.
- The billing pipeline reads bus copy A.
- The oracle reads bus copy B.

Every hand-off is serialized (JSON, CSV or HTTP), so no consumer shares an object with another. Faults change only the
billing side. The applications' records, and so Kirbege's ledger, are the same in every scenario.

**Independent oracle.** `src/oracle/` holds:
- its own exact rational arithmetic on BigInt (`rational.ts`), where Kirbege uses decimal.js
- its own pricing (`pricing.ts`)
- the billing contract's rules (`oracle.ts`)

`test/independence.test.ts` fails if the oracle or anything that produces expectations brings in `@kirbege/*`,
`decimal.js` or a file outside that set, by an import, a re-export, `import()` or `require()`; it reads each file's
syntax tree, so quotes and line breaks make no difference, and a module named only when the code runs fails too. The
oracle's prices are checked against amounts worked out by hand (`test/oracle.test.ts`). The contract itself
(`src/contract.ts`) is data: the oracle prices it, the simulated provider builds its prices from it, and the Kirbege
config is rendered from it, just as a user writes a plan from their price sheet.

**What that independence covers.** The simulated provider bills with the oracle's own pricing (`stripe-sim.ts`
imports `oracle/pricing.ts`). So the suite sets Kirbege against a second, separately written calculation of the
same contract, and says nothing about how Stripe itself rounds or prices: that is measured against Stripe in test
mode ([stripe-verification.md](../stripe-verification.md)), and listed there where it is not.

### The usage event

Every generator emits `UsageEvent` (`src/model.ts`), and each field is required:

| Field | Meaning |
|---|---|
| `eventId` | Unique per emission (`evt_ph_…`, `evt_tr_…`, `evt_qd_…`). A retried publish gets a new one. |
| `customerId` | The application's account ID (`acct_…`); the pipeline maps it to a Stripe customer. |
| `eventType` | The meter: `posthog_events`, `posthog_api_requests`, `trigger_task_runs`, `trigger_compute_seconds`, `questdb_rows_ingested`, `questdb_storage_gb_hours`. |
| `quantity` | A decimal string, never a float. |
| `timestamp` | When the usage happened. |
| `receivedAt` | When the usage bus received it. Late usage arrives after the period ends. |
| `sourceApp` | `posthog`, `triggerdev` or `questdb`. |
| `idempotencyKey` | Stable across retries. It is the identifier sent to the provider and the ledger's `id`. |
| `billable` | False for internal traffic and failed task runs. |

### Workloads (`src/workloads.ts`)

There are six synthetic customers, and November 2026 is the billing period. With the default seed (`20261201`) the
suite generates 8,120 usage emissions and 88,010 QuestDB rows.

| Usage kind | Application record | Meter | Price |
|---|---|---|---|
| Event ingestion | PostHog captured event (uuid, `$groups`, 3% internal = non-billable; 1% stored twice) | `posthog_events` | per event, 1¢ |
| API requests | PostHog `api_request` event | `posthog_api_requests` | graduated: 100 free, then 2¢ to 500, then 1¢ |
| Background tasks | Trigger.dev run (~9% `FAILED`/`CRASHED`; only `COMPLETED` is billable) | `trigger_task_runs` | volume: 10¢ to 100, 8¢ to 250, then 5¢ |
| Compute duration | The run's `durationMs`, as seconds with 3 decimals | `trigger_compute_seconds` | per unit, $0.0004/s |
| Database ingestion | An ILP batch into `tenant_metrics`, logged in `ingest_log` | `questdb_rows_ingested` | graduated: $0.001 to 10,000 rows, then $0.0005 |
| Storage | A 6-hourly snapshot in `storage_snapshots` (GB × hours, exact) | `questdb_storage_gb_hours` | per unit, $0.002 |

The edge cases built into every workload are:
- 2% of emissions retried with the same idempotency key
- usage at the end of the period that arrives within the provider's one-hour grace
- usage of the next period
- non-billable usage
- prepaid credit for two customers

The fault-free control must come out with no findings, despite all of these.

## Faults and what counts as detected

`src/faults.ts` defines one deterministic fault per kind. A seeded generator picks the events a fault touches.
Faults sit on different customers and meters, so `combined` injects them all at once. `combined_requests_only`
injects them all again with a send log of requests only, and `clean_requests_only` is its control.

| Fault | Where | Expected finding (category, acceptable confidence) |
|---|---|---|
| `missing_events` | pipeline never sends 12 API requests | `missing_usage`, confirmed |
| `duplicate_events` | pipeline resends 8 events under a new identifier | `duplicate_usage`, confirmed or potential (it is matched on customer, quantity and time) |
| `wrong_customer` | 5 ingest batches sent with another customer's Stripe ID | `customer_attribution` for both customers, confirmed |
| `wrong_price` | invoice prices compute at a stale $0.0005 | `pricing`, confirmed |
| `wrong_quantity` | 3 runs' compute sent in milliseconds as seconds (×1000) | `quantity_mismatch`, confirmed |
| `missing_credit` | invoice ignores the customer's $1.50 prepaid credit | `pricing`, confirmed or potential |
| `late_events` | 6 task runs sent after the invoice closed | `delayed_usage`, confirmed |
| `unexpected_charge` | a one-off $25.00 "Priority support" line on an invoice | `unexpected_charge`, investigate (it may have been agreed) |
| `failed_job_billed` | 5 failed runs billed as task runs | `non_billable_usage`, confirmed (the ledger holds each run with `billable=false`) |
| `too_old_backfill` | after an outage, 4 storage snapshots from 1 November are replayed on 7 December, past Stripe's 35-day limit, and rejected | `missing_usage` or `delayed_usage`, confirmed |
| `clock_skew` | the pipeline host's clock runs 10 minutes fast: 6 ingest batches are dated ahead of Stripe's 5-minute limit and rejected | `missing_usage`, confirmed or potential (this customer has prepaid credit, and the run on this meter is not given the balance) |
| `shared_identifier` | 4 runs' compute seconds go out under the run event's identifier (a copy-paste bug); Stripe keeps one event per identifier, so the compute usage is dropped | `missing_usage`, confirmed |
| `wrong_tier_mode` | the task-run price is set up as graduated where the contract says volume | `pricing`, confirmed |

For each injected fault, `assess.ts` checks five things:

| Check | Passes when |
|---|---|
| **Detected** | A finding on the right meter has an expected category, is for an affected customer and names what the fault touched: one of its usage keys, or the invoice. |
| **Customer** | Every customer with a non-zero expected impact has such a finding. |
| **Amount** | Per customer, the findings' impacts add up to the oracle's figure to the minor unit, however many findings there are. (Until 19 December 2026 a cent was allowed for each finding, on the reasoning that each is rounded on its own. Measured that day, none of the 42 amounts in the suite used it: every one was exact.) The oracle's figure is what should have been billed minus what was billed: the oracle prices the correct usage and the faulted usage itself. |
| **Confidence** | Every matching finding has an acceptable confidence. |
| **Evidence** | Every matching finding has evidence, and the evidence names the touched events or invoice. |

Any finding no injected fault explains is a **false positive**, in every scenario, the control included.

**The tests** (`test/reference.test.ts`) assert these hard rules for every scenario:
- no false positives
- every detection has the right customer, amount and evidence
- the control is billed exactly what the oracle expects
- every fault really changed the billing
- the combined run detects what the single runs detect
- nothing but `GET` reached the provider

What each fault is detected as (category, confidence, pass or fail per check) is pinned in
`integration/reference/expected-outcomes.json`. A change in Kirbege's detection, better or worse, fails the
suite until the baseline is regenerated on purpose with `--update` and reviewed in the merge request.

## Report

`reference-report.md` and `.json` give, per scenario:

| Metric | Definition |
|---|---|
| Events generated | Usage emissions, retries included. |
| Processed | Billable usage in the period billed exactly once, to the right customer, with the right quantity, on the period's invoice. |
| Never sent | Billable usage the pipeline never sent. |
| Rejected or dropped | Billable usage sent, but rejected by the provider (age or future limits) or dropped under another event's identifier. |
| Late, not billed | Billable usage the provider received after the invoice closed. |
| Misattributed / Wrong quantity | Received with another customer, or with another quantity. |
| Duplicates suppressed | Retried emissions the provider deduplicated, which is correct handling. |
| Duplicates or extra billed | Events the provider counted that are not billable usage: resends under new identifiers, failed runs. |
| Incorrect amounts | Invoice lines (usage, credit, extra charges) whose amount differs from the oracle's. |
| Simulated leakage / Over-billed | Over all invoices, the sum of expected minus invoiced where positive, and where negative. |
| Detection rate | Detected faults divided by injected faults, over the single-fault scenarios. |
| False positives | Findings no injected fault explains. |
| Runtime | Wall time of `kirbege assure` for all six meters. |

The report also lists Kirbege's own totals by confidence, and the oracle's counts: duplicates suppressed,
non-billable usage, usage outside the period, and late arrivals within the grace.

## Current results (seed 20261201)

From [the example report](reference-reports/reference-report.md):
- **13 of 13** fault kinds detected, all 13 with the right customer, amount, confidence and evidence, with Stripe's
  answers in the send log and without them (`combined_requests_only`).
- **0** false positives across all 17 scenarios.
- **0** writes to the provider.
- About 1 s of reconciliation per scenario for all six meters.

Notes on the results:

1. **`unexpected_charge` is flagged to investigate, not counted as exposure.** The Stripe invoice line's parent
   (`invoice_item_details`, or `type: invoiceitem` on older API versions) marks it as a one-off charge; OpenMeter's
   `managedBy: manual` does the same. A one-off charge on an invoice that bills the plan's usage becomes an
   `unexpected_charge` finding with its size. Nothing in the inputs says whether the customer agreed to it, so it is
   never confirmed.
2. **`failed_job_billed` is confirmed.** The ledger holds each failed run with `billable=false`, and the provider
   counted it, so the engine reports `non_billable_usage` ("billed, but your records mark it as not billable"), not
   usage missing from the ledger.
3. **A finding seen by several meter runs is counted once.** The one-off charge sits on an invoice that bills two
   PostHog meters, so both meters' runs report it, under the same finding ID. The hub keeps one finding per ID, and
   the assessment and report count each ID once (`distinctFindings` in `src/assess.ts`).
4. **`delayed_usage` is confirmed** because the provider's meter total includes the late events while the finalized
   invoice does not. Without provider totals it would stay potential.

5. **A shared identifier across meters is found from the send log alone.** With Stripe's 400 in the log, the
   refusal is evidence. Without it, the `stripe` profile's `identifiersAcrossMeters` lets the compute meter's run
   see that the task-run meter's event took the identifier first. Before that setting, the run reported each dropped
   compute event as "billed but not in the ledger", and the lost seconds as an unexplained shortfall.
6. **Too old is filed as `delayed_usage` when it is predicted** (send log without answers), and as `missing_usage`
   when Stripe's 400 is in the log. Both count the money as confirmed.
7. **`clock_skew` is potential.** The customer it hits has prepaid credit that paid for part of their invoices, and the
   run on this meter is not given the balance. Credit may have been left for the lost usage, so it is not confirmed as
   money lost ([what a confirmed finding needs](../revenue-assurance.md#what-a-confirmed-finding-needs)).

Before these were fixed (the first baseline), the suite detected 8 of 9: the one-off charge was not detected and the
failed runs were reported as `not_in_ledger` to investigate.

## OpenMeter (evaluated, not built)

OpenMeter would take the place of Stripe's meter as layer 3, "what the provider counted", and, with OpenMeter
Billing, of its invoices. Kirbege already has a read-only adapter (`packages/providers/src/openmeter.ts`):
- `GET /api/v1/meters/{meter}/query` per subject, in whole UTC days
- invoices from `/api/v1/billing/invoices`

It also has a modelled `openmeter` meter profile (`packages/core/src/providers-matrix.ts`):
- 24-hour dedupe, which is off by default when self-hosted
- no age limit
- invoices snapshotted after a one-hour collection period

Its client takes a base URL (`OPENMETER_URL`), as Stripe's does (`STRIPE_API_URL`), so a stub or a real instance can
be read the same way.

**Recommendation.** Add it as a second provider variant of this suite: the pipeline sends to an OpenMeter-shaped
stub, `simulateOpenMeter` applies OpenMeter's rules, and the runs use `--usage-from openmeter --invoices-from
openmeter`. The scenarios, oracle and assessment are reused unchanged. Running a real OpenMeter (Kafka, ClickHouse,
Postgres, Redis and its services) is possible behind a compose profile, but has the same weight problem as PostHog.
Do it only if a customer needs it verified against a live instance.

Two OpenMeter behaviours are worth their own scenarios:
- Self-hosted deduplication is off by default, so a retried emission is billed twice. The oracle's correct answer
  differs from what the provider does.
- An invoice's quantities are frozen when it is created, so late usage is counted but never invoiced.

## Pointing the adapters at a real PostHog or Trigger.dev

`exportPostHog(endpoint, projectId)` and `exportTrigger(endpoint)` take a base URL and a key (a PostHog personal API
key with query read access; a Trigger.dev secret key). The suite does not do this: to make the scenarios
meaningful, the workload would first have to be written into those instances:
- PostHog: `/batch` capture
- Trigger.dev: deployed tasks triggered with tags

That is not built. Treat these adapters as untested against live services until it is.

## Files

| Path | What |
|---|---|
| `integration/reference/compose.yaml`, `run.mjs` | the QuestDB stack, and its start, run and teardown |
| `src/model.ts`, `src/contract.ts`, `src/prng.ts` | the usage event, customers, period, meters and prices; the seeded generator |
| `src/workloads.ts` | the three workloads |
| `src/load.ts`, `src/adapters.ts` | loading QuestDB over ILP; the three source adapters (ledger exports) |
| `src/servers.ts` | the read-only Stripe stub, the PostHog and Trigger.dev emulators, the QuestDB stand-in |
| `src/pipeline.ts`, `src/stripe-sim.ts`, `src/faults.ts` | the billing pipeline, the simulated Stripe account, the fault catalog |
| `src/oracle/` | the independent billing oracle |
| `src/expectations.ts`, `src/assess.ts`, `src/report.ts` | expected defects, scoring, the report |
| `src/harness.ts`, `src/suite.ts`, `src/kirbege-run.ts` | wiring, and the `kirbege assure` runs |
| `test/` | oracle checks, the independence check, the compose check, the end-to-end suite |
| `expected-outcomes.json` | the pinned detection outcomes |

**To add a fault:** add a case to `Fault`, give it an entry in `FAULTS`, implement it in `pipeline.ts` (usage) or
`stripe-sim.ts` (invoice), and give `expectations.ts` its expected categories and its impact computed by the oracle.
Then run `--update` and review the new baseline entry.

**To add a workload:** emit `UsageEvent`s from `workloads.ts`, add the meter to `contract.ts`, and read it back in
`adapters.ts`.
