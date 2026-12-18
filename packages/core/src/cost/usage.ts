/**
 * AI usage records: one request to a model, with who it was for and what it consumed, read from the usage export
 * you already have (a gateway's spend log, your own table) with a mapping.
 *
 *   columns:
 *     id: request_id
 *     timestamp: startTime
 *     provider: '"openai"'            # a text in quotes, or a column
 *     model: model
 *     customer: end_user
 *     feature: metadata.feature       # a field inside a JSON column
 *   tokens:
 *     input: prompt_tokens
 *     cacheRead: cached_tokens
 *     output: completion_tokens
 *
 * Each value is an expression in the language of `ledgerColumns` (ledger-columns.ts), never evaluated as code.
 *
 * What is different from the billing ledger (reconcile.ts), and why this is its own reader:
 *   - a row with no customer is kept. It is usage nobody is billed for (your own team, a background job), and that
 *     is exactly what a cost figure must not lose. It is reported as unattributed;
 *   - the quantity is several counts, turned into classes that do not overlap (tokens.ts);
 *   - provider, model, project, feature and environment are read, and what a row cannot say is left out, not guessed.
 *
 * What is the same: a time with no zone is refused, an empty cell is never zero, and a row that cannot be read
 * stops the run with its place in the file. A row that is silently skipped would make every total wrong without a
 * sign of it.
 */
import { ConfigError } from '../config.js';
import { columnRefs, evalColumnExpr, headerIndex, LedgerValueError, objectGetter, parseColumnExpr, type CellGetter, type ColumnExpr } from '../ledger-columns.js';
import { parseTimestamp } from '../meter.js';
import { normalizeSqlTimestamp, rowWidthProblem, splitCsvLine, splitTsvLine } from '../reconcile.js';
import type { AttributionKey } from './config.js';
import { normalizeTokenCounts, quantityText, TokenCountError, tokenConventionFor, type RawTokenCounts, type TokenClass, type TokenConvention } from './tokens.js';


export interface AiUsageRecord {
  /** The request's own ID, when the export has one: a record read twice under one ID is counted once. */
  id?: string;
  /** ISO-8601 with a zone. */
  timestamp: string;
  /** Lower case: openai, anthropic, ... */
  provider: string;
  /** As the provider names it. */
  model: string;
  /** Left out when the row names no customer: unattributed usage. */
  customer?: string;
  project?: string;
  feature?: string;
  environment?: string;
  /** What was consumed, by quantity name: the token classes, and anything else the provider prices. Exact decimals. */
  quantities: Record<string, string>;
  /** The token counts the mapping reads and this row gives none of: not reported, which is not zero. */
  notReported?: TokenClass[];
  /** The provider may report reasoning tokens beside this row's output count, and the mapping does not read them. */
  reasoningNotRead?: true;
  /** The provider's input count includes the cached tokens, and the mapping does not say how many those were: all of it reads as full-price input. */
  cachedNotRead?: true;
  /** What a price may depend on besides the model (service_tier, region). */
  attributes?: Record<string, string>;
  /** Where the record came from: "usage.csv: row 12". */
  ref: string;
}

/** How records are read from an export. Every string is a column expression unless said otherwise. */
export interface AiUsageMapping {
  columns: Partial<Record<'id' | 'timestamp' | AttributionKey, string>>;
  /** Raw token counts, before the convention is applied. */
  tokens?: Partial<Record<keyof RawTokenCounts, string>>;
  /** Other quantities the provider prices, by the name the price book uses (web_search_requests: searches). */
  quantities?: Record<string, string>;
  /** Attributes a price may depend on (service_tier: tier). */
  attributes?: Record<string, string>;
  /**
   * How raw token counts become classes, per provider (lower case), for providers whose documentation Kirbege does
   * not carry, or to override it. Not expressions.
   */
  conventions?: Record<string, TokenConvention>;
}

/** What a whole read found out about the mapping, filled in when the last record has been taken. */
export interface AiUsageFound {
  /** Mapped fields that had a value in no row, as the mapping wrote them ("tokens.cacheRead: usage.cache_tokens"). */
  neverSet: string[];
}

type Field = 'id' | 'timestamp' | AttributionKey;
interface Compiled {
  columns: Partial<Record<Field, ColumnExpr>>;
  tokens: Partial<Record<keyof RawTokenCounts, ColumnExpr>>;
  quantities: [string, ColumnExpr][];
  attributes: [string, ColumnExpr][];
  text: Map<ColumnExpr, string>;
  conventions: Map<string, TokenConvention>;
}

const TOKEN_FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning'] as const;
/** The class each raw count is read for. Reasoning tokens are a part of the output: alone, they do not say what it was. */
const CLASS_OF = { input: 'input', cacheRead: 'cache_read', cacheWrite: 'cache_write', output: 'output' } as const;

/** The quantities a mapping reads, by the price book's names: a rate for any other charges for something nobody looked at. */
export function mappedQuantities(mapping: AiUsageMapping): string[] {
  return [...(Object.keys(CLASS_OF) as (keyof typeof CLASS_OF)[]).filter((f) => mapping.tokens?.[f] !== undefined).map((f) => CLASS_OF[f]), ...Object.keys(mapping.quantities ?? {})];
}

function compile(mapping: AiUsageMapping): Compiled {
  const text = new Map<ColumnExpr, string>();
  const expr = (src: string, where: string) => { const e = parseColumnExpr(src, where); text.set(e, `${where}: ${src}`); return e; };
  const columns: Compiled['columns'] = {};
  for (const [k, v] of Object.entries(mapping.columns)) if (v !== undefined) columns[k as Field] = expr(v, `columns.${k}`);
  // The two every record needs. A missing one is said once, here, not on every row.
  columns.timestamp ??= expr('timestamp', 'columns.timestamp');
  columns.model ??= expr('model', 'columns.model');
  if (!columns.provider) throw new ConfigError('columns.provider is missing: name the column that holds the model provider, or write it as a text in quotes (provider: \'"openai"\')');
  const tokens: Compiled['tokens'] = {};
  for (const f of TOKEN_FIELDS) { const v = mapping.tokens?.[f]; if (v !== undefined) tokens[f] = expr(v, `tokens.${f}`); }
  const quantities = Object.entries(mapping.quantities ?? {}).map(([k, v]) => [k, expr(v, `quantities.${k}`)] as [string, ColumnExpr]);
  for (const [k] of quantities) if ((['input', 'cache_read', 'cache_write', 'output'] as string[]).includes(k)) throw new ConfigError(`quantities.${k}: "${k}" is a token class; map its raw count under tokens instead, so the provider's convention is applied`);
  if (Object.keys(tokens).length === 0 && quantities.length === 0) throw new ConfigError('nothing to count: map at least one of tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite, or a quantity');
  const attributes = Object.entries(mapping.attributes ?? {}).map(([k, v]) => [k, expr(v, `attributes.${k}`)] as [string, ColumnExpr]);
  // A Map: a provider's name comes from the data, and one such as "constructor" must find nothing here.
  const conventions = new Map(Object.entries(mapping.conventions ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  return { columns, tokens, quantities, attributes, text, conventions };
}

/** Every line of an export as a way to read its cells: CSV or TSV with a header row, or JSON Lines. */
function* rows(lines: Iterable<string>, source: string, mapped: Map<ColumnExpr, string>): Generator<{ cell: CellGetter; where: string }> {
  let header: ReturnType<typeof headerIndex> | null = null;
  let names: string[] = [];
  let tsv = false;
  let json: boolean | null = null;
  let n = 0;
  for (const raw of lines) {
    // Spaces, a carriage return and a byte-order mark at either end go. Tabs stay: in a tab-separated row an empty
    // first or last cell is a tab at the end of the line, and taking it away moves every other cell one column over.
    const line = raw.replace(/^[ \r\uFEFF]+|[ \r\uFEFF]+$/g, '');
    if (!line.trim()) continue;
    if (json === null) {
      json = line.trimStart().startsWith('{');
      if (!json) {
        tsv = line.trim().includes('\t');
        names = tsv ? splitTsvLine(line) : splitCsvLine(line);
        header = headerIndex(names);
        // A mapped column the file does not have: said once, with the columns it does have. Left unchecked, a misspelt
        // customer column would read every row as unattributed and a misspelt count as not reported.
        for (const [e, text] of mapped) {
          const missing = columnRefs(e).find((name) => !header!.has(name));
          if (missing !== undefined) throw new ConfigError(`${source} has no column "${missing}" (${text}). Its columns: ${names.join(', ')}`);
        }
        continue;
      }
    }
    n++;
    const where = `${source}: row ${n}`;
    if (json) {
      let row: Record<string, unknown>;
      try { row = JSON.parse(line) as Record<string, unknown>; } catch { throw new ConfigError(`${where}: not valid JSON`); }
      if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new ConfigError(`${where}: not a JSON object`);
      yield { cell: objectGetter(row), where };
    } else {
      const cells = tsv ? splitTsvLine(line) : splitCsvLine(line);
      const width = rowWidthProblem(line, cells, names, tsv);
      if (width) throw new ConfigError(`${where}: ${width}`);
      const h = header!;
      yield { cell: (name) => { const c = h.index(name); return c === undefined ? undefined : cells[c]; }, where };
    }
  }
  if (json === null) throw new ConfigError(`${source} is empty`);
  // An export that returned nothing would cost nothing and keep every budget: said, never reported as a cost of 0.
  if (n === 0) throw new ConfigError(`${source} has a header and no rows: the export returned nothing, so there is no cost to estimate. Check the query's dates and conditions`);
}

/**
 * Reads AI usage records from the lines of an export. Lazy: a caller that adds records up as they come never holds
 * the file. Throws ConfigError, with the row, on the first row that cannot be read.
 */
export function* aiUsageRecords(lines: Iterable<string>, source: string, mapping: AiUsageMapping, found?: AiUsageFound): Generator<AiUsageRecord> {
  let c: Compiled;
  try { c = compile(mapping); } catch (err) {
    if (err instanceof ConfigError) throw new ConfigError(`${source}: ${err.message}`);
    throw err;
  }
  // The mapped fields no row has had a value for yet. One left at the end is either a field the period never used
  // or a misspelling, and only the header of a CSV can tell the two apart: a field inside a JSON value cannot.
  const never = new Set<ColumnExpr>(c.text.keys());
  let any = false;
  for (const { cell, where } of rows(lines, source, c.text)) {
    any = true;
    const read = (e: ColumnExpr | undefined): string | undefined => {
      if (!e) return undefined;
      try {
        const v = evalColumnExpr(e, cell);
        if (v !== undefined && never.size > 0) never.delete(e);
        return v;
      } catch (err) {
        if (err instanceof LedgerValueError) throw new ConfigError(`${where}: ${c.text.get(e)}: ${err.message}`);
        throw err;
      }
    };
    const need = (f: Field): string => {
      const v = read(c.columns[f]);
      if (v === undefined) throw new ConfigError(`${where}: no ${f} (${c.text.get(c.columns[f]!)})`);
      return v;
    };
    const rawTime = need('timestamp');
    const timestamp = normalizeSqlTimestamp(rawTime);
    if (parseTimestamp(timestamp) === null) throw new ConfigError(`${where}: timestamp "${rawTime}" is not a time with a time zone (2026-01-15T12:00:00Z). A time with no zone is a guess: add it in the mapping (timestamp: col + "Z") when the column holds UTC`);
    const provider = need('provider').toLowerCase();
    const model = need('model');
    const quantities: Record<string, string> = {};
    const notReported: TokenClass[] = [];
    let reasoningNotRead = false;
    let cachedNotRead = false;
    try {
      const raw: RawTokenCounts = {};
      for (const f of TOKEN_FIELDS) { const v = read(c.tokens[f]); if (v !== undefined) raw[f] = v; }
      for (const f of Object.keys(CLASS_OF) as (keyof typeof CLASS_OF)[]) if (c.tokens[f] && raw[f] === undefined) notReported.push(CLASS_OF[f]);
      if (Object.keys(raw).length > 0) {
        const convention = c.conventions.get(provider) ?? tokenConventionFor(provider);
        if (!convention) throw new TokenCountError(`Kirbege carries no token convention for provider "${provider}": say under costs.conventions.${provider} whether its input count includes cached tokens (cacheReadInsideInput) and whether its output count includes reasoning tokens (reasoningInsideOutput)`);
        Object.assign(quantities, normalizeTokenCounts(raw, convention));
        reasoningNotRead = c.tokens.output !== undefined && c.tokens.reasoning === undefined && !convention.reasoningInsideOutput;
        cachedNotRead = raw.input !== undefined && c.tokens.cacheRead === undefined && convention.cacheReadInsideInput;
      }
      for (const [k, e] of c.quantities) { const v = read(e); if (v !== undefined) quantities[k] = quantityText(v, k); }
    } catch (err) {
      if (err instanceof TokenCountError) throw new ConfigError(`${where}: ${err.message}${err.setting ? `, under costs.conventions.${provider}` : ''}`);
      throw err;
    }
    // A row whose counts are all empty (a request that failed, or a streamed one whose usage was never logged) is kept
    // with no quantities: it is still a row that was read. What it cost is not known, and the estimate says so.
    const attributes: Record<string, string> = {};
    for (const [k, e] of c.attributes) { const v = read(e); if (v !== undefined) attributes[k] = v; }
    const opt = (f: Field) => { const v = read(c.columns[f]); return v === undefined ? {} : { [f]: v }; };
    yield {
      ...opt('id'), timestamp, provider, model, ...opt('customer'), ...opt('project'), ...opt('feature'), ...opt('environment'),
      quantities, ...(notReported.length ? { notReported } : {}), ...(reasoningNotRead ? { reasoningNotRead } : {}), ...(cachedNotRead ? { cachedNotRead } : {}), ...(Object.keys(attributes).length ? { attributes } : {}), ref: where,
    } as AiUsageRecord;
  }
  if (found && any) for (const e of never) found.neverSet.push(c.text.get(e)!);
}

/** The lines of a text, for aiUsageRecords. */
export function* textLines(text: string): Generator<string> {
  let pos = 0;
  while (pos <= text.length) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = text.length;
    yield text.slice(pos, nl);
    pos = nl + 1;
  }
}
