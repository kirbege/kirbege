/**
 * Suggests a `ledgerColumns` mapping for an export whose column names Kirbege does not recognize, from the
 * names and a sample of the values. A header-only file works too: the suggestion then rests on names alone.
 *
 * It only suggests: the result is printed for a person to check and paste, never applied silently, because a
 * wrong guess (a write time taken for the usage time, a byte count for a request count) would misprice
 * everything after it.
 */
import { parseTimestamp } from './meter.js';
import type { LedgerColumns, LedgerField } from './ledger-columns.js';

export interface LedgerSuggestion {
  columns: LedgerColumns;
  /** Why each column was picked, in a few words. */
  reasons: Partial<Record<LedgerField, string>>;
  /** Other plausible columns, best first. */
  alternatives: Partial<Record<LedgerField, string[]>>;
  notes: string[];
}

interface Profile {
  name: string;
  tokens: string[];
  n: number;
  distinct: number;
  decimal: boolean;
  integer: boolean;
  epochMs: boolean;
  epochS: boolean;
  isoTime: boolean;
  naiveTime: boolean;
  bool: boolean;
  json: boolean;
}

const BOOL = ['true', 'false', '1', '0', 'yes', 'no', 'y', 'n', 't', 'f'];
const NAIVE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const ZONED = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s*(Z|UTC|[+-]\d{2}(:?\d{2})?)$/i;

const tokensOf = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function profile(name: string, values: string[]): Profile {
  const vs = values.filter((v) => v !== '');
  const n = vs.length;
  const all = (re: RegExp) => n > 0 && vs.every((v) => re.test(v));
  const integer = all(/^-?\d+$/);
  return {
    name, tokens: tokensOf(name), n, distinct: new Set(vs).size,
    decimal: all(/^-?\d+(\.\d+)?$/), integer,
    epochMs: integer && vs.every((v) => /^1\d{12}$/.test(v)),
    epochS: integer && vs.every((v) => /^1\d{9}$/.test(v)),
    isoTime: n > 0 && vs.every((v) => ZONED.test(v) || parseTimestamp(v) !== null),
    naiveTime: all(NAIVE),
    bool: n > 0 && vs.every((v) => BOOL.includes(v.toLowerCase())),
    json: n > 0 && vs.every((v) => v.startsWith('{')),
  };
}

const has = (p: Profile, ...ws: string[]) => ws.some((w) => p.tokens.includes(w));
const timeLike = (p: Profile) => p.isoTime || p.naiveTime || p.epochMs || p.epochS;
/** With no values (a header-only file), names decide; with values, the values must fit. */
const noValues = (p: Profile) => p.n === 0;

function rank(ps: Profile[], score: (p: Profile) => number | null): Profile[] {
  return ps.map((p) => ({ p, s: score(p) })).filter((x): x is { p: Profile; s: number } => x.s !== null && x.s > 0)
    .sort((a, b) => b.s - a.s).map((x) => x.p);
}

export function suggestLedgerColumns(keys: readonly string[], rows: readonly Record<string, unknown>[], want: readonly LedgerField[] = ['customer', 'quantity', 'timestamp', 'id']): LedgerSuggestion {
  const sample = rows.slice(0, 1000);
  const text = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v).trim());
  const ps = keys.map((k) => profile(k, sample.map((r) => text(r[k]))));
  const out: LedgerSuggestion = { columns: {}, reasons: {}, alternatives: {}, notes: [] };
  const used = new Set<string>();
  const take = (f: LedgerField, ranked: Profile[], expr: (p: Profile) => string, why: (p: Profile) => string) => {
    const free = ranked.filter((p) => !used.has(p.name));
    const best = free[0];
    if (!best) return undefined;
    used.add(best.name);
    out.columns[f] = expr(best);
    out.reasons[f] = why(best);
    if (free.length > 1) out.alternatives[f] = free.slice(1, 4).map((p) => p.name);
    return best;
  };
  const quote = (n: string) => (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(n) ? n : `\`${n}\``);

  // The time first: its columns are easy to tell apart, and must not be taken for quantities.
  if (want.includes('timestamp')) {
    const t = take('timestamp', rank(ps, (p) => {
      if (!noValues(p) && !timeLike(p)) return null;
      // From a header alone, only a name that says it is a time.
      if (noValues(p) && !has(p, 'timestamp', 'time', 'ts', 'at', 'date', 'datetime')) return null;
      let s = timeLike(p) ? 2 : 0;
      if (has(p, 'occurred', 'event', 'usage', 'happened', 'started')) s += 3;
      if (has(p, 'timestamp', 'time', 'ts', 'at', 'date', 'datetime')) s += 2;
      if (has(p, 'created', 'recorded', 'logged')) s += 1;
      if (has(p, 'updated', 'modified', 'deleted', 'inserted', 'synced', 'expires', 'ended')) return null;
      return noValues(p) && s < 2 ? null : s;
    }), (p) => (p.epochMs ? `ms(${quote(p.name)})` : quote(p.name)), (p) => (p.epochMs ? 'Unix milliseconds' : p.epochS ? 'Unix seconds' : p.n ? 'times' : 'named like a time'));
    if (t?.naiveTime) out.notes.push(`${t.name} has no timezone, so the period a row falls in is ambiguous. Export it in UTC with an offset; \`kirbege ledger sql\` writes a query that does.`);
    if (t && has(t, 'created', 'inserted', 'recorded')) out.notes.push(`${t.name} may be when the row was written rather than when the usage happened. Use the time your app sends to the provider as the event's timestamp.`);
  }

  if (want.includes('id')) {
    take('id', rank(ps, (p) => {
      if (p.json || p.bool || timeLike(p)) return null;
      const named = has(p, 'id', 'key', 'uuid', 'request', 'event', 'idempotency', 'transaction', 'message', 'trace', 'identifier');
      // A number column that happens to be unique in a small sample is not an event ID.
      if (!named && (p.decimal || noValues(p))) return null;
      let s = 0;
      if (p.tokens.length === 1 && p.tokens[0] === 'id') s += 3;
      if (has(p, 'request', 'event', 'idempotency', 'transaction', 'message', 'trace', 'uuid', 'identifier')) s += 3;
      if (has(p, 'id', 'key', 'uuid')) s += 1;
      if (has(p, 'customer', 'account', 'tenant', 'org', 'organization', 'workspace', 'team', 'user', 'project', 'company', 'client')) s -= 4;
      if (p.n >= 2) s += p.distinct === p.n ? 2 : -4;
      return s;
    }), (p) => quote(p.name), (p) => (p.n ? `${p.distinct === p.n ? 'unique on every row' : 'mostly unique'}` : 'named like an event ID'));
  }

  if (want.includes('customer')) {
    take('customer', rank(ps, (p) => {
      if (p.json || p.bool || timeLike(p)) return null;
      let s = 0;
      if (has(p, 'customer', 'account', 'tenant', 'org', 'organization', 'workspace', 'team', 'company', 'client', 'subscriber', 'cus')) s += 4;
      else if (has(p, 'user', 'project', 'owner', 'member')) s += 2;
      if (has(p, 'id', 'uuid', 'key')) s += 1;
      if (has(p, 'name', 'email', 'slug')) s -= 1;
      if (p.n >= 20) s += p.distinct < p.n * 0.9 ? 1 : -2;
      return s;
    }), (p) => quote(p.name), (p) => (p.n ? `${p.distinct} distinct in ${p.n} rows` : 'named like a customer ID'));
  }

  if (want.includes('quantity')) {
    const qScore = (p: Profile) => {
      if (!noValues(p) && (!p.decimal || timeLike(p))) return null;
      if (has(p, 'id', 'uuid', 'key', 'version', 'status', 'code', 'year', 'month', 'day')) return null;
      let s = p.decimal ? 1 : 0;
      if (has(p, 'quantity', 'qty', 'units', 'unit', 'usage', 'count', 'value')) s += 4;
      if (has(p, 'tokens', 'token', 'calls', 'requests', 'events', 'credits', 'messages', 'images', 'minutes', 'hours', 'seconds', 'bytes', 'gb', 'mb', 'duration', 'size', 'rows', 'queries', 'executions', 'runs')) s += 3;
      if (has(p, 'amount', 'price', 'cost', 'total', 'fee', 'cents', 'balance')) s -= 3;
      return noValues(p) && s < 3 ? null : s;
    };
    const ranked = rank(ps, qScore).filter((p) => !used.has(p.name));
    const tokenCols = ranked.filter((p) => has(p, 'tokens', 'token') && !has(p, 'total'));
    if (tokenCols.length >= 2) {
      const cols = tokenCols.slice(0, 4);
      cols.forEach((p) => used.add(p.name));
      out.columns.quantity = cols.map((p) => quote(p.name)).join(' + ');
      out.reasons.quantity = 'every token column, added up';
      out.notes.push(`${cols.map((p) => p.name).join(' and ')} are added into one quantity. If you price them differently, run one meter per column instead (quantity: ${cols[0]!.name}).`);
      const rest = ranked.filter((p) => !used.has(p.name)).slice(0, 3).map((p) => p.name);
      if (rest.length) out.alternatives.quantity = rest;
    } else {
      const q = take('quantity', ranked, (p) => quote(p.name), (p) => (p.n ? (p.integer ? 'whole numbers' : 'decimal numbers') : 'named like a quantity'));
      if (q && /(^|_)ms$|millis/i.test(q.name)) out.notes.push(`${q.name} looks like milliseconds. To bill another unit, divide: for example ${q.name} / 3600000 for hours.`);
      // A number column named like money is never picked by itself, but it is said, so a person who knows it counts
      // usage is not left guessing why nothing was suggested.
      if (!q) {
        const money = ps.filter((p) => !used.has(p.name) && p.n > 0 && p.decimal && !timeLike(p) && has(p, 'amount', 'price', 'cost', 'total', 'fee', 'cents', 'balance'));
        if (money.length) out.notes.push(`${money.map((p) => p.name).join(' and ')} ${money.length === 1 ? 'holds' : 'hold'} numbers but ${money.length === 1 ? 'is' : 'are'} named like money, so not suggested as the quantity. If ${money.length === 1 ? 'it counts' : 'one counts'} usage (units, not money), set quantity: ${quote(money[0]!.name)}.`);
      }
    }
  }

  if (want.includes('billable')) {
    const b = rank(ps, (p) => (!p.bool && !noValues(p) ? null : has(p, 'billable', 'chargeable', 'paid') ? 3 : has(p, 'internal', 'test', 'free', 'sandbox', 'demo') ? 2 : null))[0];
    if (b && !used.has(b.name)) {
      used.add(b.name);
      const negate = has(b, 'internal', 'test', 'free', 'sandbox', 'demo');
      out.columns.billable = negate ? `not(${quote(b.name)})` : quote(b.name);
      out.reasons.billable = negate ? 'true marks usage you do not bill' : 'true or false';
    }
  }
  return out;
}

/** The suggestion as YAML to paste into the config. */
export function suggestionYaml(s: LedgerSuggestion): string {
  const order: LedgerField[] = ['customer', 'quantity', 'timestamp', 'id', 'billable', 'name'];
  const fields = order.filter((f) => s.columns[f] !== undefined);
  if (fields.length === 0) return '';
  const w = Math.max(...fields.map((f) => `${f}: ${s.columns[f]}`.length));
  const lines = fields.map((f) => {
    const kv = `${f}: ${/^[A-Za-z_][\w$.]*$/.test(s.columns[f]!) ? s.columns[f] : JSON.stringify(s.columns[f])}`;
    const alt = s.alternatives[f]?.length ? `; or ${s.alternatives[f]!.join(', ')}` : '';
    return `  ${kv.padEnd(w + 2)}  # ${s.reasons[f] ?? ''}${alt}`;
  });
  return `ledgerColumns:\n${lines.join('\n')}\n`;
}
