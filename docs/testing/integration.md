# End-to-end integration tests

> Detection accuracy against injected billing faults, with an independent billing oracle and PostHog, Trigger.dev and
> QuestDB workloads, is a separate suite: [reference-workloads.md](reference-workloads.md) (`npm run test:reference`).

`npm run test:integration` runs Kirbege the way it is deployed: the hub built from `apps/hub/Dockerfile`, a real
Postgres 17, the CLI as its own process, and stand-ins for every outside service, all started by one command and all
removed afterwards. The unit tests (`npm test`) check the rules in-process; this suite checks that the pieces work
together over real sockets, TLS, Docker networking and the database.

## Running it

You need Docker (with Compose v2), Node 22+, `openssl` and `gpg` (the backup scripts use it).

```sh
npm ci
npm run test:integration -- --quick   # the quick subset, for each change: about 20 s, plus the image build
npm run test:integration              # everything, before a merge: about 30 s, plus the image build
```

Options (everything else goes to vitest):

| Option | What it does |
|---|---|
| `--quick` | Only `integration/tests/quick/`. |
| `--with-drill` | Also the existing backup drill, `apps/hub/test/backup-restore.test.ts` with `BACKUP_DRILL=1`, on the stack's Postgres. |
| `--with-browser` | Also the existing browser tests (`npm run test:e2e`; needs Chromium, see `vitest.e2e.config.ts`). |
| `--keep` | Leave the stack running afterwards and print how to remove it; settings are in the printed `env.json`. |
| `-- <file or -t name>` | Run some tests only, e.g. `npm run test:integration -- integration/tests/full/auth.int.test.ts`. |

At the end it prints how long each phase and each test file took, and a ✓ or ✗ per part. On a failure the last 300
lines of each container's log are saved in `reports/integration/<project>.log` (ignored by git).

## What it starts

`integration/run.mjs` does, in order:

1. Makes this run's secrets (Postgres password, `HUB_ENCRYPTION_KEY`, a Resend key, a Stripe app key) and a TLS
   certificate authority valid for two days, whose private key is deleted as soon as it has signed the stub
   certificate. Nothing is read from your `.env`.
2. Builds the hub image, tagged for this run only (`localhost/kirbege-hub:bc-it-<random>`, removed at teardown, so
   branches in other worktrees can run at the same time), and, at the same time, the CLI and hub with `tsc -b`.
3. Starts `integration/compose.yaml` under a project name of its own (`bc-it-<random>`), so it never touches the
   `kirbege` stack from the root `compose.yaml` or another run.
4. Applies the migrations once, to a template database, and copies it (`create database … template`) for each hub.
5. Runs the tests (vitest, files in parallel), then removes the stack and its volumes: after a pass, a failure, an
   error or Ctrl-C.

The stack:

| Service | What it is |
|---|---|
| `db` | `postgres:17-alpine` on tmpfs with `fsync=off`: fast, and gone when it stops. |
| `stubs` | `integration/stubs/stub-server.mjs`: answers, over TLS, as `api.stripe.com`, `api.resend.com` and `hooks.slack.com` (network aliases) and records every request. Stripe answers reads only: any write but the OAuth token exchange is refused and flagged. |
| `hub` | The hub image, for most tests. Sign-in limits per address are raised, because every test reaches it from one address. |
| `hub-strict` | The same image with low limits (`HUB_RATE_LIMIT_*`), for the 429 tests. |
| `hub-aux` | The same image on a quiet database, for the retention purge and backup tests. |
| `gateway` | `integration/stubs/gateway.mjs`: forwards ports published on `127.0.0.1` to the services inside. |

Why nothing can leave the machine: `db`, `stubs` and the hubs are only on the `internal` network, which Docker creates
with no route out (`internal: true`). The hubs trust this run's CA (`NODE_EXTRA_CA_CERTS`), so they talk to the stubs
through their real HTTPS clients; a request to any other host fails instead of leaving. The network test checks this
from inside the hub container. Only the gateway is also on a normal network, to publish ports, each on 127.0.0.1 and
on a port the runner picked as free.

The hubs run as in production (`NODE_ENV=production`, the image's own user), with `HUB_HOSTED_SCAN=1`, a Stripe app
(client id `ca_integration`) and Resend configured, all pointing at the stubs.

## What it covers

| Area | File | Through |
|---|---|---|
| Core path: email sign-in, onboarding, CLI upload, API, a status change, CSV, a Slack alert | `quick/core-path` | HTTP, CLI process, Resend and Slack stubs |
| CLI: `assure` text, `--json`, `-o`, `--markdown`, `--corrections`, `--evidence`, `--fail-on`; `run -f text/json/junit/markdown`; `--upload`, `--upload-evidence`, read-only and wrong tokens, a failed run reported to the hub, https enforced; provider APIs over HTTP: Stripe (`STRIPE_API_URL`, meter totals and invoices, GET only, a plain-http address elsewhere refused), Metronome (`METRONOME_API_URL`) and Orb stand-ins, each run's findings uploaded | `full/cli` | the built CLI (`packages/cli/dist/bin.js`) |
| Sign-in: the email link (GET shows a button, POST signs in, once), no enumeration, redirect to sign-in, cookie flags and security headers, origin and CSRF checks, confirming by email before sensitive changes, passkeys (register, sign in, confirm, wrong origin, replay), sign out and sign out everywhere | `full/auth` | HTTP, a software authenticator (`apps/hub/test/webauthn-authenticator.ts`) making real WebAuthn responses |
| Organizations, members (with their email), the plan's member limit, each role's rights, role change and removal, ownership transfer, projects, API tokens (shown once, stored hashed, revoked), isolation: 16 pages and exports and 11 changes of another organization are 404, and its API objects never come back | `full/orgs-roles` | HTTP |
| Account deletion (refused for a sole owner, then allowed after a transfer; the email in no table; sessions end; comments removed on request) and organization deletion (its data and tokens gone, another's kept) | `full/account-deletion` | HTTP, a scan of every table |
| Statuses through the workflow, a viewer refused, assignment (with its email), comments (followers told without the text), redaction (the text gone from page and table), bulk decisions, second approval of decisions (approve, reject, the proposer refused) | `full/workflow` | HTTP |
| Month-end close: amounts, sign-off note rule, second approval of a sign-off; materiality rule with and without second approval, and reopening when lowered; exports: findings CSV, charges CSV, close CSV, audit CSV, organization JSON (notice included, no token, webhook or session) | `full/close-exports` | HTTP |
| Alerts: Slack webhook validation, stored encrypted with a hint, email and Slack after an upload, a failed run alerting, Resend request shape, a broken webhook recorded without its URL, a channel threshold, removing a channel | `full/alerts` | Resend and Slack stubs |
| Hosted Stripe scan: key rules (no secret or live key), stored encrypted, scan with GET only, stable finding ids; Connect Stripe: authorize redirect, wrong code, single-use state, code exchange with the app key, refresh token stored encrypted, scan with the access token, disconnect, non-admins refused; no write ever reached Stripe | `full/hosted-scan` | the hub's real HTTPS client against the Stripe stub |
| Audit chain intact after real changes, the app role unable to change it, a changed entry shown as broken | `full/audit` | HTTP, Postgres |
| Rate limits (429 with `Retry-After`): uploads, API reads, exports (per person), other changes, sign-in links (silently), wrong API tokens per address | `full/rate-limits` | `hub-strict` |
| Local by default: the image refuses to start with a non-local published address, a non-local base URL, remote access over http, https without a mailer, or sign-in links to the log; DNS rebinding refused (421); every published port on 127.0.0.1; no route to the internet from the hub; the provider names resolve to the stubs | `full/network` | `docker compose run/exec/ps` |
| Retention purge run by the hub's own scheduler after a restart (old data gone, recent kept, logs without emails); `scripts/backup/backup.sh` (encrypted: no table name, email or webhook in the file), `restore.sh` into a new database with `verify-restore` (credentials decrypt), a wrong passphrase refused, and a hub on the restored database answering the old token with the same findings | `full/maintenance` | the scripts, `pg_dump`/`pg_restore` from `postgres:17-alpine` |

The browser flows (`apps/hub/e2e`) and the backup drill's failure cases (a changed backup, a non-empty target,
expired backups) are not repeated here: `--with-browser` and `--with-drill` run those existing tests.

## What it does not cover

- **Google, Microsoft and single sign-on (WorkOS).** Not configured on these hubs; `apps/hub/test/account-security.test.ts`
  and `apps/hub/e2e/sso.e2e.test.ts` cover them in-process.
- **The CLI's other Stripe and Metronome commands over HTTP** (`stripe scan`, `drift --from stripe`, `import --from stripe`,
  `customers`, `migrate`): they build the same clients, with the same `STRIPE_API_URL` and `METRONOME_API_URL`, but
  only `assure` is run here. Lago, OpenMeter, Polar and Chargebee take an address like Orb does; only Orb is exercised.
  The live checks (`npm run test:live`) read real sandboxes.
- **Commands that read files only** (`costs`, `ledger check`, `migrate drill`): they contact nothing, so there is no
  connection to test here; the tests in `packages/cli/test` run them whole.
- **Scheduled jobs other than the retention purge**: the weekly digest, missing-run alerts and scheduled hosted
  scans run on timers (15 minutes to a week); their logic is covered by unit tests.
- **Remote access that does start**: an https deployment behind a TLS proxy. The guard is tested; a working remote
  setup is not.
- **The MCP server, the GitHub Action, the recorder and the Stripe App**: separate packages with their own tests.
- **Plans and billing for the hub itself**: there is no page to change a plan; tests that need more members or
  projects than a trial allows set the plan in the database (`setPlan` in `integration/lib/hub.ts`).
- Some checks read the database directly (as its owner) where the HTTP interface cannot show the fact: that a
  credential is stored encrypted, that an email is in no table, or to age rows for the retention purge.

## Adding a test

1. Put the file in `integration/tests/full/` (or `quick/` if it is fast and guards something every change could
   break), named `<area>.int.test.ts`.
2. Make everything it needs itself, with a random suffix (`uid()` in `integration/lib/env.ts`): its own people,
   organizations and webhook paths. Files run in parallel against the same hubs, so never depend on another file,
   on counts across the whole hub, or on order between files. Within a file, tests run in order.
3. Use the helpers in `integration/lib/`:
   - `new HubBrowser(env.main)`: `signIn(email)` (by the emailed link), `setUp(orgName)` (organization, project and a
     write token), `get`, `post` (adds the CSRF token and `Origin`; pass `{ csrf: false }` or `{ origin }` to test the
     checks), `confirmByEmail()`. Redirects are not followed.
   - `api(token, path)`, `findings(token)`, `assureUpload(token, args)`, `cli(args, env)`.
   - `emailsTo(address)`, `waitForEmail(address, match)`, `slackPosts(path)`, `stubRequests(host)`, `waitFor(what, fn)`.
   - `sql(database, query, params)` for facts the HTTP interface cannot show (databases: `hub_main`, `hub_strict`,
     `hub_aux`), `setPlan(orgId, plan)`, and `compose(args)` for the stack itself.
4. A test that changes a hub's state for everyone (restarting it, exhausting an address-wide limit) belongs on
   `hub-strict` or `hub-aux`, in a file of its own, or on a new hub service in `integration/compose.yaml` (copy one;
   it gets its own database from the template in `run.mjs`).
5. A new outside service: add it to the stub (a handler and a network alias, and its name to the certificate in
   `run.mjs`), never let the hub reach the real one. Stripe must stay read-only: the stub flags any write.
6. Run `npm run test:integration -- integration/tests/full/<file>`, then the whole suite, then `npm run lint`.

## Speed

Measured on the development laptop (12 cores, Docker 29), image layers cached:

| Phase | Seconds |
|---|---|
| Image build: nothing changed / hub source changed / no cache at all | 0.4–1 / 24 / 34 |
| Postgres, stubs and gateway up | 6 |
| Migrate the template once, copy it for three hubs | 0.4 |
| Three hubs up and healthy | 6.5 |
| Tests, quick subset (1 file, 5 tests) | 2.7 |
| Tests, full suite (13 files, 94 tests when timed, 97 since, in parallel; the CLI file is the longest at 12 s) | 14.7 |
| Teardown | 1 |
| **Total, quick / full** (image cached) | **17 / 29** |
| `--with-drill` (6 tests) / `--with-browser` (14 tests) | +13 / +21 |

The first build on a cold disk cache was slower (about 21 s with every layer cached), because Docker reads the
whole build context. Every number above is from a run that passed.

## Memory

At its peak, during the tests, the full suite uses about 0.9 GB above an idle machine:

| Part | MiB |
|---|---|
| vitest: 4 worker threads (`pool: 'threads'`) | ~230 |
| Three hubs | ~220 |
| Postgres: mostly its tmpfs data directory, which counts as memory | ~190 |
| CLI processes the CLI tests start | ~100–200 |
| Stubs and gateway | ~40 |

Keep it there:

- Workers are threads, not forked processes. Eight forks used about 800 MiB for the same wall time, because each
  loads its own copy of vitest and the workspace sources. The tests wait on HTTP, so more workers do not help.
- Health checks run every second only while a container starts (`start_interval`), then every minute. Each check
  starts a new `node` process (~50 MiB).
- Postgres runs with 32 MB of shared buffers and keeps at most 64 MB of WAL on its tmpfs.

The image build runs `tsc` on the host (~500 MiB) alongside `docker build`. Building in sequence would lower the
peak but take longer.
