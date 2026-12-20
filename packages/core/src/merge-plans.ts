/**
 * Writes imported plans into a config's text, keeping its comments and everything else (`kirbege import`). A plan
 * that already exists is replaced, except the settings a provider price does not hold (rounding, minimumCharge,
 * maxBillableUnits), which are kept.
 */
import { Document, isMap, isScalar, parseDocument, stringify, type YAMLMap } from 'yaml';
import { ConfigError } from './config.js';
import { PROVIDER_IDS } from './provider-registry.js';

const KEPT: string[] = ['rounding', 'minimumCharge', 'maxBillableUnits', ...PROVIDER_IDS];
const ORDER: string[] = ['currency', 'minorUnitDigits', 'rounding', 'baseFee', 'includedUnits', 'maxBillableUnits', 'minimumCharge', 'usage', ...PROVIDER_IDS];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Removes the plan `kirbege init` wrote as a placeholder, once an import has added the real one under another name.
 * Left in the file it is a second plan nobody has, `assure` refuses the config for its "# PLACEHOLDER" mark, and
 * `drift` reports it as linked to nothing. Only a plan that still carries the mark is removed, and never one the
 * import has just written, one `assure.plan` names, or any plan in a file with test scenarios (they may use it).
 */
export function dropPlaceholderPlans(doc: Document, imported: string[]): string[] {
  const node = doc.get('plans');
  if (!isMap(node) || !imported.length || doc.has('scenarios')) return [];
  const chosen = doc.getIn(['assure', 'plan']);
  const dropped: string[] = [];
  for (const item of [...node.items]) {
    const name = String(isScalar(item.key) ? item.key.value : item.key);
    if (imported.includes(name) || name === chosen || !isMap(item.value)) continue;
    if (!/#\s*PLACEHOLDER\b/.test(new Document(item.value).toString())) continue;
    node.delete(name);
    dropped.push(name);
  }
  // init's note above the placeholder ("Your price. Import it instead: ... --plan standard=price_...") went with it.
  if (dropped.length && typeof node.commentBefore === 'string' && /^\s*Your price\./.test(node.commentBefore)) node.commentBefore = null;
  return dropped;
}

/** The line an import prints for the placeholders it removed. */
export const droppedPlaceholderText = (dropped: string[], imported: string[]) =>
  `plan ${dropped.join(', ')}: removed (the placeholder \`kirbege init\` wrote; ${imported.join(', ')} ${imported.length === 1 ? 'takes' : 'take'} its place)`;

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
    // The plan as the file now has it: the price that was read is on the screen, with no need to open the file.
    changes.push(...stringify(ordered, { lineWidth: 0 }).trimEnd().split('\n').map((l) => `    ${l}`));
  }
  const dropped = dropPlaceholderPlans(doc, Object.keys(plans));
  if (dropped.length) changes.push(droppedPlaceholderText(dropped, Object.keys(plans)));
  return { text: doc.toString({ lineWidth: 0 }), changes };
}
