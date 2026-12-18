# Pricing engine: rules, rounding and invariants

`@kirbege/pricing-engine` (`packages/pricing-engine`) computes what a plan should charge for a period's usage.
Kirbege compares that figure with what the provider invoiced, so every rule here decides whether a finding is
right. This page records each rule, the reasoning for it, and how it is tested.

Amounts are decimal strings in major units (`"0.001"` USD is a tenth of a cent), computed with decimal.js in an
isolated configuration. Nothing passes through a binary float.

## Order of operations

`calculateInvoice` works in this order (also in `calculate.ts`):

1. Cap usage at `maxBillableUnits`. The units above it are `unitsOverLimit`.
2. Subtract the free allowance, `includedUnits`, to get `billableUnits`. Tiers are measured on `billableUnits`.
3. Price `billableUnits` with the usage price. A tier's flat fee is charged only when units fall in that tier
   (graduated) or when that tier is the one selected and usage is above zero (volume).
4. Add the base fee.
5. Round each line to minor units on its own (`half_up` by default, or `half_even`).
6. If the subtotal is below `minimumCharge`, add a line that makes up the difference.
7. Apply credit: the balance rounded down to whole minor units, never more than the subtotal.

So `totalUsage = billableUnits + includedUnitsUsed + unitsOverLimit`. A check enforces this.

## Effective unit price

`effectiveUnitPrice` is the usage charges divided by **`totalUsage`**, to 10 decimals. Usage charges are the usage
lines plus tier flat fees, as rounded on the invoice. The base fee, the minimum adjustment and credit are left out.

| Denominator | What it measures | Why it is not the default |
|---|---|---|
| **`totalUsage`** (chosen) | What each unit the customer **consumed** cost on average: the blended rate. | — |
| `cappedUsage` | The cost per unit up to the cap. | It hides what the cap gives away. With 1,000 units consumed, a 500 cap and 0.05 per unit, it shows 0.05, as if nothing were free. `totalUsage` shows 0.025: half the usage was not charged. |
| `billableUnits` | The cost per unit **charged**: the marginal rate after the allowance. | It overstates what the customer pays per unit consumed (0.05 rather than 0.01 when 800 of 1,000 units are free). It is undefined, a division by zero, whenever the allowance covers all usage. |

**Rationale.** The effective price is the figure that finance compares with list price, to see what discounts,
allowances and caps cost in total. Only `totalUsage` puts the free units in the denominator, and those free units are
part of what the customer received. The rate per charged unit is still available: usage charges ÷ `billableUnits`.
`effectiveUnitPrice` is null only when nothing was consumed.

Tested in `test/audit.test.ts`, "effective unit price".

## Tier ranges

A tier covers **more than the previous tier's bound, up to and including its own**: (previous, `upTo`]. Usage of
exactly 100 falls in a tier with `upTo: 100`; usage of 100.5 falls in the next tier. Volume pricing picks the first
tier whose `upTo` is at least the usage.

The line descriptions say this in words:

| Tier | Description |
|---|---|
| first, bounded | `Tier 1 (up to 100)` |
| middle | `Tier 2 (over 100, up to 500)` |
| last | `Tier 3 (over 500)` |
| a single open tier | `Tier 1 (all units)` |

**Rationale.** The old descriptions wrote `101–500` and `501+`, which assumed whole units. They put 100.5 units in a
range that started at 101, and a tier ending at 0.5 read `1–0.5`. The tier assignment itself was right; only the words
describing it were wrong. An auditor checks the words, so the words must match the rule.

Every quantity, price and amount in the engine's output is now written in plain notation, never in exponent notation.
It reads `0.0000000000000000000000000000001`, where it used to read `1e-31`, so a value can be copied back into a
calculation as written.

## Currency codes and minor units

**Codes are not restricted to ISO 4217.** Any three lowercase letters are accepted. The reason is that providers bill
in their own units as well: Metronome has custom credit types and Orb has custom pricing units, for example prepaid
"credits" sold in bundles. A plan priced in such a unit has to be reconciled like one priced in USD.

ISO validation would refuse those plans. It would also only catch one kind of mistake, a typo such as `uds`, and
reconciliation exposes that anyway: the provider's invoices come back in a different currency from the plan, and the
run reports them as such (cause `currency`) instead of comparing them.

**The minor-unit digits do matter.** Every line is rounded to minor units, and Kirbege compares the plan's minor
units with the provider's as integers. If the scale is wrong, every amount is off by a factor of 10 or 100.

`minorUnitDigits` used to default to 2 for every currency. A JPY plan that did not set it was therefore priced in
hundredths of a yen, while Stripe's JPY amounts are in whole yen. That made a 100× false difference on every JPY
invoice. Stripe drift warned about it; the engine did not prevent it.

The default now follows how Stripe's API represents amounts (`defaultMinorUnitDigits`, `src/currency.ts`). It is the
one table now shared by the engine, core's reconciliation and migration code, and Stripe drift:

| Currency | Default digits | Basis |
|---|---|---|
| BIF, CLP, DJF, GNF, JPY, KMF, KRW, MGA, PYG, RWF, VND, VUV, XAF, XOF, XPF | 0 | Stripe's zero-decimal currencies; verified in test mode |
| BHD, JOD, KWD, OMR, TND | 3 | Stripe's three-decimal currencies (from its documentation; not measured) |
| ISK, UGX | 2 | ISO gives 0 digits, but Stripe writes these amounts with two decimals that are always `00`. Verified in test mode 2026-12-06 and stated on docs.stripe.com/currencies. Core's migration table had UGX as 0; it now matches Stripe |
| IQD, LYD | 2 | ISO gives 3 digits, but they are not among Stripe's three-decimal currencies |
| everything else, custom units included | 2 | |

`minorUnitDigits` set on a plan always wins, from 0 to 6. Set it for a custom unit that needs more precision.

**Other providers write some currencies with other decimals**, and their invoices are converted to the plan's before
anything is compared (`assure`, `migrate compare` and the evidence packs). Orb, OpenMeter and 3scale send decimal
amounts, which are read the ISO 4217 way (no decimals for ISK and UGX, three for IQD and LYD). Lago does the same, and
gives HUF none. Chargebee gives every currency two decimals except the ones it lists as zero-decimal, so its KWD
amounts have two where Stripe's have three. An amount that does not fit the plan's decimals stops the run, and the
message says which `minorUnitDigits` to set. A file given with `--invoices` is taken to be in the plan's decimals
unless an invoice says otherwise (`"minorUnitDigits": 0`).

**Not modelled:** Stripe rounds UGX invoice amounts to a whole shilling, a multiple of 100 in its two-decimal form, and
puts the difference on the customer's balance. A plan priced to fractions of a UGX can therefore differ from Stripe by
under 1 UGX per invoice. A tolerance absorbs this.

## Credit rounding

Credit is applied after the minimum. The credit balance is rounded **down** to whole minor units. The amount applied
is that rounded balance or the subtotal, whichever is smaller.

**Rationale.** An invoice cannot apply a fraction of a minor unit, so the balance has to be rounded. Only rounding
down keeps the credit applied from ever exceeding the credit available. Rounding half up would apply 0.01 USD from
a 0.005 USD balance, which grants credit the customer does not have and leaves a negative remainder. Rounding down
favours the seller by less than one minor unit, and that fraction stays in `creditsRemaining`, so it is never lost.
Credit from Stripe is already whole minor units (the customer balance is an integer). Fractions arise only from credit
written by hand, such as a promotion split three ways.

| Currency | Balance | Subtotal | Applied | Remaining |
|---|---|---|---|---|
| USD | 10.009 | 20.00 | 10.00 | 0.009 |
| USD | 0.004 | 20.00 | 0.00 (no credit line) | 0.004 |
| USD | 0.005 | 20.00 | 0.00 (half up would give 0.01) | 0.005 |
| USD | 50 | 20.00 | 20.00 (capped at the subtotal: the total is never negative) | 30 |
| JPY | 99.9 | 500 | 99 | 0.9 |
| KWD | 1.2345 | 20.000 | 1.234 | 0.0005 |

Each row is a test in `test/audit.test.ts`.

## Line rounding

Each line is rounded once, on its own, to the currency's minor unit, using the plan's `rounding` (`half_up` by
default, or `half_even`). Each line's unrounded amount is kept in `exactAmount`, so a one-unit rounding difference
from a provider can be explained. The minimum charge is rounded the same way. Credit is the only amount rounded down,
for the reason above.

## Invariants

These are checked on every invoice `calculateInvoice` returns. A broken invariant throws a `PricingError`: it is a
bug in the engine, never a property of the input, and a wrong amount must not reach a report.

| Invariant | Financial meaning |
|---|---|
| total = sum of the lines, credit included | The invoice adds up: nothing is charged that no line explains. |
| subtotal = sum of the lines before credit | |
| every line is a whole number of minor units; only the credit line is negative | |
| total is never negative | Credit cannot turn an invoice into a payment to the customer. |
| credit applied ≤ credit available, so the remainder is never negative | No credit is granted that the customer does not hold. |
| `cappedUsage` ≤ `totalUsage` | A cap never adds usage. |
| `billableUnits` ≤ `cappedUsage`, and allowance used ≤ allowance | An allowance never adds usage, and is never used past its size. |
| `billableUnits` + allowance used + units over the cap = `totalUsage` | Every unit consumed is accounted for exactly once. |

## Limits

- **Amounts above 2^53 − 1 minor units are refused.** That is about 90 trillion USD, or 9 billion KWD. An amount that
  large cannot be held exactly in the `amountMinor`/`totalMinor` numbers, so the engine raises an error rather than
  returning a rounded figure.
- **50 significant digits of working precision.** A line is exact as long as its quantity and price together have no
  more than 50 significant digits (for example, a 30-digit quantity times a 20-digit price). Beyond that, the
  unrounded amount is rounded at the 50th significant digit, at least 34 orders of magnitude below a minor unit
  (because of the 2^53 limit). It can only change a line exactly at a half-unit boundary under `half_even`.
- **Up to 6 minor-unit digits.**

## Open points

- **Graduated flat fee at zero usage.** A graduated tier's flat fee is charged only when units fall in that tier, so
  zero usage charges no flat fee. Whether Stripe charges tier 1's flat fee at a quantity of zero has not been verified.
- **Minimum charge.** The minimum applies to the subtotal including the base fee. Where a provider's invoice shows that
  its minimum is on the usage alone (a Lago charge's, an Orb usage price's, an OpenMeter feature's), `assure` compares it
  that way.

## How it is tested

| File | What |
|---|---|
| `test/properties.test.ts` | Property-based tests (fast-check): thousands of generated plans per run. Every invoice is compared with an independent oracle (exact fixed-point arithmetic on BigInt, written from the rules above, no decimal.js) and with the invariants. Covers large quantities (up to 10^24), fractional quantities, 0/2/3/6-digit currencies, per-unit, graduated, volume and package pricing, allowances, caps, minimums and credits. Tier properties land on a tier bound half the time, where off-by-one errors show. |
| `test/audit.test.ts` | The worked examples on this page. |
| `test/calculate.test.ts`, `lines.test.ts`, `precision.test.ts`, `reference.test.ts` | Example-based tests and hand-worked reference invoices. |

**Checking that the property tests can fail.** Four bugs were planted in the engine, one at a time, to confirm the
property tests catch each:

1. credit rounded half up;
2. an exclusive volume bound;
3. package `round: down` rounding to nearest;
4. the old range text.

All four were caught. The volume bound was caught only after tier properties were made to land on a bound.
