/**
 * The usage ledger: reading the usage your application recorded (CSV, TSV, JSON Lines), totalling it per customer,
 * and checking it before the first run (`kirbege ledger check`). The comparison itself is in assurance.ts.
 */
import { Decimal } from './decimal.js';
import { repeatKey } from './engine/ledger.js';
import { ConfigError } from './config.js';
import { ledgerTime, ledgerTimeProblem, parseTimestamp, type MeterConfig } from './meter.js';
import { suggestLedgerColumns, suggestionYaml, type LedgerSuggestion } from './ledger-suggest.js';
import { TOTALS_FIRST_TIME_COLUMN, TOTALS_REPEAT_QUANTITY_COLUMN, TOTALS_REPEAT_ROWS_COLUMN, TOTALS_ROWS_COLUMN } from './ledger-sql.js';
import { columnRefs, assertMappedColumnsExist, compileLedgerColumns, evalColumnExpr, headerIndex, LedgerValueError, objectGetter, type CellGetter, type CompiledColumns, type LedgerColumns, type LedgerField } from './ledger-columns.js';

const D = Decimal;

export interface LedgerRow {
  customer: string;
  quantity: string;
  timestamp?: string;
  /** The usage event's own ID. When it is also the identifier sent to the provider, events can be matched one by one. */
  id?: string;
  /** False for rows the application recorded but does not bill (internal, free or test usage). Default true. */
  billable?: boolean;
  /** Every column of the row, as text (e.g. a pricing dimension such as model or image_type). */
  fields?: Record<string, string>;
  /** How many rows of the export this row stands for, when rows were summed while reading (compact). Default 1. */
  count?: number;
  /** With `count`: the earliest time among the rows it stands for (`timestamp` is the latest). Unknown when not set. */
  firstTimestamp?: string;
}

const CUSTOMER_KEYS = ['customer', 'customer_id', 'stripe_customer_id', 'customerId', 'account_id', 'user_id', 'workspace_id', 'org_id', 'team_id', 'tenant', 'tenant_id'];
const QUANTITY_KEYS = ['quantity', 'value', 'units', 'usage', 'tokens', 'count'];
const TIME_KEYS = ['timestamp', 'time', 'occurred_at', 'created_at'];
const ID_KEYS = ['id', 'event_id', 'request_id', 'identifier', 'idempotency_key', 'transaction_id'];
const BILLABLE_KEYS = ['billable'];
/** Postgres exports booleans as t and f. */
const BOOL_TRUE = ['true', '1', 'yes', 'y', 't'];
const BOOL_FALSE = ['false', '0', 'no', 'n', 'f'];

/**
 * Database exports write times as "2026-01-15 12:00:00+00", "2026-01-15 12:00:00.123456+00:00" or
 * "2026-01-15 12:00:00 UTC". These become ISO-8601 ("2026-01-15T12:00:00Z"); anything else is left as it is.
 * A time without a timezone is never guessed.
 */
export function normalizeSqlTimestamp(v: string): string {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(v)) return v; // already ISO-8601 in UTC: most exports
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)\s*(Z|UTC|[+-]\d{2}(?::?\d{2})?)$/i.exec(v.trim());
  if (!m) return v;
  const tz = m[3]!.toUpperCase();
  const zone = tz === 'Z' || tz === 'UTC' ? 'Z' : /^[+-]\d{2}$/.test(tz) ? (tz === '+00' || tz === '-00' ? 'Z' : `${tz}:00`) : tz.includes(':') ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`;
  return `${m[1]}T${m[2]}${zone === '+00:00' ? 'Z' : zone}`;
}

export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

/**
 * Tab-separated exports, as database clients write them (mysql --batch, psql -A -F with a tab): no quoting,
 * tabs and newlines inside values escaped as \t and \n, and NULL for an empty value.
 */
export function splitTsvLine(line: string): string[] {
  return line.split('\t').map((v) => {
    const t = v.trim();
    if (t === 'NULL' || t === '\\N') return '';
    return t.includes('\\') ? t.replace(/\\(.)/g, (_, c: string) => (c === 't' ? '\t' : c === 'n' ? '\n' : c === '0' ? '' : c)) : t;
  });
}
const isTsvHeader = (line: string) => line.includes('\t');

/**
 * Why a row of a CSV or tab-separated export cannot be read by its header, or undefined when it can. A row with cells
 * missing or left over puts values under the wrong columns or leaves them out, and every figure after it would be off
 * with nothing to show for it, so it is refused and never guessed at. What is not a difference: empty cells past the
 * header's last column, and no cell for a last column that has no name (a comma at the end of every line, or only of
 * the header).
 */
export function rowWidthProblem(line: string, cells: readonly string[], header: readonly string[], tsv: boolean): string | undefined {
  if (cells.length === header.length) return undefined;
  if (cells.length > header.length ? cells.slice(header.length).every((c) => c === '') : header.slice(cells.length).every((h) => h === '')) return undefined;
  const count = `${cells.length} ${cells.length === 1 ? 'cell' : 'cells'} where the header has ${header.length}`;
  if (!tsv && line.split('"').length % 2 === 0) return `${count}, and a quote with no pair: a line break inside a value is not supported, so export the value without it`;
  if (cells.length < header.length) return `${count}: the row is cut short (an export that was interrupted?)`;
  return `${count}: ${tsv ? 'a tab inside a value must be written \\t' : 'a value with a comma in it needs quotes ("Acme, Inc")'}`;
}
/**
 * A row of a tab-separated export without the spaces, carriage return or byte-order mark at its ends. The tabs
 * stay: an empty first or last cell is a tab at the end of the line (psql -A writes an empty value as nothing), and
 * taking it away would move every other cell one column over.
 */
const tsvRow = (line: string) => line.replace(/^[^\S\t]+|[^\S\t]+$/g, '');

const pick = (row: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) if (row[k] !== undefined && row[k] !== null && row[k] !== '') return String(row[k]);
  return undefined;
};

/**
 * Parses a usage ledger exported from your application: CSV with a header row, or JSON Lines. Columns:
 * customer (or customer_id, stripe_customer_id), quantity (or value, units, usage), optional timestamp.
 *
 * Built for exports of millions of rows: one pass over the text, no intermediate objects, each customer ID
 * stored once, and the other columns (`fields`) kept only when asked for (`keepFields`: the names to keep, or
 * 'all', the default).
 */
export type LedgerParseOptions = {
  keepFields?: readonly string[] | 'all'; columns?: LedgerColumns | CompiledColumns;
  /**
   * Sum rows while reading, for a run that only needs totals (no send log; sum or count aggregation): one row per
   * customer, billable flag and kept fields (e.g. a pricing dimension), holding the period's sum, the latest time and
   * how many rows it stands for (`count`, which a count run adds up). Rows outside the period are dropped (and
   * counted in `outside`). Memory then grows with customers × kept values, not rows.
   */
  compact?: { period: { start: string; end: string }; outside?: { before: number; after: number } };
  /**
   * With compact: rows inside the period that repeat an earlier row exactly (same ID, customer, quantity and time) are
   * counted here per customer (rows, and their summed quantity); they stay in the sums. Summing loses the IDs, so the
   * engine could not tell repeats apart afterwards.
   */
  duplicates?: Map<string, { rows: number; quantity: Decimal }>;
  /** The same repeats by the value of one kept field (a pricing dimension), then by customer: each value is compared on its own. */
  duplicatesByValue?: { key: string; values: Map<string, Map<string, { rows: number; quantity: Decimal }>> };
  /**
   * Set to true when the export is warehouse totals (`ledger sql --totals`): each line then stands for many rows
   * (`count`), and the exact repeats it counted go to `duplicates`. Such a file has no rows to compare one by one.
   */
  totals?: { found: boolean };
  /** The exact repeats' keys already seen: give one set to every file of a run that reads several, so a row two files hold is counted once. */
  seen?: Set<string>;
};

/** A row with no value for the pricing dimension. */
export const NO_VALUE = '(none)';

export function parseLedger(text: string, source: string, opts: LedgerParseOptions = {}): LedgerRow[] {
  let pos = 0;
  return parseLedgerLines(() => {
    if (pos > text.length) return null;
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = text.length;
    // As it is: parseLedgerLines skips a blank line and takes the ends off, by the rules of the format it finds.
    const line = text.slice(pos, nl);
    pos = nl + 1;
    return line;
  }, source, opts);
}

/**
 * The same parser over a line source: `next` returns each line (blank lines may be skipped or returned) and null
 * at the end. Lets a large export be read from disk in chunks (parseLedgerFile in node.ts) instead of as one string.
 */
export function parseLedgerLines(next: () => string | null, source: string, opts: LedgerParseOptions = {}): LedgerRow[] {
  const keep = opts.keepFields ?? 'all';
  const mapping = opts.columns && 'exprs' in opts.columns ? opts.columns as CompiledColumns : compileLedgerColumns(opts.columns as LedgerColumns | undefined);
  const keepSet = keep === 'all' ? null : new Set(keep);
  const customers = new Map<string, string>();
  const intern = (v: string) => { let c = customers.get(v); if (c === undefined) { c = v; customers.set(v, v); } return c; };
  const out: LedgerRow[] = [];
  const compact = opts.compact;
  const cStart = compact ? parseTimestamp(compact.period.start)! : 0;
  const cEnd = compact ? parseTimestamp(compact.period.end)! : 0;
  // `first`: the earliest time in the group; null once a row stands for others and does not say when they start.
  const groups = new Map<string, { row: LedgerRow; sum: Decimal; t: number | null; first: { t: number; at: string } | null }>();
  const firstOf = (r: LedgerRow) => {
    const at = (r.count ?? 1) > 1 ? r.firstTimestamp : r.timestamp;
    const t = at === undefined ? null : ledgerTime(at);
    return t === null ? null : { t, at: at! };
  };
  const dupes = compact ? opts.duplicates : undefined;
  const byValue = compact ? opts.duplicatesByValue : undefined;
  const addRepeat = (into: Map<string, { rows: number; quantity: Decimal }>, customer: string, rows: number, quantity: string) => {
    const d = into.get(customer) ?? { rows: 0, quantity: new D(0) };
    d.rows += rows;
    d.quantity = d.quantity.plus(quantity);
    into.set(customer, d);
  };
  const repeat = (r: LedgerRow, rows: number, quantity: string) => {
    if (dupes) addRepeat(dupes, r.customer, rows, quantity);
    if (!byValue) return;
    const v = r.fields?.[byValue.key]?.trim() || NO_VALUE;
    const of = byValue.values.get(v) ?? new Map<string, { rows: number; quantity: Decimal }>();
    byValue.values.set(v, of);
    addRepeat(of, r.customer, rows, quantity);
  };
  const seenIds = opts.seen ?? new Set<string>();
  // A line of warehouse totals: the exact repeats the database counted among the rows it stands for.
  const repeatsOf = new WeakMap<LedgerRow, { rows: number; quantity: string }>();
  // Known from a CSV's header; JSON Lines are looked at line by line.
  let totalsFile: boolean | null = null;
  // Customers seen only outside the period stay known (a zero row), so what a provider billed them is still checked.
  // Kept per customer and kept columns (a pricing dimension's value, a name), and billable only if a row was.
  const seenOutside = new Map<string, { customer: string; fields?: Record<string, string>; billable: boolean }>();
  const outsideAt = (r: LedgerRow) => {
    const key = `${r.customer}\u0000${r.fields ? JSON.stringify(r.fields) : ''}`;
    const o = seenOutside.get(key);
    if (o) o.billable ||= r.billable !== false;
    else seenOutside.set(key, { customer: r.customer, ...(r.fields ? { fields: r.fields } : {}), billable: r.billable !== false });
  };
  const emit = (r: LedgerRow) => {
    if (!compact) { out.push(r); return; }
    const t = r.timestamp === undefined ? null : ledgerTime(r.timestamp);
    if (r.timestamp !== undefined && t === null) { out.push(r); return; } // unreadable: the engine reports it as always
    if (t !== null && t < cStart) { if (compact.outside) compact.outside.before++; outsideAt(r); return; }
    if (t !== null && t >= cEnd) { if (compact.outside) compact.outside.after++; outsideAt(r); return; }
    const rep = repeatsOf.get(r);
    if (rep && r.billable !== false) repeat(r, rep.rows, rep.quantity);
    const own = (dupes || byValue) && r.billable !== false ? repeatKey(r, t) : null;
    if (own !== null) {
      // (With no ID, two rows alike under two values of the dimension are two events: each value is compared on its own.)
      const k = !r.id && byValue ? `${own}\u0000${r.fields?.[byValue.key]?.trim() ?? ''}` : own;
      if (seenIds.has(k)) repeat(r, 1, r.quantity);
      else seenIds.add(k);
    }
    const key = `${r.customer}\u0000${r.billable === false ? 0 : 1}\u0000${t === null ? 0 : 1}\u0000${r.fields ? JSON.stringify(r.fields) : ''}`;
    const g = groups.get(key);
    const first = firstOf(r);
    if (!g) { groups.set(key, { row: { ...r, count: r.count ?? 1 }, sum: new D(r.quantity), t, first }); return; }
    g.sum = g.sum.plus(r.quantity);
    g.row.count! += r.count ?? 1;
    if (t !== null && (g.t === null || t > g.t)) { g.t = t; g.row.timestamp = r.timestamp!; }
    if (!first) g.first = null;
    else if (g.first && first.t < g.first.t) g.first = first;
  };
  const result = (): LedgerRow[] => {
    if (!compact) return out;
    const inside = new Set<string>();
    for (const g of groups.values()) {
      const { id: _id, firstTimestamp: _first, ...row } = g.row;
      out.push({ ...row, quantity: g.sum.toString(), ...(g.first ? { firstTimestamp: g.first.at } : {}) });
      inside.add(`${row.customer}\u0000${row.fields ? JSON.stringify(row.fields) : ''}`);
    }
    for (const [key, o] of seenOutside) {
      if (inside.has(key)) continue;
      out.push({ customer: o.customer, quantity: '0', timestamp: compact.period.start, ...(o.billable ? {} : { billable: false }), ...(o.fields ? { fields: o.fields } : {}), count: 0 });
    }
    return out;
  };
  // Set once the header has been read. Until then, and for every other format, a line is trimmed whole.
  let tsvRows = false;
  const nextLine = (): string | null => {
    for (let l = next(); l !== null; l = next()) { const t = l.trim(); if (t) return tsvRows && t.length !== l.length ? tsvRow(l) : t; }
    return null;
  };
  const first = nextLine();
  if (first === null) throw new ConfigError(`${source} is empty`);
  const build = (where: string, auto: (keys: string[]) => string | undefined, cell: CellGetter, fields: () => Record<string, string> | undefined): LedgerRow => {
    // A mapped field is computed from its expression; the others are found by name, as always.
    const field = (f: LedgerField, keys: string[]) => {
      const e = mapping?.exprs[f];
      if (!e) return auto(keys);
      try { return evalColumnExpr(e, cell); } catch (err) {
        if (err instanceof LedgerValueError) throw new ConfigError(`${where}: ledgerColumns.${f} (${mapping!.text[f]}): ${err.message}`);
        throw err;
      }
    };
    const customer = field('customer', CUSTOMER_KEYS);
    const quantity = field('quantity', QUANTITY_KEYS);
    if (!customer) throw new ConfigError(mapping?.exprs.customer ? `${where}: no customer (ledgerColumns.customer: ${mapping.text.customer})` : `${where}: no customer column (one of ${CUSTOMER_KEYS.join(', ')}; or name yours in ledgerColumns.customer)`);
    if (quantity === undefined || !/^-?\d+(\.\d+)?$/.test(quantity)) throw new ConfigError(mapping?.exprs.quantity ? `${where}: quantity "${quantity ?? ''}" is not a decimal number (ledgerColumns.quantity: ${mapping.text.quantity})` : `${where}: quantity "${quantity ?? ''}" is not a decimal number (column one of ${QUANTITY_KEYS.join(', ')}; or name yours in ledgerColumns.quantity)`);
    const rawTime = field('timestamp', TIME_KEYS);
    const timestamp = rawTime === undefined ? undefined : normalizeSqlTimestamp(rawTime);
    const id = field('id', ID_KEYS);
    const billableRaw = field('billable', BILLABLE_KEYS);
    let billable: boolean | undefined;
    if (billableRaw !== undefined) {
      const v = billableRaw.toLowerCase();
      if (BOOL_TRUE.includes(v)) billable = true;
      else if (BOOL_FALSE.includes(v)) billable = false;
      else throw new ConfigError(`${where}: billable "${billableRaw}" is not true or false`);
    }
    let f = fields();
    if (mapping?.exprs.name) { const n = field('name', []); if (n !== undefined) f = { ...(f ?? {}), name: n }; }
    const row: LedgerRow = { customer: intern(customer), quantity, ...(timestamp ? { timestamp } : {}), ...(id ? { id } : {}), ...(billable === undefined ? {} : { billable }), ...(f ? { fields: f } : {}) };
    const stands = totalsFile === false ? undefined : cell(TOTALS_ROWS_COLUMN);
    if (stands !== undefined && stands !== null && String(stands).trim() !== '') {
      const n = String(stands).trim();
      if (!/^\d+$/.test(n)) throw new ConfigError(`${where}: ${TOTALS_ROWS_COLUMN} "${n}" is not a whole number`);
      row.count = Number(n);
      if (opts.totals) opts.totals.found = true;
      const repeatRows = String(cell(TOTALS_REPEAT_ROWS_COLUMN) ?? '').trim();
      if (/^\d+$/.test(repeatRows) && repeatRows !== '0') {
        // The repeated rows' quantity, in the units the mapping gives: the mapping applied to their summed column.
        const raw = String(cell(TOTALS_REPEAT_QUANTITY_COLUMN) ?? '').trim();
        const e = mapping?.exprs.quantity;
        const names = e ? columnRefs(e) : [];
        const mapped = e && names.length === 1 ? evalColumnExpr(e, (name) => (name.toLowerCase() === names[0]!.toLowerCase() ? raw : cell(name))) : raw;
        if (mapped === undefined || !/^-?\d+(\.\d+)?$/.test(mapped)) throw new ConfigError(`${where}: ${TOTALS_REPEAT_QUANTITY_COLUMN} "${raw}" is not a decimal number`);
        repeatsOf.set(row, { rows: Number(repeatRows), quantity: mapped });
      }
      // The earliest time of the rows summed, read as the latest is: through the mapping, when there is one. A file
      // written before this column existed has none, and the time its usage starts is then unknown.
      const firstRaw = String(cell(TOTALS_FIRST_TIME_COLUMN) ?? '').trim();
      if (firstRaw) {
        const e = mapping?.exprs.timestamp;
        const names = e ? columnRefs(e) : [];
        const mapped = e && names.length === 1 ? evalColumnExpr(e, (name) => (name.toLowerCase() === names[0]!.toLowerCase() ? firstRaw : cell(name))) : firstRaw;
        if (mapped) row.firstTimestamp = normalizeSqlTimestamp(mapped);
      }
    }
    return row;
  };
  if (first.startsWith('{')) {
    let line: string | null = first;
    for (let i = 0; line !== null; i++, line = nextLine()) {
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new ConfigError(`${source}:${i + 1}: not valid JSON`);
      }
      emit(build(`${source}: row ${i + 1}`, (keys) => pick(row, keys), objectGetter(row), () => {
        const f: Record<string, string> = {};
        let any = false;
        for (const [k, v] of Object.entries(row)) {
          if (v === undefined || v === null || (keepSet && !keepSet.has(k))) continue;
          f[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
          any = true;
        }
        return keepSet && !any ? undefined : f;
      }));
    }
    return result();
  }
  const tsv = isTsvHeader(first);
  tsvRows = tsv;
  const header = tsv ? splitTsvLine(first) : splitCsvLine(first);
  const hx = headerIndex(header);
  if (mapping) assertMappedColumnsExist(mapping, hx.has, header, source);
  totalsFile = hx.has(TOTALS_ROWS_COLUMN);
  const col = new Map<string, number>();
  header.forEach((h, i) => col.set(h, i)); // a repeated header name: the last column wins, as it always has
  // The first column of each kind that has a value in this row, as before: e.g. customer_id when customer is blank.
  const kinds = [CUSTOMER_KEYS, QUANTITY_KEYS, TIME_KEYS, ID_KEYS, BILLABLE_KEYS].map((keys) => keys.map((k) => col.get(k)).filter((i): i is number => i !== undefined));
  const indexOf = new Map<string[], number[]>([[CUSTOMER_KEYS, kinds[0]!], [QUANTITY_KEYS, kinds[1]!], [TIME_KEYS, kinds[2]!], [ID_KEYS, kinds[3]!], [BILLABLE_KEYS, kinds[4]!]]);
  const kept = header.map((h, i) => [h, i] as const).filter(([h, i]) => col.get(h) === i && (!keepSet || keepSet.has(h)));
  let i = 0;
  for (let line = nextLine(); line !== null; line = nextLine(), i++) {
    // Most exports never quote: split on commas directly, and fall back to the full CSV rules when they do.
    const cells = tsv ? splitTsvLine(line) : line.includes('"') ? splitCsvLine(line) : line.split(',').map((v) => v.trim());
    const width = cells.length === header.length ? undefined : rowWidthProblem(line, cells, header, tsv);
    if (width) throw new ConfigError(`${source}: row ${i + 1}: ${width}`);
    emit(build(`${source}: row ${i + 1}`, (keys) => {
      for (const c of indexOf.get(keys)!) { const v = cells[c]; if (v !== undefined && v !== '') return v; }
      return undefined;
    }, (name) => { const c = hx.index(name); return c === undefined ? undefined : cells[c]; }, () => {
      if (kept.length === 0) return keepSet ? undefined : {};
      const f: Record<string, string> = {};
      for (const [h, c] of kept) if (cells[c] !== undefined) f[h] = cells[c]!;
      return f;
    }));
  }
  return result();
}

/** Aggregates ledger rows per customer the way the meter does, keeping rows in [start, end) when a period is given. */
export function aggregateLedger(rows: LedgerRow[], aggregation: MeterConfig['aggregation'], period?: { start: string; end: string }): Record<string, string> {
  const start = period ? parseTimestamp(period.start) : null;
  const end = period ? parseTimestamp(period.end) : null;
  const by = new Map<string, { sum: Decimal; count: number; last?: { ts: number; q: Decimal } }>();
  for (const r of rows) {
    if (r.billable === false) continue;
    if (period) {
      if (!r.timestamp) throw new ConfigError(`ledger row for ${r.customer} has no timestamp, so it cannot be limited to the period`);
      const ts = ledgerTime(r.timestamp);
      if (ts === null) throw new ConfigError(ledgerTimeProblem(r.timestamp));
      if (ts < start! || ts >= end!) continue;
      const a = by.get(r.customer) ?? { sum: new D(0), count: 0 };
      if (!a.last || ts >= a.last.ts) a.last = { ts, q: new D(r.quantity) };
      a.sum = a.sum.plus(r.quantity);
      a.count++;
      by.set(r.customer, a);
    } else {
      const a = by.get(r.customer) ?? { sum: new D(0), count: 0 };
      a.sum = a.sum.plus(r.quantity);
      a.count++;
      a.last = { ts: a.count, q: new D(r.quantity) };
      by.set(r.customer, a);
    }
  }
  return Object.fromEntries([...by.entries()].map(([c, a]) => [c, (aggregation === 'count' ? new D(a.count) : aggregation === 'last' ? a.last!.q : a.sum).toString()]));
}

// ---------------------------------------------------------------------------------------------------------
// Checking a ledger before the first reconciliation
// ---------------------------------------------------------------------------------------------------------

export interface LedgerProblem {
  level: 'error' | 'warning' | 'info';
  message: string;
  /** A few offending rows or values. */
  examples?: string[];
}

export interface LedgerCheck {
  ok: boolean;
  format: 'csv' | 'tsv' | 'jsonl';
  rows: number;
  /** Which column each field was read from. */
  columns: { customer?: string; quantity?: string; timestamp?: string; id?: string; billable?: string; dimension?: string; other: string[] };
  customers: number;
  billableRows: number;
  /** Rows your records mark as not billable (a false `billable`, or what `ledgerColumns.billable` maps to it): read, and left out of every count below. */
  notBillableRows?: number;
  period?: { start: string; end: string; inside: number; before: number; after: number };
  ids?: { rowsWithId: number; distinct: number; shared: number };
  quantity: { total: string; negative: number; fractional: number };
  /** Against a recording: how many ledger IDs were sent, and how many sent IDs the ledger has. */
  idMatch?: { ledgerIds: number; ledgerIdsSent: number; sentIds: number; sentIdsInLedger: number };
  customerMap?: { mapped: number; unmapped: number };
  dimension?: { key: string; values: Record<string, number> };
  /** Which fields come from ledgerColumns (the rest are found by name). */
  mapped?: LedgerField[];
  /** Set when the file is warehouse totals (`ledger sql --totals`): the usage rows its lines stand for. */
  totals?: { usageRows: number };
  /** A ledgerColumns mapping for the fields it could not find, to check and paste into the config. */
  suggestion?: LedgerSuggestion & { yaml: string };
  /**
   * A true/false column nothing reads whose name says it marks usage that is not billed (is_internal, test, free), or
   * usage that is (chargeable): every row is then taken as billable. `mapping` is the ledgerColumns line that reads it,
   * and `marked` the rows it would take out.
   */
  unreadBillableFlag?: { column: string; mapping: string; marked: number };
  problems: LedgerProblem[];
}

export interface LedgerCheckOptions {
  period?: { start: string; end: string };
  /** Identifiers sent to the provider (from a recording). */
  sentIds?: string[];
  /** Application customer IDs that have a provider customer. */
  mappedCustomers?: Set<string>;
  /** The provider, for hints about customer ID formats. */
  provider?: 'stripe' | 'metronome';
  /** A pricing dimension: its column and the values that have a plan. */
  dimension?: { key: string; values: string[] };
  /** The config's ledgerColumns: how each field is read from this export's own columns. */
  columns?: LedgerColumns;
  /**
   * Check Stripe's documented meter limits (docs.stripe.com, read 2026-12-03): values with more than 15 significant
   * digits are refused (API 2026-04-22.preview and later), and a customer may have at most 100 distinct dimension
   * combinations on a meter across all events; events that add more are refused (meter_event_dimension_count_too_high).
   */
  stripeLimits?: boolean;
}

const firstKey = (keys: string[], options: string[]) => options.find((k) => keys.includes(k));
const sample = (xs: string[]) => xs.slice(0, 3);

/** Reads a ledger the way `assure` will and lists everything that would weaken or break a reconciliation. */
/** "1 row", "3 rows"; and the verb to go with it. */
const n_ = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const has = (n: number) => (n === 1 ? 'has' : 'have');

export function checkLedger(text: string, source: string, opts: LedgerCheckOptions = {}): LedgerCheck {
  const problems: LedgerProblem[] = [];
  const tooPrecise: string[] = [];
  const combos = new Map<string, Set<string>>();
  
  const untrimmed = text.split(/\r?\n/).filter((l) => l.trim());
  const lines = untrimmed.map((l) => l.trim());
  const format: LedgerCheck['format'] = lines[0]?.startsWith('{') ? 'jsonl' : lines[0] && isTsvHeader(lines[0]) ? 'tsv' : 'csv';
  const rows: { n: number; row: Record<string, unknown> }[] = [];
  let keys: string[] = [];
  // Rows that do not line up with the header: counted, and left out of every check below, which would read the wrong cells.
  const uneven: string[] = [];
  if (lines.length === 0) problems.push({ level: 'error', message: `${source} is empty` });
  else if (format === 'jsonl') {
    const bad: string[] = [];
    lines.forEach((l, i) => {
      try {
        const r = JSON.parse(l) as Record<string, unknown>;
        rows.push({ n: i + 1, row: r });
        for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
      } catch { bad.push(`line ${i + 1}`); }
    });
    if (bad.length) problems.push({ level: 'error', message: `${bad.length} lines are not valid JSON`, examples: sample(bad) });
  } else {
    const split = format === 'tsv' ? splitTsvLine : splitCsvLine;
    keys = split(lines[0]!);
    // A tab-separated row keeps the tabs at its ends, as parseLedgerLines reads it.
    (format === 'tsv' ? untrimmed.map(tsvRow) : lines).slice(1).forEach((l, i) => {
      const cells = split(l);
      const width = rowWidthProblem(l, cells, keys, format === 'tsv');
      if (width) { uneven.push(`row ${i + 2}: ${width}`); return; }
      rows.push({ n: i + 2, row: Object.fromEntries(keys.map((h, j) => [h, cells[j]])) });
    });
  }
  if (uneven.length) problems.push({ level: 'error', message: `${n_(uneven.length, 'row')} ${uneven.length === 1 ? 'does' : 'do'} not line up with the header`, examples: sample(uneven) });
  const totalsKey = keys.find((k) => k.toLowerCase() === TOTALS_ROWS_COLUMN);
  // Mapped fields are read through their expressions; the others by their usual names.
  let mapping: CompiledColumns | undefined;
  try { mapping = compileLedgerColumns(opts.columns); } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    problems.push({ level: 'error', message: e.message });
  }
  const hx = headerIndex(keys);
  if (mapping && rows.length + (format !== 'jsonl' ? 1 : 0) > 0) {
    for (const [f, e] of Object.entries(mapping.exprs) as [LedgerField, NonNullable<CompiledColumns['exprs'][LedgerField]>][]) {
      const missing = columnRefs(e).filter((n) => !hx.has(n));
      if (missing.length) {
        problems.push({ level: 'error', message: `ledgerColumns.${f} reads ${missing.map((m) => `"${m}"`).join(', ')}, which this export does not have. Its columns: ${keys.join(', ') || '(none)'}` });
        delete mapping.exprs[f];
      }
    }
  }
  const exprs = mapping?.exprs ?? {};
  const mapped = Object.keys(exprs) as LedgerField[];
  const columns: LedgerCheck['columns'] = {
    customer: exprs.customer ? mapping!.text.customer : firstKey(keys, CUSTOMER_KEYS),
    quantity: exprs.quantity ? mapping!.text.quantity : firstKey(keys, QUANTITY_KEYS),
    timestamp: exprs.timestamp ? mapping!.text.timestamp : firstKey(keys, TIME_KEYS),
    id: exprs.id ? mapping!.text.id : firstKey(keys, ID_KEYS),
    billable: exprs.billable ? mapping!.text.billable : firstKey(keys, BILLABLE_KEYS),
    ...(opts.dimension && hx.has(opts.dimension.key) ? { dimension: opts.dimension.key } : {}),
    other: [],
  };
  const read = new Set<string>([...(mapping ? Object.values(exprs).flatMap((e) => columnRefs(e!)) : []), ...(['customer', 'quantity', 'timestamp', 'id', 'billable'] as const).filter((f) => !exprs[f]).map((f) => columns[f]).filter((c): c is string => !!c), ...(columns.dimension ? [columns.dimension] : [])]);
  const readLower = new Set([...read].map((r) => r.toLowerCase()));
  columns.other = keys.filter((k) => !readLower.has(k.toLowerCase()));
  const hint = (f: LedgerField) => ` Or name your column in the config: ledgerColumns: { ${f}: <your column> }.`;
  if (!columns.customer) problems.push({ level: 'error', message: `No customer column. Name it one of: ${CUSTOMER_KEYS.join(', ')}.${hint('customer')}` });
  if (!columns.quantity) problems.push({ level: 'error', message: `No quantity column. Name it one of: ${QUANTITY_KEYS.join(', ')}.${hint('quantity')}` });
  if (!columns.timestamp) problems.push({ level: 'warning', message: `No timestamp column (${TIME_KEYS.join(', ')}): every row will be taken as inside the period.${hint('timestamp')}` });
  if (!columns.id) problems.push({ level: 'warning', message: `No ID column (${ID_KEYS.join(', ')}): findings can say which customer is short, but not which event. Export the identifier your app sends to the provider (Stripe identifier, Metronome transaction_id).${hint('id')}` });
  if (opts.dimension && !columns.dimension) problems.push({ level: 'error', message: `No "${opts.dimension.key}" column, which the config prices by` });
  // A header alone is how to ask for a mapping, so this waits until every column is found. Then it is an export that
  // returned nothing, and reconciling it would compare the provider's count with no usage at all.
  if (format !== 'jsonl' && lines.length === 1 && !problems.some((p) => p.level === 'error')) problems.push({ level: 'error', message: `${source} has a header and no rows. Its columns are found, but there is no usage to reconcile: if this is your export, it returned nothing, so check the query's dates and conditions` });
  const missingFields = (['customer', 'quantity', 'timestamp', 'id'] as const).filter((f) => !columns[f]);
  let suggestion: LedgerCheck['suggestion'];
  if (missingFields.length && keys.length) {
    const sg = suggestLedgerColumns(keys.filter((k) => !read.has(k)), rows.map((r) => r.row), [...missingFields, ...(columns.billable ? [] : ['billable' as const])]);
    if (Object.keys(sg.columns).some((f) => missingFields.includes(f as typeof missingFields[number]))) suggestion = { ...sg, yaml: suggestionYaml(sg) };
  }

  // The one optional field whose absence changes the answer without a word: with no billable column, internal and test
  // usage is priced as owed, and a customer billed for it is not found. A column that looks like that flag is named.
  let unreadBillableFlag: LedgerCheck['unreadBillableFlag'];
  if (!columns.billable && columns.other.length) {
    const flag = suggestLedgerColumns(columns.other, rows.map((r) => r.row), ['billable']).columns.billable;
    const column = flag === undefined ? undefined : columns.other.find((k) => flag === k || flag === `not(${k})` || flag.includes(`"${k}"`));
    if (flag !== undefined && column !== undefined) {
      const notBilled = flag.startsWith('not(');
      const marked = rows.filter((r) => { const v = objectGetter(r.row)(column); const yes = /^(true|t|1|yes|y)$/i.test(String(v ?? '').trim()); return notBilled ? yes : !yes; }).length;
      unreadBillableFlag = { column, mapping: `billable: ${flag}`, marked };
      problems.push({ level: 'warning', message: `${column} is not read, so every row counts as billable${rows.length ? `: it is ${notBilled ? 'true' : 'not true'} on ${marked} of ${n_(rows.length, 'row')}` : ''}. If it marks usage you ${notBilled ? 'do not bill' : 'bill'}, add under ledgerColumns in the config: ${`billable: ${flag}`}. Without it that usage reads as owed, and a customer billed for it is not found.` });
    }
  }

  const mapErrors: Partial<Record<LedgerField, string[]>> = {};
  const fieldVal = (r: Record<string, unknown>, n: number, f: LedgerField, k?: string): string => {
    const e = exprs[f];
    if (!e) return k === undefined ? '' : (() => { const v = objectGetter(r)(k); return v === undefined || v === null ? '' : String(v).trim(); })();
    try { return evalColumnExpr(e, objectGetter(r)) ?? ''; } catch (err) {
      if (!(err instanceof LedgerValueError)) throw err;
      (mapErrors[f] ??= []).push(`row ${n}: ${err.message}`);
      return '';
    }
  };
  const val = (r: Record<string, unknown>, k?: string) => (k === undefined || r[k] === undefined || r[k] === null ? '' : String(r[k]).trim());
  const badQty: string[] = [], noCustomer: string[] = [], badTime: string[] = [], noZone: string[] = [], millis: string[] = [], badBillable: string[] = [];
  const customers = new Set<string>();
  const idCount = new Map<string, number>();
  const dimValues: Record<string, number> = {};
  let total = new D(0), negative = 0, fractional = 0, billableRows = 0, inside = 0, before = 0, after = 0;
  const pStart = opts.period ? parseTimestamp(opts.period.start) : null;
  const pEnd = opts.period ? parseTimestamp(opts.period.end) : null;
  for (const { n, row } of rows) {
    const where = `row ${n}`;
    const b = fieldVal(row, n, 'billable', columns.billable).toLowerCase();
    if (b && !BOOL_TRUE.includes(b) && !BOOL_FALSE.includes(b)) badBillable.push(`${where}: "${b}"`);
    if (BOOL_FALSE.includes(b)) continue;
    billableRows++;
    const c = fieldVal(row, n, 'customer', columns.customer);
    if (columns.customer && !c) noCustomer.push(where);
    if (c) customers.add(c);
    const q = fieldVal(row, n, 'quantity', columns.quantity);
    if (columns.quantity) {
      if (!/^-?\d+(\.\d+)?$/.test(q)) badQty.push(`${where}: "${q}"`);
      else {
        total = total.plus(q);
        if (opts.stripeLimits && new Decimal(q).sd(false) > 15) tooPrecise.push(`${where}: ${q}`);
        if (q.startsWith('-')) negative++;
        if (q.includes('.')) fractional++;
      }
    }
    const rawT = fieldVal(row, n, 'timestamp', columns.timestamp);
    const t = rawT === undefined ? rawT : normalizeSqlTimestamp(rawT);
    if (columns.timestamp && t) {
      const ms = ledgerTime(t);
      if (ms === null && /^\d{13}$/.test(t)) millis.push(`${where}: ${t}`);
      else if (ms === null && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t)) noZone.push(`${where}: ${t}`);
      else if (ms === null) badTime.push(`${where}: "${t}"`);
      if (ms !== null && pStart !== null && pEnd !== null) {
        if (ms < pStart) before++; else if (ms >= pEnd) after++; else inside++;
      }
    }
    const id = fieldVal(row, n, 'id', columns.id);
    if (id) idCount.set(id, (idCount.get(id) ?? 0) + 1);
    if (opts.dimension) {
      const v = val(row, opts.dimension.key) || '(none)';
      dimValues[v] = (dimValues[v] ?? 0) + 1;
      if (opts.stripeLimits && c) { let s = combos.get(c); if (!s) combos.set(c, (s = new Set())); s.add(v); }
    }
  }
  if (tooPrecise.length) problems.push({ level: 'warning', message: `${n_(tooPrecise.length, 'quantity')} ${has(tooPrecise.length)} more than 15 significant digits. Stripe refuses such meter event values (API version 2026-04-22.preview and later, error meter_event_value_too_many_digits): round them before sending`, examples: sample(tooPrecise) });
  const overCombos = [...combos].filter(([, s]) => s.size > 100);
  if (overCombos.length) problems.push({ level: 'warning', message: `${n_(overCombos.length, 'customer')} ${has(overCombos.length)} more than 100 distinct ${opts.dimension!.key} values. Stripe accepts at most 100 dimension combinations per customer on a meter, across all events, and refuses events that add more (meter_event_dimension_count_too_high): that usage is not billed`, examples: sample(overCombos.map(([c, s]) => `${c}: ${s.size}`)) });
  for (const [f, xs] of Object.entries(mapErrors)) problems.push({ level: 'error', message: `${n_(xs.length, 'row')} cannot be read with ledgerColumns.${f} (${mapping!.text[f as LedgerField]})`, examples: sample(xs) });
  if (badQty.length) problems.push({ level: 'error', message: `${n_(badQty.length, 'row')} ${has(badQty.length)} a quantity that is not a plain decimal number`, examples: sample(badQty) });
  if (noCustomer.length) problems.push({ level: 'error', message: `${n_(noCustomer.length, 'row')} ${has(noCustomer.length)} no customer`, examples: sample(noCustomer) });
  if (badBillable.length) problems.push({ level: 'error', message: `${n_(badBillable.length, 'row')} ${has(badBillable.length)} a billable value that is not true or false`, examples: sample(badBillable) });
  if (millis.length) problems.push({ level: 'error', message: `${n_(millis.length, 'timestamp')} ${millis.length === 1 ? 'looks' : 'look'} like milliseconds; use ISO-8601 with a timezone, or unix seconds`, examples: sample(millis) });
  if (noZone.length) problems.push({ level: 'error', message: `${n_(noZone.length, 'timestamp')} ${has(noZone.length)} no timezone, so the period ${noZone.length === 1 ? 'it falls' : 'they fall'} in is ambiguous. Add Z (UTC) or an offset`, examples: sample(noZone) });
  if (badTime.length) problems.push({ level: 'error', message: `${n_(badTime.length, 'timestamp')} cannot be read`, examples: sample(badTime) });
  if (negative) problems.push({ level: 'info', message: `${n_(negative, 'row')} ${has(negative)} negative quantities; ${negative === 1 ? 'it is' : 'they are'} subtracted (refunds and corrections)` });

  const shared = [...idCount.entries()].filter(([, k]) => k > 1);
  if (shared.length) problems.push({ level: 'warning', message: `${n_(shared.length, 'identifier')} ${shared.length === 1 ? 'is' : 'are'} used by more than one row. The provider keeps one event per identifier and drops the rest, so these are reported as missing usage`, examples: sample(shared.map(([id, k]) => `${id} ×${k}`)) });
  if (opts.period && columns.timestamp) {
    if (inside === 0 && billableRows > 0) problems.push({ level: 'warning', message: `No row falls inside ${opts.period.start} – ${opts.period.end}. Is the period right?` });
    else if (before + after > 0) problems.push({ level: 'info', message: `${before} rows before and ${after} after the period are left out` });
  }

  let idMatch: LedgerCheck['idMatch'];
  if (opts.sentIds && idCount.size > 0) {
    const sent = new Set(opts.sentIds);
    const ledgerIdsSent = [...idCount.keys()].filter((id) => sent.has(id)).length;
    const sentIdsInLedger = [...sent].filter((id) => idCount.has(id)).length;
    idMatch = { ledgerIds: idCount.size, ledgerIdsSent, sentIds: sent.size, sentIdsInLedger };
    if (ledgerIdsSent === 0) problems.push({ level: 'error', message: 'None of the ledger IDs was sent to the provider. Export the identifier your app sends (Stripe identifier, Metronome transaction_id) as the id column', examples: sample([...idCount.keys()].map((id) => `ledger: ${id}`).concat(sample([...sent].map((id) => `sent: ${id}`)))) });
    else if (ledgerIdsSent < idCount.size) problems.push({ level: 'info', message: `${idCount.size - ledgerIdsSent} of ${idCount.size} ledger IDs were not sent in this recording` });
  }

  let customerMap: LedgerCheck['customerMap'];
  if (opts.mappedCustomers) {
    const unmapped = [...customers].filter((c) => !opts.mappedCustomers!.has(c));
    customerMap = { mapped: customers.size - unmapped.length, unmapped: unmapped.length };
    if (unmapped.length) problems.push({ level: 'warning', message: `${n_(unmapped.length, 'customer')} ${has(unmapped.length)} no provider customer in the map; their usage cannot be compared`, examples: sample(unmapped) });
  } else if (opts.provider === 'stripe' && customers.size > 0 && ![...customers].some((c) => c.startsWith('cus_'))) {
    problems.push({ level: 'warning', message: 'Your customer IDs do not look like Stripe customer IDs (cus_...). Add a customer map (--customer-map, or --stripe-customer-metadata with the metadata key that holds your ID)', examples: sample([...customers]) });
  }

  if (opts.dimension) {
    const noPlan = Object.keys(dimValues).filter((v) => !opts.dimension!.values.includes(v));
    if (noPlan.length) problems.push({ level: 'error', message: `${noPlan.length} values of ${opts.dimension.key} have no plan in dimension.plans`, examples: sample(noPlan) });
  }

  return {
    ok: !problems.some((p) => p.level === 'error'),
    format, rows: rows.length + uneven.length, columns, customers: customers.size, billableRows, ...(rows.length > billableRows ? { notBillableRows: rows.length - billableRows } : {}),
    ...(opts.period && columns.timestamp ? { period: { ...opts.period, inside, before, after } } : {}),
    ...(columns.id ? { ids: { rowsWithId: [...idCount.values()].reduce((s, k) => s + k, 0), distinct: idCount.size, shared: shared.length } } : {}),
    quantity: { total: total.toString(), negative, fractional },
    ...(totalsKey ? { totals: { usageRows: rows.reduce((n, r) => n + (Number(r.row[totalsKey]) || 0), 0) } } : {}),
    ...(idMatch ? { idMatch } : {}),
    ...(customerMap ? { customerMap } : {}),
    ...(opts.dimension ? { dimension: { key: opts.dimension.key, values: dimValues } } : {}),
    ...(mapped.length ? { mapped } : {}),
    ...(suggestion ? { suggestion } : {}),
    ...(unreadBillableFlag ? { unreadBillableFlag } : {}),
    problems,
  };
}

export function formatLedgerCheck(r: LedgerCheck, source: string): string {
  const pct = (a: number, b: number) => (b === 0 ? '0%' : `${Math.round((a / b) * 100)}%`);
  const out: string[] = [];
  out.push(`${source}: ${r.totals ? `${n_(r.rows, 'total')} for ${n_(r.totals.usageRows, 'usage row')}, summed in the database` : n_(r.rows, 'row')} (${r.format.toUpperCase()}), ${r.billableRows} billable${r.notBillableRows ? ` (${r.notBillableRows} marked not billable)` : ''}, ${n_(r.customers, 'customer')}, ${r.quantity.total} units`);
  const c = r.columns;
  // A totals file's own columns are read, not ignored.
  const other = r.totals ? c.other.filter((k) => !k.toLowerCase().startsWith('kirbege_')) : c.other;
  if (r.mapped?.length) out.push(`Mapped in ledgerColumns: ${r.mapped.join(', ')}`);
  out.push(`Columns: customer ← ${c.customer ?? '—'}, quantity ← ${c.quantity ?? '—'}, timestamp ← ${c.timestamp ?? '—'}, id ← ${c.id ?? '—'}${c.billable ? `, billable ← ${c.billable}` : ''}${c.dimension ? `, ${c.dimension} (pricing dimension)` : ''}${other.length ? `; ignored: ${other.join(', ')}` : ''}`);
  if (r.period) out.push(`Period ${r.period.start} – ${r.period.end}: ${r.period.inside} ${r.notBillableRows ? 'billable ' : ''}rows inside, ${r.period.before} before, ${r.period.after} after`);
  if (r.ids && !r.totals) out.push(`IDs: ${r.ids.distinct} distinct on ${r.ids.rowsWithId} ${r.notBillableRows ? 'billable ' : ''}rows${r.ids.shared ? `, ${r.ids.shared} shared by several rows` : ''}`);
  if (r.idMatch) out.push(`Matched to the recording: ${pct(r.idMatch.ledgerIdsSent, r.idMatch.ledgerIds)} of ledger IDs were sent; ${pct(r.idMatch.sentIdsInLedger, r.idMatch.sentIds)} of sent IDs are in the ledger`);
  if (r.customerMap) out.push(`Customer map: ${r.customerMap.mapped} mapped, ${r.customerMap.unmapped} not`);
  if (r.dimension) out.push(`${r.dimension.key}: ${Object.entries(r.dimension.values).map(([v, n]) => `${v} (${n})`).join(', ')}`);
  out.push('');
  for (const p of r.problems) {
    out.push(`${p.level === 'error' ? '✗' : p.level === 'warning' ? '!' : '·'} ${p.message}`);
    for (const e of p.examples ?? []) out.push(`    ${e}`);
  }
  if (r.suggestion) {
    out.push('', 'Suggested mapping, from the column names and values. Check it, then add it to the config (top level, beside meter:):', '');
    out.push(...r.suggestion.yaml.trimEnd().split('\n').map((l) => `  ${l}`));
    for (const n of r.suggestion.notes) out.push(`  ! ${n}`);
    out.push('', '  Then run `kirbege ledger check` again. `kirbege ledger sql` writes the export query for these columns.');
  }
  const warnings = r.problems.some((p) => p.level === 'warning');
  if (r.problems.length > 0) out.push('');
  out.push(!r.ok ? '✗ Fix the errors before reconciling.'
    : warnings ? '! Usable, with the warnings above.'
    : r.totals ? '✓ Ready, as totals per customer. Events cannot be matched one by one from this file: for that, export the rows (ledger export --customers-from <report.json> for the customers with findings).'
    : r.columns.id ? '✓ Ready: events can be matched one by one.' : '✓ Ready.');
  return `${out.join('\n')}\n`;
}
