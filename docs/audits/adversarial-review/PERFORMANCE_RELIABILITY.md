# Audit 8: Performance and reliability

Measurements: `harness/performance.test.ts`, Fedora, Node 22.22, PGlite and Postgres 16 (podman, `postgres:16-alpine`).

## Measurements

| Workload | Result |
|---|---|
| Engine: 100,000 ledger events, 2,000 customers, send log with 1% dropped | ✓ model 0.44 s, reconcile 1.4 s, +300 MB heap, 1,000 findings (exact) |
| Engine: **500,000** ledger events, same shape | ✗ **crash: `RangeError: Maximum call stack size exceeded`** at `engine/events.ts:96` |
| Hub: ingest 20,000 new findings (9.8 MB) | ✓ 2.5 s (PGlite), 3.5 s (Postgres 16) |
| Hub: ingest the same 20,000 findings again (an ordinary daily re-run) | ✗ **392 s (PGlite), 28 s (Postgres 16)**, inside one transaction holding the organization's upload lock |
| Hub: findings page with 20,000 findings | ✓ 0.17-0.29 s |
| Hub: report of 20,000 findings with 200-character evidence | ✗ 13.2 MB → 413 (ING-09) |

## Confirmed reliability defects

### REL-01: The engine crashes on a few hundred thousand events per period

- **Severity:** High · **Priority:** P1 · **Confidence:** Confirmed (reproduced, stack trace)
- **Files:** `packages/core/src/engine/events.ts:96` (`Math.max(3_600_000, ...arrivals.map(…))`) and `:102`
  (`Math.max(...logTimes)`)
- **Explanation:** Spreading an array into function arguments is limited by the JavaScript stack: 100,000
  events passed and 500,000 failed on this machine (the exact limit depends on V8 and stack size). Any `assure --recording` run with more events than that in one period throws. Usage-based
  SaaS in the stated market ($5-150M ARR, AI/API first) routinely has millions of events per month.
- **Impact:** Event-level reconciliation, the product's most precise mode, cannot run for its target customers; the
  CLI exits with an internal error. (Totals-only "compact" mode is unaffected.)
- **Remediation:** Replace both spreads with a loop or `reduce`. Add a benchmark at 1M and 5M events to CI. Also review
  memory: about 3 KB per ledger event at 100k (300 MB), so 5M events would need ~15 GB; stream or columnarise the
  ledger.
- **Regression test:** `harness/performance.test.ts` 500k case; a unit test with 200k arrivals.

### REL-02: Re-uploading a large report takes tens of seconds to minutes under an organization-wide lock

- **Severity:** Medium · **Priority:** P2 · **Confidence:** Confirmed (measured; statement identified)
- **Files:** `apps/hub/src/reports.ts:303-314` (chunked `update discrepancies d … from jsonb_to_recordset(…)`), lock at
  `:204`
- **Evidence:** with `log_min_duration_statement=500` on Postgres 16, each 1,000-row chunk of that update took
  ~12.7 s in one run; the whole ingest 28 s. First-time inserts of the same rows take 3.5 s.
- **Impact:** Every upload for the organization (all projects) waits behind it; the CLI's upload can time out; a
  hosted scan and a CI upload collide. Through the managed Postgres pool (`max: 10`), several such uploads starve
  the web UI.
- **Likely cause (to confirm with `EXPLAIN ANALYZE`):** the planner estimates 100 rows for `jsonb_to_recordset` and
  chooses a poor join; also every row's `evidence` jsonb is rewritten even when unchanged.
- **Remediation:** Load the chunk into a temp table (`create temp table … on commit drop`, `analyze`), update with a
  join on the primary key, and skip rows whose content hash is unchanged; lock per project, not per organization.

### REL-03: OAuth token exchange inside a DB transaction without timeout

See STR-01 (connection-pool exhaustion and permanent loss of the Stripe connection on a crash between exchange and
commit). **Medium, P2.**

### REL-04: Scheduled scans run one after another in one loop

- **Severity:** Low · **Priority:** P2 · **Files:** `apps/hub/src/hosted-scan.ts:201-214`
- All due projects are claimed at once (`last_scan_at = now`) and scanned serially. One slow account (a year of
  invoices, Stripe 429s with 30 s waits) delays every other customer's scan; a crash mid-loop skips the remaining
  projects until their next interval, and their `last_scan_at` already says they ran. Claim one project at a time,
  run with bounded concurrency, and record "started" separately from "finished".

### REL-05: Retries without jitter; network errors not retried

- **Severity:** Low · **Priority:** P3 · **Files:** `packages/core/src/retry.ts:16-22`
- Exponential backoff without jitter synchronises many clients after a shared 429; thrown fetch errors (DNS, reset)
  fail the whole run on the first occurrence. Add full jitter and retry idempotent GETs on network errors.

### REL-06: Upload size cap below realistic first-run reports

See ING-09. **Low, P2.**

## Reviewed, no defect found

| Item | Observation |
|---|---|
| Duplicate scan execution | Scheduled claim is a single `update … returning` (atomic across hub processes) ✓ |
| Duplicate uploads | Content hash per project + advisory lock ✓ |
| Concurrent reconciliation (CLI) | Pure function over inputs; no shared state ✓ |
| Indexes | Review indexes migration 023 covers finding history and listing; findings page fast at 20k ✓ |
| N+1 | Ingest is set-based; Stripe scan fetches each price/meter once (memoised) ✓; Lago fetches each invoice individually (inherent to its API) |
| Background job failure | Errors stored per job / per project; scheduler lock with expiry (`scheduler.ts`) ✓ |
| Partial scan recovery | A failed scan stores its error and uploads nothing (all-or-nothing per currency) ✓ |
