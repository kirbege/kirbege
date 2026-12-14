# Audit 3: Multi-tenant isolation

Threat model: an attacker holds a valid account (owner/admin) and an API token in tenant A, and knows tenant B's
organization ID, project ID, run ID, finding ID and token ID.

## Result: no cross-tenant access found

Automated tests: `harness/tenant-isolation.test.ts` (two synthetic organizations on one hub, PGlite with real
Postgres RLS; the hub suite can also run on Postgres 16 with `HUB_TEST_DATABASE_URL`).

| Test | Result |
|---|---|
| A's session requests 10 of B's organization URLs (overview, settings, audit log, CSV exports, JSON export, run, finding) | ✓ all 404 |
| B's run ID and finding ID under A's own organization URL | ✓ 404 |
| A's API token reads B's run, B's finding, lists findings | ✓ 404 / empty |
| A's token attaches an evidence pack to B's run | ✓ 404 |
| A (admin) revokes B's token ID and changes B's project ID through A's org URL | ✓ no effect (B's token still works) |
| A sets the status of B's finding ID | ✓ B's finding unchanged |
| A tenant transaction for A reads B's runs/findings/projects, and inserts an audit row for B | ✓ nothing visible; insert refused by `with check` |
| The tenant role reads `sessions`, `login_tokens`, `passkeys`, `user_identities`, `auth_flows`, `security_events`, `webhook_events`, `rate_limit_hits`, `scheduled_jobs`, `known_devices` | ✓ permission denied on all 10 |
| A token for project 1 reads project 2's run and finding in the **same** organization | ✓ 404 |

## How isolation is enforced (traced)

- Every tenant table has `org_id` with an RLS policy `using (org_id = current_setting('app.org_id'))` and
  `with check` on the writable ones (`migrations/001_init.sql:162-177` and later migrations). `organizations` and
  `users` have their own policies.
- `db.tenant(orgId, fn)` runs `set local role hub_app` and `set_config('app.org_id', …, true)`: transaction-scoped,
  so a pooled connection cannot leak the setting to the next transaction (`apps/hub/src/db.ts:31-35`). The org ID
  is UUID-checked first.
- `orgAccess` resolves the org from the session's memberships, never from trust in the URL (`routes/shared.ts:183-191`),
  and returns 404 for a non-member.
- API tokens resolve to `(org_id, project_id)` server-side; every API query filters by that project
  (`queries.ts:172-179`, `:286-293`, `evidence.ts:44-47`).
- Background jobs (`runDueScans`, overdue-upload alerts, digests, retention) select candidates with `db.system` and
  then do all per-org work inside `db.tenant(org)` (`hosted-scan.ts:201-214`, `alerts.ts:184`, `digest.ts:23`).
- HTML output is escaped by default, so stored data from one tenant cannot script another's session (only one
  tenant's data is ever rendered per page anyway).

## Findings

### TEN-01: Project-level isolation is application-enforced only

- **Severity:** Low · **Priority:** P2 · **Confidence:** Confirmed (by design)
- **Files:** RLS policies are per organization (`001_init.sql:162-168`); project scoping is `where project_id = $1` in
  each query (`queries.ts`, `evidence.ts`, `reports.ts`).
- **Explanation:** A project token is meant to see only its project. RLS cannot enforce that; one forgotten
  `project_id` filter in a future query would expose sibling projects' findings to a project token. The harness
  confirms the current routes are correct.
- **Remediation:** Set `app.project_id` for token requests and add a project policy on runs, discrepancies,
  run_findings and evidence_packs (`project_id = coalesce(nullif(current_setting('app.project_id', true), '')::uuid, project_id)`).
- **Regression test:** the cross-project test in the harness.

### TEN-02: The owner role bypasses RLS and is used for every `db.system` call

- **Severity:** Low · **Priority:** P2 · **Confidence:** Confirmed (architecture)
- **Files:** `apps/hub/src/db.ts:20-24`, 60+ `db.system` call sites (sessions, tokens, passkeys, SSO, scheduler).
- **Explanation:** RLS protects only code that remembers to use `db.tenant`. The connection user owns the tables
  (and in the documented setups is the database owner), so a SQL-injection bug or a mistaken `db.system` in a route
  is a full cross-tenant read. No such bug was found: all SQL is parameterised; dynamic fragments are constants
  (`${COLS}`, `${COLUMNS}`, `*_SQL`).
- **Remediation:** Connect as a non-owner login role that can `set role hub_app`; give `system` work a second,
  narrower role with only the cross-org tables it needs; add `force row level security` on tenant tables.

### TEN-03: Single sign-on lookup by domain only checks the five oldest claimants

- **Severity:** Low · **Priority:** P3 · **Confidence:** Confirmed by code trace
- **Files:** `apps/hub/src/ee/sso.ts:56`
- **Explanation:** Any organization may list any domain in `sso_domains`; only one with that domain verified in
  WorkOS receives sign-ins (correct). The candidate query is `order by created_at limit 5`, so five older
  organizations that merely *list* a victim's domain (each with a WorkOS org, i.e. a paid SSO plan) make the real
  owner's SSO return "no single sign-on" (denial of service, not access).
- **Remediation:** Store the verified domain on the organization when WorkOS confirms it and look up only verified
  rows; or remove the limit.

## Not tested / residual

- Caches: the hub has no shared application cache (pages are `Cache-Control: no-store`). ✓
- Exports (`/settings/export`, CSVs) run inside `db.tenant`. ✓ (A's access to B's export URL tested: 404.)
- Connection pool reuse across tenants: covered by `set local` semantics; a test with two concurrent tenants on
  real Postgres was not written in this audit.
