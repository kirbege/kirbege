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
  /** Your own extra condition, appended as is, e.g. "not internal". */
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
function ident(d: SqlDialect, name: string): string {
  if (SIMPLE.test(name) && !RESERVED.has(name.toLowerCase())) return name;
  if (d === 'bigquery' || d === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}
export const tableRef = (d: SqlDialect, t: string) => {
  if (!/^[A-Za-z0-9_.$-]+$/.test(t)) throw new ConfigError(`--table "${t}" has characters a table name cannot have: give the name as your database knows it (schema.table)`);
  return d === 'bigquery' ? `\`${t}\`` : t;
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
    ...(o.customers ? [`${asText(d, q((c.exprs.customer as { name: string }).name))} in (${o.customers.map((v) => sqlString(d, v)).join(', ')})`] : []),
    ...(o.where ? [`(${o.where})`] : []),
  ];
  if (o.totals) return totalsSql(o, { c, timeCol, epoch, where, jsonCols });
  const lines = [
    `-- Usage for ${o.period.start} to ${o.period.end} (UTC), for kirbege. Written by \`kirbege ledger sql\`.`,
    ...(d === 'mysql' && !epoch ? ['set time_zone = \'+00:00\';'] : []),
    ...(d === 'postgres' ? ['copy (', 'select'] : ['select']),
    select.map((s) => `  ${s}`).join(',\n'),
    `from ${tableRef(d, o.table)} as u`,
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
  const select_ = ['select', select.map((s) => `  ${s}`).join(',\n'), `from ${tableRef(d, o.table)} as u`, `where ${where.join('\n  and ')}`].join('\n');
  return { sql: `${lines.join('\n')};\n`, select: select_, run: RUN[d], notes };
}

/**
 * The totals query. Three levels, the same in every dialect: the rows of the period under fixed names; then, when
 * the ledger has IDs, one line per exact row with how often it occurs; then one line per customer.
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
    `${u(customerCol)} as c_customer`, `${u(quantityCol)} as c_quantity`,
    `${epoch ? u(timeCol) : isoUtc(d, u(timeCol))} as c_time`,
    ...(idCol ? [`${u(idCol)} as c_id`] : []),
    ...(billableCol ? [`${u(billableCol)} as c_billable`] : []),
    ...extras.map((n, i) => `${u(n)} as x${i}`),
    // As text, so that any one of them can be taken with max() whatever the column's type.
    ...names.map((n, i) => `${asText(d, m.jsonCols.has(n) ? jsonText(d, u(n)) : u(n))} as n${i}`),
  ];
  const rowsOf = (cols: string[]) => ['select', cols.map((x) => `      ${x}`).join(',\n'), `    from ${tableRef(d, o.table)} as u`, `    where ${m.where.join('\n      and ')}`].join('\n');
  const keys = ['c_customer', ...(billableCol ? ['c_billable'] : []), ...extras.map((_, i) => `x${i}`)];
  // With IDs: exact repeats are counted before summing, since a sum has no rows left to compare.
  const exact = ['c_customer', 'c_quantity', 'c_time', 'c_id', ...keys.slice(1)];
  const from = idCol
    ? `(\n  select ${exact.map((k) => `e.${k}`).join(', ')}${names.map((_, i) => `, max(e.n${i}) as n${i}`).join('')}, count(*) as n\n  from (\n    ${rowsOf(inner)}\n  ) as e\n  group by ${exact.map((k) => `e.${k}`).join(', ')}\n) as r`
    : `(\n    ${rowsOf([...inner, '1 as n'])}\n) as r`;
  const hasId = `r.c_id is not null and ${asText(d, 'r.c_id')} <> ''`;
  const select = [
    `r.c_customer as ${ident(d, customerCol)}`,
    ...(billableCol ? [`r.c_billable as ${ident(d, billableCol)}`] : []),
    ...extras.map((n, i) => `r.x${i} as ${ident(d, n)}`),
    // Empty when any of the customer's rows has no quantity: Kirbege then refuses the line, as it refuses the row.
    `case when count(r.c_quantity) = count(*) then sum(r.c_quantity * r.n) end as ${ident(d, quantityCol)}`,
    `max(r.c_time) as ${ident(d, timeCol)}`,
    ...(idCol ? [`cast(null as ${TEXT_TYPE[d]}) as ${ident(d, idCol)}`] : []),
    ...names.map((n, i) => `max(r.n${i}) as ${ident(d, n)}`),
    `sum(r.n) as ${TOTALS_ROWS_COLUMN}`,
    ...(idCol ? [
      `sum(case when ${hasId} then r.n - 1 else 0 end) as ${TOTALS_REPEAT_ROWS_COLUMN}`,
      `sum(case when ${hasId} then r.c_quantity * (r.n - 1) else 0 end) as ${TOTALS_REPEAT_QUANTITY_COLUMN}`,
    ] : []),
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
