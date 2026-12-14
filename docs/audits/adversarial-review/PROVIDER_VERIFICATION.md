# Audit 6: Provider integration correctness

Each adapter was read independently. "Real-provider verification" below means a check that ran against the actual
provider (sandbox or a real self-hosted instance), per `docs/verification.md` and the repo's live test folders. This
audit did **not** run any check against a real provider (no credentials were used, by instruction), so verification
status is taken from the repository's evidence and marked as such.

## Cross-cutting defect (all providers)

**PROV-01 = FIN-06.** Every adapter turns "could not read this customer" into a usage total of zero, and the engine
reports zero as a confirmed loss of the whole ledger usage. The specific trigger differs by provider (table below).
Until fixed, no provider's *confirmed* totals can be trusted without reading the warnings.

## Provider by provider

| | Stripe | Metronome | Lago | Orb | OpenMeter | Polar | Chargebee |
|---|---|---|---|---|---|---|---|
| **Usage endpoint** | `GET /v1/billing/meters/:id/event_summaries` per customer | `POST /v1/usage` (100 customers/page, `next_page`) | `GET /customers/:id/past_usage` (24 periods) + `current_usage` | `GET /subscriptions/:id/usage` (daily buckets) | `GET /api/v1/meters/:id/query` (daily UTC windows, 50 subjects/call) | `GET /v1/meters/:id/quantities` | `GET /usages` per subscription and item price |
| **Invoice endpoint** | `GET /v1/invoices` (+ `/lines`, `/prices`) | `GET /v1/customers/:id/invoices` | `GET /invoices` + `GET /invoices/:id` | `GET /invoices` | `GET /api/v1/billing/invoices?expand=lines` | `GET /v1/orders/` (no quantities) | `GET /invoices` |
| **Authoritative data?** | Yes: meter summaries and finalized invoices | Yes | Closed periods from *invoiced fees* (past_usage), open period live | Yes (subscription usage) | Meter query is raw events; invoices snapshot at creation | Usage yes; orders carry amounts only | Usage records are what Chargebee bills from |
| **Pagination complete?** | ✓ `starting_after` | ✓ `next_page` | ✓ `meta.next_page` | ✓ cursor | Meter query unpaginated (fine); invoices by `totalCount` ✓ | ✓ `max_page` | ✓ `next_offset` |
| **Timestamps** | Unix seconds; summaries queried on whole minutes; non-aligned periods → potential | Requires midnight UTC boundaries | Inclusive `:59` ends normalised ✓ | Daily buckets; edge buckets dropped (FIN-P5) | Daily UTC windows; edge windows dropped (FIN-P5) | Bucket timestamps compared to period | `:59` end normalised ✓ |
| **Aggregation semantics** | sum/count; `last` meters skipped (stated) | metric value | metric `units` | quantity per bucket summed | value summed | quantity summed | usage quantities summed |
| **Credits / adjustments** | Invoice credit/discount lines (types mapped) | Credits, commits, minimums mapped | Coupons and credit notes **invoice-wide**, attributed whole to the period | Adjustments mapped; sign assumed (`Math.abs`) — undocumented by Orb | Discounts per line; commitments as minimum | Discounts; no quantities | Line items; credits per docs |
| **Retries create duplicates?** | No (reads only) | No | No | No | No | No | No |
| **Historical data** | Meter summaries for any range; invoices by `created` (FIN-P4) | Usage any range; invoices listed | 24 past periods | Any range | Any range | Any range | Any range |
| **Missing data → false finding (PROV-01 trigger)** | "No such customer" → 0 (`stripe/reconcile.ts:57`) | Customer not in map → excluded (unmapped path ✓); mapped but no usage → 0 | 404 → 0 (`lago.ts:77`); **partly overlapping billing period (anniversary billing) → 0** (`lago.ts:95-98,117`) | No subscription → 0; non-UTC buckets lost | Unknown subject → 0 with **no warning** (`openmeter.ts:43`) | 404 → 0 (`polar.ts:54`) | No subscription → 0 |
| **Real-provider verification** | Test mode: contract tests, 11 ingest rules (`stripe probe`), 16 draft/proration results on test clocks. **Not live** (by design). | Sandbox: contract tests, 5 ingest rules; late usage checked by hand once | **Real Lago v1.57.0 in a container**, Postgres event store only | **None**: docs and SDK only | **None run**: source read at a pinned commit | **None run**: source read at a pinned commit | **None**: docs/OpenAPI only |

## Confidence assessment

| Provider | Confidence in findings | Can it honestly be called production-verified? |
|---|---|---|
| **Stripe** | **Moderate-high** for `scan` (Stripe vs Stripe; aligned periods only confirmed). **Moderate** for `assure` (FIN-01/02/06 apply). | **No.** "Verified in Stripe test mode" is accurate. Nothing has run against a live account or real customer data (`docs/verification.md`: "Real customers' data, which no one has shared yet"). |
| **Metronome** | Moderate. Sandbox-verified reads and ingest rules; invoice mapping of commits/credits exercised with fakes. | **No.** "Verified against the Metronome sandbox". |
| **Lago** | Moderate for calendar-aligned billing; **low** for anniversary billing (PROV-01 turns every customer into a confirmed loss). ClickHouse event store semantics (latest copy wins) not modelled. | **No.** "Verified against self-hosted Lago v1.57 (Postgres store)". |
| **Orb** | Low. No run against Orb; adjustment sign assumed; bucket alignment unverified. | **No.** Should be labelled *experimental*. |
| **OpenMeter** | Low. Source-read only; silent zero for unknown subjects; newer customer-based (not subject-based) installs not handled (`Row.customerId` is declared but unused). | **No.** *Experimental*. |
| **Polar** | Low-moderate. Source-read; invoices have no quantities, so only amounts are checked. | **No.** *Experimental*. |
| **Chargebee** | Low. Docs only, no test site. | **No.** *Experimental*. |

## Findings

### PROV-01: Missing provider data becomes confirmed loss (all adapters)

See FIN-06 for the full write-up. **Severity High, P1.**

### PROV-02: Lago anniversary billing turns every customer into a confirmed total loss

- **Severity:** High · **Priority:** P1 · **Confidence:** Confirmed by code trace (engine half reproduced in FIN-06)
- **Files:** `packages/providers/src/lago.ts:94-99` (period skipped), `:117` (total `'0'` because `subs.length > 0`)
- **Scenario:** Lago subscriptions with `billing_time: anniversary` bill 15th-to-15th; a calendar-month `assure` run
  skips every partly overlapping period with a warning and reports each customer's entire month as confirmed lost.
- **Remediation:** Do not write a total for a customer whose periods were skipped; tell the user to run with the
  subscription's own period (or derive the period per customer from Lago).

### PROV-03: OpenMeter returns zero for any subject it does not know, silently

- **Severity:** Medium · **Priority:** P1 · **Files:** `packages/providers/src/openmeter.ts:43-55`
- **Explanation:** Totals start at 0 for every requested customer; rows for unknown subjects simply do not come back;
  there is no warning. Combined with PROV-01 → confirmed loss with no hint of the cause.
- **Remediation:** Mark customers with no rows as unknown and warn; support customer-ID based queries.

### PROV-04: Lago coupons and credit notes are attributed in full to the reconciled period

- **Severity:** Low · **Priority:** P2 · **Files:** `lago.ts:180-182`
- Invoice-wide amounts are added as lines even when only some fees fall in the period. Affects the credit/discount
  checks (potential findings), not usage findings.

### PROV-05: Orb adjustment signs are assumed

- **Severity:** Low · **Priority:** P2 · **Files:** `orb.ts:307-312`
- `Math.abs` with kind-based sign; correct if Orb behaves as assumed; unverified.
