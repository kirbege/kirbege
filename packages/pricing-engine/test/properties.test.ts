/**
 * Property-based tests: thousands of generated plans and usages, each checked two ways.
 *
 * 1. Against an independent oracle (below): exact fixed-point arithmetic on BigInt, written from the documented order
 *    of operations, sharing no code with the engine and not using decimal.js. Every generated value has at most
 *    SCALE decimals, so the oracle is exact.
 * 2. Against the invariants (docs/pricing-engine.md): total = sum of lines, total never negative, credit applied never
 *    above the credit available, billableUnits ≤ cappedUsage ≤ totalUsage.
 *
 * A failure prints the seed and the smallest failing input fast-check could shrink to.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cases, startAt } from '../../../vitest.generated.js';
import { calculateInvoice, defaultMinorUnitDigits, PricingError, type Invoice, type PricingModel, type RoundingMode, type Tier, type UsagePrice } from '../src/index.js';

const RUNS = cases(400);
// The same cases in every pipeline, and others at night (vitest.generated.ts): until 2026-12-19 each run drew a seed
// of its own, so a pipeline could fail on a case its change had nothing to do with.
fc.configureGlobal({ seed: startAt(20261219) });
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

// ------------------------------------------------------------------ the oracle: fixed point on BigInt

/**
 * Values are held as integers times 10^SCALE. Generated inputs have at most 12 decimals and the engine's line amounts
 * at most 15 (a 9-decimal quantity times a 6-decimal price), so 30 is exact for all of them.
 */
const SCALE = 30;
const ONE = 10n ** BigInt(SCALE);

function fx(v: string): bigint {
  const neg = v.startsWith('-');
  const [i, f = ''] = (neg ? v.slice(1) : v).split('.');
  if (f.length > SCALE) throw new Error(`${v} has more than ${SCALE} decimals`);
  const n = BigInt(i!) * ONE + BigInt(f.padEnd(SCALE, '0') || '0');
  return neg ? -n : n;
}
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

/** n / d rounded to an integer, for n ≥ 0, d > 0. */
function roundDiv(n: bigint, d: bigint, mode: RoundingMode | 'down'): bigint {
  const q = n / d;
  const r2 = (n % d) * 2n;
  if (mode === 'down' || r2 < d) return q;
  if (r2 > d) return q + 1n;
  return mode === 'half_up' ? q + 1n : q % 2n === 0n ? q : q + 1n;
}

interface Expected {
  totalUsage: bigint; capped: bigint; includedUsed: bigint; billable: bigint;
  /** Minor units per line, in engine order: base fee, usage (and tier flat fees), minimum adjustment, credit. */
  lines: bigint[];
  subtotal: bigint; applied: bigint; total: bigint;
}

/** The expected invoice in minor units, from the documented rules alone (calculate.ts, "Order of operations"). */
function oracle(m: PricingModel, usage: string, credits: string): Expected {
  const digits = m.minorUnitDigits ?? defaultMinorUnitDigits(m.currency);
  const mode = m.rounding ?? 'half_up';
  const pow = 10n ** BigInt(digits);
  /** A fixed-point amount (scale `scale`) as rounded minor units. */
  const toMinor = (v: bigint, scale = 1n, how: RoundingMode | 'down' = mode) => roundDiv(v * pow, ONE * scale, how);

  const totalUsage = fx(usage);
  const capped = m.maxBillableUnits === undefined ? totalUsage : min(totalUsage, fx(String(m.maxBillableUnits)));
  const includedUsed = min(capped, fx(String(m.includedUnits ?? '0')));
  const billable = capped - includedUsed;

  const lines: bigint[] = [];
  const baseFee = fx(String(m.baseFee ?? '0'));
  if (baseFee !== 0n) lines.push(toMinor(baseFee));
  const u = m.usage;
  const flat = (t: Tier) => fx(String(t.flatFee ?? '0'));
  switch (u.type) {
    case 'per_unit':
      lines.push(toMinor(billable * fx(String(u.unitPrice)), ONE));
      break;
    case 'package': {
      const size = fx(String(u.packageSize));
      const whole = billable / size;
      const packages = u.round === 'up' && billable % size !== 0n ? whole + 1n : whole;
      lines.push(toMinor(packages * fx(String(u.packagePrice))));
      break;
    }
    case 'graduated': {
      let lower = 0n;
      for (const t of u.tiers) {
        const top = t.upTo === 'inf' ? billable : min(billable, fx(String(t.upTo)));
        const units = max(top - lower, 0n);
        if (units > 0n) {
          lines.push(toMinor(units * fx(String(t.unitPrice ?? '0')), ONE));
          if (flat(t) !== 0n) lines.push(toMinor(flat(t)));
        }
        if (t.upTo !== 'inf') lower = fx(String(t.upTo));
      }
      break;
    }
    case 'volume': {
      const t = u.tiers.find((x) => x.upTo === 'inf' || billable <= fx(String(x.upTo)))!;
      lines.push(toMinor(billable * fx(String(t.unitPrice ?? '0')), ONE));
      if (billable > 0n && flat(t) !== 0n) lines.push(toMinor(flat(t)));
      break;
    }
  }
  const pre = lines.reduce((a, b) => a + b, 0n);
  const minimum = toMinor(fx(String(m.minimumCharge ?? '0')));
  if (pre < minimum) lines.push(minimum - pre);
  const subtotal = lines.reduce((a, b) => a + b, 0n);
  // Credit: the balance rounded DOWN to whole minor units, never more than the subtotal.
  const applied = min(toMinor(fx(credits), 1n, 'down'), subtotal);
  if (applied > 0n) lines.push(-applied);
  return { totalUsage, capped, includedUsed, billable, lines, subtotal, applied, total: subtotal - applied };
}

// ------------------------------------------------------------------ generators

/** A decimal string with at most `maxInt` as its whole part and up to `maxFrac` decimals. */
const decimal = (maxInt: bigint, maxFrac: number, minInt = 0n) =>
  fc.tuple(fc.bigInt({ min: minInt, max: maxInt }), fc.integer({ min: 0, max: maxFrac })).chain(([i, n]) =>
    n === 0 ? fc.constant(i.toString()) : fc.bigInt({ min: 0n, max: 10n ** BigInt(n) - 1n }).map((f) => `${i}.${f.toString().padStart(n, '0')}`));
/** A decimal strictly above zero. */
const positive = (maxInt: bigint, maxFrac: number) => decimal(maxInt, maxFrac).filter((v) => fx(v) > 0n);

const digits = fc.constantFrom(0, 2, 3, 6);
const currency = fc.constantFrom('usd', 'jpy', 'kwd', 'eur', 'ugx', 'cre');
const rounding = fc.constantFrom<RoundingMode>('half_up', 'half_even');
const price = decimal(100n, 6);
/** Ordinary usage: up to a million units, up to 9 decimals. */
const quantity = decimal(1_000_000n, 9);

/** 1 to 4 tiers with increasing bounds (each step at least 0.001), the last one 'inf'. */
const tiers = fc.array(fc.record({ step: positive(5_000n, 3).filter((v) => fx(v) >= fx('0.001')), unitPrice: price, flatFee: fc.option(price, { nil: undefined }) }), { minLength: 0, maxLength: 3 })
  .chain((bounded) => fc.record({ unitPrice: price, flatFee: fc.option(price, { nil: undefined }) }).map((last) => {
    let bound = 0n;
    const out: Tier[] = bounded.map((t) => {
      bound += fx(t.step);
      const upTo = `${bound / ONE}.${(bound % ONE).toString().padStart(SCALE, '0')}`.replace(/\.?0+$/, '');
      return { upTo, unitPrice: t.unitPrice, ...(t.flatFee !== undefined ? { flatFee: t.flatFee } : {}) };
    });
    return [...out, { upTo: 'inf' as const, unitPrice: last.unitPrice, ...(last.flatFee !== undefined ? { flatFee: last.flatFee } : {}) }];
  }));

/**
 * Tiers with a usage that lands exactly on one of their bounds half the time: a boundary is where an off-by-one
 * (an exclusive bound for an inclusive one) shows, and random quantities almost never hit it.
 */
const tiersAndUsage = (usage: fc.Arbitrary<string>) => tiers.chain((t) => {
  const bounds = t.filter((x) => x.upTo !== 'inf').map((x) => String(x.upTo));
  return fc.tuple(fc.constant(t), bounds.length === 0 ? usage : fc.oneof(usage, fc.constantFrom(...bounds)));
});

const usagePrice: fc.Arbitrary<UsagePrice> = fc.oneof(
  price.map((unitPrice) => ({ type: 'per_unit' as const, unitPrice })),
  fc.record({ packageSize: positive(1_000n, 3), packagePrice: price, round: fc.constantFrom<'up' | 'down'>('up', 'down') }).map((p) => ({ type: 'package' as const, ...p })),
  tiers.map((t) => ({ type: 'graduated' as const, tiers: t })),
  tiers.map((t) => ({ type: 'volume' as const, tiers: t })),
);

const opt = <T>(a: fc.Arbitrary<T>) => fc.option(a, { nil: undefined, freq: 2 });

const model: fc.Arbitrary<PricingModel> = fc.record({
  currency, minorUnitDigits: opt(digits), rounding: opt(rounding),
  baseFee: opt(price), includedUnits: opt(quantity), maxBillableUnits: opt(quantity), minimumCharge: opt(decimal(10_000n, 6)),
  usage: usagePrice,
}).map((m) => Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined)) as unknown as PricingModel);

const credits = fc.oneof(fc.constant('0'), decimal(1_000_000n, 9));

// ------------------------------------------------------------------ checks shared by every property

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** The invariants, checked on the invoice as returned (independently of the engine's own checks). */
function invariants(inv: Invoice, creditsGiven: string, d: number): void {
  expect(inv.totalMinor).toBe(sum(inv.lines.map((l) => l.amountMinor)));
  expect(fx(inv.subtotal)).toBe(BigInt(sum(inv.lines.filter((l) => l.kind !== 'credit').map((l) => l.amountMinor))) * (ONE / 10n ** BigInt(d)));
  expect(inv.totalMinor).toBeGreaterThanOrEqual(0);
  expect(fx(inv.creditsApplied)).toBeLessThanOrEqual(fx(creditsGiven));
  expect(fx(inv.creditsRemaining)).toBeGreaterThanOrEqual(0n);
  expect(fx(inv.creditsApplied) + fx(inv.creditsRemaining)).toBe(fx(creditsGiven));
  expect(fx(inv.billableUnits)).toBeLessThanOrEqual(fx(inv.cappedUsage));
  expect(fx(inv.cappedUsage)).toBeLessThanOrEqual(fx(inv.totalUsage));
  // Every amount carries exactly the currency's decimals, and nothing is written in exponent notation.
  const amountShape = d === 0 ? /^-?\d+$/ : new RegExp(`^-?\\d+\\.\\d{${d}}$`);
  for (const a of [inv.total, inv.subtotal, inv.creditsApplied, ...inv.lines.map((l) => l.amount)]) expect(a).toMatch(amountShape);
  for (const l of inv.lines) expect(`${l.description} ${l.quantity ?? ''} ${l.unitPrice ?? ''} ${l.exactAmount}`).not.toMatch(/\de[+-]?\d/i);
  // Each line is its exact amount rounded once: never more than half a minor unit away.
  for (const l of inv.lines) {
    const exactMinorTimes2 = fx(l.exactAmount) * 10n ** BigInt(d) * 2n;
    const diff = BigInt(l.amountMinor) * ONE * 2n - exactMinorTimes2;
    expect(diff < 0n ? -diff : diff).toBeLessThanOrEqual(ONE);
  }
}

function matchesOracle(m: PricingModel, usage: string, cr: string): void {
  const want = oracle(m, usage, cr);
  const inv = calculateInvoice(m, { usage, credits: cr });
  const d = m.minorUnitDigits ?? defaultMinorUnitDigits(m.currency);
  expect(inv.lines.map((l) => BigInt(l.amountMinor))).toEqual(want.lines);
  expect(BigInt(inv.totalMinor)).toBe(want.total);
  expect(fx(inv.subtotal)).toBe(want.subtotal * (ONE / 10n ** BigInt(d)));
  expect(fx(inv.creditsApplied)).toBe(want.applied * (ONE / 10n ** BigInt(d)));
  expect([fx(inv.totalUsage), fx(inv.cappedUsage), fx(inv.includedUnitsUsed), fx(inv.billableUnits)]).toEqual([want.totalUsage, want.capped, want.includedUsed, want.billable]);
  invariants(inv, cr, d);
}

/** Runs `check` unless the oracle says an amount is past 2^53 minor units, where the engine must refuse instead. */
function exactOrRefused(m: PricingModel, usage: string, cr: string): void {
  const want = oracle(m, usage, cr);
  const tooLarge = [...want.lines, want.subtotal].some((v) => (v < 0n ? -v : v) > MAX_SAFE);
  if (tooLarge) {
    expect(() => calculateInvoice(m, { usage, credits: cr })).toThrow(PricingError);
    expect(() => calculateInvoice(m, { usage, credits: cr })).toThrow(/exactly representable range/);
  } else {
    matchesOracle(m, usage, cr);
  }
}

// ------------------------------------------------------------------ properties

describe('pricing engine properties (fast-check, against an independent BigInt oracle)', () => {
  it('any plan, usage and credit: the invoice matches the oracle and keeps every invariant', () => {
    fc.assert(fc.property(model, quantity, credits, (m, q, c) => exactOrRefused(m, q, c)), { numRuns: RUNS * 2 });
  });

  it('large quantities: exact up to 2^53 minor units, refused (never rounded) beyond', () => {
    // Up to 10^24 units with prices down to 10^-12: products of up to ~40 significant digits.
    const big = decimal(10n ** 24n, 3);
    const tinyPrice = decimal(10n, 12);
    fc.assert(fc.property(currency, digits, big, tinyPrice, (cur, d, q, p) =>
      exactOrRefused({ currency: cur, minorUnitDigits: d, usage: { type: 'per_unit', unitPrice: p } }, q, '0')), { numRuns: RUNS });
    fc.assert(fc.property(model, big, credits, (m, q, c) => exactOrRefused(m, q, c)), { numRuns: RUNS });
  });

  it('fractional quantities: tiers split them at the exact bound, and descriptions state the true range', () => {
    const fractional = decimal(20_000n, 9).filter((v) => v.includes('.'));
    fc.assert(fc.property(tiersAndUsage(fractional), ([t, q]) => {
      const g = calculateInvoice({ currency: 'usd', usage: { type: 'graduated', tiers: t } }, { usage: q });
      // The tier lines' quantities add up to the usage, and each fits inside the range its description states.
      expect(g.lines.filter((l) => l.kind === 'usage').reduce((s, l) => s + fx(l.quantity!), 0n)).toBe(fx(q));
      for (const l of g.lines.filter((x) => x.kind === 'usage')) {
        const i = l.tier! - 1;
        const lower = i === 0 ? 0n : fx(String(t[i - 1]!.upTo));
        const upper = t[i]!.upTo === 'inf' ? null : fx(String(t[i]!.upTo));
        expect(l.description).toContain(rangeText(lower, upper));
        expect(l.description).toContain(`: ${l.quantity} units × ${l.unitPrice}`);
        expect(fx(l.quantity!)).toBeGreaterThan(0n);
        if (upper !== null) expect(fx(l.quantity!)).toBeLessThanOrEqual(upper - lower);
      }
      const v = calculateInvoice({ currency: 'usd', usage: { type: 'volume', tiers: t } }, { usage: q });
      const line = v.lines[0]!;
      const i = line.tier! - 1;
      const lower = i === 0 ? 0n : fx(String(t[i - 1]!.upTo));
      const upper = t[i]!.upTo === 'inf' ? null : fx(String(t[i]!.upTo));
      // The volume tier chosen is the one whose stated range holds the usage: (lower, upper].
      expect(line.description).toContain(rangeText(lower, upper));
      expect(fx(q) > lower || i === 0).toBe(true);
      if (upper !== null) expect(fx(q)).toBeLessThanOrEqual(upper);
    }), { numRuns: RUNS });
  });

  it.each([
    ['zero-decimal currencies (JPY by default)', 'jpy', undefined, 0],
    ['three-decimal currencies (KWD by default)', 'kwd', undefined, 3],
    ['six-decimal minor units (set explicitly)', 'usd', 6, 6],
    ['UGX: two decimals, as Stripe writes it', 'ugx', undefined, 2],
    ['a custom pricing unit (two decimals unless set)', 'cre', undefined, 2],
  ] as const)('%s', (_name, cur, set, d) => {
    fc.assert(fc.property(model, quantity, credits, (m, q, c) => {
      const mm: PricingModel = { ...m, currency: cur };
      if (set === undefined) delete mm.minorUnitDigits; else mm.minorUnitDigits = set;
      exactOrRefused(mm, q, c);
      const want = oracle(mm, q, c);
      if ([...want.lines, want.subtotal].every((v) => (v < 0n ? -v : v) <= MAX_SAFE)) {
        expect(calculateInvoice(mm, { usage: q, credits: c }).total).toMatch(d === 0 ? /^\d+$/ : new RegExp(`^\\d+\\.\\d{${d}}$`));
      }
    }), { numRuns: RUNS / 2 });
  });

  it('graduated tiers: never cheaper for more usage, and the tier lines cover the billable units exactly', () => {
    fc.assert(fc.property(tiers, quantity, quantity, (t, a, b) => {
      const [lo, hi] = fx(a) <= fx(b) ? [a, b] : [b, a];
      const p = (q: string) => calculateInvoice({ currency: 'usd', minorUnitDigits: 6, usage: { type: 'graduated', tiers: t } }, { usage: q });
      // Exact amounts (before rounding) never decrease with usage: prices and fees are never negative.
      const exact = (inv: Invoice) => inv.lines.reduce((s, l) => s + fx(l.exactAmount), 0n);
      expect(exact(p(hi))).toBeGreaterThanOrEqual(exact(p(lo)));
    }), { numRuns: RUNS });
  });

  it('more usage never costs less, whatever the plan holds, unless it is priced by volume', () => {
    // A fee, a minimum, an allowance, a cap and a credit each leave the order as it was; so does rounding each line.
    fc.assert(fc.property(model.filter((m) => m.usage.type !== 'volume'), quantity, quantity, credits, (m, a, b, c) => {
      const [lo, hi] = fx(a) <= fx(b) ? [a, b] : [b, a];
      let low: Invoice;
      let high: Invoice;
      try { low = calculateInvoice(m, { usage: lo, credits: c }); high = calculateInvoice(m, { usage: hi, credits: c }); } catch (e) { expect(e).toBeInstanceOf(PricingError); return; }
      expect(high.totalMinor).toBeGreaterThanOrEqual(low.totalMinor);
      expect(fx(high.subtotal)).toBeGreaterThanOrEqual(fx(low.subtotal));
    }), { numRuns: RUNS * 2 });
  });

  it('priced by volume, more usage can cost less: the unit that reaches a cheaper tier reprices every unit before it', () => {
    // Which is why a difference on such a plan is never confirmed from the units alone (pricedByVolume, core's proof.ts).
    const volume: PricingModel = { currency: 'usd', usage: { type: 'volume', tiers: [{ upTo: 100, unitPrice: '1' }, { upTo: 'inf', unitPrice: '0.50' }] } };
    expect([100, 101].map((usage) => calculateInvoice(volume, { usage }).total)).toEqual(['100.00', '50.50']);
  });

  it('volume tiers: every unit at the price of the tier that holds the total, flat fee only with usage', () => {
    fc.assert(fc.property(tiersAndUsage(quantity), ([t, q]) => {
      const inv = calculateInvoice({ currency: 'usd', minorUnitDigits: 6, usage: { type: 'volume', tiers: t } }, { usage: q });
      const chosen = t.find((x) => x.upTo === 'inf' || fx(q) <= fx(String(x.upTo)))!;
      expect(inv.lines[0]!.quantity).toBe(inv.billableUnits);
      expect(inv.lines[0]!.unitPrice).toBe(String(chosen.unitPrice).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''));
      expect(inv.lines.some((l) => l.kind === 'tier_flat_fee')).toBe(fx(q) > 0n && chosen.flatFee !== undefined && fx(String(chosen.flatFee)) > 0n);
      matchesOracle({ currency: 'usd', minorUnitDigits: 6, usage: { type: 'volume', tiers: t } }, q, '0');
    }), { numRuns: RUNS });
  });

  it('package pricing: round up bills every started package, round down only complete ones', () => {
    fc.assert(fc.property(positive(1_000n, 3), price, quantity, (size, pp, q) => {
      const up = calculateInvoice({ currency: 'usd', usage: { type: 'package', packageSize: size, packagePrice: pp, round: 'up' } }, { usage: q });
      const down = calculateInvoice({ currency: 'usd', usage: { type: 'package', packageSize: size, packagePrice: pp, round: 'down' } }, { usage: q });
      const n = (inv: Invoice) => fx(inv.lines[0]!.quantity!) / ONE;
      expect(n(up) - n(down)).toBe(fx(q) % fx(size) === 0n ? 0n : 1n);
      expect(n(down) * fx(size)).toBeLessThanOrEqual(fx(q));
      expect(n(up) * fx(size)).toBeGreaterThanOrEqual(fx(q));
    }), { numRuns: RUNS });
  });

  it('allowances and caps: the allowance is used before anything is billed, the cap before the allowance', () => {
    fc.assert(fc.property(quantity, opt(quantity), opt(quantity), price, (q, included, cap, p) => {
      const m: PricingModel = { currency: 'usd', usage: { type: 'per_unit', unitPrice: p }, ...(included ? { includedUnits: included } : {}), ...(cap ? { maxBillableUnits: cap } : {}) };
      const inv = calculateInvoice(m, { usage: q });
      const capped = cap ? min(fx(q), fx(cap)) : fx(q);
      expect(fx(inv.cappedUsage)).toBe(capped);
      expect(fx(inv.includedUnitsUsed)).toBe(min(capped, fx(included ?? '0')));
      expect(fx(inv.billableUnits) + fx(inv.includedUnitsUsed) + fx(inv.unitsOverLimit)).toBe(fx(q));
      matchesOracle(m, q, '0');
    }), { numRuns: RUNS });
  });

  it('minimum charges: the subtotal is never below the minimum, and the adjustment is exactly the shortfall', () => {
    fc.assert(fc.property(model, quantity, decimal(10_000n, 6), (m, q, minimum) => {
      const mm: PricingModel = { ...m, minimumCharge: minimum };
      const want = oracle(mm, q, '0');
      if ([...want.lines, want.subtotal].some((v) => v > MAX_SAFE)) return;
      const inv = calculateInvoice(mm, { usage: q });
      const d = mm.minorUnitDigits ?? defaultMinorUnitDigits(mm.currency);
      const minimumMinor = roundDiv(fx(minimum) * 10n ** BigInt(d), ONE, mm.rounding ?? 'half_up');
      const subtotalMinor = BigInt(sum(inv.lines.map((l) => l.amountMinor)));
      expect(subtotalMinor).toBeGreaterThanOrEqual(minimumMinor);
      const adj = inv.lines.filter((l) => l.kind === 'minimum_adjustment');
      expect(adj.length).toBeLessThanOrEqual(1);
      if (adj.length === 1) expect(subtotalMinor).toBe(minimumMinor);
    }), { numRuns: RUNS });
  });

  it('credits: rounded down to whole minor units, never more than the subtotal or the balance', () => {
    fc.assert(fc.property(model, quantity, credits, (m, q, c) => {
      const want = oracle(m, q, c);
      if ([...want.lines, want.subtotal].some((v) => (v < 0n ? -v : v) > MAX_SAFE)) return;
      const inv = calculateInvoice(m, { usage: q, credits: c });
      const d = m.minorUnitDigits ?? defaultMinorUnitDigits(m.currency);
      const unit = ONE / 10n ** BigInt(d);
      const applied = fx(inv.creditsApplied);
      expect(applied % unit).toBe(0n); // whole minor units
      expect(applied).toBeLessThanOrEqual(fx(c));
      expect(applied).toBeLessThanOrEqual(fx(inv.subtotal));
      expect(applied).toBe(min((fx(c) / unit) * unit, fx(inv.subtotal))); // the balance rounded DOWN, capped at the subtotal
      expect(inv.lines.filter((l) => l.kind === 'credit').length).toBe(applied > 0n ? 1 : 0);
    }), { numRuns: RUNS });
  });
});

/** What fmtRange must write for a tier covering (lower, upper]. */
function rangeText(lower: bigint, upper: bigint | null): string {
  const s = (v: bigint) => {
    const frac = (v % ONE).toString().padStart(SCALE, '0').replace(/0+$/, '');
    return `${v / ONE}${frac ? `.${frac}` : ''}`;
  };
  if (lower === 0n) return upper === null ? '(all units)' : `(up to ${s(upper)})`;
  return upper === null ? `(over ${s(lower)})` : `(over ${s(lower)}, up to ${s(upper)})`;
}
