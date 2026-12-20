# Kirbege documentation

Start with the [README](../README.md) for what Kirbege is and a five-minute quick start. Step-by-step guides
are on [kirbege.com/guides](https://kirbege.com/guides/).

Kirbege is in beta: a release may still change a command, a setting or a report's wording, and the
[changelog](../CHANGELOG.md) says what changed. [What beta means](https://kirbege.com/roadmap/#beta).

## Start here

Four commands cover what most people come for. Each has one page.

| Page | When |
|---|---|
| [`scan`](scan.md) | You bill on Stripe and want a first answer with no setup: usage the meters counted and no invoice billed |
| [`assure`](assure.md) | You have your own record of usage: reconcile it with what was sent, what the provider counted and what was invoiced, and run that every day |
| [`migrate compare`](migrations.md) | You are switching billing providers: what the old and the new one bill each customer for the same period, from two read-only keys and a customer map. No usage export and no plans |
| [`drill`](drill.md) | Before you ship or switch providers: your usage reporting through seven failures around the end of a billing period, each compared with a run where nothing failed. Try it on [examples/drill](../examples/drill/README.md) |

## Guides

| Page | What it covers |
|---|---|
| [Recorder](recorder.md) | Record what your app sends during its own tests (any language), inject failures, assert what the provider would bill, and check a recording on its own (`kirbege check`) |
| [Billing integration tests](billing-tests.md) | Scenario files, meter event rules, regression baselines, the GitHub Action, pricing drift, importing plans from Stripe, pricing semantics, what is not supported yet |
| [Costs](costs.md) | What the AI usage in your export cost at the model provider, estimated with your own price book: by customer, model or feature, with budgets (`kirbege costs`). Try it on [examples/token-costs](../examples/token-costs/README.md) |
| [Hub](../apps/hub/README.md) | History, dashboard and alerts for uploaded reports; self-hosting ([deploy.md](deploy.md)) |
| [MCP server](../packages/mcp/README.md) | Read-only access to findings for an assistant |

## Reference

| Page | What it covers |
|---|---|
| [Commands](cli.md) | Every command, its main options and the exit codes |
| [Assure](revenue-assurance.md) | Everything `assure` reads, reports and writes: the four layers, the ledger, the send log, confidence, pricing of findings, recovery deadlines, corrections, evidence packs, the audit trail |
| [Report schema](report.schema.json) | The report file (`assure -o`, `--json`) as JSON Schema, generated from the engine's own schema: for tools that read findings ([how to read it](revenue-assurance.md#the-report-file-for-your-own-tools)) |
| [Cost report schema](cost-report.schema.json) | The cost report file (`costs -o`, `--json`) as JSON Schema, generated from the code |
| [Causes](causes.md) | Every cause a report groups findings by, with the advice for each (generated from the engine) |
| [Recorder](recorder-reference.md) | What the recorder records and answers for each provider, its control endpoints, injected failures, sessions, and what a passing test does not prove |
| [Providers](providers.md) | What is read from Stripe, Metronome, Lago, Orb, OpenMeter, Polar and Chargebee, and how far each is verified. Each rule and its evidence: [provider-rules.yaml](provider-rules.yaml) |

## How it is checked

| Page | What it covers |
|---|---|
| [Verification](verification.md) | Every check behind a claim, what it proves, and how to re-run it |
| [Accuracy benchmark](accuracy.md) | Detection measured on generated billing months with planted faults |
| [Stripe verification](stripe-verification.md) · [Metronome verification](metronome-verification.md) | Provider rules measured in Stripe test mode and the Metronome sandbox |
| [Reference runs](reference-runs.md) · [Reference integrations](reference-integrations.md) | Real open-source billing integrations run through Kirbege |
| [Security scanning](security-scanning.md) · [security/](security/) | Static analysis and dependency checks; HTML rendering rules, key management, backups, account deletion |

## Working on it

[Architecture and development](architecture.md) · [CONTRIBUTING.md](../CONTRIBUTING.md) · [SECURITY.md](../SECURITY.md) · [CHANGELOG.md](../CHANGELOG.md)
