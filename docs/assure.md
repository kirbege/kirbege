# Compare your usage with the bill: `kirbege assure`

`assure` takes the usage your application recorded for one billing period and follows it down the chain: what was
sent, what the provider counted, what was invoiced. Each difference comes with an ID, a confidence, a priced amount,
its evidence, and how to recover it and by when. It only reads.

On Stripe with no usage export yet, [`kirbege scan`](scan.md) checks the last link of the chain with no setup.

## What you need

- **Your own record of usage** for the period. For a first run, one total per customer is enough: Kirbege writes the
  query that sums them in your database ([step 2](#2-export-the-usage)), and the rows never leave it. An export of
  rows (`customer`, `quantity` and, if you can, `timestamp` and the `id` you send to the provider) lets a run name
  the events behind each gap. Other column names are mapped in the config.
- **Read access to the provider:** for Stripe a restricted key with Read on Billing Meters, Invoices, Prices,
  Customers and Subscriptions (to tell a free trial from a loss), and if you like on Balance transaction sources (to name
  refunds made without a credit note); for the others see [providers.md](providers.md). Files work too, with no key at all. If you grant
  prepaid credit in Stripe, add Read on billing credits (credit grants and their balance transactions) so the credit
  on invoices is compared with the grants; without it the report says credit was not compared, and the rest runs.

## 1. Write the config

```bash
npx kirbege init
```

It asks for the provider, the export, the unit and how your usage names customers, and writes `kirbege.yml`,
with a section like this:

```yaml
assure:
  ledger: usage.csv                         # your export
  period: last-month
  usage: stripe                             # what the provider counted
  invoices: stripe
  customers: { stripeMetadata: account_id } # your IDs → the provider's
  allowLiveRead: true                       # consent to read live data, read-only
```

Plans come from the provider's prices with `kirbege import --from stripe`.

No key yet, or a provider with no reader? Give the provider's side as files: `usage: { file: provider-usage.csv }`
(a CSV with `customer,quantity`, one line per customer) and `invoices: { file: invoices.json }` (a JSON array of
invoices, amounts in whole minor units). The fields are listed under
[The provider's side from files](https://kirbege.com/docs/reconcile/#files), and
[examples/over-billing](../examples/over-billing/) holds a complete pair. A whole config for a first run from files,
with a usage export under your own column names and a map from your customer IDs to the provider's:

```yaml
version: 1
meter: { eventName: tokens, profile: stripe, unit: tokens }
plans:
  payg:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.00001" }   # per unit: 10 USD per million tokens
# Your export's own column names. Leave out a line whose column is already called customer, quantity, timestamp or id.
ledgerColumns:
  customer: account_id
  quantity: tokens
  timestamp: created_at
  id: event_id
  billable: not(is_internal)             # true in is_internal marks usage you do not bill
assure:
  ledger: usage.csv                       # your usage export
  period: 2026-03
  usage: { file: provider-usage.csv }     # what the provider counted
  invoices: { file: invoices.json }       # its invoices
  customers: { file: customers.csv }      # your IDs → the provider's; an accounts file with id,name,stripe_customer_id columns is one already. Leave out when your export has the provider's IDs
```

## 2. Export the usage

Start with totals. Name your usage table's columns in `kirbege.yml`:

```yaml
ledgerColumns: { customer: account_id, quantity: tokens, timestamp: created_at, id: event_id }
```

Then, on Postgres, BigQuery or Snowflake, one command sums the period per customer in the database, read-only, and
saves one line per customer:

```bash
npx kirbege ledger export --table usage_events --totals -o usage.csv
```

The connection comes from the environment, never the command line: for Postgres the connection string in
`KIRBEGE_DATABASE_URL` (or the variable `--database-url-env` names); for BigQuery and Snowflake, see
[Getting the data in](revenue-assurance.md#getting-the-data-in).

Totals are enough to find a gap between what you recorded, what the provider counted and what was invoiced, and to
price it. They cannot say which events are behind it. When a run has findings, export the rows of those customers,
and nobody else's:

```bash
npx kirbege ledger export --table usage_events --customers-from report.json -o detail.csv
```

Totals work for meters that sum or count, with the quantity in one column; a run that matches events one by one (a
send log, evidence packs) needs the rows and says so. [Totals from the warehouse](revenue-assurance.md#totals-from-the-warehouse)

Any other source works as a file you export yourself: CSV, tab-separated or JSON Lines, one row per usage event.
Check an export of rows before the first run:

```bash
npx kirbege ledger check
```

It reads the export the way `assure` will and lists what would weaken a run: columns it cannot find (with a mapping
to paste), a true/false column nothing reads that is named like a mark for usage you do not bill (`is_internal`,
`test`: without `billable: not(is_internal)` that usage is priced as owed), rows without IDs, timestamps without a time zone, customers missing from the map. It also names every
row with fewer or more cells than the header (a comma with no quotes around the value, an export cut off part-way),
which `assure` refuses, and an export with a header and no rows. `kirbege customers`
suggests the map between your customer IDs and the provider's.

## 3. Run it

```bash
npx kirbege assure -o report.json
```

The report leads with the causes, largest amount first, and keeps three kinds of finding apart:

| Confidence | What it means |
|---|---|
| `confirmed` | Provable from the inputs: an event never sent, an invoice that differs. Everything the amount depends on is known |
| `potential` | Relies on Kirbege's model of the provider's rules, on a match by customer, quantity and time, or on your records holding all of a customer's usage; or something a confirmed amount needs is not known |
| `investigate` | A difference nothing explains. Sized, never counted as exposure |

Most over-billing is `potential` because a provider total above your records is an over-charge only if your export is
complete. It is confirmed when your own data proves it, such as one event sent and counted twice, and only with
invoices from a file that gives `creditNotesMinor` on each of the customer's invoices. Read from a provider's
invoices, over-billing is at most `potential`: no reader there sees every way money goes back.
[How each direction is classed](revenue-assurance.md#confidence).

A lost amount is `confirmed` only next to an invoice that charges that customer for usage, a draft included: the
invoice is what shows that they are billed, and that no discount, prepaid credit or trial would have covered it. With
counts and no invoices, the same findings are `potential`, and each says what is not known. Nothing read by the Orb,
OpenMeter, Polar or Chargebee readers is confirmed, nor anything under volume tiers or in a run split by a
property or at a price change: those findings are `potential`, with the same amount and evidence.
[What a confirmed finding needs](revenue-assurance.md#what-a-confirmed-finding-needs).

Every finding says what to do: send the usage again before the invoice closes, cancel a duplicate, or bill or
credit by hand. The report also says which links of the chain it checked: a clean report with one link checked
says much less than one with four.

```bash
npx kirbege explain <id> -r report.json   # one finding in full
```

The exit code is 1 when a finding of at least `potential` confidence is open: the run completed, and its last line
on standard error says which findings ended it with 1. `--fail-on`, or `failOn` in
`kirbege.yml`, changes that; `kirbege init` writes `failOn: confirmed` for Stripe, Metronome and Lago (below).

## 4. Run it every day

The cheap fixes have deadlines: a provider bills a period's usage only if it arrives before the period's invoice is
finalized. `--period closing` picks the month whose invoice closes next:

```bash
npx kirbege assure --period closing
```

A scheduled job is all it takes: nothing else is deployed. The job fails, and your CI emails you, on the findings
`failOn` names. With `failOn: confirmed`, as `kirbege init` writes it for Stripe, Metronome and Lago, it fails on what
the data proves. Read from a provider, that is usage not billed: missing usage, which can be found while the period's
invoice is still a draft and sending the usage again is the cheapest fix, and an issued invoice that bills too little.
Over-billing read from a provider is never confirmed: to hear of it too, set `failOn: potential` (the default when
`failOn` is not set). [scheduled-reconciliation.yml](../examples/revenue-assurance/scheduled-reconciliation.yml) is a
ready GitHub Actions workflow that also opens an issue when a run finds new confirmed discrepancies and keeps each
finding's status between runs (`--previous`), for a private repository.

Later, when several people work the findings, add `--upload`: it sends the report, and only the report, to the
[hub](../apps/hub/README.md), which keeps the history, shows revenue at risk and emails findings that can still be
fixed before the invoice closes.

## Go further

| To | Read |
|---|---|
| See it on sample files with four planted faults | [examples/revenue-assurance](../examples/revenue-assurance/README.md) |
| See what over-billing looks like, confirmed and potential | [examples/over-billing](../examples/over-billing/README.md) |
| Match events one by one in production | [The production send log](revenue-assurance.md#the-production-send-log) |
| Try it on your own files in the browser, with nothing installed or uploaded | [kirbege.com/try](https://kirbege.com/try/) |
| Get the corrections as files to review | [The corrections, written out](revenue-assurance.md#the-corrections-written-out) |
| Price per model, per customer plan, with discounts or credits | [Pricing](revenue-assurance.md#pricing) |
| Reconcile customers who renew on different days | [Customers on different billing dates](revenue-assurance.md#customers-on-different-billing-dates) |
| Look up what a cause means | [causes.md](causes.md) |
| Look up an option | [cli.md](cli.md), or `kirbege assure --help` |

Everything else `assure` reads, reports and writes is in the [assure reference](revenue-assurance.md).
