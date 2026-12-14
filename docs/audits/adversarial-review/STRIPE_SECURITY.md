# Audit 2: Stripe integration and OAuth security

Every Stripe call site was traced by searching the whole repository for non-GET requests (not by reading the docs):

```bash
grep -rn "'POST'\|'DELETE'\|'PUT'\|'PATCH'" packages apps --include=*.ts | grep -v /test/ | grep -v dist/
```

## Read-only claim: verified

| Call site | Method | Can it reach a live account? |
|---|---|---|
| `packages/stripe/src/client.ts:113-116` | Refuses any non-GET when `mode === 'live-read'` or the client was built from an OAuth token, **before** sending | — (the guard) |
| `client.ts:96-102` | `sk_live_` always refused; `rk_live_` only with `allowLiveRead` | — |
| `packages/stripe/src/probe.ts:125,144,162,231,234` | POST meters, customers, meter events; DELETE customers; deactivate meter | No: goes through `client.request`, refused in live-read. Test mode only. |
| `packages/stripe/src/oauth.ts:59` | POST `/v1/oauth/token` | Token exchange with the **app developer's** key. Reads no customer data, writes none. |
| `packages/stripe/src/webhooks.ts:105,119` | POST to the user's own webhook endpoint (a test tool) | Not Stripe. Refuses public addresses unless confirmed. |
| `packages/metronome/src/client.ts:65` | POST only to an allow-list of query endpoints (`/v1/usage`, rate-card and product reads) | Read-only queries |
| `packages/providers/src/http.ts:74-96` | GET only (no method parameter exists) | Read-only |
| `apps/hub/src/hosted-scan.ts:197` | OAuth client built with `oauth: { livemode }` → GET-only in both modes | Read-only |

**Conclusion: no code path can create, update, delete, refund or cancel anything in a live Stripe, Metronome, Lago,
Orb, OpenMeter, Polar or Chargebee account.** The only mutating Stripe calls (the probe) are refused by the client in
live mode and are reachable only with a test key. The claim "Never writes to billing" holds for live data.

## OAuth flow: verified controls

| Control | Where | Result |
|---|---|---|
| State: 256-bit random, stored as SHA-256, 10-minute expiry, single use (deleted on use), bound to the user who started it | `hosted-scan.ts:76-97` | ✓ |
| Callback re-checks admin role in the state's org | `routes/settings.ts:261-272` | ✓ |
| Start requires admin + recent confirmation, POST with CSRF token | `settings.ts:254-260`, `app.ts:151-172` | ✓ |
| Redirect URI fixed server-side (`<origin>/stripe/connected`), not user-supplied | `routes/shared.ts:151` | ✓ |
| Refresh token encrypted AES-256-GCM, AAD bound to project (`project:<id>:stripe-refresh`) | `hosted-scan.ts:110`, `secrets.ts` | ✓ (AES-GCM associated data; by code review, not re-tested in this audit) |
| Access token kept in memory only | `hosted-scan.ts:174-198` | ✓ |
| Revoked grant (`invalid_grant`) clears the connection and audits it | `hosted-scan.ts:186-195` | ✓ |
| Live mode taken from the token response, not a prefix | `oauth.ts:81`, `client.ts:91-95` | ✓ |
| Key rotation with previous keys decrypt-only, re-encrypt script, audit entry per org | `secrets.ts`, `rotate.ts` | ✓ |
| Pasted keys: `rk_test_` only, live refused even if saved earlier | `hosted-scan.ts:27,47-55,163-167` | ✓ |
| Cross-tenant credential access | RLS on `projects`; all reads in `db.tenant` | ✓ (harness TEN tests) |
| Webhook signature / replay | The product does not receive Stripe webhooks. WorkOS webhooks: HMAC, 5-min tolerance, event-ID replay table (`ee/workos.ts:83-91`, `ee/sso.ts:131-147`) | ✓ |

## Findings

### STR-01: Refresh-token rotation is not crash-safe, and the token exchange runs inside a database transaction holding a row lock with no timeout

- **Severity:** Medium · **Priority:** P2 (reliability; credential availability) · **Confidence:** Confirmed by code trace
- **Files:** `apps/hub/src/hosted-scan.ts:174-189`, `packages/stripe/src/oauth.ts:57-63`
- **Explanation:** `connectedClient` opens a transaction, `select … for update` locks the project row, then calls
  Stripe's `/v1/oauth/token` (no `AbortSignal`, no timeout) and writes the new refresh token in the same
  transaction. Stripe invalidates the old refresh token as soon as it issues the new one.
- **Failure scenarios:** (1) the process is killed, the DB connection drops, or the commit fails after Stripe answered:
  the new refresh token is lost, the stored one is dead, the next scan gets `invalid_grant` and **clears the
  connection** ("uninstalled or revoked"), so the customer must reconnect and believes they revoked it. (2) Stripe
  hangs: a pooled connection (pool `max: 10`, `db.ts:62`) and a row lock are held indefinitely; ten hung scans
  exhaust the pool and the whole hub stops answering.
- **Remediation:** Add a timeout to the exchange. Store the new refresh token in its own short transaction immediately
  after the exchange (or write it first to a `pending` column, then promote); never hold a DB transaction across an
  external call. Distinguish "invalid_grant right after a failed commit" from a real revocation (keep the previous
  token for one retry).
- **Regression test:** fake Stripe that answers then make the commit throw → the next scan still has a working token;
  fake Stripe that never answers → the exchange fails within the timeout and no connection stays checked out.

### STR-02: No Stripe API version is pinned

- **Severity:** Low · **Priority:** P2 · **Confidence:** Confirmed
- **Files:** `packages/stripe/src/client.ts:119-123` (no `Stripe-Version` header on v1 calls)
- **Explanation:** Responses follow each account's default API version. The readers already handle two shapes of
  invoice line price (`pricing.price_details.price` and `price`), but any future shape change in an account's default
  version silently changes what is read. `scan` skips unreadable lines rather than failing.
- **Remediation:** Pin a tested `Stripe-Version` on every request; add a contract test per pinned version.

### STR-03: `redact()` recognises only `sk_/rk_/pk_` keys

- **Severity:** Low · **Priority:** P3 · **Confidence:** Theoretical
- **Files:** `packages/stripe/src/client.ts:45-47`, used by `hosted-scan.ts:156`
- **Explanation:** OAuth access/refresh tokens have an undocumented format; error text that echoed one would not be
  redacted before being stored in `projects.last_scan_error` and shown to admins. No current code path puts a token in
  an error message (the Authorization header is never interpolated), so this is defence in depth.
- **Remediation:** Redact by value (as the Metronome and generic clients do: `text.split(token).join('[REDACTED]')`).

### STR-04: The connected Stripe account is not pinned

- **Severity:** Low · **Priority:** P3 · **Confidence:** Confirmed by code trace
- **Files:** `hosted-scan.ts:109-112` (stores `stripe_account`), `:183` (refresh does not compare it)
- **Explanation:** Reconnecting a project to a different Stripe account (or a token response for another account)
  silently switches the data source under the same project history; findings of two accounts mix.
- **Remediation:** On reconnect with a different `stripe_user_id`, require explicit confirmation and start a new
  project or mark the boundary; on refresh, refuse a token whose account differs.

### STR-05: Legacy v1 ciphertexts (no associated data) are still accepted for pasted keys

- **Severity:** Low · **Priority:** P3 · **Confidence:** Confirmed by code trace
- **Files:** `apps/hub/src/hosted-scan.ts:164`
- **Explanation:** A `v1:` ciphertext decrypts on any project row. Exploitation needs database write access.
  `rotate.ts` re-encrypts with AAD, so after one rotation none remain.
- **Remediation:** Refuse `v1:` for Stripe credentials once a migration has re-encrypted them.

### STR-06: Live-mode safety check only looks at the top-level object

- **Severity:** Informational · **Files:** `client.ts:142`
- List responses carry `livemode` per item, not at the top. A test key cannot return live objects, so there is no
  exploit; noted because the comment overstates the check.

### STR-07: Disconnect without recent confirmation; manual scan is synchronous and unthrottled

- **Severity:** Low · **Priority:** P3 · **Files:** `routes/settings.ts:273-278`, `:286-290`
- Connect and key changes require a confirmation within 10 minutes; disconnect does not (it silences monitoring).
  `POST …/scan` runs a full 95-day scan inside the HTTP request with no rate limit, so an admin can drive Stripe rate limits and hold a request worker for minutes.

## Rate limits, retries, pagination

- GETs retry 429/502/503/504 with `Retry-After` or exponential backoff, max 4 retries, 30 s cap
  (`packages/core/src/retry.ts`). No jitter: many hub scans hitting a 429 together retry in lockstep. Network
  exceptions (DNS, reset) are **not** retried (`retry.ts:17` only inspects responses).
- Pagination: `starting_after` loops on invoices, invoice lines, customers and event summaries stop on
  `has_more=false` or an empty page. ✓
- Concurrency: scan reads 8 meters at a time (`scan.ts:97`). ✓
