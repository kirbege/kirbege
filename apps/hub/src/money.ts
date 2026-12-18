import { formatMinorUnits } from '@kirbege/core';
/** Minor units (integer, possibly a bigint from Postgres) → "1234.56", by string arithmetic: no floating point. */
export function formatMinor(minor: string | number | bigint, digits: number): string {
  return formatMinorUnits(minor, digits);
}

/** "12,345.67 USD" with thousands separators, for display. */
export function money(minor: string | number | bigint, digits: number, currency: string | null): string {
  const [int, frac] = formatMinor(minor, digits).split('.');
  const neg = int!.startsWith('-');
  const grouped = (neg ? int!.slice(1) : int!).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '−' : ''}${grouped}${frac ? `.${frac}` : ''}${currency ? ` ${currency.toUpperCase()}` : ''}`;
}

/**
 * "12.34" → 1234n for 2 digits, by string arithmetic. Null when it is not a non-negative amount with at most `digits`
 * decimals, or is above 2^53 - 1 minor units. A comma separates thousands, as `money` writes them, and nothing else:
 * "12,34" is 12.34 to whoever typed it, and is refused rather than read as 1,234.00.
 */
export function parseMajorToMinor(text: string, digits: number): bigint | null {
  const typed = text.trim();
  if (typed.includes(',') && !/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(typed)) return null;
  const m = /^(\d{1,15})(?:\.(\d+))?$/.exec(typed.replace(/,/g, ''));
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > digits) return null;
  const minor = BigInt(m[1]!) * 10n ** BigInt(digits) + BigInt((frac + '0'.repeat(digits)).slice(0, digits) || '0');
  // Amounts are stored as BIGINT and reported as JSON integers: one that a number cannot hold exactly is not taken.
  return minor > BigInt(Number.MAX_SAFE_INTEGER) ? null : minor;
}
