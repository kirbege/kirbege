# Audit 5: API and application security

Scope: the hub (`apps/hub`), the CLI's network and file handling, the GitHub Action's output, and configuration.

## Controls verified (no defect found)

| Area | What was checked | Result |
|---|---|---|
| SQL injection | Every `tx.query` with a template literal; all user values are bind parameters; interpolated fragments are module constants (`COLS`, `COLUMNS`, `*_SQL`, `CLEAR_PENDING`) | ✓ none found |
| XSS | `views/html.ts`: every interpolation escaped unless a `Raw` built by the module; `raw()` call sites carry constants only; chart labels are dates and `[a-z]{3}` currencies | ✓ |
| CSP and headers | `default-src 'none'`, scripts only on pages that need passkeys (`'self'`), `frame-ancestors 'none'`, `form-action 'self'` (+ Stripe authorize origin), COOP/COEP/CORP, nosniff, Referrer-Policy, HSTS when `secure`, `no-store` (`app.ts:92-117`) | ✓ |
| CSRF | Every non-API POST: Origin must match; with a session, a token derived from the session secret, constant-time compare; without a session, Origin or same-origin Referer required (login-CSRF) (`app.ts:151-172`) | ✓ |
| CORS | No CORS headers are sent; the API is token-authenticated, cookies are not used on `/api/` | ✓ |
| Magic links | 256-bit token, SHA-256 stored, 15 min, single use (atomic `update … where used_at is null`), GET shows a button and POST redeems (mail scanners cannot burn it), per-email (5/15 min, 20/day) and per-IP limits, same answer for unknown addresses (`auth.ts`, `routes/auth.ts`) | ✓ |
| Sessions | HttpOnly, SameSite=Lax, Secure when `secure`, 30-day absolute and 7-day idle expiry, per-org maximum age and sign-in policy, sign-out-everywhere, recent-confirmation for sensitive actions | ✓ |
| Open redirect | `safeNext` allows only `/o/…` and `/account` paths, no `//`, no dot segments | ✓ |
| SSRF | Slack webhooks must match `https://hooks.slack.com/services/…`; provider base URLs must be https (http only for localhost); the hub makes no request to a user-supplied host | ✓ |
| Path traversal / file upload | No user-controlled file paths in the hub; evidence packs are stored in the database with SHA-256 checks; fonts served from a fixed map | ✓ |
| Command injection | No `child_process` in the hub; the CLI's `record -- <cmd>` runs the user's own command by design | ✓ (by design) |
| Webhooks | WorkOS: HMAC-SHA256, 5-minute tolerance, event-ID replay table | ✓ |
| Secrets at rest | AES-256-GCM with AAD, key from env, rotation script | ✓ |
| Dependencies (production) | `npm audit --omit=dev`: **0** vulnerabilities | ✓ |

## Findings

### APP-01: Security posture is switched by the base URL's scheme, and two settings put sign-in links in logs

- **Severity:** Medium · **Priority:** P1 · **Confidence:** Confirmed by code trace
- **Files:** `apps/hub/src/server.ts:43` (`production = baseUrl.startsWith('https://')`), `:46-50`, `:67`
- **Explanation:**
  1. Cookie `Secure`, HSTS and the start-up refusals (database, mailer, encryption key) all hang on
     `HUB_BASE_URL` starting with `https://`. An operator behind a TLS-terminating proxy who sets `http://` (or leaves
     the default) gets non-Secure session cookies, no HSTS, an embedded PGlite file database, and the
     **ConsoleMailer, which writes every sign-in link to stderr**.
  2. `HUB_DEV_EMAIL_TO_LOG=1` is accepted on an `https` hub and also routes sign-in links to the process log, with
     the encryption-key requirement waived.
- **Exploit scenario:** anyone who can read the hub's logs (a hosting provider's log drain, a shared log tool, a
  support engineer) requests a sign-in link for the owner's email and reads it from the log: full account takeover,
  including Stripe connection management.
- **Remediation:** Use an explicit `NODE_ENV=production`/`HUB_ENV` switch; in production refuse to start without a real
  mailer, never print links, and refuse `HUB_DEV_EMAIL_TO_LOG`. Print a loud warning at start-up whenever links go to
  logs.
- **Regression test:** start-up test matrix: production + http base URL → refuses; production + DEV_EMAIL_TO_LOG →
  refuses.

### APP-02: No rate limits on the token API

- **Severity:** Low · **Priority:** P2 · **Files:** `apps/hub/src/routes/api.ts`
- Uploads count against the plan (`uploadsPer30Days`, from 100), but reads (`/api/v1/discrepancies?limit=5000`,
  exposure, causes) are unlimited and each runs aggregate SQL. A leaked read token can load the database.
  Evidence uploads are bounded per run and by plan storage. Add per-token request limits (the `DbLimiter` exists).

### APP-03: API tokens never expire

- **Severity:** Low · **Priority:** P3 · **Files:** `auth.ts:146-157`, `migrations/001_init.sql:64-75`
- Tokens live until revoked; `last_used_at` is recorded. Offer expiry dates and show stale tokens.

### APP-04: Markdown reports do not neutralise links or images from report data

- **Severity:** Low · **Priority:** P3 · **Files:** `packages/core/src/assurance.ts:822` (`cell` escapes only `|` and
  newlines); the GitHub Action posts this Markdown as a PR comment
- Customer IDs and names come from the customer's own ledger, so the attacker would need to control ledger content.
  A value like `![x](https://tracker/…)` renders an image (a tracking pixel) in the PR comment. Escape Markdown
  metacharacters in `cell`.

### APP-05: Hosted scan runs synchronously in a request, without throttling

- **Severity:** Low · **Priority:** P2 · **Files:** `routes/settings.ts:286-290`
- See STR-07. Queue the scan as a job and limit to one in flight per project.

### APP-06: Development dependencies carry known vulnerabilities

- **Severity:** Informational · `npm audit`: 2 critical (vitest / tinypool prototype pollution, @vitest/mocker path
  traversal), 9 moderate (glob, minimatch, qs …), all in dev tooling. Not shipped; they matter on CI runners that run
  untrusted branches. Update vitest.

### APP-07: Secret generator has a slight modulo bias

- **Severity:** Informational · **Files:** `apps/hub/src/crypto.ts:9` (`b % 62`)
- 43 characters still give > 255 bits of entropy. No action needed beyond a comment.

## Demo mode and environment variables that change security behaviour

| Variable | Effect | Risk |
|---|---|---|
| `HUB_BASE_URL` (scheme) | Decides "production": Secure cookies, HSTS, start-up checks | APP-01 |
| `HUB_DEV_EMAIL_TO_LOG=1` | Sign-in links to logs; waives DB, mailer and encryption-key checks | APP-01 |
| `HUB_TRUST_PROXY=1` | Rate limits use the last `X-Forwarded-For` entry | Correct (last hop); wrong if two proxies |
| `HUB_HOSTED_SCAN=1` | Enables storing Stripe credentials | Needs `HUB_ENCRYPTION_KEY` (enforced) |
| `HUB_SSO_EVERY_PLAN=1` | SSO regardless of plan | Licensing, not security |
| `HUB_SCHEDULER=0` | No background jobs (retention, alerts, scans) | Retention not enforced |
| CLI `--allow-live-read` | Allows live reads | Required for every live key; GET only |
