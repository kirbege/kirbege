/**
 * Money in minor units (cents) as JavaScript numbers, kept exact.
 *
 * Reports, the hub's API and the engine carry minor units as JSON integers. A JavaScript number holds integers
 * exactly only up to 2^53 - 1 (Number.MAX_SAFE_INTEGER, about 90 trillion in a two-decimal currency); past that it
 * rounds without a word, and a sum can pass it even when every term is below it. So:
 *   - a value that comes in (a provider's JSON, a BIGINT column, a NUMERIC sum, a decimal) goes through exactMinor,
 *     which refuses anything that is not a whole number within that range, instead of rounding it;
 *   - amounts are added with addMinor / sumMinor, which refuse a total outside the range. addMinor checks every
 *     step and sumMinor adds as BigInt, so a sum of large amounts of both signs cannot lose a unit on the way and
 *     come back into range looking right.
 * Nothing here rounds: an amount is exact, or it is an error that names it.
 */
export class MinorUnitRangeError extends RangeError {
  override name = 'MinorUnitRangeError';
}

const LIMIT = BigInt(Number.MAX_SAFE_INTEGER);
const outside = (what: string, value: string) => new MinorUnitRangeError(
  `${what}: ${value.length > 60 ? `${value.slice(0, 60)}…` : value} minor units is outside the range that can be held exactly (±${Number.MAX_SAFE_INTEGER})`);

/**
 * A minor-unit amount as an exact number. Takes a number, a bigint, or an integer written in decimal digits (what
 * Postgres returns for BIGINT and NUMERIC). Throws MinorUnitRangeError when it is not a whole number in range.
 */
export function exactMinor(value: number | bigint | string, what = 'amount'): number {
  // What a provider's JSON may hold in place of a number (null, an object) is not an amount either.
  if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'string') throw new MinorUnitRangeError(`${what}: ${String(value)} is not a whole number of minor units`);
  if (typeof value === 'number') {
    if (Number.isFinite(value) && !Number.isInteger(value)) throw new MinorUnitRangeError(`${what}: ${value} is not a whole number of minor units`);
    if (!Number.isSafeInteger(value)) throw outside(what, String(value));
    return value;
  }
  if (typeof value === 'string' && !/^-?\d+$/.test(value)) throw new MinorUnitRangeError(`${what}: "${value.slice(0, 60)}" is not a whole number of minor units`);
  const big = BigInt(value);
  if (big > LIMIT || big < -LIMIT) throw outside(what, big.toString());
  return Number(big);
}

/** a + b, exactly. Both must be exact already (safe integers); throws when the sum is not. */
export function addMinor(a: number, b: number, what = 'total'): number {
  if (!Number.isSafeInteger(a)) throw outside(what, String(a));
  if (!Number.isSafeInteger(b)) throw outside(what, String(b));
  const sum = a + b;
  // Two safe integers whose true sum is in range add exactly; a true sum out of range rounds to a value out of range.
  if (!Number.isSafeInteger(sum)) throw outside(what, (BigInt(a) + BigInt(b)).toString());
  return sum;
}

/** The exact sum of minor-unit amounts (numbers, bigints or digit strings; null and undefined count as nothing). */
export function sumMinor(values: Iterable<number | bigint | string | null | undefined>, what = 'total'): number {
  let total = 0n;
  for (const v of values) {
    if (v === null || v === undefined) continue;
    total += BigInt(exactMinor(v, what));
  }
  if (total > LIMIT || total < -LIMIT) throw outside(what, total.toString());
  return Number(total);
}

/** An amount written with `from` decimals, in `to`: exactly, or null when it would have to be rounded. */
export function minorInDigits(minor: number, from: number, to: number, what = 'amount'): number | null {
  const v = BigInt(exactMinor(minor, what));
  if (from === to) return Number(v);
  const factor = 10n ** BigInt(Math.abs(to - from));
  if (to > from) return exactMinor(v * factor, what);
  return v % factor === 0n ? Number(v / factor) : null;
}
