# Remediation plan

This is the plan as written on 2026-12-06, before any fix. What has been done since is in the status table at the end
of [EXECUTIVE_SUMMARY.md](EXECUTIVE_SUMMARY.md): the P1 items are fixed, and the P2 and P3 items are open. Each item names the findings it closes, where to change, and the test that proves
it. Order is by risk to the first paying customers.

## The five most important tasks

1. **Never confirm what was not read (FIN-06, PROV-01, PROV-02, PROV-03).** Adapters return "unknown" for customers
   they could not read or align (404, no subscription, skipped period, unknown subject). The engine treats a customer
   absent from provider totals as `investigate` (`unmapped_customer`-style), never confirmed.
   Files: `stripe/src/reconcile.ts:57`, `providers/src/{lago,orb,openmeter,polar,chargebee}.ts`,
   `core/src/engine/totals.ts:40,86`. Tests: FIN-06 + one adapter test per provider.
2. **Make "confirmed" mean proven (FIN-01, FIN-02, FIN-03, FIN-07).** Fix the promotion rule to subtract units
   already explained; collapse exact duplicate ledger rows into an `investigate` ledger-quality finding; emit the
   wrong-customer `from` finding only when the right customer was not billed; never confirm undated rows.
   Add the invariant `confirmed under-billing ≤ price(ledger) − price(billed)` per customer as a property test.
3. **Fix the scale crash (REL-01)** in `engine/events.ts:96,102` and add 1M/5M-event benchmarks to CI; then measure
   memory and decide on streaming.
4. **Protect the hub's numbers from uploads (ING-01, ING-02, ING-08, ING-03).** Bound `generatedAt` by server time;
   cap recovered at impact and treat uploaded decisions as proposals; retire scan findings by window; recompute
   summaries server-side.
5. **Production configuration that cannot leak sign-in links (APP-01)** and **crash-safe Stripe token rotation with
   timeouts (STR-01)**.

## Prioritized implementation plan

### P0 (customer data exposure, credential compromise, financial corruption)

No P0 vulnerability was confirmed: no tenant escape, no credential exposure path, no write to a live billing account.
APP-01 becomes P0 for any deployment that runs with an `http://` base URL or `HUB_DEV_EMAIL_TO_LOG=1`: check the
deployed configuration before the first customer.

### P1 (before the first paying customer)

| # | Findings | Change | Effort |
|---|---|---|---|
| 1 | FIN-06, PROV-01/02/03 | Unknown ≠ zero, end to end (task 1) | M |
| 2 | FIN-01 | Promotion subtracts other explained units (`totals.ts:46`) | S |
| 3 | FIN-02 | Ledger duplicate detection in `readLedger`; investigate finding | S-M |
| 4 | FIN-03 | Wrong-customer `from` only when right customer not counted | S |
| 5 | FIN-07 | Undated rows never confirmed | S |
| 6 | FIN-05 | Rounding tolerance per provider profile; differences ≤ lines count → potential | S |
| 7 | FIN-04 | Price per invoice; `duplicate_invoice` category | M |
| 8 | REL-01 | Remove argument spreads; 1M-event test | S |
| 9 | ING-01, ING-02, ING-08 | Server-bounded `generatedAt`; recovered ≤ impact, uploaded decisions as proposals; scan retirement by window | M |
| 10 | APP-01 | Explicit production mode; refuse link-to-log in production | S |
| 11 | Website claims | Until 1-7 ship, qualify "Confirmed amounts are proven by your data" and "never … report a potential finding as confirmed money" (see EXECUTIVE_SUMMARY.md) | S |

### P2 (first quarter)

| Findings | Change |
|---|---|
| STR-01 / REL-03 | Token exchange outside the DB transaction, with timeout; store new refresh token before use; keep previous token for one retry |
| REL-02 | Temp-table based update, skip unchanged rows, per-project lock |
| ING-03, ING-05, ING-06, ING-09 | Server-side summary; ISO-8601 parsing; currency check; gzip/chunked uploads |
| FIN-08, FIN-09, FIN-10 | Missing-invoice pricing from billed usage; currency-filtered totals; detect multi-price lines as a likely price change |
| TEN-01, TEN-02 | Project-level RLS for token requests; non-owner DB login role; `force row level security` |
| STR-02 | Pin `Stripe-Version` and contract-test it |
| REL-04, APP-02, APP-05 | Bounded-concurrency scheduled scans; per-token API limits; queued manual scans |
| PROV-04 | Allocate Lago invoice-wide coupons/credit notes by period share |
| Verification | Real-provider checks for Orb, OpenMeter, Polar, Chargebee (free test sites exist for Chargebee and self-hosted OpenMeter); a live read-only Stripe run with a design partner |

### P3 (improvements)

STR-03 (redact by value), STR-04 (pin connected account), STR-05 (drop v1 ciphertexts), STR-07 (confirm disconnect),
TEN-03 (verified-domain lookup), APP-03 (token expiry), APP-04 (Markdown escaping), REL-05 (jitter, network
retries), FIN-P1 (price confirmed findings before potential ones; done 2026-12-15), FIN-P2 (read numeric provider values as strings
where the API allows), APP-06 (update vitest).

## Regression tests to add to the product suite

Port these harness cases into `packages/core/test` and `apps/hub/test` once fixed: FIN-01 … FIN-12, ING-01 … ING-08,
the 500k-event case, and the randomized invariant (extend it to check confirmed ≤ the reference difference).

## Remediation status (2026-12-07)

Implemented after approval, with regression tests in the product suite. Full suite: 1,124 tests pass; audit harness:
38 of 38 functional tests pass (17 failed before); lint clean.

| Finding | Status | Change | Regression tests |
|---|---|---|---|
| FIN-06 / PROV-01, PROV-02, PROV-03 | Fixed | Adapters report customers they could not read (`unread`: no such customer, no subscription, a billing period that does not line up, an unknown OpenMeter subject or a partial UTC day) instead of zero; the engine treats a ledger customer with no provider total as unknown (`provider_unread`, investigate) and skips invoice-vs-provider checks for them | `packages/core/test/assurance.test.ts`, adapter tests (Lago, Orb, OpenMeter, Stripe), `packages/cli/test/assure.test.ts` (Lago anniversary billing) |
| FIN-01 | Fixed | A predicted drop is confirmed only by the shortfall left after what other findings explain | `engine-totals.test.ts` |
| FIN-02 | Fixed (revised approach) | Exact repeats are kept but never confirmed: `ledger_duplicate` (potential), never promoted by provider totals; without a send log the shortfall is split into a potential part (repeats) and a confirmed rest. Collapsing them was rejected: an ID derived from the second makes distinct calls identical, which is real lost revenue | `assurance.test.ts` (rows repeated exactly) |
| FIN-03 | Fixed | The owner's `from` finding only when no submission to them was counted, once per event | `engine-events.test.ts` |
| FIN-04 | Fixed | Duplicate finalized invoices detected (`duplicate_invoice`, potential) and left out of other comparisons; usage priced per invoice or across invoices, whichever matches; several invoices → potential | harness FIN-04 |
| FIN-05 | Fixed | A difference of at most one minor unit per price line is `rounding` (potential) | harness FIN-05 |
| FIN-07 | Fixed | Undated rows never confirm: never-sent → potential; shortfall → investigate | `assurance.test.ts`, `engine-events.test.ts`, `engine-small.test.ts` |
| FIN-08, FIN-09 | Fixed | Missing invoice priced from what the provider counted; invoice totals in the run's currency only | harness |
| FIN-10 (partly) | Mitigated | Usage lines for different parts of the period make a pricing difference potential | harness FIN-12 |
| REL-01 | Fixed | No argument spreads; 500k events reconcile in ~9 s (crashed before) | harness performance |
| ING-01 | Fixed | Reports dated > 10 min after the hub's clock refused; runs dated after their upload ignored for "newest" | `apps/hub/test/ingest-integrity.test.ts` |
| ING-02 | Fixed | Recovered ≤ the finding's amount, for uploads (refused decision, arrives open with a note) and the dashboard (400) | same |
| ING-03 | Fixed | Summary recomputed from the findings on ingest | same |
| ING-05, ING-06 | Fixed | ISO-8601 with a zone (core `parseTimestamp`); finding currency must equal the report's | same |
| ING-08 | Fixed | A Stripe scan retires its own findings whose line ended inside the scanned window | same |
| APP-01 | Fixed | With `NODE_ENV=production` (the container image): refuses `HUB_DEV_EMAIL_TO_LOG` and a public http base URL; any console mailer logs a warning. Local tunnels without `NODE_ENV` still work | started the built hub with each configuration |
| STR-01 / REL-03 | Fixed | Exchange outside any transaction (60 s lease, migration 033), 20 s timeout, new token stored at once, lease cleared on failure; an interrupted refresh is reported as that, not as a revocation | `apps/hub/test/stripe-connect.test.ts` |
| Not done (P2/P3) | Open | REL-02 (slow re-ingest under the org lock), TEN-01/02, TEN-03, STR-02…07, APP-02…06, PROV-05 (PROV-04 fixed 2026-12-16), REL-04/05, ING-09, FIN-P2, P4, P5 (FIN-P1 fixed 2026-12-15, FIN-P3 2026-12-16), website wording and provider labels | — |
