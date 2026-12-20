# Verification: what we check, how, and how to run it again

Internal. Every claim Kirbege makes, about its own correctness or about how a billing provider behaves, rests on
one of the checks below. Each one can be re-run with one command: `scripts/verify.sh <check>`. This page says what
each check proves, what it does not, and when it last ran.

## Rules

- **Nothing is stated more strongly than its evidence.** Provider facts carry a basis
  (`packages/core/src/providers-matrix.ts`): *verified* (measured against the real provider), *source* (read in
  the provider's own code, at a pinned commit), *docs*, *account* (set per account) or *unknown*. The website's
  provider pages are rendered from that table.
- **A check whose key is missing is "skipped", never "passed".** `verify.sh` exits 0 only if every check it ran
  passed.
- **Live providers are never written to.** Checks that write (the Stripe probe and fixtures, the Metronome probe)
  refuse anything but test-mode or sandbox credentials. Keys are read from the environment, never passed as arguments,
  written to disk or printed. Errors are redacted.
- **Other projects' code runs in a container** (`reference`), never on the host.
- **A check that fails because the provider changed is a finding, not a flake.** Update the fact, the model and the
  docs together, then the check.

## Quick start

```bash
scripts/verify.sh list                 # every check: what it needs and how long it takes
scripts/verify.sh offline              # typecheck, unit, source facts, release check: no keys
scripts/verify.sh container postgres   # the same from a clean checkout, and the hub on a real Postgres (Podman)
STRIPE_SECRET_KEY=sk_test_… METRONOME_API_TOKEN=… METRONOME_SANDBOX=1 scripts/verify.sh sandbox
scripts/verify.sh all                  # everything but mutation testing (about an hour)
```

Containers use Podman when it is installed (`CONTAINER_ENGINE=docker` to override). The image is
`scripts/verify/Containerfile`: Node 24, Python 3, git, curl and Chromium.

## The checks

| Check | What it proves | What it does not prove | Needs | Evidence |
|---|---|---|---|---|
| `typecheck` | The code compiles, strict TypeScript. | Behavior. | — | — |
| `unit` | About 4,150 tests: pricing engine, reconciliation, AI usage costs, readers against fakes shaped like each provider's real answers, CLI, hub (tenant isolation, roles, audit chain). | That providers still answer that way (see `stripe`, `metronome`, `lago`, `drift`). | — | `docs/coverage-audit.md` |
| `e2e` | The hub in a real browser: sign-in, findings, the close with a second approval, materiality, the audit log. | Other browsers than Chromium. | Chromium | `apps/hub/e2e/` |
| `coverage` | Statement and branch coverage (95.7% and 89.0% on 2026-12-19, in the pipeline's image; 98.1% of lines), with a floor for everything together and one for each package (`coverage-floors.json`, one point under what was measured: 99% of branches in the pricing engine, 96.8% in the engine, 77% in the Metronome reader, the lowest). `node scripts/coverage-by-folder.mjs` prints the table. | That covered code is checked: see `mutation`. | — | `coverage/` |
| `mutation` | The tests notice changed code: 94.0% of mutants killed in the engine (8,704 of 9,264) and 100% in pricing (338 of 338), 2026-12-18. It runs in seven parts (`MUTATION_PART`, listed in `stryker.config.mjs`), and each must reach 90%. Mutated: the pricing calculator, everything in `packages/core/src/engine/`, and since 2026-12-19 `proof.ts` (what may be confirmed), `minor.ts` (minor units) and `settled.ts` (95.4% of the 1,948 mutants of the part that holds them, that day). **Not mutated:** the providers' event rules (`meter.ts`), `sendcheck.ts`, `recorded.ts`, `exposure.ts`, `corrections.ts`, the provider readers, the command line and the hub: where a test is missing there, this check does not say so. Mutant runs use the pricing engine's and core's tests, less four files of generated cases that take minutes (`accuracy`, `made-up-months`, `owed-limit`, `invariants-corrections`); `npm test` runs those. | — | about 3 hours whole on 12 threads, a part 8–35 minutes, less when it reuses an earlier run (`--incremental`) | `reports/mutation/` |
| `generated` | The tests that make up their own cases, alone (`npm run test:generated`): the pricing properties against an oracle, generated months and worlds (nothing confirmed past what is owed, findings that add up, a right bill with no findings, the same report twice), the meter and the hub's totals. Every pipeline runs them on the same cases; `KIRBEGE_RUNS` and `KIRBEGE_SEED` run more of them from another seed (`vitest.generated.ts`). | Cases outside what the generators make: months are UTC calendar months with whole-cent prices and a meter that sums. | — | — |
| `accuracy` | On thousands of generated months with planted faults (flat, tiered, minimum, JPY; separate and stacked faults; with and without a send log): every fault found, no finding on clean data, every amount exact. | Real customers' data, which no one has shared yet. | — | `docs/accuracy.md`, `docs/accuracy.json` |
| `release` | The packed npm packages install in an empty folder; the CLI runs the example and finds its 4 planted faults; the MCP server starts. | Publishing (never automatic). | — | the maintainers' release script |
| `container` | `typecheck`, `unit` and `e2e` pass from a clean checkout of HEAD (`git archive`), on a fresh machine. | — | Podman | — |
| `postgres` | The hub's tests, tenant isolation by row-level security included, on a real Postgres 16 (the default runs use embedded PGlite). | Other Postgres versions. | Podman | `.github/workflows/ci.yml` hub-postgres |
| `source` | 9 provider facts read in the providers' own code (Lago, OpenMeter, Polar) are still there at their pinned commits. Each names the code and what in Kirbege depends on it. | That the code does what it says when run (only Lago is also run: `lago`). | git | `scripts/verify/source-facts.json` |
| `drift` | The same 9 facts on each provider's **current** default branch. A failure means the provider may have changed behavior. | — | git | same |
| `reference` | Other projects' real billing integrations (Metronome's billing tutorial, vBilling for Stripe and Metronome) run against Kirbege's stand-in provider; `assure` finds exactly the losses counted independently. | Behavior of the real providers (stand-ins). | Podman | `docs/reference-runs.md` |
| `lago` | A real Lago (v1.57.0, pinned): the reader's contract, and LiteLLM's exact Lago payloads with one call lost in an outage and one re-sent. `assure` must report bolt 1.50 USD confirmed and acme 0.30 USD to investigate. A fresh Lago each run, removed afterwards. | Lago's ClickHouse event store (Postgres only). | Podman | `docs/open-source-verification.md` §3 |
| `stripe` | Stripe test mode still answers as the readers expect (contract tests), the scale of amounts in JPY, UGX and ISK, and 15 ingest rules measured with `kirbege stripe probe`: duplicate identifiers, decimals, negatives, the 35-day and 5-minute limits. | Live-mode differences (none known). The three-decimal currencies (KWD and four others): the test account cannot use them, so their scale rests on Stripe's documentation. | `STRIPE_SECRET_KEY` (test) | `docs/stripe-verification.md` |
| `stripe-drafts` | 16 results on two test clocks: draft invoices finalize one hour after creation; usage sent during the draft is billed on it, after finalization on nothing; how each `proration_behavior` bills the part before a mid-period price change; and `assure`'s amounts on that account (10.00, 5.00, 4.00 USD). Cleans up. | A changed grace period (several changes in a period and another meter: `stripe-windows`). | `STRIPE_SECRET_KEY` (test) | `docs/stripe-verification.md` (V8, V2) |
| `metronome` | Metronome's sandbox still answers as the readers expect (contract tests), and 9 ingest rules: the 34-day limit, one bad event refusing the whole request, a repeated `transaction_id` keeping the first value, unknown customers accepted silently, and (since 2026-12-09) one `transaction_id` on two billable metrics, the 128-character limit, the 24-hours-ahead limit, a negative value subtracted. | Late usage after an invoice finalizes (needs a billing cycle; checked by hand on 2026-12-03). | `METRONOME_API_TOKEN`, `METRONOME_SANDBOX=1` | `docs/metronome-verification.md` |
| `metronome-contracts` | End to end in the sandbox, in two phases of four customers (the trial allows five active), 1,000 units each. Overrides this month: a 0.5 multiplier, a 7¢ overwrite, a 0.5 multiplier on a product tag, and tiers (400 units at the list price, then half). Backdated to last month: a 150.00 USD prepaid commit (finalized invoice draws 100.00, this month's draft the 50.00 left), a 150.00 commitment with its 50.00 true-up, the same commitment with `do_not_invoice` (no true-up); and a 50.00 credit this month. The contract shapes the reader depends on; Metronome's invoices; `assure` finding nothing on either month except the unbilled commitment's 50.00 shortfall (potential); and, as a control, `--credits 80.00` reporting the 30.00 not drawn. Archives what it made. | Pricing-group and other specifiers, commit-rate overrides, tiered overrides on a tiered list price (reported as not modelled, not run). | `METRONOME_API_TOKEN`, `METRONOME_SANDBOX=1` | `scripts/verify/metronome-contracts.mjs` |
| `stripe-credit-notes` | End to end in test mode: a 10.00 USD invoice credited 3.00 before and 2.00 after payment. Stripe's `pre_payment_credit_notes_amount` and `post_payment_credit_notes_amount`; the reader's `creditNotesMinor` (500, lines still adding up to the total); one `credit_note` finding of 5.00 USD, to investigate. Cleans up. | Credit notes with refunds to a card (paid out of band here). | `STRIPE_SECRET_KEY` (test) | `scripts/verify/stripe-credit-notes.mjs` |
| `stripe-windows` | Billing window edges on three test clocks: the period end is exclusive; a period that starts mid-minute is billed by whole minutes, floored; two price changes in one period; graduated tiers start again after a change; a change to another meter leaves the old meter's later usage unbilled; usage before a cancellation sent after it is never billed. `assure` and `scan` on that account. Cleans up. | A changed grace period; `prorate: false`; pausing. Cancelling with `prorate: false`. | `STRIPE_SECRET_KEY` (test) | `docs/stripe-verification.md` (Billing window edges) |
| `stripe-credit-grants` | Billing credits end to end on four test clocks, twelve customers: which grants Stripe uses on an invoice (priority, after a discount, limited to a price, another currency, effective or expiring around the period end, voided, expired, not yet in effect), what its ledger holds for each, the reader's position for each customer, `assure`'s findings for the month (four, to investigate), and the same month read again after the next invoices. Cleans up. | A grant limited to some of an invoice's prices; two subscriptions finalizing together; a voided invoice's credit given back; live mode. | `STRIPE_SECRET_KEY` (test) | `docs/stripe-verification.md` (V4) |
| `stripe-package-price` | Which quantity an invoice line carries for a price sold in packages, rounded up and down: the units, not the packages. `scan` on those invoices: all compared and clean, then usage that arrives late and starts another package (5.00 USD), or stays inside one (no amount). Cleans up. | A package price with free units or tiers (Stripe has neither). `assure` end to end. | `STRIPE_SECRET_KEY` (test) | `scripts/verify/stripe-package-price.mjs` |
| `dedupe-window` | How long Stripe (the v1 endpoint, the v2 endpoint and the v2 stream) and Metronome remember an event's identifier. Every day it sends new events and sends again the ones first sent 1, 2, 3, 7, 30, 34, 35 and 36 days before, once with the timestamp they had and once with another, then reads what was counted for the day before's. Each identifier is sent twice and no more, and nothing is kept between runs. | Anything before it has run on 37 days in a row. Ages between the ones it tries. Live mode. | A Stripe test key that may write meter events; a Metronome sandbox token, and for a scheduled run the ID of the sandbox's customer (`METRONOME_PROBE_CUSTOMER_ID`): Metronome's tokens do not say which account they are for, so an account where the probe's alias is another customer is refused before anything is sent | `scripts/verify/dedupe-window.mjs`; each scheduled run's log |
| `recorder-image` | The recording server's container image (`packages/recorder/Dockerfile`), built from the working folder and run as a test suite would: it does not start on 0.0.0.0 without a control token; with one, it becomes ready, answers control requests without the token with 401, records a Stripe meter event to the mounted folder, prices it from the mounted scenario file, lists it in `/requests`, answers a near-miss path with 404 and the route it meant, and passes its own health check. With python3 and pytest, the pytest plugin runs two tests against it. | Publishing the image; Testcontainers (checked by hand with testcontainers-python 4.15, recipe in docs/recorder.md). | Podman or Docker | `scripts/verify/recorder-image.mjs` |
| `cli-image` | The command line's container image (`packages/cli/Dockerfile`), built from the working folder and run as a job without Node would: it prints this checkout's version, runs as an unprivileged user, publishes no port and holds no npm; run as the caller on a mounted copy of `examples/token-ledger` with no network, `assure` prints the example's three findings, exits 1 and writes a report the caller owns; the Postgres driver for `ledger export` is installed. | Publishing the image; `ledger export` against a real database from inside the container; the BigQuery and Snowflake drivers, which are not in it. | Podman or Docker | `scripts/verify/cli-image.mjs` |

### Providers with no running check

| Provider | Basis | Why not run |
|---|---|---|
| Orb | docs, official SDK | Closed source; no sandbox account. |
| Chargebee | docs (OpenAPI spec) | No test site yet. Chargebee test sites are free: the next one to add. |
| OpenMeter, Polar | source (`source` check) | Not run as a service here. OpenMeter can be self-hosted: a candidate for a `lago`-style check. |

## Schedule

| When | What |
|---|---|
| Every push | `offline` (CI does this: `.github/workflows/ci.yml` on GitHub, `.gitlab-ci.yml` on GitLab) |
| Daily | `dedupe-window`, on GitLab only (a pipeline schedule of its own; it runs no other job) |
| Nightly | `generated`, twenty times over from a seed base a million further on each night, so no two nights run the same cases (`KIRBEGE_RUNS=20 KIRBEGE_SEED=<base>`; a failure prints both), on GitLab only (a pipeline schedule of its own, `SCHEDULE=nightly`) |
| Weekly | `drift`, `stripe`, `metronome` (the CI schedule runs the contract tests on Mondays) |
| Before a release | `all`, then `mutation` if the engine changed |
| When a provider fact changes | the provider's check, then update `providers-matrix.ts`, the profile, this page and the evidence doc together |

## Last run

The last full run was 2026-12-06 UTC, on Fedora with Podman 5.8, at commit 5e7da8c. A row with a later date was run again
on its own since:

| Check | Result |
|---|---|
| `typecheck`, `unit`, `coverage` | ✓ 2,335 tests (the 11 skipped need a real Postgres: see `postgres`), 2026-12-15. 997 tests in the full run |
| Integration suite (`npm run test:integration`, [testing/integration.md](testing/integration.md)) | ✓ 97 tests with Docker, 2026-12-15 |
| `container` | ✓ 997 tests and 11 browser tests, from a clean checkout in Podman |
| `postgres` | ✓ 532 hub tests on Postgres 16 with Docker, 2026-12-15 (3 more are the backup drill, run apart). In the full run: ✓ 164. **It first failed**: test databases migrating in parallel on one server both created the server-wide `hub_app` role. Two hubs starting at once on one server would have hit the same thing. Fixed in `001_init.sql`. CI's hub-postgres job would have caught it but has never run (the repo is on GitLab). |
| `source`, `drift` | ✓ 13 of 13 at the pinned commits; none changed on the providers' current code |
| `lago` | ✓ under Podman: contract test, and `assure` reported bolt 1.50 USD confirmed and acme 0.30 USD to investigate, as recorded |
| `stripe` | ✓ contract tests (3) and probe (11 rules). The amount-scale contract test (a fourth) was added and passed afterwards, on its own |
| `stripe-drafts` | ✓ 16 of 16, the same as 2026-12-05 |
| `metronome` | ✓ contract tests (2) and the new ingest probe (5 of 5, `scripts/verify/metronome-probe.mjs`) |
| `metronome-contracts` | ✓ 10 of 10, 2026-12-09. Found and fixed on the first runs: Metronome repeats an override's product in `override_specifiers`, which the reader had treated as unmodellable (so both overrides were reported to investigate, never as confirmed); a credit needs a FIXED product; Metronome splits usage a credit pays for into its own line. Then 17 of 17 with the prepaid commit: Metronome dates a draw-down at the end of its invoice's period (November's at 1 December 00:00), which `assure` counts by invoice, as it should. Then 22 of 22 with tag-targeted and tiered overrides and postpaid commitments (in two phases of four customers, for the trial's limit of five active). Measured on the way: Metronome mirrors an override's tags into one specifier per tag (any tag matches; all tags within one specifier must); a tiered override bills one line per tier; a commitment's "applied" line is not in the invoice total, and its true-up is a separate scheduled invoice; `do_not_invoice` records no true-up, which `assure` reports. |
| `stripe-credit-notes` | ✓ 5 of 5, 2026-12-09 |
| `stripe-windows` | ✓ 18 of 18, 2026-12-14 (the first run's one miss was the script's own assumption, billing to the second: Stripe's whole-minute behaviour is now pinned; `assure`'s cancellation finding fixed in between) |
| `stripe-credit-grants` | ✓ 37 of 37, 2026-12-15, the credit reader's first run against an account. **It first passed 33 of 37**: a grant not yet in effect when the invoice finalized has no ledger entry at Stripe, and the reader compared nothing for that customer. Fixed the same day. |
| `stripe-package-price` | ✓ 12 of 12, 2026-12-16. The line carries units: `scan` had left these lines out, and now compares them. |
| Sandbox checks re-run, 2026-12-15, at commit 88a0a06 and again on 15569ca | ✓ `stripe` (4 contract tests, 15 ingest rules), `stripe-drafts` 16 of 16, `stripe-credit-notes` 5 of 5, `stripe-windows` 18 of 18, `metronome` (3 contract tests, 9 ingest rules), `metronome-contracts` 22 of 22: every result as recorded. Read-only re-runs on the older fixtures gave the recorded amounts: Stripe `scan` 70.00 USD confirmed, `drift` clean, `assure` 4 findings and 135.00 USD confirmed; Metronome `assure` for November 2 findings and 23.00 USD confirmed. `lago` was not run. |
| `scripts/verify/metronome-pricing-units.mjs` (not in `verify.sh` yet) | 15 of 16, 2026-12-15, its only run. Kirbege's reading held for all three customers. The miss was the script's own assumption (one usage line where Metronome splits it at a credit), corrected and checked against the recorded lines, not run again. |
| `dedupe-window` | Run once by hand, on 20 December 2026 (UTC), against Stripe test mode and a Metronome sandbox: day one of the measurement, so no age has an answer yet. That run showed that Stripe's v1 and v2 endpoints share one list of identifiers (sent through one and again through the other, the second is refused as a repeat), and that Metronome takes 20 values of a group key in one usage query. The daily schedule has not started; a day without a run leaves that day's ages unread. Its test runs it for 45 made-up days against stand-ins with a known memory, and it reads that length back (`packages/providers/test/dedupe-window-probe.test.ts`) |
| `recorder-image` | ✓ 11 of 11 with Docker 29.10 and with Podman 5.8, 2026-12-09. Found on the way: Podman's default image format drops `HEALTHCHECK`, so the check builds with `--format docker` there. |
| `cli-image` | ✓ 7 of 7 with Docker 29.10 and with Podman 5.8, 2026-12-14. Under rootless Podman the check keeps the caller's user mapping (`--userns keep-id`), so the mounted folder stays writable. Trivy 0.77 on the built image the same day: no HIGH or CRITICAL finding that has a fix. |
| `reference` | ✓ 6 of 6 recorded results (tutorial 15 dropped, 1.50 USD; tiers 0.78 USD; vBilling 18.75 USD on Stripe and Metronome, then clean after recovery). **It first passed falsely**: `run.sh` printed results without checking them, and the container ran as root, which ignores the read-only file behind the tutorial's "failed save", so it found 10 dropped images instead of 15. `run.sh` now asserts each recorded result and the container runs as an ordinary user. |
| `accuracy` | ✓ 2026-12-15: every planted fault found, no amount off. The months where two faults offset each other are scored on their own since that day: the benchmark had expected both halves, which was the wrong answer |
| `mutation` | ✓ 2026-12-18: every part at 90% or more (the lowest, invoice terms, 91.5%), the engine 94.0% and pricing 100%. The engine now has 9,264 mutants (3,983 on 2026-12-15), and the weekly run outgrew CI's time limit, so it runs in seven parts, each reusing the last week's results. The first whole run found four parts between 84.9% and 88.8%. The tests written to raise them found findings whose words were wrong ("beyond the ledger" for a bill below it, "what the provider counted" where the requests sent were compared, "potential, not confirmed" in a confirmed finding), a usage charge confirmed as wrong that could not be priced, and one run's report changed by another's (see the changelog). On 2026-12-15 it found 0 units read as "some usage". |

## Known gaps

- **No customer data yet.** Accuracy is measured on generated data with planted faults; a design partner's real data
  is the next proof (roadmap G1).
- **The vBilling planted-bug run** (each retry under a new identifier) needs a hand edit to vBilling and is not in `reference`.
- **Hosted scan through the Stripe App** (OAuth) is tested with fakes only: the app is not published.
- **`kirbege costs`:** which tokens each provider counts where, and the shapes of OpenAI's and Anthropic's usage and cost
  reports, come from their documentation (read 2026-12-14). Neither has been checked against a real account's export.
- **Stripe credit grants** were run in test mode only (`stripe-credit-grants`), not on a live account. Amounts in a
  Metronome custom pricing unit are not compared; their quantities were run in a sandbox, on draft invoices only.
- **Chargebee, Orb and OpenMeter** are not run against a real instance (table above).
