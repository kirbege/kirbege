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
| `unit` | ~1,000 tests: pricing engine, reconciliation, readers against fakes shaped like each provider's real answers, CLI, hub (tenant isolation, roles, audit chain). | That providers still answer that way (see `stripe`, `metronome`, `lago`, `drift`). | — | `docs/coverage-audit.md` |
| `e2e` | The hub in a real browser: sign-in, findings, the close with a second approval, materiality, the audit log. | Other browsers than Chromium. | Chromium | `apps/hub/e2e/` |
| `coverage` | Statement and branch coverage (about 95.7% and 81.7%). | That covered code is checked: see `mutation`. | — | `coverage/` |
| `mutation` | The tests notice changed code: 94.0% of mutants killed in the engine (751 of 799, 2026-12-05), 98.2% in pricing (273 of 278, 2026-12-03). | — | 1–2 hours | `reports/mutation/` |
| `accuracy` | On thousands of generated months with planted faults (flat, tiered, minimum, JPY; separate and stacked faults; with and without a send log): every fault found, no finding on clean data, every amount exact. | Real customers' data, which no one has shared yet. | — | `docs/accuracy.md`, `docs/accuracy.json` |
| `release` | The packed npm packages install in an empty folder; the CLI runs the example and finds its 4 planted faults; the MCP server starts. | Publishing (never automatic). | — | the maintainers' release script |
| `container` | `typecheck`, `unit` and `e2e` pass from a clean checkout of HEAD (`git archive`), on a fresh machine. | — | Podman | — |
| `postgres` | The hub's tests, tenant isolation by row-level security included, on a real Postgres 16 (the default runs use embedded PGlite). | Other Postgres versions. | Podman | `.github/workflows/ci.yml` hub-postgres |
| `source` | 13 provider facts read in the providers' own code (Lago, OpenMeter, Polar, 3scale) are still there at their pinned commits. Each names the code and what in Kirbege depends on it. | That the code does what it says when run (only Lago is also run: `lago`). | git | `scripts/verify/source-facts.json` |
| `drift` | The same 13 facts on each provider's **current** default branch. A failure means the provider may have changed behavior. | — | git | same |
| `reference` | Other projects' real billing integrations (Metronome's billing tutorial, vBilling for Stripe and Metronome) run against Kirbege's stand-in provider; `assure` finds exactly the losses counted independently. | Behavior of the real providers (stand-ins). | Podman | `docs/reference-runs.md` |
| `lago` | A real Lago (v1.57.0, pinned): the reader's contract, and LiteLLM's exact Lago payloads with one call lost in an outage and one re-sent. `assure` must report bolt 1.50 USD confirmed and acme 0.30 USD to investigate. A fresh Lago each run, removed afterwards. | Lago's ClickHouse event store (Postgres only). | Podman | `docs/open-source-verification.md` §3 |
| `stripe` | Stripe test mode still answers as the readers expect (contract tests), the scale of amounts in JPY, UGX and ISK, and 11 ingest rules measured with `kirbege stripe probe`: duplicate identifiers, decimals, negatives, the 35-day and 5-minute limits. | Live-mode differences (none known). The three-decimal currencies (KWD and four others): the test account cannot use them, so their scale rests on Stripe's documentation. | `STRIPE_SECRET_KEY` (test) | `docs/stripe-verification.md` |
| `stripe-drafts` | 16 results on two test clocks: draft invoices finalize one hour after creation; usage sent during the draft is billed on it, after finalization on nothing; how each `proration_behavior` bills the part before a mid-period price change; and `assure`'s amounts on that account (10.00, 5.00, 4.00 USD). Cleans up. | A changed grace period; a change to a price on another meter; several changes in a period. | `STRIPE_SECRET_KEY` (test) | `docs/stripe-verification.md` (V8, V2) |
| `metronome` | Metronome's sandbox still answers as the readers expect (contract tests), and 9 ingest rules: the 34-day limit, one bad event refusing the whole request, a repeated `transaction_id` keeping the first value, unknown customers accepted silently, and (since 2026-12-09) one `transaction_id` on two billable metrics, the 128-character limit, the 24-hours-ahead limit, a negative value subtracted. | Late usage after an invoice finalizes (needs a billing cycle; checked by hand on 2026-12-03). | `METRONOME_API_TOKEN`, `METRONOME_SANDBOX=1` | `docs/metronome-verification.md` |
| `metronome-contracts` | End to end in the sandbox, in two phases of four customers (the trial allows five active), 1,000 units each. Overrides this month: a 0.5 multiplier, a 7¢ overwrite, a 0.5 multiplier on a product tag, and tiers (400 units at the list price, then half). Backdated to last month: a 150.00 USD prepaid commit (finalized invoice draws 100.00, this month's draft the 50.00 left), a 150.00 commitment with its 50.00 true-up, the same commitment with `do_not_invoice` (no true-up); and a 50.00 credit this month. The contract shapes the reader depends on; Metronome's invoices; `assure` finding nothing on either month except the unbilled commitment's 50.00 shortfall (potential); and, as a control, `--credits 80.00` reporting the 30.00 not drawn. Archives what it made. | Pricing-group and other specifiers, commit-rate overrides, tiered overrides on a tiered list price (reported as not modelled, not run). | `METRONOME_API_TOKEN`, `METRONOME_SANDBOX=1` | `scripts/verify/metronome-contracts.mjs` |
| `stripe-credit-notes` | End to end in test mode: a 10.00 USD invoice credited 3.00 before and 2.00 after payment. Stripe's `pre_payment_credit_notes_amount` and `post_payment_credit_notes_amount`; the reader's `creditNotesMinor` (500, lines still adding up to the total); one `credit_note` finding of 5.00 USD, to investigate. Cleans up. | Credit notes with refunds to a card (paid out of band here). | `STRIPE_SECRET_KEY` (test) | `scripts/verify/stripe-credit-notes.mjs` |
| `recorder-image` | The recording server's container image (`packages/recorder/Dockerfile`), built from the working folder and run as a test suite would: it does not start on 0.0.0.0 without a control token; with one, it becomes ready, answers control requests without the token with 401, records a Stripe meter event to the mounted folder, prices it from the mounted scenario file, lists it in `/requests`, answers a near-miss path with 404 and the route it meant, and passes its own health check. With python3 and pytest, the pytest plugin runs two tests against it. | Publishing the image; Testcontainers (checked by hand with testcontainers-python 4.15, recipe in docs/recorder.md). | Podman or Docker | `scripts/verify/recorder-image.mjs` |

### Providers with no running check

| Provider | Basis | Why not run |
|---|---|---|
| Orb | docs, official SDK | Closed source; no sandbox account. |
| Chargebee | docs (OpenAPI spec) | No test site yet. Chargebee test sites are free: the next one to add. |
| 3scale | source (`source` check) | No 3scale account; end of life in 2027. Readers tested with fakes in its exact JSON shapes. |
| OpenMeter, Polar | source (`source` check) | Not run as a service here. OpenMeter can be self-hosted: a candidate for a `lago`-style check. |

## Schedule

| When | What |
|---|---|
| Every push | `offline` (CI does this: `.github/workflows/ci.yml` on GitHub, `.gitlab-ci.yml` on GitLab) |
| Weekly | `drift`, `stripe`, `metronome` (the CI schedule runs the contract tests on Mondays) |
| Before a release | `all`, then `mutation` if the engine changed |
| When a provider fact changes | the provider's check, then update `providers-matrix.ts`, the profile, this page and the evidence doc together |

## Last run

2026-12-06 UTC, on Fedora with Podman 5.8, at commit 5e7da8c and earlier this session:

| Check | Result |
|---|---|
| `typecheck`, `unit` | ✓ 997 tests |
| `container` | ✓ 997 tests and 11 browser tests, from a clean checkout in Podman |
| `postgres` | ✓ 164 hub tests on Postgres 16. **It first failed**: test databases migrating in parallel on one server both created the server-wide `hub_app` role. Two hubs starting at once on one server would have hit the same thing. Fixed in `001_init.sql`. CI's hub-postgres job would have caught it but has never run (the repo is on GitLab). |
| `source`, `drift` | ✓ 13 of 13 at the pinned commits; none changed on the providers' current code |
| `lago` | ✓ under Podman: contract test, and `assure` reported bolt 1.50 USD confirmed and acme 0.30 USD to investigate, as recorded |
| `stripe` | ✓ contract tests (3) and probe (11 rules). The amount-scale contract test (a fourth) was added and passed afterwards, on its own |
| `stripe-drafts` | ✓ 16 of 16, the same as 2026-12-05 |
| `metronome` | ✓ contract tests (2) and the new ingest probe (5 of 5, `scripts/verify/metronome-probe.mjs`) |
| `metronome-contracts` | ✓ 10 of 10, 2026-12-09. Found and fixed on the first runs: Metronome repeats an override's product in `override_specifiers`, which the reader had treated as unmodellable (so both overrides were reported to investigate, never as confirmed); a credit needs a FIXED product; Metronome splits usage a credit pays for into its own line. Then 17 of 17 with the prepaid commit: Metronome dates a draw-down at the end of its invoice's period (November's at 1 December 00:00), which `assure` counts by invoice, as it should. Then 22 of 22 with tag-targeted and tiered overrides and postpaid commitments (in two phases of four customers, for the trial's limit of five active). Measured on the way: Metronome mirrors an override's tags into one specifier per tag (any tag matches; all tags within one specifier must); a tiered override bills one line per tier; a commitment's "applied" line is not in the invoice total, and its true-up is a separate scheduled invoice; `do_not_invoice` records no true-up, which `assure` reports. |
| `stripe-credit-notes` | ✓ 5 of 5, 2026-12-09 |
| `recorder-image` | ✓ 11 of 11 with Docker 29.10 and with Podman 5.8, 2026-12-09. Found on the way: Podman's default image format drops `HEALTHCHECK`, so the check builds with `--format docker` there. |
| `reference` | ✓ 6 of 6 recorded results (tutorial 15 dropped, 1.50 USD; tiers 0.78 USD; vBilling 18.75 USD on Stripe and Metronome, then clean after recovery). **It first passed falsely**: `run.sh` printed results without checking them, and the container ran as root, which ignores the read-only file behind the tutorial's "failed save", so it found 10 dropped images instead of 15. `run.sh` now asserts each recorded result and the container runs as an ordinary user. |
| `accuracy`, `mutation` | last run 2026-12-03 and 2026-12-05 (results above); not re-run this time |

## Known gaps

- **No customer data yet.** Accuracy is measured on generated data with planted faults; a design partner's real data
  is the next proof (roadmap G1).
- **The vBilling planted-bug run** (each retry under a new identifier) needs a hand edit to vBilling and is not in `reference`.
- **Hosted scan through the Stripe App** (OAuth) is tested with fakes only: the app is not published.
- **Chargebee, Orb, 3scale and OpenMeter** are not run against a real instance (table above).
