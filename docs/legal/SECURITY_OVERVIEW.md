# Security overview

What Kirbege does to protect your data, limited to controls that are implemented and covered by tests in this
repository (December 2026). Each item names where to check it. Kirbege has **no** SOC 2 report, ISO 27001
certification or penetration-test report; it is built and run by one developer. The website's
[trust page](https://kirbege.com/trust/) explains the same model for a non-technical reader.

## Design: need as little trust as possible

- **Self-run first.** The CLI and GitHub Action run where your data is. Nothing is sent to Kirbege's operator
  unless you upload a report (`--upload`) or an evidence pack (`--upload-evidence`).
- **Read-only to billing providers.** Live Stripe access needs a restricted `rk_live_` key and `--allow-live-read`;
  any non-GET request is refused before it is sent, and `sk_live_` keys are refused outright. Metronome: GET plus a
  fixed list of read-only queries. The Kirbege Stripe App asks only for `*_read` permissions. Kirbege never
  creates, changes or pays invoices, and never charges or refunds. (`packages/stripe/src/client.ts`,
  `packages/metronome/src/client.ts`, `apps/stripe-app/stripe-app.json`; enforced by
  `packages/core/test/safety-rules.test.ts`.)
- **Diagnostic, labelled.** Confirmed, potential and unexplained findings are kept apart, and every report and
  export says it is a comparison of records, not a determination of what is owed (`packages/core/src/notice.ts`).

## Hosted hub

| Area | Control | Where |
|---|---|---|
| Tenant isolation | Postgres row-level security on every organization's table; the app role owns no table; queries for an organization run inside `db.tenant()`. Another organization's objects are "not found". | `apps/hub/src/db.ts`; `apps/hub/test/hub.test.ts`, `legal-safeguards.test.ts` |
| Credentials at rest | Slack webhooks and hosted-scan Stripe credentials encrypted with AES-256-GCM (authenticated), bound to their row (Slack webhooks since December 2026; older ones are rewritten by rotation), key outside the database, low-entropy keys refused, rotation supported, a startup check of what the keys can read. Never returned; shown as a hint. | `apps/hub/src/secrets.ts`, `rotate.ts`; `docs/security/KEY_MANAGEMENT.md` |
| Secrets stored as hashes | Sessions, sign-in links, API tokens, device ids | `apps/hub/src/crypto.ts`, `auth.ts` |
| Authentication | Email link (single use, 15 min), passkeys, Google, Microsoft, single sign-on; no passwords. Organizations can require passkeys or SSO and shorter sessions. | `apps/hub/src/routes/` |
| Sessions | HttpOnly, SameSite=Lax, Secure cookies; 7 days idle, 30 days maximum; list and end sessions; new-device emails | `apps/hub/src/auth.ts`, `account.ts` |
| Sensitive actions | Need a confirmation within the last 10 minutes (exports, deletion, credentials, members) | `routes/shared.ts` |
| Authorization | Roles (owner, admin, member, viewer, auditor) checked server-side on every route; read-only API tokens | `routes/shared.ts`, `routes/api.ts` |
| CSRF | Per-session token on every form post plus an Origin check | `apps/hub/src/app.ts` |
| XSS | Escaped templates; Content-Security-Policy with no scripts except one same-origin passkey script | `views/html.ts`, `app.ts` |
| Injection | Parameterized SQL; sort columns from an allowlist; CSV cells neutralized against spreadsheet formulas | `queries.ts`, `core/src/corrections.ts` (`csvCell`) |
| SSRF | Outgoing requests only to fixed hosts (Stripe, Google, Microsoft, WorkOS, Resend) or Slack webhook URLs matching `hooks.slack.com/services/…` | `notify.ts`, `oidc.ts` |
| Webhooks | WorkOS webhooks verified by HMAC-SHA256 with a 5-minute window and replay protection | `ee/workos.ts`, `ee/sso.ts` |
| Uploads | Size limits per route; reports and evidence packs validated and hash-checked | `routes/api.ts`, `reports.ts`, `evidence.ts` |
| Abuse | Database-backed limits shared by every hub process: sign-in per email and IP address; API calls and uploads per project (all its tokens together); failed API tokens per IP address; exports, scans, settings and account changes per person or organization. 429 with Retry-After. Keys hashed. | `ratelimit.ts`; `ratelimit.test.ts` |
| Network exposure | Listens on 127.0.0.1 by default; Docker Compose publishes on 127.0.0.1 only; serving other machines needs `HUB_REMOTE_ACCESS=1` with an https address; a local hub refuses other Host names (DNS rebinding) | `config.ts`, `listen.ts`, `compose.yaml`; `network-binding.test.ts` |
| Logging | Request ids, routes, statuses, durations. Every structured field passes an allowlist at the logger (others are written as `[redacted]`); error text has credentials, emails and URLs removed. | `log.ts`; `log.test.ts`, `legal-safeguards.test.ts` |
| Errors | Visitors see a reference id only | `app.ts` |
| Audit | Append-only, hash-chained audit log per organization, checked daily | `orgs.ts`, migration 025 |
| Retention and deletion | Per-organization retention with a daily purge; export and deletion of an organization; ownership transfer; deletion of your own account in one transaction, with a documented matrix of what stays | `orgs.ts`, `routes/settings.ts`, `account.ts`; `account-deletion.test.ts`, `docs/security/ACCOUNT_DELETION_MATRIX.md` |
| Transport | HTTPS required in production; HSTS | `config.ts`, `app.ts` |
| Supply chain | gitleaks, Semgrep, `npm audit` (blocking), osv-scanner, Trivy on the image, Renovate; signed npm packages | `SECURITY.md` |
| Container | Non-root user, no package manager, security updates at build | `apps/hub/Dockerfile` |

## Known limits

- The encryption key is an environment variable on the hosting platform, not in a key management service.
- One person operates the service: no separation of duties, and no on-call rotation.
- Backups: the database provider's restore window, plus encrypted backups and a restore check the operator can run
  (`docs/security/BACKUP_AND_RECOVERY.md`); the backup scripts are tested in CI, but a restore of the hosted
  service's own backups has not yet been recorded.
- Request limits are counted per fixed window with the previous window weighted in: waiting for a window boundary does
  not reset them, but a client whose earlier requests all came just before a boundary can, in the worst case, get
  close to (not reach) twice the limit within one window length.

## Reporting a vulnerability

Privately, as in [SECURITY.md](../../SECURITY.md).
