/** Layer 1: the application's own records, the billable rows in the period, totalled per customer. */
import type { AppUsageRecord } from '../assurance.js';
import { ConfigError } from '../config.js';
import { ledgerTimeProblem } from '../meter.js';
import { D, ledgerTime, pushTo, type EngineContext } from './context.js';
import type { Decimal } from '../decimal.js';

/** Units of ledger rows that repeat another, per customer; `unnamed`: those of rows with no ID, which no event-level finding covers. */
export type RepeatedRows = Map<string, { rows: number; units: Decimal; unnamed?: { rows: number; units: Decimal } }>;

/**
 * What makes a row the exact repeat of another: customer, quantity and time, and the ID where it has one. Null for a row
 * that cannot be told: no ID and no time, or a line that stands for many rows.
 */
export function repeatKey(r: { id?: string | undefined; customer: string; quantity: string; count?: number | undefined }, time: number | null): string | null {
  if (!r.id && (time === null || r.count !== undefined)) return null;
  return `${r.id ?? ''}\u0000${r.customer}\u0000${new D(r.quantity).toString()}\u0000${time ?? ''}`;
}

export function readLedger(ctx: EngineContext) {
  const { input, start, end, aggregation, warnings, rowUnits } = ctx;
  let noTime = 0;
  /** Customers with rows that carry no time: they may belong to another period, so nothing they add is proof. */
  const undated = new Set<string>();
  const ledgerRows = input.usage.filter((r) => {
    if (r.billable === false) return false;
    // A compact read's placeholder for a customer seen only outside the period (count 0): it stands for no row in
    // the period, so the run reads as it would from every row. (It is there so the CLI asks the provider about them.)
    if (r.count === 0) return false;
    if (r.timestamp === undefined) { noTime += r.count ?? 1; undated.add(r.customer); return true; }
    const t = ledgerTime(r.timestamp);
    if (t === null) throw new ConfigError(ledgerTimeProblem(r.timestamp));
    return t >= start && t < end;
  });
  // Exact repeats (same ID, customer, quantity and time): either one event exported twice (a join that fans out, a
  // batch exported again) or distinct usage under an ID that repeats (one derived from the second it happened in).
  // Nothing in the ledger or in a provider total tells the two apart, so the units they add are never confirmed:
  // counted here per customer (a compact read counts its own, passed as ledgerDuplicates). Rows with no ID are held to the
  // same: two calls in one second are real, and a doubled export looks just like them.
  const repeated: RepeatedRows = new Map();
  for (const [c, d] of Object.entries(input.ledgerDuplicates ?? {})) repeated.set(c, { rows: d.rows, units: new D(d.units) });
  {
    const seen = new Set<string>();
    for (const r of ledgerRows) {
      const key = repeatKey(r, r.timestamp === undefined ? null : ledgerTime(r.timestamp));
      if (key === null) continue;
      if (!seen.has(key)) { seen.add(key); continue; }
      const d = repeated.get(r.customer) ?? { rows: 0, units: new D(0) };
      d.rows += r.count ?? 1;
      d.units = d.units.plus(rowUnits(r));
      if (!r.id) d.unnamed = { rows: (d.unnamed?.rows ?? 0) + 1, units: (d.unnamed?.units ?? new D(0)).plus(rowUnits(r)) };
      repeated.set(r.customer, d);
    }
  }
  const repeats = [...repeated.values()].reduce((n, d) => n + d.rows, 0);
  if (repeated.size > 0) warnings.push(`${repeats === 1 ? '1 ledger row repeats' : `${repeats} ledger rows repeat`} another row exactly (same customer, quantity and time, and the same ID or none): an export that repeats rows, or distinct usage that looks the same. What they add is reported as potential, never confirmed. An ID of its own on every event tells the two apart.`);
  if (noTime > 0) warnings.push(`${noTime === 1 ? '1 ledger row has no timestamp and was' : `${noTime} ledger rows have no timestamp and were`} assumed to fall in the period; differences ${noTime === 1 ? 'it' : 'they'} could explain are reported to investigate, never as confirmed.`);
  const unmapped = new Set(input.unmapped?.customers ?? []);
  const unmappedRows = new Map<string, AppUsageRecord[]>();
  if (unmapped.size > 0) {
    // One pass, keeping order: splicing rows out one at a time is quadratic on a large export.
    let kept = 0;
    for (const r of ledgerRows) {
      if (unmapped.has(r.customer)) pushTo(unmappedRows, r.customer, r);
      else ledgerRows[kept++] = r;
    }
    ledgerRows.length = kept;
  }
  const ledger = new Map<string, Decimal>();
  const lastSeen = new Map<string, { t: number; q: Decimal }>();
  ledgerRows.forEach((r, i) => {
    if (aggregation === 'last') {
      const t = r.timestamp === undefined ? i : ledgerTime(r.timestamp)!;
      const prev = lastSeen.get(r.customer);
      if (!prev || t >= prev.t) lastSeen.set(r.customer, { t, q: new D(r.quantity) });
    } else ledger.set(r.customer, (ledger.get(r.customer) ?? new D(0)).plus(rowUnits(r)));
  });
  if (aggregation === 'last') for (const [c, v] of lastSeen) ledger.set(c, v.q);
  // When each customer's usage falls, first to last: what shows whether an invoice that bills only part of the period
  // bills the part they used (engine/invoices.ts). Null where a row does not say (no time, or a sum of rows that does
  // not give its earliest). A compact read keeps both ends, so it reads as every row does.
  const usageSpan = new Map<string, { first: number; last: number } | null>();
  for (const r of ledgerRows) {
    const known = usageSpan.get(r.customer);
    if (known === null) continue;
    const from = (r.count ?? 1) > 1 ? r.firstTimestamp : r.timestamp;
    const first = from === undefined ? null : ledgerTime(from);
    const last = r.timestamp === undefined ? null : ledgerTime(r.timestamp);
    if (first === null || last === null) { usageSpan.set(r.customer, null); continue; }
    usageSpan.set(r.customer, known ? { first: Math.min(known.first, first), last: Math.max(known.last, last) } : { first, last });
  }
  return { ledgerRows, unmappedRows, ledger, undated, repeated, usageSpan };
}
