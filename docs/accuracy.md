# Accuracy benchmark

Generated 2026-12-04 by `npm run accuracy`. CI reruns a smaller version on every change and fails if the results get worse.

**Over 32,000 generated billing months, Kirbege found 46,156 of 46,156 planted faults (100.0%), 0 of its 47,348 findings matched no planted fault (0 of them confirmed), it left 3,608 of 3,608 decoys alone, and the amounts it found were off by 0.00 USD and 0 JPY in total, out of 1,381,691.76 USD and 17,485,722 JPY planted.**

## How it works

- Each month starts consistent: every event in the usage ledger was sent, counted and invoiced at the plan's price.
- Then faults are planted, each with its expected answer written down first: the customer, under- or over-billing, the amount, and the causes that name it correctly. The expected amount comes from a separate, plain price calculation, not from Kirbege's pricing code.
- A fault counts as found when a finding has the right customer, direction and cause. Precision counts every finding, including ones that match nothing planted.
- Decoys are planted too: things that look like faults and are not (a retry the provider dropped as a duplicate, an event that arrived inside the grace period, prepaid credit applied correctly). A decoy counts as left alone when its customer has no finding at all. A month with only decoys counts as clean.
- Months are generated from fixed seeds, so the numbers are the same on every run and any failure can be replayed.

## Results

| Pricing | Faults | Evidence | Months | Found | Precision | Amount error | Confirmed | Findings matching nothing |
|---|---|---|---|---|---|---|---|---|
| flat | separate | Send log, provider counts and invoices | 2000 | 1778/1778 (100.0%) | 100.0% | 0.00 USD of 97,511.00 USD | 62.5% | 0 (0 confirmed) |
| flat | separate | Provider counts and invoices, no send log | 2000 | 1778/1778 (100.0%) | 100.0% | 0.00 USD of 97,511.00 USD | 54.2% | 0 (0 confirmed) |
| flat | stacked | Send log, provider counts and invoices | 2000 | 4000/4000 (100.0%) | 100.0% | 0.00 USD of 190,452.00 USD | 79.6% | 0 (0 confirmed) |
| flat | stacked | Provider counts and invoices, no send log | 2000 | 4000/4000 (100.0%) | 100.0% | 0.00 USD of 190,452.00 USD | 79.6% | 0 (0 confirmed) |
| tiered | separate | Send log, provider counts and invoices | 2000 | 1778/1778 (100.0%) | 100.0% | 0.00 USD of 71,022.72 USD | 62.5% | 0 (0 confirmed) |
| tiered | separate | Provider counts and invoices, no send log | 2000 | 1778/1778 (100.0%) | 100.0% | 0.00 USD of 71,022.72 USD | 54.2% | 0 (0 confirmed) |
| tiered | stacked | Send log, provider counts and invoices | 2000 | 3966/3966 (100.0%) | 100.0% | 0.00 USD of 140,654.76 USD | 79.5% | 0 (0 confirmed) |
| tiered | stacked | Provider counts and invoices, no send log | 2000 | 3966/3966 (100.0%) | 100.0% | 0.00 USD of 140,654.76 USD | 79.5% | 0 (0 confirmed) |
| minimum | separate | Send log, provider counts and invoices | 2000 | 1778/1778 (100.0%) | 100.0% | 0.00 USD of 76,768.00 USD | 62.5% | 0 (0 confirmed) |
| minimum | separate | Provider counts and invoices, no send log | 2000 | 1778/1778 (100.0%) | 100.0% | 0.00 USD of 76,768.00 USD | 54.2% | 0 (0 confirmed) |
| minimum | stacked | Send log, provider counts and invoices | 2000 | 4000/4000 (100.0%) | 100.0% | 0.00 USD of 114,437.40 USD | 79.6% | 0 (0 confirmed) |
| minimum | stacked | Provider counts and invoices, no send log | 2000 | 4000/4000 (100.0%) | 100.0% | 0.00 USD of 114,437.40 USD | 79.6% | 0 (0 confirmed) |
| jpy | separate | Send log, provider counts and invoices | 2000 | 1778/1778 (100.0%) | 100.0% | 0 JPY of 2,966,480 JPY | 62.5% | 0 (0 confirmed) |
| jpy | separate | Provider counts and invoices, no send log | 2000 | 1778/1778 (100.0%) | 100.0% | 0 JPY of 2,966,480 JPY | 54.2% | 0 (0 confirmed) |
| jpy | stacked | Send log, provider counts and invoices | 2000 | 4000/4000 (100.0%) | 100.0% | 0 JPY of 5,776,381 JPY | 79.6% | 0 (0 confirmed) |
| jpy | stacked | Provider counts and invoices, no send log | 2000 | 4000/4000 (100.0%) | 100.0% | 0 JPY of 5,776,381 JPY | 79.6% | 0 (0 confirmed) |

Pricing: flat is 0.10 USD per unit; tiered is 200 units included, then 0.10 USD up to 1,000 units and 0.05 USD above (graduated); minimum is 20 USD base fee plus 0.10 USD per unit, with a 150 USD minimum charge; jpy is 300 JPY per started package of 100 units (JPY has no minor unit). Faults: separate is "One fault per customer, up to three per month; one month in five clean"; stacked is "Two faults on the same customer: usage lost or added on the way, and an invoice error on top".

## By fault

| Fault | Planted | Found | Confirmed |
|---|---|---|---|
| Event never sent to the provider | 4432 | 4432 | 100.0% |
| Retry sent with a new identifier (billed twice) | 4728 | 4728 | 0.0% |
| Sent with a smaller quantity than recorded | 4600 | 4600 | 100.0% |
| Sent under another customer | 1192 | 1192 | 50.0% |
| Provider counted less than it received | 4288 | 4288 | 100.0% |
| Invoice billed less than the provider counted | 9352 | 9352 | 100.0% |
| Invoice charged the wrong price for the right quantity | 9076 | 9076 | 100.0% |
| Customer with usage got no invoice | 1264 | 1264 | 0.0% |
| Usage billed that your records do not have | 4568 | 4568 | 0.0% |
| Event reached the provider after its window and was not counted | 1368 | 1368 | 100.0% |
| Invoice did not apply the customer's prepaid credit | 1288 | 1288 | 0.0% |

| Decoy | Planted | Left alone |
|---|---|---|
| retry with the same identifier, which the provider dropped as a duplicate | 1008 | 1008 |
| event near the period end that arrived after it, inside the provider's grace period | 1424 | 1424 |
| prepaid credit applied correctly | 1176 | 1176 |

Confirmed and potential are by design: a retry with a new identifier, or usage billed that your records do not have, could be real usage your export missed, so Kirbege reports them as potential. A customer with usage and no invoice is potential because the invoice may not be issued yet. Prepaid credit not applied is potential because credit granted during the period, or limited to some prices, can explain it. Without a send log, a fault between your app and the provider is found, at the right amount, under the generic cause "the provider counted less (or more) than your records", because nothing shows where on the way it happened.

## What it found in Kirbege

- With a send log, a shortfall the events did not explain was reported as "investigate". Without a send log, the same shortfall was confirmed. More evidence made the finding weaker. Fixed: a shortfall against the provider's count is confirmed either way.
- A customer with usage and no invoice was reported without an amount, so it never counted in revenue at risk. Fixed: it is potential, priced at the plan.

## What it does not cover yet

- Timing beyond the cases above: events that arrive after the invoice is finalized but are still counted, runs before the period closes, and timestamps right on the period boundary.
- Several meters, dimensions, discounts, and plans that change during the period.
- Real provider data. Provider behaviour is checked separately, against real accounts where possible: see the provider matrix.
- Messy inputs: exports with missing or malformed rows, and customer mappings with gaps. The command line reads these before the engine sees them, and its own tests cover them, not this benchmark.

A perfect score here means Kirbege handles these faults in these generated months. It does not mean it is right about every billing setup.
