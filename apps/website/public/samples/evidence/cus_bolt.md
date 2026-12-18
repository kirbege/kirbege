# Usage and billing evidence: cus_bolt

Period: 2026-01-01 to 2026-02-01 (end exclusive). Generated 2026-12-18T00:56:51.487Z by Kirbege 0.2.0.

**2 differences found** between the usage recorded and what was billed. See "Differences" below.

## Summary

| | |
|---|---|
| Plan | growth |
| Usage recorded (billable) | 1,300 units in 2 events |
| Sent to the provider | 3 events |
| Counted by the provider | 2,200 units |
| Invoiced | 2,200 units |
| The plan's charge for the usage recorded | 109.00 USD |
| Charged on the invoices for this period | 409.00 USD |

## Differences

| Confidence | What | Amount | Status |
|---|---|---|---|
| potential | Event retry-9f2c repeats ledger event evt_6 (same customer, quantity and time) under a new identifier, so it was counted twice | 180.00 USD billed too much | open |
| confirmed | The invoice charges 360.00 for 2200 API requests; plan growth prices them at 240.00 | 120.00 USD billed too much | open |

Confirmed: the records prove it. Potential: likely, and what would confirm it is in the full report.

## Invoices

**in_cus_bolt**, 2026-01-01 to 2026-02-01, paid: total 409.00 USD

| Line | Kind | Quantity | Amount | Service period |
|---|---|---|---|---|
| Growth plan | base fee |  | 49.00 USD |  |
| API requests | usage | 2,200 | 360.00 USD |  |

## Usage by day

| Day (UTC) | Events | Units |
|---|---|---|
| 2026-01-15 | 2 | 1,300 |

## How this was produced

- Usage comes from your own records (the usage export Kirbege was given), for this customer only. Every event is in the CSV next to this file.
- Events CSV: 2 rows, SHA-256 `3a7ba371a7298a446568e6fb33b34870edc42e7c73f28a277a1ce9f23bf80f7d`.
- Compared with: what was sent (recording.jsonl), what the provider counted (provider-usage.csv), the invoices (invoices.json).
- Amounts are exact, in minor units, at the plan's price. Kirbege only read the billing provider; it changed nothing.
