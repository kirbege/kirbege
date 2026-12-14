/**
 * What every layer of the reconciliation shares: the period, the plan's pricing, number formatting, and the
 * findings, warnings and notes collected so far. Each layer is a function of this context and the layers
 * before it, so it can be read and changed on its own.
 */
import { Decimal } from 'decimal.js';
import { calculateInvoice, defaultMinorUnitDigits } from '@kirbege/pricing-engine';
import { ConfigError } from '../config.js';
import { parseTimestamp } from '../meter.js';
import type { AppUsageRecord, AssuranceInput, Confidence, Discrepancy, DiscrepancyCategory, Evidence } from '../assurance.js';

export const D = Decimal.clone({ precision: 50 });

/** Ledger columns that hold a customer's display name, first match wins. */
export const LEDGER_NAME_COLUMNS = ['name', 'customer_name', 'account_name'] as const;

/** A finding before it is priced and given an ID. */
export interface Draft {
  category: DiscrepancyCategory;
  /** What produced it, e.g. never_sent, shared_identifier, dropped:rejected:too_old. Findings with one cause form a group. */
  cause: string;
  confidence: Confidence;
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
  evidence: Evidence[];
}

/** Appends to the list under a key. (Copying the list on every add is quadratic for a customer with many events.) */
export function pushTo<K, V>(m: Map<K, V[]>, key: K, value: V): void {
  const list = m.get(key);
  if (list) list.push(value); else m.set(key, [value]);
}

export function ledgerTime(t: string): number | null {
  return parseTimestamp(t) ?? (/^\d+$/.test(t) ? Number(t) * 1000 : null);
}

export function groupByCustomer(rows: AppUsageRecord[]): Map<string, AppUsageRecord[]> {
  const m = new Map<string, AppUsageRecord[]>();
  for (const r of rows) {
    const list = m.get(r.customer);
    if (list) list.push(r); else m.set(r.customer, [r]);
  }
  return m;
}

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
  const toMajor = (minor: number) => new D(minor).div(new D(10).pow(digits)).toFixed(digits);
  const planFor = (c: string) => input.customerPlans?.[c] ?? input.plan;
  for (const [c, p] of Object.entries(input.customerPlans ?? {})) {
    if (p.model.currency !== currency || (p.model.minorUnitDigits ?? defaultMinorUnitDigits(p.model.currency)) !== digits) {
      throw new ConfigError(`${c}'s plan "${p.name}" is in ${p.model.currency.toUpperCase()}, the default plan in ${currency.toUpperCase()}: reconcile one currency per run`);
    }
  }
  const price = (c: string, q: Decimal): number => calculateInvoice(planFor(c).model, { usage: D.max(q, 0).toString() }).totalMinor;
  /** The same price to four more decimal places: tells an amount that rounds to nothing from units that cost nothing. */
  const finePrice = (c: string, q: Decimal): number => calculateInvoice({ ...planFor(c).model, minorUnitDigits: digits + 4 }, { usage: D.max(q, 0).toString() }).totalMinor;
  return { input, period, aggregation, model, digits, currency, tol, start, end, warnings, notChecked, drafts, units, rowUnits, fmt, toMajor, planFor, price, finePrice };
}
