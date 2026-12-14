# Kirbege

[![npm](https://img.shields.io/npm/v/kirbege)](https://www.npmjs.com/package/kirbege)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Node 22+](https://img.shields.io/badge/node-%3E%3D22-informational)

**Test your billing before you ship. Check your invoices after.** Kirbege is an open-source tool for usage-based
billing. Before release, it tests that your code bills what you intend. In production, it compares your own usage
records with what your billing provider counted and invoiced, and shows each difference with its evidence.

Usage billing is a chain: your app records usage, sends it to a billing provider, the provider counts it, and an
invoice is issued. Any link can fail without an error. Kirbege compares every link, customer by customer, and
gives each gap an amount, its evidence and what to do before the invoice closes. It only reads, and it runs where
your data is.

Website and guides: **[kirbege.com](https://kirbege.com)**.

Kirbege is for engineering and finance teams that bill by usage (API calls, tokens, GPU-hours) on Stripe,
Metronome, Lago, Orb, OpenMeter, Polar, Chargebee or 3scale.

## Why Kirbege?

Billing failures are quiet. The usual ones:

- **Lost usage:** recorded by your app, never sent, or dropped by the provider (too old, malformed, rejected).
- **Duplicate billing:** a retry sent under a new identifier and counted twice.
- **Invoice mismatches:** the invoice bills a different quantity than the provider counted, or a different price
  than your plan.
- **Late events:** usage that reaches the provider after the period's invoice is finalized, and is never billed.
- **Migration mistakes:** a new provider that bills some customers differently from the old one.
- **Pricing drift:** a price changed in the provider's dashboard that no longer matches the plan you sell.

What makes it different:

- **Evidence, not estimates.** Every finding is `confirmed` (provable from the data), `potential` (relies on a model
  of the provider's rules) or `investigate` (unexplained, never counted as money at risk).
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
through eight failures around the end of a billing period and compares what each one bills with a run where nothing
failed.

→ [Billing tests](docs/billing-tests.md) · [Recorder](docs/recorder.md) · [The drill](docs/drill.md) ·
[Four ways of reporting usage, drilled](examples/drill/README.md)

### Provider migration validation

Switching providers? Run both in parallel, then compare what each one bills every customer before you cut over.
The command exits 1 until every customer matches, and writes a sign-off report.

```bash
npx kirbege migrate compare --from stripe --to metronome --map migration-map.csv --period 2026-11 -f markdown
```

→ [Migrations](docs/migrations.md)

## Example finding

From [examples/revenue-assurance](examples/revenue-assurance/README.md), a month with four planted faults (output abridged):

```
4 discrepancies: 3 confirmed, 1 potential, 0 to investigate.
  Confirmed, not billed     300.00 USD
  Confirmed, over-billed    120.00 USD
  Potential, over-billed    180.00 USD (not yet confirmed by the provider)

[critical] Confirmed · Late usage · cus_cove · not billed 200.00 USD
  Event evt_7 was sent but arrived outside the window the provider bills this period from (rejected: too_old)
  - ledger evt_7: cus_cove: 2000 at 2026-01-15T12:00:00Z
  - submitted recording.jsonl #7: cus_cove: 2000 at 2026-01-15T12:00:00Z → rejected: the event was 40.5 days old
    when it arrived; the limit is 35 days
  - provider_total provider-usage.csv: the provider counted 0 for cus_cove, 2000 below the ledger, which covers this event
  → How to recover: Too late to send it the normal way: Stripe has already finalized the invoice for this period,
    so usage sent now is not billed on it. Bill 200.00 USD by hand, as an invoice item on the next invoice for cus_cove.
  disc_1cab9c955736fd16
```

The event reached Stripe about 40 days late, past its 35-day limit. The finding is **confirmed** because Stripe's
own total (0) proves the drop; without that total it would be **potential**, resting only on Kirbege's model of
Stripe's rules. The report also groups findings by cause, with advice for each.

## Quick start

Requires Node 22 or newer.

**See it work, without an account:**

```bash
git clone https://github.com/Kirbege/kirbege && cd Kirbege/examples/revenue-assurance
npx kirbege assure -c billing.yml --ledger ledger.csv --recording recording.jsonl \
  --provider-usage provider-usage.csv --invoices invoices.json \
  --start 2026-01-01T00:00:00Z --end 2026-02-01T00:00:00Z
```

**On your own Stripe account** (a test key, or a restricted `rk_live_` key with read access and `--allow-live-read`):

```bash
export STRIPE_SECRET_KEY=rk_test_...
npx kirbege scan              # no config: a year of meters against finalized invoices
npx kirbege init              # set up kirbege.yml for any provider: a few questions
npx kirbege ledger check      # check your usage export before the first run
npx kirbege assure            # the full reconciliation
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
| 3scale | ✓ | — | not yet: built from its source code (end of life in 2027) |

Any other source can be given as files. Before relying on a reader marked "not yet", check it against your own
sandbox. Details, keys and caveats: [Providers](docs/providers.md).

## Safety

Kirbege is diagnostic. It reports differences between records. It does not decide what a customer owes, and
it doesn't act on its findings.

- **Read-only.** Only GET requests (and Metronome's usage query) are sent to a provider. Anything else is refused
  before it leaves the process. Live data needs explicit consent (`--allow-live-read`), and for Stripe a restricted
  read-only key: a live secret key is always refused.
- **No automatic changes.** Corrections are written as files for you to review, never sent, and only for
  confirmed findings.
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
- **Invariants.** Property tests over 150 generated billing months check, for example, that a consistent month has
  no findings and that one customer's data never changes another's findings.
- **Test coverage.** CI fails below 94% of lines or 80% of branches. Mutation testing and an accuracy benchmark
  (planted faults, scored) guard the engine. The benchmark fails CI if detection gets worse.
- **Sandbox verification.** Provider rules are measured in Stripe test mode, the Metronome sandbox and a
  self-hosted Lago. Each check can be re-run with one command.

→ [Verification](docs/verification.md) · [Accuracy](docs/accuracy.md) · [Stripe](docs/stripe-verification.md) ·
[Metronome](docs/metronome-verification.md)

## Documentation

| | |
|---|---|
| [`scan`](docs/scan.md) | No setup: usage a Stripe account's meters counted and no invoice billed |
| [`assure`](docs/assure.md) | With your own usage export: the first run, reading the report, running it every day |
| [The drill](docs/drill.md) | Your usage reporting through eight failures around the end of a billing period |
| [Assure reference](docs/revenue-assurance.md) | Inputs, confidence, recovery deadlines, corrections, evidence, audit trail |
| [Causes](docs/causes.md) | Every cause a report groups findings by, and the advice for each |
| [Billing tests](docs/billing-tests.md) | Scenario files, meter rules, baselines, GitHub Action, pricing drift, webhooks |
| [Recorder](docs/recorder.md) | Test what your app actually sends; check a recording on its own ([reference](docs/recorder-reference.md)) |
| [Migrations](docs/migrations.md) | Parallel-run parity before switching providers |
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

Kirbege is pre-1.0: a minor version may change behaviour.

## Licence

MIT ([LICENSE](LICENSE)). The exception is the hub's single sign-on and directory sync in `apps/hub/src/ee/`,
which are under the Business Source License 1.1 and loaded only when you configure them.
