# Providers

What Kirbege reads from each billing provider, how each reader was built, and how far each provider's rules have been verified. `kirbege providers [name]` prints the full verification matrix (what counts as a duplicate, time limits, batches, cancellation, invoice close), each fact marked verified, from source, from docs, per account or unknown.

The same facts, one rule per row, are in **[provider-rules.yaml](provider-rules.yaml)**, the machine-readable
provenance table. Each rule gives the value Kirbege models (`stripe.future_skew: 5m`), the meter field to override
it with, how far it is verified (`experiment`, `provider-source`, `provider-doc`, `account` or `none`), its sources (the
recorded run, the documentation URL, or the provider's repository at a commit) and when it was last checked. Rules the
model knowingly departs from carry a `model_gap`. The file is generated from `packages/core/src/providers-matrix.ts`
by `npm run provenance`, and a test fails when the two disagree; `providerRules()` in `@kirbege/core` returns the
same list. Scheduled jobs that re-check these rules against the providers' documentation are in
[provider-checks/](provider-checks/README.md).

| | Stripe | Metronome | Lago | Orb | OpenMeter | Polar | Chargebee | 3scale |
|---|---|---|---|---|---|---|---|---|
| `assure`: usage totals read from the API | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `assure`: invoices read from the API | ✓ | ✓ | ✓ | ✓ | ✓ (OpenMeter Billing) | ✓ (orders; no quantities) | ✓ | ✓ |
| `assure`: prepaid credit read from the API | ✓ (credit grants) | ✓ (contract commits and credits) | — | — | — | — | — | — |
| Test data recognised without consent | test keys | — | — | — | — | sandbox | `-test` sites | — |
| Recorder and send log | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | — |
| Event rules (`meter.profile`) | ✓, confirmed in test mode | ✓, most confirmed in a sandbox | ✓, measured on a real Lago | ✓, from docs | ✓, from source | ✓, from source | — | — |
| Verified against a real account | ✓ test mode | ✓ sandbox | ✓ self-hosted | — | — | — | — | — |

Set the source in the config (`assure: { usage: lago, invoices: lago }`) or with `--usage-from <provider>` and
`--invoices-from <provider>`, and link each plan to where its usage is counted:

```yaml
plans:
  pro:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.002" }
    lago: { billableMetric: api_calls }            # or: orb: { billableMetric: <id> }
                                                   #     openmeter: { meter: tokens }
                                                   #     polar: { meter: <meter id>, price: <metered price id> }
                                                   #     chargebee: { itemPrice: tokens-USD-monthly }
                                                   #     threescale: { metric: hits }
```

Keys come from the environment: `LAGO_API_KEY` (+ `LAGO_API_URL` self-hosted), `ORB_API_KEY`,
`OPENMETER_API_KEY` (+ `OPENMETER_URL` self-hosted), `POLAR_ACCESS_TOKEN` (`POLAR_API_URL=https://sandbox-api.polar.sh`
for the sandbox), `CHARGEBEE_API_KEY` and `CHARGEBEE_SITE`, `THREESCALE_ACCESS_TOKEN` and `THREESCALE_ADMIN_URL`. All six readers send GET requests only, need
`allowLiveRead` unless the address proves test data, retry rate limits, and never print the key.
`STRIPE_API_URL` and `METRONOME_API_URL` (and `ORB_API_URL`) send a provider's requests to another address, such as a
proxy or a local stand-in; the CLI says so when one is set, by its host alone. Every provider address must use https
(plain http only for localhost), so a key is never sent unencrypted, and is a host and a path only: one with a user
name, a password, a query or a fragment is refused. A redirect from a provider is refused, not followed: the key goes
only to the address it was given. If a self-hosted address answers with a redirect (http to https, or to another
path), set the address it redirects to.

**Usage billed by the quarter or the year.** A run of one month also lists the invoices made, or begun, up to 400 days
from it, so one that bills the month with others is seen. It does not say how much of it is this month's, so that
customer's usage is not compared with the invoice.

**Lago: which invoice usage is read from.** Lago's past usage has an entry for each invoice, not for each period, so each
entry's invoice is looked up. Usage billed ahead at a threshold (progressive billing) is left out, because the period's own
invoice bills all of it. A charge with a minimum of its own has a second fee for the difference ("true-up"), which Lago also
counts as one unit: the unit is taken off, and the amount is compared with the plan's `minimumCharge`. Beside a fee, a
charge's minimum is on the usage alone, which a plan here cannot say: `import` and `drift` refuse it. A customer whose usage is billed in advance, event by event, or whose invoice Lago does not show,
is named and not compared. Read in Lago's source (v1.57.0), not run against one.

**Orb: threshold invoices.** Each bills the subscription's usage so far when it reaches an amount, and the period's own
invoice bills all of it and takes them off. Only that one is compared. Until it is issued, or where what it takes off is not
what they billed, the customer is named and not compared. A price in a currency of the account's own (credits) has its
quantity compared and not its amount. From Orb's documentation (read 2026-12-16), not run against an account.

**Minimums on the usage alone.** Orb can set a minimum on one usage price, and OpenMeter's minimum commitment is on one
feature. Each tops up that usage, and the base fee does not count towards it, so the top-up is compared with the plan's
`minimumCharge` less the usage. An Orb minimum over the whole invoice is compared with the fee counted in. A minimum on
another metric or feature is on the invoice, and is not this plan's. From both providers' API specifications (read
2026-12-16), not run against an account.

**Chargebee: how an item counts, and when a subscription was active.** The item says whether it bills the sum, the last or
the highest of its usage records (`usage_calculation`), so the item price and the item are read too. Records from outside
the subscription's active time (before it started, in a trial, while it was paused, after it was cancelled) are left out and
named. A customer who has such records from a time when another of their subscriptions was billed is not compared: your
records do not say which usage is which. With invoices and no usage read, a trial is not seen. From Chargebee's OpenAPI
specification (read 2026-12-16), not run against a site.

**3scale: free trials.** 3scale bills no usage of an application in a trial. The API does not say when a trial ends, so it is
worked out as 3scale does it: the application's creation and the trial days of its plan. Usage before that day is left out
and named; a customer with another application that was billed meanwhile is not compared, and neither is one whose plan
cannot be read. An application moved to another plan keeps the trial of its first plan, which the API does not show: the
plan it is on now is the one read, so check the dates of such a customer yourself. Read in 3scale's source (porta,
0fb2ef9), not run against one.

**Stripe: free trials.** Stripe does not bill usage recorded in a trial, though the meter counts it. Where a line charges
nothing, the invoice is read once more with its subscription, for the trial's dates: such a customer's invoice is not
compared, and usage missing from the trial is to investigate. A restricted key needs Read on Subscriptions for this;
without it the report says so and confirms nothing on that line. From Stripe's documentation (read 2026-12-16), not
measured.

**OpenMeter: the customer with exactly this key.** OpenMeter's filter matches a part of the key, in any case, so a search
for `cus_1` also returns `cus_10`. Only the customer whose key is the same is read; without one, the report says that
their invoices could not be read. From OpenMeter's API specification (read 2026-12-16), not run against an account.

**Meters whose days do not add up.** Usage is added up by the day where the meter takes a sum or a count. A meter that
takes the largest, the smallest, the latest, the average or the unique values has one figure for the period: OpenMeter is
asked for it, and Polar's `total` is read. Orb gives one figure for all of the time asked for, which is the one compared.
Polar's daily figures are of whole UTC days, so a period that starts or ends
inside one is not compared, unless the meter is an average or a unique count. From the providers' specifications and source
(read 2026-12-16 and 2026-12-17), not run against an account.

**How a meter counts.** Your records are added up (or counted, or the last one taken: `meter.aggregation`). A meter that
takes the largest value, or counts unique ones, gives a number those are not comparable with: 30 daily peaks of 100 GB add
up to 3,000, and the meter says 100. So each run asks the provider how the meter counts (Stripe's
`default_aggregation`, Lago's and Metronome's `aggregation_type`, OpenMeter's `aggregation`, Polar's `func`, Chargebee's
`usage_calculation`; a 3scale metric always adds up). Orb does not say, so its days are read as well: where they do not add
up to its one figure, it is not a sum, and is not compared. Where they do, it may be a sum, a count or a number of unique
values. A meter that counts in another way is named in a warning and its count
is not compared; a Lago metric that is `recurring` is one of them. Where the provider does not say (a Metronome metric
written in SQL, any Orb metric, a key that may not read the meter), the difference is `potential`.

**Providers nobody has run Kirbege against.** Orb, OpenMeter, Polar, Chargebee and 3scale (the last row of the table
above) are read as their documentation or source says. Until a reader has run against a real account, what it finds is at
most `potential`, with the same amount and evidence, and nothing read there is written to a file to send again. So
`failOn: confirmed` never fails a run that reads only from them, and the run says so.

**Credit notes made after an invoice** are read with Stripe's, Orb's and Chargebee's invoices, and refunds with Polar's
orders: the report lists them to investigate, and an over-billing of that customer is left out of `charges.csv`, since it may be credited already. A
Chargebee credit note that writes an unpaid invoice off is not one of them. Lago's invoices show only the credit used on
them. Credit notes made for a Metronome, Lago, OpenMeter or 3scale invoice are not read, and the report says so: check for
one before you credit. Over-billing found on those invoices is `potential` for that reason, never `confirmed`.

**Money given back without a credit note.** On Stripe a payment can be refunded with nothing on the invoice to show it, and
money also goes back as a balance credit, as a credit on a later invoice or by a dispute the customer wins. Kirbege reads
no endpoint that shows all of these, so over-billing on a Stripe invoice is always `potential`. `assure` does look for
refunds of paid invoices (`GET /v1/balance_transactions` and `GET /v1/invoice_payments`) and says how much was refunded; a
restricted key needs Read on Balance transaction sources for that, and without it the run is the same but for that line. Orb
and Chargebee take payments through another company, and say that a refund made there is not recorded unless somebody enters
it: over-billing on their paid invoices is always `potential` too. From the providers' documentation (read 2026-12-17). The
two Stripe requests were run in test mode, on an account with no refund.

**Usage billed by hand since.** Where a shortfall was billed on an invoice item (Stripe), a one-off invoice (Lago) or a
scheduled charge (Metronome), in the period or since, the same shortfall is found by the next run. A charge of exactly that
amount makes the finding `potential`
([what a confirmed finding needs](revenue-assurance.md#what-a-confirmed-finding-needs)). Lago's and Metronome's are read
from their documentation, and were not run against an account that has one.

**3scale's deductions.** 3scale's
invoices also show neither discounts nor prepaid credit, so a lost amount there is `potential` too
([what a confirmed finding needs](revenue-assurance.md#what-a-confirmed-finding-needs)).

**Deductions from a whole invoice.** A coupon, a discount or a credit note is often for an invoice that bills more than
the period (usage of one month beside the next month's fee). Only its part for this period's lines counts here: as the
provider gives it for each line (Stripe's `discount_amounts`, Lago's `precise_coupons_amount_cents`), or by the lines'
amounts where it does not (Lago's credit notes, Polar). Where a provider says which charge a discount is taken off (Stripe,
Orb, OpenMeter, Chargebee), what is off the usage is kept apart from what is off a fee. An Orb maximum takes off what is above the cap, as a discount
does; an Orb invoice with a kind of adjustment Kirbege does not know is named and not compared. Tax that is inside
Stripe's prices is not added to the lines again. Read in the providers' documentation and Lago's source (v1.57.0), not
run against an account.

**Prepaid credit.** With `invoices: stripe`, the customers' credit grants and their ledger are read too; a restricted
key needs Read on billing credits, and without it the report says credit was not compared. With `invoices: metronome`,
the prepaid commits and credits come from each customer's contract. For any provider, `--credits` gives the balances
from a file instead, and the credit the invoices used is read from each line (Orb, OpenMeter, Chargebee) or from the
invoice (Lago, where it bills nothing but this usage). Where an invoice does not say what credit paid for (Polar, 3scale,
credit notes), the report says so and compares none. [What is compared](revenue-assurance.md#several-meters-price-changes-and-discounts).

These six readers are built from each provider's published OpenAPI specification, official SDK or (3scale) source code and tested
against fakes of those shapes; each file states what it inferred. Lago's has also been run against a self-hosted Lago
([open-source-verification.md](open-source-verification.md)). Verify any of the others against your own sandbox before
relying on it. Polar orders show usage charges without quantities, so they are priced at what Polar's meter
counted. An order item under a price no plan names is looked up on its product, to tell a fee from usage: a token
without `products:read` still works, and such an item is then treated as possible usage, with a warning. Lago, OpenMeter, Polar and Chargebee key customers by your own IDs; Orb by `external_customer_id`.

## Verification against the real providers

- Stripe: [stripe-verification.md](stripe-verification.md) (`kirbege stripe probe`, test mode)
- Metronome: [metronome-verification.md](metronome-verification.md) (sandbox)
- How every provider claim is checked and re-run: [verification.md](verification.md)
