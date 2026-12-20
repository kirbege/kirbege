/**
 * `kirbege import --from stripe`: writes a scenario file's plans from the Stripe prices they describe, so the
 * pricing is not copied by hand and the file holds only what Stripe cannot know: what each customer should owe.
 *
 * Read-only against Stripe (GET a price, its meter, an optional base price). The scenario file is edited in
 * place with comments and unrelated content preserved. Each imported plan carries its `stripe` link, so
 * `kirbege drift --from stripe` then reports any later edit made in Stripe. Settings a Stripe price cannot express
 * (rounding, minimumCharge, maxBillableUnits) are kept from the existing plan.
 */
import { isMap, isScalar, parseDocument, stringify, type Document, type YAMLMap } from 'yaml';
import { dropPlaceholderPlans, droppedPlaceholderText, fileQuantity, isZero, parseTestFileText, sameAmount } from '@kirbege/core';
import type { UsagePrice } from '@kirbege/pricing-engine';
import type { StripeClient } from './client.js';
import { fetchPrice, minorToMajor, stripeMinorDigits, stripeUsagePrice, type StripeMeter } from './drift.js';

export class StripeImportError extends Error {
  override name = 'StripeImportError';
}

export interface ImportSpec {
  plan: string;
  price?: string;
  lookupKey?: string;
  basePrice?: string;
}

export interface ImportedPlan {
  name: string;
  priceId: string;
  /** The plan as it is written to the file. */
  plan: Record<string, unknown>;
}

export interface ImportResult {
  plans: ImportedPlan[];
  meter: { id: string; eventName: string; aggregation: 'sum' | 'count' | 'last'; eventTimeWindow?: 'hour' | 'day' };
}

/** `name=price_...` or `name=<lookup key>`. */
export function parseImportArg(arg: string, flag: string): { plan: string; ref: { price?: string; lookupKey?: string } } {
  const i = arg.indexOf('=');
  if (i <= 0 || i === arg.length - 1) throw new StripeImportError(`${flag} expects name=price_... or name=<lookup key> (got "${arg}")`);
  const plan = arg.slice(0, i);
  const ref = arg.slice(i + 1);
  return { plan, ref: ref.startsWith('price_') ? { price: ref } : { lookupKey: ref } };
}

/** A graduated price whose only free tier comes first is written the way people say it: an allowance. */
function simplify(usage: UsagePrice): { includedUnits?: string; usage: UsagePrice } {
  if (usage.type === 'graduated' && usage.tiers.length === 2) {
    const [free, rest] = usage.tiers as [NonNullable<typeof usage.tiers[0]>, NonNullable<typeof usage.tiers[1]>];
    if (free.upTo !== 'inf' && isZero(free.unitPrice ?? 0) && !free.flatFee && rest.upTo === 'inf' && !rest.flatFee) {
      return { includedUnits: String(free.upTo), usage: { type: 'per_unit', unitPrice: String(rest.unitPrice ?? '0') } };
    }
  }
  return { usage };
}

/** YAML-friendly usage: tier bounds as numbers where Stripe has integers. */
function yamlUsage(usage: UsagePrice): Record<string, unknown> {
  if (usage.type !== 'graduated' && usage.type !== 'volume') return { ...usage };
  return {
    type: usage.type,
    tiers: usage.tiers.map((t) => ({
      upTo: t.upTo === 'inf' ? 'inf' : fileQuantity(String(t.upTo)),
      unitPrice: String(t.unitPrice ?? '0'),
      ...(t.flatFee !== undefined ? { flatFee: String(t.flatFee) } : {}),
    })),
  };
}

export async function importStripePlans(client: StripeClient, specs: ImportSpec[]): Promise<ImportResult> {
  if (specs.length === 0) throw new StripeImportError('Nothing to import: pass --plan name=price_... (or name=<lookup key>)');
  const names = new Set<string>();
  const plans: ImportedPlan[] = [];
  let meter: StripeMeter | undefined;

  for (const spec of specs) {
    if (names.has(spec.plan)) throw new StripeImportError(`plan "${spec.plan}" is given twice`);
    names.add(spec.plan);
    const price = await fetchPrice(client, spec);
    if (typeof price === 'string') throw new StripeImportError(`${spec.plan}: ${price}`);
    if (price.type !== 'recurring' || price.recurring?.usage_type !== 'metered' || !price.recurring.meter) {
      throw new StripeImportError(`${spec.plan}: price ${price.id} is not a metered price linked to a billing meter, so it cannot bill meter events`);
    }
    const usage = stripeUsagePrice(price);
    if (typeof usage === 'string') throw new StripeImportError(`${spec.plan}: ${usage}`);

    const m = await client.request<StripeMeter>('GET', `/v1/billing/meters/${encodeURIComponent(price.recurring.meter)}`);
    if (meter && meter.event_name !== m.event_name) {
      throw new StripeImportError(`plans bill from meters with different event names ("${meter.event_name}", "${m.event_name}"); a scenario file has one meter, so import them into separate files`);
    }
    meter ??= m;

    const digits = stripeMinorDigits(price.currency);
    const plan: Record<string, unknown> = { currency: price.currency };
    // Written only when it is not the default of 2 (JPY: 0, KWD: 3), so the plan's amounts line up with Stripe's.
    if (digits !== 2) plan.minorUnitDigits = digits;

    if (spec.basePrice) {
      const base = await fetchPrice(client, { price: spec.basePrice });
      if (typeof base === 'string') throw new StripeImportError(`${spec.plan}: ${base}`);
      if (base.recurring?.usage_type !== 'licensed' || !base.unit_amount_decimal) {
        throw new StripeImportError(`${spec.plan}: base price ${base.id} is not a flat (licensed) recurring price`);
      }
      if (base.currency !== price.currency) throw new StripeImportError(`${spec.plan}: base price is in ${base.currency.toUpperCase()}, usage price in ${price.currency.toUpperCase()}`);
      plan.baseFee = minorToMajor(base.unit_amount_decimal, digits);
    }
    const simple = simplify(usage);
    if (simple.includedUnits !== undefined) plan.includedUnits = fileQuantity(simple.includedUnits);
    plan.usage = yamlUsage(simple.usage);
    plan.stripe = {
      ...(spec.price ? { price: price.id } : { lookupKey: spec.lookupKey }),
      ...(spec.basePrice ? { basePrice: spec.basePrice } : {}),
    };
    plans.push({ name: spec.plan, priceId: price.id, plan });
  }

  const formula = meter!.default_aggregation?.formula ?? 'sum';
  if (!['sum', 'count', 'last'].includes(formula)) throw new StripeImportError(`meter ${meter!.id} aggregates with "${formula}", which Kirbege does not model`);
  const window = meter!.event_time_window;
  return { plans, meter: { id: meter!.id, eventName: meter!.event_name, aggregation: formula as 'sum' | 'count' | 'last', ...(window ? { eventTimeWindow: window } : {}) } };
}

/** Plan keys a Stripe price cannot express; kept from the existing plan. */
const KEPT = ['rounding', 'minimumCharge', 'maxBillableUnits'] as const;

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if ((typeof a === 'string' || typeof a === 'number') && (typeof b === 'string' || typeof b === 'number')) {
    // As exact decimals: 0.10 and "0.1" are one price, and two that differ past a float's sixteen digits are two.
    // What is no number (a currency, a lookup key) is the same only when it is written the same, which the line above took.
    try { return sameAmount(String(a), String(b)); } catch { return false; }
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
};

function skeleton(): string {
  return `# Plans below were imported from Stripe with \`kirbege import --from stripe\`; \`kirbege drift --from stripe\` checks them.
# What Kirbege cannot get from Stripe is yours to write: what each customer should owe. Either
#   - assert it in your app's own tests: run them under \`kirbege record --config <this file>\` and call
#     POST /__kirbege/expect (see the docs), or
#   - add scenarios below that read a recording with eventsFile.

version: 1

meter:
  eventName: placeholder

plans: {}
`;
}

export interface MergeResult {
  text: string;
  /** Human-readable list of what changed. */
  changes: string[];
  /** How many test scenarios the file holds: a changed price fails those that expected the old one. */
  scenarios: number;
}

/** Writes imported plans (and the meter's event name and aggregation) into a scenario file's text. */
export function mergeImport(existing: string | undefined, result: ImportResult, sourceName: string): MergeResult {
  const created = existing === undefined;
  const doc: Document = parseDocument(existing ?? skeleton());
  if (doc.errors.length) throw new StripeImportError(`Cannot parse ${sourceName}: ${doc.errors[0]!.message}`);
  if (!isMap(doc.contents)) throw new StripeImportError(`${sourceName} is not a scenario file (expected a YAML mapping)`);
  const changes: string[] = [created ? `created ${sourceName}` : ''].filter(Boolean);

  const eventName = doc.getIn(['meter', 'eventName']);
  // `kirbege init` marks the event name "# PLACEHOLDER" for a person to fill in, and `assure` refuses a file that
  // still has the mark. The import has just filled it in, so the mark goes with the made-up value: left on the line,
  // it would have `assure` refuse a config whose event name came from Stripe.
  const eventNode = doc.getIn(['meter', 'eventName'], true);
  if (isScalar(eventNode) && eventNode.comment && /^\s*PLACEHOLDER\b/.test(eventNode.comment)) eventNode.comment = null;
  if (created) doc.setIn(['meter', 'eventName'], result.meter.eventName);
  else if (eventName !== result.meter.eventName) {
    doc.setIn(['meter', 'eventName'], result.meter.eventName);
    changes.push(`meter.eventName: ${eventName === undefined ? '(unset)' : `"${String(eventName)}"`} → "${result.meter.eventName}" (from meter ${result.meter.id})`);
  }
  const aggregation = (doc.getIn(['meter', 'aggregation']) as string | undefined) ?? 'sum';
  if (aggregation !== result.meter.aggregation) {
    doc.setIn(['meter', 'aggregation'], result.meter.aggregation);
    changes.push(`meter.aggregation: ${aggregation} → ${result.meter.aggregation}`);
  }
  // The meter keeps one event per hour or day: without this the model would add up every event sent in a window.
  const window = doc.getIn(['meter', 'eventTimeWindow']) as string | undefined;
  if (window !== result.meter.eventTimeWindow) {
    if (result.meter.eventTimeWindow) doc.setIn(['meter', 'eventTimeWindow'], result.meter.eventTimeWindow);
    else doc.deleteIn(['meter', 'eventTimeWindow']);
    if (!created || result.meter.eventTimeWindow) changes.push(`meter.eventTimeWindow: ${window ?? '(unset)'} → ${result.meter.eventTimeWindow ?? '(unset)'}${result.meter.eventTimeWindow ? ` (the meter keeps one event per customer and ${result.meter.eventTimeWindow})` : ''}`);
  }
  if (!isMap(doc.get('plans'))) doc.set('plans', doc.createNode({}));
  const plansNode = doc.get('plans') as YAMLMap;
  if (plansNode.items.length === 0) plansNode.flow = false; // `plans: {}` would otherwise force every plan onto one line

  for (const p of result.plans) {
    const before = (doc.getIn(['plans', p.name]) as YAMLMap | undefined)?.toJSON() as Record<string, unknown> | undefined;
    const plan = { ...p.plan };
    const kept: string[] = [];
    for (const k of KEPT) if (before?.[k] !== undefined) { plan[k] = before[k]; kept.push(k); }
    if (before?.baseFee !== undefined && plan.baseFee === undefined) { plan.baseFee = before.baseFee; kept.push('baseFee (no base price given)'); }
    // Keep the key order people expect: currency first, usage and the Stripe link last.
    const ordered = Object.fromEntries(
      ['currency', 'minorUnitDigits', 'rounding', 'baseFee', 'includedUnits', 'maxBillableUnits', 'minimumCharge', 'usage', 'stripe']
        .filter((k) => plan[k] !== undefined)
        .map((k) => [k, plan[k]]),
    );
    if (before && sameValue(before, ordered)) {
      changes.push(`plan ${p.name}: unchanged (${p.priceId})`);
      continue;
    }
    const node = doc.createNode(ordered) as YAMLMap;
    for (const key of ['usage', 'stripe']) {
      const child = node.get(key, true);
      if (isMap(child) && (key === 'stripe' || !child.has('tiers'))) child.flow = true;
    }
    const tiers = (node.get('usage', true) as YAMLMap | undefined)?.get('tiers', true) as { items?: { flow?: boolean }[] } | undefined;
    for (const t of tiers?.items ?? []) t.flow = true;
    doc.setIn(['plans', p.name], node);
    const diff = before ? Object.keys(ordered).filter((k) => !sameValue(before[k], ordered[k])) : [];
    changes.push(before ? `plan ${p.name}: updated ${diff.join(', ')} from ${p.priceId}` : `plan ${p.name}: added from ${p.priceId}`);
    if (kept.length) changes.push(`  kept from the file (not part of a Stripe price): ${kept.join(', ')}`);
    // The plan as the file now has it: the price that was read is on the screen, with no need to open the file.
    changes.push(...stringify(ordered, { lineWidth: 0 }).trimEnd().split('\n').map((l) => `    ${l}`));
  }

  const names = result.plans.map((p) => p.name);
  const dropped = dropPlaceholderPlans(doc, names);
  if (dropped.length) changes.push(droppedPlaceholderText(dropped, names));

  const text = doc.toString({ lineWidth: 0 });
  let scenarios: number;
  try {
    scenarios = parseTestFileText(text, sourceName, 'yaml', { resolveEventsFile: () => [] }).scenarios.length;
  } catch (err) {
    throw new StripeImportError(`The imported file would not be valid, so nothing was written:\n${(err as Error).message}`);
  }
  return { text, changes, scenarios };
}
