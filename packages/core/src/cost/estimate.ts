/**
 * Estimated provider cost: AI usage records priced with the price book.
 *
 * The result is an ESTIMATE and says so in its type (`basis: 'estimated'`): quantities from your own records times
 * prices you wrote down. It is not what the provider charged. What the provider reports is a different figure with
 * a different basis, and the two are never added together or shown under one heading.
 *
 * The arithmetic is exact. A request costs a fraction of a cent, so nothing is rounded per record or per group:
 * every cost is a decimal string in major units, sums are exact, and the parts of a total add up to it to the last
 * digit. One rounded figure is given beside each exact one (`roundedMinor`: half up, to the currency's minor
 * unit) for display; rounded parts need not add up to a rounded total, and the exact figures are the ones to carry
 * forward. Inputs too long to multiply exactly are refused, not rounded (the limits are below).
 *
 * Nothing is left out without a line that says so:
 *   - usage with no price in force is listed under `unpriced` with the reason, and is never costed at zero or at
 *     another model's price. `complete` is false then, and the total is the cost of the priced part only;
 *   - what a price charges for and the mapping never reads (cached tokens nobody mapped) is listed under `notMapped`,
 *     and `complete` is false: it is not known to be zero;
 *   - a record read twice under one ID is counted once and counted in `ingestion.duplicates`;
 *   - two different records under one ID: the first is kept, both are named in `ingestion.conflicts`;
 *   - records outside the period are counted in `ingestion.before` and `ingestion.after`;
 *   - usage with no customer is costed like any other and totalled in `unattributed`.
 *
 * Budgets are limits on the period's estimated cost, for everything or for the usage a scope names. One is exceeded
 * when the cost is more than the limit, to the last digit. Usage that is not priced is not counted against a budget,
 * so with `complete` false a budget that reads as within its limit may not be.
 *
 * The same records in any order give the same result, and nothing here reads a clock.
 */
import { Decimal } from '../decimal.js';
import { defaultMinorUnitDigits } from '@kirbege/pricing-engine';
import type { Period } from '../assurance.js';
import { ConfigError } from '../config.js';
import { hash64 } from '../engine/ids.js';
import { parseTimestamp } from '../meter.js';
import { exactMinor } from '../minor.js';
import { priceAt, type PriceBook, type PriceVersion } from './price-book.js';
import { ATTRIBUTION_KEYS, type AttributionKey } from './config.js';
import type { AiUsageRecord } from './usage.js';

/**
 * 120 significant digits. With the limits on a quantity (below) and on a rate (price-book.ts) a product has at most
 * 77 digits and a sum of a trillion of them 89, so no operation here ever rounds.
 */
const D = Decimal.clone({ precision: 120, toExpNeg: -60, toExpPos: 100 });
type Dec = InstanceType<typeof D>;

/** A quantity may have this many digits before the decimal point and this many after it. */
export const MAX_QUANTITY_DIGITS = 30;
export const MAX_QUANTITY_DECIMALS = 12;

export type UnpricedReason = 'no_price' | 'not_in_force' | 'no_rate' | 'ambiguous';

export interface CostAmount {
  /** Exact, in major units of the price book's currency. */
  cost: string;
  /** The same, rounded half up to the currency's minor unit. For display: carry `cost` forward, not this. */
  roundedMinor: number;
}

export interface CostGroup extends CostAmount {
  /** The group's value of each key it is grouped by; null where the records do not say (no customer: unattributed). */
  key: Partial<Record<AttributionKey, string | null>>;
  /** Usage records in the group, priced or not. */
  records: number;
  /** What was priced, by quantity name, with its cost. */
  byQuantity: Record<string, { quantity: string; cost: string }>;
  /** The price versions behind the group's cost. */
  priceVersions: string[];
  /** What was not priced, by quantity name. The group's cost leaves it out. */
  unpriced?: Record<string, string>;
  /** Records in the group that came without a count they are charged for (see `ingestion.missingCounts`). */
  missingCounts?: number;
}

export interface PriceVersionUse {
  id: string;
  provider: string;
  model: string;
  from?: string;
  until?: string;
  per: string;
  rates: Record<string, string>;
  when?: Record<string, string>;
  source?: string;
  /** What this version priced in the run. */
  records: number;
  quantities: Record<string, string>;
  cost: string;
}

export interface UnpricedUsage {
  provider: string;
  model: string;
  quantity: string;
  reason: UnpricedReason;
  /** The two entries that tie, when the reason is `ambiguous`. */
  between?: [string, string];
  units: string;
  records: number;
  /** The first and last time such usage was recorded in the period. */
  first: string;
  last: string;
}

/** One provider's model in the period: all of its usage, priced or not, and the cost of the priced part. */
export interface ModelUsage {
  provider: string;
  model: string;
  records: number;
  /** Every quantity counted, priced or not: what is set beside the provider's own count. */
  quantities: Record<string, string>;
  /** The cost of the priced part. Not the whole when `unpriced`, `missingCounts` or `notMapped` is set. */
  cost: string;
  priceVersions: string[];
  unpriced?: Record<string, string>;
  /** Records that came without a count they are charged for. */
  missingCounts?: number;
  /** Quantities its price charges for that the export is not read for. */
  notMapped?: string[];
}

/** A quantity the price in force charges for, and the mapping does not read: how much there was is not known. */
export interface NotMappedUsage {
  provider: string;
  model: string;
  quantity: string;
  /** Records priced without it. */
  records: number;
}

export interface CostBudget {
  name?: string;
  /** In major units of the price book's currency, for the period. More than 0. */
  limit: string;
  /** The usage it covers: every key given must match. Empty: all usage. */
  scope: Partial<Record<AttributionKey, string>>;
}

export interface BudgetResult extends CostAmount {
  name?: string;
  scope: Partial<Record<AttributionKey, string>>;
  limit: string;
  /** Usage records the budget covers, priced or not. 0: nothing in the period matched its scope, so it limited nothing. */
  records: number;
  /** The exact cost is more than the limit. */
  exceeded: boolean;
  /** The cost as a share of the limit, in percent to one decimal, rounded half up. For display. */
  usedPercent: string;
}

export interface CostEstimate {
  basis: 'estimated';
  currency: string;
  minorUnitDigits: number;
  period: Period;
  groupBy: AttributionKey[];
  /** The priced usage of the period. When `complete` is false, not all of it: see `unpriced`, `notMapped` and `ingestion.missingCounts`. */
  total: CostAmount & { records: number; quantities: Record<string, string> };
  /** Largest cost first. */
  groups: CostGroup[];
  /** The part of the total on records that name no customer. */
  unattributed: CostAmount & { records: number };
  /** By provider and model, whatever the report is grouped by. Sorted by provider, then model. */
  byModel: ModelUsage[];
  priceVersions: PriceVersionUse[];
  unpriced: UnpricedUsage[];
  /** What the prices used charge for and the mapping does not read. Empty when the estimate was not told what it reads. */
  notMapped: NotMappedUsage[];
  /** False when usage in the period has no price, came without its counts, or is charged for something the mapping does not read. */
  complete: boolean;
  /** In the order given. */
  budgets: BudgetResult[];
  ingestion: {
    /** Records given. */
    read: number;
    /** Outside the period, by side. */
    before: number;
    after: number;
    /** In the period and counted. */
    counted: number;
    /** Read again under an ID already seen, with the same content: counted once. */
    duplicates: number;
    /** Under an ID already seen, with different content: the first is kept. `examples` holds up to ten. */
    conflicts: { count: number; examples: { id: string; kept: string; dropped: string }[] };
    /** Counted records with no ID, when others have one: a repeat among them cannot be seen. */
    withoutId: number;
    /**
     * Counted records with no count of anything, or without an input or output count that their model is charged for:
     * what they used is not known, and the total holds nothing for it. `examples` names the first three, by time.
     */
    missingCounts: { records: number; examples: string[] };
    /**
     * Counted records whose mapped cached-token count is empty, where their model is charged for it. Read as none: many
     * providers leave the field out when nothing was cached. The number is for a reader who knows there was some.
     */
    emptyCacheCounts: number;
  };
}

export interface CostEstimateInput {
  period: Period;
  records: Iterable<AiUsageRecord>;
  book: PriceBook;
  /** Default: customer, provider, model. */
  groupBy?: readonly AttributionKey[];
  /** Digits of the currency's minor unit, for the rounded figures. Default: the currency's usual (2 for usd, 0 for jpy). */
  minorUnitDigits?: number;
  budgets?: readonly CostBudget[];
  /** The quantities the records were read for (usage.ts, mappedQuantities). Left out, nothing is said about the others. */
  mapped?: readonly string[];
}

const plain = (d: Dec): string => {
  const s = d.toFixed();
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
};

function within(value: string, digits: number, decimals: number): boolean {
  const [whole = '', frac = ''] = value.split('.');
  return whole.replace(/^0+/, '').length <= digits && frac.length <= decimals;
}

const cmpText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

class Sums {
  readonly #m = new Map<string, Dec>();
  add(k: string, v: Dec) { this.#m.set(k, (this.#m.get(k) ?? new D(0)).plus(v)); }
  get size() { return this.#m.size; }
  text(): Record<string, string> { return Object.fromEntries([...this.#m.keys()].sort().map((k) => [k, plain(this.#m.get(k)!)])); }
}

/**
 * The IDs already counted, each with a print of its record and where it was read. Every ID in the period is kept
 * until the end, so this is what decides how large an export can be read: about 150 bytes an ID (measured on Node 22
 * with 38-character IDs), where everything else here is a few sums.
 *   - A Map holds at most 2^24 entries, so the IDs are spread over 64 of them.
 *   - Each text is copied before it is kept. A cell cut from a line of a file otherwise keeps the whole line in
 *     memory, and a text put together from two keeps both.
 */
class SeenIds {
  readonly #shards: Map<string, string>[] = Array.from({ length: 64 }, () => new Map<string, string>());
  #shard(id: string): Map<string, string> {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) | 0;
    return this.#shards[h & 63]!;
  }
  /** `print` is the 16 characters hash64 gives. */
  get(id: string): { print: string; ref: string } | undefined {
    const v = this.#shard(id).get(id);
    return v === undefined ? undefined : { print: v.slice(0, 16), ref: v.slice(16) };
  }
  set(id: string, print: string, ref: string): void {
    // Through JSON and back: the same text, in memory of its own.
    const own = (s: string) => JSON.parse(JSON.stringify(s)) as string;
    this.#shard(id).set(own(id), own(print + ref));
  }
}

export function estimateCosts(input: CostEstimateInput): CostEstimate {
  const { book } = input;
  const start = parseTimestamp(input.period.start);
  const end = parseTimestamp(input.period.end);
  if (start === null || end === null || end <= start) throw new ConfigError(`The period ${input.period.start} to ${input.period.end} is not a start and a later end, each with a time zone`);
  const groupBy = [...(input.groupBy ?? (['customer', 'provider', 'model'] as const))];
  for (const k of groupBy) if (!(ATTRIBUTION_KEYS as readonly string[]).includes(k)) throw new ConfigError(`Cannot group cost by "${k}". Group by any of: ${ATTRIBUTION_KEYS.join(', ')}`);
  if (new Set(groupBy).size !== groupBy.length) throw new ConfigError(`Cost is grouped by the same key twice: ${groupBy.join(', ')}`);
  const digits = input.minorUnitDigits ?? defaultMinorUnitDigits(book.currency);
  if (!Number.isInteger(digits) || digits < 0 || digits > 6) throw new ConfigError(`minorUnitDigits must be a whole number from 0 to 6 (got ${digits})`);

  const budgets = (input.budgets ?? []).map((b, i) => {
    const where = `budgets[${i}]${b.name ? ` ("${b.name}")` : ''}`;
    if (!/^\d+(\.\d+)?$/.test(b.limit) || new D(b.limit).isZero()) throw new ConfigError(`${where}: limit "${b.limit}" must be a plain number above 0, in ${book.currency.toUpperCase()}`);
    if (!within(b.limit, MAX_QUANTITY_DIGITS, MAX_QUANTITY_DECIMALS)) throw new ConfigError(`${where}: limit ${b.limit} has too many digits`);
    for (const k of Object.keys(b.scope)) if (!(ATTRIBUTION_KEYS as readonly string[]).includes(k)) throw new ConfigError(`${where}: cannot limit by "${k}". A budget may name any of: ${ATTRIBUTION_KEYS.join(', ')}`);
    const scope = Object.entries(b.scope).filter(([, v]) => v !== undefined) as [AttributionKey, string][];
    // The provider is compared as records hold it: lower case.
    return { budget: b, scope: scope.map(([k, v]) => [k, k === 'provider' ? v.toLowerCase() : v] as [AttributionKey, string]), cost: new D(0), records: 0 };
  });

  interface Group { key: CostGroup['key']; records: number; cost: Dec; quantities: Sums; costs: Sums; versions: Set<string>; unpriced: Sums; missing: number }
  const groups = new Map<string, Group>();
  const models = new Map<string, { provider: string; model: string; records: number; quantities: Sums; cost: Dec; versions: Set<string>; unpriced: Sums; missing: number; notMapped: Set<string> }>();
  const versions = new Map<string, { v: PriceVersion; records: number; quantities: Sums; cost: Dec }>();
  const unpriced = new Map<string, { provider: string; model: string; quantity: string; reason: UnpricedReason; between?: [string, string]; units: Dec; records: number; first: number; last: number }>();
  const notMapped = new Map<string, NotMappedUsage>();
  const mapped = input.mapped ? new Set(input.mapped) : undefined;
  const unreadOf = new Map<string, string[]>();
  /** The quantities a price charges for that the records were not read for. Worked out once a price version. */
  const notRead = (v: PriceVersion): string[] => {
    if (!mapped) return [];
    let names = unreadOf.get(v.id);
    if (!names) { names = Object.entries(v.rates).filter(([k, rate]) => !mapped.has(k) && !new D(rate).isZero()).map(([k]) => k); unreadOf.set(v.id, names); }
    return names;
  };
  const seen = new SeenIds();
  const totalQuantities = new Sums();
  let total = new D(0);
  let unattributed = new D(0);
  let unattributedRecords = 0;
  const ing = { read: 0, before: 0, after: 0, counted: 0, duplicates: 0, conflicts: { count: 0, examples: [] as { id: string; kept: string; dropped: string }[] }, withoutId: 0, missingCounts: { records: 0, examples: [] as string[] }, emptyCacheCounts: 0 };
  let firstMissing: { t: number; ref: string }[] = [];
  let anyId = false;

  for (const r of input.records) {
    ing.read++;
    const t = parseTimestamp(r.timestamp);
    if (t === null) throw new ConfigError(`${r.ref}: timestamp "${r.timestamp}" is not a time with a time zone`);
    if (t < start) { ing.before++; continue; }
    if (t >= end) { ing.after++; continue; }
    if (r.id !== undefined && r.id !== '') {
      anyId = true;
      const { ref: _ref, ...content } = r;
      // Written one way whatever order the fields came in, so the same record always has the same print.
      const print = hash64(JSON.stringify([content.id, content.timestamp, content.provider, content.model, content.customer ?? null, content.project ?? null,
        content.feature ?? null, content.environment ?? null, Object.entries(content.quantities).sort(([a], [b]) => a.localeCompare(b)), Object.entries(content.attributes ?? {}).sort(([a], [b]) => a.localeCompare(b))]));
      const first = seen.get(r.id);
      if (first) {
        if (first.print === print) ing.duplicates++;
        else {
          ing.conflicts.count++;
          if (ing.conflicts.examples.length < 10) ing.conflicts.examples.push({ id: r.id, kept: first.ref, dropped: r.ref });
        }
        continue;
      }
      seen.set(r.id, print, r.ref);
    } else ing.withoutId++;
    ing.counted++;

    const covering = budgets.filter((b) => b.scope.every(([k, v]) => r[k] === v));
    for (const b of covering) b.records++;
    const key: CostGroup['key'] = {};
    for (const k of groupBy) key[k] = r[k] ?? null;
    const gk = JSON.stringify(groupBy.map((k) => key[k]));
    let g = groups.get(gk);
    if (!g) { g = { key, records: 0, cost: new D(0), quantities: new Sums(), costs: new Sums(), versions: new Set(), unpriced: new Sums(), missing: 0 }; groups.set(gk, g); }
    g.records++;
    if (r.customer === undefined) unattributedRecords++;
    const mk = JSON.stringify([r.provider, r.model]);
    let m = models.get(mk);
    if (!m) { m = { provider: r.provider, model: r.model, records: 0, quantities: new Sums(), cost: new D(0), versions: new Set(), unpriced: new Sums(), missing: 0, notMapped: new Set() }; models.set(mk, m); }
    m.records++;

    const lookup = priceAt(book, { provider: r.provider, model: r.model, timeMs: t, ...(r.attributes ? { attributes: r.attributes } : {}) });
    // A count the row does not give, and the model is charged for (a model with no output rate, such as one for
    // embeddings, has no output to report). A model with no price at all is listed as such already.
    const rates = lookup.priced ? lookup.version.rates : undefined;
    // What the price charges for and the mapping never reads: not a count of zero. Without this, cached tokens that
    // nobody mapped were left out of a total called complete.
    if (lookup.priced) {
      // Reasoning tokens beside an output count are priced as output, so no rate names them: the record does.
      const reasoning = r.reasoningNotRead && !new D(lookup.version.rates.output ?? 0).isZero() ? ['reasoning'] : [];
      // Cached tokens inside the input count are in the total, at the price of input that was not cached. (A model with no
      // price for output, such as one for embeddings, has no cache.)
      const charged = (k: string) => !new D(lookup.version.rates[k] ?? 0).isZero();
      const cached = r.cachedNotRead && charged('input') && charged('output') ? ['cached_input'] : [];
      for (const quantity of [...notRead(lookup.version).filter((k) => !(cached.length && k === 'cache_read')), ...cached, ...reasoning]) {
        const nk = JSON.stringify([r.provider, r.model, quantity]);
        const n = notMapped.get(nk);
        if (n) n.records++;
        else notMapped.set(nk, { provider: r.provider, model: r.model, quantity, records: 1 });
        m.notMapped.add(quantity);
      }
    }
    if (Object.keys(r.quantities).length > 0 && r.notReported?.some((k) => k.startsWith('cache_') && rates?.[k] !== undefined && !new D(rates[k]).isZero())) ing.emptyCacheCounts++;
    if (Object.keys(r.quantities).length === 0 || r.notReported?.some((k) => !k.startsWith('cache_') && rates?.[k] !== undefined)) {
      g.missing++;
      m.missing++;
      ing.missingCounts.records++;
      firstMissing = [...firstMissing, { t, ref: r.ref }].sort((a, b) => a.t - b.t || cmpText(a.ref, b.ref)).slice(0, 3);
    }
    let counted = false;
    for (const name of Object.keys(r.quantities).sort()) {
      const text = r.quantities[name]!;
      if (!/^\d+(\.\d+)?$/.test(text)) throw new ConfigError(`${r.ref}: ${name} is "${text}", not a count`);
      if (!within(text, MAX_QUANTITY_DIGITS, MAX_QUANTITY_DECIMALS)) throw new ConfigError(`${r.ref}: ${name} is ${text}: a quantity may have at most ${MAX_QUANTITY_DIGITS} digits before the decimal point and ${MAX_QUANTITY_DECIMALS} after it`);
      const q = new D(text);
      if (q.isZero()) continue;
      m.quantities.add(name, q);
      const rate = lookup.priced ? lookup.version.rates[name] : undefined;
      if (!lookup.priced || rate === undefined) {
        const reason: UnpricedReason = lookup.priced ? 'no_rate' : lookup.reason;
        const between = !lookup.priced && lookup.reason === 'ambiguous' ? lookup.between : undefined;
        const uk = JSON.stringify([r.provider, r.model, name, reason, between ?? null]);
        const u = unpriced.get(uk);
        if (u) { u.units = u.units.plus(q); u.records++; u.first = Math.min(u.first, t); u.last = Math.max(u.last, t); }
        else unpriced.set(uk, { provider: r.provider, model: r.model, quantity: name, reason, ...(between ? { between } : {}), units: q, records: 1, first: t, last: t });
        g.unpriced.add(name, q);
        m.unpriced.add(name, q);
        continue;
      }
      const v = lookup.version;
      // per is a power of ten: the division only moves the decimal point.
      const cost = q.times(rate).div(v.per);
      total = total.plus(cost);
      totalQuantities.add(name, q);
      g.cost = g.cost.plus(cost);
      g.quantities.add(name, q);
      g.costs.add(name, cost);
      g.versions.add(v.id);
      m.cost = m.cost.plus(cost);
      m.versions.add(v.id);
      if (r.customer === undefined) unattributed = unattributed.plus(cost);
      for (const b of covering) b.cost = b.cost.plus(cost);
      let use = versions.get(v.id);
      if (!use) { use = { v, records: 0, quantities: new Sums(), cost: new D(0) }; versions.set(v.id, use); }
      if (!counted) { use.records++; counted = true; }
      use.quantities.add(name, q);
      use.cost = use.cost.plus(cost);
    }
  }

  const scale = new D(10).pow(digits);
  const amount = (d: Dec): CostAmount => ({ cost: plain(d), roundedMinor: exactMinor(d.times(scale).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(), 'cost') });
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
  const sortedGroups = [...groups.entries()].sort(([ak, a], [bk, b]) => b.cost.comparedTo(a.cost) || (ak < bk ? -1 : ak > bk ? 1 : 0));
  return {
    basis: 'estimated',
    currency: book.currency,
    minorUnitDigits: digits,
    period: { ...input.period },
    groupBy,
    total: { ...amount(total), records: ing.counted, quantities: totalQuantities.text() },
    groups: sortedGroups.map(([, g]): CostGroup => {
      const q = g.quantities.text(), c = g.costs.text();
      return {
        key: g.key, records: g.records, ...amount(g.cost),
        byQuantity: Object.fromEntries(Object.keys(q).map((k) => [k, { quantity: q[k]!, cost: c[k]! }])),
        priceVersions: [...g.versions].sort(),
        ...(g.unpriced.size ? { unpriced: g.unpriced.text() } : {}), ...(g.missing ? { missingCounts: g.missing } : {}),
      };
    }),
    unattributed: { ...amount(unattributed), records: unattributedRecords },
    byModel: [...models.values()].sort((a, b) => cmpText(a.provider, b.provider) || cmpText(a.model, b.model)).map((m): ModelUsage => ({
      provider: m.provider, model: m.model, records: m.records, quantities: m.quantities.text(), cost: plain(m.cost), priceVersions: [...m.versions].sort(),
      ...(m.unpriced.size ? { unpriced: m.unpriced.text() } : {}), ...(m.missing ? { missingCounts: m.missing } : {}), ...(m.notMapped.size ? { notMapped: [...m.notMapped].sort() } : {}),
    })),
    // By provider and model, then oldest first: a price change reads as two lines in order.
    priceVersions: [...versions.values()].sort((a, b) => cmpText(a.v.provider, b.v.provider) || cmpText(a.v.model, b.v.model)
      || (a.v.fromMs ?? -Infinity) - (b.v.fromMs ?? -Infinity) || cmpText(a.v.id, b.v.id)).map(({ v, records, quantities, cost }): PriceVersionUse => ({
      id: v.id, provider: v.provider, model: v.prefix ? `${v.model}*` : v.model,
      ...(v.from !== undefined ? { from: v.from } : {}), ...(v.until !== undefined ? { until: v.until } : {}),
      per: v.per, rates: { ...v.rates }, ...(Object.keys(v.when).length ? { when: { ...v.when } } : {}), ...(v.source !== undefined ? { source: v.source } : {}),
      records, quantities: quantities.text(), cost: plain(cost),
    })),
    unpriced: [...unpriced.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, u]): UnpricedUsage => ({
      provider: u.provider, model: u.model, quantity: u.quantity, reason: u.reason, ...(u.between ? { between: u.between } : {}),
      units: plain(u.units), records: u.records, first: iso(u.first), last: iso(u.last),
    })),
    notMapped: [...notMapped.entries()].sort(([a], [b]) => cmpText(a, b)).map(([, n]) => n),
    complete: unpriced.size === 0 && ing.missingCounts.records === 0 && notMapped.size === 0,
    budgets: budgets.map(({ budget, scope, cost, records }): BudgetResult => ({
      ...(budget.name !== undefined ? { name: budget.name } : {}), scope: Object.fromEntries(scope), limit: plain(new D(budget.limit)), records, ...amount(cost),
      exceeded: cost.greaterThan(budget.limit), usedPercent: cost.div(budget.limit).times(100).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1),
    })),
    ingestion: { ...ing, withoutId: anyId ? ing.withoutId : 0, missingCounts: { records: ing.missingCounts.records, examples: firstMissing.map((x) => x.ref) } },
  };
}
