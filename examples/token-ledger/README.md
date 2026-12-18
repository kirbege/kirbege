# AI token usage, priced by model

One month of token usage for three customers, compared with what the billing provider counted. Each model has its
own price.

```
cd examples/token-ledger
npx kirbege assure
```

The run exits 1, because it finds something:

| Finding | Why |
|---|---|
| **Potential, 5.00 USD not billed**: bolt, `claude-sonnet-4-5` | Your records show 375,000 tokens and the provider counted 125,000. The 250,000 missing tokens at 20 USD per million are 5.00 USD. Potential because this run reads no invoices, so a trial, a discount or prepaid credit may cover them; add `invoices` to find out. It stays potential with invoices too: a run priced by model is split by a property, and nothing found in one is confirmed |
| **Investigate, no money**: bolt and cove, `gemini-2.5-pro` | The model is in the usage and has no plan in `dimension.plans`. Its 135,000 tokens are not priced, not compared, and not in the totals. The report says so under "Not compared" and gives each customer a finding. |

A model with no plan is the usual sign that someone added a model to the gateway and nobody added its price. Add
the plan and run again: the usage is then priced and compared like the rest. On its own, such a finding does not
fail a run at the default `--fail-on potential`; in a scheduled job, use `--fail-on investigate` or read the
report's "Not compared" list.

## The files

- `usage.csv`: one row per request, in the shape of [LiteLLM](https://github.com/BerriAI/litellm)'s spend log.
- `langfuse.yml`, `langfuse-observations.jsonl`, `langfuse-usage.csv`: the same month from Langfuse's export
  ([below](#the-same-month-from-langfuse)).
- `provider-usage.csv`: what the billing provider counted, per customer and model. In a real run this comes from
  the provider, read-only: `assure: { usage: metronome }` (or `lago`, `orb`, `openmeter`) reads one meter grouped
  by model. With `stripe`, give each model's plan its own meter.
- `kirbege.yml`: the column mapping, the plan for each model, and the prices. The prices are yours, what you charge
  your customers, not what the model provider charges you.

## Exporting LiteLLM's spend log

LiteLLM's proxy keeps one row per request in its own Postgres, in the table `LiteLLM_SpendLogs`. `ledger export`
reads it in a read-only transaction, with the mapping in `kirbege.yml`:

```
KIRBEGE_DATABASE_URL=postgres://reader@db/litellm npx kirbege ledger export \
  --table LiteLLM_SpendLogs --period 2026-11 --where "end_user is not null" -o usage.csv
```

Use a database user that can read that one table and nothing else. `--where` leaves out the rows you do not bill:
here, requests with no customer. Add your own conditions, such as failed requests or your own team's keys.

`--where` is SQL you write, put inside the query between parentheses and run as written. Kirbege refuses one that
would change the query around it (a semicolon, a comment, a parenthesis it does not open, a backslash or `$$` inside
quoted text), and the export runs read-only, but the condition can still read whatever your database user can read.
Write it yourself; never build it from text someone else supplies.

LiteLLM's table and its `startTime` column are written with capital letters, which Postgres only finds when they
are quoted. Kirbege quotes a name written with a capital letter, so write both as LiteLLM does. `startTime` has no
time zone and holds UTC; the export reads it as UTC whatever the server's own time zone is.

This was checked on Postgres 16 with the table as LiteLLM's first migration creates it and sample rows, not against
a running LiteLLM proxy.

## The same month from Langfuse

`langfuse.yml` runs the same check with the usage taken from [Langfuse](https://langfuse.com)'s scheduled export to
blob storage, and finds the same three things under the same finding IDs:

```
npx kirbege assure -c langfuse.yml
```

Langfuse exports observations, not usage rows, so one command prepares the file first. Set the export's format to
JSONL, then run this over the files around the month (rows dated outside the period are left out by the run; for
compressed files, `gunzip -c` in place of `cat`):

```
{ echo 'id,user_id,model,start_time,input,output,total'
  cat observations_v2/*.jsonl \
    | jq -r 'select((.usage_details // {}) | length > 0) | select(.user_id != null)
             | [.id, .user_id, .provided_model_name, .start_time,
                (.usage_details.input // 0), (.usage_details.output // 0), (.usage_details.total // 0)] | @csv' \
    | LC_ALL=C sort -u -t, -k1,1
} > langfuse-usage.csv
```

`langfuse-observations.jsonl` here is a sample in the export's shape, and `langfuse-usage.csv` is what the command
makes of it. The command does three things, each for something the run would otherwise stop on or misread:

- **It keeps the observations that have token counts.** Spans, tool calls and events have none. Given one, the run
  stops and names the row; it never treats a missing quantity as zero.
- **It leaves out observations with no `user_id`.** They cannot be billed to anyone, and the run stops on a row with
  no customer. Count them first:
  `cat observations_v2/*.jsonl | jq -c 'select((.usage_details // {}) | length > 0) | select(.user_id == null)' | wc -l`.
  If that is not zero, some usage has no customer on record, which is worth understanding before trusting the rest.
- **It keeps each observation once.** Langfuse's documentation says to deduplicate by ID, because adjacent export
  windows share a boundary. A row given twice is reported as usage that may have been counted twice.

It also leaves every other field behind, prompts and completions included: they never reach the file Kirbege reads.

Three things to know:

- **The time has no zone.** Langfuse writes `2026-11-03 09:12:44.120000` in UTC. The mapping adds the `Z`
  (`timestamp: start_time + "Z"`); without it the run refuses the time, because a time with no zone is a guess.
- **`input + output` or `total`.** Langfuse keeps each kind of token apart: `input` and `output` leave out cached
  and reasoning tokens, which have keys of their own (`input_cached_tokens`, for example), and `total` adds them
  all. Map the one your billing meter counts.
- **It is a tracing tool.** `user_id` is on a row only where your app set it on the trace, and a request that was
  never traced is not in the export. If you sample traces, the export is a sample: do not reconcile billing with it.

The export to blob storage is on Langfuse's Enterprise and self-hosted editions, and on Pro with the Teams add-on.
This recipe is written from Langfuse's documentation of the export (read 2026-12-14); it has not been run against a
real export. Check your first file with `kirbege ledger check -c langfuse.yml` before relying on it.

## Which tokens are in the number

`quantity` must add up to what your billing meter counts, and "tokens" is not one number:

- **Input and output at different prices** are two meters at the billing provider. Reconcile each with its own
  config: `quantity: prompt_tokens` in one, `quantity: completion_tokens` in the other.
- **Cached tokens** are reported differently by each model provider. OpenAI and Gemini count them inside the
  input tokens; Anthropic counts them beside the input tokens. If your table keeps a cached-token column, adding it
  to the input column is right for one provider and counts the same tokens twice for another. Check one request by
  hand before you rely on a sum.
- LiteLLM also stores `total_tokens`. Use it when your meter counts the same thing: `ledger export --totals`,
  which sums in the database, needs the quantity to be one column.

Kirbege compares the number you recorded with the number the provider counted. It does not know which kinds of
token are in either one, so a mapping that leaves a kind out shows up as a difference on every customer.
