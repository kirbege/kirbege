/**
 * Writes the export query for a usage table, from the config's ledgerColumns, for one billing period.
 *
 * The query selects the raw columns the mapping reads, under their own names, so the same mapping reads the
 * export: arithmetic, joined text and JSON fields stay in Kirbege, where they are exact and tested, rather than
 * being rewritten in four SQL dialects. Only two things happen in SQL: the period filter (half-open, in UTC, with
 * literal bounds), and the time written as ISO-8601 in UTC so no row is ever ambiguous.
 *
 * With `totals`, the query sums in the database instead: one row per customer (and pricing dimension value), so
 * the usage rows themselves never leave it. The result keeps the mapped column names, so the same mapping reads
 * it, plus three columns of its own: how many rows each line stands for, and how many of them repeat another row
 * exactly (same ID, customer, quantity and time) with the quantity they add, which Kirbege reports as potential,
 * never confirmed, just as it does when it reads the rows. With `customers`, either query reads those customers
 * only: the rows behind the findings, and nobody else's.
 *
 * Nothing is run: this prints a query for you to read and run with your own client.
 */
import { ConfigError } from './config.js';
import { columnRefs, compileLedgerColumns, isPlainColumn, type ColumnExpr, type LedgerColumns } from './ledger-columns.js';

/** Columns a totals export adds: the rows a line stands for, and the exact repeats among them. */
export const TOTALS_ROWS_COLUMN = 'kirbege_rows';
/** The earliest time among the rows a line stands for (the time column holds the latest). */
export const TOTALS_FIRST_TIME_COLUMN = 'kirbege_first_time';
export const TOTALS_REPEAT_ROWS_COLUMN = 'kirbege_repeat_rows';
export const TOTALS_REPEAT_QUANTITY_COLUMN = 'kirbege_repeat_quantity';

export const SQL_DIALECTS = ['postgres', 'bigquery', 'snowflake', 'mysql'] as const;
export type SqlDialect = (typeof SQL_DIALECTS)[number];

export interface LedgerSqlOptions {
  dialect: SqlDialect;
  /** The table or view, as you would write it in that database (schema.table, project.dataset.table). */
  table: string;
  columns: LedgerColumns;
  period: { start: string; end: string };
  /**
   * Your own extra condition, e.g. "not internal": SQL you wrote, put inside the query's WHERE in parentheses.
   * It is trusted text, the one place where this module takes SQL and not a value: never build it from anything a
   * third party supplies. It must be one self-contained condition (checkCondition): it cannot end the query, close
   * the parentheses around it, or hide the rest of the query in a comment.
   */
  where?: string;
  /** Other columns to export as they are: a pricing dimension, a customer name. */
  extra?: string[];
  /** Sum per customer (and each extra column's value) in the database, instead of exporting every row. */
  totals?: boolean;
  /** Only these customers' usage, by the value of the customer column. */
  customers?: readonly string[];
}

export interface LedgerSql {
  sql: string;
  /** The bare SELECT, with no comment, wrapper or trailing semicolon: what `ledger export` runs. */
  select: string;
  /** How to run it and save CSV, for this dialect. */
  run: string;
  notes: string[];
}

// Simple names stay unquoted, so each database applies its own case rules (Postgres folds to lower case,
// Snowflake to upper); Kirbege matches the exported header ignoring case. Only names that need quoting get it.
const SIMPLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set(['user', 'order', 'group', 'select', 'from', 'where', 'table', 'end', 'default', 'limit', 'to', 'column', 'case', 'when', 'all', 'and', 'or', 'not', 'null', 'check', 'primary', 'references', 'union', 'with', 'window', 'current_user', 'current_date', 'current_time', 'current_timestamp']);
// One exception: on Postgres, a name written with a capital letter can only be a column created under that exact
// name (an ORM's "startTime" or "userId": Prisma, Sequelize and TypeORM name columns this way). Unquoted, Postgres
// would look for "starttime" and not find it, so such a name is quoted. Redshift, which takes the same dialect,
// ignores case in quoted names unless told otherwise, so the query reads the same there.
const exactCase = (d: SqlDialect, name: string) => d === 'postgres' && /[A-Z]/.test(name);
function ident(d: SqlDialect, name: string): string {
  if (SIMPLE.test(name) && !RESERVED.has(name.toLowerCase()) && !exactCase(d, name)) return name;
  if (d === 'bigquery' || d === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}
export const tableRef = (d: SqlDialect, t: string) => {
  // A hyphen only on BigQuery, where project names have them and the whole name is written inside backticks:
  // elsewhere the name is written bare, and "--" there would start a comment.
  if (!(d === 'bigquery' ? /^[A-Za-z0-9_.$-]+$/ : /^[A-Za-z0-9_.$]+$/).test(t)) throw new ConfigError(`--table "${t}" has characters a table name cannot have: give the name as your database knows it (schema.table)`);
  return d === 'bigquery' ? `\`${t}\`` : t;
};
/** The usage table as the person named it. On Postgres, each part written with a capital letter is quoted, as a column is. */
const usageTable = (d: SqlDialect, t: string) => {
  const ref = tableRef(d, t);
  return d === 'postgres' ? ref.split('.').map((part) => (exactCase(d, part) ? `"${part}"` : part)).join('.') : ref;
};
/**
 * A value as a string literal, read as the same text by every database of the dialect. A quote is doubled everywhere.
 * A backslash is where the dialects part: BigQuery, Snowflake and MySQL read it inside a literal as the start of an
 * escape, so `'ACME\jsmith'` names another customer and `\'` ends the literal early; there it is doubled. Under
 * "postgres" the query may run on Postgres (a backslash is itself) or on Redshift (an escape), so neither spelling
 * is right for both: the backslash is written as chr(92), which both read the same way. Control characters are
 * refused: no customer ID or meter name holds one, and each dialect reads them its own way.
 */
export function sqlString(d: SqlDialect, v: string): string {
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new ConfigError(`${JSON.stringify(v)} holds a control character, which a query cannot name safely`);
  const quoted = (x: string) => `'${x.replace(/'/g, "''")}'`;
  if (!v.includes('\\')) return quoted(v);
  if (d === 'postgres') return `(${v.split('\\').map(quoted).join(' || chr(92) || ')})`;
  return quoted(v.replace(/\\/g, '\\\\'));
}

/**
 * Checks that an extra condition (--where) is one self-contained expression, and returns it trimmed. It is SQL the
 * person running the command wrote, and it stays theirs: it may name any column, call functions and hold a
 * subquery. What it may not do is change the query around it. Refused: a semicolon (a second statement), a comment
 * (the rest of the query would be commented away), a closing parenthesis with no opening one before it (it would end
 * the condition and carry on outside it, with a UNION for instance), and a quote or parenthesis left open.
 *
 * To know what is inside quotes, this reads them as the database will, and refuses whatever the databases of a
 * dialect do not all read alike, so that text it takes for quoted is never SQL to the database:
 *   - quotes: ' and " everywhere; the backtick on MySQL and BigQuery only (elsewhere it is no quote, and is refused);
 *   - a backslash inside quotes: on BigQuery it always escapes the next character. Everywhere else whether it does
 *     depends on the kind of literal or on a server setting, so it is refused: write chr(92) or char(92) outside;
 *   - text quoted another way is refused: dollar quoting (Postgres, Snowflake) and triple quotes (BigQuery);
 *   - comments: --, and / followed by *, everywhere; # on MySQL and BigQuery; // on Snowflake.
 */
export function checkCondition(d: SqlDialect, raw: string): string {
  const w = raw.trim();
  const refuse = (why: string) => new ConfigError(`--where (${JSON.stringify(w.length > 80 ? `${w.slice(0, 80)}...` : w)}) ${why}. Give one condition, as you would write it after AND, such as: not internal`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(w)) throw refuse('holds a control character');
  const backtickQuotes = d === 'mysql' || d === 'bigquery';
  const triple = (ch: string) => refuse(`uses triple quotes (${ch}${ch}${ch}): write the text in single quotes`);
  let depth = 0;
  for (let i = 0; i < w.length; i++) {
    const ch = w[i]!;
    const next = w[i + 1];
    if (ch === "'" || ch === '"' || (ch === '`' && backtickQuotes)) {
      if (d === 'bigquery' && next === ch && w[i + 2] === ch) throw triple(ch);
      // To the closing quote; a doubled quote is the quote itself (on BigQuery, one text ending and the next starting).
      let j = i + 1;
      for (;; j++) {
        if (j >= w.length) throw refuse(`has a ${ch} that is never closed`);
        if (w[j] === '\\') {
          if (d !== 'bigquery') throw refuse(`has a backslash inside quotes, which ${d === 'postgres' ? 'Postgres and Redshift read' : `${d === 'mysql' ? 'MySQL' : 'Snowflake'} reads`} differently from one kind of quote or server setting to the next: write it as ${d === 'mysql' ? 'char(92)' : 'chr(92)'}, outside the quotes`);
          j++;
        } else if (w[j] === ch) {
          if (w[j + 1] !== ch) break;
          if (d === 'bigquery' && w[j + 2] === ch) throw triple(ch);
          j++;
        }
      }
      i = j;
    } else if (ch === '`') throw refuse('holds a backtick, which is not a quote in this dialect');
    else if (ch === ';') throw refuse('holds a semicolon: one condition, not a second statement');
    else if ((ch === '-' && next === '-') || (ch === '/' && next === '*') || (ch === '#' && backtickQuotes) || (ch === '/' && next === '/' && d === 'snowflake')) throw refuse('holds a comment, which would hide the rest of the query');
    else if (ch === '$' && ((d === 'postgres' && /^\$[A-Za-z_0-9]*\$/.test(w.slice(i))) || (d === 'snowflake' && next === '$'))) throw refuse('uses dollar quoting: write the text in single quotes');
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth < 0) throw refuse('closes a parenthesis it did not open');
  }
  if (depth !== 0) throw refuse('leaves a parenthesis open');
  return w;
}

function isoUtc(d: SqlDialect, col: string): string {
  switch (d) {
    case 'postgres': return `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    case 'bigquery': return `format_timestamp('%Y-%m-%dT%H:%M:%E3SZ', ${col})`;
    case 'snowflake': return `to_varchar(convert_timezone('UTC', ${col}), 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"')`;
    case 'mysql': return `date_format(${col}, '%Y-%m-%dT%H:%i:%s.%fZ')`;
  }
}
function timeLiteral(d: SqlDialect, iso: string): string {
  const plain = iso.replace(/\.\d+Z$/, 'Z');
  switch (d) {
    case 'postgres': return `timestamptz ${sqlString(d, plain)}`;
    case 'bigquery': return `timestamp ${sqlString(d, plain)}`;
    case 'snowflake': return `${sqlString(d, plain)}::timestamp_tz`;
    case 'mysql': return sqlString(d, plain.replace('T', ' ').replace('Z', ''));
  }
}
const jsonText = (d: SqlDialect, col: string) => (d === 'bigquery' ? `to_json_string(${col})` : d === 'snowflake' ? `to_json(${col})` : col);
const TEXT_TYPE: Record<SqlDialect, string> = { postgres: 'text', bigquery: 'string', snowflake: 'varchar', mysql: 'char' };
const asText = (d: SqlDialect, expr: string) => `cast(${expr} as ${TEXT_TYPE[d]})`;

/**
 * A column that totals are grouped by, told apart exactly. MySQL compares text without regard to case, accents or (in
 * most collations) trailing spaces unless the column says otherwise, so `Acme` and `acme` would come out as one customer
 * with both usages; its bytes are compared instead, and written back as text by `exactOut`. On Postgres a citext column
 * does the same, and is plain text once cast.
 */
const exactKey = (d: SqlDialect, col: string) => (d === 'mysql' ? `cast(convert(${col} using utf8mb4) as binary)` : d === 'postgres' ? asText(d, col) : col);
const exactOut = (d: SqlDialect, col: string) => (d === 'mysql' ? `convert(${col} using utf8mb4)` : col);

/** True for a decimal literal whose reciprocal terminates (only factors 2 and 5), so dividing a sum by it is exact. */
function dividesExactly(literal: string): boolean {
  let n = BigInt(literal.replace('.', '').replace(/^-/, '') || '0');
  if (n === 0n) return false;
  for (const f of [2n, 5n]) while (n % f === 0n) n /= f;
  return n === 1n;
}
/**
 * The one column a quantity is a multiple of (`tokens`, `tokens / 1000`, `2 * calls`), or null. Only such a
 * quantity can be summed in the database and mapped afterwards: the sum of the rows is then the mapping of the sum.
 */
function scaledColumn(e: ColumnExpr): string | null {
  if (isPlainColumn(e)) return e.name;
  if (e.k !== 'bin') return null;
  if (e.op === '*') return e.l.k === 'num' ? scaledColumn(e.r) : e.r.k === 'num' ? scaledColumn(e.l) : null;
  if (e.op === '/' && e.r.k === 'num' && dividesExactly(e.r.v)) return scaledColumn(e.l);
  return null;
}

const RUN: Record<SqlDialect, string> = {
  postgres: 'PGTZ=UTC psql "$DATABASE_URL" -X -q -f usage.sql > usage.csv',
  bigquery: 'bq query --format=csv --use_legacy_sql=false --max_rows=100000000 "$(cat usage.sql)" > usage.csv',
  snowflake: 'snowsql -f usage.sql -o output_format=csv -o header=true -o timing=false -o friendly=false > usage.csv',
  mysql: 'mysql --batch < usage.sql > usage.tsv   (tab-separated: kirbege reads it as it is)',
};

export function ledgerSql(o: LedgerSqlOptions): LedgerSql {
  const d = o.dialect;
  if (!SQL_DIALECTS.includes(d)) throw new ConfigError(`--dialect must be one of ${SQL_DIALECTS.join(', ')}`);
  const c = compileLedgerColumns(o.columns)!;
  for (const f of ['customer', 'quantity', 'timestamp'] as const) {
    if (!c.exprs[f]) throw new ConfigError(`ledgerColumns.${f} is not set: name the column that holds the ${f === 'timestamp' ? 'time the usage happened' : f} (run \`kirbege ledger check\` on a sample export for a suggestion)`);
  }
  const t = c.exprs.timestamp!;
  // The time: a plain column (a timestamp type), or ms()/seconds() of a plain column (a number).
  let timeCol: string;
  let epoch: 'ms' | 'seconds' | null = null;
  if (isPlainColumn(t)) timeCol = t.name;
  else if (t.k === 'fn' && (t.name === 'ms' || t.name === 'seconds') && isPlainColumn(t.arg)) { timeCol = t.arg.name; epoch = t.name; }
  else throw new ConfigError(`ledgerColumns.timestamp (${o.columns.timestamp}) must be one column, or ms(column) or seconds(column), for the query to filter the period on it`);

  // Every column the mapping reads, plus the extras, in a stable order.
  const cols: string[] = [];
  const jsonCols = new Set<string>();
  const visit = (e: ColumnExpr) => {
    if (e.k === 'col') { if (e.path.length) jsonCols.add(e.name); }
    else if (e.k === 'bin') { visit(e.l); visit(e.r); }
    else if (e.k === 'fn') visit(e.arg);
  };
  for (const f of ['id', 'customer', 'quantity', 'timestamp', 'billable', 'name'] as const) {
    const e = c.exprs[f];
    if (!e) continue;
    visit(e);
    for (const n of columnRefs(e)) if (!cols.includes(n)) cols.push(n);
  }
  for (const n of o.extra ?? []) if (!cols.includes(n)) cols.push(n);

  // Columns are qualified with the table's alias: a select alias with the column's own name (the formatted time)
  // then never shadows the stored column in WHERE, in any dialect.
  const q = (n: string) => `u.${ident(d, n)}`;
  const select = cols.map((n) => {
    const expr = n === timeCol && !epoch ? isoUtc(d, q(n)) : jsonCols.has(n) ? jsonText(d, q(n)) : q(n);
    return expr === q(n) ? expr : `${expr} as ${ident(d, n)}`;
  });
  if (o.customers && !isPlainColumn(c.exprs.customer!)) throw new ConfigError(`ledgerColumns.customer (${o.columns.customer}) must be one column for the query to choose customers by it`);
  if (o.customers?.length === 0) throw new ConfigError('No customers to export: the list is empty');
  const tref = q(timeCol);
  const bound = (iso: string) => {
    if (!epoch) return timeLiteral(d, iso);
    const ms = Date.parse(iso);
    return String(epoch === 'ms' ? ms : Math.floor(ms / 1000));
  };
  const where = [
    `${tref} >= ${bound(o.period.start)}`, `${tref} < ${bound(o.period.end)}`,
    // Compared as text, so a numeric customer column takes the same list in every dialect.
    ...(o.customers ? [`${d === 'mysql' ? `convert(${q((c.exprs.customer as { name: string }).name)} using utf8mb4) collate utf8mb4_bin` : asText(d, q((c.exprs.customer as { name: string }).name))} in (${o.customers.map((v) => sqlString(d, v)).join(', ')})`] : []),
    ...(o.where?.trim() ? [`(${checkCondition(d, o.where)})`] : []),
  ];
  if (o.totals) return totalsSql(o, { c, timeCol, epoch, where, jsonCols });
  const lines = [
    `-- Usage for ${o.period.start} to ${o.period.end} (UTC), for kirbege. Written by \`kirbege ledger sql\`.`,
    ...(d === 'mysql' && !epoch ? ['set time_zone = \'+00:00\';'] : []),
    ...(d === 'postgres' ? ['copy (', 'select'] : ['select']),
    select.map((s) => `  ${s}`).join(',\n'),
    `from ${usageTable(d, o.table)} as u`,
    `where ${where.join('\n  and ')}`,
    ...(d === 'postgres' ? [') to stdout with csv header'] : []),
  ];
  const notes: string[] = [];
  if (!epoch) {
    if (d === 'postgres') notes.push(`${timeCol} is written in UTC. For a timestamptz column this is exact; for a timestamp without time zone, run with PGTZ=UTC so its values are taken as UTC.`);
    if (d === 'mysql') notes.push(`set time_zone makes a TIMESTAMP column come out in UTC; a DATETIME column is written as stored, so it must already hold UTC.`);
    if (d === 'bigquery') notes.push(`${timeCol} must be a TIMESTAMP; for a DATETIME holding UTC, wrap it: timestamp(${timeCol}).`);
  }
  if (jsonCols.size) notes.push(`${[...jsonCols].join(', ')} ${jsonCols.size === 1 ? 'is' : 'are'} exported whole, as JSON; Kirbege reads the fields from it.`);
  if (o.columns.quantity && /\+|-|\*|\//.test(o.columns.quantity)) notes.push(`The quantity (${o.columns.quantity}) is computed by Kirbege from the exported columns, exactly; an empty cell leaves the row without a quantity, so coalesce nullable columns in your table or view.`);
  const select_ = ['select', select.map((s) => `  ${s}`).join(',\n'), `from ${usageTable(d, o.table)} as u`, `where ${where.join('\n  and ')}`].join('\n');
  return { sql: `${lines.join('\n')};\n`, select: select_, run: RUN[d], notes };
}

/**
 * The totals query. Three levels, the same in every dialect: the rows of the period under fixed names; then one line per
 * exact row (customer, quantity, time, and the ID where there is one) with how often it occurs; then one line per customer.
 */
function totalsSql(o: LedgerSqlOptions, m: { c: NonNullable<ReturnType<typeof compileLedgerColumns>>; timeCol: string; epoch: 'ms' | 'seconds' | null; where: string[]; jsonCols: Set<string> }): LedgerSql {
  const d = o.dialect;
  const { c, timeCol, epoch } = m;
  const one = (f: 'customer' | 'id' | 'billable', what: string): string | undefined => {
    const e = c.exprs[f];
    if (!e) return undefined;
    const refs = columnRefs(e);
    const plain = f === 'billable' ? isPlainColumn(e) || (e.k === 'fn' && e.name === 'not' && isPlainColumn(e.arg)) : f === 'customer' ? isPlainColumn(e) : refs.length === 1 && !m.jsonCols.has(refs[0]!);
    if (!plain) throw new ConfigError(`ledgerColumns.${f} (${o.columns[f]}) must be ${what} for totals to be summed in the database: export the rows instead (without --totals), or sum over a view that has it as a column`);
    return refs[0]!;
  };
  const customerCol = one('customer', 'one column')!;
  const quantityCol = scaledColumn(c.exprs.quantity!);
  if (!quantityCol) throw new ConfigError(`ledgerColumns.quantity (${o.columns.quantity}) must be one column, or one column times or divided by a number, for totals to be summed in the database: a sum of rows is then the same as the mapping of the sum. Export the rows instead (without --totals), or sum over a view that has the quantity as a column`);
  const idCol = one('id', 'read from one column');
  const billableCol = one('billable', 'one column, or not(column)');
  const roles = new Set([customerCol, quantityCol, timeCol, ...(idCol ? [idCol] : []), ...(billableCol ? [billableCol] : [])]);
  if (roles.size !== 3 + (idCol ? 1 : 0) + (billableCol ? 1 : 0)) throw new ConfigError('ledgerColumns reads one column as two things (customer, quantity, timestamp, id, billable): totals need a column for each');
  // Kept as they are, one line per value: a pricing dimension.
  const extras = (o.extra ?? []).filter((n, i, all) => !roles.has(n) && all.indexOf(n) === i);
  // A customer's name: any one value of it.
  const names = (c.exprs.name ? columnRefs(c.exprs.name) : []).filter((n) => !roles.has(n) && !extras.includes(n));

  const u = (n: string) => `u.${ident(d, n)}`;
  const inner = [
    `${exactKey(d, u(customerCol))} as c_customer`, `${u(quantityCol)} as c_quantity`,
    `${epoch ? u(timeCol) : isoUtc(d, u(timeCol))} as c_time`,
    ...(idCol ? [`${exactKey(d, u(idCol))} as c_id`] : []),
    ...(billableCol ? [`${u(billableCol)} as c_billable`] : []),
    // (Not cast on Postgres: a boolean would be written otherwise than in an export of the rows.)
    ...extras.map((n, i) => `${d === 'mysql' ? exactKey(d, u(n)) : u(n)} as x${i}`),
    // As text, so that any one of them can be taken with max() whatever the column's type.
    ...names.map((n, i) => `${asText(d, m.jsonCols.has(n) ? jsonText(d, u(n)) : u(n))} as n${i}`),
  ];
  const rowsOf = (cols: string[]) => ['select', cols.map((x) => `      ${x}`).join(',\n'), `    from ${usageTable(d, o.table)} as u`, `    where ${m.where.join('\n      and ')}`].join('\n');
  const keys = ['c_customer', ...(billableCol ? ['c_billable'] : []), ...extras.map((_, i) => `x${i}`)];
  // Exact repeats are counted before summing, since a sum has no rows left to compare.
  const exact = ['c_customer', 'c_quantity', 'c_time', ...(idCol ? ['c_id'] : []), ...keys.slice(1)];
  const from = `(\n  select ${exact.map((k) => `e.${k}`).join(', ')}${names.map((_, i) => `, max(e.n${i}) as n${i}`).join('')}, count(*) as n\n  from (\n    ${rowsOf(inner)}\n  ) as e\n  group by ${exact.map((k) => `e.${k}`).join(', ')}\n) as r`;
  const select = [
    `${exactOut(d, 'r.c_customer')} as ${ident(d, customerCol)}`,
    ...(billableCol ? [`r.c_billable as ${ident(d, billableCol)}`] : []),
    ...extras.map((n, i) => `${exactOut(d, `r.x${i}`)} as ${ident(d, n)}`),
    // Empty when any of the customer's rows has no quantity: Kirbege then refuses the line, as it refuses the row.
    `case when count(r.c_quantity) = count(*) then sum(r.c_quantity * r.n) end as ${ident(d, quantityCol)}`,
    `max(r.c_time) as ${ident(d, timeCol)}`,
    ...(idCol ? [`cast(null as ${TEXT_TYPE[d]}) as ${ident(d, idCol)}`] : []),
    ...names.map((n, i) => `max(r.n${i}) as ${ident(d, n)}`),
    `sum(r.n) as ${TOTALS_ROWS_COLUMN}`,
    `min(r.c_time) as ${TOTALS_FIRST_TIME_COLUMN}`,
    `sum(r.n - 1) as ${TOTALS_REPEAT_ROWS_COLUMN}`,
    `sum(r.c_quantity * (r.n - 1)) as ${TOTALS_REPEAT_QUANTITY_COLUMN}`,
  ];
  const body = ['select', select.map((s) => `  ${s}`).join(',\n'), `from ${from}`, `group by ${keys.map((k) => `r.${k}`).join(', ')}`].join('\n');
  const lines = [
    `-- Usage totals per customer for ${o.period.start} to ${o.period.end} (UTC), for kirbege. Written by \`kirbege ledger sql --totals\`.`,
    ...(d === 'mysql' && !epoch ? ['set time_zone = \'+00:00\';'] : []),
    ...(d === 'postgres' ? ['copy (', body, ') to stdout with csv header'] : [body]),
  ];
  const notes: string[] = [
    `One line per customer${extras.length ? ` and ${extras.join(', ')}` : ''}: the usage rows stay in the database. Checks that compare events one by one (a send log, evidence packs, Stripe's error reports) need the rows of the customers concerned: export those with --customers-from <report.json>.`,
    `${quantityCol} must be a numeric column. A customer with a row that has no ${quantityCol} comes out with an empty total, which Kirbege refuses: coalesce a nullable column in your table or view.`,
  ];
  if (!isPlainColumn(c.exprs.quantity!)) notes.push(`The quantity (${o.columns.quantity}) is computed by Kirbege from each customer's summed ${quantityCol}.`);
  if (!epoch && d === 'postgres') notes.push(`${timeCol} is written in UTC. For a timestamptz column this is exact; for a timestamp without time zone, run with PGTZ=UTC so its values are taken as UTC.`);
  if (!epoch && d === 'bigquery') notes.push(`${timeCol} must be a TIMESTAMP; for a DATETIME holding UTC, wrap it: timestamp(${timeCol}).`);
  return { sql: `${lines.join('\n')};\n`, select: body, run: RUN[d], notes };
}
