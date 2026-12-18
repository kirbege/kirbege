# What AI usage cost, by customer and model

One month of requests to three model providers, priced with a price book. The prices in `prices.yml` are made up
for the example; they are not any provider's.

```
cd examples/token-costs
npx kirbege costs
```

The run exits 1, because the month's budget is passed:

| What it reports | Why |
|---|---|
| **46.16 USD estimated**, for 7 requests | Nine rows were read. One is dated 1 December and is left out; one is `req-a02` a second time and is counted once |
| **2.25 USD with no customer** | `req-i01` names no customer: a nightly job. It is costed like any other row and totalled apart |
| **bolt on `claude-sonnet-4-5`: 24.00 USD**; acme: 19.05 USD | acme's two requests are priced with two prices: the month has a price change on 16 November |
| **Not priced: `gemini-2.5-pro`**, 100,000 input and 20,000 output tokens | The model is in the usage and `prices.yml` has no price for it. Its usage is left out of the total and the report is marked incomplete |
| **Budget for the period: 46.16 of 40 USD, over the limit** | The second budget, 25 USD for bolt, is at 24.50 |

Break it down another way with `--group-by`:

```
npx kirbege costs --group-by feature
npx kirbege costs --group-by provider,model -o costs.json
```

## Beside the providers' own reports

`reported/` holds what each provider's usage and cost endpoint would answer for the month, written by hand in the
shapes their API references document (the figures are made up, like the prices). `kirbege.yml` names them under
`costs.reported`, and the run sets the estimate beside them:

| What it reports | Why |
|---|---|
| **Anthropic counted 400,000 more input tokens and 80,000 more output tokens** than the records hold | The report has a request on 22 November that `usage.csv` does not: usage nobody recorded |
| **Anthropic reports 48.50 USD against 45.30 estimated** | That request at the price in force on the 22nd is 3.20 USD: the whole difference |
| **12 web searches, 0.12 USD, only in the provider's report** | The records do not count searches, and the price book has no rate for them |
| **OpenAI: everything matches** | 0.86 USD on both sides |
| **No report for gemini** | Nothing to set beside its usage |

The records say `claude-sonnet-4-5` and the report names `claude-sonnet-4-5-20250929`: `modelAliases` joins them.
Run before 8 December 2026 the section is marked provisional, because Anthropic can revise a month's figures for
about a week after it ends. A difference is something to look into, not a confirmed amount, and it does not change
the exit code.

## Why the cached tokens are not simply added

`usage.csv` has `prompt_tokens` and `cached_tokens` for every provider, each holding what that provider's own API
reported. They do not mean the same thing everywhere:

- `req-a01` is OpenAI: its 1,000,000 prompt tokens include the 400,000 cached ones. It is priced as 600,000 input
  and 400,000 cache-read.
- `req-a02` is Anthropic: its 2,000,000 input tokens are beside the 1,000,000 cache-read and 200,000 cache-write
  ones. It is priced as 2,000,000, 1,000,000 and 200,000.

The mapping in `kirbege.yml` names the raw columns, and each provider's own rule does the rest. See
[docs/costs.md](../../docs/costs.md), "Which tokens are which". A gateway that rewrites every provider's counts into
one shape changes what the columns mean: that section says how to tell Kirbege.

## The files

- `usage.csv`: one row per request, with each provider's counts as its API reported them.
- `prices.yml`: the price book. Yours holds the prices on your contract or the provider's price page.
- `kirbege.yml`: where each field is in the export, and two budgets.
- `reported/`: the providers' own usage and cost reports for the month, as saved responses.

The figure is an estimate from your records and your price book, not what the provider charged.
