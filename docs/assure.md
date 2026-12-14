# Find usage you did not bill: `kirbege assure`

`assure` takes the usage your application recorded for one billing period and follows it down the chain: what was
sent, what the provider counted, what was invoiced. Each difference comes with an ID, a confidence, a priced amount,
its evidence, and how to recover it and by when. It only reads.

On Stripe with no usage export yet, [`kirbege scan`](scan.md) checks the last link of the chain with no setup.

## What you need

- **Your own record of usage** for the period: a CSV, tab-separated or JSON Lines export with `customer`, `quantity`
  and, if you can, `timestamp` and the `id` you send to the provider. Other column names are mapped in the config.
- **Read access to the provider:** for Stripe a restricted key with Read on Billing Meters, Invoices, Prices and
  Customers; for the others see [providers.md](providers.md). Files work too, with no key at all.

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

## 2. Check the export

```bash
npx kirbege ledger check
```

It reads the export the way `assure` will and lists what would weaken a run: columns it cannot find (with a mapping
to paste), rows without IDs, timestamps without a time zone, customers missing from the map. `kirbege customers`
suggests the map between your customer IDs and the provider's.

## 3. Run it

```bash
npx kirbege assure -o report.json
```

The report leads with the causes, largest amount first, and keeps three kinds of finding apart:

| Confidence | What it means |
|---|---|
| `confirmed` | Provable from the inputs: an event never sent, an invoice that differs |
| `potential` | Relies on Kirbege's model of the provider's rules, or a match by customer, quantity and time, until the provider's totals confirm it |
| `investigate` | A difference nothing explains. Sized, never counted as exposure |

Every finding says what to do: send the usage again before the invoice closes, cancel a duplicate, or bill or
credit by hand. The report also says which links of the chain it checked: a clean report with one link checked
says much less than one with four.

```bash
npx kirbege explain <id> -r report.json   # one finding in full
```

The exit code is 1 when a finding of at least `potential` confidence is open (`--fail-on` changes that).

## 4. Run it every day

The cheap fixes have deadlines: a provider bills a period's usage only if it arrives before the period's invoice is
finalized. `--period closing` picks the month whose invoice closes next:

```bash
npx kirbege assure --period closing --upload
```

`--upload` sends the report, and only the report, to the hub, which keeps the history, shows revenue at risk and
emails findings that can still be fixed before the invoice closes. A ready GitHub Actions workflow:
[scheduled-reconciliation.yml](../examples/revenue-assurance/scheduled-reconciliation.yml).

## Go further

| To | Read |
|---|---|
| See it on sample files with four planted faults | [examples/revenue-assurance](../examples/revenue-assurance/README.md) |
| Match events one by one in production | [The production send log](revenue-assurance.md#the-production-send-log) |
| Leave the rows in the warehouse and send totals | [Totals from the warehouse](revenue-assurance.md#totals-from-the-warehouse) |
| Get the corrections as files to review | [The corrections, written out](revenue-assurance.md#the-corrections-written-out) |
| Price per model, per customer plan, with discounts or credits | [Pricing](revenue-assurance.md#pricing) |
| Reconcile customers who renew on different days | [Customers on different billing dates](revenue-assurance.md#customers-on-different-billing-dates) |
| Look up what a cause means | [causes.md](causes.md) |
| Look up an option | [cli.md](cli.md), or `kirbege assure --help` |

Everything else `assure` reads, reports and writes is in the [assure reference](revenue-assurance.md).
