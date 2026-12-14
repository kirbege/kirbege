# Audit 7: Adversarial test results

## Harness

`docs/audits/adversarial-review/harness/` (audit code only; no application code was modified):

| File | What it does |
|---|---|
| `vitest.audit.config.ts` | Runs the harness against the workspace sources with the repo's aliases |
| `financial.test.ts` | 21 hand-computed reconciliation scenarios, an independent graduated pricer, and a randomized waterfall invariant |
| `tenant-isolation.test.ts` | Two (and more) synthetic organizations on one hub; cross-tenant, cross-project and ingestion-integrity attacks |
| `performance.test.ts` | Engine at 100k/500k events; hub ingest and re-ingest of 20k findings |

```bash
npx vitest run -c docs/audits/adversarial-review/harness/vitest.audit.config.ts financial tenant-isolation
# performance (about 7 minutes on PGlite; on Postgres set HUB_TEST_DATABASE_URL):
NODE_OPTIONS=--max-old-space-size=8192 npx vitest run -c docs/audits/adversarial-review/harness/vitest.audit.config.ts performance
```

Independence: the existing accuracy benchmark (`packages/core/test/accuracy*`) and its expected outputs were not
used. Every expected value is derived in the test's comment from the scenario's facts. Each test asserts the
**correct** behaviour, so a failure is a defect.

## Run of 2026-12-06 (commit 1da7321)

**38 functional tests: 21 passed, 17 failed. Performance: 2 measured defects.**

### Financial scenarios

| Scenario | Truth (hand-computed) | Kirbege | Outcome |
|---|---|---|---|
| Clean data | no finding | no finding | TN |
| Same-ID retry inside 24 h | no finding | no finding | TN |
| Retry under a new ID | potential duplicate, −100¢ | potential duplicate, −100¢ | TP, amount exact |
| Event exactly at period end | next period | next period | ✓ |
| `+14:00` timestamp | January (UTC 31 Jan 19:00) | January | ✓ |
| JPY 3 × ¥1.5 | ¥5 (half up) | ¥5 | ✓ |
| 0.1 + 0.2 | 0.3, no finding | no finding | ✓ |
| Waterfall invariant (200 random graduated cases) | Σ findings = price(ledger) − price(billed) | exact in all 200 | ✓ |
| Independent pricer vs engine (2,000 quantities) | equal | equal | ✓ |
| Partly overlapping invoice line | no confirmed finding | investigate only | ✓ |
| FIN-01 never-sent + model-predicted drop the provider actually counted | 100¢ confirmed | **200¢ confirmed** + −100¢ investigate | FP (amount 2×) |
| FIN-02 duplicated ledger row, with send log | 0 confirmed | **100¢ confirmed** | FP |
| FIN-02b duplicated ledger row, totals only | 0 confirmed | **100¢ confirmed** | FP |
| FIN-03 event sent to right and wrong customer | cus_a 0; cus_b −100¢ | **cus_a +100¢ confirmed**; cus_b −100¢ | FP + TP |
| FIN-04 duplicate invoice (graduated plan) | −1000¢ over-billed | −500¢ confirmed *pricing* + −500¢ investigate | wrong category, wrong amount |
| FIN-05 1¢ rounding convention difference | not confirmed | **+1¢ confirmed, severity high** | FP |
| FIN-06 provider data absent for a customer | unknown (investigate) | **1000¢ confirmed** | FP |
| FIN-07 undated ledger rows | not confirmed | **500¢ confirmed** | FP |
| FIN-08 no invoice + provider shortfall | ≤ 1000¢ total at risk | 100¢ confirmed + 1000¢ potential | overlap |
| FIN-11 USD + EUR invoice totals | not summed | summed to 190 | display defect |
| FIN-12 agreed mid-period price change | no confirmed finding | **−100¢ confirmed** | FP (without `priceChanges`) |

### Tenant isolation and ingestion

| Test | Outcome |
|---|---|
| 9 cross-tenant / cross-project access tests (pages, API, evidence, token revoke, status change, RLS read/write, non-RLS tables) | **all passed** |
| ING-01 future `generatedAt` freezes period | ✗ |
| ING-02 unbounded `recoveredMinor` from upload | ✗ |
| ING-03 contradictory summary accepted | ✗ |
| ING-04 amount > 2^53 refused | ✓ |
| ING-05 non-ISO period accepted | ✗ |
| ING-06 finding currency ≠ run currency accepted | ✗ |
| ING-07 identical report idempotent | ✓ |
| ING-08 scan findings never retire | ✗ |

### Performance

| Test | Outcome |
|---|---|
| 100k events | ✓ 1.8 s, +300 MB |
| 500k events | ✗ stack overflow (`events.ts:96`) |
| Ingest 20k new findings | ✓ 2.5-3.5 s |
| Re-ingest 20k findings | ✗ 28 s (Postgres 16) / 392 s (PGlite) under the org lock |

## Metrics (financial scenarios with a money answer)

Counting each scenario as one classification decision about confirmed money (17 scenarios that assert on
confirmed/potential money):

| | Count |
|---|---|
| True positives (real loss/over-billing, confirmed, right amount) | 3 (retry-new-ID as potential, FIN-03's cus_b side, JPY) plus the 200 random invariant cases |
| True negatives (no loss, nothing confirmed) | 6 |
| **False positives (confirmed money with no real loss, or overstated)** | **8** (FIN-01, 02, 02b, 03 cus_a, 05, 06, 07, 12) |
| False negatives (real loss not reported) | 0 outright; FIN-04 reports the duplicate invoice but with the wrong category and half the amount |
| Amount accuracy when the classification is right | exact to the minor unit in every case |

Interpretation: **detection completeness is high and arithmetic is exact; precision of "confirmed" is not.** The
repository's own accuracy benchmark reports zero false positives because its generator does not produce these input
shapes (duplicate ledger rows, missing provider customers, model mispredictions, rounding conventions, multiple
invoices).

## Scenarios requested but not executable without a real provider

Provider API failures mid-run (partial reads), concurrent hosted scans on one project, and usage after
finalization against a live Stripe account were reasoned from code (see STRIPE_SECURITY.md, PROVIDER_VERIFICATION.md)
rather than executed, because the audit rules forbid real credentials.

## Product test suite (baseline)

`npx vitest run` at commit 1da7321 on 2026-12-07: **135 test files, 1,108 tests, all passed** (87.5 s, PGlite).
The product's suite is green while this harness finds 17 defects: the suite does not cover these input shapes.

## After remediation (2026-12-07)

Same harness, unchanged expectations except ING-03, which now accepts either remedy the plan allowed (refuse the
report, or store a summary recomputed from its findings; the hub does the latter):

- Functional: **38 passed, 0 failed** (was 21 / 17).
- Performance: 500k events reconcile in about 9 s (was a stack overflow). Re-ingest of 20k findings not re-measured
  (REL-02 is still open).
- Product suite: 136 files, **1,124 tests passed** (1,108 before, plus new regression tests).
