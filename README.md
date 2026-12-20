# Kirbege

[![npm](https://img.shields.io/npm/v/kirbege)](https://www.npmjs.com/package/kirbege)
[![Tests on each push](https://github.com/Kirbege/kirbege/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/Kirbege/kirbege/actions/workflows/ci.yml?query=branch%3Amain+event%3Apush)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Node 22+](https://img.shields.io/badge/node-%3E%3D22-informational)
![Status: beta](https://img.shields.io/badge/status-beta-orange)

**Find the over-charge before your customer does.** Kirbege is an open-source tool for usage-based billing. It
compares your own usage records with what your billing provider counted and invoiced, and shows each customer
billed for more than you recorded, with both numbers and the records behind them. The same run shows usage that was
never billed, and before release it tests that a retry is billed once.

Usage billing is a chain: your app records usage, sends it to a billing provider, the provider counts it, and an
invoice is issued. Any link can fail without an error. Kirbege compares every link, customer by customer, and
gives each gap an amount, its evidence and what to do before the invoice closes. It only reads, and it runs where
your data is. It reports what your data shows; it does not stop a charge, and what a customer owes stays your
decision.

**Status: beta.** Kirbege is published and usable today, and before version 1.0 a release may change a command, a
setting or a report's wording; the [changelog](CHANGELOG.md) says what changed. It is checked against Stripe in test
mode, a Metronome sandbox and a self-hosted Lago, and does not yet have a long record of use on production billing:
treat a finding as a lead with its evidence, and check it before you bill or credit anyone. The hosted hub is in
early access. [What beta means](https://kirbege.com/roadmap/#beta).

**See it work in a minute:** [run the sample in your browser](https://kirbege.com/try/) with nothing installed, or
run [the over-billing example](#quick-start) with one command. Website and guides:
**[kirbege.com](https://kirbege.com)**.

Kirbege is for engineering and finance teams that bill by usage (API calls, tokens, GPU-hours) on Stripe,
Metronome or Lago, the three providers its readers are checked against. It also reads Orb, OpenMeter, Polar and
Chargebee, with readers built from each one's published API or source code and not yet run against a real account
([Supported providers](#supported-providers)).

## Why Kirbege?

Billing failures are quiet. The usual ones:

- **Duplicate billing:** a retry sent under a new identifier, or a batch run again after the provider's duplicate
  window, and counted twice.
- **Usage billed that should not be:** a failed job, internal traffic or a test your records mark as not billable.
- **Invoice mismatches:** the invoice bills a different quantity than the provider counted, or a different price
  than your plan.
- **Lost usage:** recorded by your app, never sent, or dropped by the provider (too old, malformed, rejected).
- **Late events:** usage that reaches the provider after the period's invoice is finalized, and is never billed.
- **Migration mistakes:** a new provider that bills some customers differently from the old one.
- **Pricing drift:** a price changed in the provider's dashboard that no longer matches the plan you sell.

What makes it different:

- **Evidence, not estimates.** Every finding is `confirmed` (provable from the data, with everything its amount depends
  on known), `potential` (relies on a model of the provider's rules, or on something the data does not show) or
  `investigate` (unexplained, never counted as money). Confirmed is kept narrow on purpose: only data read by the
  Stripe, Metronome or Lago readers or from your own files, and never under volume tiers or in a run split by a
  property or at a price change.
- **Careful about over-billing.** A wrong over-billing finding means crediting a customer money they owed. A count
  above your records is `potential` until your own data shows why: the same identifier counted twice, an event
  marked as not billable, a price above the plan. Even then, over-billing read from a provider's invoices is at most
  `potential`: only an invoice file that says what was credited since (`creditNotesMinor`) can confirm it.
  [What each class rests on](docs/revenue-assurance.md#confidence).
- **Across the whole chain.** Kirbege compares your own records, what was sent, what the provider counted and
  what it invoiced. A check inside the billing provider only sees what reached it.
- **Before and after.** The same engine checks production data and runs as tests in CI.
- **Yours to run.** The command line tool is open source (MIT) and runs on your machine or in your CI. Your
  usage data stays there.

## What it does

### Revenue assurance

Reconciles a billing period across four layers: your usage ledger, what your app sent, what the provider counted,
and the invoices. Each discrepancy comes with a stable ID, a priced impact, its evidence and a recovery path. If
the invoice hasn't closed yet, the finding also gives the deadline for fixing it normally.

```bash
npx kirbege assure            # reads kirbege.yml: your export, the provider, the period
```

No config yet? `npx kirbege scan` checks a Stripe account's meters against its invoices with no setup.
→ [`scan`](docs/scan.md) · [`assure`](docs/assure.md) · [Assure reference](docs/revenue-assurance.md) · [Causes](docs/causes.md)

### Provider migration validation

Switching providers? Run both in parallel, then compare what each one bills every customer before you cut over.
The command exits 1 until every customer matches, and writes a sign-off report.

```bash
npx kirbege migrate compare --from stripe --to metronome --map migration-map.csv --period 2026-11 -f markdown
```

→ [Migrations](docs/migrations.md)

### Billing integration testing

Record what your app sends during its own test suite, in any language, and assert what the provider would bill:
retries, cutoffs, tier boundaries, rounding. Deterministic, with no account and no network.

```bash
npx kirbege record -- npm test   # stands in for your billing provider; writes recordings/usage.jsonl
```

```
✗ webhook retry should be billed once (simple)
    usage: expected 140, got 200 (+60)
    → Events evt_9f1, evt_a07 have the same customer, quantity and timestamp but different
      identifiers, so all were counted. If they are retries of one request, send the same idempotencyKey.
```

Two commands need no assertions of your own. `kirbege check recordings/usage.jsonl` reads the recording by
itself and lists the ways of sending in it that lose, double or move usage. `kirbege drill` runs your reporting
through seven failures around the end of a billing period and compares what each one bills with a run where nothing
failed.

→ [Billing tests](docs/billing-tests.md) · [Recorder](docs/recorder.md) · [The drill](docs/drill.md) ·
[Four ways of reporting usage, drilled](examples/drill/README.md)

## Example finding

From [examples/over-billing](examples/over-billing/README.md), a month with six planted faults (output abridged):

```
8 discrepancies: 6 confirmed, 2 potential, 0 to investigate.
  Confirmed, over-billed    35.00 USD
  Confirmed, not billed     3.00 USD
  Potential, over-billed    18.00 USD (not confirmed: each finding says what it rests on)

[high] Confirmed · Counted twice · cus_atlas · over-billed 12.00 USD
  Event a1 was counted 2 times for 1 ledger event (resent after the provider's duplicate window)
  - ledger a1: cus_atlas: 1200000 at 2026-03-03T09:00:00Z
  - submitted recording.jsonl #1: cus_atlas: 1200000 at 2026-03-03T09:00:00Z → counted: counted
  - submitted recording.jsonl #13: cus_atlas: 1200000 at 2026-03-03T09:00:00Z → counted: counted AGAIN: identifier
    "a1" repeats event a1 but arrived after the 24h dedupe window
  - provider_total provider-usage.csv: the provider counted 5000000 for cus_atlas, 2500000 tokens more than the
    ledger and the other findings account for, which covers this event
  → How to recover: Credit 12.00 USD to cus_atlas (a credit note or a balance adjustment).
  disc_1ad62627579a10a0

[medium] Potential · Billed, not in your records · cus_dune · over-billed 15.00 USD
  The provider counted 1500000 tokens more than the ledger for cus_dune, beyond what the event-by-event findings explain
  - model assumption: potential, not confirmed: it is an over-charge only if your records hold all of cus_dune's
    billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)
  → How to recover: Find the usage Stripe counted that your records lack before crediting anyone: [...]
```

A batch job ran again two days later. Stripe enforces an identifier as unique within a rolling 24 hours, so it
counted the event twice.
The first finding is **confirmed** because three things agree: your records hold the event once, the send log shows
it sent twice under one identifier, and Stripe's own total is above your records by those tokens. The second is
**potential**: Stripe counted more than your records and nothing says which event it was, so it is an over-charge
only if your records are complete. The report also groups findings by cause, with advice for each.

## Quick start

Requires Node 22 or newer. In a job that has none (a Python or Go repository's CI, a cron host), build the command
line as a container and run it on a mounted folder: [docs/cli.md](docs/cli.md#without-node-the-container-image).

**See it work, without an account or a key:** one month of token usage for six customers, with six planted faults.

```bash
git clone https://github.com/Kirbege/kirbege && cd kirbege/examples/over-billing
npx kirbege assure            # 35.00 USD confirmed over-billed, 18.00 USD potential, 3.00 USD not billed
```

[What each finding rests on](examples/over-billing/README.md). The same for usage that was never billed:
[examples/revenue-assurance](examples/revenue-assurance/README.md). With nothing installed, the
[Try it page](https://kirbege.com/try/) runs the same engine in your browser.

**On your own Stripe account** (a test key, or a restricted `rk_live_` key with read access and `--allow-live-read`):

```bash
export STRIPE_SECRET_KEY=rk_test_...
npx kirbege scan              # no config: a year of meters against finalized invoices
npx kirbege init              # set up kirbege.yml for any provider: a few questions
npx kirbege ledger check      # check your usage export before the first run
npx kirbege assure            # the full reconciliation
```

**Switching billing providers** (a key for each side and a customer map; no usage export, no config):

```bash
npx kirbege customers --from stripe --to metronome -o migration-map.csv
npx kirbege migrate compare --from stripe --to metronome --map migration-map.csv --period last-month
```

**In CI:** run `assure` daily ([scheduled workflow](examples/revenue-assurance/scheduled-reconciliation.yml)) and the
billing tests on every pull request ([GitLab example](examples/gitlab-ci/README.md)).

## Supported providers

| Provider | Usage and invoices (`assure`) | Recorder | Checked against a real account |
|---|---|---|---|
| Stripe | ✓ | ✓ | test mode |
| Metronome | ✓ | ✓ | sandbox |
| Lago | ✓ | ✓ | self-hosted (v1.57) |
| Orb, OpenMeter, Polar | ✓ | ✓ | not yet: built from the published API spec or SDK |
| Chargebee | ✓ | — | not yet: built from the published API spec |

Any other source can be given as files. What a reader marked "not yet" finds is at most potential, never confirmed:
before relying on it, check it against your own sandbox. Details, keys and caveats: [Providers](docs/providers.md).

## Safety

Kirbege is diagnostic. It reports differences between records. It does not decide what a customer owes, and
it doesn't act on its findings.

- **Read-only.** Only GET requests are sent to a provider, and for Metronome a fixed list of queries that read with
  POST (usage, prices, contracts). Anything else is refused before it leaves the process. Live data needs explicit
  consent (`--allow-live-read`), and for Stripe a restricted read-only key: a live secret key is always refused.
- **No automatic changes.** Corrections are written as files for you to review, never sent. Charges and credits
  are written only for confirmed findings; an event to send again or cancel also where the count is proven wrong and
  only what it changes on the bill is not.
- **Exact arithmetic.** Money is computed with exact decimals, never floats. Each invoice line is rounded
  separately, and the parts of a customer's findings add up exactly to the difference.
- **Secrets stay local.** Keys are read from the environment, never printed, never written to reports, and never
  sent to Kirbege. `--upload` (optional) sends the report to the hub. Your usage events are sent only if you
  also opt in to uploading evidence packs.

## Verification

Kirbege states nothing more strongly than its evidence:

- **Provider facts carry their basis.** Each rule (dedupe windows, age limits, invoice close) is marked as
  verified against the real provider, read in the provider's source, taken from its docs, or set per account.
  `kirbege providers` prints the matrix.
- **Invariants.** Tests over generated billing months (150 to 20,000 a test, the same ones in every pipeline) check,
  for example, that a consistent month has no findings, that one customer's data never changes another's findings
  and that nothing is confirmed past what is owed. `KIRBEGE_RUNS` and `KIRBEGE_SEED` run them on other cases.
- **Test coverage.** CI fails below 94% of lines or 87% of branches, and below a floor of its own for each package
  (`coverage-floors.json`: 99% of branches in the pricing engine, 96.8% in the reconciliation engine, from 77% to
  91.7% elsewhere). Mutation testing and an accuracy benchmark (planted faults, scored) guard the engine. The benchmark fails CI if detection gets worse.
- **Sandbox verification.** Provider rules are measured in Stripe test mode, the Metronome sandbox and a
  self-hosted Lago. Each check can be re-run with one command.

→ [Verification](docs/verification.md) · [Accuracy](docs/accuracy.md) · [Stripe](docs/stripe-verification.md) ·
[Metronome](docs/metronome-verification.md)

## Documentation

| | |
|---|---|
| [`scan`](docs/scan.md) | No setup: usage a Stripe account's meters counted and no invoice billed |
| [`assure`](docs/assure.md) | With your own usage export: the first run, reading the report, running it every day |
| [`migrate compare`](docs/migrations.md) | Switching providers: what each side bills every customer, before the cutover |
| [The drill](docs/drill.md) | Your usage reporting through seven failures around the end of a billing period |
| [Assure reference](docs/revenue-assurance.md) | Inputs, confidence, recovery deadlines, corrections, evidence, audit trail |
| [Causes](docs/causes.md) | Every cause a report groups findings by, and the advice for each |
| [Billing tests](docs/billing-tests.md) | Scenario files, meter rules, baselines, GitHub Action, pricing drift, webhooks |
| [Recorder](docs/recorder.md) | Test what your app actually sends; check a recording on its own ([reference](docs/recorder-reference.md)) |
| [Providers](docs/providers.md) | What is read from each provider, and how far it is verified |
| [Hub](apps/hub/README.md) | History, dashboard and alerts for uploaded reports (self-hostable) |
| [Architecture](docs/architecture.md) | Repository layout, development, test strategy |
| [Command reference](docs/cli.md) | Every command and exit code |

All pages: [docs/](docs/README.md). Step-by-step guides (Stripe and Metronome quick starts, exporting usage, mapping
customer IDs, running it daily, switching providers): [kirbege.com/guides](https://kirbege.com/guides/).

## Contributing

The most useful report is a wrong finding: a confirmed amount your data doesn't prove, or a loss that was missed.
Corrections to a provider fact and pull requests are welcome too, and there are issue templates for both kinds of
report. Start with [CONTRIBUTING.md](CONTRIBUTING.md); `npm ci && npm test` runs the unit tests with no setup. Report security problems
privately: [SECURITY.md](SECURITY.md). Changes: [CHANGELOG.md](CHANGELOG.md).

Kirbege is in beta, before version 1.0: a minor version may change behaviour.

## Licence

MIT ([LICENSE](LICENSE)). The exception is the hub's single sign-on and directory sync in `apps/hub/src/ee/`,
which are under the Business Source License 1.1 and loaded only when you configure them.
