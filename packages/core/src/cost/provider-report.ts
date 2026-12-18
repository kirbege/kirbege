/**
 * A model provider's own usage and cost report, read from a file the customer saved.
 *
 * The file is the response of the provider's documented reporting endpoint, saved as it came: one page, several pages
 * in a JSON array, or one page a line. Kirbege does not fetch it: the customer runs the request with their own key
 * (docs/costs.md has the commands), so no key reaches Kirbege and nothing is sent anywhere.
 *
 * Shapes read, each written from the provider's API reference as read on 2026-12-14, none checked against a live
 * account:
 *   - OpenAI `GET /v1/organization/usage/completions` and `GET /v1/organization/costs`
 *   - Anthropic `GET /v1/organizations/analytics/usage` and `/analytics/cost`
 *   - Anthropic `GET /v1/organizations/usage_report/messages` and `/cost_report` (labelled legacy by Anthropic)
 *
 * What is kept and what is not:
 *   - token counts become the same four classes as the customer's own records (tokens.ts), from the report's own
 *     non-overlapping fields, so the two can be set side by side;
 *   - money becomes an exact decimal in major units. Anthropic reports cents as a decimal string. OpenAI reports a
 *     JSON number and its reference does not state the unit: it is read as major units (dollars);
 *   - dimensions that say where usage ran are kept (KEPT_DIMENSIONS). Dimensions that name a person, a key or a
 *     session are not carried into any output; the file's summary lists which were present;
 *   - a row is never dropped: one that cannot be read stops the run and is named.
 */
import { Decimal } from '../decimal.js';
import { ConfigError } from '../config.js';
import { hash64 } from '../engine/ids.js';
import type { TokenClass } from './tokens.js';

const D = Decimal.clone({ precision: 80, toExpNeg: -60, toExpPos: 80 });

/** The model providers whose own reports are read. A list of its own: a model provider is never a billing source. */
export const COST_PROVIDER_IDS = ['openai', 'anthropic'] as const;
export type CostProviderId = (typeof COST_PROVIDER_IDS)[number];

export interface CostProviderInfo {
  name: string;
  /**
   * Days after the end of a calendar month (UTC) until which the provider says that month's values can still change.
   * Null: the provider documents no such time, so nothing is called settled or provisional on its word.
   */
  settlesDaysAfterMonthEnd: number | null;
  /** What the provider's cost figure leaves out, in its own documentation's terms. */
  costExcludes: string;
  /** Where each statement comes from. `docs`: read in the provider's documentation, not checked against an account. */
  basis: 'docs';
  read: string;
}

export const COST_PROVIDERS: Record<CostProviderId, CostProviderInfo> = {
  openai: {
    name: 'OpenAI', settlesDaysAfterMonthEnd: null, basis: 'docs', read: '2026-12-14',
    costExcludes: 'OpenAI\'s reference does not say what the cost figure leaves out, nor the unit of the amount (read as dollars)',
  },
  anthropic: {
    name: 'Anthropic', settlesDaysAfterMonthEnd: 7, basis: 'docs', read: '2026-12-14',
    costExcludes: 'after discounts and before credits; Priority Tier commitment fees are billed outside it',
  },
};

export type ProviderReportKind = 'usage' | 'cost';
export type ProviderReportFormat = 'openai' | 'anthropic_analytics' | 'anthropic_legacy';

/** Dimensions carried into a row's `scope`: where the usage ran. Never who ran it. */
export const KEPT_DIMENSIONS = ['project', 'service_tier', 'context_window', 'batch', 'inference_geo', 'speed', 'product'] as const;

interface ReportedRowBase {
  provider: CostProviderId;
  /** The bucket: start included, end not. ISO-8601, UTC. */
  start: string;
  end: string;
  /** Null when the report is not grouped by model, or the cost is not for a model. */
  model: string | null;
  scope: Record<string, string>;
  /** "usage.json: page 1, bucket 3, row 2". */
  ref: string;
  /** The same row read again has the same key; `print` says whether its values are the same too. */
  key: string;
  print: string;
}

export interface ReportedUsageRow extends ReportedRowBase {
  /** Token classes that do not overlap, and anything else counted (web_search_requests). Zero counts left out. */
  quantities: Record<string, string>;
  requests?: string;
  /**
   * OpenAI's counts of a row's audio and image tokens, under its own names, where they are not zero. Its reference
   * does not say whether they are a part of input_tokens and output_tokens or beside them, so they are in no class:
   * they are carried so a reader is told of them, never added.
   */
  byKind?: Record<string, string>;
}

export interface ReportedCostRow extends ReportedRowBase {
  /** Lower case. */
  currency: string;
  /** Major units, exact. May be negative: a provider can report an adjustment. */
  amount: string;
  /** At list price, before discounts, where the provider reports it. */
  listAmount?: string;
  /** What the money is for, in the provider's words: a cost type or a line item. */
  kind: string | null;
  tokenClass?: TokenClass;
  quantity?: string;
  quantityUnit?: string;
  description?: string;
}

export interface ProviderReportFile {
  kind: ProviderReportKind;
  provider: CostProviderId;
  format: ProviderReportFormat;
  source: string;
  pages: number;
  usage: ReportedUsageRow[];
  cost: ReportedCostRow[];
  /** Anthropic's watermark: usage after it is missing or partial. */
  refreshedAt?: string;
  /**
   * The time the report's buckets cover, joined where they touch, those with no rows too. Left out for Anthropic's
   * analytics report, which lists rows and not buckets. `listsEmpty`: at least one bucket has no rows, so a quiet day
   * is listed and not left out. (Neither provider's reference says which it does, as read on 2026-12-16.)
   */
  covered?: { stretches: { start: string; end: string }[]; listsEmpty: boolean };
  /** The last page says more pages follow: the file is not the whole answer. */
  moreFollow: boolean;
  /** Dimensions the file is grouped by that are not carried (they name a person, a key or a session). */
  notKept: string[];
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };
const isObj = (v: Json | undefined): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Pages from a file: one JSON value (a page or an array of pages), or one page a line. */
function pagesOf(text: string, source: string): Obj[] {
  const body = text.replace(/^\uFEFF/, '').trim();
  if (!body) throw new ConfigError(`${source} is empty`);
  let values: Json[];
  try {
    const one = JSON.parse(body) as Json;
    values = Array.isArray(one) ? one : [one];
  } catch {
    values = body.split('\n').map((l) => l.trim()).filter(Boolean).map((line, i) => {
      try { return JSON.parse(line) as Json; } catch (err) { throw new ConfigError(`${source}: line ${i + 1} is not JSON (${(err as Error).message}). The file should be the provider's response as it came: one page, an array of pages, or one page a line`); }
    });
  }
  return values.map((v, i) => {
    if (!isObj(v)) throw new ConfigError(`${source}: page ${i + 1} is not an object. The file should be the provider's response as it came`);
    return v;
  });
}

function formatOf(page: Obj, source: string): ProviderReportFormat {
  if (page.object === 'page' && Array.isArray(page.data)) return 'openai';
  if (Array.isArray(page.data) && 'has_more' in page) {
    const first = page.data.find(isObj);
    return first && Array.isArray(first.results) ? 'anthropic_legacy' : 'anthropic_analytics';
  }
  if (isObj(page.error)) throw new ConfigError(`${source} holds the provider's error response, not a report: ${String((page.error as Obj).message ?? (page.error as Obj).type ?? 'error')}`.slice(0, 300));
  throw new ConfigError(`${source} is not a usage or cost report Kirbege reads. It reads the saved response of OpenAI's /v1/organization/usage/completions and /v1/organization/costs, and of Anthropic's /v1/organizations/analytics/usage, /analytics/cost, /usage_report/messages and /cost_report`);
}

const ANTHROPIC_TOKEN_CLASS: Record<string, TokenClass> = {
  uncached_input_tokens: 'input', cache_read_input_tokens: 'cache_read', output_tokens: 'output',
  'cache_creation.ephemeral_1h_input_tokens': 'cache_write', 'cache_creation.ephemeral_5m_input_tokens': 'cache_write',
};
const OPENAI_TOKEN_CLASS: Record<string, TokenClass> = {
  input: 'input', output: 'output', input_cached: 'cache_read', input_cache_write_30m: 'cache_write', input_cache_write_12h: 'cache_write',
};
/** OpenAI's counts of audio and image tokens: input_audio_tokens, input_cached_image_tokens, output_audio_tokens, ... */
const OPENAI_BY_KIND = /^(input|output)_(cached_)?(audio|image)_tokens$/;
/** The provider's name for a kept dimension. */
const DIMENSION_NAMES: Record<string, (typeof KEPT_DIMENSIONS)[number]> = {
  project_id: 'project', workspace_id: 'project', service_tier: 'service_tier', context_window: 'context_window', batch: 'batch',
  inference_geo: 'inference_geo', speed: 'speed', product: 'product',
};
/** Keys of a row that are neither a dimension nor to be reported as one that was not kept. */
const NOT_DIMENSIONS = new Set(['object', 'model', 'cache_creation', 'server_tool_use', 'cost_type', 'token_type', 'line_item', 'description', 'amount', 'currency', 'quantity', 'quantity_unit', 'results']);

class Reader {
  readonly notKept = new Set<string>();
  readonly buckets: { start: string; end: string }[] = [];
  listsEmpty = false;
  constructor(readonly source: string, readonly provider: CostProviderId, readonly kind: ProviderReportKind) {}

  bucket(start: string, end: string, rows: number): void {
    this.buckets.push({ start, end });
    if (rows === 0) this.listsEmpty = true;
  }

  fail(where: string, message: string): never { throw new ConfigError(`${where}: ${message}`); }

  count(v: Json | undefined, what: string, where: string): Decimal | undefined {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) this.fail(where, `${what} is ${JSON.stringify(v)}, not a whole count`);
    return new D(v as number);
  }

  time(v: Json | undefined, what: string, where: string): string {
    const ms = typeof v === 'number' && Number.isSafeInteger(v) ? v * 1000 : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(v) ? Date.parse(v) : Number.NaN;
    if (!Number.isFinite(ms)) this.fail(where, `${what} is ${JSON.stringify(v ?? null)}, not a time (Unix seconds for OpenAI, RFC 3339 with a zone for Anthropic)`);
    return new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
  }

  /** The kept dimensions of a row, and a note of any other that has a value. */
  scope(dims: Obj): Record<string, string> {
    const scope: Record<string, string> = {};
    for (const [k, v] of Object.entries(dims)) {
      if (v === null || v === undefined || NOT_DIMENSIONS.has(k)) continue;
      const name = DIMENSION_NAMES[k];
      if (name && (typeof v === 'string' || typeof v === 'boolean')) scope[name] = String(v);
      else if (typeof v !== 'number') this.notKept.add(k);
    }
    return scope;
  }

  base(start: string, end: string, dims: Obj, values: unknown, ref: string): ReportedRowBase {
    if (end <= start) this.fail(ref, `the bucket ends (${end}) at or before it starts (${start})`);
    const model = dims.model === null || dims.model === undefined ? null : typeof dims.model === 'string' ? dims.model : this.fail(ref, `model is ${JSON.stringify(dims.model)}, not a name`);
    const scope = this.scope(dims);
    // Every dimension is in the key, kept or not, so two rows that differ only in one that is not carried stay two rows.
    const identity = Object.entries(dims).filter(([k, v]) => v !== null && (!NOT_DIMENSIONS.has(k) || ['cost_type', 'token_type', 'line_item', 'description'].includes(k)) && typeof v !== 'number').sort(([a], [b]) => (a < b ? -1 : 1));
    return {
      provider: this.provider, start, end, model, scope, ref,
      key: hash64(JSON.stringify([this.provider, this.kind, start, end, model, identity])),
      print: hash64(JSON.stringify(values)),
    };
  }

  usageRow(start: string, end: string, dims: Obj, classes: Partial<Record<string, Decimal | undefined>>, requests: Decimal | undefined, ref: string, byKind: Record<string, string> = {}): ReportedUsageRow {
    const quantities: Record<string, string> = {};
    for (const [k, v] of Object.entries(classes)) if (v && !v.isZero()) quantities[k] = v.toFixed();
    const kinds = Object.keys(byKind).length > 0;
    return {
      ...this.base(start, end, dims, [quantities, requests?.toFixed() ?? null, ...(kinds ? [byKind] : [])], ref), quantities,
      ...(requests ? { requests: requests.toFixed() } : {}), ...(kinds ? { byKind } : {}),
    };
  }
}

/** Stretches of time in order, joined where they touch or overlap. */
export function joinStretches(stretches: Iterable<{ start: string; end: string }>): { start: string; end: string }[] {
  const out: { start: string; end: string }[] = [];
  for (const s of [...stretches].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const last = out.at(-1);
    if (last && Date.parse(s.start) <= Date.parse(last.end)) { if (Date.parse(s.end) > Date.parse(last.end)) last.end = s.end; }
    else out.push({ start: s.start, end: s.end });
  }
  return out;
}

function openai(r: Reader, pages: Obj[], out: ProviderReportFile): void {
  pages.forEach((page, p) => {
    (page.data as Json[]).forEach((bucket, b) => {
      const where = `${r.source}: page ${p + 1}, bucket ${b + 1}`;
      if (!isObj(bucket) || !Array.isArray(bucket.results)) r.fail(where, 'not a bucket with results');
      const bk = bucket as Obj;
      const start = r.time(bk.start_time, 'start_time', where);
      const end = r.time(bk.end_time, 'end_time', where);
      r.bucket(start, end, (bk.results as Json[]).length);
      (bk.results as Json[]).forEach((row, i) => {
        const ref = `${where}, row ${i + 1}`;
        if (!isObj(row)) r.fail(ref, 'not an object');
        const x = row as Obj;
        const object = typeof x.object === 'string' ? x.object : '';
        if (r.kind === 'usage') {
          if (object !== 'organization.usage.completions.result') r.fail(ref, `this is ${object ? `"${object}"` : 'not a usage row'}. As usage, Kirbege reads the response of /v1/organization/usage/completions${object === 'organization.costs.result' ? ': pass this file as the provider\'s cost' : ''}`);
          const input = r.count(x.input_tokens, 'input_tokens', ref);
          const cached = r.count(x.input_cached_tokens, 'input_cached_tokens', ref) ?? new D(0);
          const write = r.count(x.input_cache_write_tokens, 'input_cache_write_tokens', ref) ?? new D(0);
          // The report's own uncached count when it has one. Otherwise what is left of input_tokens, which OpenAI
          // documents as "including cached and cache-write tokens".
          let uncached = r.count(x.input_uncached_tokens, 'input_uncached_tokens', ref);
          if (uncached === undefined && input !== undefined) {
            uncached = input.minus(cached).minus(write);
            if (uncached.isNegative()) r.fail(ref, `input_tokens is ${input.toFixed()}, less than its cached (${cached.toFixed()}) and cache-write (${write.toFixed()}) tokens together`);
          }
          const byKind: Record<string, string> = {};
          for (const name of Object.keys(x).sort()) {
            if (!OPENAI_BY_KIND.test(name)) continue;
            const v = r.count(x[name], name, ref);
            if (v && !v.isZero()) byKind[name] = v.toFixed();
          }
          out.usage.push(r.usageRow(start, end, x, { input: uncached, cache_read: cached, cache_write: write, output: r.count(x.output_tokens, 'output_tokens', ref) }, r.count(x.num_model_requests, 'num_model_requests', ref), ref, byKind));
        } else {
          if (object !== 'organization.costs.result') r.fail(ref, `this is ${object ? `"${object}"` : 'not a cost row'}. As cost, Kirbege reads the response of /v1/organization/costs${object.startsWith('organization.usage.') ? ': pass this file as the provider\'s usage' : ''}`);
          const amount = isObj(x.amount) ? x.amount : r.fail(ref, 'no amount');
          if (typeof amount.value !== 'number' || !Number.isFinite(amount.value)) r.fail(ref, `amount.value is ${JSON.stringify(amount.value ?? null)}, not a number`);
          if (typeof amount.currency !== 'string' || !/^[A-Za-z]{3}$/.test(amount.currency)) r.fail(ref, `amount.currency is ${JSON.stringify(amount.currency ?? null)}, not a currency code`);
          const value = new D(String(amount.value)).toFixed();
          const unit = typeof x.quantity_unit === 'string' ? x.quantity_unit : undefined;
          const quantity = typeof x.quantity === 'number' && Number.isFinite(x.quantity) ? new D(String(x.quantity)).times(unit === '1000_tokens' ? 1000 : 1).toFixed() : undefined;
          const tokenClass = typeof x.token_type === 'string' ? OPENAI_TOKEN_CLASS[x.token_type] : undefined;
          out.cost.push({
            ...r.base(start, end, x, [value, amount.currency, quantity ?? null], ref),
            currency: (amount.currency as string).toLowerCase(), amount: value, kind: typeof x.line_item === 'string' ? x.line_item : null,
            ...(tokenClass ? { tokenClass } : {}), ...(quantity !== undefined ? { quantity, ...(unit ? { quantityUnit: unit === '1000_tokens' ? 'tokens' : unit } : {}) } : {}),
          });
        }
      });
    });
  });
}

function anthropic(r: Reader, pages: Obj[], format: ProviderReportFormat, out: ProviderReportFile): void {
  const cents = (v: Json | undefined, what: string, ref: string): string => {
    if (typeof v !== 'string' || !/^-?\d+(\.\d+)?$/.test(v)) r.fail(ref, `${what} is ${JSON.stringify(v ?? null)}, not a decimal string`);
    return new D(v as string).div(100).toFixed();
  };
  const row = (start: string, end: string, dims: Obj, values: Obj, ref: string) => {
    if (r.kind === 'usage') {
      if (!('uncached_input_tokens' in values)) r.fail(ref, `no uncached_input_tokens: not a usage row${'amount' in values ? '. This looks like a cost report: pass this file as the provider\'s cost' : ''}`);
      const creation = isObj(values.cache_creation) ? values.cache_creation : {};
      const write = (r.count(creation.ephemeral_5m_input_tokens, 'cache_creation.ephemeral_5m_input_tokens', ref) ?? new D(0)).plus(r.count(creation.ephemeral_1h_input_tokens, 'cache_creation.ephemeral_1h_input_tokens', ref) ?? new D(0));
      const tools = isObj(values.server_tool_use) ? values.server_tool_use : {};
      out.usage.push(r.usageRow(start, end, dims, {
        input: r.count(values.uncached_input_tokens, 'uncached_input_tokens', ref), cache_read: r.count(values.cache_read_input_tokens, 'cache_read_input_tokens', ref), cache_write: write,
        output: r.count(values.output_tokens, 'output_tokens', ref), web_search_requests: r.count(tools.web_search_requests, 'server_tool_use.web_search_requests', ref),
      }, r.count(values.requests, 'requests', ref), ref));
    } else {
      if (!('amount' in values)) r.fail(ref, `no amount: not a cost row${'uncached_input_tokens' in values ? '. This looks like a usage report: pass this file as the provider\'s usage' : ''}`);
      const amount = cents(values.amount, 'amount', ref);
      const currency = typeof values.currency === 'string' && /^[A-Za-z]{3}$/.test(values.currency) ? values.currency.toLowerCase() : r.fail(ref, `currency is ${JSON.stringify(values.currency ?? null)}, not a currency code`);
      const listAmount = values.list_amount === undefined || values.list_amount === null ? undefined : cents(values.list_amount, 'list_amount', ref);
      const tokenClass = typeof dims.token_type === 'string' ? ANTHROPIC_TOKEN_CLASS[dims.token_type] : undefined;
      out.cost.push({
        ...r.base(start, end, dims, [amount, currency, listAmount ?? null], ref), currency, amount, ...(listAmount !== undefined ? { listAmount } : {}),
        kind: typeof dims.cost_type === 'string' ? dims.cost_type : null, ...(tokenClass ? { tokenClass } : {}),
        ...(typeof dims.description === 'string' ? { description: dims.description.slice(0, 300) } : {}),
      });
    }
  };
  pages.forEach((page, p) => {
    if (typeof page.data_refreshed_at === 'string') {
      const at = r.time(page.data_refreshed_at, 'data_refreshed_at', `${r.source}: page ${p + 1}`);
      // Of several pages, the earliest watermark is the one every page is good up to.
      if (out.refreshedAt === undefined || at < out.refreshedAt) out.refreshedAt = at;
    }
    (page.data as Json[]).forEach((item, b) => {
      const where = `${r.source}: page ${p + 1}, ${format === 'anthropic_legacy' ? 'bucket' : 'row'} ${b + 1}`;
      if (!isObj(item)) r.fail(where, 'not an object');
      const it = item as Obj;
      const start = r.time(it.starting_at, 'starting_at', where);
      const end = r.time(it.ending_at, 'ending_at', where);
      if (Array.isArray(it.results)) {
        r.bucket(start, end, it.results.length);
        it.results.forEach((res, i) => {
          const ref = `${where}, row ${i + 1}`;
          if (!isObj(res)) r.fail(ref, 'not an object');
          row(start, end, res as Obj, res as Obj, ref);
        });
      } else {
        const values = r.kind === 'usage' ? it.usage : it.cost;
        if (!isObj(values)) r.fail(where, `no ${r.kind} object${isObj(r.kind === 'usage' ? it.cost : it.usage) ? `. This looks like a ${r.kind === 'usage' ? 'cost' : 'usage'} report: pass this file as the provider's ${r.kind === 'usage' ? 'cost' : 'usage'}` : ''}`);
        row(start, end, isObj(it.group) ? it.group : {}, values as Obj, where);
      }
    });
  });
}

/** Read one saved report. `kind` says what the caller was told the file is; a file of the other kind is refused. */
export function parseProviderReport(text: string, source: string, kind: ProviderReportKind): ProviderReportFile {
  const pages = pagesOf(text, source);
  const formats = [...new Set(pages.map((p) => formatOf(p, source)))];
  // An Anthropic page with no rows reads as either of its two shapes: the pages that have rows decide.
  const format = formats.length === 1 ? formats[0]! : formats.filter((f) => f !== 'anthropic_analytics').length === 1 && !formats.includes('openai') ? 'anthropic_legacy' : undefined;
  if (!format) throw new ConfigError(`${source} holds pages of different reports (${formats.join(', ')}): pass one report a file`);
  const provider: CostProviderId = format === 'openai' ? 'openai' : 'anthropic';
  const last = pages[pages.length - 1]!;
  const out: ProviderReportFile = { kind, provider, format, source, pages: pages.length, usage: [], cost: [], moreFollow: last.has_more === true, notKept: [] };
  const reader = new Reader(source, provider, kind);
  if (format === 'openai') openai(reader, pages, out);
  else anthropic(reader, pages, format, out);
  out.notKept = [...reader.notKept].sort();
  if (reader.buckets.length > 0) out.covered = { stretches: joinStretches(reader.buckets), listsEmpty: reader.listsEmpty };
  return out;
}
