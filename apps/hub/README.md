# Kirbege hub

The hosted half of Kirbege: history, a dashboard and alerts for the revenue assurance reports that
`kirbege assure --upload` sends. Everything self-run stays free; the hub is what the paid plans will sell.

**What it stores:** reports. Each report holds findings, customer IDs, amounts and the evidence lines behind them.
Uploads never carry provider keys (Stripe, Metronome) or your usage export; those stay where the CLI runs. Two
opt-ins change that, and only when used: evidence packs (`--upload-evidence`) hold the usage events behind a
finding, and the hosted Stripe scan stores one encrypted Stripe credential per project. `kirbege drill --upload`
adds drill scorecards: verdicts and totals of a test of your reporting code, with no customer ID or usage.

## How it works

```
your CI job                                        hub
kirbege assure ... --upload  ── GET  /api/v1/statuses ──▶  statuses your team set (resolved, ignored, ...)
                               ── POST /api/v1/reports  ──▶  run history, findings, email alerts
```

1. Sign in with an emailed link, create an organization and a project, and create an API token in Settings.
2. Set `KIRBEGE_HUB_URL` and `KIRBEGE_HUB_TOKEN` in the job and add `--upload` to `kirbege assure`.
   From GitHub Actions or GitLab CI you can store no token at all: trust the repository in Settings → API access
   ("CI without a stored token"), give the job an ID token for the hub (GitHub: `permissions: id-token: write`;
   GitLab: `id_tokens: KIRBEGE_ID_TOKEN: aud: <hub address>`), set `KIRBEGE_HUB_PROJECT` to the project's id
   (shown with the rule; not a secret), and leave `KIRBEGE_HUB_TOKEN` unset. The CLI exchanges the ID token for a
   project token that lasts 30 minutes. The job names its project because a rule only says who may upload: any
   organization on a hub can write a rule for any repository, and it must not thereby receive that repository's
   reports. A rule that lets jobs upload must name a branch or a tag (on GitLab, a protected environment will do);
   one that names none gives read access only. Each ID token is exchanged once. On
   GitHub the CLI asks for a new one at every upload; a GitLab job has the one token it was given, so give each
   `--upload` command a job of its own there. On GitHub only `push`, `schedule`, `workflow_dispatch`, `release` and `merge_group` jobs get
   a token: other events, `pull_request` among them, can run someone else's code under the branch's name.
   On GitLab a rule's branch must be protected, and an environment named without a branch must be a
   protected environment, since a job on any branch can name an unprotected one; on GitHub a rule that names an
   environment must name the branch too. Self-managed GitLab or GitHub
   Enterprise Server: list the issuer in `HUB_CI_ISSUERS`.
3. Each upload is a run. Findings keep their stable IDs across runs: new ones are marked and emailed (confirmed
   only), findings a newer run no longer finds are marked as such, and statuses set in the dashboard are applied
   to the next run, so resolved findings stop failing the job.

**Alerts** go by email to members with alerts on and to Slack channels (incoming webhooks):
- new confirmed discrepancies in an upload;
- a run that failed before uploading (`--upload` reports the error, with keys, tokens and local paths removed),
  at most once an hour per project;
- a missing run: a project set to expect a report every N hours that has none for longer, once per gap.

**Alert rules.** Each Slack channel (set by admins) and each member's email (set by the member) has a rule for money
alerts: a minimum amount, in the project's currency, and a minimum confidence (confirmed only; confirmed or
potential; any). A money alert (new confirmed findings, fixes that did not take, fixes due before the close) is sent
when its largest finding reaches the amount and its most certain finding reaches the confidence; amounts are
compared in exact decimals. Operational alerts (failed and missed runs, unusual usage) ignore the rules. Each alert is
still sent once: findings, closing fixes and anomalies are deduplicated by ID as before.

**First look.** An empty project offers sample data: the repository's example, marked as sample and removable in
one click.

**For finance.**
- **Customer pages:** each customer has a page with usage and charges per period, every finding with how to recover
  it, and what was recovered.
- **Trend:** confirmed revenue not billed, confirmed over-billing and revenue recovered, per period. A chart from
  three periods on, with a table view; a table before that.
- **Close page:** one billing period as finance closes it. Invoiced against what your records say should have been
  billed, with customers billed less and more kept apart (never netted, on the page or in the CSV); confirmed under- and
  over-billing found (not what a later report took back and nobody settled, or a false positive),
  as a share of invoiced revenue in integer basis points, and where it went (prevented, billed after, credited,
  written off, still open, and what was settled without recovering all of it); potential findings shown apart; open findings by age; every customer with a total row; a
  CSV per customer for the close file; and a print layout.
- **Sign-off:** members and up sign off a period with a note, required while material confirmed findings are open.
  It records who, when and the numbers; a later run or status change that moves any of them shows the period as
  changed since sign-off, naming what moved. Sign-offs are only added, never edited, and are in the audit log and
  the data export. Signing off changes no finding and sends nothing to the provider.
- **Materiality:** admins set a threshold per project in Settings. Open findings below it fold into one line on the
  overview, the findings list, customer pages and the close page, with a link to show them. They stay in every
  export and alert rule, and nothing is resolved for you unless you turn on the rule. The rule (per project, off
  by default) marks confirmed findings under the threshold that are still New as Accepted risk after each upload,
  with a note saying so; findings someone is working on, reopened, or whose proposal a person rejected are left alone. A finding whose cause adds up to the threshold or more stays open, potential findings are never
  accepted, a finding the rule accepted reopens when a later run puts it at or above the threshold, and with second
  approval on the rule only proposes. Written-off amounts are reported as written off, never as recovered.
- **Chain coverage:** `/o/:org/coverage` shows, for every project, which links of the billing chain its latest run
  checked and how many of its runs in the last 90 days checked each link, so a clean project is read alongside how
  much was checked.
- **Evidence packs:** with `kirbege assure --upload --evidence <dir> --upload-evidence`, the packs the CLI writes
  (one per customer: a Markdown summary and that customer's events as CSV) are stored with the run. The hub checks
  the CSV against the SHA-256 the pack states, keeps both hashes, and never changes a pack; they go with their run
  at the retention limit. Customer pages list them and finding pages link to the one for their period; opening and
  downloading are audited, and the page says whether both files still match their hashes. Off unless asked for,
  since packs hold usage events and reports never do.
- **Second approval (maker-checker):** an admin can require a different member to approve each period sign-off.
  One member prepares it; another approves it on the same numbers. The preparer cannot approve, and a prepared
  sign-off whose numbers moved has to be prepared again.
  The same setting covers decisions that settle a finding with an amount (recovered, accepted risk, false
  positive), one at a time or in bulk: they are proposed, and the finding keeps its status and counts as open
  until a different member approves. An approval on a changed amount is refused; the proposer can withdraw, others
  can reject. The overview, the findings list (Waiting for approval) and the close page show what is waiting, the
  API reports it as `awaitingApproval`, and the finding page names who proposed and who approved.
- **Plain language:** findings show their type (Late usage, Wrong price), what the amount should have been and was,
  how sure Kirbege is, and the evidence by source (your usage records, sent to the provider, the provider's
  total); the formula and internal codes are under Technical detail.
- **Weekly digest:** a weekly email (Mondays, 08:00 UTC; each member can turn it off) gives new findings, what is
  still open, what was recovered, and the deadlines coming up. Organizations are done one at a time: one whose digest
  cannot be put together is tried again at the next hourly check, and the others still get theirs.
- **HTML email:** every email has an HTML version alongside the plain text.

**Currencies.** A project can hold findings in several: a Stripe scan uploads a report for each. Amounts in two currencies
are never added together. Totals are in the project's currency (the newest upload's; of one scan's reports, the one
with the most findings so far), and what is open in any other is said beside them. Counts are of findings in all of
them. A report retires findings in its own currency only.

**A scan and a reconciliation of the same month.** Both can find the same units of one invoice line. Both findings are
kept, and the amount is counted once: in every total, in `charges.csv`, in the digest and in alerts. Two findings are the
same money only when both cite the same invoice line, never because their amounts are equal. The reconciliation's carries
the amount, unless the scan's was decided first or is worth more; the other's page says where it is counted, and the
decision is made there. If one was settled for less than the other finds, the larger stays open and counts only what is
left, says that part is counted elsewhere, and is left out of `charges.csv` (which names the customer). If one finds the
line billed too little and the other too much, they contradict each other: both stay open, each names the other, and
neither is in `charges.csv` until someone looks. A scan's finding belongs to the month of the reconciliation it shares a
line with, at the close, in the trend and in the period filter. A report closes only findings of its own kind: a
reconciliation never closes a scan's, or the other way round.

**A customer whose plan is not known.** Where the invoices do not say which plan a customer is on, the report says so, and
the hub shows what they used and were invoiced, and no difference: not on the customer's page, at the close (which says
how many there are) or in the usage revenue Kirbege watches.

**Causes and decisions.** Open findings are listed by cause, each with its advice and totals. One decision applies
to a whole cause, or to ticked findings. Findings already recovered, accepted or marked false positive are left as
they are.

**Workflow.** Each finding moves through **New → Acknowledged → Investigating → Correction prepared**, and ends as
**Recovered** (say how: billed after all, usage corrected, or credited), **Accepted risk** (written off) or **False
positive**. The first four count toward revenue at risk, alerts and the close window. "Correction prepared" means a
correction is ready for someone to approve; Kirbege never sends one. Stored as `status` + `resolution` (migration
010), so older clients and the CLI's `--previous` keep working: the API and the status form accept either vocabulary
(`open`, `resolved` + resolution, `ignored`), `GET /api/v1/discrepancies` returns both `status` and `workflow`, the CSV
export ends with a `workflow` column, and the CLI sees Acknowledged and Correction prepared as `investigating`.

**Statuses in an uploaded report.** The CLI carries statuses over from its previous report (`--previous`). For a finding
the hub has not seen, the uploaded status is kept. One exception: when the organization requires a second approval, a
status that settles a finding with an amount (recovered, written off, false positive, ignored) is not applied by the
upload, because an upload token is not a second person. The finding arrives New with that decision proposed, and a
member approves or rejects it; a decision the status form itself would refuse (credited without its credit note)
arrives New with a note saying why. The upload's answer counts them (`awaitingApproval`), and the audit log records
`report.decisions_carried` with what was applied, proposed and refused. For a finding the hub already has, an uploaded
status changes nothing: the hub's own is kept. The one case an upload reopens is a usage correction that did not reach
the bill. (A Stripe scan compares invoices that are final, which corrected usage does not change: an issue a scan found
cannot be settled as a usage correction, and one settled so that a scan still finds is reopened.)

**Recovered revenue.** Resolving a finding records how it was settled:
- billed after all
- credited or refunded
- usage corrected before the invoice
- written off
- not an issue

The first three record the amount recovered: the finding's own impact, or an amount you enter. Billed after all and
credited also need the provider's document: the invoice, invoice item or credit note ID (`in_…`, `ii_…`, `cn_…`, or
another provider's ID). The decision has to fit what was found: a credit does not settle usage nobody billed, and billing
more does not settle over-billing. The form does not offer either, and an upload with one arrives New with a note saying
why. Only with a document does the money count as recovered; older entries without one are shown apart, as
recorded without a provider document, and not counted. Usage corrected before the invoice needs none: it is
prevented, an estimate, and the totals are never added together. The overview shows
revenue recovered and over-billing refunded, the figures that show what Kirbege is worth. Resolutions flow back
to the CLI with the statuses.

**Unusual usage.** When a run covers a period that has ended, each customer's recorded usage is compared with their
usual: the median of up to six earlier periods (the latest run of each), so one odd month does not raise a flag the
next. Customers whose usage stopped, fell below half of usual, or rose above three times usual are shown and alerted
once; each project can set its own share and multiple (Settings → Alerts → Unusual usage). A customer under 1%
of the usual total both before and now is left out. A member reviews each flag on the
overview or the run as **a problem** or **expected**, with an optional reason; the review is kept once and written to
the audit log (`anomaly.reviewed`), and the detected numbers themselves cannot be changed. Your
records and the provider can agree while both are wrong, for example when usage is no longer recorded at all; the
reconciliation alone cannot see that. When the runs carry the provider's own counts, usage that **reached the provider** is compared too: a
customer whose submitted usage stopped or fell by more than half while their recorded usage held is alerted as
"Usage stopped reaching the provider", the signature of a broken integration.

**Assignment.** A finding can be assigned to a member, who gets an email. The list filters by "Assigned to me".

**Connect.** Each project has a Connect page with the config, a token and a daily GitHub Actions workflow, filled in
with this hub's address.

**Read API.** A project token reads its own project, never another:
- `GET /api/v1/runs`
- `GET /api/v1/runs/:id`
- `GET /api/v1/discrepancies` (the same filters as the page: `status`, `confidence`, `category`, `customer`,
  `period`, `group`, `direction` (`under` or `over`), `active=1`, `pending=1`). Each finding carries its recovery advice,
  customer name and `awaitingApproval`, and the `currency` and `minorUnitDigits` its amounts are in. To add amounts up,
  add `countedMinor`: what the finding counts for beside the others about the same invoice lines. `countedIn` is the ID
  of the finding that carries its amount (`active=1` leaves such a finding out), `partCountedIn` one that carries part of
  it, and `conflictsWith` one that says the opposite of the same line. `recoveredMinor` is the amount somebody entered;
  `countedRecoveredMinor` is what counts as recovered, and the one to add up (also the `recovered` column of
  `discrepancies.csv`).
- `GET /api/v1/discrepancies/:id`
- `GET /api/v1/causes` (one entry for each cause and currency, with `currency` and `minorUnitDigits`; usage not billed
  and over-billing are separate amounts, `confirmedUnderMinor` and `confirmedOverMinor`, `potentialUnderMinor` and
  `potentialOverMinor`, and are never taken from each other)
- `GET /api/v1/exposure`
- `GET /api/v1/drills` and `GET /api/v1/drills/:id` (reporting drills, below)

**Amounts are exact.** Every amount in the API and in a report (`impactMinor`, `recoveredMinor`,
`expectedChargeMinor`, the summary totals) is a JSON integer in minor units, and always one a JSON number holds
exactly: at most 9,007,199,254,740,991 (2^53 − 1, about 90 trillion in a two-decimal currency) either side of zero.
An upload with an amount outside that range is refused (400), and so is one whose amounts fit one by one but not
added together. A total over several runs that would pass the range is not returned rounded: the request fails (500)
with a message that says so. The format of the API did not change.

A token with "Read and upload" access can also upload reports, failures, evidence packs and drill scorecards
(`POST /api/v1/reports`, `/api/v1/failures`, `/api/v1/runs/:id/evidence`, `/api/v1/drills`); a "Read only" token is
refused there (403). Give dashboards and
the MCP server (`packages/mcp`) read-only tokens.

**Reporting drills.** `kirbege drill --upload` sends the scorecard of a drill of your usage reporting
([docs/drill.md](../../docs/drill.md)): when it ran, the commit and branch, and each scenario's verdict. The project's
Reporting drills page (linked from Reconciliations) lists them, so a team can show that each release's reporting was
put through the same failures. Only verdicts and totals are kept: the hub drops every other field it is sent, so a
scorecard holds no customer ID, event or recording. A drill's page says what got worse since the drill before it on
the same branch, and the organization is alerted when a scenario that came through no longer does. A stored drill is never changed; it goes with the project, the
organization or the retention period. A drill is a test of reporting code against the provider's rules as modelled,
not a finding: it never counts toward revenue at risk.

**Your data.** The owner can export everything as JSON (tokens by prefix only) and delete the organization for
good, with everything it owns.

Pages: overview (confirmed and potential exposure, recovered, recent runs), discrepancies (filters, CSV export,
detail with evidence, calculation, history and status), customers, runs, settings (projects, tokens, members,
retention, audit log).

## Browser tests

`npm run test:e2e` serves the hub on a local port and drives it through Chromium (playwright-core): sign-in by
link, a finding with its provider document, a close prepared and approved by two people, materiality, and the audit
log as an auditor. It fails on any server error, console error or CSP violation. Install the browser once with
`npm exec -w @kirbege/hub -- playwright-core install chromium`, or set `CHROME` to a Chromium binary. CI runs it on every push.

## Run it locally

```bash
npm run build
node apps/hub/dist/server.js        # http://localhost:8787, embedded database in ./.hub-data
```

Without `RESEND_API_KEY`, emails (including sign-in links) are printed to the terminal. Then upload a report:

```bash
KIRBEGE_HUB_URL=http://localhost:8787 KIRBEGE_HUB_TOKEN=kbk_... \
  npx kirbege assure -c examples/revenue-assurance/billing.yml --ledger examples/revenue-assurance/ledger.csv \
  --recording examples/revenue-assurance/recording.jsonl --provider-usage examples/revenue-assurance/provider-usage.csv \
  --invoices examples/revenue-assurance/invoices.json --start 2026-01-01T00:00:00Z --end 2026-02-01T00:00:00Z --upload
```

## Deploy

One Node process (22 or later; the image runs 24) and one Postgres database: no queue, no cache, no separate worker.
Alerts that could not be delivered wait in the database (`notification_outbox`) and are sent again, for up to a day.

| Variable | |
|---|---|
| `DATABASE_URL` | Postgres connection string (Neon, Supabase, RDS, ...). Migrations run at start-up. |
| `HUB_BASE_URL` | Public `https://` address. With https, the hub refuses to start without `DATABASE_URL`, `RESEND_API_KEY`, `HUB_EMAIL_FROM` and `HUB_ENCRYPTION_KEY` (unless `HUB_DEV_EMAIL_TO_LOG=1`). An address not on this machine also needs `HUB_REMOTE_ACCESS=1`. |
| `HUB_REMOTE_ACCESS` | `1`: the hub is meant to be reached from other machines. Needs an https `HUB_BASE_URL` behind a TLS-terminating proxy. Without it the hub serves this machine only ([docs/deploy.md](../../docs/deploy.md), "Remote access"). |
| `HUB_HOST` | Address to listen on. Default `127.0.0.1`; anything else needs `HUB_REMOTE_ACCESS=1` (or `HUB_IN_CONTAINER=1`, which the image sets, with the port published on `127.0.0.1` and `HUB_PUBLISH_ADDRESS` saying so). |
| `HUB_PUBLISH_ADDRESS` | Where the container's port is published (`compose.yaml` passes it, default `127.0.0.1`). The image refuses to start without it unless `HUB_REMOTE_ACCESS=1`, and refuses a non-local one. |
| `HUB_RATE_LIMIT_<NAME>` | Overrides one request limit as `max/seconds` (for example `HUB_RATE_LIMIT_API_READ=1200/60`). Names and defaults: `RATE_LIMIT_DEFAULTS` in `src/ratelimit.ts` (`SIGNIN_EMAIL` also sets the limit on links to confirm it is you). Limits are kept in Postgres and shared by every hub process; they cannot be turned off. |
| `RESEND_API_KEY`, `HUB_EMAIL_FROM` | Email through Resend: sign-in links, invitations, alerts. |
| `HUB_ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts stored credentials (Slack webhook URLs, Stripe keys and refresh tokens) with AES-256-GCM. Required with https. Keep it outside the database. |
| `HUB_ENCRYPTION_KEYS_PREVIOUS` | Earlier keys, comma-separated, base64: used only to decrypt, during a key rotation (below). |
| `HUB_TRUST_PROXY` | `1` when exactly one reverse proxy (a load balancer, Cloudflare) appends to `X-Forwarded-For`. The per-address sign-in and API limits then use the last address in it, the one the proxy added; otherwise the header is ignored, because a client could set it to dodge the limit. |
| `HUB_HOSTED_SCAN` | `1` turns on the hosted Stripe scan (off by default). Needs `HUB_ENCRYPTION_KEY`. |
| `HUB_STRIPE_APP_CLIENT_ID`, `HUB_STRIPE_APP_KEY` | The Kirbege Stripe App's client id, and your own restricted key with Write on Connect OAuth (for the token exchange only). Offers **Connect Stripe**, the only way to scan a live account. Allow `<HUB_BASE_URL>/stripe/connected` as a redirect. See [apps/stripe-app](../stripe-app/README.md). |
| `HUB_STRIPE_APP_AUTHORIZE_URL` | Optional: a test install link, before the app is published. |
| `HUB_GOOGLE_CLIENT_ID`, `HUB_GOOGLE_CLIENT_SECRET` | Optional: **Continue with Google**. A Google Cloud OAuth client (web application) with the redirect URI `<HUB_BASE_URL>/auth/callback/google`. |
| `HUB_MICROSOFT_CLIENT_ID`, `HUB_MICROSOFT_CLIENT_SECRET` | Optional: **Continue with Microsoft**. An Entra app registration for "any organizational directory and personal Microsoft accounts", redirect URI `<HUB_BASE_URL>/auth/callback/microsoft`, with the optional ID token claims `email` and `xms_edov` (without `xms_edov`, work accounts sign in by email link once and link Microsoft on their Account page). |
| `HUB_WORKOS_CLIENT_ID`, `HUB_WORKOS_API_KEY` | Optional: **single sign-on** (SAML or OIDC) through WorkOS, set up per organization by its owner. Redirect URI `<HUB_BASE_URL>/sso/callback`. |
| `HUB_WORKOS_WEBHOOK_SECRET` | Optional: **directory sync** (SCIM). The secret of a WorkOS webhook endpoint at `<HUB_BASE_URL>/api/webhooks/workos`, sending the `dsync.user.*` events. |
| `HUB_SSO_EVERY_PLAN` | `1`: single sign-on and directory sync for every organization, whatever its plan. For a self-hosted hub with an enterprise licence; see "Enterprise Edition" below. |
| `HUB_SSO_REDIRECT_ORIGINS` | Optional, comma-separated https origins the single sign-on page may send the browser to besides the WorkOS API: for a WorkOS custom authentication domain. Origins only, no path or wildcard. |
| `HUB_CI_ISSUERS` | Optional, comma-separated `provider=issuer` pairs for CI uploads without a stored token, besides GitHub Actions and gitlab.com: `gitlab=https://gitlab.example.com`, `github=https://ghe.example.com/_services/token`. |
| `HUB_DB_STATEMENT_TIMEOUT_MS` | The longest one database statement may run, and a transaction may sit idle, in milliseconds. Default `60000`; `0` for no limit. Past it Postgres cancels the statement and the request is answered 503 with `Retry-After`. Deleting an organization or an account has its own, longer limit. |
| `HUB_DB_POOL_MAX` | Database connections this process keeps at most. Default `10`. Each process has its own pool: keep processes × this under the database's `max_connections`. A request that waits 10 seconds for a connection is answered 503. |
| `HUB_SCHEDULER` | `0`: this process runs no scheduled jobs. Jobs are claimed in the database, so any number of processes may run them. |
| `HUB_DATA_DIR` | Where the embedded database lives without `DATABASE_URL` (default `./.hub-data`): local use only. |
| `HUB_DEV_EMAIL_TO_LOG` | `1`: print every email, sign-in links included, to the process's output instead of sending it. For a private demo. Refused with `NODE_ENV=production`. |
| `PORT` | Default 8787. |

Build and start with `npm ci && npm run build && node apps/hub/dist/server.js`, or use the container image
(`apps/hub/Dockerfile`). The scheduled jobs (missed-run alerts, alert retries, the weekly digest, the
daily retention purge, hosted scans) run inside the process. One instance is enough; more are safe, because each job is
claimed in the database and runs once. `GET /healthz` answers `ok` while the database does.

**Ready-made setups** ([docs/deploy.md](../../docs/deploy.md)): `compose.yaml` runs the hub and Postgres on one
machine with Docker or Podman; `render.yaml` deploys the hub to Render, with the database on Neon.

## Signing in

- **Email link** (always on): a link that works once, for 15 minutes. Opening it shows a button, so mail scanners
  that open links do not use it up. The same answer whether or not an account exists.
- **Passkey**: added on the Account page, then "Sign in with a passkey" on the sign-in page. Bound to this hub's
  host name, so it cannot be phished, and the device's PIN, fingerprint or face is required.
- **Google, Microsoft** (when configured): OpenID Connect with PKCE, state and nonce; the ID token's signature,
  issuer, audience and expiry are checked. A new account is created only from an email the provider vouches for
  (Google: `email_verified`; Microsoft: `xms_edov` or a personal account). Anyone can link either on the Account
  page; it is then matched on the provider's stable id, never on email.
- **Single sign-on** (when configured): owners set it up in Settings → Security for their email domains and send
  their IT admin to WorkOS's setup pages (verify domains, connect the identity provider, optionally directory sync).
  WorkOS does not check that the person owns the email the identity provider sends, so the hub accepts only
  addresses at the organization's own domains that WorkOS shows as verified, from a profile of that same
  organization. People without a membership join with the role the owner chose, or are not added.
- **Single sign-on and directory sync are paid** (Enterprise Edition, below): on Business and Enterprise, or as a
  $150-a-month add-on on Starter and Growth (`organizations.sso_addon`, set by hand until billing exists). When an
  organization stops qualifying, nothing is deleted: single sign-on stops, a "single sign-on only" rule asks for a
  passkey instead, and directory sync still removes people but no longer adds them.
- **Directory sync**: a person is added only when their address is at a domain the organization listed and WorkOS
  shows as verified. A person deactivated or removed in the customer's directory loses the membership at once. Every
  session of theirs ends when their address is at such a domain; otherwise only the sessions opened through that
  organization's single sign-on end. The owner is never removed this way (the audit log says so instead). Events are
  signature-checked (HMAC, 5 minutes) and applied once.

**Confirming it is you.** Creating API tokens, managing members, Slack channels, Stripe credentials, retention,
second approval, exports, deletion, security settings, passkeys and linked accounts need the session to have signed
in or confirmed in the last 10 minutes. Otherwise the hub asks for the passkey, or sends a confirmation link that
only works in the same browser, then returns to the page. A confirmation link confirms that one session and nothing
else: opened in another browser it signs nobody in, and it still works where it was asked for. Confirmation links
have a limit of their own ("Sign-in limits", below).

**Organization rules** (Settings → Security, owners and admins): require a passkey (or the organization's single
sign-on), or single sign-on only (owners may still use a passkey, so a broken identity provider cannot lock everyone
out), and a shorter session lifetime. A rule the person setting it does not meet is refused. Rules apply to browser
sessions, not API tokens.

A passkey counts for an organization's rule only once that organization approved it, because adding one needs only an
email confirmation: whoever can read a member's mailbox could add their own. A passkey is approved by an admin
(Settings → Security, while a rule is on), with the rule when the admin turning it on has just used it, when it is
added in a session opened by the organization's single sign-on, or when it is added right after using a passkey that
already counts. To have one approved, the member uses it to open the organization and asks there; until they ask,
the organization's admins see nothing about it, because anyone can be added to an organization by email address without
agreeing to it. An approval ends when the member is removed, by an admin or by the directory: added again, they ask for a
new one. The consequence to plan for: an admin who loses their only approved passkey needs another admin to
approve the replacement. An organization with one admin and one approved passkey has nobody to do that, and only
the hub's operator can let them back in (by setting the organization's `sign_in_policy` back to `any` in the
database). Keep a second approved passkey or a second admin.

**Account page** (`/account`, from your email address in the header): every session with its device and sign-in
method (end any one, or all), passkeys, linked Google and Microsoft accounts, and your recent security activity. A
sign-in from a device you have not used before is emailed to you; every sign-in and sign-out is in the audit log of
each organization you belong to.

## Security model

- **Tenant isolation in the database.** Every table with an organization's data has `org_id` and a Postgres
  row-level security policy. Tenant queries run as role `hub_app` with `app.org_id` set for the transaction, so a
  missing `where` clause cannot leak another organization's rows. The owner role is used only to resolve
  tokens, sessions and memberships, and to create organizations (`src/auth.ts`, `src/orgs.ts`). Tests check
  that a tenant cannot read or write another's rows, and that pages of another organization return 404.
- **Secrets as hashes.** Sign-in links (15 minutes, single use), sessions (30 days at most, 7 days idle) and API tokens are 256-bit
  random values stored only as SHA-256 hashes. A token is shown once and belongs to one project: it reads that
  project through the read API, uploads to it only with "Read and upload" access, and reaches nothing else. Tokens
  can be revoked.
- **Browser protections.** Cookies are HttpOnly and SameSite=Lax, plus Secure over https. Form posts must come
  from the hub's own origin and carry a CSRF token. The Content-Security-Policy allows no scripts, except one file
  from the hub's own origin (`/static/passkey.js`) on the pages that use passkeys (sign-in, Account, confirm), and
  every value from a report is HTML-escaped. CSV exports neutralize spreadsheet formulas.
- **Sign-in state.** OAuth states and passkey challenges are random, stored hashed, used once and expire (10 and 5
  minutes); an OAuth callback is accepted only in the browser that started it. Passkeys store public keys only.
  Linked identities, passkeys, devices and the security history belong to the person and are read only by the
  hub's system role, never under an organization.
- **Roles.** Owner and admin manage projects, tokens, members, retention and the sign-off rules. Members change
  statuses and sign off periods. Viewers read. Auditors read, see the full audit log with its hash check, get no
  emails unless they turn them on, and can be given an end date after which they no longer open the organization.
  Findings are assigned only to people who can work on them (not viewers or auditors).
- **Invitations.** An invitation is mail from the hub to someone who did not ask for it, so it says who added
  them and is limited: 30 a day per inviter across their organizations, 3 a day to one address whoever invites it
  (`HUB_RATE_LIMIT_INVITE`, `HUB_RATE_LIMIT_INVITE_EMAIL`). An organization's name cannot hold a link or a line
  break, and one person owns at most 10 organizations.
- **Changes that silence the hub.** Materiality, automatic acceptance, anomaly thresholds, the upload schedule, the
  scan schedule and disconnecting Stripe need a confirmation in the last 10 minutes, like members, tokens and alert
  channels. A member's own alert switch and rule do not.
- **A database that stops answering.** A statement has a time limit and a request waits a bounded time for a
  connection (`HUB_DB_STATEMENT_TIMEOUT_MS`, `HUB_DB_POOL_MAX`). Past either, the transaction is rolled back and the
  request is answered 503 with `Retry-After`, instead of requests piling up behind one stuck query.
- **Alerts are not lost to a bad minute.** An alert or invitation the mail service or Slack did not take is kept in
  the database and sent again (after 1, 5, 15 and then every 60 minutes) for up to a day, then dropped and logged.
  Delivery is at least once: a hub stopped between sending and recording it sends that message again. An upload's
  alerts (and a hosted scan's) are queued in the same transaction as its run and sent once it has committed: the run
  and its alerts are stored together, or neither is.
- **Cloudflare.** Email addresses are marked `email_off`, so Cloudflare's email obfuscation, which needs a script,
  leaves them readable.
- **Logs.** Logs are structured JSON with request IDs, routes, statuses and durations. They never contain
  secrets, email addresses, request bodies or report contents.
- **Audit log.** Uploads, status changes, sign-offs, tokens, members, projects, materiality and retention changes
  are recorded. Entries are append-only: `hub_app` may insert and read them, never update or delete. Each entry
  carries the SHA-256 of its contents and of the previous entry in its organization (a hash chain, written under a
  per-organization lock). The audit page (owners, admins, auditors) recomputes the chain and names the first entry
  that does not fit; the latest hash is shown and is in every export, so a rewrite of the whole chain after a point is
  detectable once that hash is kept elsewhere. Every entry has a hash: one without breaks the chain like a changed one.
- **Stored credentials.** Slack webhook URLs, pasted Stripe test keys and Stripe refresh tokens are encrypted with
  AES-256-GCM under `HUB_ENCRYPTION_KEY` (each bound to its row, a webhook to its channel and a Stripe credential
  to its project, so a value copied to another row does not decrypt), shown only by their last four characters,
  decrypted only to use, and never logged.
- **Sign-in limits** are kept in Postgres (hashed keys), so they hold across hub processes and restarts. Sign-in
  links: 30 per client address every 15 minutes, and 5 per email address every 15 minutes and 20 a day. The client
  address is checked first, so a client over its limit cannot use up the links of an address it names. Links to
  confirm it is you are counted apart, 5 per address every 15 minutes, so sign-in requests others make for the
  address cannot use them up; `HUB_RATE_LIMIT_SIGNIN_EMAIL` sets both. Passkey, Google, Microsoft and single sign-on
  attempts have their own per-address limit (60 per 15 minutes).
- **Audit chain checks.** A page view checks the entries written since the last full check (after confirming the
  entry that check ended on is unchanged); a full check from the first entry runs daily and on request
  ("Check from the first entry now"). The CSV download is streamed.
- **Evidence storage** is limited per plan (trial 100 MB, starter 1 GB, growth 10 GB, business 100 GB, enterprise 1 TB).
- **Key rotation.** Make a new key current (`HUB_ENCRYPTION_KEY`) and move the old one to
  `HUB_ENCRYPTION_KEYS_PREVIOUS`; restart; run `npm run rotate-keys -w @kirbege/hub` with the same environment. The
  container image has no npm: there, run `node apps/hub/dist/rotate-keys.js` in the hub's container (with compose,
  `docker compose exec hub node apps/hub/dist/rotate-keys.js`). It
  re-encrypts every stored credential under the new key, prints counts only, and adds an audit entry per
  organization. When it reports nothing left under a previous key, remove `HUB_ENCRYPTION_KEYS_PREVIOUS`.
- **Retention.** Each organization keeps runs and findings for a set period (default 400 days, from 30 to 3650),
  and a daily purge deletes anything older. A settled finding is kept for as long as another finding about the same
  invoice lines is still detected: without it, money billed or credited already would read as open again.
- **Plans** (approved 2026-12-05; `PLAN_LIMITS` in `src/orgs.ts`): Starter $99/month up to $100k of usage revenue
  watched a month (1 project, 3 people), Growth $399 up to $1M (5 projects, 20 people), Business $999 up to $5M (20
  projects, 100 people), Enterprise quoted above that. Each also caps uploads per 30 days and evidence storage.
  Nothing limits how many invoices, events or customers are read. **Usage revenue watched** is measured, not
  declared (`src/usage-revenue.ts`): the expected usage charges of the latest run of each billing period, per
  calendar month, sample data left out, averaged over the last three complete months. Bands are in USD; other
  currencies are shown as measured and compared by hand, never converted with a guessed rate. Two complete months in
  a row above the band show an upgrade notice in Settings; monitoring and alerts never stop.
- **The CLI side.** The CLI sends tokens only over https (plain http only to localhost), never prints them, and
  names report sources by file name, so no local paths are uploaded.

- **Hosted scan (opt-in).** Connect Stripe uses OAuth with read-only app permissions: Stripe refuses writes, and
  the customer can uninstall the app. The hub stores the refresh token only, encrypted and bound to its project
  (AES-GCM associated data), refreshes it under a row lock (Stripe replaces it on every exchange), keeps access
  tokens in memory for the scan, and clears the connection when Stripe refuses a refresh. The OAuth state is
  random, stored hashed, single-use, tied to the user who started it and expires in 10 minutes. Pasted keys are
  accepted for test mode only (`rk_test_`). A hosted scan reads the newest 20,000 finalized invoices of the last 95
  days at most, and is stopped after 10 minutes; the project then says so. `kirbege stripe scan` from your own
  machine or CI has no time limit, and no invoice cap unless you give `--max-invoices`.

## Not built yet

- Billing for the paid plans (Stripe subscriptions).
- Generic webhook notifications (Slack only for now).
- Managed reconciliation of the full chain (`assure`) in the hub. The hosted Stripe scan (Connect Stripe) covers
  counted vs invoiced; the rest needs the customer's usage, which stays with them.

## Enterprise Edition

Single sign-on and directory sync (`src/ee/`: WorkOS, the plan check, their routes) are under the
[Business Source License 1.1](src/ee/LICENSE), not MIT. You can read, change and test them freely; using them in
production needs a commercial licence: a hosted plan that includes them, or an enterprise licence for a self-hosted
hub (then set `HUB_SSO_EVERY_PLAN=1`). Each version becomes MIT four years after it is published.

Everything else in the hub, including passkeys and Google and Microsoft sign-in, is MIT and free on every plan, and
does not depend on that folder: `src/ee/` is loaded only when `HUB_WORKOS_API_KEY` and `HUB_WORKOS_CLIENT_ID` are set.
A hub without them runs MIT code only, and builds and runs with `src/ee/` deleted (`src/enterprise.ts` is the seam;
`test/licence-boundary.test.ts` checks that nothing else imports from it).
