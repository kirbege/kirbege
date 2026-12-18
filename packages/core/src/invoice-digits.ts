/**
 * Invoice amounts in the run's minor units.
 *
 * Providers do not agree on how many decimals a currency has: 1,000 Icelandic krónur is 100000 to Stripe and 1000 to
 * Lago and Chargebee. A reader that knows what its provider writes says so on the invoice (`minorUnitDigits`), and the
 * amounts are converted here, before anything is compared. An amount that does not fit the plan's decimals is refused,
 * never rounded.
 */
import type { NormalizedInvoice } from './assurance.js';
import { ConfigError } from './config.js';
import { minorInDigits } from './minor.js';

/** The invoice with its amounts in `digits` decimals. One that does not say how it is written is taken to be already. */
export function invoiceInDigits(inv: NormalizedInvoice, digits: number): NormalizedInvoice {
  const from = inv.minorUnitDigits ?? digits;
  if (from === digits) return inv;
  const convert = (minor: number, what: string): number => {
    const v = minorInDigits(minor, from, digits, what);
    if (v === null) {
      throw new ConfigError(`${what} is written with ${from} decimals, and the plan counts ${inv.currency.toUpperCase()} in ${digits}: ${minor} does not fit. Set minorUnitDigits: ${from} on the plans`);
    }
    return v;
  };
  return {
    ...inv,
    minorUnitDigits: digits,
    // An amount in a unit that is not money (a custom pricing unit) has no decimals of the currency's.
    lines: inv.lines.map((l) => (l.amountUnit ? l : { ...l, amountMinor: convert(l.amountMinor, `Invoice ${inv.id} line ${l.id}`) })),
    totalMinor: convert(inv.totalMinor, `Invoice ${inv.id} total`),
    ...(inv.creditNotesMinor === undefined ? {} : { creditNotesMinor: convert(inv.creditNotesMinor, `Invoice ${inv.id} credit notes`) }),
    ...(inv.refundedMinor === undefined ? {} : { refundedMinor: convert(inv.refundedMinor, `Invoice ${inv.id} refunds`) }),
  };
}

/** The same for a run's invoices: those in its currency. One in another currency is never compared by amount. */
export const invoicesInDigits = (invoices: NormalizedInvoice[], currency: string, digits: number): NormalizedInvoice[] =>
  invoices.map((i) => (i.currency === currency ? invoiceInDigits(i, digits) : i));
