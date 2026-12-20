/**
 * Pairs customers between two billing providers for a migration check: which field on the old provider's customers
 * holds the same value as which field on the new one's (Stripe metadata.account_id = Metronome ingest alias, Stripe
 * ID = Metronome external ID, ...). Every pair of fields is tried; the one with the most exact one-to-one matches wins.
 *
 * Exact matches only, and a value on several customers on either side is ambiguous and never paired, so the map can
 * never join two different customers. Names are not used unless asked for: two customers can share a name.
 */
import { formatCustomerCsv } from './customer-csv.js';
import type { ProviderCustomer } from './customer-suggest.js';

export interface FieldPair { fromField: string; toField: string; matched: number; ambiguous: number }

export interface CustomerPairing {
  fromCustomers: number;
  toCustomers: number;
  /** Every field pair with at least one match, best first. */
  candidates: FieldPair[];
  best: FieldPair | null;
  /** your customer ID (the shared value, or the old provider's ID when that is what matched), old ID, new ID */
  pairs: { customer: string; from: string; to: string }[];
  unpairedFrom: string[];
  unpairedTo: string[];
  /**
   * Why each side's unpaired customers were left out, as counts: the paired field is empty on them (`noValue`), holds
   * a value no customer on the other side has (`noMatch`), or holds a value several customers share (`shared`: which
   * of them is meant cannot be told). Counts only, never a value.
   */
  unpairedWhy?: { from: UnpairedWhy; to: UnpairedWhy };
}

export interface UnpairedWhy { noValue: number; noMatch: number; shared: number }

const WEAK = new Set(['name']);

function index(list: ProviderCustomer[]): Map<string, Map<string, string[]>> {
  const byField = new Map<string, Map<string, string[]>>();
  for (const c of list) {
    for (const [f, values] of Object.entries({ id: [c.id], ...c.fields })) {
      let m = byField.get(f);
      if (!m) byField.set(f, (m = new Map()));
      for (const v of new Set(values)) if (v) m.set(v, [...(m.get(v) ?? []), c.id]);
    }
  }
  return byField;
}

export function pairCustomers(from: ProviderCustomer[], to: ProviderCustomer[], opts: { fromField?: string; toField?: string } = {}): CustomerPairing {
  const a = index(from), b = index(to);
  const candidates: FieldPair[] = [];
  for (const [fa, ma] of a) for (const [fb, mb] of b) {
    if (opts.fromField && fa !== opts.fromField) continue;
    if (opts.toField && fb !== opts.toField) continue;
    if (!opts.fromField && !opts.toField && (WEAK.has(fa) || WEAK.has(fb))) continue;
    let matched = 0, ambiguous = 0;
    for (const [v, ids] of ma) {
      const other = mb.get(v);
      if (!other) continue;
      if (ids.length === 1 && other.length === 1) matched++;
      else ambiguous++;
    }
    if (matched || ambiguous) candidates.push({ fromField: fa, toField: fb, matched, ambiguous });
  }
  // Most one-to-one matches; on a tie, fewer ambiguous values, then a field that is your own ID over a provider's ID.
  const own = (f: string) => (f === 'id' ? 0 : 1);
  candidates.sort((x, y) => y.matched - x.matched || x.ambiguous - y.ambiguous || own(y.fromField) + own(y.toField) - own(x.fromField) - own(x.toField) || (x.fromField + x.toField < y.fromField + y.toField ? -1 : 1));
  const best = candidates[0] ?? null;
  const pairs: CustomerPairing['pairs'] = [];
  if (best) {
    const ma = a.get(best.fromField)!, mb = b.get(best.toField)!;
    // A customer may match through more than one value of the field (several ingest aliases): pair it once, and
    // never pair one customer with two.
    const usedFrom = new Set<string>(), usedTo = new Set<string>();
    for (const [v, ids] of [...ma].sort(([x], [y]) => (x < y ? -1 : 1))) {
      const other = mb.get(v);
      if (!other || ids.length !== 1 || other.length !== 1) continue;
      const [f, t] = [ids[0]!, other[0]!];
      if (usedFrom.has(f) || usedTo.has(t)) continue;
      usedFrom.add(f);
      usedTo.add(t);
      // Your ID: the shared value, unless it is just the old provider's own ID matched against a copy of it.
      pairs.push({ customer: best.fromField === 'id' && best.toField === 'id' ? f : v, from: f, to: t });
    }
  }
  const pairedFrom = new Set(pairs.map((p) => p.from)), pairedTo = new Set(pairs.map((p) => p.to));
  const valuesOf = (c: ProviderCustomer, field: string) => (field === 'id' ? [c.id] : c.fields[field] ?? []).filter(Boolean);
  const why = (list: ProviderCustomer[], paired: Set<string>, field: string, other: Map<string, string[]> | undefined): UnpairedWhy => {
    const w: UnpairedWhy = { noValue: 0, noMatch: 0, shared: 0 };
    for (const c of list) {
      if (paired.has(c.id)) continue;
      const values = valuesOf(c, field);
      if (!values.length) w.noValue++;
      else if (!values.some((v) => other?.has(v))) w.noMatch++;
      else w.shared++;
    }
    return w;
  };
  return {
    fromCustomers: from.length, toCustomers: to.length, candidates, best, pairs,
    unpairedFrom: from.map((c) => c.id).filter((id) => !pairedFrom.has(id)).sort(),
    unpairedTo: to.map((c) => c.id).filter((id) => !pairedTo.has(id)).sort(),
    ...(best ? { unpairedWhy: { from: why(from, pairedFrom, best.fromField, b.get(best.toField)), to: why(to, pairedTo, best.toField, a.get(best.fromField)) } } : {}),
  };
}

/** "1 has no metadata.workspace_id; 2 have one that no Metronome customer has as ingest_alias": why customers were left unpaired. */
function whyText(w: UnpairedWhy, field: string, otherLabel: string, otherField: string): string {
  const has = (k: number) => (k === 1 ? 'has' : 'have');
  const article = (f: string) => (/^[aeiou]/i.test(f) ? 'an' : 'a');
  return [
    w.noMatch ? `${w.noMatch} ${has(w.noMatch)} ${article(field)} ${field} that no ${otherLabel} customer has as ${otherField}` : '',
    w.noValue ? `${w.noValue} ${has(w.noValue)} no ${field}` : '',
    w.shared ? `${w.shared} ${has(w.shared)} ${article(field)} ${field} that several customers share, so which one is meant cannot be told` : '',
  ].filter(Boolean).join('; ');
}

/** The map CSV `migrate compare --map` reads: customers on one side only get an empty cell on the other. */
export function pairingCsv(p: CustomerPairing, opts: { includeUnpaired?: boolean } = {}): string {
  const rows = p.pairs.map((x) => [x.customer, x.from, x.to]);
  if (opts.includeUnpaired) {
    for (const f of p.unpairedFrom) rows.push([f, f, '']);
    for (const t of p.unpairedTo) rows.push([t, '', t]);
  }
  return formatCustomerCsv(['customer', 'from', 'to'], rows);
}

/** Field names and counts only: never emails, names or other values. */
export function formatPairing(p: CustomerPairing, fromLabel: string, toLabel: string): string {
  const n = (k: number) => `${k} customer${k === 1 ? "" : "s"}`;
  const out: string[] = [`${fromLabel}: ${n(p.fromCustomers)}. ${toLabel}: ${n(p.toCustomers)}.`];
  if (!p.best) {
    out.push(`✗ No field on ${fromLabel}'s customers has the same values as a field on ${toLabel}'s. Pass --by <from field>=<to field> (for example metadata.account_id=ingest_alias), or write the map by hand: customer,from,to.`);
    return `${out.join('\n')}\n`;
  }
  out.push('', 'Fields with matching values:');
  for (const c of p.candidates.slice(0, 6)) out.push(`  ${c === p.best ? '→' : ' '} ${fromLabel} ${c.fromField} = ${toLabel} ${c.toField}: ${c.matched} matched${c.ambiguous ? `, ${c.ambiguous} ambiguous (on several customers, not paired)` : ''}`);
  out.push('', `${p.pairs.length === Math.min(p.fromCustomers, p.toCustomers) && p.unpairedFrom.length === 0 && p.unpairedTo.length === 0 ? '✓' : '!'} Paired ${n(p.pairs.length)} through ${p.best.fromField} = ${p.best.toField}.`);
  if (p.unpairedFrom.length) out.push(`  ${p.unpairedFrom.length} only on ${fromLabel}: ${p.unpairedFrom.slice(0, 5).join(', ')}${p.unpairedFrom.length > 5 ? ', …' : ''}`);
  if (p.unpairedFrom.length && p.unpairedWhy) out.push(`      why: ${whyText(p.unpairedWhy.from, p.best.fromField, toLabel, p.best.toField)}`);
  if (p.unpairedTo.length) out.push(`  ${p.unpairedTo.length} only on ${toLabel}: ${p.unpairedTo.slice(0, 5).join(', ')}${p.unpairedTo.length > 5 ? ', …' : ''}`);
  if (p.unpairedTo.length && p.unpairedWhy) out.push(`      why: ${whyText(p.unpairedWhy.to, p.best.toField, fromLabel, p.best.fromField)}`);
  return `${out.join('\n')}\n`;
}
