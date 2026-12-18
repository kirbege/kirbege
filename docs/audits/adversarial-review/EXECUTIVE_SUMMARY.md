# Kirbege: adversarial review, executive summary

- **Commit:** `1da7321` (main, 2026-12-06) · **Reviewer:** Claude (an AI model), asked by the maintainers to attack the product. It is an internal review by a reviewer who did not write the code, not an audit by an outside firm
- **Rules kept:** no application code changed; no real credentials or production accounts used; nothing sent to any
  external billing system. All evidence is reproducible from `harness/`.
- **Method:** traced execution paths in the engine, adapters, CLI and hub; wrote 38 functional adversarial tests and 3
  performance tests with hand-computed expected values; ran the hub on PGlite and on Postgres 16.

## 1. Overall security assessment: **good for a pre-1.0 product, with one configuration risk**

No confirmed vulnerability gives one tenant another tenant's data, exposes a stored credential, or lets anything write
to a live billing account. Row-level security, CSRF, CSP, output escaping, parameterised SQL, magic-link handling,
OAuth state and AES-GCM credential storage were all verified, and nine cross-tenant attack tests failed to cross. The
read-only claim holds: every non-GET call site was traced and the live path refuses them before sending.

The main security risk is operational (APP-01): "production" is inferred from the base URL's scheme, and two settings
print sign-in links to the process log, which is account takeover for anyone who can read the logs.

## 2. Overall financial accuracy assessment: **arithmetic exact, "confirmed" not yet trustworthy**

Pricing and the waterfall are exact against an independent pricer (2,000 + 200 randomized cases). But the promise
"Confirmed amounts are proven by your data" does not hold: **8 of 17 money scenarios produced confirmed amounts that
the inputs do not prove**. The most serious: a customer the provider adapter could not read (wrong ID mapping, Lago
anniversary billing, unknown OpenMeter subject) is reported as a confirmed loss of its entire usage (FIN-06/PROV-01).
The repository's own accuracy benchmark shows zero false positives because its generator never produces these
inputs.

## 3. Top 10 most serious findings

| # | ID | Severity | Finding |
|---|---|---|---|
| 1 | FIN-06 / PROV-01 | High | Missing provider data is read as zero and confirmed as total loss (all adapters) |
| 2 | PROV-02 | High | Lago anniversary billing: every customer becomes a confirmed total loss |
| 3 | FIN-01 | High | Model-predicted drops promoted to confirmed when the gap is already explained (2× overstatement reproduced) |
| 4 | FIN-02 | High | Duplicate ledger rows (export fan-out) reported as confirmed lost revenue |
| 5 | REL-01 | High | Engine crashes (stack overflow) between 100k and 500k events per period: event-level reconciliation cannot run at target-customer scale |
| 6 | APP-01 | Medium | Production mode inferred from URL scheme; sign-in links can go to logs (account takeover via log access) |
| 7 | ING-02 | Medium | Uploads (and the dashboard) can record any recovered amount; "recovered revenue" can be inflated |
| 8 | ING-08 | Medium | Hosted/uploaded Stripe-scan findings never retire; revenue at risk accumulates stale findings |
| 9 | ING-01 | Medium | A report dated in the future silently freezes a period's findings |
| 10 | STR-01 / REL-02 | Medium | Stripe token rotation not crash-safe (connection lost and misreported as revoked); 20k-finding re-upload takes 28 s under an org-wide lock |

Also confirmed: FIN-03 (false confirmed wrong-customer loss), FIN-04 (duplicate invoice mispriced), FIN-05 (1¢
rounding = confirmed/high), FIN-07 (undated rows confirmed), FIN-10 (agreed price change confirmed as error).

## 4. Is it safe for its first paying customers?

**Security: yes**, after checking that the deployed hub runs with an `https://` base URL, a real mailer and without
`HUB_DEV_EMAIL_TO_LOG` (APP-01).

**Financial conclusions: not yet as marketed.** Safe to sell to design partners who are told that confirmed findings
must be reviewed, and with someone reading the run's warnings. Not safe to let a customer bill its own customers from
"confirmed" amounts, or to run the money-back guarantee on them, until P1 items 1-7 in REMEDIATION_PLAN.md ship
(an estimated one to two weeks of focused work; most fixes are small and local). Event-level runs above ~100k
events per period need REL-01 fixed first.

## 5. Website claims not yet sufficiently substantiated

As found on 2026-12-06. The home page now names Orb, OpenMeter, Polar, Chargebee and 3scale as experimental, and the
trust page says what the accuracy benchmark does not show and links here; see the status table at the end.

| Claim (page) | Problem |
|---|---|
| "Confirmed amounts are proven by your data; potential ones are shown apart and never added in." (trust) | FIN-01, 02, 03, 05, 06, 07, 10 confirm amounts the data does not prove |
| "What it never does … Report a potential finding as confirmed money." (trust) | FIN-01 promotes model predictions to confirmed without proof |
| "On the last run every planted fault was found, every amount was exact and clean months raised nothing." (trust) | True of the internal generator only; this audit's independent scenarios found 8 false-confirmed cases |
| "Prove every usage charge before the invoice closes." (home) | Event-level proof fails above ~100k-500k events per period (REL-01) |
| "Only what the data proves is confirmed, and only confirmed findings count as money." (pricing) | Same as above; and the money-back guarantee is computed on these figures |
| "Works with Stripe, Metronome, Lago and five more billing providers." (home) | Orb, OpenMeter, Polar and Chargebee (and 3scale) have never been run against the real provider; they should be labelled experimental |
| Recovered revenue shown on the hub | Not verified against any document or bounded by the finding (ING-02) |

Claims that **are** substantiated: read-only/GET-only to live accounts; credentials encrypted with AES-256-GCM;
row-level security on every organization table; exact decimal arithmetic; keys never logged by the clients.

## 6. Providers that can honestly be advertised as production-verified

**None.** Accurate labels today:

- **Stripe:** verified in Stripe test mode (contract tests, ingest probe, test-clock invoice behaviour).
- **Metronome:** verified against the Metronome sandbox.
- **Lago:** verified against self-hosted Lago v1.57 (Postgres event store); calendar-aligned billing only (PROV-02).
- **Orb, OpenMeter, Polar, Chargebee:** experimental (documentation or source reading only).

## 7. The five most important remediation tasks

1. Unknown is not zero: adapters and engine must never confirm a customer whose provider data could not be read.
2. Make "confirmed" mean proven: fix the promotion rule, ledger duplicates, wrong-customer double sides, undated rows.
3. Remove the argument spreads that crash the engine at scale; add 1M-event benchmarks.
4. Stop uploads from distorting hub numbers: bounded `generatedAt`, recovered ≤ impact, scan-finding retirement,
   server-side summaries.
5. Explicit production mode that never logs sign-in links; crash-safe, time-limited Stripe token rotation.

## 8. Prioritized implementation plan

See REMEDIATION_PLAN.md: P0 none confirmed (APP-01 is P0 for a misconfigured deployment), 11 P1 items before the
first paying customer, 10 P2 items for the first quarter, 11 P3 improvements.

## Findings by class

| Class | Findings |
|---|---|
| Confirmed vulnerabilities | APP-01 (Medium); STR-05, APP-04 (Low); TEN-03 (Low, DoS) |
| Confirmed financial correctness defects | FIN-01, FIN-02, FIN-06/PROV-01, PROV-02 (High); FIN-03, FIN-04, FIN-05, FIN-07, FIN-10, PROV-03 (Medium); FIN-08, FIN-09, PROV-04 (Low) |
| Confirmed data-integrity defects (hub) | ING-01, ING-02, ING-08 (Medium); ING-03, ING-05, ING-06, ING-09 (Low) |
| Confirmed reliability defects | REL-01 (High); REL-02, STR-01/REL-03 (Medium); REL-04, REL-05 (Low) |
| Potential issues needing investigation | FIN-P1 (fixed 2026-12-15) … FIN-P5, STR-03, PROV-05 |
| Architectural recommendations | TEN-01 (project-level RLS), TEN-02 (non-owner DB role), STR-02 (pin Stripe API version), STR-04 (pin connected account), APP-02/03 (API limits, token expiry) |
| False alarms / held up under test | Cross-tenant access (9 attacks), read-only enforcement, OAuth state/CSRF, XSS, SQL injection, SSRF, magic-link reuse, >2^53 amounts, idempotent uploads, waterfall arithmetic, timezone/period boundaries, partly overlapping invoice lines (investigate only, as designed) |

## Documents

[FINANCIAL_ACCURACY](FINANCIAL_ACCURACY.md) · [STRIPE_SECURITY](STRIPE_SECURITY.md) ·
[TENANT_ISOLATION](TENANT_ISOLATION.md) · [REPORT_INGESTION](REPORT_INGESTION.md) ·
[APPLICATION_SECURITY](APPLICATION_SECURITY.md) · [PROVIDER_VERIFICATION](PROVIDER_VERIFICATION.md) ·
[PERFORMANCE_RELIABILITY](PERFORMANCE_RELIABILITY.md) · [TEST_RESULTS](TEST_RESULTS.md) ·
[REMEDIATION_PLAN](REMEDIATION_PLAN.md)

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
| Not done (P2/P3) | Open | REL-02 (slow re-ingest under the org lock), TEN-01/02, TEN-03, STR-02…07, APP-02…06, PROV-04/05, REL-04/05, ING-09, FIN-P2…P5 (FIN-P1 fixed 2026-12-15) | — |
| Website wording and provider labels | Changed | The home page calls the five adapters never run against their provider experimental; the trust page states the benchmark's limit and links to this review | — |
