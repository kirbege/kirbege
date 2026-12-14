# Audit 4: Report ingestion and data integrity

Two ingestion paths exist: the CLI reading local files (ledger, recordings, invoices) and the hub's
`POST /api/v1/reports` (a write-scoped project token uploads a report JSON). Tests: `harness/tenant-isolation.test.ts`
(ING-*) and `harness/financial.test.ts` (ledger-side).

The hub trusts the uploaded report's numbers. That is a deliberate design (the CLI computes, the hub stores), so the
question is what a **compromised or buggy** write token (e.g. a leaked CI secret) can make the hub show.

## Results

| Test | Expected | Result |
|---|---|---|
| ING-01 Future `generatedAt` freezes a period | a later honest upload still retires fixed findings | ✗ finding stays "still detected" |
| ING-02 Upload marks a new finding resolved, `recoveredMinor` 9×10¹² on a 100¢ finding | refused or bounded by impact | ✗ stored as recovered |
| ING-03 `summary.confirmedUnderBilledMinor` contradicts the findings | refused | ✗ accepted (201) |
| ING-04 Amount > 2^53 | refused | ✓ 400 |
| ING-05 Period `"January 1, 2026"` (not ISO-8601) | refused | ✗ accepted |
| ING-06 Finding currency `jpy` in a `usd` run | refused | ✗ accepted |
| ING-07 Identical report twice | one run | ✓ (second answer `duplicate`, 200) |
| ING-08 A Stripe scan finding absent from the next day's scan | marked no longer detected | ✗ stays detected forever |
| Oversized body (> 10 MB) | 413 before parsing | ✓ (`bodyLimit`, then `parseReport`) |
| Malformed JSON / unknown shape | 400 | ✓ (zod schema; duplicate finding IDs refused) |
| Concurrent uploads in one org | serialized | ✓ `pg_advisory_xact_lock` per org (`reports.ts:204`) |
| Interrupted upload | all or nothing | ✓ one transaction |

## Findings

### ING-01: A report dated in the future disables "no longer detected" for its period

- **Severity:** Medium · **Priority:** P1 · **Confidence:** Confirmed
- **Files:** `apps/hub/src/reports.ts:227-228` (`isNewest` compares client-supplied `generatedAt`), `:302-351`
- **Explanation:** Only the newest run for a period updates findings and retires the ones that disappeared. "Newest"
  is decided by the report's own `generatedAt`, which is never bounded by the upload time. One upload dated 2099
  makes every later honest upload for that period "not newest": their updates and retirements are skipped silently.
- **Scenario:** a leaked CI token, or a CI runner with a wrong clock, uploads once. From then on the dashboard keeps
  showing old findings as open and still detected, and fixes never register.
- **Remediation:** Reject `generatedAt` more than a few minutes ahead of the server clock; order by `uploaded_at` (or
  `max(generatedAt ≤ now)`) for "newest".
- **Regression test:** ING-01.

### ING-02: Uploads can settle findings with any recovered amount; "recovered revenue" can be inflated

- **Severity:** Medium · **Priority:** P1 · **Confidence:** Confirmed
- **Files:** `reports.ts:53-57` (schema: `recoveredMinor` any non-negative integer), `:265-286` (applied directly unless
  the org enabled second approval, default **off**: `migrations/018_finance_controls.sql:18`), `queries.ts:118`
  (recovered totals summed)
- **Explanation:** A report can carry `status: resolved` with `resolution.recoveredMinor` unrelated to the finding's
  impact, and a document reference that is only pattern-checked. The hub stores it and adds it to "Recovered".
  The dashboard path has the same gap: `recovered` is not capped at `|impact|`.
- **Impact:** The headline value metric (recovered revenue) is unverifiable and can be inflated by any write token
  or a wrong manual entry. Customers evaluate the product (and the "next month free" guarantee) on these figures.
- **Remediation:** Cap `recoveredMinor` at `|impact_minor|`; for uploads, take a carried decision only as a proposal
  (never applied) unless the finding already exists with that decision; show recovered amounts without a verified
  document separately (the code already tracks `UNEVIDENCED_SQL`; make the headline exclude it).
- **Regression test:** ING-02; dashboard resolution with recovered > impact → 400.

### ING-03: Report summaries are not reconciled with their findings

- **Severity:** Low · **Priority:** P2 · **Confidence:** Confirmed
- **Files:** `reports.ts:117-130`
- **Explanation:** `summary.*Minor`, `byConfidence`, `customers[]` totals and `close` amounts are stored as sent.
  Where pages read `runs.summary` or `runs.customers` (run pages, usage revenue, anomaly detection, the close), a
  report can show totals its findings do not support. Findings themselves are re-aggregated from the table, so the
  exposure page is not affected.
- **Remediation:** Recompute the summary from the findings on ingest (it is a pure function of them) and refuse or
  overwrite a mismatch; check `customers[].expectedChargeMinor ≥ 0`.

### ING-04 (resolved / passed): Amounts beyond 2^53 are refused. Zod `int()` enforces safe integers.

### ING-05: Periods and timestamps are validated with `Date.parse`, not ISO-8601

- **Severity:** Low · **Priority:** P2 · **Confidence:** Confirmed
- **Files:** `reports.ts:21`
- **Explanation:** `Date.parse` accepts `"January 1, 2026"`, `"2026-01-01 00:00"` (local time of the Node process)
  and similar. Postgres then parses the same string itself, in the session time zone. Node and Postgres can disagree,
  so a period may be stored hours off, and a period key that should match an earlier upload does not (findings not
  retired, close pages split).
- **Remediation:** Use the core's `parseTimestamp` (ISO-8601 with an explicit zone) and store the normalized string.

### ING-06: A finding's currency is not tied to its run's currency

- **Severity:** Low · **Priority:** P2 · **Files:** `reports.ts:37-43`
- **Remediation:** Refuse `impact.currency !== report.currency`.

### ING-08: Stripe-scan findings never become "no longer detected"

- **Severity:** Medium · **Priority:** P1 · **Confidence:** Confirmed
- **Files:** `packages/stripe/src/scan-report.ts:85` (run period = the moving scan window) vs each finding's own period
  (the invoice line), `apps/hub/src/reports.ts:343-351` (retires only findings whose period equals the run's)
- **Explanation:** The hosted scan uploads every day with a window that moves by a day. No finding ever has the
  window as its period, so the retirement query matches nothing. A finding that is fixed (invoice voided and
  reissued) or ages out of the 95-day window remains "open, still detected" indefinitely, and keeps counting in
  revenue at risk.
- **Remediation:** For scan reports, retire by "finding period inside the scanned window and not in this report";
  or carry an explicit `scope` list of periods the report covered.
- **Regression test:** ING-08.

### ING-09: The 10 MB report limit caps real reports far below the schema's 50,000 findings

- **Severity:** Low · **Priority:** P2 · **Confidence:** Confirmed (measured)
- **Files:** `reports.ts:19`, `:132`
- **Measured:** 20,000 findings with 200-character evidence = 13.2 MB → **413**; with 20-character evidence = 9.8 MB →
  accepted. A large account's first run (many `never_sent` findings, 3 evidence items each) fails to upload with no
  partial result, and the CLI's `--fail-on` exit still reflects the local run, so the team may not notice.
- **Remediation:** Accept gzip; or chunk uploads by customer; or raise the limit with a streaming parser.

## Ledger-side ingestion (CLI)

| Input | Behaviour | Assessment |
|---|---|---|
| Malformed CSV/JSONL lines | `ledger check` reports them; `assure` stops on an unreadable timestamp | ✓ |
| Missing timestamp | Assumed in period (warning) | FIN-07 |
| Duplicate rows | Counted twice | FIN-02 |
| Invalid decimals | Rejected (`/^-?\d+(\.\d+)?$/`) | ✓ |
| Quoted newlines in CSV | Lines split on `\n` before CSV parsing (`reconcile.ts:349`): a quoted multi-line value corrupts the row | Low (rare in usage exports) |
| Invoice files | Strict schema, integer minor units, ISO-8601 with zone | ✓ |
| Contradictory invoice totals (`totalMinor` ≠ sum of lines) | Not checked; `totalMinor` is unused by the engine | Informational |
