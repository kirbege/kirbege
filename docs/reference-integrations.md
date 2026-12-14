# Testing against reference integrations

_Date: 2026-11-29._ Three public repositories were used as test sources, each for what it shows best:

| Repository | Used for | Suite |
|---|---|---|
| [vClusterLabs-Experiments/vbilling](https://github.com/vClusterLabs-Experiments/vbilling) (v0.3.3, Go) | Architecture and failure handling of a production Metronome pipeline | `examples/vbilling/` (12) |
| [Metronome-Industries/metronome-billing-tutorial](https://github.com/Metronome-Industries/metronome-billing-tutorial) (Python/Flask) | How a straightforward Metronome API integration is written | `examples/metronome-tutorial/` (9) |
| [Metronome-Industries/ai](https://github.com/Metronome-Industries/ai) (Metronome's agent skills) | Metronome's own rules and traps | `examples/metronome-rules/` (13) |

Unit tests: `packages/core/test/metronome-rules.test.ts` (21). CLI end-to-end runs of all three suites, plus five mutation tests showing each suite fails when the rule it covers is removed: `packages/cli/test/cli.test.ts`. CI runs the three suites through the GitHub Action.

Kirbege models what the provider records. It does not execute these repositories. The tutorial's transaction ID generator was the exception: its real `_next_tx_id()` code was run with a fixed clock, a reset state file, a failing save and a simulated race, and the IDs it produced are the ones in the suite.

## Bug fixed in Kirbege

| Finding | Effect | Source | Fix |
|---|---|---|---|
| The `metronome` profile kept Stripe's 5-minute future limit | Kirbege predicted that events 5 min to 24 h ahead would be rejected, which Metronome accepts. Scenarios under-predicted usage | [send-usage-events](https://docs.metronome.com/guides/events/send-usage-events): "Timestamps more than 24 hours in the future are rejected" | `maxFutureSkewMinutes: 1440` for `metronome` |

## Rules Kirbege could not express before (added)

| Rule | Why it matters | Setting |
|---|---|---|
| `/v1/ingest` validates every event before publishing any. One out-of-range event returns 400 for the whole request | A client that resends the same batch bills **nothing**, valid events included | `batchAtomic` (on for `metronome`), `event.batch` |
| `transaction_id` is 1-128 characters | An over-long ID fails its batch | `maxIdLength` (128 for `metronome`) |
| Streaming billable metrics do not backfill | Usage sent before Finance creates the billable metric is stored and never billed. A resend is deduplicated (VERIFY: per vBilling, only Metronome support can reflow it) | `metricActiveFrom` |

These are additive and opt-in, except that the `metronome` profile now turns on `batchAtomic` and `maxIdLength`. Stripe defaults are unchanged.

## Findings by repository

### Metronome billing tutorial

Its `_next_tx_id()` builds `nova-<tier>-<YYYYMMDD>-<last 5 alphanumerics of customer>-<seq4>` from a counter in a local JSON file. Metronome deduplicates `transaction_id` account-wide for 34 days, so each of these causes **silent under-billing**. The second request is dropped with a 200 OK:

| Case | Reproduced with the tutorial's own code | Billed vs. correct |
|---|---|---|
| State file deleted ("Delete to reset demo state") | Counter restarts at 0001 | $0.60 vs $1.70 |
| `_save_state()` fails (it logs a warning and continues) | 0002 issued twice | $0.06 vs $0.20 |
| Two concurrent requests or two app workers (no lock) | 0001 issued twice | $0.10 vs $0.90 |
| Two customers whose IDs end in the same 5 characters | Same ID for both | Second customer's 10 images billed to no one |
| Retry of a timed-out request without `transaction_id` in the body | A new sequence number | Billed twice |

A tutorial is allowed to be simple. The risk is that it is copied into production. The fix is an ID derived from the request itself, such as the full customer ID plus a request ID, with no local counter.

**Not testable in Kirbege:** the tutorial prices one event type by `image_type` (2c, 5c and 10c). Kirbege prices one meter per scenario, so each tier is a separate scenario. A mixed-tier invoice needs dimensional pricing (group keys). This is now the most visible capability gap; see below.

### vBilling

vBilling is the reference for doing this well. The suite confirms that its design holds under Metronome's rules:
- **Restart re-measures:** IDs exclude quantity, so the first measurement stands.
- **Corrections** use salted IDs.
- **After a 5xx,** a whole-batch retry bills once.
- **Outage backfill** is billed.
- **A 10-day ledger replay** bills nothing new on Metronome. The same replay to Stripe meters double-bills, which is why its `ReplayValidator` exists.
- **Holding usage until the billable metric exists** bills it.

Findings, informational, for its maintainers rather than defects in Kirbege:
1. **Reconciliation tolerance hides single lost windows.**
   - `GET /api/v1/reconcile` matches when `|diff| <= max(1e-6, 0.1% of expected)` (`internal/api/server.go`).
   - A day of per-minute windows is 1,440 events, so one lost or duplicated window (0.069%) still reports `"match": true`.
   - Kirbege's exact comparison catches it (unit test "one lost window is caught exactly").
2. **The 34d-1h age guard dead-letters usage Metronome would still accept,** up to one hour per series. It's conservative and recoverable, but it isn't free.
3. **The 23-hour hold release:**
   - Usage held for a missing billable metric is sent after 23 hours.
   - If the metric is created after that, the usage is never billed.
   - This is documented, and the scenario makes the cost explicit.
4. **Per-window rounding to 9 decimals drifts upward:**
   - One GPU-minute = 0.016666667, so a GPU-day = 24.00000048 GPU-hours.
   - The drift is sub-cent at realistic prices.
   - Metronome sums exactly what is sent.

**Not testable in Kirbege:**
- ingest-alias resolution at read time (moving an alias moves usage)
- tenants sharing one customer
- webhook signature and replay handling
- the dispatcher's batch bisection
- float64 conversion in `RecordedTotals`

These need a provider adapter or belong to vBilling's own test suite, which already has a schema-validated fake Metronome.

### Metronome AI skills

The rules in `skills/metronome-best-practices/references/events.md` are each covered by one scenario: the 24h future limit, batch atomicity and the resend-the-remainder fix, the 128-character IDs, no backfill, unmatched `event_type` being silently ignored, random UUIDs versus deterministic IDs, heartbeat IDs (`<node>_<floor(unix/60)>`), and string decimals.

**Not testable in Kirbege:**
- the bare JSON array request body
- 429 back-off
- contracts, credits and commits
- SQL billable metrics

The first two are client concerns; the last two need provider state.

## Effect on the follow-up list

Prioritized follow-up from `docs/coverage-audit.md`, updated:
1. **Metronome sandbox adapter and reconciliation.** Unchanged, and it now also covers four VERIFY items: a resend after no-backfill, the batch-atomicity scope (which validation errors fail a batch), the late-arrival grace, and the per-line rounding.
2. **Dimensional pricing (group keys) and several meters per invoice,** raised by the tutorial: its core pricing model cannot be expressed today.
3. **Ingest aliases,** raised by vBilling: usage keyed on an alias that no customer holds yet, and an alias moved between customers.
4. to 6. As before: plan changes mid-period, a customer-mapping fixture, a credit ledger.
