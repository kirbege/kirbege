# Costs: what AI usage cost you

`kirbege costs` estimates what the usage in your export cost at the model provider: the token counts you recorded,
priced with a price book you keep. It breaks the cost down by customer, model, provider, feature or any mix, and can
fail a scheduled job when a budget is passed.

It reads two files and nothing else. No provider is contacted and no key is needed.

```bash
cd examples/token-costs
npx kirbege costs
```

**What the figure is, and is not.** It is an estimate: your records times your prices. It is not what the provider
charged you. Discounts, credits, commitments, taxes and any usage your records do not hold are outside it, and every
output says so. It is also not a finding: nothing here is under- or over-billing, and no cost figure enters a report's
revenue at risk. To check the estimate, set it [beside the provider's own report](#beside-the-providers-own-report).

## The `costs:` section

In `kirbege.yml`, beside the sections `assure` uses:

```yaml
costs:
  ledger: usage.csv          # your usage export: CSV, TSV or JSON Lines. Default: assure.ledger
  period: 2026-11            # as for assure. Default: assure.period
  prices: prices.yml         # your price book
  columns:
    id: request_id
    timestamp: startTime
    provider: provider       # a column; or one level up, `provider: openai`, when every row is one provider
    model: model
    customer: end_user
    feature: metadata.feature
  tokens:
    input: prompt_tokens
    cacheRead: cached_tokens
    cacheWrite: cache_write_tokens
    output: completion_tokens
  budgets:
    - { limit: "500" }
    - { limit: "50", customer: acme }
```

| Key | What it is |
|---|---|
| `columns` | Where each field is read from: `id`, `timestamp`, `provider`, `model`, `customer`, `project`, `feature`, `environment`. Each value is an expression in the language of [`ledgerColumns`](revenue-assurance.md): a column, a field inside a JSON column (`metadata.feature`), a text in quotes, `seconds(col)`. `timestamp` and `model` are found under those names when left out |
| `provider` | The provider of every row, in place of `columns.provider` |
| `tokens` | The raw counts as your export has them: `input`, `cacheRead`, `cacheWrite`, `output`, `reasoning` |
| `quantities` | Anything else the provider prices, under the name your price book gives it: `web_search_requests: searches` |
| `attributes` | What a price may depend on besides the model: `service_tier: tier` |
| `conventions` | How a provider's raw counts overlap, for a provider not in the table below, or to override it |
| `groupBy` | How the cost is broken down. Default `[customer, provider, model]`. Also `--group-by feature,model` |
| `budgets` | Limits on the period's estimated cost: see [Budgets](#budgets) |
| `failOn` | `budget` (default), `unpriced` or `never`: see [Exit codes](#exit-codes) |
| `reported` | The provider's own usage and cost reports, as files you saved: see [Beside the provider's own report](#beside-the-providers-own-report) |
| `output`, `markdown` | Files to write the report to, as `-o` and `--markdown` |

A row with no customer is kept. It is usage nobody is billed for (your own team, a nightly job), which is exactly what
a cost figure must not lose; the report totals it as "with no customer". A row that cannot be read (a time with no
zone, a count that is not a number, a mapped column the file does not have) stops the run and names the row. So does
a CSV or tab-separated row with fewer or more cells than the header: a value with a comma and no quotes, or a file cut
off while it was written. A file with a header and no rows is refused too, since an export that returned nothing would
otherwise cost nothing and keep every budget.

One kind of damage cannot be seen in the file: a last number cut short (`1500` written as `15`) is still a number.
Compare the count of records in the report with the count in your database when an export may have been interrupted.

A field inside a JSON value, or in a JSON Lines export, has no header to check it against: a misspelt one reads as
"not reported" on every row. So the report warns when a mapped field had a value in no row at all, naming it. That
is either a field the period never used or a misspelling; only you can tell which.

## Which tokens are which

"Tokens" is not one number, and providers do not agree on what each count holds. Kirbege turns the raw counts into
four classes that never overlap, and prices those:

| Class | What it is |
|---|---|
| `input` | Input tokens neither read from nor written to a cache |
| `cache_read` | Input tokens read from a cache |
| `cache_write` | Input tokens written to a cache |
| `output` | Output tokens, reasoning included |

How a provider's raw counts become those classes is its convention. Kirbege carries the ones the providers'
documentation states (read 2026-12-14; not checked against a live account):

| Provider | Cached tokens | Reasoning tokens |
|---|---|---|
| `openai` | Inside the input count: taken out of it | Inside the output count |
| `gemini` | Inside the input count: taken out of it | Beside the output count: added to it |
| `anthropic` | Beside the input count | Inside the output count |
| `bedrock` | Beside the input count | Not stated: set it |

So `prompt_tokens: 1000` with `cached_tokens: 400` is 600 input and 400 cache-read on OpenAI, and 1,000 input and
400 cache-read on Anthropic. Adding the two columns would count 400 tokens twice for one provider and be right for
the other, which is why the mapping takes raw counts and not a sum.

Nothing is guessed. For a provider not in the table, or a count the table does not cover (cache writes on OpenAI and
Gemini), the run stops and asks for the setting:

```yaml
costs:
  conventions:
    mistral: { cacheReadInsideInput: false, reasoningInsideOutput: true }
    openai: { cacheReadInsideInput: true, cacheWriteInsideInput: true, reasoningInsideOutput: true }
```

A cached count larger than the input count it is said to be inside is an error naming the row, never a negative
number. An empty cell is "not reported", never zero.

**A request with no counts.** A streamed request often logs no usage unless the provider is asked for it. When a row
has no input or output count and its model is charged for it, the report says on how many requests that happened,
names a few, and marks the total incomplete: what it leaves out cost something. For a request that really used nothing
(it failed before the model ran), write `0`.

**A count your mapping leaves out.** When the price book charges a model for a quantity the mapping says nothing
about (cached tokens, say), nothing can be counted for it, so the report names the quantity and the models, and marks
the total incomplete. Map it. If this usage never has any, write `'"0"'` for it (a fixed value, not a column):

```yaml
costs:
  tokens: { input: prompt_tokens, output: completion_tokens, cacheRead: '"0"' }
```

Reasoning tokens are treated the same way. Where the provider reports them beside the output count (Gemini), or does
not say (Bedrock), and the mapping reads the output without them, the report names them and marks the total incomplete:
map `reasoning`, write `'"0"'`, or say under `conventions` that the output includes them.

Cached tokens are a part of the input count for some providers (the table above says which). Where the mapping reads the
input of one and not its cached tokens, all of the input is priced as if none was cached: the report says so, and marks
the total incomplete. Map `cacheRead`, or write `'"0"'`.

A cached count that is mapped and empty on a row is read as none, since many exports leave it out when nothing was
cached. The report says on how many requests that was.

**An export from a gateway.** The table describes each provider's own API. A gateway or a logging library that
rewrites every provider's counts into one shape (usually OpenAI's, with the cached tokens inside `prompt_tokens`)
changes what the columns mean, and then the provider's own rule counts Anthropic's cached tokens twice. Nothing can
flag that: counts read as side by side are never inconsistent. Check one cached request by hand against the
provider's console, and if your export holds every provider in OpenAI's shape, say so:

```yaml
costs:
  conventions:
    anthropic: { cacheReadInsideInput: true, cacheWriteInsideInput: true, reasoningInsideOutput: true }
```

## The price book

Kirbege ships no prices. A provider's list price changes many times a year and differs by region, tier, cache action
and contract; a catalog kept by someone else is a figure nobody at your company agreed to. The book is your own file:

```yaml
version: 1
currency: usd
prices:
  - provider: anthropic
    model: claude-sonnet-4-5
    from: 2026-01-01                  # midnight UTC; or a time with a zone
    source: contract schedule B, read 2026-12-14
    rates: { input: "3", cache_read: "0.30", cache_write: "3.75", output: "15" }   # per 1,000,000

  - provider: anthropic               # a price change: in force from this date on
    model: claude-sonnet-4-5
    from: 2026-11-16
    rates: { input: "4", cache_read: "0.40", cache_write: "5", output: "20" }

  - provider: anthropic               # a price for usage that carries an attribute
    model: claude-sonnet-4-5
    when: { service_tier: batch }
    rates: { input: "1.50", output: "7.50" }
```

Which entry prices an event:

1. The provider and the model match. `model` is the exact name, or a prefix ending in `*`: `claude-sonnet-4-5*`
   also prices `claude-sonnet-4-5-20250929`.
2. Every attribute under `when` is on the event with that value.
3. The event's time is in force: `from` is included, `until` is not. An entry with no `until` holds until the next
   entry for the same model and conditions begins.
4. Of what is left, the most specific wins: an exact model before a prefix, a longer prefix before a shorter, then
   more `when` conditions before fewer.

Two entries that tie are never chosen between. The book is refused when it is read if they overlap for certain, and
otherwise the usage is listed as not priced with both entries named.

`rates` are per 1,000,000 units unless the entry sets `per` (1, 10, 100 and so on). Write rates in quotes: a number
works, and a string is exact whatever its length. A discount that multiplies several conditions together is not
modelled: write the price that results as its own entry with `when`.

Each entry has a version ID (`pv_` and 16 hex digits) made from its terms, not from its `source` note. A changed
price is a new ID, the report lists the IDs behind every figure, and an old report still says which price it used.

## What the report holds

| Part | What it says |
|---|---|
| Total | The estimated cost of the priced usage in the period, and how many requests |
| With no customer | The part of the total on rows that name no customer |
| The breakdown | One line per group, largest first, with the quantities priced and those not priced |
| Counts missing | Requests that came without a token count they are charged for. Nothing is counted for what is missing, and the report is marked incomplete |
| Not mapped | Quantities the price book charges for and the mapping does not name. Nothing is counted for them, and the report is marked incomplete |
| Not priced | Usage with no price in force, by provider, model and quantity, with the reason. **It is left out of the total**, never costed at zero or at another model's price; the report is then marked incomplete |
| Budgets | Each limit, the cost against it, how many records it covers, and whether it is passed |
| Prices used | Every price version that priced something, with its rates, dates and `source` |
| What was read | Rows read and counted; rows before and after the period; rows read twice |

**Exact figures.** A request costs a fraction of a cent, so nothing is rounded per row or per group. Every cost in the
JSON is an exact decimal string (`"cost": "46.16"`), the parts of a total add up to it to the last digit, and one
rounded figure sits beside each (`roundedMinor`, half up, to the currency's minor unit) for display. Rounded parts
need not add up to a rounded total; carry the exact ones forward. A cost that rounds to nothing and is not nothing is
shown as "under 0.01 USD". A quantity or rate too long to multiply exactly is refused, never rounded.

**Reading twice.** A row that appears again under an ID already read, with the same content, is counted once and
counted as a repeat. Two different rows under one ID: the first is kept and the report warns, naming both. Rows with
no ID cannot be compared, and the report says how many there are when other rows have one.

**How large an export.** The file is read a line at a time and never held whole, but every ID in the period is
remembered until the end, to find a repeat: about 150 MB of memory and a minute of time per million requests
(measured with 38-character IDs on Node 22). Ten million requests fit in Node's default memory on most machines;
past that, give Node more (`NODE_OPTIONS=--max-old-space-size=8192`) or run a shorter period.

**The file.** `-o costs.json` or `--json` writes the report as data; its shape is
[cost-report.schema.json](cost-report.schema.json), generated from the code. It records both input files with a
SHA-256 fingerprint. It is a report of its own kind (`"kind": "cost"`), not a part of the `assure` report, and the hub
does not take it.

## Beside the provider's own report

The estimate is your records times your prices. The provider keeps its own count and its own cost figure. Give
`costs` both and it sets them side by side, model by model:

```yaml
costs:
  reported:
    usage: [reported/anthropic-usage.json, reported/openai-usage.json]
    cost: [reported/anthropic-cost.json, reported/openai-costs.json]
    modelAliases: { claude-sonnet-4-5: claude-sonnet-4-5-20250929 }   # your name for a model: the provider's
    tolerancePercent: 1                                                 # differences up to this are a match
```

Or on the command line: `--reported-usage <files...>` and `--reported-cost <files...>`.

| It reports | What it can mean |
|---|---|
| **Usage: the provider counted more** than your records, for a model and a token class | Requests your records never saw: a code path that does not log, a job outside the application, another product on the same organization. Usage nobody recorded is usage nobody billed |
| **Usage: your records count more** | Rows recorded twice with different IDs, a request logged and never sent, or a report that is not the whole period |
| **Only in your records / only in the provider's report** | A model named differently on the two sides (`modelAliases`), or usage on one side only |
| **Cost: the provider reports more** (or less) than the estimate | A price in your book that is not the price you pay, a discount the book does not have, or the usage difference above, priced |
| **Reported cost that names no model** | Web search, code execution or a total with no breakdown: the estimate has nothing to set beside it |

**How far to take a difference.** Every difference is something to look into, never a confirmed amount, and it
never fails the run. The provider's report covers the whole organization, so it can hold usage your application's
records were never meant to have. It is the provider's report, not its invoice: Anthropic's cost is after discounts
and before credits, and commitment fees are billed outside it; OpenAI's reference does not say what its cost figure
leaves out. And it moves: Anthropic's API reference says a month's values can be revised until about seven days
after the month ends (its guide says there is no fixed date), so until then the section is marked provisional.
OpenAI documents no such time, and none is assumed.

### Getting the files

Kirbege does not fetch these reports. You run the request with your own key and save the answer; the key never
reaches Kirbege. Both providers need an administrator key that can read the whole organization, so keep it out of
the repository and out of CI logs. The file is the response as it came: one page, several pages in a JSON array, or
one page a line. When a response says `"has_more": true`, fetch the next page (`page=` with the `next_page` value)
and add it; a file that ends with more pages to come is reported as not the whole answer.

Ask for buckets of one day (the period is whole days in UTC; a bucket that crosses the edge of the period cannot be
divided and is left out) and group by model. Rows that name no model cannot be compared by model: a cost report with
no model on any row is set against the whole estimate only, and the section says so.

**Not in the report is not zero.** A model in your records that the report does not list is shown as "not in the
report", with no difference, where the report may simply not cover it: OpenAI's usage endpoint below covers completions
only (embeddings, images and audio have endpoints of their own), and a file with pages missing, rows without a model or
buckets across the period's edge is not whole. A file with no row in the period is named.

**A report that covers part of the period.** The answer lists the buckets it holds. Where it says nothing about part of
the period, the section names the dates and, when the file has it, the time the provider last refreshed it. If anything
was used then, the provider's figures are too low by it, so a model the file does not list is not shown as 0. Fetch the
report again for the whole period. Neither provider's reference says whether a day with no usage comes back as an
empty bucket, so a gap between two buckets is named only in a file that lists empty buckets elsewhere.

| Provider | Usage | Cost |
|---|---|---|
| Anthropic | `GET /v1/organizations/analytics/usage` | `GET /v1/organizations/analytics/cost` |
| Anthropic, older API | `GET /v1/organizations/usage_report/messages` | `GET /v1/organizations/cost_report` |
| OpenAI | `GET /v1/organization/usage/completions` | `GET /v1/organization/costs` |

For example, Anthropic's usage for November 2026 by model and day:

```bash
curl -sG https://api.anthropic.com/v1/organizations/analytics/usage \
  -H "x-api-key: $ANTHROPIC_ADMIN_KEY" -H "anthropic-version: 2026-10-21" \
  -H "anthropic-beta: analytics-usage-cost-2026-08-24" \
  --data-urlencode "starting_at=2026-11-01T00:00:00Z" --data-urlencode "ending_at=2026-12-01T00:00:00Z" \
  --data-urlencode "time_bucket_width=1d" --data-urlencode "group_by[]=model" --data-urlencode "limit=1000" \
  > reported/anthropic-usage.json
```

The cost endpoint takes the same parameters. The older API names the bucket parameter `bucket_width`, and its cost
report is grouped by `description` to get a model on each row. OpenAI's two endpoints take `start_time` and
`end_time` in Unix seconds, `bucket_width=1d` and `group_by` (`model` for usage, `line_item` for cost), with a
bearer administrator key. Each provider's API reference has the full parameter list.

**What is read from a file, and what is not kept.** Token counts, amounts, the model, and where usage ran
(workspace or project, service tier, context window, batch, region, speed, product). A report grouped by a person, a
key or a session (`user_id`, `api_key_id`, `actor`) is still added up in full, and those values are not carried into
any output; the section says which were present. OpenAI's counts of audio and image tokens are in none of the four
classes: its reference does not say whether they are a part of the input and output counts, so they are read as a
part, added to nothing, and the section says how many there were. A row that cannot be read stops the run and is named. The same
bucket given twice with the same values is counted once; with different values the run stops, since a later copy of
a report replaces an earlier one and Kirbege cannot tell which is later.

**Give each report once.** Anthropic's two APIs report the same usage, so files from both for one kind (usage or
cost) are refused. The same report fetched twice with different `group_by` settings is also the same usage twice,
and that Kirbege cannot see: its rows differ, so both are added up. Fetch a period once, in one grouping.

**How sure the reading is.** The shapes are written from each provider's API reference as read on 2026-12-14 and
tested on files in those shapes. None has been checked against a real account's export yet.

## Budgets

```yaml
costs:
  budgets:
    - { limit: "500" }                              # everything, for the period
    - { limit: "50", customer: acme }               # one customer
    - { name: sonnet, limit: "200", provider: anthropic, model: claude-sonnet-4-5 }
```

A limit is in the price book's currency, for the run's period. A budget may name any of `customer`, `provider`,
`model`, `project`, `feature` and `environment`; every key it names must match. It is passed when the estimated cost
is more than the limit.

A budget on a key that `costs.columns` does not map could never be passed, so it is refused. A budget that matched no
usage in the period is shown as that, not as within its limit, with a warning: the name may be misspelled, or the
customer may have used nothing. It does not change the exit code.

Usage that is not priced is not counted against a budget, so a budget that reads as within its limit may not be while
the report is incomplete. `--fail-on unpriced` makes that a failure too. The same holds for requests that came without their counts.

## Exit codes

| `--fail-on` | Exit 1 when |
|---|---|
| `budget` (default) | A budget is passed. With no budgets, never |
| `unpriced` | A budget is passed, or some usage has no price or came without its counts |
| `never` | Never |

`2` is a problem with the config, the price book or the export. A daily job:

```bash
npx kirbege costs --period this-month --fail-on unpriced -o costs.json --markdown costs.md
```

## What it does not do

- It does not fetch anything from a provider. The provider's own report is read from files you save, and it is the
  provider's report, not its invoice: compare the total with your invoice too.
- It compares with the provider over the whole period, model by model: not day by day, and not by customer (a
  provider's report does not know your customers).
- It reads OpenAI's and Anthropic's reports. Gemini has no usage report to read; Bedrock's and Azure's cost queries
  are not read.
- It does not compute margin. Cost and what you charged are two reports today.
- It does not convert currencies: the report is in the price book's currency.
- It does not forecast, and it keeps no history between runs.
- It is never in the request path. It reads records after the fact.
