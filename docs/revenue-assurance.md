# Assure reference

Everything `kirbege assure` reads, reports and writes. For a first run, start with [Find usage you did not bill:
`assure`](assure.md); with Stripe and no usage export yet, [`scan`](scan.md). Worked example:
[examples/revenue-assurance](../examples/revenue-assurance/README.md): four planted faults worth $300 under-billed
and $120 over-billed (confirmed), plus $180 of potential over-billing.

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
   can have two subscriptions that bill alike.

Put the sources in the config and a run needs no flags:

```yaml
# kirbege.yml
assure:
  ledger: usage.csv                         # your export: customer, quantity, timestamp, id
  period: last-month                        # or closing, this-month, 2026-01, 2026-01-15, 2026-01-01..2026-02-01 (UTC)
  usage: stripe                             # what the provider counted: stripe, metronome or { file: ... }
  invoices: stripe
  customers: { stripeMetadata: account_id } # your IDs → Stripe's (or { file: customers.csv })
  allowLiveRead: true                       # consent to read live data, read-only
  failOn: confirmed
```

```bash
npx kirbege ledger check      # before the first run: columns, IDs, timestamps, period, mapping
npx kirbege assure            # reads kirbege.yml; flags such as --period 2026-01 override it
```

### Before the first run: `ledger check`

**Before the first run,** `kirbege ledger check` reads the export the way `assure` will and lists what would
weaken or break a reconciliation:
- which column each field comes from;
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

### Totals from the warehouse

**Leave the rows in the warehouse.** `--totals` (on `ledger sql` and `ledger export`) sums in the database instead:
one line per customer (and pricing dimension value), with the number of rows it stands for and the exact repeats
among them (same ID, customer, quantity and time), which stay a potential finding as they are when the rows are
read. `assure --ledger` reads that file like any export and gives the same totals and findings as it gives from the
rows; a test runs both ways on a real Postgres and compares them. It works for meters that sum or count, with the
customer in one column and the quantity in one column (optionally times or divided by a number, as in
`tokens / 1000`); anything else is refused with the reason, never approximated. Checks that compare events one by
one (a send log, evidence packs, Stripe's error reports) need rows, so `assure` refuses totals for those and says
so. For the rows behind the findings, and nobody else's:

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
(Orb exports no usage table, so that is what Orb billed, not what it counted). Save the result and pass it as
`--provider-usage`. These queries are written from each provider's documentation (read 2026-12-10) and say so in
their first lines: the SQL is tested on Postgres against tables built from the documented columns, and has not
been run against a real export. Check one on a period you already know before relying on it. Contract terms and
invoices are not read from the warehouse yet.

`kirbege providers [name]` prints the provider verification matrix: for each provider, what counts as a duplicate, the
time limits, batches, cancellation, when the invoice closes and what Kirbege reads, each marked verified, from
source, from docs, per account or unknown. A test keeps it in step with the meter profiles; the site renders it at `/providers/`.

With a recording, it also reports what share of your IDs were actually sent. It exits 1 when something must be
fixed.

### Customer IDs

**Customer IDs.** Usage recorded under your own IDs (account, user, workspace) is compared through a map: a CSV
(`--customer-map`, columns such as `account_id,stripe_customer_id`), or a metadata key on each Stripe customer
that holds your ID (`--stripe-customer-metadata account_id`). Findings use your IDs. A customer with usage but no
provider customer is reported as `unmapped_customer` to investigate, never as a confirmed loss.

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
  it, `assure` matches records and requests by ID with no export query and no customer map. A crash after the
  ledger write and before the request shows up as "never sent"; a crash after the request and before the send log's
  line does not, as long as `assure` also has the provider's count, which shows the event arrived. `record()` resolves when the operating system has the line, which survives your
  process dying; pass `durable: true` (or call `ledger.sync()`) to force lines to the disk so they survive a power
  loss too. A write that fails rejects `record()`, and `flush()` after it.

  ```js
  import { createSendLog, createUsageLedger } from '@kirbege/recorder';
  const ledger = createUsageLedger({ file: 'logs/ledger-{month}.jsonl' });
  await ledger.record({ id, customer: 'acct_42', quantity: '1500' }); // then send it with identifier: id
  // kirbege.yml: assure: { ledger: "logs/ledger-{month}.jsonl", recording: "logs/usage-{month}.jsonl" }
  ```
- **Or export it from your database:** `kirbege ledger export --table usage_events` runs the `ledger sql` query
  read-only: Postgres in a read-only transaction (checked against a real Postgres 16), BigQuery after a free dry run that
  refuses anything but a single SELECT, Snowflake as one statement (both tested against the drivers' interfaces, not yet
  a live warehouse; `npm install @google-cloud/bigquery` or `snowflake-sdk`). For MySQL, `ledger sql` prints the query.
  Use a user with read access to that table only. With `--totals` the database sums per customer and the rows stay
  where they are (see "Leave the rows in the warehouse" above).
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
Invoices and Prices); a live secret key is always refused, and anything but GET is refused before it is sent.
Metronome (`METRONOME_API_TOKEN`): tokens look the same in sandbox and production, so every token needs the flag;
only GETs and the usage query are sent. Plans link with `metronome: { billableMetric, product }`, and ledger
customers are matched by ingest alias. Nothing writes to a live account, and nothing is sent to Kirbege.

### The production send log

Tests have recordings; production can have a send log. Wrap the provider
SDK's fetch with `createSendLog` from `@kirbege/recorder`:

```js
import { createSendLog } from '@kirbege/recorder';
const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient(createSendLog({ file: 'logs/usage-{date}.jsonl' })) });
```

Each usage request appends one line with its identifier, customer, value, timestamp and the outcome
(accepted, rejected, failed, unknown). It records no keys, no headers and no other fields. Pass the log as
`--recording` (or `assure.recording`): refused and failed requests are left out, and every finding names its
event. Apps in other languages can write the same JSON Lines format.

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

### Events Stripe refused

Stripe refuses an invalid v1 meter event at once (HTTP 400 or 404, measured in test
mode), and the send log records that as `rejected`. The v2 stream accepts first and reports invalid events
asynchronously (`v1.billing.meter.error_report_triggered` and `v1.billing.meter.no_meter_found`, through a
Workbench event destination). Save the fetched events (JSON or JSON Lines) and pass them as
`--stripe-meter-errors` (or `assure.stripeMeterErrors`). Each event in your send log whose identifier Stripe
reported is marked rejected with Stripe's code and message, and becomes a **confirmed** finding with Stripe's
report as the evidence, where Kirbege's model would have predicted it counted. Error reports carry samples
only; for every invalid event, export Stripe Sigma's or Data Pipeline's invalid-events table as CSV with
`identifier` and `error_code` columns and pass that instead. Only attempts up to the end of a report's
validation window are marked, so a corrected resend under the same identifier is not. (Based on Stripe's
documentation; not yet checked against a live error report.)

## Reading the findings

### Confidence

`confirmed` is provable from the inputs (an event never sent, an invoice that differs). `potential`
relies on Kirbege's model of the provider's rules or a heuristic match, until the provider's own totals confirm
it. `investigate` is a difference nothing explains: it is sized but never counted as exposure.

### Money

Each customer's usage findings are priced one after another from the billed usage, so tiers apply where
the units fall and the parts add up exactly to `price(ledger) − price(billed)`. The method is written on each finding.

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
- **cancel:** cancel a duplicate within Stripe's 24 hours;
- **otherwise:** bill it by hand (an invoice item) or credit the customer.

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
bills once. `cancel.jsonl` holds cancellations (Stripe) and deprecations (Orb), and `charges.csv` the amounts to
bill or credit by hand. `CORRECTIONS.md` gives the totals, the deadlines and the result of checking the resend
file against the provider's rules as if sent now. Only confirmed findings become corrections; potential ones are
listed to confirm first, because acting on a wrong prediction can bill twice. **Kirbege sends nothing.**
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

These shapes follow each provider's documentation (read 2026-12-10); none has been sent to a provider's sandbox by
Kirbege, and the files hold request bodies only, with the endpoint for each named in `CORRECTIONS.md`. Lago needs the
subscription for each event, which the ledger lacks, so Lago resends are listed to do by hand. On the hub,
**Charges to bill (CSV)** gives finance the same `charges.csv` for all open, confirmed findings; resends come only
from the CLI, since the hub never holds usage data.

### Outcomes

Settled findings are reported by outcome, the measures a revenue-assurance team reports upward:
prevented (usage corrected before the invoice), billed after the invoice, credited back and written off.
Recovered amounts are what people recorded as actually recovered; written-off money counts confirmed findings
only. Billed after and credited count as recovered only with the provider's document: the invoice, invoice item
or credit note ID (`reference` on the resolution). Without one they are listed apart, as recorded without a
document, and not counted. Prevented needs none and stays an estimate. The four totals are never added.

### Tracking

`--previous report.json` keeps each finding's status (`resolved`, `ignored`, `investigating`), marks
new findings and lists open findings that went away. A customer who had usage in the previous report, has none
now and is still invoiced gets a `usage_stopped` finding to investigate: an export or meter that went quiet. No
usage at all while customers are invoiced is a warning on its own. A finding marked resolved as **usage corrected** that the
provider still bills wrongly (its count still differs from your ledger) is **reopened**: it is listed first under
"Marked fixed, but still not billed", and the hub emails about it once. Only the provider's own count decides this:
a resend made outside your send log never shows in the recording, so without provider usage Kirbege keeps it
resolved and warns that it can't check. `--fail-on confirmed|potential|investigate|never` sets when
it exits 1. `--markdown report.md` writes a summary for a CI job summary, an issue or an email.

## Pricing

### Priced per model or tier

Add a `dimension` section to the config (`key: model`, and a plan per value) and
each value is reconciled with its own plan, provider totals and invoice lines. The key is a ledger column, and
in recordings a Metronome property, a Stripe payload key or `event_name` (one Stripe meter per value).
Metronome totals are read grouped by the key, and Stripe totals from each value's meter. Findings name the value.

### Plans per customer

Each customer is priced with the plan its Stripe invoices bill, or the one given in
`--customer-plans plans.csv` (`customer,plan`); others use `--plan`. One currency per run.

### Customers on different billing dates

For customers who renew on different days, set `assure.customerPeriods: invoices` (or `--customer-periods invoices`):
each customer is reconciled in the billing period their invoice covers, of the periods that ended inside `--period`,
with one report a period. Offline, a CSV with `customer,start,end` does the same; a `*` row covers everyone not
listed.

## Several meters, price changes and discounts

- **Several meters** (input and output tokens, requests): `dimension: { key: event_name, plans: { api_tokens: tokens,
  api_requests: requests } }`, one plan per meter with its own provider link. Stripe reads one meter per plan;
  Metronome one billable metric per plan, and each event type's quantity from its own metric. Your ledger needs an
  `event_name` column. Each meter is priced on its own.
- **A price change during a period:** `priceChanges: [{ from: "2026-12-15T00:00:00Z", plan: v2 }]` (midnight UTC).
  Usage is split by event time and each part priced with the plan in force, as Metronome bills a rate change
  (verified in a sandbox: one invoice line per rate). Supported with Metronome and files; refused with Stripe, whose
  billing across a price change is not verified yet.
- **Agreed discounts:** `--customer-terms terms.csv` (`customer,discount_percent`) checks the invoices' discount lines
  against each customer's agreed percentage of their charges. A difference is **potential**, since a coupon may apply
  to some lines only.
- **Prepaid credit:** `--credits credits.csv` (`customer,balance[,expires_at]`, balance at the start of the period in
  major units) checks that invoices use the balance on usage charges, after discounts, up to the balance. More is
  `credit_overapplied` (revenue given away), less is `credit_not_applied` (the customer paid for covered usage). Both
  **potential**: credit granted during the period, or limited to some prices, can explain them.
- **Evidence packs:** `--evidence packs/` writes per customer a Markdown summary (usage by day, sent, counted, every
  invoice line, the differences) and a CSV of every event with its SHA-256. One customer per file, other customers' IDs
  masked: ready for a customer who disputes a charge. `--evidence-for acme` limits it to some customers.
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
