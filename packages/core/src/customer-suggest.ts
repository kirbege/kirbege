/**
 * Suggests how your customer IDs map to the provider's: for each field the provider keeps on a customer (its ID,
 * email, name, a metadata key, an ingest alias), how many of the ledger's customers it matches exactly, and which
 * values are ambiguous (one value on several provider customers). The best field becomes the suggestion: a config
 * line when the provider can map through it directly (Stripe metadata), else a customer map CSV.
 *
 * Exact matches only: a case-insensitive match is counted separately and reported, never used, so a suggestion can
 * never join two different customers.
 */
export interface ProviderCustomer {
  id: string;
  /** Field name → values: "email", "name", "metadata.account_id", "ingest_alias" (several values allowed). */
  fields: Record<string, string[]>;
}

export interface FieldMatch {
  field: string;
  matched: number;
  /** Matches only when case is ignored. */
  caseOnly: number;
  /** Ledger customers whose value is on more than one provider customer. */
  ambiguous: string[];
}

export interface CustomerSuggestion {
  ledgerCustomers: number;
  providerCustomers: number;
  fields: FieldMatch[];
  best: FieldMatch | null;
  /** ledger customer → provider customer, through the best field (unambiguous matches only). */
  map: [string, string][];
  unmatched: string[];
}

export function suggestCustomerMapping(ledgerCustomers: string[], providers: ProviderCustomer[]): CustomerSuggestion {
  const ledger = [...new Set(ledgerCustomers)].sort();
  const byField = new Map<string, Map<string, Set<string>>>();
  for (const p of providers) {
    const fields = { id: [p.id], ...p.fields };
    for (const [f, values] of Object.entries(fields)) {
      let m = byField.get(f);
      if (!m) byField.set(f, (m = new Map()));
      for (const v of values) if (v) { let s = m.get(v); if (!s) m.set(v, (s = new Set())); s.add(p.id); }
    }
  }
  const fields: FieldMatch[] = [];
  for (const [field, m] of byField) {
    const lower = new Map<string, number>();
    for (const v of m.keys()) lower.set(v.toLowerCase(), (lower.get(v.toLowerCase()) ?? 0) + 1);
    let matched = 0, caseOnly = 0;
    const ambiguous: string[] = [];
    for (const c of ledger) {
      const hit = m.get(c);
      if (hit) { matched++; if (hit.size > 1) ambiguous.push(c); }
      else if (lower.has(c.toLowerCase())) caseOnly++;
    }
    if (matched > 0 || caseOnly > 0) fields.push({ field, matched, caseOnly, ambiguous });
  }
  // Most unambiguous matches first; on a tie, a field Kirbege maps through by itself (the provider's own ID, an
  // ingest alias, a metadata key), so no map file is needed.
  const direct = (f: string) => (f === 'id' ? 0 : f === 'ingest_alias' ? 1 : f.startsWith('metadata.') ? 2 : 3);
  fields.sort((a, b) => b.matched - b.ambiguous.length - (a.matched - a.ambiguous.length) || direct(a.field) - direct(b.field) || a.field.localeCompare(b.field));
  const best = fields[0] ?? null;
  const map: [string, string][] = [];
  const unmatched: string[] = [];
  const m = best ? byField.get(best.field)! : new Map<string, Set<string>>();
  for (const c of ledger) {
    const hit = m.get(c);
    if (hit && hit.size === 1) map.push([c, [...hit][0]!]);
    else unmatched.push(c);
  }
  return { ledgerCustomers: ledger.length, providerCustomers: providers.length, fields, best, map, unmatched };
}

export function formatCustomerSuggestion(s: CustomerSuggestion, provider: string): string {
  const n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
  const out: string[] = [`${n(s.ledgerCustomers, 'customer')} in the ledger, ${s.providerCustomers} in ${provider}.`];
  if (!s.best) {
    out.push(`No ${provider} customer field holds your customer IDs. Add your ID to each ${provider} customer (Stripe: metadata, Metronome: an ingest alias), or write a customer map CSV by hand.`);
    return `${out.join('\n')}\n`;
  }
  out.push('', 'Fields that hold your customer IDs:');
  for (const f of s.fields.slice(0, 6)) {
    out.push(`  ${f.field.padEnd(28)} ${f.matched} of ${s.ledgerCustomers}${f.ambiguous.length ? `, ${f.ambiguous.length} ambiguous` : ''}${f.caseOnly ? ` (${f.caseOnly} more differ only in case: not used)` : ''}`);
  }
  out.push('', `Best: ${s.best.field}, ${s.map.length} of ${s.ledgerCustomers} mapped.`);
  if (s.best.ambiguous.length) out.push(`  Ambiguous (the same value on several ${provider} customers): ${s.best.ambiguous.slice(0, 5).join(', ')}${s.best.ambiguous.length > 5 ? ', ...' : ''}`);
  if (s.unmatched.length) out.push(`  Not mapped: ${s.unmatched.slice(0, 5).join(', ')}${s.unmatched.length > 5 ? `, ... (${s.unmatched.length})` : ''}`);
  return `${out.join('\n')}\n`;
}
