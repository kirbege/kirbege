# Kirbege reference-workload reconciliation report

> All data in this report is synthetic: invented customers, usage and prices, in a simulated Stripe test-mode account. Its amounts are not revenue, and its leakage figures are not losses of any real business.

Seed 20261201, period 2026-11-01T00:00:00Z – 2026-12-01T00:00:00Z (UTC).

| Source | Where its records were read from |
|---|---|
| posthog | PostHog HogQL query API emulator (servers.ts); not a PostHog instance |
| triggerdev | Trigger.dev runs API emulator (servers.ts); not a Trigger.dev instance |
| questdb | QuestDB container (questdb/questdb:9.2.2) on 127.0.0.1 |
| billing provider | simulated Stripe test-mode account (stripe-sim.ts), read through Kirbege's Stripe client from a read-only local stub |

## Summary

- Defects injected (one per single-fault scenario): **13**; detected: **13** (detection rate 100.0%); detected with the right customer, amount, confidence and evidence: **13**; detected by a confirmed or potential finding (the rest only flagged to investigate): **12**.
- False positives across all 17 scenarios, the fault-free control included: **0**.
- Kirbege reconciliation runtime, all scenarios × 6 meters: **14.2 s**.
- Writes that reached the billing provider: **0**.

Oracle (ground truth): 8120 usage emissions, 158 retried emissions suppressed, 149 non-billable, 18 outside the period, 12 arriving after the period but before the invoice closed; expected revenue $610.17.

## Scenarios

| Scenario | Events generated | Processed | Never sent | Rejected or dropped | Late, not billed | Misattributed | Wrong quantity | Duplicates suppressed | Duplicates or extra billed | Incorrect amounts | Simulated leakage (under) | Over-billed | Detected | False positives | Runtime |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| clean | 8120 | 7795 | 0 | 0 | 0 | 0 | 0 | 155 | 0 | 0 | $0.00 | $0.00 | 0/0 | 0 | 1.09 s |
| missing_events | 8120 | 7783 | 12 | 0 | 0 | 0 | 0 | 155 | 0 | 1 | $0.12 | $0.00 | 1/1 | 0 | 0.86 s |
| duplicate_events | 8120 | 7795 | 0 | 0 | 0 | 0 | 0 | 155 | 8 | 1 | $0.00 | $0.08 | 1/1 | 0 | 0.89 s |
| wrong_customer | 8120 | 7790 | 0 | 0 | 0 | 5 | 0 | 155 | 0 | 2 | $0.43 | $0.21 | 1/1 | 0 | 0.81 s |
| wrong_price | 8120 | 7795 | 0 | 0 | 0 | 0 | 0 | 155 | 0 | 1 | $0.00 | $3.71 | 1/1 | 0 | 0.84 s |
| wrong_quantity | 8120 | 7792 | 0 | 0 | 0 | 0 | 3 | 155 | 0 | 1 | $0.00 | $292.89 | 1/1 | 0 | 0.87 s |
| missing_credit | 8120 | 7795 | 0 | 0 | 0 | 0 | 0 | 155 | 0 | 1 | $0.00 | $1.50 | 1/1 | 0 | 0.78 s |
| late_events | 8120 | 7789 | 0 | 0 | 6 | 0 | 0 | 155 | 0 | 1 | $0.30 | $0.00 | 1/1 | 0 | 0.83 s |
| unexpected_charge | 8120 | 7795 | 0 | 0 | 0 | 0 | 0 | 155 | 0 | 1 | $0.00 | $25.00 | 1/1 | 0 | 0.78 s |
| failed_job_billed | 8120 | 7795 | 0 | 0 | 0 | 0 | 0 | 155 | 5 | 1 | $0.00 | $0.40 | 1/1 | 0 | 0.77 s |
| too_old_backfill | 8120 | 7791 | 0 | 4 | 0 | 0 | 0 | 155 | 0 | 1 | $1.62 | $0.00 | 1/1 | 0 | 0.81 s |
| clock_skew | 8120 | 7789 | 0 | 6 | 0 | 0 | 0 | 155 | 0 | 1 | $0.61 | $0.00 | 1/1 | 0 | 0.79 s |
| shared_identifier | 8120 | 7791 | 0 | 4 | 0 | 0 | 0 | 155 | 0 | 1 | $0.31 | $0.00 | 1/1 | 0 | 0.77 s |
| wrong_tier_mode | 8120 | 7795 | 0 | 0 | 0 | 0 | 0 | 155 | 0 | 1 | $0.00 | $9.50 | 1/1 | 0 | 0.83 s |
| combined | 8120 | 7755 | 12 | 14 | 6 | 5 | 3 | 155 | 13 | 14 | $3.18 | $333.08 | 13/13 | 0 | 0.82 s |
| clean_requests_only | 8120 | 7795 | 0 | 0 | 0 | 0 | 0 | 155 | 0 | 0 | $0.00 | $0.00 | 0/0 | 0 | 0.82 s |
| combined_requests_only | 8120 | 7755 | 12 | 14 | 6 | 5 | 3 | 155 | 13 | 14 | $3.18 | $333.08 | 13/13 | 0 | 0.84 s |

## Defects

Expected impact is the oracle's (what should have been billed minus what was, per customer; positive = under-billed). Reported impact is the sum of the matching Kirbege findings.

| Fault | Detected | As | Customers | Expected impact | Reported impact | Customer | Amount | Confidence | Evidence |
|---|---|---|---|---|---|---|---|---|---|
| missing_events | ✓ | missing_usage (confirmed) | acct_basalt | basalt $0.12 | basalt $0.12 | ✓ | ✓ | ✓ | ✓ |
| duplicate_events | ✓ | duplicate_usage (potential) | acct_cobalt | cobalt −$0.08 | cobalt −$0.08 | ✓ | ✓ | ✓ | ✓ |
| wrong_customer | ✓ | customer_attribution (confirmed) | acct_dune, acct_fjord | dune $0.43, fjord −$0.21 | dune $0.43, fjord −$0.21 | ✓ | ✓ | ✓ | ✓ |
| wrong_price | ✓ | pricing (confirmed) | acct_aurora | aurora −$3.71 | aurora −$3.71 | ✓ | ✓ | ✓ | ✓ |
| wrong_quantity | ✓ | quantity_mismatch (confirmed) | acct_basalt | basalt −$292.89 | basalt −$292.89 | ✓ | ✓ | ✓ | ✓ |
| missing_credit | ✓ | pricing (potential) | acct_ember | ember −$1.50 | ember −$1.50 | ✓ | ✓ | ✓ | ✓ |
| late_events | ✓ | delayed_usage (confirmed) | acct_cobalt | cobalt $0.30 | cobalt $0.30 | ✓ | ✓ | ✓ | ✓ |
| unexpected_charge | ✓ | unexpected_charge (investigate) | acct_dune | dune −$25.00 | dune −$25.00 | ✓ | ✓ | ✓ | ✓ |
| failed_job_billed | ✓ | non_billable_usage (confirmed) | acct_aurora | aurora −$0.40 | aurora −$0.40 | ✓ | ✓ | ✓ | ✓ |
| too_old_backfill | ✓ | missing_usage (confirmed) | acct_fjord | fjord $1.62 | fjord $1.62 | ✓ | ✓ | ✓ | ✓ |
| clock_skew | ✓ | missing_usage (potential) | acct_ember | ember $0.61 | ember $0.61 | ✓ | ✓ | ✓ | ✓ |
| shared_identifier | ✓ | missing_usage (confirmed) | acct_fjord | fjord $0.31 | fjord $0.31 | ✓ | ✓ | ✓ | ✓ |
| wrong_tier_mode | ✓ | pricing (confirmed) | acct_dune | dune −$9.50 | dune −$9.50 | ✓ | ✓ | ✓ | ✓ |

All faults at once (`combined`): 13/13 detected, 13 fully correct, 0 false positives.

All faults at once, send log of requests only (`combined_requests_only`): 13/13 detected, 13 fully correct, 0 false positives.

## False positives

None: every finding in every scenario is explained by an injected defect.

## Kirbege's own totals

| Scenario | Findings | Confirmed under | Confirmed over | Potential under | Potential over | Investigate (size, not exposure) |
|---|---:|---:|---:|---:|---:|---:|
| clean | 0 | $0.00 | $0.00 | $0.00 | $0.00 | $0.00 |
| missing_events | 12 | $0.12 | $0.00 | $0.00 | $0.00 | $0.00 |
| duplicate_events | 8 | $0.00 | $0.00 | $0.00 | $0.08 | $0.00 |
| wrong_customer | 10 | $0.43 | $0.21 | $0.00 | $0.00 | $0.00 |
| wrong_price | 1 | $0.00 | $3.71 | $0.00 | $0.00 | $0.00 |
| wrong_quantity | 3 | $0.00 | $292.89 | $0.00 | $0.00 | $0.00 |
| missing_credit | 1 | $0.00 | $0.00 | $0.00 | $1.50 | $0.00 |
| late_events | 6 | $0.30 | $0.00 | $0.00 | $0.00 | $0.00 |
| unexpected_charge | 1 | $0.00 | $0.00 | $0.00 | $0.00 | $25.00 |
| failed_job_billed | 5 | $0.00 | $0.40 | $0.00 | $0.00 | $0.00 |
| too_old_backfill | 4 | $1.62 | $0.00 | $0.00 | $0.00 | $0.00 |
| clock_skew | 6 | $0.00 | $0.00 | $0.61 | $0.00 | $0.00 |
| shared_identifier | 4 | $0.31 | $0.00 | $0.00 | $0.00 | $0.00 |
| wrong_tier_mode | 1 | $0.00 | $9.50 | $0.00 | $0.00 | $0.00 |
| combined | 62 | $3.39 | $306.71 | $0.00 | $1.58 | $25.00 |
| clean_requests_only | 0 | $0.00 | $0.00 | $0.00 | $0.00 | $0.00 |
| combined_requests_only | 62 | $3.39 | $306.71 | $0.00 | $1.58 | $25.00 |
