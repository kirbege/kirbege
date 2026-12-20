/**
 * What every layer of the reconciliation shares: the period, the plan's pricing, number formatting, and the
 * findings, warnings and notes collected so far. Each layer is a function of this context and the layers
 * before it, so it can be read and changed on its own.
 */
import { Decimal } from '../decimal.js';
import { calculateInvoice, defaultMinorUnitDigits, type PricingModel } from '@kirbege/pricing-engine';
import { ConfigError } from '../config.js';
import { parseTimestamp } from '../meter.js';
import { addMinor } from '../minor.js';
import type { Fact, Proof } from '../proof.js';
import type { AppUsageRecord, AssuranceInput, Confidence, Discrepancy, DiscrepancyCategory, Evidence, NormalizedInvoice } from '../assurance.js';
import type { OpenState } from './repeats.js';

export const D = Decimal;

/** Ledger columns that hold a customer's display name, first match wins. */
export const LEDGER_NAME_COLUMNS = ['name', 'customer_name', 'account_name'] as const;

/** A finding before it is priced and given an ID. */
export interface Draft {
  category: DiscrepancyCategory;
  /** What produced it, e.g. never_sent, shared_identifier, dropped:rejected:too_old. Findings with one cause form a group. */
  cause: string;
  /** Never "confirmed": a layer says what stands behind a finding (`proof`), and proof.ts alone decides (engine/certify.ts). */
  confidence: Exclude<Confidence, 'confirmed'>;
  /** What stands behind it: an event and a count, two totals, an invoice line against the plan. Taken away where that turns out not to show it. */
  proof?: Proof;
  /** Facts that this finding's own evidence shows, whatever is known of the customer otherwise. */
  shows?: Fact[];
  customer: string;
  key: string;
  title: string;
  expected: string;
  actual: string;
  measure: Discrepancy['measure'];
  units?: Decimal;
  /** Set for amount discrepancies; usage discrepancies are priced by the waterfall. */
  amountMinor?: number | null;
  method?: string;
  /** When the usage it is about happened, for a finding on single events (null: the record has no time). */
  times?: (number | null)[];
  evidence: Evidence[];
  /** It is about the price on an invoice that is not final yet (a draft, or pending): nobody has been charged, and the
   *  price can be corrected. How a sentence says which. */
  stillDraft?: OpenState;
}

/** Whether something stands behind this finding. (What is to investigate is claimed by nobody, whatever stood behind it.) */
export const proven = (d: Draft) => d.proof !== undefined && d.confidence !== 'investigate';

/** What a finding in units rests on: too little counted or billed, or too much. */
export const usageProof = (units: Decimal): Proof => (units.isNegative() ? 'usage_over' : 'usage_under');

/** A finding starts as potential, with its proof where it has one. */
export const claim = (proof: Proof | null): Pick<Draft, 'confidence' | 'proof'> => (proof === null ? { confidence: 'potential' } : { confidence: 'potential', proof });

/** Nothing stands behind it any more. */
export function unproven(d: Draft): void { delete d.proof; }

/** A difference with an amount to claim after all, and nothing that proves it. */
export function claimable(d: Draft): void { d.confidence = 'potential'; delete d.proof; }

/** Something stands behind it now, whatever was made of it before. */
export function stands(d: Draft): void { d.confidence = 'potential'; d.proof = usageProof(d.units!); }

/** On an event the provider answered with an error, while nothing has settled whether it was taken (events.ts). */
export const ANSWER_UNSETTLED = 'potential, not confirmed: an error of this kind can come after the event was taken, and a later refusal may only say that the identifier is already held. The provider\'s count, or the invoice, settles it';

/** Appends to the list under a key. (Copying the list on every add is quadratic for a customer with many events.) */
export function pushTo<K, V>(m: Map<K, V[]>, key: K, value: V): void {
  const list = m.get(key);
  if (list) list.push(value); else m.set(key, [value]);
}

/** What a difference in a total says about events whose units would each move it. */
export interface Shown {
  /** Their units are in the difference: what they say happened. */
  covered: Draft[];
  /** The difference holds none of their units. */
  refuted: Draft[];
  /** The difference holds some of the units: which of these it is about cannot be told. */
  part: Draft[];
}

/**
 * Reads a difference between two totals against the events that may be behind it. Usage and what takes usage back (a
 * refund, a correction: a negative quantity) move a total opposite ways, so each is judged by its size, in its own
 * direction. `room` is the difference once everything else known is taken out, with the sign the events' units have.
 */
export function shownBy(room: Decimal, ds: Draft[], tol: Decimal): Shown {
  const total = (of: Draft[]) => of.reduce((s, d) => s.plus(d.units!), new D(0));
  const none: Shown = { covered: [], refuted: [], part: [] };
  if (ds.length === 0) return none;
  const up = ds.filter((d) => !d.units!.isNegative());
  const down = ds.filter((d) => d.units!.isNegative());
  const [same, other] = room.isNegative() ? [down, up] : [up, down];
  const size = total(same).abs();
  // Both ways at once, and the difference is exactly what they leave together.
  if (same.length > 0 && other.length > 0 && room.abs().greaterThan(tol) && room.minus(total(ds)).abs().lessThanOrEqualTo(tol)) return { ...none, covered: ds };
  if (same.length > 0 && room.abs().greaterThanOrEqualTo(size) && !size.isZero()) return { ...none, covered: same, refuted: other };
  if (room.abs().lessThanOrEqualTo(tol) || same.length === 0) return { ...none, refuted: ds };
  if (room.abs().greaterThanOrEqualTo(size.minus(tol))) return { ...none, covered: same, refuted: other };
  return { ...none, part: ds };
}

export { ledgerTime } from '../meter.js';

export function groupByCustomer(rows: AppUsageRecord[]): Map<string, AppUsageRecord[]> {
  const m = new Map<string, AppUsageRecord[]>();
  for (const r of rows) {
    const list = m.get(r.customer);
    if (list) list.push(r); else m.set(r.customer, [r]);
  }
  return m;
}

/** A customer billed on several subscriptions (or applications), on a plan that does not price every unit the same. */
export interface Apart {
  parts: string[];
  /** What the provider counted on each, where that was read. */
  counted: Map<string, Decimal> | null;
}

/** Whether a plan charges the same for two halves of a quantity as for the whole of it (a base fee aside). */
function sameForEveryUnit(model: PricingModel): boolean {
  const u = model.usage;
  const flat = u.type === 'per_unit' || ((u.type === 'graduated' || u.type === 'volume') && u.tiers.length === 1 && new D(u.tiers[0]!.flatFee ?? 0).isZero());
  return flat && new D(model.includedUnits ?? 0).isZero() && model.maxBillableUnits === undefined && new D(model.minimumCharge ?? 0).isZero();
}

/** The subscriptions each customer is billed on in the period, for those with more than one (AssuranceInput.billedApart). */
function severalParts(input: AssuranceInput, start: number, end: number): Map<string, Apart> {
  const parts = new Map<string, Set<string>>();
  const add = (c: string, id: string) => parts.set(c, (parts.get(c) ?? new Set()).add(id));
  for (const [c, a] of Object.entries(input.billedApart ?? {})) for (const id of [...a.parts, ...Object.keys(a.counted ?? {})]) add(c, id);
  for (const inv of input.invoices ?? []) {
    for (const l of inv.lines) {
      const p = l.period ?? inv.period;
      if (l.kind === 'usage' && l.subscription && parseTimestamp(p.start)! < end && parseTimestamp(p.end)! > start) add(inv.customer, l.subscription);
    }
  }
  return new Map([...parts].filter(([, ids]) => ids.size > 1).map(([c, ids]) => {
    const counted = input.billedApart?.[c]?.counted;
    return [c, { parts: [...ids].sort(), counted: counted ? new Map([...ids].map((id) => [id, new D(counted[id] ?? 0)])) : null }];
  }));
}

export const inAnotherCurrency = (inv: Pick<NormalizedInvoice, 'id' | 'currency'>, currency: string) => `their invoice ${inv.id} is in ${inv.currency.toUpperCase()}, and the plan in ${currency.toUpperCase()}`;

/** The most decimals the calculator prices to (packages/pricing-engine). */
const MAX_DIGITS = 6;

export type EngineContext = ReturnType<typeof createContext>;

export function createContext(input: AssuranceInput) {
  const { period, aggregation } = input;
  const model = input.plan.model;
  const digits = model.minorUnitDigits ?? defaultMinorUnitDigits(model.currency);
  const currency = model.currency;
  const tol = new D(input.tolerance ?? '0');
  const start = parseTimestamp(period.start);
  const end = parseTimestamp(period.end);
  if (start === null || end === null) throw new ConfigError(`period start and end must be ISO-8601 with a timezone (got ${period.start} – ${period.end})`);
  if (end <= start) throw new ConfigError('period end must be after its start');
  const warnings: string[] = [];
  const notChecked: string[] = [];
  const drafts: Draft[] = [];
  const units = (q: string | number) => (aggregation === 'count' ? new D(1) : new D(q));
  /** A ledger row's units: with count aggregation, how many rows of the export it stands for (summed while reading). */
  const rowUnits = (r: { quantity: string; count?: number }) => (aggregation === 'count' ? new D(r.count ?? 1) : new D(r.quantity));
  const fmt = (d: Decimal) => d.toString();
  const toMajor = (minor: number | Decimal) => new D(minor).div(new D(10).pow(digits)).toFixed(digits);
  /** An amount on an invoice, in the invoice's own currency and its decimals: only one in the run's currency is written in the run's. */
  const amountOn = (inv: Pick<NormalizedInvoice, 'currency' | 'minorUnitDigits'>, minor: number) => {
    const own = inv.currency === currency ? digits : inv.minorUnitDigits ?? defaultMinorUnitDigits(inv.currency);
    return `${new D(minor).div(new D(10).pow(own)).toFixed(own)} ${inv.currency.toUpperCase()}`;
  };
  const planFor = (c: string) => input.customerPlans?.[c] ?? input.plan;
  for (const [c, p] of Object.entries(input.customerPlans ?? {})) {
    if (p.model.currency !== currency || (p.model.minorUnitDigits ?? defaultMinorUnitDigits(p.model.currency)) !== digits) {
      throw new ConfigError(`${c}'s plan "${p.name}" is in ${p.model.currency.toUpperCase()}, the default plan in ${currency.toUpperCase()}: reconcile one currency per run`);
    }
  }
  const price = (c: string, q: Decimal): number => calculateInvoice(planFor(c).model, { usage: D.max(q, 0).toString() }).totalMinor;
  /** The same price to four more decimal places: tells an amount that rounds to nothing from units that cost nothing.
   * (As many as the calculator takes: a three-decimal currency has room for three more.) */
  const finePrice = (c: string, q: Decimal): number => calculateInvoice({ ...planFor(c).model, minorUnitDigits: Math.min(digits + 4, MAX_DIGITS) }, { usage: D.max(q, 0).toString() }).totalMinor;
  const several = severalParts(input, start, end);
  /** The customers whose units cost more or less by the subscription they are counted on, or may: on a plan that is not known. */
  const apart = new Map([...several].filter(([c]) => input.priceUnknown?.[c] !== undefined || !sameForEveryUnit(planFor(c).model)));
  /** What the plan charges for these units where the customer's subscriptions counted exactly them: each on its own. Null when that is not known. */
  const byPart = (c: string, q: Decimal): number | null => {
    const counted = several.get(c)?.counted;
    if (!counted) return null;
    const all = [...counted.values()];
    return all.reduce((s, x) => s.plus(x), new D(0)).minus(q).abs().greaterThan(tol) ? null : all.reduce((s, x) => addMinor(s, price(c, x)), 0);
  };
  /** The plan's charge for a customer's units in the period, over all their subscriptions where that is known. */
  const chargeOf = (c: string, q: Decimal): number => byPart(c, q) ?? price(c, q);
  /** Customers whose events were sent under an ID the records do not have: compared with nothing (engine/events.ts). */
  const underOtherId = new Set<string>();
  return { underOtherId, apart, byPart, chargeOf, input, period, aggregation, model, digits, currency, tol, start, end, warnings, notChecked, drafts, units, rowUnits, fmt, toMajor, amountOn, planFor, price, finePrice };
}
