/**
 * Decimal amounts are given in MAJOR currency units (e.g. "0.001" = one tenth of a cent in USD).
 * Pass strings for exactness; numbers are accepted but are converted via their shortest
 * round-trip string, so prefer strings in config files.
 */
export type DecimalInput = string | number;

export type RoundingMode = 'half_up' | 'half_even';

export interface Tier {
  /**
   * Inclusive upper bound of this tier in units, or 'inf' for the final tier. A tier covers more than the previous
   * tier's bound, up to and including its own, (previous, upTo]: fractional quantities fall in the tier that bound says.
   */
  upTo: DecimalInput | 'inf';
  /** Price per unit within this tier. */
  unitPrice?: DecimalInput;
  /** Flat fee charged once if any units fall in this tier (graduated) or if this tier is selected (volume). */
  flatFee?: DecimalInput;
}

export type UsagePrice =
  | {
      /** Every unit costs the same. */
      type: 'per_unit';
      unitPrice: DecimalInput;
    }
  | {
      /** Units are bundled into packages; each started (round 'up') or completed (round 'down') package is billed. */
      type: 'package';
      packageSize: DecimalInput;
      packagePrice: DecimalInput;
      round: 'up' | 'down';
    }
  | {
      /** Each tier prices only the units that fall within it (Stripe: tiers_mode=graduated). */
      type: 'graduated';
      tiers: Tier[];
    }
  | {
      /** The tier containing the TOTAL quantity prices ALL units (Stripe: tiers_mode=volume). */
      type: 'volume';
      tiers: Tier[];
    };

export interface PricingModel {
  /**
   * Three lowercase letters: an ISO 4217 code ("usd") or a custom pricing unit ("cre" for prepaid credits). Not
   * restricted to ISO codes: providers bill in their own units too (Metronome custom credit types, Orb custom pricing
   * units). See docs/pricing-engine.md, "Currency codes".
   */
  currency: string;
  /**
   * Digits in the currency's minor unit, 0–6. Default: as Stripe's API counts them (0 for JPY and the other
   * zero-decimal currencies, 3 for BHD, JOD, KWD, OMR and TND, 2 for everything else; defaultMinorUnitDigits). Set it
   * for a custom pricing unit, or for a provider that counts ISK, UGX, IQD or LYD as ISO 4217 does.
   */
  minorUnitDigits?: number;
  /** Rounding applied when each line is converted to minor units. Default 'half_up'. */
  rounding?: RoundingMode;
  /** Recurring subscription fee charged every period regardless of usage. */
  baseFee?: DecimalInput;
  /** Free units subtracted from usage before the usage price is applied. */
  includedUnits?: DecimalInput;
  /** Hard cap: units above this are not billed (reported as unitsOverLimit). */
  maxBillableUnits?: DecimalInput;
  /** If the period subtotal is below this amount, an adjustment line brings it up to the minimum. */
  minimumCharge?: DecimalInput;
  usage: UsagePrice;
}

export interface CalculationInput {
  /** Aggregated usage for the billing period. */
  usage: DecimalInput;
  /**
   * Prepaid/promotional credit balance (major units) applied against the subtotal. Never produces a negative total.
   * The balance is rounded DOWN to whole minor units before it is applied: 10.009 USD of credit applies at most 10.00,
   * so the credit applied never exceeds the balance (docs/pricing-engine.md, "Credit rounding").
   */
  credits?: DecimalInput;
}

export type LineKind = 'base_fee' | 'usage' | 'tier_flat_fee' | 'minimum_adjustment' | 'credit';

export interface InvoiceLine {
  kind: LineKind;
  description: string;
  /** Units priced on this line (usage lines only). */
  quantity?: string;
  /** Exact unit price (usage lines only). */
  unitPrice?: string;
  /** 1-based tier index, when the line comes from a tier. */
  tier?: number;
  /** Amount rounded to minor units, as a major-unit decimal string (e.g. "12.35"). */
  amount: string;
  /** Same amount as an integer count of minor units (e.g. 1235). */
  amountMinor: number;
  /** Unrounded amount, for explaining rounding discrepancies. */
  exactAmount: string;
}

export interface Invoice {
  currency: string;
  totalUsage: string;
  /** Usage after maxBillableUnits cap. */
  cappedUsage: string;
  unitsOverLimit: string;
  /** Free allowance actually consumed (≤ includedUnits). */
  includedUnitsUsed: string;
  billableUnits: string;
  lines: InvoiceLine[];
  /** Sum of all lines before credits. */
  subtotal: string;
  creditsApplied: string;
  /** Unused credit balance remaining after this invoice. */
  creditsRemaining: string;
  total: string;
  totalMinor: number;
  /**
   * Usage charges (usage and tier flat-fee lines, as rounded on the invoice; not the base fee, the minimum adjustment
   * or credit) divided by totalUsage, the units CONSUMED, to 10 decimals; null when usage is 0. Free allowance and
   * units over the cap count in the denominator at no charge, so this is what each consumed unit cost on average: the
   * figure to compare with list price. Usage charges ÷ billableUnits is the price per charged unit instead.
   * docs/pricing-engine.md, "Effective unit price", gives the reasons.
   */
  effectiveUnitPrice: string | null;
}
