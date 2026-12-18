# Scenario coverage audit

_Date: 2026-11-29. Scope: the Kirbege codebase in this repository._

> **Update:** testing against three reference integrations (vBilling, Metronome's tutorial, and Metronome's agent skills) fixed the `metronome` profile's future limit (now 24h). It also added all-or-nothing batches, 128-character IDs and no backfill before a billable metric exists. It raised dimensional pricing to follow-up #2. See [reference-integrations.md](reference-integrations.md).

> **Status, 3 December 2026.** Much of the "Needs capability" below is now built and tested; this table supersedes it:
>
> | Area | Now |
> |---|---|
> | Provider clients, reconciliation of local vs provider state (invariants 10, 11) | Readers for seven providers; `assure` reconciles ledger, send log, provider counts and invoices. Stripe, Metronome and Lago checked against real accounts; `npm run test:live` re-checks their response shapes weekly in CI |
> | Multiple meters per customer and invoice (follow-up 2) | `dimension: { key: event_name }`, one plan per meter; Stripe meters and Metronome billable metrics per plan. Checked in a Metronome sandbox with two metrics |
> | Price changes mid-period (follow-up 3) | `priceChanges`, verified against Metronome's split invoice lines and Stripe's (test mode, 2026-12-05: the part before a change is billed when the change is made) |
> | Customer mapping (follow-up 4) | Customer map CSV, Stripe metadata, `kirbege customers`; unmapped customers are their own finding |
> | Discounts | Checked against agreed terms (`--customer-terms`), as potential. Credits, commitments and tax: amounts shown, not checked |
> | Unknowns from follow-up 1 | Metronome: duplicate keeps the first value, 34-day age limit, whole-batch refusal, late events counted but not billed, tiers graduated (docs/metronome-verification.md). Grace length still unchecked |
> | Property tests | `packages/core/test/invariants.test.ts`: 7 properties over 150 generated months. They found two bugs: a send log copied too early, or an empty one, produced confirmed "never sent" losses for usage the provider had billed |
> | Coverage | `npm run coverage`: 95% of lines, 81% of branches; CI fails below 94% / 80% |
> | Hub on real Postgres | `HUB_TEST_DATABASE_URL` runs the hub suite on Postgres 16 (a CI job); it found a driver difference (bigint as string) |
> | Scale | Ledger read in 1 MB chunks; without a send log, summed while reading: 5M rows in 20 s, 196 MB |
>
> **Since then (15 December 2026):** Stripe price changes and prorations of metered prices are compared, and prepaid credit is checked against balances you give or that are read from Stripe credit grants and Metronome contracts, each measured in test mode or a sandbox. Metronome commitments are checked when their term ends. The hub has browser tests (`npm run test:e2e`).
>
> Still open: Orb, OpenMeter, Polar, Chargebee and 3scale have never been run against a real account; Stripe prorations of prices that are not metered; tax.

## What the framework is (and isn't)

Kirbege is a **local, deterministic model** of how a billing provider meters and prices usage. It has:

- `processEvents`: event semantics
- `calculateInvoice`: pricing
- a YAML scenario runner
- regression baselines
- a CLI and a GitHub Action

It **has no** Metronome or Stripe client, webhook receiver, database, queue, outbox or worker, and it never calls a billing provider. Checklist items about an application's persistence, provider calls or webhook handling therefore have nothing in this codebase to test. They are marked **N/A** or **Needs capability** below, with the reason, rather than given artificial tests.

Test levels:

| Level | Where | What it exercises |
|---|---|---|
| Unit | `packages/pricing-engine/test`, `packages/core/test/meter*.test.ts` | Pricing and meter semantics in isolation |
| Integration | `packages/core/test/scenario.test.ts`, `baseline.test.ts` | Config parsing, scenario assertions, hints, baselines |
| End-to-end | `packages/cli/test`, `packages/github-action/test`, CI workflow | The CLI binary and the action running the shipped suites in `examples/` |

## Bugs found by the new tests (fixed)

| # | Finding | Financial impact | Fix |
|---|---|---|---|
| 1 | `Date.parse` rolls impossible dates forward: `2026-02-29` became March 1 and `2026-02-30` became March 2 | Corrupt timestamps were billed into the **wrong period** instead of rejected | `parseTimestamp` validates calendar fields, hours, minutes, seconds and offsets |
| 2 | `amountMinor`/`totalMinor` above 2^53 minor units silently lost cents | Silent imprecision (above about $90T) | `PricingError` instead of a wrong number |
| 3 | The 34-day dedupe window was exclusive while the 34-day age limit was inclusive | A replay at exactly 34 days was counted twice under Metronome rules | Dedupe window made inclusive. Neither provider documents the boundary; inclusive cannot double-bill |
| 4 | `expect.customers` ignored customers it didn't list | Usage attributed to the wrong customer could pass | Unlisted customers with usage now fail the scenario |

## Coverage matrix

Status key:
- **Covered:** already tested.
- **Added:** new in this change.
- **Strengthened:** existed but had weak assertions.
- **N/A:** not part of this architecture.
- **Needs capability:** applies, but requires new infrastructure.

### Usage ingestion and metering

| Scenario | Status | Where |
|---|---|---|
| Duplicate events | Covered → **Strengthened** (`eventStatus` proves *which* event was dropped) | meter.test, edge-cases |
| Duplicate event ID with a different transport ID | **Added** | meter-edge "different transport/event ID" |
| Missing customer or meter mapping | Partial. A wrong `eventName` is rejected; misattribution is now caught by strict `expect.customers`. A *mapping table* lives in the application | **Needs capability** (see gaps) |
| Invalid events and quantities | Covered | meter.test |
| Zero, negative, fractional, extremely large usage | **Added** (zero, exact fractional sums, 30-digit quantities, safe-range guard) | meter-edge, reference.test |
| Out-of-order usage | Covered (arrival-order processing, `last` aggregation) | meter.test |
| Late-arriving usage | Covered → **Strengthened** (inclusive cutoff to the millisecond, backdating) | meter-edge, edge-cases |
| Invalid timestamps | **Added** (impossible dates, 24:00, :60, +15:00, missing zone) | meter-edge |
| High-volume ingestion | **Added**: 200k events checked against an independent tally | meter-edge |
| Multiple meters for one customer | **Needs capability**: one meter per scenario | Gaps |
| Concurrent identical events | **Added** (same arrival instant, both input orders) | meter-edge, edge-cases |

### Idempotency and duplicate billing

| Scenario | Status | Notes |
|---|---|---|
| Retry after timeout, response lost after acceptance | **Added** at the provider-semantics level: the same key arriving 30s later is dropped | Distinguishing *failed* from *ambiguous* client-side needs a provider client |
| Crash after acceptance, then recovery replay | **Added**: Stripe's 24h window double-bills at 25h; Metronome's 34d does not; a replay at any delay never double-bills under Metronome | meter-edge loop to 40 days |
| Duplicate API submissions, historical replay | **Added** (above, plus `dedupeWindowHours: null` ledger) | |
| Same idempotency key, different payload | **Added**: the first accepted payload wins | Stripe returns an error and Metronome ignores the repeat; both leave the first in place |
| Duplicate webhook delivery | **N/A**: no webhook processing | |
| Invoice creation response lost or retried | **N/A**: Kirbege creates no invoices | |

### Aggregation and pricing

| Scenario | Status | Notes |
|---|---|---|
| Graduated, volume, package, allowances, minimums, caps, base fee, credits | Covered → **Strengthened**: an independent BigInt reference oracle compared on 3,000 seeded random plans, biased to edges | Mutation-checked: two planted bugs were caught |
| Tier edges (exactly at, ±1) | **Added** | reference.test, edge-cases |
| Fractional usage and rounding (half-up and half-even) | **Added** | |
| Per-line versus whole-invoice rounding | **Added** as a *VERIFY* scenario: two $0.005 lines bill $0.02 | Provider behavior unverified |
| Currency precision (0, 2 and 3 decimals) | **Added** | |
| Billing factor conversion | Covered by `package` (divide and round). Arbitrary unit conversion is not supported | |
| Price change mid-period, historical rerating | **Needs capability**: one plan per scenario. Rerating is approximated by baselines | Gaps |

### Billing periods and timestamps

| Scenario | Status |
|---|---|
| Exact start and end, ±1 ms | **Added** |
| UTC versus offsets (−05:00, +05:30) | **Added** |
| DST spring-forward gap and the repeated fall-back hour | **Added** |
| Leap year; non-existent Feb 29 | **Added** |
| Late, backdated, arriving after closure | Covered → **Strengthened** |
| Monthly renewal, period rollover during processing | Covered implicitly (each period is evaluated independently; identifiers are global across periods: meter.test) |
| Mid-cycle subscription changes | **Needs capability** |

### Customer, subscription and product sync; invoices; webhooks; distributed failures

These require an application with provider state, which Kirbege does not have:
- customer and subscription provisioning, upgrades, pause, multiple subscriptions
- the invoice and payment lifecycle, credit notes, refunds, tax
- all webhook scenarios
- database, queue and outbox boundaries, worker crashes, database restoration, rate limits, partial batch acceptance

**Status: N/A** for today's code. Per the product direction, Kirbege tests the *billing semantics* a team intends. These scenarios become testable when a provider adapter exists; see the follow-up work below.

### Credits, corrections and account isolation

| Scenario | Status |
|---|---|
| Multiple customers on one meter | Covered → **Strengthened** (noisy neighbor cannot change another's usage) |
| Customer ID collisions | **Added**: account-wide identifier collision drops the second customer's usage (PITFALL scenario, explicit hint). Customer IDs are case-sensitive |
| Negative usage corrections | Covered (`allowNegative`) |
| Credits applied | Covered (single balance per scenario) |
| Duplicate credits, adjustments after closure, credit notes | **N/A**: no credit ledger |
| Test/production isolation | **N/A** today (no provider access). Required for the Phase 2 adapter |

### Reconciliation

| Detects | Status |
|---|---|
| Usage counted more than once; incorrect totals or rated amounts; incorrect attribution; incorrect pricing | Covered by scenario assertions + `eventStatus` + strict customers + baselines |
| Billed usage traceable to its events | **Added**: a randomized invariant (billed usage = sum of counted events, per customer) |
| Usage never reaching the provider; missing or duplicate invoices; stuck operations; local versus provider state | **Needs capability**: provider client |

## Critical invariants

| # | Invariant | Status |
|---|---|---|
| 1 | No duplicate billable usage | Tested at the provider-semantics level (concurrency, retries, replays, both profiles) |
| 2 | No wrong-customer attribution | Tested: strict `expect.customers`, cross-customer collisions, case-sensitive IDs |
| 3 | Intended pricing configuration | Tested against an independent oracle |
| 4 | Consistent period boundaries | Tested: instants, offsets, DST, leap years, ±1 ms |
| 5 | Retries create no duplicate financial ops | Usage: tested. Invoices and payments: N/A |
| 6 | Crash after acceptance recoverable | Tested as replay semantics; recovery logic is the application's |
| 7 | Idempotent webhooks | N/A |
| 8 | Financial records traceable to usage | Tested (traceability invariant; `exactAmount` on every line) |
| 9 | Corrections don't corrupt history | Partial: negative corrections only |
| 10 | Local state reconciles with provider | Needs capability |
| 11 | Failed versus ambiguous distinguishable | Needs capability (client-side) |
| 12 | Customer isolation | Tested |

## Prioritized follow-up (by financial risk)

1. **Provider adapter for the Metronome sandbox, plus reconciliation.** Send a scenario's events, read back usage and draft invoices, and compare with the local expectation. It turns invariants 10 and 11 from "needs capability" into tests. It also covers four unknowns:
   - whether rounding is per line
   - whether the dedupe boundary is inclusive
   - the late-event grace period
   - what happens to a repeated key with a different payload
2. **Multiple meters per customer and per invoice.** Common in real Metronome contracts (requests plus tokens plus storage). Needs a scenario-format extension: plans with several usage components keyed by event name.
3. **Price changes and plan changes mid-period.** Needs time-versioned plans, verified against Metronome contract semantics before modeling.
4. **A customer-mapping fixture.** Optionally declare known customers so events for unmapped customers are flagged, with each provider's own behavior: Metronome keeps unmatched events; Stripe rejects them asynchronously.
5. **Credit ledger and corrections after closure**, once the adapter shows real provider behavior.
