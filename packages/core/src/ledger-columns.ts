/**
 * Ledger column mapping: how each field Kirbege needs is read from a usage export with its own schema.
 *
 *   ledgerColumns:
 *     customer: tenant_uuid
 *     quantity: input_tokens + output_tokens
 *     timestamp: ms(event_ts)
 *     id: "req_" + request_id
 *     billable: not(internal)
 *
 * Each value is a small expression, never evaluated as code:
 *   - a column: `api_calls`, or `` `column with spaces` ``; names match exactly first, then ignoring case
 *     (Snowflake exports headers in upper case)
 *   - a field inside a JSON column: `metadata.account` (a JSON Lines object, or a CSV cell holding JSON)
 *   - text: `"req_"` or `'req_'`, joined with `+`
 *   - numbers: `+ - * /` with decimal literals, computed exactly (decimal.js, never floating point). A division
 *     that does not terminate is rounded half-even to 12 decimal places, so the result is stable and documented
 *   - `ms(col)` and `seconds(col)`: a Unix time in milliseconds or seconds, as an ISO-8601 time in UTC
 *   - `not(col)`: the opposite of a true/false column (internal → billable)
 *
 * An empty cell makes the field empty: arithmetic never treats a missing value as zero.
 */
import { Decimal } from 'decimal.js';
import { ConfigError } from './config.js';

const D = Decimal.clone({ precision: 50, rounding: Decimal.ROUND_HALF_EVEN });
/** Decimal places kept when a division does not terminate. */
export const LEDGER_DIVISION_PLACES = 12;

export const LEDGER_FIELDS = ['customer', 'quantity', 'timestamp', 'id', 'billable', 'name'] as const;
export type LedgerField = (typeof LEDGER_FIELDS)[number];
export type LedgerColumns = Partial<Record<LedgerField, string>>;

export type ColumnExpr =
  | { k: 'col'; name: string; path: string[] }
  | { k: 'str'; v: string }
  | { k: 'num'; v: string }
  | { k: 'bin'; op: '+' | '-' | '*' | '/'; l: ColumnExpr; r: ColumnExpr }
  | { k: 'fn'; name: 'ms' | 'seconds' | 'not'; arg: ColumnExpr };

type Tok = { t: 'id'; v: string } | { t: 'qid'; v: string } | { t: 'str'; v: string } | { t: 'num'; v: string } | { t: 'op'; v: string };

function tokenize(src: string, where: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const fail = (msg: string): never => { throw new ConfigError(`${where}: ${msg} in "${src}"`); };
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if ('+-*/().'.includes(ch)) { out.push({ t: 'op', v: ch }); i++; continue; }
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = src.indexOf(ch, i + 1);
      if (end === -1) fail(`unclosed ${ch}`);
      const v = src.slice(i + 1, end);
      out.push(ch === '`' ? { t: 'qid', v } : { t: 'str', v });
      i = end + 1;
      continue;
    }
    const num = /^\d+(\.\d+)?/.exec(src.slice(i));
    if (num) { out.push({ t: 'num', v: num[0] }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(src.slice(i));
    if (id) { out.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    fail(`unexpected "${ch}"`);
  }
  return out;
}

/** Parses one mapping expression. `where` names it in errors, e.g. "ledgerColumns.quantity". */
export function parseColumnExpr(src: string, where = 'ledgerColumns'): ColumnExpr {
  const toks = tokenize(src, where);
  let p = 0;
  const fail = (msg: string): never => { throw new ConfigError(`${where}: ${msg} in "${src}"`); };
  const peek = () => toks[p];
  const isOp = (v: string) => { const t = peek(); return t?.t === 'op' && t.v === v; };
  const primary = (): ColumnExpr => {
    const t = toks[p++];
    if (!t) return fail('expected a column, text or a number');
    if (t.t === 'str') return { k: 'str', v: t.v };
    if (t.t === 'num') return { k: 'num', v: t.v };
    if (t.t === 'op' && t.v === '(') { const e = sum(); if (!isOp(')')) fail('missing )'); p++; return e; }
    if (t.t === 'op' && t.v === '-') { const n = toks[p++]; if (n?.t !== 'num') fail('a minus sign must be followed by a number'); return { k: 'num', v: `-${(n as { v: string }).v}` }; }
    if (t.t === 'id' && isOp('(')) {
      if (!['ms', 'seconds', 'not'].includes(t.v)) fail(`unknown function ${t.v}(): use ms(), seconds() or not()`);
      p++;
      const arg = sum();
      if (!isOp(')')) fail('missing )');
      p++;
      return { k: 'fn', name: t.v as 'ms' | 'seconds' | 'not', arg };
    }
    if (t.t === 'id' || t.t === 'qid') {
      const path: string[] = [];
      while (isOp('.')) {
        p++;
        const n = toks[p++];
        if (n?.t !== 'id' && n?.t !== 'qid') fail('expected a field name after "."');
        path.push((n as { v: string }).v);
      }
      return { k: 'col', name: t.v, path };
    }
    return fail(`unexpected "${t.v}"`);
  };
  const product = (): ColumnExpr => {
    let l = primary();
    while (isOp('*') || isOp('/')) { const op = (toks[p++] as { v: '*' | '/' }).v; l = { k: 'bin', op, l, r: primary() }; }
    return l;
  };
  const sum = (): ColumnExpr => {
    let l = product();
    while (isOp('+') || isOp('-')) { const op = (toks[p++] as { v: '+' | '-' }).v; l = { k: 'bin', op, l, r: product() }; }
    return l;
  };
  const e = sum();
  if (p < toks.length) fail(`unexpected "${(toks[p] as { v: string }).v}"`);
  if (textInArithmetic(e)) fail('text can only be joined with +, not used in arithmetic');
  return e;
}

/** True when the expression produces text: a `+` with text on either side joins instead of adding. */
export function isText(e: ColumnExpr): boolean {
  if (e.k === 'str') return true;
  if (e.k === 'bin') return e.op === '+' && (isText(e.l) || isText(e.r));
  return false;
}
/** Text under -, * or /, or a joined text that also does arithmetic ("a" + b * 2 is fine; ("a" + b) * 2 is not). */
function textInArithmetic(e: ColumnExpr): boolean {
  if (e.k === 'fn') return textInArithmetic(e.arg);
  if (e.k !== 'bin') return false;
  if (e.op !== '+' && (isText(e.l) || isText(e.r))) return true;
  return textInArithmetic(e.l) || textInArithmetic(e.r);
}

/** The top-level columns an expression reads, in order, without repeats. */
export function columnRefs(e: ColumnExpr, out: string[] = []): string[] {
  if (e.k === 'col') { if (!out.includes(e.name)) out.push(e.name); }
  else if (e.k === 'bin') { columnRefs(e.l, out); columnRefs(e.r, out); }
  else if (e.k === 'fn') columnRefs(e.arg, out);
  return out;
}

/** True when the expression is just one column (no path, no arithmetic). */
export const isPlainColumn = (e: ColumnExpr): e is { k: 'col'; name: string; path: [] } => e.k === 'col' && e.path.length === 0;

export class LedgerValueError extends Error {}

/** Reads a value by column name; returns undefined when the row has no such column. */
export type CellGetter = (column: string) => unknown;

function asText(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v).trim();
  return s === '' ? undefined : s;
}

function walk(v: unknown, path: string[], label: string): unknown {
  let cur = v;
  for (const key of path) {
    if (cur === undefined || cur === null || cur === '') return undefined;
    if (typeof cur === 'string') {
      try { cur = JSON.parse(cur) as unknown; } catch { throw new LedgerValueError(`${label} is not JSON, so it has no field "${key}"`); }
    }
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

const fixed = (d: Decimal) => {
  const s = d.toFixed();
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
};
const isoOf = (ms: Decimal, label: string) => {
  if (!ms.isFinite() || ms.abs().gt(8.64e15)) throw new LedgerValueError(`${label} is not a Unix time`);
  return new Date(ms.floor().toNumber()).toISOString().replace('.000Z', 'Z');
};
const TRUE = ['true', '1', 'yes', 'y', 't'];
const FALSE = ['false', '0', 'no', 'n', 'f'];

/** Evaluates an expression against one row. Undefined when a column it needs is empty. */
export function evalColumnExpr(e: ColumnExpr, get: CellGetter): string | undefined {
  const label = (x: ColumnExpr): string => (x.k === 'col' ? [x.name, ...x.path].join('.') : x.k === 'fn' ? `${x.name}(${label(x.arg)})` : 'value');
  const num = (x: ColumnExpr): Decimal | undefined => {
    const v = ev(x);
    if (v === undefined) return undefined;
    if (!/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v)) throw new LedgerValueError(`${label(x)} is "${v}", not a number`);
    return new D(v);
  };
  const ev = (x: ColumnExpr): string | undefined => {
    switch (x.k) {
      case 'str': return x.v;
      case 'num': return x.v;
      case 'col': {
        const raw = get(x.name);
        return asText(x.path.length ? walk(raw, x.path, x.name) : raw);
      }
      case 'fn': {
        if (x.name === 'not') {
          const v = ev(x.arg);
          if (v === undefined) return undefined;
          const l = v.toLowerCase();
          if (TRUE.includes(l)) return 'false';
          if (FALSE.includes(l)) return 'true';
          throw new LedgerValueError(`${label(x.arg)} is "${v}", not true or false`);
        }
        const n = num(x.arg);
        if (n === undefined) return undefined;
        return isoOf(x.name === 'ms' ? n : n.times(1000), label(x));
      }
      case 'bin': {
        if (x.op === '+' && (isText(x.l) || isText(x.r))) {
          const l = ev(x.l), r = ev(x.r);
          return l === undefined || r === undefined ? undefined : l + r;
        }
        const l = num(x.l), r = num(x.r);
        if (l === undefined || r === undefined) return undefined;
        if (x.op === '+') return fixed(l.plus(r));
        if (x.op === '-') return fixed(l.minus(r));
        if (x.op === '*') return fixed(l.times(r));
        if (r.isZero()) throw new LedgerValueError(`${label(x.r)} is 0, which cannot be divided by`);
        return fixed(l.div(r).toDecimalPlaces(LEDGER_DIVISION_PLACES, Decimal.ROUND_HALF_EVEN));
      }
    }
  };
  return ev(e);
}

export interface CompiledColumns {
  /** The source text of each mapped field, for messages ("quantity ← input_tokens + output_tokens"). */
  text: LedgerColumns;
  exprs: Partial<Record<LedgerField, ColumnExpr>>;
}

/** Parses every mapped field once; throws a ConfigError naming the field when one is malformed. */
export function compileLedgerColumns(columns: LedgerColumns | undefined): CompiledColumns | undefined {
  if (!columns) return undefined;
  const exprs: CompiledColumns['exprs'] = {};
  for (const f of LEDGER_FIELDS) {
    const src = columns[f];
    if (src === undefined) continue;
    exprs[f] = parseColumnExpr(src, `ledgerColumns.${f}`);
  }
  return { text: { ...columns }, exprs };
}

/**
 * A getter over a header: exact name first, then ignoring case. `missing` lists the mapped columns the header
 * lacks, so a typo is reported before any row is read.
 */
export function headerIndex(header: readonly string[]): { index: (name: string) => number | undefined; has: (name: string) => boolean } {
  const exact = new Map<string, number>();
  const lower = new Map<string, number>();
  header.forEach((h, i) => { exact.set(h, i); if (!lower.has(h.toLowerCase())) lower.set(h.toLowerCase(), i); });
  const index = (name: string) => exact.get(name) ?? lower.get(name.toLowerCase());
  return { index, has: (n) => index(n) !== undefined };
}

/** For JSON Lines rows: exact key first, then ignoring case. */
export function objectGetter(row: Record<string, unknown>): CellGetter {
  return (name) => {
    if (name in row) return row[name];
    const l = name.toLowerCase();
    for (const k of Object.keys(row)) if (k.toLowerCase() === l) return row[k];
    return undefined;
  };
}

/** Every top-level column the mapping reads. */
export function mappedColumns(c: CompiledColumns): string[] {
  const out: string[] = [];
  for (const e of Object.values(c.exprs)) if (e) columnRefs(e, out);
  return out;
}

/** Throws when a mapped column is not in the export's header, listing the columns it has. */
export function assertMappedColumnsExist(c: CompiledColumns, has: (name: string) => boolean, available: readonly string[], source: string): void {
  for (const f of LEDGER_FIELDS) {
    const e = c.exprs[f];
    if (!e) continue;
    const missing = columnRefs(e).filter((n) => !has(n));
    if (missing.length) {
      throw new ConfigError(`ledgerColumns.${f} reads ${missing.map((m) => `"${m}"`).join(', ')}, which ${source} does not have. Its columns: ${available.join(', ') || '(none)'}`);
    }
  }
}
