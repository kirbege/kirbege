# Billing migration parity: Stripe to Metronome

Period: 2026-11-01 to 2026-12-01 (end exclusive). Generated 2026-12-18T00:56:59.248Z by Kirbege 0.2.0.

**Result: FAIL.** At least one customer differs beyond the tolerance, is billed by only one provider, or is billed in a different currency. Resolve each row below before cutting over.

| | Customers |
|---|---|
| Match exactly | 3 |
| Within tolerance | 0 |
| Mismatch | 2 |
| Only on Stripe | 0 |
| Only on Metronome | 0 |
| **Total** | **5** |

Billed on Stripe: **2,485.00 USD**. Billed on Metronome: **2,477.00 USD**. Net difference -8.00 USD; gross difference (both directions, not netted) 32.00 USD. Customers billed by only one provider are not in these totals.

## Differences

| Customer | Status | Stripe | Metronome | Difference | Where |
|---|---|---|---|---|---|
| bolt (Bolt AI) | MISMATCH | 769.00 USD | 749.00 USD | -20.00 USD | usage quantity 36,000 → 35,000 (-1,000): the two providers counted different usage; usage charges 720.00 → 700.00 (-20.00); tax 61.50 → 0.00 (-61.50), not compared |
| edge (Edge Robotics) | MISMATCH | 49.00 USD | 61.00 USD | +12.00 USD | usage quantity 0 → 600 (+600): the two providers counted different usage; usage charges 0.00 → 12.00 (+12.00) |

## Warnings

- 1 matching customer has a draft invoice whose amounts may still change: dune. Compare again once they are final.

## Method

- Invoices from both providers were read for the period (void invoices excluded). A line counts when its own service period, or its invoice's, overlaps the period.
- Customers are compared in your own customer IDs, with names from the mapping.
- Amounts are exact, in minor units; no floating point. Tax is shown in the notes but not compared, because providers compute it differently during a parallel run.
- Tolerance: exact (no tolerance).
- The gate passes only when no customer mismatches, differs in currency, or is billed by only one provider.
- Kirbege only read both providers. It changed nothing in either.

## Inputs

| Side | Invoices | SHA-256 of the normalized invoices |
|---|---|---|
| Stripe | 5 | `7e004a6594900398be0f80237b32fdc5cef7e72212483b5999484fe400d62364` |
| Metronome | 5 | `778fffb5f84b7912e2f6c22b1adf0198a4db669656f4e320e92e7fdd2a97fb09` |

Save the invoices with `--save-invoices` to keep the exact inputs behind these fingerprints.

## Sign-off

| | Name | Date |
|---|---|---|
| Prepared by | | |
| Reviewed by | | |
