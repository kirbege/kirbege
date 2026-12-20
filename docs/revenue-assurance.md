# Assure reference

Everything `kirbege assure` reads, reports and writes. For a first run, start with [Compare your usage with the bill:
`assure`](assure.md); with Stripe and no usage export yet, [`scan`](scan.md). Worked example:
[examples/revenue-assurance](../examples/revenue-assurance/README.md): four planted faults worth $300 under-billed
and $120 over-billed (confirmed), plus $180 of potential over-billing. For over-billing alone:
[examples/over-billing](../examples/over-billing/README.md).

## The four layers

> **Guides:** quick starts for Stripe and Metronome, exporting usage (with SQL), mapping customer IDs, the config
> reference, running it daily, the production send log and troubleshooting are on
> [kirbege.com/guides](https://kirbege.com/guides/) (source: `apps/website/guides/`).

`assure` reconciles four layers of the same usage for one billing period and lists each discrepancy it finds with a
stable ID, a confidence, a priced impact and its evidence:

1. **usage**: your ledger (`--ledger`: see [Your usage ledger](#your-usage-ledger), plus optional `id` and `billable` columns)
2. **sent**: what your app sent (`--recording`); with ledger IDs equal to the provider identifiers, events are matched one by one
3. **counted**: what the provider counted (`--usage-from <provider>`, or a `--provider-usage` file)
4. **invoiced**: the invoices (`--invoices-from <provider>`, or `--invoices` with normalized JSON, amounts in
   integer minor units). Stripe lines are matched to plans through their `stripe` links, and each line keeps its
   own period, since Stripe bills usage in arrears and fees in advance on the same invoice. Two invoices are reported
   as duplicates only when they bill the same subscription (`subscription`, optional) and the same price on each
   line (`priceRef`), with the same quantities, amounts and periods: give them in an `--invoices` file if a customer
   can have two subscriptions that bill alike. An invoice in the file whose `status` is `void`, `voided`, `deleted` or
   `cancelled` is left out, with a warning that names it. `creditNotesMinor` on an invoice in the file says what was
   given back on it since, in any way (`0` for nothing): over-billing is confirmed only where each of the customer's
   invoices says `0` ([what a confirmed finding needs](#what-a-confirmed-finding-needs)).

Put the sources in the config and a run needs no flags:

```yaml
# kirbege.yml
assure:
  ledger: usage.csv                         # your export: customer, quantity, timestamp, id
  period: last-month                        # or closing, this-month, 2026-01, 2026-01-15, 2026-01-01..2026-02-01 (UTC)
  usage: stripe                             # what the provider counted: any of the seven (lago, orb, ...) or { file: ... }
  invoices: stripe
  customers: { stripeMetadata: account_id } # your IDs → Stripe's (or { file: customers.csv })
  allowLiveRead: true                       # consent to read live data, read-only
  failOn: confirmed                         # fail on what the data proves; potential: also on over-billing from a provider
```

`failOn: confirmed` is what `kirbege init` writes for Stripe, Metronome and Lago. A run then fails on usage the data
proves was not billed, which can be found while the period's invoice is still a draft. Over-billing read from a
provider is never confirmed ([why](#what-a-confirmed-finding-needs)): to fail on it as well, set `failOn: potential`.

```bash
npx kirbege ledger check      # before the first run: columns, IDs, timestamps, period, mapping
npx kirbege assure            # reads kirbege.yml; flags such as --period 2026-01 override it
```

### Before the first run: `ledger check`

**Before the first run,** `kirbege ledger check` reads the export the way `assure` will and lists what would
weaken or break a reconciliation:
- which column each field comes from, and a true/false column nothing reads that is named like a mark for usage you
  do not bill (`is_internal`, `test`, `free`, `sandbox`, `demo`) or usage you do (`chargeable`, `paid`): every row
  then counts as billable, so the check gives the `billable` line that reads it, and `assure` warns of the same;
- rows without IDs, and identifiers shared by several rows;
- quantities that aren't numbers, and timestamps without a timezone or in milliseconds;
- rows outside the period;
- customers missing from the map, and values with no plan;
- with Stripe, its meter limits: values with more than 15 significant digits (Stripe rejects them from API version
  2026-04-22.preview) and customers with more than 100 dimension combinations on one meter.

When it cannot find a field, it suggests a `ledgerColumns` mapping from the column names and values, to check and
paste into the config. The mapping reads any schema without changing the export; each field is a column or a small
expression, evaluated in exact decimals and never run as code:

```yaml
ledgerColumns:
  customer: tenant_uuid                  # or payload.account: a field inside a JSON column
  quantity: input_tokens + output_tokens # + - * /; a division that never ends is rounded half-even to 12 places
  timestamp: ms(event_ts)                # or seconds(col), or a time column
  id: '"req_" + request_id'              # the identifier exactly as your app sends it
  billable: not(is_internal)
```

`kirbege ledger sql --dialect postgres|bigquery|snowflake|mysql --table <name> --period last-month` then writes the
export query: the columns the mapping reads, the period filtered in UTC with exact bounds, and times as ISO-8601 in
UTC. It prints the query and how to run it; it runs nothing. The Postgres and MySQL queries are tested against real
servers in another timezone; BigQuery and Snowflake follow their documentation.

On Postgres, a column or table created with a capital letter in its name (`startTime`, `LiteLLM_SpendLogs`: Prisma,
Sequelize and TypeORM name them this way) is only found when the name is quoted. Write such a name exactly as it
was created and the query quotes it. A name written in lower case is left as it is. A token table priced by model,
with LiteLLM's spend log as the worked case, is in
[examples/token-ledger](../examples/token-ledger/README.md).

### Totals from the warehouse

**Leave the rows in the warehouse.** `--totals` (on `ledger sql` and `ledger export`) sums in the database instead:
one line per customer (and pricing dimension value), with the number of rows it stands for and the exact repeats
among them (same customer, quantity and time, and the same ID where there is one), which stay a potential finding as they are when the rows are
read. `assure --ledger` reads that file like any export and gives the same totals and findings as it gives from the
rows; a test runs both ways on a real Postgres and compares them. It works for meters that sum or count, with the
customer in one column and the quantity in one column (optionally times or divided by a number, as in
`tokens / 1000`); anything else is refused with the reason, never approximated. Checks that compare events one by
one (a send log, evidence packs, Stripe's error reports) need rows, so `assure` refuses totals for those and says
so.

A totals file has the export's own columns (the customer, the quantity summed, any pricing dimension, and in the time
column the latest time of the rows) and four of Kirbege's: `kirbege_rows`, the rows the line stands for;
`kirbege_first_time`, the earliest time among them; `kirbege_repeat_rows` and `kirbege_repeat_quantity`, the exact
repeats among them and their quantity. A file with a `kirbege_rows` column is read as totals. Without
`kirbege_first_time`, when a customer's usage began is not known: where their invoice bills only part of the period,
a shortfall on it may be usage from the rest of the period, and it is not confirmed.

For the rows behind the findings, and nobody else's:

```
kirbege ledger export --table usage_events --totals -o totals.csv
kirbege assure --ledger totals.csv -o report.json
kirbege ledger export --table usage_events --customers-from report.json -o detail.csv
```

The second export names only the customers with an open finding in the report (up to 5,000).

### The provider's count from the warehouse

**The provider's side from the warehouse too.** `kirbege ledger provider-sql --provider stripe|metronome|orb
--dialect bigquery|snowflake|postgres --meter <id>` writes the query that reads what the provider counted, per
customer, from the provider's own export in your warehouse: the Stripe Data Pipeline's hourly meter summaries,
Metronome's exported events (counted, or summed by `--property`), or the quantity on Orb's exported invoice lines
(Orb exports no usage table, so that is what Orb billed, not what it counted). `--schema` names the schema or dataset
the export is delivered to: needed for Metronome and Orb, `STRIPE` by default for Stripe (`stripe` on BigQuery). For
Orb, `--table` names the table that holds its "Invoice Line Item Billing" export, and `--customer-table` the one that
holds its "Customer" export, so that customers come out under your own IDs (`external_customer_id`) instead of
Orb's. Save the result and pass it as `--provider-usage`. These queries are written from each provider's documentation (read 2026-12-10) and say so in
their first lines: the SQL is tested on Postgres against tables built from the documented columns, and has not
been run against a real export. Check one on a period you already know before relying on it. Contract terms and
invoices are not read from the warehouse yet. With Orb, a customer with an invoice line that crosses the edge of the
period gets no row: how much of that line belongs to the period is not known, so the run reports their usage as not
compared.

`kirbege providers [name]` prints the provider verification matrix: for each provider, what counts as a duplicate, the
time limits, batches, cancellation, when the invoice closes and what Kirbege reads, each marked verified, from
source, from docs, per account or unknown. A test keeps it in step with the meter profiles; the site renders it at `/providers/`.

With a recording, it also reports what share of your IDs were actually sent. It exits 1 when something must be
fixed.

### Customer IDs

**Customer IDs.** Usage recorded under your own IDs (account, user, workspace) is compared through a map: a CSV
(`--customer-map`, columns such as `account_id,stripe_customer_id`), or a metadata key on each Stripe customer
that holds your ID (`--stripe-customer-metadata account_id`). Findings use your IDs. A customer with usage but no
provider customer is reported as `unmapped_customer` to investigate, never as a confirmed loss. In the CSV, put an ID
that contains a comma in double quotes (`"Acme, Inc",cus_123`); a row with more cells than the header is refused.

All the same settings are flags as well, for example:

```bash
npx kirbege assure --ledger ledger.csv -c billing.yml --period 2026-01 \
  --recording recording.jsonl --provider-usage provider-usage.csv --invoices invoices.json -o report.json
```

It finds missing usage (never sent, or dropped by the provider), duplicates, wrong quantities, usage billed to the
wrong customer, late usage, usage billed but not in the ledger, invoice quantities that differ from the provider's
count, invoices priced differently from the plan, unbilled overages and missing invoices.

## Your usage ledger

`kirbege assure` compares the usage your application recorded with what the provider counted and
invoiced, customer by customer. The ledger is CSV with a header (`customer`, `quantity`, optional `timestamp`; common
aliases accepted), tab-separated (as `mysql --batch` writes it) or JSON Lines; columns with other names are mapped
with `ledgerColumns` (below). `kirbege ledger check` reports problems in a ledger before the first run.

## Getting the data in

- **Write the ledger from your app** instead of exporting it: `createUsageLedger` (in `@kirbege/recorder`) appends
  one line per billable event, before it is sent, with the identifier you send. With the production send log beside
  it, `assure` matches records and requests by ID with no export query. Write the customer ID you send to the provider,
  or give `assure` a customer map (`kirbege customers`): where the two name a customer differently, nothing says that they
  are one, and their usage is reported to investigate instead of compared. A crash after the
  ledger write and before the request shows up as "never sent"; a crash after the request and before the send log's
  line does not, as long as `assure` also has the provider's count, which shows the event arrived. `record()` resolves when the operating system has the line, which survives your
  process dying; pass `durable: true` (or call `ledger.sync()`) to force lines to the disk so they survive a power
  loss too. A write that fails rejects `record()`, and `flush()` after it.

  ```js
  import { createSendLog, createUsageLedger } from '@kirbege/recorder';
  const ledger = createUsageLedger({ file: 'logs/ledger-{month}.jsonl' });
  await ledger.record({ id, customer: 'cus_A1', quantity: '1500' }); // then send it for that customer, with identifier: id
  // kirbege.yml: assure: { ledger: "logs/ledger-{month}.jsonl", recording: "logs/usage-{month}.jsonl" }
  ```

  `{month}` is a UTC month, and `assure` and `costs` read the file of every month the period touches: one from 15
  January to 15 February is in two. One that is missing stops the run, since its usage would read as never recorded.
  A row that two files hold exactly the same is counted once. The send log of the month after is read too when it is
  there, for what was sent just after the period ended.
- **Or export it from your database:** `kirbege ledger export --table usage_events` runs the `ledger sql` query
  read-only: Postgres in a read-only transaction (checked against a real Postgres 16), BigQuery after a free dry run that
  refuses anything but a single SELECT, Snowflake as one statement (both tested against the drivers' interfaces, not yet
  a live warehouse; `npm install @google-cloud/bigquery` or `snowflake-sdk`). For MySQL, `ledger sql` prints the query.
  Use a user with read access to that table only. With `--totals` the database sums per customer and the rows stay
  where they are (see "Leave the rows in the warehouse" above). Credentials come from the environment, never the
  command line:
  - Postgres: the connection string in `KIRBEGE_DATABASE_URL`, or in the variable `--database-url-env` names.
  - BigQuery: the client library's default credentials, with the project from `GOOGLE_CLOUD_PROJECT` if set; the
    dataset's location from `--location` or `BIGQUERY_LOCATION` (`EU`, say), if it needs one.
  - Snowflake: `SNOWFLAKE_ACCOUNT` and `SNOWFLAKE_USER`, and `SNOWFLAKE_PRIVATE_KEY_PATH` (a key file, preferred, with
    `SNOWFLAKE_PRIVATE_KEY_PASSPHRASE` if it is encrypted) or `SNOWFLAKE_PASSWORD`; optionally `SNOWFLAKE_ROLE`,
    `SNOWFLAKE_WAREHOUSE`, `SNOWFLAKE_DATABASE` and `SNOWFLAKE_SCHEMA`.
- **Customer IDs:** `kirbege customers` compares your IDs with every field on the provider's customers
  (Stripe metadata, email, name; Metronome ingest aliases, external IDs) and prints the config line or writes the map.
  It prints field names and counts, never emails or names.
- **Stripe's refused events:** `assure.stripeMeterErrors: stripe` reads Stripe's meter error reports from the API (GET
  only) instead of a saved file.
- **Large exports:** the ledger is read from disk in chunks. A run without a send log sums rows while reading, so
  memory follows the number of customers: 5 million rows (242 MB) took 20 s and 196 MB.

## What it reads, and how

### Live data, read-only

`--allow-live-read` lets the commands that only read (`assure`, `scan`, `scan --drafts`,
`drift --from stripe`, `import --from stripe`) read live data. Stripe: only a restricted `rk_live_` key (Read on Billing Meters,
Invoices, Prices and Customers, on Subscriptions to tell a free trial, and if you like on Balance transaction sources to name refunds); a live secret key is always refused, and anything but GET is refused before it is sent.
Metronome (`METRONOME_API_TOKEN`): tokens look the same in sandbox and production, so every token needs the flag;
only GETs and a fixed list of read-only queries (usage, prices, contracts) are sent. Plans link with
`metronome: { billableMetric, product }`, and ledger customers are matched by ingest alias. Nothing writes to a live
account, and nothing is sent to Kirbege.

### The production send log

Tests have recordings; production can have a send log. Wrap the provider
SDK's fetch with `createSendLog` from `@kirbege/recorder`:

```js
import { createSendLog } from '@kirbege/recorder';
const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient(createSendLog({ file: 'logs/usage-{date}.jsonl' })) });
```

Each usage request appends one line with its identifier, customer, value, timestamp and the outcome
(accepted, rejected, failed, unknown). It records no keys, no headers and no other fields. Pass the log as
`--recording` (or `assure.recording`): every finding names its event. A request the provider refused (`rejected`,
a 4xx) is read as sent and not counted. One it failed (`failed`, a 5xx) or left unanswered (`unknown`: a timeout,
a dropped connection) is read as sent with nothing known of what became of it, unless a later send of the same
identifier was accepted: [what that means for a finding](#events-stripe-refused). Apps in other languages can
write the same JSON Lines format.

One run reads one history. A send log that holds requests for two providers (an app that reports to both during a
migration) is read for the run's provider, the one `meter.profile` names, and a warning says the others were left
out. A recorder file that holds several sessions needs `--recording-session <name>` (or `assure.recordingSession`):
each session is a separate account, and they are never read as one.

The send log is best effort by design: a line is written after the request finishes, never holds the request up,
and a write that fails is reported once and dropped. So a line shows that a request was sent; a missing line shows
nothing by itself. `assure` reads it that way. An event your ledger has and the log lacks is a **confirmed**
"never sent" only as far as the provider's count (or the invoice) is short by it too. When the provider counted
everything, the gap is in the log: nothing is reported as lost, and a warning says how many events the log is
missing. When the count is short by less than the missing events, they are **potential**, because a total cannot
say which of them arrived. With a send log and no provider count or invoice, there is nothing to check the log
against, and a missing event is reported as never sent. The usage ledger is the durable record; give `assure` the
provider's count whenever you can.

Stripe's v2 API (`/v2/billing/meter_event_stream`, `/v2/billing/meter_events`) is logged too, one line per
request with its events. Stripe answers a v2 request before it checks the events, so `accepted` on a v2 line means
received, not counted: add `--stripe-meter-errors` to learn what Stripe refused afterwards. A send log whose
requests went to another provider than the file's `meter.profile` is refused (an unset profile means Stripe).

### The provider's own event list (Lago)

A send log says what your app sent. Lago can also list the events it holds (`GET /api/v1/events`), which is
stronger evidence: no model has to predict whether an event was counted. Turned into the recording format, the list
lets `assure` name the event without any change to your app: an event Lago holds twice under two identifiers, one
it holds with another quantity, one your records lack, and one of yours it does not hold.

This recipe is written from Lago's API reference (OpenAPI 1.58.0, read 2026-12-14). The conversion below was run
on a response shaped as that reference describes; it has not been run against a Lago instance. The request is a
GET that you run yourself; Kirbege reads the file.

```sh
# 1. Page through the events of one metric for the period. The key needs read access to events.
page=1; : > lago-events.jsonl
while [ -n "$page" ]; do
  curl -sS --fail-with-body -G "$LAGO_API_URL/api/v1/events" -H "Authorization: Bearer $LAGO_API_KEY" \
    --data-urlencode "code=tokens" \
    --data-urlencode "timestamp_from=2026-11-01T00:00:00Z" --data-urlencode "timestamp_to=2026-12-01T00:00:00Z" \
    --data-urlencode "per_page=200" --data-urlencode "page=$page" > lago-page.json
  # 2. One recording line per event. Lago lists a time as ISO 8601 and takes it as unix seconds: turn it back.
  jq -c --slurpfile customers subscriptions.json '.events[] | {
      provider: "lago", sentAt: (.created_at // .timestamp),
      body: { event: {
        transaction_id, external_subscription_id, code, properties,
        external_customer_id: ($customers[0][.external_subscription_id] // .external_subscription_id),
        timestamp: (.timestamp | (sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601 | tostring) + ((capture("(?<ms>\\.[0-9]+)Z$").ms) // ""))
      } } }' lago-page.json >> lago-events.jsonl
  page=$(jq -r '.meta.next_page // empty' lago-page.json)
done
# 3. The list is complete only if the two numbers agree.
echo "$(wc -l < lago-events.jsonl) lines; Lago says $(jq .meta.total_count lago-page.json)"

kirbege assure --recording lago-events.jsonl --quantity-property tokens
```

- **Customers.** The list names the subscription, not your customer ID. `subscriptions.json` maps one to the other
  (`{"sub_1": "acct_1"}`; `{}` where your records use the subscription ID).
- **Identifiers.** Your export's `id` column must hold the `transaction_id` your app sends. Lago deduplicates it
  together with the subscription; a send is matched under the `transaction_id` alone, and under the pair only
  where one `transaction_id` is used on two subscriptions.
- **What the words mean here.** The file is read as a send log, so the report says "never sent" for an event of
  yours that Lago's list does not hold, and "sent" for one it holds. The provider's count still decides what is
  confirmed, as with any send log.
- **Not stated by Lago's reference:** whether the two time bounds are inclusive, how long events are kept, and
  whether an event Lago refused is listed. A row at the edge of the period does no harm: the period is taken from
  each event's own time. Check the line count against `total_count` before trusting a clean result.

Orb documents finding events by ID; no recipe is written for it yet. The Stripe and Metronome pages read on
2026-12-14 document no list of the events they hold, so a send log is the only event-level evidence there.

### Events Stripe refused

Stripe refuses an invalid v1 meter event at once (HTTP 400 or 404, measured in test
mode), and the send log records that as `rejected`. An answer of 500 and up, a 408, a 409 or a request with no answer
at all does not say whether the event was counted: it is potential until the provider's count or the invoice shows
the event missing (confirmed) or there (no finding). The v2 stream accepts first and reports invalid events
asynchronously (`v1.billing.meter.error_report_triggered` and `v1.billing.meter.no_meter_found`, through a
Workbench event destination). Save the fetched events (JSON or JSON Lines) and pass them as
`--stripe-meter-errors` (or `assure.stripeMeterErrors`). Each event in your send log whose identifier Stripe
reported is marked rejected with Stripe's code and message, and becomes a **confirmed** finding with Stripe's
report as the evidence, where Kirbege's model would have predicted it counted. Error reports carry samples
only; for every invalid event, export Stripe Sigma's or Data Pipeline's invalid-events table as CSV with
`identifier` and `error_code` columns and pass that instead. Only attempts up to the end of a report's
validation window are marked, so a corrected resend under the same identifier is not. A CSV gives no times: as many sends
of an identifier are marked as the file lists, the first to arrive first, and the finding is potential while a later
send may have been accepted. (Checked in
test mode against a real error report for an unknown customer, which was read with no changes:
[stripe-verification.md](stripe-verification.md). The other error codes follow Stripe's documentation.)

## Reading the findings

### Confidence

`confirmed` is provable from the inputs (an event never sent, an invoice that differs), with
[everything the amount depends on known](#what-a-confirmed-finding-needs). `potential` relies on Kirbege's model of the
provider's rules, a heuristic match, or something the inputs do not show.
`investigate` is a difference nothing explains: it is sized but never counted as exposure.

The two directions are not classed alike, and each finding says what it rests on.

| | Usage not billed | A customer billed for more than they used |
|---|---|---|
| **Confirmed** | The provider counted or invoiced less than your records hold, and an invoice that charges this customer for usage shows no discount or credit that would have covered it | Your own data proves it without assuming your export is complete: an event your records mark as not billable was sent and counted; a quantity above the one recorded under the same identifier; a price above the plan; an invoice quantity above both the provider's own count for the same period and your records; the same identifier counted more often than your records hold it, where the provider's count is above your records by at least those units. And the invoices come from a file that says nothing was given back on them since: over-billing read from a provider's invoices is at most potential ([below](#what-a-confirmed-finding-needs)) |
| **Potential** | A drop the provider's rules predict and its count has not shown yet; an invoice not issued yet | It is true only if your records hold all of the customer's billable usage: the provider counted more than your records; an event your records lack; a retry under a new identifier; a second invoice for the period |
| **Investigate** | Rows with no time; a difference only the model's own count shows | Most customers are billed at one common ratio of their records; a customer your export has no row for; an event from an earlier period counted in this one, where the send log shows it; an invoice that bills another period than the one the run reads |

A row in your records is evidence that usage happened. A row your records lack is weak evidence that it did not:
an export can be filtered, cut at the edges of the period, or fed by a second sender. Acting on a wrong over-billing
finding means crediting a customer money they owed, so a count above your records is never confirmed on its own.

#### What a confirmed finding needs

Every finding starts as `potential`. It becomes `confirmed` only when each of these is known, and says in its evidence
what is not (`notKnown` in the JSON report lists them):

| | Usage lost before the bill | Usage counted that was not used | Invoice quantity too low | Invoice quantity too high | Price or fee too low | Price or fee too high |
|---|---|---|---|---|---|---|
| `customer`: both sides name this customer alike | ✓ | ✓ | | | | |
| `unit`: both sides count in one unit, the one the plan's price is for | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `time`: your records give a time for all of their usage | ✓ | ✓ | | | | |
| `counted`: the provider's count was read in full | ✓ | ✓ | ✓ | ✓ | | |
| `subscribed`: they were billed at the time of the usage (not in a trial, or between subscriptions) | ✓ | | ✓ | | | |
| `elsewhere`: no charge read for them could be this usage, on its own or billed by hand since | ✓ | | | | | |
| `charged`: an invoice charges for the usage | | ✓ | | | | |
| `invoiced`: no line was left out that could be it, and no charge made by hand since comes to it | | | ✓ | | ✓ | |
| `final`: the invoice is issued (not a draft or pending), and the period's invoices are all made | | | ✓ | ✓ | ✓ | ✓ |
| `plan`: which plan they are on | | | | | ✓ | ✓ |
| `discount`: nothing was taken off their invoices | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `credit`: no prepaid credit paid for it | ✓ | | ✓ | | ✓ | |
| `given_back`: nothing was given back since, in any way | | ✓ | | ✓ | | ✓ |
| `whole`: with everything else confirmed for them, it is no more than they owe, or are owed, in all | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `reader`: the provider's data was read by a reader that has run against a real account | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `pricing`: the usage is not priced by volume, the run is not split by a property or a price change, and the invoice is in the plan's currency and charges the usage in money, not credits or another unit | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

What this means for a run:

- **With counts and no invoices, a lost amount is `potential`.** Only an invoice that charges the customer for usage
  shows that they are billed, and that no discount, prepaid credit or trial would have covered it. An event lost before
  the invoice exists is still listed to send again: that the count is wrong is certain, what it changes on the bill is not.
- **A draft or pending invoice makes what is wrong on it `potential`:** its quantity, price, fee or minimum can still
  change. Usage missing from the provider's count does not need the invoice to be final: next to a draft that charges the
  customer for usage it can be confirmed, while it can still be sent the normal way.
- **A discount or prepaid credit on a customer's invoices makes amounts about them `potential`.** Under a 20% coupon,
  10.00 of lost usage is worth 8.00, and Kirbege prices with the plan alone. A discount you state in `customerTerms`, or a
  balance in `credits` or read from the provider, does the same, whether or not the invoice shows it. Where a run is
  split by a property or at a price change, what came off the whole invoice counts for each part.
- **The unit is shown by the data.** At least one customer whose usage is the same on both sides, or an event the send
  log shows was sent as recorded, shows that both count in one unit. One customer with only totals shows nothing of it.
  An invoice can count in a unit of its own (a price that divides the quantity): one that charges the plan's price for its
  quantity, or bills the quantity your records or the count hold, shows that it does not.
  And the provider has to say that its meter adds up, or counts, what your records do
  ([how a meter counts](providers.md)): a largest value can equal one customer's records by chance.
- **A customer's confirmed amounts are never more than they owe, or are owed, in all.** That is the plan's charge for your
  records less what they were invoiced. Two findings can each be right about their own part and come to more: an invoice
  for 200 units at no charge lacks 20.00 at 0.10, and a customer whose records hold 150 owes 15.00. What goes beyond it is
  `potential`, and its evidence gives both amounts.
- **A provider nobody has run Kirbege against confirms nothing.** Stripe, Metronome and Lago were read from a real account.
  The other readers are written from the provider's documentation, so nothing read from Orb, OpenMeter, Polar or
  Chargebee is confirmed until one has. The same finding is reported as `potential`, with its amount and evidence, and its
  events are listed to check first instead of written to send again. Read from a file, the same data can confirm.
- **Nor does pricing where a difference may not be worth what it looks like.** With `volume` tiers more units can cost less,
  so too few units billed can be too much money. In a run split by a property (a price per model, say) or at a price change,
  the parts share one invoice, with its discounts and credit. Everything found there is `potential`.
- **With `failOn: confirmed`, such a run never fails.** It says so in its warnings. Set `failOn: potential`.
- **What a provider's reader does not read is not known.** Credit notes on Metronome, Lago and OpenMeter
  invoices are not read, so over-billing found there is not confirmed.
- **Over-billing on a Stripe invoice is never confirmed.** The invoice can be wrong and the money back already: by a credit
  note or a refund, which are read and named, or by a balance credit, a credit on a later invoice or a dispute the customer
  won, which are not. The finding has its amount and evidence, is `potential`, and says to look for these before crediting
  anyone. Orb and Chargebee do not show a refund made where the payment was taken, so it is the same on their paid invoices.
- **A shortfall may have been billed by hand since,** which changes neither the count nor the invoice it was missing from.
  On Stripe, Lago and Metronome, and in an invoice file, the charges made apart from the plan are read: invoice items,
  one-off invoices, scheduled charges. Where they come to exactly a finding's amount, or to all that the customer lacks
  (with what was given back, where an invoice was credited and billed again), the finding is `potential` and names them.
  One of another amount made after the period is named beside the finding, which keeps its class: check it before you bill. Lago's and
  Metronome's are read as their documentation describes them. An invoice item that is on no invoice yet is not seen.
- **A customer invoiced in another currency than the plan's has no amounts.** One price can be sold in several currencies,
  at an amount of its own in each. Missing units are reported as units, `potential`, with the two currencies in the evidence.
- **A usage line with no quantity is compared by its amount,** and only where it bills this period's time alone.
- **Over-billing is confirmed only from an invoice file that says what was given back.** Give each invoice
  `creditNotesMinor`, what was given back on it since it was issued, in any of those ways, in minor units (`0` for
  nothing). Over-billing of a customer can be confirmed only where each of their invoices in the file has it, and it is
  `0`. Without it the finding is `potential`; above `0` it is `potential` and names the amount, which may be for this.
  The other facts in the table still apply: a count above your records needs an invoice with a usage line (`charged`),
  and a quantity or price above it an issued invoice (`final`). Read from any provider's invoices, over-billing is at
  most `potential`, for the reasons above. The count beside the file can still come from Stripe, Metronome or Lago.

**The provider's count tests the send log, both ways.** A send log says what your app sent and what the provider
answered; whether the provider counted an event is still a prediction. Where the provider's count is read, it
decides: a count above your records by the units of a repeated send stands behind that finding, and confirms a
repeat under the same identifier. A count that shows no excess withdraws it with a warning (the provider did not
count it, or it was cancelled since), and no shortfall is made of its units. The count has to show it on its own. A
repeat and a shortfall the send log alone predicts for the same customer (an event it lacks, a send it reads as
dropped) can cancel out in a count that equals your records: neither is then confirmed, each stays potential, and
its evidence says what it rests on. The same holds for a wrong quantity or a wrong customer in the send log: if the
provider's count already equals your records, someone put it right since, and the finding is withdrawn with a
warning; if the count shows only part of it, it is potential. And all of a customer's findings from the send log are
held to the count together: what is confirmed never exceeds the difference between your records and that count. Where
a quantity sent too low and a repeat would cancel out in a count that equals your records, both are potential. A
correction your app sent (a negative quantity) is
taken off what it corrects before anything is reported.

**What is owed is the difference between your records and the invoice.** The provider's count stands between the two
and says where a difference arose, so it is normally compared with each of them in turn. It is not always between them
in size: records of 150, a count of 100 and an invoice for 150 would be 50 units lost and 50 billed too many, on a
bill that is right. So each customer is judged on the middle one of the three:

| Records | Count | Invoice | Reported |
|---|---|---|---|
| 150 | 120 | 100 | 30 units not counted, and 20 more not invoiced |
| 150 | 100 | 150 | Nothing owed |
| 150 | 100 | 120 | 30 units not billed: your records against the invoice |
| 100 | 80 | 130 | 30 units billed too many: the invoice against your records |

In the last three the count bears out neither of the others. One finding to investigate says so, with no amount, and
names the events that explain the count. Where the invoice shows a charge and no quantity (Polar), the charge is
compared with the price of each total; one that is the price of neither leaves both sides potential. And where invoices
were read and the customer has none for the period, over-billing is potential: nothing shows that they were charged.

**One ratio for most customers.** Usage lost or added event by event moves each customer by its own amount. When at
least three customers, and at least four in five of those compared, are billed at one ratio of their records
(within 0.1%), the two sides are counting different things: a unit, a multiplier on the provider's price or meter, a
filter on one side. Their differences are then reported to investigate under one cause, with a warning at the top of
the report, and no amount is claimed in either direction. One case reads the same way and is not a unit: every
event of every customer sent exactly twice, with no send log given. A send log tells the two apart;
`--fail-on investigate` makes a scheduled job fail on either. The same is looked for inside the send log: when at
least three events, and four in five of those compared, were sent at one ratio of the quantity recorded, that is
one finding per customer to investigate, not a wrong quantity per event.

**An invoice for another period.** An invoice from the 15th to the 15th cannot be held against a count for the
calendar month. Where an invoice's usage lines cover another period than the run's, the difference is to investigate
under its own cause. `--customer-periods invoices` reads each customer over their own billing period and compares like
with like.

**A base fee the plan does not fully describe.** A plan names one fee. An invoice that bills it for three seats is held
against three, and the report says that how many are owed is not checked. Three seats at another price, two fee lines
(one may be support, or a second product), an exact multiple of the fee with no quantity, or a fee for longer than the
period are to investigate. One fee at another price is confirmed. A minimum charge is treated the same way: a top-up line
for longer than the period is to investigate.

**A base fee or a minimum of another subscription.** A fee or a top-up is this plan's when it is on an invoice that bills
the usage, or belongs to the same subscription. Another subscription's is not compared, and does not count towards this
plan's minimum. Where nothing says whose a fee is, or the fees are on several invoices, a difference is to investigate.
A fee the plan does not name, or one on another invoice, may or may not count towards the minimum: a top-up that is right
either way is no finding, and one that fits neither is potential.

**A base fee for part of a cycle.** A customer who joins on the 16th pays part of the month. Where the fee line's
period is shorter than a whole number of months, the share for those days is what is expected, and no finding is made
for it. Any other amount is to investigate: providers count days, or seconds, in their own way.

**Several events under one identifier.** The provider keeps one and drops the rest. Which one it kept is read from the
send log: customer, quantity and time say which event each send was, never the order they are listed in. A send that
fits none of them is potential.

### Money

Each customer's usage findings are priced one after another from the billed usage, so tiers apply where
the units fall and the parts add up exactly to `price(ledger) − price(billed)`. The confirmed ones are priced first,
then the potential ones, then those to investigate: a confirmed amount never depends on one that may not hold. The
method is written on each finding.

**A minimum charge.** The customer pays at least the minimum, so a price that is wrong below it changes nothing in the
total: the top-up makes up for it. Each difference in price, base fee or top-up is therefore what it changes in the
total. Where that is nothing, no finding is made and a warning names the wrong price, which will matter on an invoice
above the minimum. Where the top-up is still to come, the difference is potential.
[Priced by value](#priced-per-model-or-tier), a minimum may be due on every value's charges together or on each value's
own. The plans do not say, so the invoice's top-up does: one that fits either is right, and one that fits neither is
potential. Where no invoice shows it, what depends on it is potential too, at the smaller amount. A base fee of a
customer with no invoice is counted once.

**Decimals.** Providers write some currencies with different decimals (1,000 krónur is `100000` at Stripe and `1000` at
Lago). Each reader says how its provider writes them, and amounts are converted to the plan's before they are compared
([the table](pricing-engine.md#currency-codes-and-minor-units)).

### Grouped by cause

One bug usually produces many findings. Each finding records what produced it, such as
`never_sent`, `shared_identifier`, `retry_new_identifier` or `dropped:rejected:too_old`. Findings with the same
cause form one group, and the report leads with the groups, largest money first. Each group has a title
("13 identifiers were each used by several events, so the extra events were dropped"), its confirmed and potential
totals, and advice on the fix. The JSON report has `groups`; each finding has `cause` and `group`.

### Chain coverage

Every report says which links of the chain it checked (recorded → sent, sent → counted,
counted → invoiced, before the invoice closes), as "3 of 4 links checked, 1 in part". A clean report with one
link checked says much less than one with four.

### In your words

Set `meter.unit` ("tokens", "GPU-hours") and every sentence uses it. Add a `name` column to
the export or the customer map and findings show "Acme Robotics (acct_1)"; names are for display only and are
never sent anywhere. The report states what it compared, and what it didn't, under the summary. Each finding
based on the provider's rules says whether those rules are confirmed in test mode (Stripe) or come from
documentation.

## Recovering

### How to recover, and by when

Every finding says what to do and, when there is a cheap path, its deadline:
- **resend:** send the usage again before the period's invoice closes and before the provider's age limit
  (Stripe 35 days);
- **cancel:** cancel a duplicate within Stripe's 24 hours of receiving it;
- **a negative quantity,** after that window and before the invoice is finalized: on a meter that adds events up,
  at a provider whose meter accepts a negative quantity (Kirbege's profiles for Stripe, Metronome, Lago, Orb,
  OpenMeter and Polar do), an event of the same quantity with the sign reversed takes the usage off the period's
  total. The advice names it only for such a meter. It is wrong for a meter that keeps the last or the largest
  value, and Stripe bills a period whose total is below zero as zero;
- **otherwise:** bill it by hand (an invoice item) or credit the customer.

A finding that is not confirmed never reads as an instruction. For usage not billed the advice starts "confirm it
with the provider first"; for an over-charge it starts "check it before crediting anyone", because what is unproven
there is usually your own records, not the provider's count.

### Before the invoice closes

Providers bill a period's usage only if it arrives before the period's invoice is
finalized (Stripe: one hour after the period ends by default, up to 72 hours; Metronome: 24 hours by default; Orb:
12 hours by default; Lago: the account's grace period; set yours with `meter.lateArrivalGraceSeconds`). After that, usage sent for the period is never billed and
every fix is by hand. So each report says:
- **when the invoice closes,** and how long is left;
- **what can still be fixed the normal way** before then (events to send, duplicates to cancel), soonest deadline
  first. A customer whose invoice is already finalized (a first invoice, a mid-period one) is left out, since
  usage sent for it now is not billed;
- **events not in the send log yet:** an event newer than the send log's last event, and younger than the slowest
  delivery seen, may still be on its way. It is reported as potential ("not yet sent"), never as a confirmed loss;
- **delivery time to the provider:** median, 95th percentile and slowest, from when the usage happened to when
  the provider received it. When 5% of events take longer than the grace period, it says how much of each period's
  usage is routinely too late for its invoice, and how to fix it.

`--period closing` picks the month whose invoice closes next: last month until its invoice closes, then this
month. Scheduled every hour (or every 15 minutes in the grace hour), `assure --period closing --upload` catches
lost usage while it can still be sent, and the hub emails each fixable finding once with its deadline.

### The corrections, written out

`--corrections out/` (or `assure.corrections`) writes them as files to review:
`resend.jsonl` holds the events to send again, each line exactly the request body the provider's ingest API
takes (Stripe, Metronome, Orb, Polar, OpenMeter), with its ledger ID as the identifier, so sending it twice
bills once. (Where the provider has used that identifier for another event, it would drop this one as a duplicate. So an
event it counted for the wrong customer is sent under `<id>:corrected`, and one whose identifier other customers' events
share under `<id>:corrected:<customer>`, the same every time.) Where the config prices each value of a field (`dimension`), the event carries it: as its name for
`event_name`, otherwise as a property. An event whose value the ledger does not give, or whose quantity would go in a
property Kirbege does not know (set `--quantity-property`), is listed to do by hand. `cancel.jsonl` holds cancellations (Stripe) and deprecations (Orb), and `charges.csv` the amounts to
bill or credit by hand. `CORRECTIONS.md` gives the totals, the deadlines and the result of checking the resend
file against the provider's rules as if sent now. Confirmed findings become corrections. So does a potential one in
`resend.jsonl` or `cancel.jsonl` where the count is proven wrong and only what it changes on the bill is not (an event
lost before the invoice exists, say): its amount is given apart, as potential, and never added to the confirmed one.
Charges and credits are written for confirmed findings only. The other potential findings are listed to confirm
first, because acting on a wrong prediction can bill twice. A credit for a customer who already had
credit notes on the period's invoices is listed to do by hand, with their amount: they may have been for the same thing.
**Kirbege sends nothing.**
Where the provider has its own tool for the fix, the files are shaped for it, and `CORRECTIONS.md` ends with that
provider's tools, their limits and the documentation each comes from:
- **Orb:** an event older than Orb's grace period (12 hours, or the meter's `maxEventAgeDays`) cannot be sent
  the normal way, so it goes to `backfill.jsonl`: one backfill per customer and span of at most 31 days, with the
  request body that creates it and its events in batches of 500. An event Orb counted with the wrong quantity goes
  to `amend.jsonl` (the replacement body, to complete with the event's other properties). A duplicate is advised
  as a deprecation until the period's invoice is issued.
- **Metronome:** `preview.jsonl` holds the missing events as request bodies for Metronome's preview endpoint,
  which prices a draft invoice with them without recording anything, so you can see the effect before sending.
- **Stripe and Metronome, after the invoice closed:** the advice names Stripe's invoice revision (open invoices
  only; subscription invoices in public preview) and Metronome's void-and-regenerate beside the manual charge.
- A wrong quantity at any other provider is listed to do by hand with the difference to send under a new
  identifier: sending the event again under its own identifier is dropped as a duplicate, or counted on top.
- Different events that share one identifier are listed to do by hand: the provider would keep the first and drop the
  rest. A row your export holds twice is written once.

These shapes follow each provider's documentation (read 2026-12-10); none has been sent to a provider's sandbox by
Kirbege, and the files hold request bodies only, with the endpoint for each named in `CORRECTIONS.md`. Lago needs the
subscription for each event, which the ledger lacks, so Lago resends are listed to do by hand. On the hub,
**Charges to bill (CSV)** gives finance the same `charges.csv` for all open, confirmed findings. It leaves out, and names,
the credits that credit notes may already have given, findings with a decision waiting for approval, findings whose
amount was partly decided on another one, and findings that another one contradicts. With `--upload` (and no `--previous`), the CLI's own
`charges.csv` leaves out the last three as well, and lists them to do by hand with the reason. Resends come only
from the CLI, since the hub never holds usage data.

### Outcomes

Settled findings are reported by outcome, the measures a revenue-assurance team reports upward:
prevented (usage corrected before the invoice), billed after the invoice, credited back and written off.
Recovered amounts are what people recorded as actually recovered; written-off money counts confirmed findings
only. Billed after and credited count as recovered only with the provider's document: the invoice, invoice item
or credit note ID (`reference` on the resolution). Without one they are listed apart, as recorded without a
document, and not counted. Prevented needs none and stays an estimate. Over-billing stopped before the invoice went
out is counted on its own: it brings in no revenue, so it is never part of what was recovered. The totals are never
added.

### Tracking

`--previous report.json` keeps each finding's status (`resolved`, `ignored`, `investigating`), marks
new findings and lists open findings that went away. A finding of a customer the run could not read or price in full
(no usage or price read for them, an invoice that is a draft or could not be read, usage on a line matched to no plan)
was not looked at again, so it is not listed as gone (the report names those customers, and the hub keeps their
findings open). A customer who had usage in the previous report, has none
now and is still invoiced gets a `usage_stopped` finding to investigate: an export or meter that went quiet. No
usage at all while customers are invoiced is a warning on its own. A finding marked resolved as **usage corrected** that the
provider still bills wrongly (its count still differs from your ledger) is **reopened**: it is listed first under
"Marked fixed, but the bill is still wrong", with the amount and whether it is not billed or over-billed, and the hub emails about it once. Only the provider's own count decides this:
a resend made outside your send log never shows in the recording, so without provider usage Kirbege keeps it
resolved and warns that it can't check.

A finding settled with an amount (billed after the invoice, credited or written off) settles that amount. When a later run
finds more, the report has two: the settled part, as it was, and a new, open finding for the rest, such as "50 USD more since
this was settled". On the hub it is listed, totaled and alerted like any other, and can be settled in turn. The totals and the
table by cause in a report hold open findings only.

`--fail-on confirmed|potential|investigate|never` sets when
it exits 1. `--markdown report.md` writes a summary for a CI job summary, an issue or an email.

## Pricing

### Priced per model or tier

Add a `dimension` section to the config (`key: model`, and a plan per value) and
each value is reconciled with its own plan, provider totals and invoice lines. The key is a ledger column, and
in recordings a Metronome property, a Stripe payload key or `event_name` (one Stripe meter per value).
Metronome totals are read grouped by the key, and Stripe totals from each value's meter. Findings name the value.

A value with no plan (a model added since the config was written) does not stop the run. Each customer who used it
gets a finding to investigate (`unpriced_usage`) with the units recorded: not priced, not compared with what was
billed, and not counted as exposure. The other values are reconciled as usual. Add the value's plan and run again.

Two things to know. A finding to investigate does not fail a run at the default `--fail-on potential`, so a
scheduled job stays green while a model has no plan: read the report's "Not compared" list, or run with
`--fail-on investigate`. And when no value in the period's data has a plan at all, the run stops with an error:
the config does not fit the data (a wrong `key`, or plan names spelled differently from the values), and a run that
compares nothing must not pass for a clean one.

### Plans per customer

Each customer is priced with the plan its invoices bill, or the one given in `--customer-plans plans.csv`
(`customer,plan`); others use `--plan`. One currency per run.

The plan is read from an invoice only where it says one. When several plans in the config are billed under the same
metric, product or price, what else the invoice says narrows it down: Lago's plan code (`lago: { planCode }`), or the fee
billed beside the usage. Where that leaves more than one, or the invoices bill two plans for the period, the customer is
**not priced**: their usage is still compared, what is found has no amount, and the report names them under "Not
compared" with the plans it could be. Name theirs with `--customer-plans`.

Where the plans are counted in different places (a meter each), each customer's count is read where their own plan says.

**Several subscriptions.** Lago, Orb and Chargebee count and price each subscription on its own,
so tiers, an allowance, a minimum and a base fee start again on every one. A customer billed on several is priced that
way where what each counted is known. Which of them a missing event belongs to is not known, so on a plan with tiers, an
allowance or a minimum, a finding about units has no amount. On a plain price per unit it makes no difference.

### Customers on different billing dates

For customers who renew on different days, set `assure.customerPeriods: invoices` (or `--customer-periods invoices`):
each customer is reconciled in the billing period their invoice covers, of the periods that ended inside `--period`,
with one report a period. Offline, a CSV with `customer,start,end` does the same; a `*` row covers everyone not
listed. With several periods, every file the run writes (report, summary, corrections, evidence) has its period in its
name, whether the path is given on the command line or in the config, and the last line lists them. Periods read from
invoices start and end on whole minutes.

**Invoices that are not final.** A fee is usually billed at the start of a period and its usage after the end, so for
most of the period the only invoice is for the fee. Usage missing from the invoices is therefore reported only once
they should all be there:

- Before the period ends, and for the provider's grace period after it (an hour for Stripe, a day for Metronome;
  `meter.lateArrivalGraceSeconds` sets yours), it is not invoiced yet. The report lists those customers under "Not
  compared".
- When a provider has an invoice for the period that Kirbege does not compare (a draft, one that is pending or failed,
  amounts it cannot read), the report names it, and usage missing from that customer's other invoices is not reported
  as unbilled. Run again when it is final.
- Stripe's and Metronome's drafts are read, and so is an invoice in an `--invoices` file whose `status` is `draft` or
  `pending`. A quantity, price, base fee or minimum on one that differs is **potential**, since it can still change,
  and nothing is proposed to bill or credit: correct the price before it is final. Usage missing from the provider's
  count is not on the invoice, and a draft does not hold it back: it can be confirmed, and sent before the invoice closes.

**Usage on an invoice that cannot be placed.** An invoice can bill the usage on a line the run cannot match. Such a line
is never read as 0 units:

- **A usage line under a price, metric or product no plan is linked to** (an old price before a plan change, a new one
  the config does not name yet), or, when pricing by a dimension, a line that does not say which value it bills. If it
  is the customer's only usage line, or it bills the same meter, usage missing from the other lines is not reported as
  unbilled, and the report names the line under "Not compared". If what it bills is not known and another line is
  matched, the shortfall is **potential**. If it bills another meter or metric than the matched line, it changes
  nothing. Link the price, or give the line its value, and run again. With Stripe the price is read to tell which
  meter it bills; with Polar, the order's product is.
- **A usage line that runs across the period's edge** (the 15th to the 15th, in a run for a calendar month) is named,
  and usage missing from that customer's other invoices is not reported as unbilled.
- **Usage lines that cover only part of the period** (the subscription started on the 10th): usage from before it may
  not be billable, so a shortfall is `other_period_invoice`, **to investigate**. It stays confirmed when all the usage
  in your records falls inside the time the lines cover.
- **Usage from a time nobody was billed for** (a free trial, the days after a subscription was cancelled, by the invoices
  or by the provider's own dates) that the provider did not count is to investigate too. Usage missing from inside the billed time stays confirmed.

For the last two, run each customer on their own billing period ([above](#customers-on-different-billing-dates)).

**A contract or a price that could not be read** (a Metronome contract may override the plan's price) leaves that
customer's price unknown: their usage is still compared, and nothing priced with the plan is confirmed for them.

What can be wrong already is still reported: usage the provider has not counted, and an invoice for more than it
counted. An invoiced customer whose usage nobody gave (the usage export lacks them, and so do your records) is
`provider_unread`, **to investigate**, with no amount.

## Several meters, price changes and discounts

- **Several meters** (input and output tokens, requests): `dimension: { key: event_name, plans: { api_tokens: tokens,
  api_requests: requests } }`, one plan per meter with its own provider link. Stripe reads one meter per plan;
  Metronome one billable metric per plan, and each event type's quantity from its own metric. Your ledger needs an
  `event_name` column. Each meter is priced on its own.
- **A price change during a period:** `priceChanges: [{ from: "2026-12-15T00:00:00Z", plan: v2 }]` (midnight UTC).
  Usage is split by event time and each part priced with the plan in force, as Metronome bills a rate change
  (verified in a sandbox: one invoice line per rate). Supported with Stripe, Metronome and files. Stripe bills
  the part before a change when the change is made, so usage for that part has to reach the meter before it (measured
  in test mode: [stripe-verification.md](stripe-verification.md#draft-invoices-and-price-changes-2026-12-05-roadmap-v8-and-v2)).
- **Agreed discounts:** `--customer-terms terms.csv` (`customer,discount_percent`) checks the invoices' discount lines
  against each customer's agreed percentage of their charges. A difference is **potential**, since a coupon may apply
  to some lines only.
- **Prepaid credit:** `--credits credits.csv` (`customer,balance[,expires_at]`, balance at the start of the period in
  major units) checks that invoices use the balance on usage charges, after the discounts on the usage, up to the
  balance. Where an invoice also bills a fee and does not say how much of a discount is off the usage, the credit is not
  compared, and the report says so. The same goes for an invoice that does not say what credit paid for
  ([by provider](providers.md)). More is
  `credit_overapplied` (revenue given away), less is `credit_not_applied` (the customer paid for covered usage). Both
  **potential**: credit granted during the period, or limited to some prices, can explain them.
- **Prepaid credit read from the provider.** Without `--credits`, two providers give the balances themselves:
  - **Stripe** (`invoices: stripe`): each customer's credit grants and the grants' ledger
    (`GET /v1/billing/credit_grants` and `GET /v1/billing/credit_balance_transactions`; a restricted key needs read
    access to billing credits, and without it the report says credit was not compared). Kirbege works out what the
    grants held when the invoice was finalized, before that invoice used any, and compares it with the credit on the
    invoice. Usage billed while a grant had credit the invoice could use is `credit_not_applied`, **potential**. A
    customer who paid for usage while holding credit that Stripe's rules kept from the invoice (a grant in another
    currency, one that takes effect after the invoice's period, one limited to other prices) is `credit_held_back`,
    **to investigate**, with the rule: the grant may be meant that way. A grant in another currency is named in its
    own currency and added to no amount. Stripe cannot use more than a grant holds, so
    more credit on the invoice than Kirbege reads from the grants is never a finding: that customer is listed as not
    compared. So are a draft invoice (Stripe applies credit at finalization), invoices covering different periods,
    and a grant limited to some of the prices an invoice bills usage on. The check says nothing about whether a
    grant's amount is the one you agreed with the customer; `--credits` checks that. Built from Stripe's documentation
    and published type definitions (read 2026-12-14) and run end to end in test mode on 2026-12-15
    ([what Stripe did, case by case](stripe-verification.md#billing-credits-credit-grants-2026-12-15-roadmap-v4)). The
    reading still checks itself (the credit the grants' ledger says an invoice used must be the credit on the invoice)
    and compares nothing for a customer where the two differ.
  - **Metronome** (`invoices: metronome`): the prepaid commits and credits of each customer's contract, from the
    contract's ledger, as before.
- **Usage charged in a custom pricing unit (Metronome).** Usage priced in a unit that is not money is paid from
  commits in that unit, and what is left is converted to money on a conversion line. Kirbege keeps the quantity of
  such a line and compares it with your records and Metronome's count, so usage counted above your records is still
  found. It reads none of the amounts in the unit as money: the charge, the draw-down of commits in the unit and the
  conversion are not compared, findings for that customer are not priced with the plan, and the report says so.
  That customer's minimum charge, agreed discount, prepaid credit and commitments are not checked either: each is worked out from
  the usage charge in money, and there is none.
  Run in a Metronome sandbox on 2026-12-15, on draft invoices
  ([what the lines look like](metronome-verification.md#custom-pricing-units-15-december-2026-roadmap-v4)): the
  quantities were compared as described. Comparing the amounts is not built.
- **Evidence packs:** `--evidence packs/` writes per customer a Markdown summary (usage by day, sent, counted, every
  invoice line, the differences) and a CSV of every event with its SHA-256. One customer per file, other customers' IDs
  masked: ready for a customer who disputes a charge. `--evidence-for acme` limits it to some customers. Where part of a
  customer's billing was not read (a draft, an invoice still to come, a price that is not known), the pack says that the
  comparison is not complete, not that billing matches.
- **Audit trail:** every report records what it was made from, so someone else (a controller, an auditor) can
  re-perform it: each input with its SHA-256 and record count (files by name, API reads by what was read, never a
  local path), the parameters (period, plan, rules, Kirbege version), control totals, and ties that check the
  per-customer rows add up to the totals. In `audit` in the JSON, an Audit section in Markdown, one line in the text
  report. A failing tie is shown, never hidden: don't rely on the report until it is explained.
- **Accuracy:** `npm run accuracy` measures Kirbege on generated billing months with planted faults and writes
  [docs/accuracy.md](accuracy.md); CI fails if the results get worse.

## Running it and sharing the result

### On a schedule

[scheduled-reconciliation.yml](../examples/revenue-assurance/scheduled-reconciliation.yml) runs it
daily in GitHub Actions, keeps statuses between runs and opens an issue when new confirmed discrepancies appear.

### The report file, for your own tools

`assure -o report.json` (or `--json`) writes the whole report as one JSON document, version 1. It is the interface
between Kirbege and everything that reads its results: `explain`, `--previous`, the MCP server and the hub read it,
and so can a tool of yours (a close checklist, a load into the warehouse, a ticket per finding) with nothing else
deployed.

- **Its schema** is [report.schema.json](report.schema.json), a JSON Schema generated from the one definition in
  `@kirbege/core` (`reportSchema`); a test fails when the two differ.
- **A finding keeps its `id`** (`disc_` and 16 hex digits) from run to run for as long as it is the same finding, so
  a tool can follow one across reports.
- **Money is exact:** `impact.amountMinor` is an integer in the currency's minor units, `impact.amount` the same as a
  decimal string, and both are `null` for a finding with no price.
- **Confidence stays apart:** `confidence` is `confirmed`, `potential` or `investigate`. Never add amounts across
  them; `summary` already holds each total on its own.
- **Version 1 only grows.** A later release may add a category, a cause, an evidence kind, a recovery action or an
  optional field: show a value you do not know by its name, and ignore a field you do not know. Removing or renaming
  a field, or changing what one means, takes version 2, which the hub accepts next to version 1 for at least one
  release.

```bash
# The open confirmed findings as CSV, for a spreadsheet or a finance tool.
jq -r '.discrepancies[] | select(.confidence == "confirmed" and .status == "open")
       | [.id, .customer, .category, .impact.direction, .impact.amount, .impact.currency] | @csv' report.json
```

### Hub (hosted, early access)

`--upload` sends the report, and only the report, to the Kirbege hub
(`KIRBEGE_HUB_URL`, `KIRBEGE_HUB_TOKEN`). The hub keeps run history and a revenue-at-risk dashboard (confirmed and potential kept apart, each open finding on one recovery path: before the invoice closes, confirm first, bill by hand, credit back; every number links to its findings; `GET /api/v1/exposure` returns the same numbers), emails new confirmed
findings, and applies statuses set there to the next run. A run that fails before uploading is reported to the
hub, a project that stops receiving reports raises a missing-run alert, findings that can still be fixed before
the invoice closes are emailed once with their deadline (and shown on the overview), and alerts also go to Slack. See
[apps/hub](../apps/hub/README.md). Also opt-in: `--evidence <dir> --upload-evidence` stores the evidence packs in
the hub (one per customer, checked against their SHA-256, never changed, every read audited). That sends those
customers' usage events, which `--upload` alone never does. Optional, off by default: the **hosted scan**, where the hub scans Stripe itself.
Live accounts connect through the Kirbege Stripe App (OAuth, read-only permissions the customer approves and can
revoke in Stripe; the hub keeps only an encrypted refresh token); a pasted key is accepted for test mode only. See
[apps/stripe-app](../apps/stripe-app/README.md).

### Read-only MCP server

`npx @kirbege/mcp --report report.json` (or `--hub` with the hub's URL and token)
lets an assistant list findings, read revenue at risk and explain a finding in Kirbege's own words. It never
computes an amount or raises a confidence, and it changes nothing. See [packages/mcp](../packages/mcp/README.md).

### Try it without installing

The website's Try it page runs the same engine on your files in the browser.
