/**
 * Minor-unit digits per currency: how many decimals an invoice amount has, and so where each line is rounded.
 *
 * The table follows how Stripe's API represents amounts, because Kirbege compares the plan's amounts with the
 * provider's invoice amounts in minor units: the plan must count in the same unit.
 *   - Zero-decimal (10 is 10 JPY): verified in test mode (docs/stripe-verification.md).
 *   - ISK and UGX: ISO 4217 gives them no minor unit, but Stripe amounts carry two decimals, always "00" (100 is
 *     1 UGX). Verified in test mode 2026-12-06, and stated on https://docs.stripe.com/currencies (read 2026-12-08).
 *     Default 2 here.
 *   - Three-decimal: BHD, JOD, KWD, OMR and TND, as Stripe's documentation names them. Not measured (the test
 *     account cannot use them). IQD and LYD, three-decimal in ISO 4217, are not among them: default 2 here.
 * Another provider may write a currency with other decimals (ISK, UGX, IQD, LYD and more): its invoices say which, and
 * core converts them to the plan's (invoice-digits.ts). Every other code, a custom pricing unit included, has 2.
 */
const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
const THREE_DECIMAL = new Set(['bhd', 'jod', 'kwd', 'omr', 'tnd']);

/** The default minor-unit digits for a currency code (any case), as above. */
export function defaultMinorUnitDigits(currency: string): number {
  const c = currency.toLowerCase();
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
}
