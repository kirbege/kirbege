# Command reference

Every `kirbege` command and its main options. `kirbege <command> --help` lists them all. Start with one of the four front doors: [`scan`](scan.md), [`assure`](assure.md), [`migrate compare`](migrations.md) or [`drill`](drill.md). Other guides: [recorder](recorder.md), [billing tests](billing-tests.md).

## Commands

Five groups, as `kirbege --help` lists them. Most of `assure`'s settings belong in `kirbege.yml`
(`kirbege init` writes it), so a scheduled run is `kirbege assure --period last-month --upload`.

### Compare your usage with the bill

| Command | Purpose |
|---|---|
| `kirbege scan [--days n] [--allow-live-read]` | No config: read Stripe (GET only), the past year by default, and find usage the meters counted but finalized invoices did not bill, and meters that went silent |
| `kirbege scan --upload` | The same, and send the findings to the hub (one report per currency; never the key) |
| `kirbege scan --drafts [--test-clock id]` | Stripe's draft invoices and the time left before Stripe finalizes each, from Stripe's own schedule (GET only) |
| `kirbege assure [-c kirbege.yml] [--period last-month] [--ledger <file>] [--recording <file>] [--usage-from <provider>] [--invoices-from <provider>] [-o report.json] [--upload]` | Revenue assurance: reconcile ledger, sent usage, provider totals and invoices (see below). `--usage-from`/`--invoices-from` take stripe, metronome, lago, orb, openmeter, polar, chargebee or threescale (3scale) |
| `kirbege assure ... [--customer <ids...>] [--summary] [--limit n]` | What the terminal shows: only some customers' findings, totals and causes only, or how many findings per cause (default 20, `0` for all). Files, the upload and the exit code always cover every customer. When findings are open, the report ends with the next flags worth running (`Next:`) |
| `kirbege explain [id] [-r report.json] [--json]` | One finding of a saved report (`assure -o`) in full: what happened, how sure, the amount and its calculation, the evidence, what to do. The ID can be shortened; without one, lists the findings |

### Switch billing providers

Needs read access to both providers and a customer map: no usage export, no plans, no config. [migrations.md](migrations.md)

| Command | Purpose |
|---|---|
| `kirbege migrate compare --from <provider\|file> --to <provider\|file> --map map.csv [--period 2026-11] [--drill-from <drill dir> --drill-to <drill dir> [--drill-map map.csv]]` | Switching billing providers: compare both providers' invoices per customer before cutting over, and write a sign-off report (`-f markdown`). Read-only; exit 1 until every customer matches. With both drills the report gains "Reporting under failure" and passes only when the drills do too |
| `kirbege migrate drill --from <drill dir> --to <drill dir> [--map map.csv] [--meter old=new]` | Switching billing providers, before either sends a real event: compare two `drill` results, your current reporting and the one for the new provider, scenario by scenario. Exit 1 unless every scenario bills the same or better. Reads two files; contacts nothing ([drill.md](drill.md#before-you-switch-billing-providers)) |

### Know what usage costs

Reads your usage export and your own price book: no provider is contacted and no key is needed. [costs.md](costs.md)

| Command | Purpose |
|---|---|
| `kirbege costs [-c kirbege.yml] [--period 2026-11] [--ledger <file>] [--prices prices.yml] [--group-by customer,model] [-o costs.json] [--markdown costs.md] [--json] [--fail-on budget\|unpriced\|never]` | Estimate what the AI usage in the export cost at the model provider: token counts as classes that do not overlap, priced with the price in force at each request's time. Usage with no price is listed, never costed at zero. Exits 1 when a budget in `costs.budgets` is passed. An estimate, not what the provider charged |
| `kirbege costs ... --reported-usage <files...> --reported-cost <files...>` | Set the estimate beside the provider's own usage and cost report (OpenAI, Anthropic), from responses you saved: usage the provider counted and your records did not, and cost that differs from the estimate, model by model. Nothing is fetched. A difference is something to look into and never fails the run |

### Test usage reporting before you ship

| Command | Purpose |
|---|---|
| `kirbege drill --period-start <iso> --period-end <iso> [--every 1h] [-c config] [--out dir] [--scenario name...] [--list] [--upload] [-f text\|markdown\|json] [-o file] [--sdk-retries] -- <command>` | Run your usage reporting through seven failures around the end of a billing period and compare what each bills with a run where nothing failed. `-f markdown -o` writes the scorecard for a pull request or a CI artifact; during outage windows Stripe's SDKs are told not to retry by themselves, so scenarios run fast (`--sdk-retries` turns that off). [drill.md](drill.md), example: [examples/drill](../examples/drill/README.md) |
| `kirbege run [file] [-f text\|json\|junit] [-o path] [--only name...] [-v]` | Run scenarios. Without a file it reads `kirbege.yml`, or `billing-tests.yml` when that is the only one of the two in the folder. With `-o`, a text summary still goes to stdout. |
| `kirbege run ... -b baseline.json [-u] [-t percent]` | Compare against a saved baseline (see below) |
| `kirbege run ... -f markdown` | Markdown report (the same one the GitHub Action posts) |
| `kirbege check <recording> [-c config] [--period-end iso...] [--fail-on problem\|risk\|never] [-o file]` | Read a recording or a send log on its own, with no ledger: sends repeated with more units under an identifier already used, sends that failed and never arrived, usage that arrived after its invoice closed, events with no identifier or time. [recorder.md](recorder.md#check-a-recording-on-its-own) |
| `kirbege record [-c config] [-o file] [--faults preset] [--outage from/to] [--unanswered from/to] -- <command>` | Stand in for your billing provider while your app's tests run, record the usage requests it sends and answer them as the provider would ([recorder.md](recorder.md)) |

### Setup and tools

| Command | Purpose |
|---|---|
| `kirbege init [--provider name] [--force]` | Set up `kirbege.yml` for revenue assurance with any of the eight providers (asks a few questions in a terminal) |
| `kirbege init --tests` or `kirbege init <file>` | Write a starter scenario file |
| `kirbege ledger export --table <name> [--dialect postgres\|bigquery\|snowflake] [--totals] [--customers-from report.json]` | Run the `ledger sql` query read-only and save the usage as CSV: Postgres in a read-only transaction, BigQuery after a dry run that refuses anything but one SELECT, Snowflake one statement. Credentials from the environment only ([which ones](revenue-assurance.md#getting-the-data-in)). `--totals` sums per customer in the database, so the rows never leave it; `--customers-from` exports only the rows of the customers with an open finding |
| `kirbege ledger provider-sql --provider stripe\|metronome\|orb --dialect bigquery\|snowflake\|postgres --meter <id>` | Write the query that reads what the provider counted per customer from the provider's own warehouse export (Stripe Data Pipeline, Metronome or Orb data export), for `--provider-usage`. From the providers' documentation, not run against a real export. Prints the query; runs nothing |
| `kirbege customers [ledger] [--from stripe\|metronome] [-o map.csv]` | Find which field on the provider's customers holds your customer IDs and write the map |
| `kirbege customers --from stripe --to metronome [--by <field>=<field>] [--include-unpaired] [-o map.csv]` | Moving between providers: pair the customers of the two for `migrate compare`, through the fields with the most exact one-to-one matches (never ambiguous values, never names unless asked) |
| `kirbege import --from stripe\|metronome\|lago --plan name=<ref> [--base-price name=price_...]` | Write plans into the config from Stripe prices (creates the file if missing), a Metronome rate card or a Lago plan. |
| `kirbege drift [--from stripe\|metronome\|lago]` | Check that the provider's prices still charge what the plans say, at every tier boundary. |
| `kirbege simulate [file] -p <plan> -u <usage> [-c credits] [--json]` | Show a plan's invoice for a given usage quantity, line by line |
| `kirbege ledger check [file]` / `kirbege ledger sql` | Check your usage export before reconciling, or write the query that exports it |
| `kirbege providers [name]` | What Kirbege knows about each provider, and whether each fact is verified, from source, from documentation or unknown |
| `kirbege stripe probe` | Stripe test mode only: send edge-case meter events and compare what Stripe records with Kirbege's prediction |

For customers who renew on different days, set `assure.customerPeriods: invoices` (or `--customer-periods invoices`): each
customer is reconciled in the billing period their invoice covers, of the periods that ended inside `--period`, with one
report a period. Offline, a CSV with `customer,start,end` does the same. With several periods, each file the run writes
has its period in its name.

Exit codes: `0` passed · `1` a scenario failed or errored, a baseline change exceeded the tolerance, `assure` found an open finding at its `--fail-on` level, `scan` found a confirmed finding, `check`, `drill`, `migrate` or `drift` found a difference, `ledger check` found the export is not ready, `customers` could not match every customer, `stripe probe` found a case where Stripe did not do what Kirbege predicts, `costs` reached its `--fail-on` level, or the command given to `record` sent requests that are not usage requests (otherwise `record` returns that command's own exit code) · `2` invalid config or arguments, or a provider, database or hub that could not be read · `3` internal error.

JUnit output (`-f junit -o results.xml`) works with the GitHub Actions, GitLab, Jenkins and CircleCI test reporters.

## Without Node: the container image

For a job that has no Node (CI of a Python or Go repository, a cron host), build the command line as a container from
the repository and run it on a mounted folder:

```bash
docker build -f packages/cli/Dockerfile -t kirbege .
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -e STRIPE_SECRET_KEY kirbege assure --period closing -o report.json
```

It runs in `/work`: mount the folder that holds `kirbege.yml` and your usage export there. Run it as your own user, as
above, so the files it writes are yours (with rootless Podman: `--userns keep-id` in place of `--user`). A key is
passed by name (`-e STRIPE_SECRET_KEY` takes the value from your environment) and is never part of the image. The
image runs as an unprivileged user, publishes no port and holds no package manager. `ledger export` reads Postgres
from it; the BigQuery and Snowflake drivers are not in the image. To stand in for a billing provider while tests run,
use the recorder's image ([recorder.md](recorder.md)). The image is not published to a registry yet: build it from
the tag you run. Checked by `scripts/verify.sh cli-image` ([verification.md](verification.md)).
