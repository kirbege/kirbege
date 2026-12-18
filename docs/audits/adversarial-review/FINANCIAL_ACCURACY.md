# Audit 1: Financial accuracy and reconciliation engine

Commit audited: `1da7321` (2026-12-06). No application code was changed. Evidence comes from an independent harness
(`harness/financial.test.ts`) whose expected values are worked out by hand in each test's comment, not taken from
Kirbege's own generator or expected outputs. Re-run:

```bash
npx vitest run -c docs/audits/adversarial-review/harness/vitest.audit.config.ts financial
```

A failing harness test is a confirmed defect: the engine's answer differs from the hand-computed truth.

## Verdict

The arithmetic is sound: decimal.js throughout, integer minor units, safe-integer guards, correct graduated, volume,
package and minimum pricing, correct currency exponents, and an exact UTC instant for every timestamp. The
**classification** is the weak point. The product's central promise is that *confirmed* means *proven by your data*
(trust page: "What it never does … Report a potential finding as confirmed money"). The harness found **eight
separate paths that report confirmed money that the inputs do not prove**. Three of them (FIN-01, FIN-02, FIN-06)
occur under ordinary production conditions.

What the engine gets right (all passed):

| Check | Result |
|---|---|
| Waterfall invariant: per customer, the priced usage findings add up to price(ledger) − price(billed), 200 random graduated cases with an independent pricer | ✓ exact |
| Independent graduated pricer vs pricing engine, 2,000 random quantities | ✓ exact |
| Clean data → no findings; same-ID retry inside 24 h → no finding; new-ID retry → potential duplicate, −100¢ | ✓ |
| Period end exclusive; `+14:00` offset placed by UTC instant; DST irrelevant (all instants are epoch ms) | ✓ |
| JPY (0 digits) half-up; 0.1 + 0.2 = 0.3 exactly | ✓ |
| Overflow: amounts beyond 2^53 refused (pricing engine `assertSafeMinor`; hub schema) | ✓ |

## Confirmed financial-correctness defects

### FIN-01: A predicted drop is promoted to "confirmed" even when the gap is already explained by another finding

- **Severity:** High · **Priority:** P1 · **Confidence:** Confirmed (reproduced)
- **Files:** `packages/core/src/engine/totals.ts:40-54` (promotion at line 46)
- **Explanation:** When provider totals are given, every *potential* drop predicted by the meter model is promoted to
  *confirmed* if `gap = ledger − billed ≥ sum(predicted drops)`. The gap is the raw difference: it is not reduced by
  the units that **confirmed** findings (never sent, wrong quantity, wrong customer) already explain. The afterLog
  branch eight lines later does subtract `otherExplained`; this branch does not.
- **Scenario:** e1 (10 units) was never sent; e2 (10 units) was sent late and the Stripe model predicts `too_old`, but
  Stripe actually counted it. Provider total 10, ledger 20, gap 10. Truth: 10 units (100¢) lost.
- **Observed:** `confirmedUnderBilledMinor: 200` (never_sent 100 confirmed **and** too_old 100 confirmed) plus an
  `investigate` finding of −100¢ that silently contradicts it.
- **Customer impact:** Confirmed revenue at risk overstated (here 2×). A finance team that bills "the confirmed amount"
  over-charges its customer. Worst when the meter model is wrong about a provider's rule, which is exactly when the
  promotion should not happen.
- **Reproduction:** `harness/financial.test.ts` › FIN-01.
- **Remediation:** Promote only when `gap − (explained − predicted) ≥ predicted`, i.e. the shortfall *not already
  explained by confirmed findings* covers the prediction (mirror the afterLog logic). Otherwise leave potential.
- **Regression test:** the FIN-01 case; plus a property test: `confirmedUnderBilledMinor ≤ price(ledger) − price(billed)`
  per customer whenever billed ≤ ledger.

### FIN-02: Duplicate ledger rows become confirmed revenue loss

- **Severity:** High · **Priority:** P1 · **Confidence:** Confirmed
- **Files:** `packages/core/src/engine/ledger.ts:8-43` (no de-duplication), `packages/core/src/engine/events.ts:79` and
  `:178-198` (rows sharing an ID become `shared_identifier`), `packages/core/src/engine/totals.ts:46` (promoted) and
  `:86` (`provider_shortfall` confirmed)
- **Explanation:** The ledger is treated as ground truth. Two rows with the same ID, customer, quantity and timestamp
  (the classic join fan-out or a double-exported batch) are read as two events. With a send log they become a
  `shared_identifier` potential finding that provider totals then promote to confirmed; without a send log the raw
  `ledger − provider` gap is confirmed directly. `kirbege ledger check` warns about repeated IDs, but `assure`
  does not.
- **Observed:** both variants report `confirmedUnderBilledMinor: 100` for a customer that was billed correctly.
- **Customer impact:** A defect in the customer's own export (common) is reported as provable lost revenue; the
  recovery advice tells them to invoice their customer for usage that never happened.
- **Reproduction:** FIN-02, FIN-02b.
- **Remediation:** Treat exact duplicates (same id + customer + quantity + timestamp) as a ledger-quality problem:
  collapse them, emit an `investigate` "ledger duplicate" finding and a warning, and never confirm units that only
  duplicated rows explain. Rows sharing an ID with *different* content can stay `shared_identifier`, potential only.
- **Regression test:** FIN-02/02b, and a ledger with a fan-out of 3 → 0 confirmed.

### FIN-03: A wrong-customer finding claims the rightful customer is under-billed even when they were billed

- **Severity:** Medium · **Priority:** P1 · **Confidence:** Confirmed
- **Files:** `packages/core/src/engine/events.ts:199-221`
- **Explanation:** For every counted submission to another customer, a confirmed `from` finding says the ledger
  customer lost `q` units, regardless of whether a submission to the right customer was also counted.
- **Scenario:** e1 sent to cus_a (counted) and, 25 h later with the same identifier, to cus_b (outside the dedupe
  window, counted). Truth: cus_a billed correctly; cus_b over-billed 100¢.
- **Observed:** cus_a +100¢ confirmed (false), cus_a −100¢ investigate, cus_b −100¢ confirmed.
- **Impact:** False confirmed under-billing; also N wrong-customer copies of one event yield N `from` findings.
- **Remediation:** Emit the `from` side only when no counted submission for the right customer covers the event; cap
  the `from` units at `q` per ledger event.
- **Regression test:** FIN-03.

### FIN-04: Duplicate invoices are mispriced and misclassified; multi-invoice customers are re-priced as one quantity

- **Severity:** Medium · **Priority:** P1 · **Confidence:** Confirmed
- **Files:** `packages/core/src/engine/invoices.ts:44-47` (quantities summed across invoices), `:134-150` (pricing check
  re-prices the summed quantity once)
- **Explanation:** All invoice usage lines for a customer are summed and the plan is applied once to the total.
  Graduated tiers, allowances and minimums are per invoice in reality. A duplicate invoice, two subscriptions, or a
  mid-period re-issue all produce a "pricing" finding with an invented amount.
- **Observed (duplicate invoice, graduated plan):** truth over-billed 1000¢; engine: confirmed *pricing* −500¢ plus
  investigate −500¢. Neither number is the duplicate.
- **Remediation:** Price each invoice separately; detect duplicate invoices (same customer, period, lines) as their own
  category (`duplicate_invoice`, confirmed, amount = the duplicate's total).
- **Regression test:** FIN-04; two invoices from two subscriptions → no pricing finding.

### FIN-05: One-cent rounding differences are confirmed, severity "high"

- **Severity:** Medium · **Priority:** P1 · **Confidence:** Confirmed
- **Files:** `packages/core/src/engine/invoices.ts:137` (exact equality), `packages/pricing-engine/src/calculate.ts:146`
  (per-line rounding)
- **Explanation:** Expected and invoiced usage amounts must match to the cent. The pricing engine rounds per tier line;
  a provider that rounds the line total, or uses banker's rounding, differs by a cent and produces a confirmed
  `pricing` finding.
- **Observed:** a plan honoured exactly, rounding convention differs: confirmed +1¢, severity high.
- **Impact:** Noise across thousands of customers; erodes trust in "confirmed". Summed, it inflates confirmed totals.
- **Remediation:** Make the rounding convention part of each provider profile (verified per provider), and classify
  differences ≤ (number of tier lines) minor units as `potential` with a "rounding" cause.
- **Regression test:** FIN-05.

### FIN-06: Missing provider data is read as zero usage and reported as a confirmed total loss

- **Severity:** High · **Priority:** P1 · **Confidence:** Confirmed (engine reproduced; adapter paths traced)
- **Files:** `packages/core/src/engine/totals.ts:40` (`billed.get(c) ?? 0`) and `:86`; adapters that produce the zero:
  `packages/stripe/src/reconcile.ts:57` (Stripe "no such customer" → 0), `packages/providers/src/lago.ts:77` (404 →
  no entry → 0), `lago.ts:95-98` + `:117` (partly overlapping billing period skipped, total `'0'`),
  `packages/providers/src/polar.ts:54` (404 → `'0'`), `packages/providers/src/openmeter.ts:43` (every customer starts at
  0; a subject that does not exist returns no rows and **no warning**), `orb.ts`/`chargebee.ts` (no subscription → 0)
- **Explanation:** "We could not read this customer" and "the provider counted zero" are the same value by the time
  the engine sees them. The engine then confirms the whole ledger usage as lost. Adapters attach a warning (except
  OpenMeter), but the finding stays confirmed and is priced into revenue at risk.
- **Production scenarios:** (1) a customer-ID mapping error (ledger `acct_42` vs Stripe `cus_…`), (2) Lago anniversary
  billing (subscription periods 15th-to-15th against a calendar-month run: every customer's period "only partly
  overlaps", is skipped, and becomes `'0'`), (3) OpenMeter subject keys that differ from ledger IDs.
- **Observed:** ledger 100 units, provider data absent → `confirmedUnderBilledMinor: 1000`.
- **Impact:** The largest false-positive mode found. A single mapping mistake reports the entire monthly revenue of
  every affected customer as provably lost. The pricing page's guarantee ("If confirmed findings in your first three
  months are less than you paid, the next month is free") is evaluated on these numbers.
- **Remediation:** Make adapters return `undefined` (unknown) instead of zero for any customer they could not read or
  could not align; route unknowns to the existing `unmapped_customer` / `investigate` path. In the engine, a customer
  absent from `providerTotals` must never yield a confirmed finding.
- **Regression test:** FIN-06; adapter tests for each provider: 404 / no subscription / partial period → totals entry
  absent and an `investigate` finding.

### FIN-07: Undated ledger rows are assumed to fall inside the period and can be confirmed

- **Severity:** Medium · **Priority:** P1 · **Confidence:** Confirmed
- **Files:** `packages/core/src/engine/ledger.ts:15`
- **Observed:** 50 undated units, provider 0 → confirmed 500¢, with only a warning.
- **Remediation:** Undated rows may be counted for display, but any finding they contribute to must be `investigate`.
- **Regression test:** FIN-07.

### FIN-08: A missing invoice and a provider shortfall price the same units twice

- **Severity:** Low · **Priority:** P2 · **Confidence:** Confirmed
- **Files:** `packages/core/src/engine/invoices.ts:72-83` and `totals.ts:86`
- **Observed:** ledger 100, provider 90, no invoice: confirmed 100¢ + potential 1000¢ = 1100¢ > price(ledger) = 1000¢.
  Potential is shown "not added in", so headline confirmed is unaffected, but potential totals overlap.
- **Remediation:** Price `missing_invoice` at price(billed) and let the shortfall finding carry the rest.

### FIN-09: Per-customer `invoicedTotalMinor` adds amounts in different currencies

- **Severity:** Low · **Priority:** P2 · **Confidence:** Confirmed
- **Files:** `packages/core/src/engine/invoices.ts:88` (computed before the currency check at `:95`)
- **Observed:** a USD invoice of 100 and a EUR invoice of 90 → `invoicedTotalMinor: 190`.
- **Remediation:** Compute after filtering to the run's currency.

### FIN-10: An agreed mid-period price change is a confirmed pricing error unless `priceChanges` is configured

- **Severity:** Medium · **Priority:** P2 · **Confidence:** Confirmed (behaviour by design, consequence not surfaced)
- **Files:** `packages/core/src/engine/invoices.ts:134-150`; supported only via `file.priceChanges`
  (`packages/cli/src/assure.ts:37-45`), and not at all for Lago/Orb/OpenMeter/Polar/Chargebee
- **Observed:** two correctly priced lines (50 @ $0.10, 50 @ $0.12) → confirmed over-billing −100¢.
- **Remediation:** When an invoice carries several usage lines with different unit prices or line periods inside the
  run's period, downgrade the pricing finding to potential and say a price change is the likely cause.

## Potential issues needing further investigation

| ID | Issue | Where | Why not confirmed |
|---|---|---|---|
| FIN-P1 (fixed 2026-12-15: confirmed findings are priced first) | The waterfall prices confirmed and potential findings in one sequence (`engine/pricing.ts:17-61`). With tiers, the confirmed amount depends on which potential findings happened to be priced first. Totals stay exact; the split between confirmed and potential does not. | pricing.ts:17, :59 | Effect only with tiered plans and mixed confidences; magnitude bounded by one tier step. |
| FIN-P2 | Stripe aggregated values and Metronome/Orb/OpenMeter quantities arrive as JSON numbers (`String(d.aggregated_value)`), not strings. Large or fractional meter values carry float artefacts into the "exact decimal" path. | stripe/reconcile.ts:52, scan.ts:226, metronome/reconcile.ts:84 | Stripe/Metronome serialise as numbers; no case of a wrong digit was observed. |
| FIN-P3 (settled 2026-12-16: one subscription's usage billed on several invoices for the same time is not compared, and the scan says so) | `scan` (no-config Stripe) compares a **customer's** meter count with **one invoice line**. Usage-threshold invoices and subscriptions that split one meter across invoices may be compared over overlapping windows. | stripe/src/scan.ts:166-238 | Not reproduced against Stripe; threshold billing not covered by `stripe-drafts`. |
| FIN-P4 | The scan lists invoices by `created ≥ window − 3 days`; an invoice created earlier and finalized inside the window (a draft held longer than 72 h) is never scanned. | stripe/src/scan.ts:189 | Coverage gap, not a wrong number. |
| FIN-P5 (settled 2026-12-15) | Orb and OpenMeter usage is summed from daily buckets and buckets crossing the period edge are dropped (`orb.ts`, `openmeter.ts`). If the account bills in a non-UTC timezone, the edge days could be lost. | providers | Orb's API reference shows the first and last day cut to the timeframe asked for (docs.withorb.com/api-reference/subscription/fetch-subscription-usage), so none crosses the edge; read in the documentation, not tried on a live account. OpenMeter is asked for UTC days, and a customer with a window across the edge is marked unread, never short. |

## Usage-accounting topics: what the engine does

| Topic | Behaviour | Assessment |
|---|---|---|
| Duplicate events (same ID) | Modelled per provider's dedupe window; same-ID retry inside the window is not a finding | ✓ |
| Different IDs, same consumption | Matched by customer + quantity + timestamp; potential `retry_new_identifier` | ✓ heuristic, correctly potential |
| Missing events | `never_sent` confirmed when inside the send log's coverage; potential after the log's end | ✓ (but see FIN-01 interaction) |
| Delayed / late / after finalization | Per-provider `lateEvents` model; confirmed only when the invoice quantity confirms it | ✓ |
| Out-of-order | Processed in arrival order | ✓ |
| Partial ingestion | Batch-atomic providers modelled; partial provider reads → FIN-06 | ✗ |
| Retried / failed webhooks | Not ingested by the product (it reads provider APIs); the `webhooks` test tool simulates them | n/a |
| Period boundaries / DST / timezone | Instants only; end exclusive; Orb cuts its days to the period, and OpenMeter windows across the edge are marked unread | ✓ / FIN-P5 |
| Usage spanning periods | Lines overlapping the period are kept whole with a warning; `investigate` only (harness FIN-09 test passed) | ✓ acceptable |
| Credits, discounts | Checked only against `--credits` / `--customer-terms`; potential only; otherwise listed as not checked | ✓ honest |
| Taxes, refunds, credit notes | Not compared (stated in `notChecked`) | ✓ honest, a coverage gap |
| Commitments / prepaid | Prepaid credit vs balance at period start only; drawdown during the period unknown | partial |
| Tiered / volume / graduated / package / minimum | Exact against an independent pricer | ✓ |
| Price change mid-period | Only with `priceChanges` for Stripe/Metronome/files | FIN-10 |
