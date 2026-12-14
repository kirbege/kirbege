/**
 * The oracle's pricing: per-unit, graduated (tiered) and volume prices and prepaid credits, in exact rationals.
 * Deliberately self-contained: it imports nothing from @kirbege/* (test/independence.test.ts checks this).
 *
 * Rounding: each priced line is rounded once, half up, to minor units. That is how the simulated provider writes its
 * invoice lines too.
 */
import type { PriceSpec } from '../contract.js';
import { Q } from './rational.js';

const HUNDRED = Q.of(100n);

/** Exact price of `units` before rounding, in major units. */
export function priceExact(spec: PriceSpec, units: Q): Q {
  if (units.cmp(Q.zero) <= 0) return Q.zero;
  if (spec.model === 'per_unit') return units.mul(Q.parse(spec.unitPrice));
  if (spec.model === 'volume') {
    // The tier that holds the total prices all units.
    for (const t of spec.tiers) {
      if (t.upTo === null || units.cmp(Q.of(BigInt(t.upTo))) <= 0) return units.mul(Q.parse(t.unitPrice));
    }
    throw new Error('volume price without a last tier');
  }
  // Graduated: each tier prices only its own slice.
  let total = Q.zero;
  let floor = Q.zero;
  for (const t of spec.tiers) {
    const ceiling = t.upTo === null ? units : Q.of(BigInt(t.upTo)).min(units);
    if (ceiling.cmp(floor) > 0) total = total.add(ceiling.sub(floor).mul(Q.parse(t.unitPrice)));
    if (t.upTo === null || units.cmp(Q.of(BigInt(t.upTo))) <= 0) return total;
    floor = Q.of(BigInt(t.upTo));
  }
  throw new Error('graduated price without a last tier');
}

/** The price of `units`, rounded half up to minor units (cents). */
export function priceMinor(spec: PriceSpec, units: Q): bigint {
  return priceExact(spec, units).mul(HUNDRED).roundHalfUp();
}

/** Credit used by an invoice: the balance, at most the charges it can cover. Never a negative total. */
export function creditAppliedMinor(balanceMajor: string | undefined, chargesMinor: bigint): bigint {
  if (!balanceMajor) return 0n;
  const balance = Q.parse(balanceMajor).mul(HUNDRED).roundHalfUp();
  if (chargesMinor <= 0n) return 0n;
  return balance < chargesMinor ? balance : chargesMinor;
}
