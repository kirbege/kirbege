/**
 * Exact rational arithmetic on BigInt, written for the billing oracle alone. The oracle must not share arithmetic with
 * Kirbege (which uses decimal.js through @kirbege/core and @kirbege/pricing-engine), so a rounding or
 * precision bug in one cannot hide the same bug in the other.
 */
const abs = (a: bigint) => (a < 0n ? -a : a);
const gcd = (a: bigint, b: bigint): bigint => {
  a = abs(a);
  b = abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
};

export class Q {
  readonly n: bigint;
  readonly d: bigint;
  private constructor(n: bigint, d: bigint) {
    if (d === 0n) throw new Error('division by zero');
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcd(n, d) || 1n;
    this.n = n / g;
    this.d = d / g;
  }

  static of(n: bigint, d = 1n): Q {
    return new Q(n, d);
  }

  static zero = new Q(0n, 1n);

  /** Parses "12", "-0.0004", "3.125". Anything else throws: amounts are never floats. */
  static parse(s: string): Q {
    const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s.trim());
    if (!m) throw new Error(`not a decimal: "${s}"`);
    const frac = m[3] ?? '';
    const n = BigInt(m[2]! + frac) * (m[1] ? -1n : 1n);
    return new Q(n, 10n ** BigInt(frac.length));
  }

  add(o: Q): Q { return new Q(this.n * o.d + o.n * this.d, this.d * o.d); }
  sub(o: Q): Q { return new Q(this.n * o.d - o.n * this.d, this.d * o.d); }
  mul(o: Q): Q { return new Q(this.n * o.n, this.d * o.d); }
  cmp(o: Q): number {
    const l = this.n * o.d;
    const r = o.n * this.d;
    return l < r ? -1 : l > r ? 1 : 0;
  }
  min(o: Q): Q { return this.cmp(o) <= 0 ? this : o; }
  max(o: Q): Q { return this.cmp(o) >= 0 ? this : o; }
  isZero(): boolean { return this.n === 0n; }

  /** Rounded half away from zero to an integer (minor units, after multiplying by 100). */
  roundHalfUp(): bigint {
    const sign = this.n < 0n ? -1n : 1n;
    const n = abs(this.n);
    const q = n / this.d;
    const r = n % this.d;
    return sign * (2n * r >= this.d ? q + 1n : q);
  }

  /** Exact decimal string when the denominator is a product of 2s and 5s (always true for parsed decimals). */
  toDecimal(): string {
    let d = this.d;
    let k = 0n;
    while (d % 10n === 0n) { d /= 10n; k++; }
    let scale = 1n;
    // Bring the denominator to a power of ten.
    while (d % 2n === 0n) { d /= 2n; scale *= 5n; k++; }
    while (d % 5n === 0n) { d /= 5n; scale *= 2n; k++; }
    if (d !== 1n) throw new Error('not a terminating decimal');
    const n = this.n * scale;
    const neg = n < 0n;
    const digits = abs(n).toString().padStart(Number(k) + 1, '0');
    const int = digits.slice(0, digits.length - Number(k));
    const frac = digits.slice(digits.length - Number(k)).replace(/0+$/, '');
    return `${neg ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
  }
}

/** Sum of decimal strings, exactly. */
export const sumQ = (xs: Iterable<Q>): Q => {
  let s = Q.zero;
  for (const x of xs) s = s.add(x);
  return s;
};
