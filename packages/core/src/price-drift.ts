/**
 * Price drift, for any provider: does the provider's price still charge what the config's plan says?
 *
 * Both sides are priced by Kirbege's engine at the same quantities (zero, one, a fraction, every tier boundary of
 * either side and its neighbours, and far above), so equivalent shapes agree (includedUnits: 1000 against a free
 * first tier up to 1000) and any quantity where they disagree is listed. This finds configuration drift; whether a
 * provider's own invoice arithmetic matches the engine is a separate question (reconciliation answers it).
 * Used by `drift --from stripe` and `kirbege drift --from metronome|lago`.
 */
import { Decimal } from './decimal.js';
import { calculateInvoice, type PricingModel, type UsagePrice } from '@kirbege/pricing-engine';

export type FindingLevel = 'error' | 'warning' | 'note';
export interface DriftFinding { level: FindingLevel; message: string }
export interface DriftSample { quantity: string; file: string; stripe: string; match: boolean }
export interface PlanDrift {
  plan: string;
  /** The provider price (or rate, or charge) the plan was compared with. */
  price?: string;
  meter?: string;
  findings: DriftFinding[];
  /** `stripe` holds the provider's amount (named for the first provider; kept for the JSON output). */
  samples: DriftSample[];
}
export interface DriftResult { plans: PlanDrift[]; ok: boolean; provider?: string }

/** Quantities worth comparing: zero, one, a fraction, every boundary of either side and its neighbours, and far above. */
export function sampleQuantities(a: PricingModel, b: UsagePrice, bIncluded = '0'): string[] {
  // Exact decimals, kept apart by their plain text: a boundary like 0.1 + 0.2 stays 0.3, and one past 2^53 keeps its digits.
  const included = new Decimal(a.includedUnits ?? 0);
  const bounds = new Map<string, Decimal>();
  const bound = (d: Decimal) => bounds.set(d.toFixed(), d);
  bound(included);
  bound(new Decimal(bIncluded));
  const add = (u: UsagePrice, offset: Decimal) => {
    if (u.type === 'graduated' || u.type === 'volume') for (const t of u.tiers) if (t.upTo !== 'inf') bound(new Decimal(t.upTo).plus(offset));
    if (u.type === 'package') [1, 2].forEach((k) => bound(new Decimal(u.packageSize).times(k).plus(offset)));
  };
  add(a.usage, included);
  add(b, new Decimal(bIncluded));
  const q = new Map<string, Decimal>();
  const sample = (d: Decimal) => q.set(d.toFixed(), d);
  for (const n of [0, 1, 2.5]) sample(new Decimal(n));
  for (const x of bounds.values()) for (const d of [-1, 0, 1]) if (!x.plus(d).isNegative()) sample(x.plus(d));
  sample(Decimal.max(1000, ...bounds.values()).times(10));
  return [...q.values()].sort((x, y) => x.cmp(y)).map((d) => d.toFixed());
}

/** The usage charge only: the base fee is checked against its own price; minimums and caps are not part of a price. */
export function usageCharge(model: PricingModel, quantity: string): string {
  const { baseFee: _b, minimumCharge: _m, maxBillableUnits: _c, ...usage } = model;
  return calculateInvoice(usage, { usage: quantity }).subtotal;
}

/** Whether two decimal amounts are equal, exactly (as numbers, 0.1 + 0.2 and 0.3 differ, and amounts past 2^53 run together). */
export const sameAmount = (a: string, b: string) => new Decimal(a).eq(b);

/** Prices the plan and the provider's usage price at the sample quantities; adds an error when any differ. */
export function compareUsage(r: PlanDrift, plan: PricingModel, provider: { currency: string; minorUnitDigits: number; usage: UsagePrice; includedUnits?: string }): void {
  const model: PricingModel = { currency: provider.currency, minorUnitDigits: provider.minorUnitDigits, ...(plan.rounding ? { rounding: plan.rounding } : {}), ...(provider.includedUnits ? { includedUnits: provider.includedUnits } : {}), usage: provider.usage };
  for (const q of sampleQuantities(plan, provider.usage, provider.includedUnits)) {
    const a = usageCharge(plan, q);
    const b = usageCharge(model, q);
    r.samples.push({ quantity: q, file: a, stripe: b, match: sameAmount(a, b) });
  }
  const bad = r.samples.filter((s) => !s.match);
  if (bad.length) r.findings.push({ level: 'error', message: `usage charges differ at ${bad.length} of ${r.samples.length} quantities` });
}

/** Moves the decimal point `digits` places left, on the string, so no precision is lost. "1234.5",2 -> "12.345" */
export function minorToMajor(value: string, digits: number): string {
  if (digits === 0) return value;
  const neg = value.startsWith('-');
  const [int = '0', frac = ''] = (neg ? value.slice(1) : value).split('.');
  const padded = int.padStart(digits + 1, '0');
  let out = `${padded.slice(0, -digits)}.${padded.slice(-digits)}${frac}`;
  out = out.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return (neg && out !== '0' ? '-' : '') + out;
}

export function formatDrift(result: DriftResult, provider = result.provider ?? 'Stripe'): string {
  const out: string[] = [];
  const mark = { error: '✗', warning: '!', note: '·' } as const;
  for (const p of result.plans) {
    const bad = p.findings.some((f) => f.level === 'error');
    const target = p.price ? ` → ${p.price}${p.meter ? ` (meter ${p.meter})` : ''}` : '';
    out.push(`${bad ? '✗' : p.price ? '✓' : '·'} ${p.plan}${target}`);
    for (const f of p.findings) out.push(`    ${mark[f.level]} ${f.message}`);
    const diffs = p.samples.filter((s) => !s.match);
    for (const s of diffs.slice(0, 8)) out.push(`        at ${s.quantity} units: file ${s.file}, ${provider} ${s.stripe}`);
    if (diffs.length > 8) out.push(`        ... and ${diffs.length - 8} more`);
    if (p.samples.length && !diffs.length) out.push(`    usage charges match at ${p.samples.length} quantities (${p.samples[0]!.quantity} to ${p.samples.at(-1)!.quantity})`);
  }
  out.push('', result.ok ? `No drift: the ${provider} catalog matches the config.` : `Drift found: the config and ${provider} disagree. Scenarios that pass may not reflect what ${provider} charges.`);
  return `${out.join('\n')}\n`;
}
