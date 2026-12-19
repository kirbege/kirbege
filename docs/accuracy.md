# Accuracy benchmark

Generated 2026-12-19 by `npm run accuracy`. CI reruns a smaller version on every change and fails if the results get worse.

**Over-billing first: of 90,787 findings that said, as confirmed, that a customer was over-billed, 0 were not planted.** A confirmed over-billing finding that is wrong means crediting a customer money they owed, so this is the number every statement about over-billing rests on.

**Over 80,000 generated billing months, Kirbege found 105,586 of 105,586 planted faults (100.0%), 0 of its 235,476 findings matched nothing planted (0 of them confirmed), it left 6,866 of 6,866 decoys alone, it confirmed nothing on 3,310 of 3,310 traps, and the amounts it found were off by 0.00 USD and 0 JPY in total, out of 3,978,882.60 USD and 49,277,912 JPY planted.**

## How it works

- Each month starts consistent: every event in the usage ledger was sent, counted and invoiced at the plan's price.
- Then faults are planted, each with its expected answer written down first: the customer, under- or over-billing, the amount, and the causes that name it correctly. The expected amount comes from a separate, plain price calculation, not from Kirbege's pricing code.
- A fault counts as found when a finding has the right customer, direction and cause. Precision counts every finding, including ones that match nothing planted.
- Decoys are planted too: things that look like faults and are not (a retry the provider dropped as a duplicate, a retry cancelled at the provider before the invoice, an event that arrived inside the grace period, prepaid credit applied correctly). A decoy counts as left alone when its customer has no finding at all. A month with only decoys counts as clean.
- Traps are the over-billing look-alikes no data can settle: usage a second sender reported that your export does not hold, and usage from the end of the period before that was billed in this one. The provider did count more than your records for the period, so a report may say so, as potential or to investigate. It must never confirm it. A trap counts as handled when nothing on its customer is confirmed.
- Months are generated from fixed seeds, so the numbers are the same on every run and any failure can be replayed.

## Results

| Pricing | Faults | Evidence | Months | Found | Precision | Amount error | Confirmed | Findings matching nothing |
|---|---|---|---|---|---|---|---|---|
| flat | separate | Send log, provider counts and invoices | 2000 | 1694/1694 (100.0%) | 100.0% | 0.00 USD of 95,722.00 USD | 65.3% | 0 (0 confirmed) |
| flat | separate | Provider counts and invoices, no send log | 2000 | 1694/1694 (100.0%) | 100.0% | 0.00 USD of 95,722.00 USD | 43.0% | 0 (0 confirmed) |
| flat | stacked | Send log, provider counts and invoices | 2000 | 2968/2968 (100.0%) | 100.0% | 0.00 USD of 154,861.90 USD | 77.6% | 0 (0 confirmed) |
| flat | stacked | Provider counts and invoices, no send log | 2000 | 2968/2968 (100.0%) | 100.0% | 0.00 USD of 154,861.90 USD | 55.5% | 0 (0 confirmed) |
| flat | widespread | Send log, provider counts and invoices | 2000 | 7207/7207 (100.0%) | 100.0% | 0.00 USD of 518,975.40 USD | 100.0% | 0 (0 confirmed) |
| flat | widespread | Provider counts and invoices, no send log | 2000 | 7207/7207 (100.0%) | 100.0% | 0.00 USD of 518,975.40 USD | 0.0% | 0 (0 confirmed) |
| flat | lookalikes | Send log, provider counts and invoices | 2000 | 1335/1335 (100.0%) | 100.0% | 0.00 USD of 46,796.40 USD | 100.0% | 0 (0 confirmed) |
| flat | lookalikes | Provider counts and invoices, no send log | 2000 | 1335/1335 (100.0%) | 100.0% | 0.00 USD of 46,796.40 USD | 68.0% | 0 (0 confirmed) |
| tiered | separate | Send log, provider counts and invoices | 2000 | 1694/1694 (100.0%) | 100.0% | 0.00 USD of 66,812.64 USD | 62.9% | 0 (0 confirmed) |
| tiered | separate | Provider counts and invoices, no send log | 2000 | 1694/1694 (100.0%) | 100.0% | 0.00 USD of 66,812.64 USD | 40.6% | 0 (0 confirmed) |
| tiered | stacked | Send log, provider counts and invoices | 2000 | 2947/2947 (100.0%) | 100.0% | 0.00 USD of 103,750.21 USD | 74.2% | 0 (0 confirmed) |
| tiered | stacked | Provider counts and invoices, no send log | 2000 | 2947/2947 (100.0%) | 100.0% | 0.00 USD of 103,750.21 USD | 51.9% | 0 (0 confirmed) |
| tiered | widespread | Send log, provider counts and invoices | 2000 | 7207/7207 (100.0%) | 100.0% | 0.00 USD of 290,473.00 USD | 100.0% | 0 (0 confirmed) |
| tiered | widespread | Provider counts and invoices, no send log | 2000 | 7207/7207 (100.0%) | 100.0% | 0.00 USD of 290,473.00 USD | 0.0% | 0 (0 confirmed) |
| tiered | lookalikes | Send log, provider counts and invoices | 2000 | 1335/1335 (100.0%) | 100.0% | 0.00 USD of 31,392.35 USD | 97.3% | 0 (0 confirmed) |
| tiered | lookalikes | Provider counts and invoices, no send log | 2000 | 1335/1335 (100.0%) | 100.0% | 0.00 USD of 31,392.35 USD | 65.3% | 0 (0 confirmed) |
| minimum | separate | Send log, provider counts and invoices | 2000 | 1694/1694 (100.0%) | 100.0% | 0.00 USD of 84,314.70 USD | 65.3% | 0 (0 confirmed) |
| minimum | separate | Provider counts and invoices, no send log | 2000 | 1694/1694 (100.0%) | 100.0% | 0.00 USD of 84,314.70 USD | 43.0% | 0 (0 confirmed) |
| minimum | stacked | Send log, provider counts and invoices | 2000 | 2968/2968 (100.0%) | 100.0% | 0.00 USD of 129,071.20 USD | 79.1% | 0 (0 confirmed) |
| minimum | stacked | Provider counts and invoices, no send log | 2000 | 2968/2968 (100.0%) | 100.0% | 0.00 USD of 129,071.20 USD | 59.1% | 0 (0 confirmed) |
| minimum | widespread | Send log, provider counts and invoices | 2000 | 7207/7207 (100.0%) | 100.0% | 0.00 USD of 439,722.00 USD | 100.0% | 0 (0 confirmed) |
| minimum | widespread | Provider counts and invoices, no send log | 2000 | 7207/7207 (100.0%) | 100.0% | 0.00 USD of 439,722.00 USD | 0.0% | 0 (0 confirmed) |
| minimum | lookalikes | Send log, provider counts and invoices | 2000 | 1333/1333 (100.0%) | 100.0% | 0.00 USD of 27,549.50 USD | 100.0% | 0 (0 confirmed) |
| minimum | lookalikes | Provider counts and invoices, no send log | 2000 | 1333/1333 (100.0%) | 100.0% | 0.00 USD of 27,549.50 USD | 68.0% | 0 (0 confirmed) |
| jpy | separate | Send log, provider counts and invoices | 2000 | 1694/1694 (100.0%) | 100.0% | 0 JPY of 2,923,972 JPY | 65.3% | 0 (0 confirmed) |
| jpy | separate | Provider counts and invoices, no send log | 2000 | 1694/1694 (100.0%) | 100.0% | 0 JPY of 2,923,972 JPY | 43.0% | 0 (0 confirmed) |
| jpy | stacked | Send log, provider counts and invoices | 2000 | 2968/2968 (100.0%) | 100.0% | 0 JPY of 4,728,084 JPY | 78.0% | 0 (0 confirmed) |
| jpy | stacked | Provider counts and invoices, no send log | 2000 | 2968/2968 (100.0%) | 100.0% | 0 JPY of 4,728,084 JPY | 56.8% | 0 (0 confirmed) |
| jpy | widespread | Send log, provider counts and invoices | 2000 | 7207/7207 (100.0%) | 100.0% | 0 JPY of 15,586,800 JPY | 100.0% | 0 (0 confirmed) |
| jpy | widespread | Provider counts and invoices, no send log | 2000 | 7207/7207 (100.0%) | 100.0% | 0 JPY of 15,586,800 JPY | 0.0% | 0 (0 confirmed) |
| jpy | lookalikes | Send log, provider counts and invoices | 2000 | 1335/1335 (100.0%) | 100.0% | 0 JPY of 1,400,100 JPY | 100.0% | 0 (0 confirmed) |
| jpy | lookalikes | Provider counts and invoices, no send log | 2000 | 1335/1335 (100.0%) | 100.0% | 0 JPY of 1,400,100 JPY | 68.0% | 0 (0 confirmed) |

Pricing: flat is 0.10 USD per unit; tiered is 200 units included, then 0.10 USD up to 1,000 units and 0.05 USD above (graduated); minimum is 20 USD base fee plus 0.10 USD per unit, with a 150 USD minimum charge; jpy is 300 JPY per started package of 100 units (JPY has no minor unit). Faults: separate is "One fault per customer, up to three per month; one month in five clean"; stacked is "Two faults on the same customer: usage lost or added on the way, and an invoice error on top"; widespread is "One over-billing fault on most customers at once: a batch sent again, some of each customer's events"; lookalikes is "Up to three per month, each on its own customer: faults already put right at the provider, prorated fees, invoices for another period and usage counted after the invoice, among the real faults they look like".

## Over-billing

| Fault | Planted | Found | Confirmed |
|---|---|---|---|
| Retry sent with a new identifier (billed twice) | 2256 | 2256 | 0.0% |
| Usage billed that your records do not have | 2008 | 2008 | 0.0% |
| Invoice did not apply the customer's prepaid credit | 728 | 728 | 0.0% |
| Sent again under the same identifier after the provider's window (billed twice) | 3992 | 3992 | 50.0% |
| Usage your records mark as not billable was sent and billed | 1984 | 1984 | 50.0% |
| Sent with a larger quantity than recorded | 3632 | 3632 | 50.0% |
| Provider counted more than it received | 2208 | 2208 | 0.0% |
| Invoice billed more than the provider counted | 5104 | 5104 | 100.0% |
| Invoice charged more than the plan for the right quantity | 4802 | 4802 | 100.0% |
| The period's invoice was issued twice | 776 | 776 | 0.0% |
| A batch sent again for most customers, under the same identifiers | 57656 | 57656 | 50.0% |

What decides the class of an over-billing finding:

- **Confirmed** when the inputs hold proof that does not depend on your export being complete: an event your records mark as not billable was sent and counted; a quantity above the one recorded under the same identifier; a price above the plan; an invoice quantity above both the provider's own count and your records; the same identifier counted more often than your records hold it, where the provider's count is above your records by at least those units.
- **Potential** when it is true only if your records hold all of the customer's billable usage: the provider counted more than your records; an event your records do not have; a retry under a new identifier (two real requests can share a customer, quantity and time); a second invoice for the period (it may have been voided since).
- With provider counts and no send log, every fault between your app and the provider is found at the right amount under one cause, "billed for more usage than your records show", and is potential: nothing shows which event it was. That is why the confirmed share falls without a send log.

| Trap | Planted | Nothing confirmed |
|---|---|---|
| the provider counted usage from a second sender your export does not hold | 760 | 760 |
| usage from the end of the period before, sent and billed in this one | 736 | 736 |
| the invoice bills the 15th to the 15th, and the run reads the calendar month | 1814 | 1814 |

A trap is reported, not left alone. Usage from a second sender reads as "billed for more usage than your records show", potential, with or without a send log. Usage billed a period late is "to investigate" with a send log (the event is in your records, dated in the period before). Without one it reads as a count above the records and is potential: the totals alone cannot show that the usage belongs to the period before.

### Every customer counted in another unit

16,000 months had the provider count every customer at 2, 60 or 1,000 times the records, or at that fraction of them, as a different unit or a multiplier does. In half of them your app sent the other unit itself, so the send log, where it was given, disagreed with the records too. In three of ten an event was lost on the way as well, and what it is worth cannot be told while the units differ. Nothing was confirmed in any of them (0 findings). In the 8,928 months with three customers or more and nothing lost, 8,928 had no finding that claims money: every difference was reported to investigate, under one cause that says the two sides may not count the same thing. With an event lost as well, 2,840 of 3,800 had none, and in the others the differences are potential. In the 3,272 months with one or two customers, the totals cannot tell the pattern from each customer being over-counted on its own, and the differences are potential, except in 840 where the events in the send log show the ratio.

The rule: a ratio shared, within 0.1%, by at least three customers who are at least 80% of those compared. In the other 64,000 months of this benchmark, where faults are planted customer by customer, including months in which a batch was sent again for most customers, it held back 0 of the 105,586 planted faults. The width comes from this benchmark: at 1% it held one month in 2,000 of the batch months, where three customers had each been over-counted by about 56% for separate reasons.

One case this rule gets wrong on purpose, and on the safe side: if every event of most customers is sent exactly twice and no send log is given, the totals read as a unit of 2 and the run reports "to investigate", with the size of each difference and no amount claimed. With a send log the repeats are found event by event and confirmed. A default run does not fail on findings to investigate: `--fail-on investigate` does.

### Two faults that pull opposite ways

In 4,128 of the "stacked" months the two faults offset each other: usage lost on the way to the provider and an invoice for more than it counted, or the other way round. What the customer owes is then the difference between your records and the invoice, so the right answer is that one difference, not two findings that partly cancel. Kirbege gave it in 4,128 of them, with an amount error of 0.00 USD and 0 JPY, and said beside it that the provider's count differs from both. In 936 the two cancelled exactly and nothing is owed. These months are counted here and not under either fault in the tables.

## Under-billing and invoices

| Fault | Planted | Found | Confirmed |
|---|---|---|---|
| Event never sent to the provider | 1904 | 1904 | 98.7% |
| Sent with a smaller quantity than recorded | 4046 | 4046 | 99.5% |
| Sent under another customer | 768 | 768 | 49.9% |
| Provider counted less than it received | 2032 | 2032 | 95.0% |
| Invoice billed less than the provider counted | 3612 | 3612 | 94.9% |
| Invoice charged the wrong price for the right quantity | 4748 | 4748 | 62.7% |
| Customer with usage got no invoice | 728 | 728 | 0.0% |
| Event reached the provider after its window and was not counted | 768 | 768 | 99.5% |
| Event counted after the invoice was finalized, and billed on none | 1834 | 1834 | 99.6% |

| Decoy | Planted | Left alone |
|---|---|---|
| retry with the same identifier, which the provider dropped as a duplicate | 616 | 616 |
| event near the period end that arrived after it, inside the provider's grace period | 592 | 592 |
| prepaid credit applied correctly | 656 | 656 |
| a retry with a new identifier, cancelled at the provider before the invoice | 920 | 920 |
| an event counted twice, taken back by a negative send | 1880 | 1880 |
| an event sent with the wrong quantity, put right at the provider since | 1780 | 1780 |
| a base fee charged for the days the customer was subscribed | 422 | 422 |

A customer with usage and no invoice is potential because the invoice may not be issued yet. Prepaid credit not applied is potential because credit granted during the period, or limited to some prices, can explain it. Without a send log, a fault between your app and the provider is found, at the right amount, under the generic cause "the provider counted less (or more) than your records", because nothing shows where on the way it happened.

## What it found in Kirbege

- With a send log, a shortfall the events did not explain was reported as "investigate". Without a send log, the same shortfall was confirmed. More evidence made the finding weaker. Fixed: a shortfall against the provider's count is confirmed either way.
- A customer with usage and no invoice was reported without an amount, so it never counted in revenue at risk. Fixed: it is potential, priced at the plan.
- A retry the send log showed as accepted, and that was cancelled at the provider before the invoice, was reported twice: as a potential duplicate, and as a confirmed shortfall of the same size, because the provider's count did not hold the units the duplicate was said to add. Fixed: where the provider's count shows no excess, a send read as counted twice is withdrawn with a warning, and no shortfall is made of it.
- A count above the records was reported as "investigate" whatever its size, so a customer billed for twice their usage did not fail a scheduled run. Fixed: it is potential, with its amount.
- The same identifier counted twice stayed potential even when the provider's count was above the records by exactly those units. Fixed: the provider's count confirms it, as it confirms a shortfall.

The faults below were not found by this benchmark. A review of the code on 2026-12-15 found them, and the benchmark had no month that could show them. The look-alikes track, and the half of the other-unit months in which your app sends the other unit itself, were added for them; the version before the fixes confirms findings there that nothing planted.

- A correction already sent (a negative quantity) was added to the over-billing it corrected. Fixed: it is taken off first.
- A quantity the send log shows as wrong stayed confirmed where the provider's count held the right total. Fixed: the count decides, and the finding is withdrawn with a warning.
- Usage counted after the invoice was finalized was priced as units on top of the provider's count, which already held them, so tiers, packages and volume prices gave the wrong amount. Fixed: it is priced as the last units of that count.
- An invoice for another period (the 15th to the 15th against a calendar month) was compared with the run's count and confirmed. Fixed: that difference is to investigate, under its own cause.
- A base fee charged for part of a cycle was confirmed as a wrong fee. Fixed: the share for the days billed is expected, and any other part-cycle amount is to investigate.
- A count at a fraction of the records (tokens recorded, thousands counted), with one or two customers or with an event lost as well, was a confirmed shortfall of nearly everything. Found by a review on 2026-12-16, and the months that show it were added then. Fixed: where several customers are compared and none has totals that agree, or the only one's are not within a factor of two, nothing shows that they are in one unit, and the difference is potential.
- Quantities sent in another unit than your records were one confirmed finding per event. Fixed: one ratio across the events is one finding per customer, to investigate.
- Where the provider counted less than your records and the invoice billed more than it counted (or the other way round), both differences were reported, often both confirmed: a charge and a credit for a bill that could be right. The "stacked" months had such pairs, and this benchmark expected both halves, so it scored the wrong answer as right. Fixed in both: the difference between your records and the invoice is reported once.

## What it does not cover yet

- Timing beyond the cases above: runs before the period closes, and timestamps right on the period boundary.
- Several meters, dimensions, discounts, and plans that change during the period.
- Real provider data. Provider behaviour is checked separately, against real accounts where possible: see the provider matrix. In these months a send marked "counted" was counted: whether a provider counts a given send is the meter model's question, tested elsewhere.
- Messy inputs: exports with missing or malformed rows, and customer mappings with gaps. The command line reads these before the engine sees them, and its own tests cover them, not this benchmark.
- How often over-billing happens. The benchmark plants faults; it measures nothing about real accounts.

A perfect score here means Kirbege handles these faults in these generated months. It does not mean it is right about every billing setup.
