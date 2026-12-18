# Data inventory

What Kirbege collects, where it goes, why, and how long it stays. Written from the code (December 2026); the
source of truth for each row is the file named. Keep it current: rule 11 of
[DEVELOPMENT_SAFETY_RULES.md](DEVELOPMENT_SAFETY_RULES.md).

## Two products, two data flows

| | Self-run (CLI, GitHub Action, MCP server, self-hosted hub) | Hosted hub (operated by Simply Technical) |
|---|---|---|
| Where it runs | The customer's machine, CI or servers | Render (hub) and Neon (Postgres), United States |
| Who holds the data | The customer only. Nothing is sent to Kirbege's operator. | The operator, as the customer's processor or service provider for report data |
| Provider credentials | Environment variables on the customer's side, in memory only | Never uploaded; only the optional hosted Stripe scan stores one, encrypted |

The rest of this document is about the hosted hub unless it says otherwise.

## Self-run: what the CLI reads and writes

| Data | Source | Where it goes | Notes |
|---|---|---|---|
| Usage ledger (customer IDs, quantities, timestamps, event IDs) | Customer's export file or database query | Memory; report files the customer writes | Never sent anywhere unless the customer uploads a report or evidence pack |
| Provider data (invoices and their credit note totals, prices, meters, usage totals, customers for ID mapping, the free-trial dates of Stripe subscriptions, the payments of paid Stripe invoices and what was refunded on them, Stripe credit grants and their balance transactions, Metronome contracts with their overrides, commits and credits) | Stripe, Metronome, Lago, Orb and others, with the customer's key | Memory; report files | Read-only for live data: GET, plus Metronome's named read-only POST queries (`READ_ONLY_POSTS`) (`packages/stripe/src/client.ts`, `packages/metronome/src/client.ts`) |
| Model provider usage and cost reports (token counts and amounts per model, workspace or project, service tier and time bucket; no prompts or completions; dimensions naming a person, a key or a session are not kept) | A file the customer saved from OpenAI's or Anthropic's reporting endpoint | Memory; the cost report file the customer writes | Never fetched by Kirbege; never sent anywhere (`packages/core/src/cost/provider-report.ts`) |
| Provider keys | Environment | Memory only | Redacted from every error message (`redact()`) |
| Reports, corrections packs, evidence packs | Generated | Customer's disk; the hub only with `--upload` / `--upload-evidence` | Corrections are files for a person to review; nothing is sent to a provider |

## Hosted hub: data stores

Retention column: "org retention" is the organization's setting, 30 to 3,650 days, default 400
(`organizations.retention_days`), applied daily by `purgeExpired` (`apps/hub/src/orgs.ts`).

| Data | Table (migration) | Personal data? | Purpose | Retention | Deleted with org? | Deleted with account? |
|---|---|---|---|---|---|---|
| Email address | `users` (001) | Yes | Sign-in, alerts | Until the person deletes their account | No (a person may belong to several orgs) | Yes |
| Memberships, role, alert preferences | `memberships` (001) | Yes (linked to the person) | Access control, alerts | Life of membership | Yes | Yes |
| Sessions: token hash, sign-in method, times, browser description (≤200 chars of user agent), device hash, the passkey last used | `sessions` (001, 030, 038) | Yes | Keep people signed in; show and end sessions | Until expiry: 7 days idle, 30 days max | – | Yes |
| Sign-in links: token hash, email, expiry | `login_tokens` (001) | Yes | Email sign-in | Usable 15 minutes; deleted on next issue, by the daily purge once expired, and on account deletion | – | Yes |
| Linked identities: provider subject id, email | `user_identities` (030) | Yes | Google, Microsoft, single sign-on | Until unlinked | – | Yes |
| Passkeys: public key, counter, name | `passkeys` (030) | Yes (pseudonymous) | Passkey sign-in | Until removed | – | Yes |
| Passkey approvals: organization, member, passkey, time (who approved is in the organization's audit log) | `passkey_approvals` (038, 045) | Yes (pseudonymous, through the member and the passkey) | Which passkeys count for an organization's passkey rule | Until the passkey is removed, the member leaves or the organization is deleted | Yes | Yes (with the passkey) |
| Passkey approval requests: organization, member, passkey, time. While one is open, that organization's owner and admins see the passkey's name and the day it was added | `passkey_requests` (044) | Yes (pseudonymous, through the member and the passkey) | The member's request that the organization accept their passkey | Until approved, the passkey is removed, the member leaves or the organization is deleted | Yes | Yes (with the membership) |
| Known devices: device hash | `known_devices` (030) | Yes (pseudonymous) | New-device emails | Until account deletion | – | Yes |
| Security history: sign-ins, passkey changes | `security_events` (030) | Yes | Shown to the person | 400 days | – | Yes |
| Sign-in, confirmation-link, sign-in-attempt and invitation rate limits: SHA-256 of `email:`, `email-day:`, `confirm-email:` or `invite-email:` + an email address, `ip:` or `auth-ip:` + a client address, or `invite:` + the inviter's user id | `rate_limit_hits` (026) | Pseudonymous (an unsalted hash of an IPv4 address can be reversed by brute force) | Abuse prevention | Deleted by the daily purge once older than the longest configured limit window, at least 24 h (24 h with the default limits, so up to about 2 days) | – | Not linked to an account |
| Request limits: SHA-256 of `<limit>:` + a user, organization or project id or a client address, a window start and a count | `rate_limit_counters` (036) | Pseudonymous | Abuse prevention (API, exports, scans, settings, account changes; `apps/hub/src/ratelimit.ts`) | Deleted by the daily purge two of the longest windows after they start (about 2 days with the default limits) | – | Not deleted at once; purged as stated |
| OAuth / WebAuthn flows in progress | `auth_flows` (030) | Yes | Sign-in | 10 minutes | Yes | Yes |
| Organizations, projects, settings | `organizations`, `projects` | No | Service | Until deleted | Yes | – |
| API tokens: hash, prefix, name | `api_tokens` (001) | No | CLI upload and read API | Until revoked or org deleted | Yes | Creator reference cleared |
| Tokens given to CI jobs: hash, prefix, "CI: <repository>" | `api_tokens` (039) | No | CI uploads without a stored token | 30 minutes, then purged daily; ended at once when their rule is removed | Yes | Not linked to an account |
| CI trust rules: CI provider, repository path, repository and owner ids, branch or tag, environment, access, creator | `ci_trust_rules` (039) | No (the creator reference is cleared with their account) | Which CI jobs may upload without a stored token | Until removed or org deleted | Yes | Creator reference cleared |
| Exchanged CI ID tokens: SHA-256 of the issuer and the token's id (`jti`), and the token's expiry | `ci_token_uses` (041) | No (not linked to a person, an organization or a repository) | Each CI ID token is exchanged once (`apps/hub/src/routes/ci.ts`) | Deleted by the daily purge once the ID token has expired (CI ID tokens live minutes to an hour) | – | Not linked to an account |
| Runs: period, plan, summary, sources (file names), customer totals, warnings | `runs` (001) | May include the customer's customers' IDs and names | Reconciliation history | Org retention | Yes | – |
| Findings: customer ID, amounts, evidence lines, status, notes | `discrepancies`, `run_findings` (001+) | The customer's customers' IDs (individuals if the customer bills individuals); notes by members | Core product | Org retention (by last seen; a settled finding, by when a finding about the same invoice lines was last seen, if later) | Yes | Author references cleared, text kept |
| Comments on findings | `finding_comments` (013, 037) | Yes (author, free text) | Collaboration | With the finding | Yes | Author cleared; text kept unless the author ticks "remove the text of my comments" when deleting their account. An admin can remove any comment's text (personal information included by mistake); `redacted_by` records who, and is cleared if that admin's account is deleted |
| Evidence packs: usage events for one customer and period, Markdown | `evidence_packs` (021) | The customer's customers' usage | Proof behind a finding; **only with `--upload-evidence`** | With its run (org retention) | Yes | – |
| Failed-run messages | `run_failures` (002) | Possibly (error text); credential shapes removed on receipt | Alert on failed runs | Org retention | Yes | – |
| Reporting drill scorecards: period, commit and branch, scenario verdicts, unit totals, customer counts | `drill_runs` (040) | No (no customer IDs; a branch name could name a person) | Evidence that usage reporting was tested; **only with `drill --upload`** | Org retention | Yes | – |
| Unusual-usage alerts | `usage_anomalies` (005) | The customer's customers' IDs | Alert on usage drops | Org retention | Yes | Reviewer cleared |
| Period sign-offs | `period_signoffs` (017) | Signer reference | Month-end close | Life of org | Yes | Signer cleared |
| Audit log (hash-chained, append-only) | `audit_log`, `audit_checkpoints` (001, 025) | Actor's random user id; no email | Accountability | Life of org | Yes | Kept; the id no longer resolves to a person |
| Slack webhook URL | `notification_channels.target_encrypted` (002) | No | Alerts | Until removed | Yes | – |
| Alerts and invitations waiting to be sent: the message (subject and text, which for an alert name a project, customer IDs and amounts), who or which Slack channel it is for, attempts and the last delivery error (≤300 chars, credential shapes removed) | `notification_outbox` (042) | The recipient's user reference; the customer's customers' IDs in an alert's text | Deliver an alert or an invitation again when the mail service or Slack did not take it the first time (`apps/hub/src/notify.ts`) | Deleted on delivery; undelivered rows are deleted 24 hours after they were written (checked every minute) | Yes | Yes |
| Hosted scan: Stripe test key or Stripe refresh token | `projects.stripe_key_encrypted`, `stripe_refresh_encrypted` (014, 015) | No | Hosted Stripe scan | Until removed or disconnected | Yes | – |
| Stripe connect state | `stripe_oauth_states` (015) | Links a user to a flow | Connect Stripe | Single use, 10 minutes; deleted by the daily purge once expired | Yes | Yes |
| WorkOS webhook event ids | `webhook_events` (030) | No | Replay protection | 30 days | – | – |
| Scheduled job claims | `scheduled_jobs` (028) | No | Scheduler | Operational | – | – |

## Hosted hub: data that leaves it

| Recipient | What | When |
|---|---|---|
| Resend | Recipient email; sign-in links; alert and digest text (customer IDs, amounts, finding titles) | Every email |
| Slack | Alert text (customer IDs, amounts) | Only to a webhook an admin added |
| Stripe | The hub's Stripe App credentials and the customer's refresh token; GET requests | Only with the hosted scan |
| Google, Microsoft, WorkOS | OAuth / OIDC requests | Only when that sign-in method is used |
| Customer's own browser | Exports (JSON, CSV), evidence packs | On request, by role |

Logs (Render): request id, method, route, status, duration; error name, error text with credentials, emails and URLs
removed (`errorText`), and the code location; the random id of a deleted account and of a deleted organization (so
an erasure can be applied again after a restore from backup). Every structured field passes the logger's allowlist
(`apps/hub/src/log.ts`): a field not on it is written as `[redacted]`. No request bodies, report contents or IP
addresses are logged by the hub (the hosting platform may keep its own access logs: see [SUBPROCESSORS.md](SUBPROCESSORS.md)).

## Website

Static pages on Cloudflare Workers. No analytics, no cookies. The early-access form on the pricing page posts the
email address and the interest chosen to the site's own route (`apps/website/worker/index.ts`), which sends them as
an email to the support mailbox through Resend, with the visitor as the reply address. The route stores nothing and
logs neither the address nor the request. Purpose: to reply to the request. Retention: the email stays in the support
mailbox until the request is answered and closed, and at most 12 months; it is deleted earlier on request to
support@kirbege.com. Resend keeps its own record of the message it delivered on its schedule (see
[SUBPROCESSORS.md](SUBPROCESSORS.md)). Until the mail key is configured the form is not shown and the page asks for
an email instead.

## What Kirbege does not collect

Payment card numbers, bank details, passwords, government identifiers, or provider invoices and customer records
beyond the findings derived from them. The Stripe App's permissions do not include customers or payment methods.

## Backups

Neon keeps point-in-time restore history for its plan's window; deleted rows remain in that history until it ages out.
Operators may keep their own encrypted backups (`scripts/backup/backup.sh`, `docs/security/BACKUP_AND_RECOVERY.md`),
deleted after `BACKUP_RETENTION_DAYS` (default 30); their retention must be stated in the DPA. What account deletion
removes and keeps, table by table: `docs/security/ACCOUNT_DELETION_MATRIX.md`. Encrypted credentials in a backup cannot be read without `HUB_ENCRYPTION_KEY`, which is not in
the database.
