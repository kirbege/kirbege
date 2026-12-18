/**
 * The price book: what a model provider charges, as you wrote it down, with the dates each price holds from.
 *
 *   version: 1
 *   currency: usd
 *   prices:
 *     - provider: anthropic
 *       model: claude-sonnet-4-5
 *       from: 2026-01-01                    # in force from this instant (UTC), until the next entry's `from` or `until`
 *       source: provider price page, read 2026-12-14
 *       rates: { input: "3", cache_read: "0.30", cache_write: "3.75", output: "15" }   # per 1,000,000 by default
 *     - provider: anthropic
 *       model: claude-sonnet-4-5
 *       when: { service_tier: batch }       # a price for usage that carries these attributes
 *       rates: { input: "1.50", output: "7.50" }
 *
 * Kirbege ships no prices. A provider's list price changes many times a year and differs by region, tier, cache
 * action and contract, so a catalog kept by someone else is a figure nobody at your company agreed to. The book is
 * yours, in your repository, and each figure Kirbege reports names the entry that priced it.
 *
 * Which entry prices an event:
 *   1. the provider and the model must match. `model` is the exact name, or a prefix ending in `*`
 *      (`claude-sonnet-4-5*` also prices `claude-sonnet-4-5-20250929`);
 *   2. every attribute under `when` must be on the event with that value;
 *   3. the event's time must be in force: `from` is included, `until` is not;
 *   4. of the entries left, the most specific wins: an exact model before a prefix, a longer prefix before a
 *      shorter one, then more `when` conditions before fewer.
 * Two entries that tie are never chosen between: the book is refused when it is read if they can be told to overlap
 * then (same provider, model and conditions, dates that overlap), and otherwise the event is reported as not priced,
 * with both entries named.
 *
 * Each entry has a version ID made from its terms (not from its `source` note), so a changed price is a new ID and
 * an old report still says which price it used.
 */
import { Decimal } from '../decimal.js';
import { z } from 'zod';
import { ConfigError } from '../config.js';
import { hash64 } from '../engine/ids.js';
import { parseTimestamp } from '../meter.js';
import { isoTime } from '../time.js';

const D = Decimal.clone({ precision: 50, toExpNeg: -40, toExpPos: 60 });

/** Rates are for this many units unless an entry says otherwise: providers quote per million tokens. */
export const DEFAULT_RATE_UNIT = '1000000';
/**
 * A rate may have this many digits before the decimal point and this many after it. With the limits on a quantity
 * (estimate.ts) every cost can then be worked out exactly; a longer rate is refused, never rounded.
 */
export const MAX_RATE_DIGITS = 15;
export const MAX_RATE_DECIMALS = 20;

const decimalInput = z.union([z.string().min(1), z.number()]);
const name = z.string().min(1).max(200);

export const priceBookSchema = z.strictObject({
  version: z.literal(1),
  /** Three lowercase letters: the currency the provider bills you in. */
  currency: z.string().regex(/^[a-z]{3}$/, 'three lowercase letters, such as usd'),
  prices: z.array(z.strictObject({
    provider: name,
    model: name,
    /** `2026-01-01` (midnight UTC) or a time with a zone. Left out: in force from the beginning. */
    from: z.string().min(1).optional(),
    /** Not included. Left out: in force until another entry takes over. */
    until: z.string().min(1).optional(),
    /** How many units the rates are for. Default 1,000,000. */
    per: decimalInput.optional(),
    /** Price per `per` units of each quantity (input, cache_read, cache_write, output, or any other name), in major units. */
    rates: z.record(name, decimalInput).refine((r) => Object.keys(r).length > 0, 'give at least one rate'),
    /** Attributes the usage must carry (service_tier: batch). */
    when: z.record(name, z.string().min(1).max(200)).optional(),
    /** Where the price comes from and when it was read. Kept with the entry; not part of its version. */
    source: z.string().max(500).optional(),
  })).min(1),
});

export type PriceBookFile = z.infer<typeof priceBookSchema>;

/** One entry, checked and ready to price with. */
export interface PriceVersion {
  /** `pv_` and 16 hex digits, from the entry's terms. */
  id: string;
  provider: string;
  /** The exact model, or the prefix without its `*`. */
  model: string;
  prefix: boolean;
  /** Milliseconds since the epoch; null = no limit on that side. */
  fromMs: number | null;
  untilMs: number | null;
  from?: string;
  until?: string;
  per: string;
  /** Exact decimal strings, by quantity name. */
  rates: Record<string, string>;
  when: Record<string, string>;
  source?: string;
  /** Where it is in the file, for messages: "prices[3]". */
  where: string;
}

export interface PriceBook {
  version: 1;
  currency: string;
  entries: PriceVersion[];
  /** The file it was read from, for messages. */
  source: string;
}

/** A rate or a unit as an exact decimal string. The schema has already refused a number that is not finite. */
function rate(value: string | number, where: string): string {
  const text = typeof value === 'number' ? String(value) : value.trim();
  // A YAML number such as 0.0000001 reaches here as 1e-7: read exactly, then written out in full. The exponent is
  // short, so writing it out in full is never more than a few hundred digits (1e999999999 would be a billion).
  if (!/^\d{1,40}(\.\d{1,40})?([eE][-+]?\d{1,3})?$/.test(text)) throw new ConfigError(`${where} must be a plain decimal number, zero or more, such as "0.30" (got "${String(value)}")`);
  const full = new D(text).toFixed();
  const s = full.includes('.') ? full.replace(/\.?0+$/, '') : full;
  const [whole = '', frac = ''] = s.split('.');
  if (whole.replace(/^0+/, '').length > MAX_RATE_DIGITS || frac.length > MAX_RATE_DECIMALS) {
    throw new ConfigError(`${where} is ${s}: at most ${MAX_RATE_DIGITS} digits before the decimal point and ${MAX_RATE_DECIMALS} after it`);
  }
  return s;
}

function instant(value: string, where: string): number {
  const v = value.trim();
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(v) ? parseTimestamp(`${v}T00:00:00Z`) : parseTimestamp(v);
  if (ms === null) throw new ConfigError(`${where}: "${value}" is not a date (2026-01-01, read as midnight UTC) or a time with a time zone (2026-01-01T00:00:00Z)`);
  return ms;
}

const sorted = (o: Record<string, string>) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]!]));

/** The ID of a price: its terms, written one way, hashed. The `source` note is left out. */
function versionId(currency: string, e: Omit<PriceVersion, 'id' | 'where' | 'source' | 'from' | 'until'>): string {
  return `pv_${hash64(JSON.stringify([currency, e.provider, e.model, e.prefix, e.fromMs, e.untilMs, e.per, sorted(e.rates), sorted(e.when)]))}`;
}

const overlap = (a: PriceVersion, b: PriceVersion) => (a.fromMs ?? -Infinity) < (b.untilMs ?? Infinity) && (b.fromMs ?? -Infinity) < (a.untilMs ?? Infinity);

/** Validates a parsed price book. Throws ConfigError with the entry's place in the file. */
export function parsePriceBook(raw: unknown, source = 'price book'): PriceBook {
  const result = priceBookSchema.safeParse(raw);
  if (!result.success) throw new ConfigError(`Invalid ${source}:\n${z.prettifyError(result.error)}`);
  const file = result.data;
  const entries = file.prices.map((p, i): PriceVersion => {
    const where = `${source}: prices[${i}]`;
    const provider = p.provider.trim().toLowerCase();
    const prefix = p.model.endsWith('*');
    const model = prefix ? p.model.slice(0, -1) : p.model;
    if (model.includes('*')) throw new ConfigError(`${where}.model: "${p.model}" may hold one *, at the end (a prefix)`);
    if (prefix && model === '') throw new ConfigError(`${where}.model: "*" would price every model of ${provider} alike; name a model or a prefix`);
    const fromMs = p.from === undefined ? null : instant(p.from, `${where}.from`);
    const untilMs = p.until === undefined ? null : instant(p.until, `${where}.until`);
    if (fromMs !== null && untilMs !== null && untilMs <= fromMs) throw new ConfigError(`${where}: until (${p.until}) must be after from (${p.from})`);
    const per = rate(p.per ?? DEFAULT_RATE_UNIT, `${where}.per`);
    // A power of ten, so dividing by it only moves the decimal point and a cost stays exact.
    if (!/^10{0,12}$/.test(per)) throw new ConfigError(`${where}.per is ${per}: it must be 1, 10, 100 and so on, up to 1000000000000 (rates are per ${DEFAULT_RATE_UNIT} when it is left out)`);
    const rates = Object.fromEntries(Object.entries(p.rates).map(([k, v]) => [k, rate(v, `${where}.rates.${k}`)]));
    const terms = { provider, model, prefix, fromMs, untilMs, per, rates, when: { ...(p.when ?? {}) } };
    return {
      id: versionId(file.currency, terms), ...terms, where,
      ...(fromMs !== null ? { from: isoTime(fromMs) } : {}), ...(untilMs !== null ? { until: isoTime(untilMs) } : {}),
      ...(p.source !== undefined ? { source: p.source } : {}),
    };
  });
  // Same provider, model pattern and conditions: these would tie on every event, so their dates must tell them apart.
  // An entry with no `until` ends where the next one of its kind begins.
  const kinds = new Map<string, PriceVersion[]>();
  for (const e of entries) {
    const key = JSON.stringify([e.provider, e.model, e.prefix, sorted(e.when)]);
    const list = kinds.get(key);
    if (list) list.push(e); else kinds.set(key, [e]);
  }
  for (const list of kinds.values()) {
    list.sort((a, b) => (a.fromMs ?? -Infinity) - (b.fromMs ?? -Infinity));
    for (let i = 0; i + 1 < list.length; i++) {
      const a = list[i]!, b = list[i + 1]!;
      if (a.fromMs === b.fromMs) throw new ConfigError(`${a.where} and ${b.where} price the same model under the same conditions from the same time: remove one, or give each its own \`from\``);
      // Open-ended and followed by another: the later one takes over from its `from`.
      if (a.untilMs === null) continue;
      if (overlap(a, b)) throw new ConfigError(`${a.where} (until ${a.until}) and ${b.where} (from ${b.from}) are both in force for a time: an event in it would have two prices`);
    }
  }
  return { version: 1, currency: file.currency, entries, source };
}

export interface PriceQuery {
  provider: string;
  model: string;
  /** Milliseconds since the epoch. */
  timeMs: number;
  attributes?: Readonly<Record<string, string>>;
}

export type PriceLookup =
  | { priced: true; version: PriceVersion }
  /** no_price: no entry for this provider and model (under these attributes). not_in_force: there is one, at another time. */
  | { priced: false; reason: 'no_price' | 'not_in_force' }
  | { priced: false; reason: 'ambiguous'; between: [string, string] };

/** The entry in force for one event, by the rules at the top of this file. */
export function priceAt(book: PriceBook, q: PriceQuery): PriceLookup {
  const provider = q.provider.toLowerCase();
  const matches = book.entries.filter((e) => e.provider === provider
    && (e.prefix ? q.model.startsWith(e.model) : q.model === e.model)
    && Object.entries(e.when).every(([k, v]) => q.attributes?.[k] === v));
  if (matches.length === 0) return { priced: false, reason: 'no_price' };
  // An open-ended entry is in force until a later entry of its own kind begins.
  const endOf = (e: PriceVersion): number => {
    if (e.untilMs !== null) return e.untilMs;
    let end = Infinity;
    for (const o of matches) {
      if (o !== e && o.prefix === e.prefix && o.model === e.model && JSON.stringify(sorted(o.when)) === JSON.stringify(sorted(e.when))
        && o.fromMs !== null && o.fromMs > (e.fromMs ?? -Infinity) && o.fromMs < end) end = o.fromMs;
    }
    return end;
  };
  const inForce = matches.filter((e) => (e.fromMs ?? -Infinity) <= q.timeMs && q.timeMs < endOf(e));
  if (inForce.length === 0) return { priced: false, reason: 'not_in_force' };
  // Exact before prefix, a longer prefix before a shorter, more conditions before fewer.
  const rank = (e: PriceVersion): [number, number, number] => [e.prefix ? 0 : 1, e.model.length, Object.keys(e.when).length];
  const cmp = (a: PriceVersion, b: PriceVersion) => { const x = rank(a), y = rank(b); return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]; };
  inForce.sort((a, b) => cmp(a, b) || a.id.localeCompare(b.id));
  const best = inForce[0]!;
  const next = inForce[1];
  if (next && cmp(best, next) === 0) return { priced: false, reason: 'ambiguous', between: [best.id, next.id] };
  return { priced: true, version: best };
}
