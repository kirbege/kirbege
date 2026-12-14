/**
 * Writes imported plans into a config's text, keeping its comments and everything else (`kirbege import`). A plan
 * that already exists is replaced, except the settings a provider price does not hold (rounding, minimumCharge,
 * maxBillableUnits), which are kept.
 */
import { isMap, parseDocument, type YAMLMap } from 'yaml';
import { ConfigError } from './config.js';

const KEPT = ['rounding', 'minimumCharge', 'maxBillableUnits', 'stripe', 'metronome', 'lago', 'orb', 'openmeter', 'polar', 'chargebee', 'threescale'];
const ORDER = ['currency', 'minorUnitDigits', 'rounding', 'baseFee', 'includedUnits', 'maxBillableUnits', 'minimumCharge', 'usage', 'stripe', 'metronome', 'lago', 'orb', 'openmeter', 'polar', 'chargebee', 'threescale'];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function mergePlans(text: string, sourceName: string, plans: Record<string, Record<string, unknown>>, source: string): { text: string; changes: string[] } {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new ConfigError(`Cannot parse ${sourceName}: ${doc.errors[0]!.message}`);
  if (!isMap(doc.contents)) throw new ConfigError(`${sourceName} is not a Kirbege config (expected a YAML mapping)`);
  if (!isMap(doc.get('plans'))) doc.set('plans', doc.createNode({}));
  const node = doc.get('plans') as YAMLMap;
  if (node.items.length === 0) node.flow = false;
  const changes: string[] = [];
  for (const [name, imported] of Object.entries(plans)) {
    const before = (doc.getIn(['plans', name]) as YAMLMap | undefined)?.toJSON() as Record<string, unknown> | undefined;
    const merged: Record<string, unknown> = { ...imported };
    for (const k of KEPT) if (before?.[k] !== undefined && merged[k] === undefined) merged[k] = before[k];
    const ordered = Object.fromEntries(ORDER.filter((k) => merged[k] !== undefined).map((k) => [k, merged[k]]));
    if (before && same(before, ordered)) { changes.push(`plan ${name}: unchanged (${source})`); continue; }
    const p = doc.createNode(ordered) as YAMLMap;
    for (const item of p.items) {
      const v = item.value;
      if (isMap(v) && !(v as YAMLMap).has('tiers')) (v as YAMLMap).flow = true;
      const tiers = isMap(v) ? (v as YAMLMap).get('tiers', true) as { items?: { flow?: boolean }[] } | undefined : undefined;
      for (const t of tiers?.items ?? []) t.flow = true;
    }
    doc.setIn(['plans', name], p);
    const diff = before ? Object.keys(ordered).filter((k) => !same(before[k], ordered[k])) : [];
    changes.push(before ? `plan ${name}: updated ${diff.join(', ')} from ${source}` : `plan ${name}: added from ${source}`);
  }
  return { text: doc.toString({ lineWidth: 0 }), changes };
}
