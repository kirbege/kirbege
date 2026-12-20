/**
 * The decimal number every total is worked out in. decimal.js keeps 20 digits unless told otherwise and writes a small
 * number with an exponent ("5e-8"): a sum then lost its last digits beside one that had them, and a number this code
 * wrote was refused by the part that read it next (2026-12-16 review). Import it from here, never from decimal.js
 * (test/decimal.test.ts).
 */
import { Decimal as Base } from 'decimal.js';

export const Decimal = Base.clone({ precision: 50, toExpNeg: -60, toExpPos: 100 });
export type Decimal = Base;

/**
 * Whether a decimal is zero, exactly. What is no number at all (an empty field, a word) is not zero: it is unknown,
 * and read as a JavaScript number an empty field would be 0.
 */
export function isZero(value: string | number): boolean {
  try { return new Decimal(value).isZero(); } catch { return false; }
}

/**
 * A quantity as a plan file holds it: a number where JavaScript writes it back digit for digit (YAML then shows 1000,
 * not "1000"), and its own text where it does not, so nothing is rounded on the way into the file. 2^53 + 1 stays text.
 */
export function fileQuantity(text: string): number | string {
  return String(Number(text)) === text ? Number(text) : text;
}
