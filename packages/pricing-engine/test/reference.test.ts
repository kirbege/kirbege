/**
 * Unit tests: the pricing engine against an INDEPENDENT reference implementation.
 *
 * The oracle below shares no code with the engine: it works in exact integer micro-units
 * (1e-6 of the currency) with BigInt, whereas the engine uses decimal.js. Inputs are restricted
 * to integer usage and prices with at most 6 decimals, so every intermediate value is exact and
 * both implementations must agree to the cent, line by line.
 */
import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { calculateInvoice, PricingError, type PricingModel } from '../src/index.js';

// ---------- deterministic PRNG ----------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- reference oracle (BigInt micro-units) ----------
const MICRO = 1_000_000n;
/** "0.0125" → 12500n micro-units. Accepts at most 6 decimals. */
function micros(price: string): bigint {
  const [i, f = ''] = price.split('.');
  if (f.length > 6) throw new Error('oracle supports <= 6 decimals');
  return BigInt(i!) * MICRO + BigInt(f.padEnd(6, '0'));
}
/** Round non-negative micro-units to cents, half up. */
const toCents = (m: bigint): bigint => (m + 5_000n) / 10_000n;
const fmtCents = (c: bigint): string => `${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`;

interface RefTier { upTo: bigint | null; unit: bigint; flat: bigint }
interface RefModel {
  kind: 'per_unit' | 'package' | 'graduated' | 'volume';
  unit?: bigint;
  pkgSize?: bigint;
  pkgPrice?: bigint;
  round?: 'up' | 'down';
  tiers?: RefTier[];
  base: bigint;
  included: bigint;
  cap: bigint | null;
  minimum: bigint; // micro-units
}

/** Returns cents per line (in engine order: base, usage lines, flat fees, minimum) and the final total. */
function reference(m: RefModel, usage: bigint, creditsCents: bigint): { lines: bigint[]; total: bigint } {
  const capped = m.cap === null ? usage : usage < m.cap ? usage : m.cap;
  const billable = capped > m.included ? capped - m.included : 0n;
  const lines: bigint[] = [];
  if (m.base > 0n) lines.push(toCents(m.base));
  if (m.kind === 'per_unit') lines.push(toCents(billable * m.unit!));
  if (m.kind === 'package') {
    const n = m.round === 'up' ? (billable + m.pkgSize! - 1n) / m.pkgSize! : billable / m.pkgSize!;
    lines.push(toCents(n * m.pkgPrice!));
  }
  if (m.kind === 'graduated') {
    let lower = 0n;
    for (const t of m.tiers!) {
      const top = t.upTo === null || billable < t.upTo ? billable : t.upTo;
      const inTier = top > lower ? top - lower : 0n;
      if (inTier > 0n) {
        lines.push(toCents(inTier * t.unit));
        if (t.flat > 0n) lines.push(toCents(t.flat));
      }
      if (t.upTo !== null) lower = t.upTo;
    }
  }
  if (m.kind === 'volume') {
    const t = m.tiers!.find((x) => x.upTo === null || billable <= x.upTo)!;
    lines.push(toCents(billable * t.unit));
    if (billable > 0n && t.flat > 0n) lines.push(toCents(t.flat));
  }
  const sub = lines.reduce((a, b) => a + b, 0n);
  const minCents = toCents(m.minimum);
  if (sub < minCents) lines.push(minCents - sub);
  const subtotal = lines.reduce((a, b) => a + b, 0n);
  const applied = creditsCents < subtotal ? creditsCents : subtotal;
  if (applied > 0n) lines.push(-applied);
  return { lines, total: subtotal - applied };
}

// ---------- random model generation (string form for the engine, BigInt form for the oracle) ----------
function randomPrice(r: () => number, maxMicros: number): string {
  const m = BigInt(Math.floor(r() * maxMicros));
  return `${m / MICRO}.${(m % MICRO).toString().padStart(6, '0')}`;
}

function randomCase(r: () => number): { model: PricingModel; ref: RefModel; usage: bigint; credits: string } {
  const kinds = ['per_unit', 'package', 'graduated', 'volume'] as const;
  const kind = kinds[Math.floor(r() * kinds.length)]!;
  const base = r() < 0.5 ? randomPrice(r, 100_000_000) : '0';
  const included = r() < 0.4 ? BigInt(Math.floor(r() * 50_000)) : 0n;
  const cap = r() < 0.2 ? BigInt(Math.floor(r() * 2_000_000)) : null;
  const minimum = r() < 0.3 ? randomPrice(r, 200_000_000) : '0';
  const model: PricingModel = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0' } };
  const ref: RefModel = { kind, base: micros(base), included, cap, minimum: micros(minimum) };
  if (base !== '0') model.baseFee = base;
  if (included) model.includedUnits = included.toString();
  if (cap !== null) model.maxBillableUnits = cap.toString();
  if (minimum !== '0') model.minimumCharge = minimum;

  const edges: bigint[] = [];
  if (kind === 'per_unit') {
    const p = randomPrice(r, 50_000);
    model.usage = { type: 'per_unit', unitPrice: p };
    ref.unit = micros(p);
  } else if (kind === 'package') {
    const size = BigInt(1 + Math.floor(r() * 5000));
    const p = randomPrice(r, 20_000_000);
    const round = r() < 0.5 ? 'up' : 'down';
    model.usage = { type: 'package', packageSize: size.toString(), packagePrice: p, round };
    Object.assign(ref, { pkgSize: size, pkgPrice: micros(p), round });
    edges.push(size, size * 3n);
  } else {
    const n = 1 + Math.floor(r() * 4);
    const tiers: { upTo: string | 'inf'; unitPrice: string; flatFee?: string }[] = [];
    const refTiers: RefTier[] = [];
    let bound = 0n;
    for (let i = 0; i < n; i++) {
      const last = i === n - 1;
      if (!last) bound += BigInt(1 + Math.floor(r() * 300_000));
      const unit = randomPrice(r, 20_000);
      const flat = r() < 0.3 ? randomPrice(r, 50_000_000) : '0';
      tiers.push({ upTo: last ? 'inf' : bound.toString(), unitPrice: unit, ...(flat !== '0' ? { flatFee: flat } : {}) });
      refTiers.push({ upTo: last ? null : bound, unit: micros(unit), flat: micros(flat) });
      if (!last) edges.push(bound);
    }
    model.usage = { type: kind, tiers };
    ref.tiers = refTiers;
  }

  // Bias usage toward the interesting places: tier/package edges (±1), allowance and cap edges, zero.
  const hot = [...edges, included, ...(cap !== null ? [cap] : [])].map((e) => e + included);
  let usage: bigint;
  const pick = r();
  if (pick < 0.1) usage = 0n;
  else if (pick < 0.55 && hot.length) usage = hot[Math.floor(r() * hot.length)]! + BigInt(Math.floor(r() * 3) - 1);
  else usage = BigInt(Math.floor(r() * 3_000_000));
  if (usage < 0n) usage = 0n;
  const credits = r() < 0.3 ? randomPrice(r, 300_000_000) : '0';
  return { model, ref, usage, credits };
}

describe('engine vs independent reference (randomized, seeded)', () => {
  it('agrees on every line and total for 3,000 random plans', () => {
    const r = mulberry32(20261129);
    for (let i = 0; i < 3000; i++) {
      const { model, ref, usage, credits } = randomCase(r);
      // Credits are applied in whole minor units, rounded down.
      const creditCents = micros(credits) / 10_000n;
      const want = reference(ref, usage, creditCents);
      const got = calculateInvoice(model, { usage: usage.toString(), credits });
      const ctx = JSON.stringify({ i, model, usage: usage.toString(), credits });
      expect(got.lines.map((l) => BigInt(l.amountMinor)), ctx).toEqual(want.lines);
      expect(got.total, ctx).toBe(fmtCents(want.total));
    }
  });
});

describe('exact tier edges (hand-computed)', () => {
  const tiers: PricingModel = {
    currency: 'usd',
    usage: { type: 'graduated', tiers: [{ upTo: 1000, unitPrice: '0.01' }, { upTo: 10000, unitPrice: '0.005' }, { upTo: 'inf', unitPrice: '0.001' }] },
  };
  it.each([
    [999, '9.99'],
    [1000, '10.00'], // last unit of tier 1
    [1001, '10.01'], // 10.00 + 0.005 rounds up per line
    [10000, '55.00'], // 10 + 9000 × 0.005
    [10001, '55.00'], // + 0.001 rounds to 0.00 on its own line
    [10005, '55.01'], // + 0.005
  ])('graduated usage %i → %s', (usage, total) => {
    expect(calculateInvoice(tiers, { usage }).total).toBe(total);
  });
  it('volume tier switches exactly after the bound', () => {
    const v: PricingModel = { ...tiers, usage: { ...tiers.usage, type: 'volume' } as PricingModel['usage'] };
    expect(calculateInvoice(v, { usage: 1000 }).total).toBe('10.00');
    expect(calculateInvoice(v, { usage: 1001 }).total).toBe('5.01'); // 1001 × 0.005 = 5.005
    expect(calculateInvoice(v, { usage: 10001 }).total).toBe('10.00'); // 10001 × 0.001 = 10.001
  });
});

describe('rounding semantics that differ from "round the total once"', () => {
  it('rounds each line separately: two half-cent tier lines bill 0.02 for an exact 0.01', () => {
    const inv = calculateInvoice(
      { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 1, unitPrice: '0.005' }, { upTo: 'inf', unitPrice: '0.005' }] } },
      { usage: 2 },
    );
    expect(inv.lines.map((l) => [l.exactAmount, l.amount])).toEqual([['0.005', '0.01'], ['0.005', '0.01']]);
    expect(inv.total).toBe('0.02');
    // The unrounded amounts stay on every line, so the discrepancy is always traceable.
    expect(inv.lines.reduce((a, l) => a.plus(l.exactAmount), new Decimal(0)).toFixed()).toBe('0.01');
  });
  it('sums fractional usage exactly before pricing', () => {
    const inv = calculateInvoice({ currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.0125' } }, { usage: '3.6' });
    expect(inv.lines[0]!.exactAmount).toBe('0.045');
    expect(inv.total).toBe('0.05');
    expect(calculateInvoice({ currency: 'usd', rounding: 'half_even', usage: { type: 'per_unit', unitPrice: '0.0125' } }, { usage: '3.6' }).total).toBe('0.04');
  });
  it('keeps currency precision for 0- and 3-decimal currencies', () => {
    expect(calculateInvoice({ currency: 'jpy', minorUnitDigits: 0, usage: { type: 'per_unit', unitPrice: '0.5' } }, { usage: 3 }).total).toBe('2');
    expect(calculateInvoice({ currency: 'kwd', minorUnitDigits: 3, usage: { type: 'per_unit', unitPrice: '0.0125' } }, { usage: 3 }).total).toBe('0.038');
  });
});

describe('extreme values', () => {
  it('prices very large usage exactly', () => {
    const inv = calculateInvoice({ currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.000001' } }, { usage: '123456789012345' });
    expect(inv.total).toBe('123456789.01');
    expect(inv.totalMinor).toBe(12345678901);
  });
  it('fails loudly instead of losing cents beyond the exactly representable range', () => {
    expect(() => calculateInvoice({ currency: 'usd', usage: { type: 'per_unit', unitPrice: '1.01' } }, { usage: '99999999999999999' })).toThrow(PricingError);
    expect(() => calculateInvoice({ currency: 'usd', usage: { type: 'per_unit', unitPrice: '1.01' } }, { usage: '99999999999999999' })).toThrow(/exceeds the exactly representable range/);
  });
  it('treats zero usage as zero charges, not as missing', () => {
    const inv = calculateInvoice({ currency: 'usd', baseFee: '5', usage: { type: 'graduated', tiers: [{ upTo: 10, flatFee: '3' }, { upTo: 'inf', unitPrice: '1' }] } }, { usage: 0 });
    expect(inv.total).toBe('5.00');
    expect(inv.lines.map((l) => l.kind)).toEqual(['base_fee']);
  });
});
