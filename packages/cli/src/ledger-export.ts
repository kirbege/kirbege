/**
 * `kirbege ledger export`: runs the query `ledger sql` writes against your Postgres database, BigQuery or Snowflake
 * and saves the result as CSV, so a daily job needs no export script of its own.
 *
 * BigQuery and Snowflake (see exportWarehouse below) follow the same rules: credentials from the environment only,
 * never printed; one SELECT; rows read in batches. They have no read-only transaction, so: BigQuery dry-runs the query
 * first (free) and refuses anything it does not classify as a single SELECT; Snowflake runs exactly one statement per
 * call. Use a role with read access to the usage table only.
 *
 * Safety:
 *   - The connection string comes from an environment variable (never the command line, where it would show in
 *     process lists and shell history) and is never printed; errors are passed through redactUrl().
 *   - The query runs inside a READ ONLY transaction that is rolled back at the end, with a statement timeout. The
 *     query is sent with the extended protocol, which refuses several statements in one, so an extra condition
 *     (--where) cannot end the transaction and write. Use a database user with SELECT on the usage table only.
 *   - Rows are read through a cursor in batches, so a large month never sits in memory at once.
 */
import type { SqlDialect } from '@kirbege/core';

/** The slice of node-postgres this needs: lets tests pass a fake. */
export interface PgClient {
  connect(): Promise<unknown>;
  query(q: string | { text: string; queryMode?: 'extended'; rowMode?: 'array' }): Promise<{ rows: unknown[]; fields?: { name: string }[] }>;
  end(): Promise<unknown>;
}
export type PgFactory = (connectionString: string) => Promise<PgClient>;

export class LedgerExportError extends Error {
  override name = 'LedgerExportError';
}

/** Removes connection strings and passwords from a message. */
export function redactUrl(text: string): string {
  return text.replace(/\b(postgres(?:ql)?):\/\/[^\s'"]+/gi, '$1://[REDACTED]').replace(/(password=)[^\s&]+/gi, '$1[REDACTED]');
}

async function defaultPg(connectionString: string): Promise<PgClient> {
  let mod: { default?: { Client: new (o: unknown) => PgClient }; Client?: new (o: unknown) => PgClient };
  try {
    mod = (await import('pg' as string)) as typeof mod;
  } catch {
    throw new LedgerExportError('ledger export needs the Postgres driver: npm install pg (or run `kirbege ledger sql` and export with your own client)');
  }
  const Client = mod.Client ?? mod.default!.Client;
  return new Client({ connectionString, application_name: 'kirbege-ledger-export' });
}

/**
 * A cell of the usage export, written exactly as the database gave it: this file is read back by Kirbege, not
 * opened in a spreadsheet, so values are not changed the way core's csvCell changes them (a leading apostrophe on
 * formula-like text would alter customer and event IDs).
 */
function exportCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export interface ExportResult { rows: number; columns: string[] }

/**
 * Runs `sql` (one SELECT, as `ledgerSql` writes it) read-only and calls `write` with CSV text: the header first, then
 * batches of rows.
 */
export async function exportLedger(opts: {
  dialect: SqlDialect; sql: string; connectionString: string; write: (csv: string) => void;
  pg?: PgFactory; batchSize?: number; statementTimeoutMs?: number;
}): Promise<ExportResult> {
  if (opts.dialect !== 'postgres') throw new LedgerExportError(`ledger export runs Postgres queries only. For ${opts.dialect}, run \`kirbege ledger sql --dialect ${opts.dialect}\` and the command it prints`);
  const select = opts.sql.trim().replace(/;\s*$/, '');
  if (!/^select\b/i.test(select)) throw new LedgerExportError('The query must be a single SELECT');
  const batch = Math.max(1, Math.floor(opts.batchSize ?? 10_000));
  const timeout = Math.max(1000, Math.floor(opts.statementTimeoutMs ?? 600_000));
  let client: PgClient | undefined;
  try {
    client = await (opts.pg ?? defaultPg)(opts.connectionString);
    await client.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${timeout}`);
    // A timestamp without time zone is then read as UTC, as `ledger sql` asks of psql with PGTZ=UTC.
    await client.query("SET LOCAL TimeZone = 'UTC'");
    await client.query({ text: `DECLARE kirbege_ledger NO SCROLL CURSOR FOR ${select}`, queryMode: 'extended' });
    let columns: string[] | null = null;
    let rows = 0;
    for (;;) {
      const r = await client.query({ text: `FETCH ${batch} FROM kirbege_ledger`, rowMode: 'array' });
      if (columns === null) {
        columns = (r.fields ?? []).map((f) => f.name);
        opts.write(`${columns.map(exportCell).join(',')}\n`);
      }
      if (r.rows.length === 0) break;
      opts.write(r.rows.map((row) => `${(row as unknown[]).map(exportCell).join(',')}\n`).join(''));
      rows += r.rows.length;
      if (r.rows.length < batch) break;
    }
    return { rows, columns: columns ?? [] };
  } catch (err) {
    if (err instanceof LedgerExportError) throw err;
    const text = (err as Error).message;
    // Postgres names the missing column or table as it looked it up: a capital letter there means the name was quoted.
    const hint = /\b(?:column|relation) \S*[A-Z]\S* does not exist/.test(text)
      ? '. A name written with a capital letter is looked up exactly as written: if the database has it in lower case, write it in lower case in ledgerColumns or --table'
      : '';
    throw new LedgerExportError(redactUrl(`The export query failed: ${text}${hint}`));
  } finally {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
      await client.end().catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------------------------------------- warehouses

/** The slice of @google-cloud/bigquery this needs: lets tests pass a fake. */
export interface BigQueryClient {
  createQueryJob(o: { query: string; dryRun?: boolean; location?: string; jobTimeoutMs?: number; labels?: Record<string, string> }): Promise<[BigQueryJob]>;
}
export interface BigQueryJob {
  metadata: { statistics?: { query?: { statementType?: string; totalBytesProcessed?: string } } };
  getQueryResults(o: { maxResults: number; pageToken?: string; autoPaginate: false }): Promise<[Record<string, unknown>[], { pageToken?: string } | null, { schema?: { fields?: { name: string }[] } }?]>;
}
export type BigQueryFactory = (o: { projectId?: string }) => Promise<BigQueryClient>;

/** The slice of snowflake-sdk this needs. */
export interface SnowflakeConnection {
  connect(cb: (err: Error | undefined) => void): void;
  execute(o: { sqlText: string; streamResult?: boolean; complete: (err: Error | undefined, stmt: SnowflakeStatement) => void }): void;
  destroy(cb: (err: Error | undefined) => void): void;
}
export interface SnowflakeStatement {
  getColumns(): { getName(): string }[] | undefined;
  streamRows(): AsyncIterable<Record<string, unknown>> & { on?: unknown };
}
export type SnowflakeFactory = (o: Record<string, string>) => Promise<SnowflakeConnection>;

async function optionalImport<T>(name: string, hint: string): Promise<T> {
  try {
    return (await import(name as string)) as T;
  } catch {
    throw new LedgerExportError(`ledger export --dialect ${hint} needs its driver: npm install ${name} (or run \`kirbege ledger sql\` and export with your own client)`);
  }
}

const defaultBigQuery: BigQueryFactory = async (o) => {
  const mod = await optionalImport<{ BigQuery?: new (o: unknown) => BigQueryClient; default?: { BigQuery: new (o: unknown) => BigQueryClient } }>('@google-cloud/bigquery', 'bigquery');
  const BigQuery = mod.BigQuery ?? mod.default!.BigQuery;
  return new BigQuery({ ...(o.projectId ? { projectId: o.projectId } : {}), userAgent: 'kirbege-ledger-export' });
};

const defaultSnowflake: SnowflakeFactory = async (o) => {
  const mod = await optionalImport<{ createConnection?: (o: unknown) => SnowflakeConnection; default?: { createConnection: (o: unknown) => SnowflakeConnection; configure?: (o: unknown) => void }; configure?: (o: unknown) => void }>('snowflake-sdk', 'snowflake');
  const sdk = mod.createConnection ? mod : mod.default!;
  (sdk as { configure?: (o: unknown) => void }).configure?.({ logLevel: 'ERROR' });
  return sdk.createConnection!(o);
};

/** Snowflake settings from the environment. A key file is preferred to a password. */
export function snowflakeSettings(env: Record<string, string | undefined>): Record<string, string> {
  const need = ['SNOWFLAKE_ACCOUNT', 'SNOWFLAKE_USER'];
  const missing = need.filter((k) => !env[k]);
  if (!env.SNOWFLAKE_PRIVATE_KEY_PATH && !env.SNOWFLAKE_PASSWORD) missing.push('SNOWFLAKE_PRIVATE_KEY_PATH (or SNOWFLAKE_PASSWORD)');
  if (missing.length) throw new LedgerExportError(`Set ${missing.join(', ')} for a Snowflake user with read access to the usage table only (optionally SNOWFLAKE_PRIVATE_KEY_PASSPHRASE for an encrypted key file, SNOWFLAKE_ROLE, SNOWFLAKE_WAREHOUSE, SNOWFLAKE_DATABASE, SNOWFLAKE_SCHEMA).`);
  return {
    account: env.SNOWFLAKE_ACCOUNT!, username: env.SNOWFLAKE_USER!, application: 'kirbege-ledger-export',
    // An encrypted key file needs its passphrase: without it the driver cannot read the key, and the export cannot sign in.
    ...(env.SNOWFLAKE_PRIVATE_KEY_PATH
      ? { authenticator: 'SNOWFLAKE_JWT', privateKeyPath: env.SNOWFLAKE_PRIVATE_KEY_PATH, ...(env.SNOWFLAKE_PRIVATE_KEY_PASSPHRASE ? { privateKeyPass: env.SNOWFLAKE_PRIVATE_KEY_PASSPHRASE } : {}) }
      : { password: env.SNOWFLAKE_PASSWORD! }),
    ...(env.SNOWFLAKE_ROLE ? { role: env.SNOWFLAKE_ROLE } : {}),
    ...(env.SNOWFLAKE_WAREHOUSE ? { warehouse: env.SNOWFLAKE_WAREHOUSE } : {}),
    ...(env.SNOWFLAKE_DATABASE ? { database: env.SNOWFLAKE_DATABASE } : {}),
    ...(env.SNOWFLAKE_SCHEMA ? { schema: env.SNOWFLAKE_SCHEMA } : {}),
  };
}

/** Removes anything secret-looking a warehouse driver might echo: key paths stay, passwords and tokens go. */
function redactWarehouse(text: string, env: Record<string, string | undefined>): string {
  let t = redactUrl(text);
  for (const k of ['SNOWFLAKE_PASSWORD', 'SNOWFLAKE_PRIVATE_KEY_PASSPHRASE']) { const v = env[k]; if (v && v.length >= 4) t = t.split(v).join('[REDACTED]'); }
  return t;
}

function selectOnly(sql: string): string {
  const select = sql.trim().replace(/;\s*$/, '');
  if (!/^select\b/i.test(select)) throw new LedgerExportError('The query must be a single SELECT');
  return select;
}

/** Runs the `ledger sql` query on BigQuery or Snowflake, read-only in effect (see the header), and writes CSV. */
export async function exportWarehouse(opts: {
  dialect: 'bigquery' | 'snowflake'; sql: string; env: Record<string, string | undefined>; write: (csv: string) => void;
  bigquery?: BigQueryFactory; snowflake?: SnowflakeFactory; batchSize?: number; timeoutMs?: number; location?: string;
  /** Told the dry run's estimate before the BigQuery query runs. */
  note?: (s: string) => void;
}): Promise<ExportResult> {
  const select = selectOnly(opts.sql);
  const batch = Math.max(1, Math.floor(opts.batchSize ?? 10_000));
  const timeout = Math.max(1000, Math.floor(opts.timeoutMs ?? 600_000));
  if (opts.dialect === 'bigquery') {
    try {
      const bq = await (opts.bigquery ?? defaultBigQuery)({ ...(opts.env.GOOGLE_CLOUD_PROJECT ? { projectId: opts.env.GOOGLE_CLOUD_PROJECT } : {}) });
      const loc = opts.location ?? opts.env.BIGQUERY_LOCATION;
      const [dry] = await bq.createQueryJob({ query: select, dryRun: true, ...(loc ? { location: loc } : {}) });
      const type = dry.metadata.statistics?.query?.statementType;
      if (type !== 'SELECT') throw new LedgerExportError(`BigQuery classifies the query as ${type ?? 'unknown'}, not a single SELECT: refused. Check --where.`);
      const bytes = Number(dry.metadata.statistics?.query?.totalBytesProcessed ?? 0);
      opts.note?.(`BigQuery dry run: a single SELECT reading ${(bytes / 1e9).toFixed(2)} GB.\n`);
      const [job] = await bq.createQueryJob({ query: select, jobTimeoutMs: timeout, labels: { tool: 'kirbege' }, ...(loc ? { location: loc } : {}) });
      let pageToken: string | undefined;
      let columns: string[] | null = null;
      let rows = 0;
      for (;;) {
        const [data, next, response] = await job.getQueryResults({ maxResults: batch, autoPaginate: false, ...(pageToken ? { pageToken } : {}) });
        if (columns === null) {
          columns = response?.schema?.fields?.map((f) => f.name) ?? Object.keys(data[0] ?? {});
          opts.write(`${columns.map(exportCell).join(',')}\n`);
        }
        opts.write(data.map((r) => `${columns!.map((c) => exportCell(bqValue(r[c]))).join(',')}\n`).join(''));
        rows += data.length;
        if (!next?.pageToken || data.length === 0) break;
        pageToken = next.pageToken;
      }
      return { rows, columns: columns ?? [] };
    } catch (err) {
      if (err instanceof LedgerExportError) throw err;
      throw new LedgerExportError(redactWarehouse(`The BigQuery export failed: ${(err as Error).message}`, opts.env));
    }
  }
  const settings = snowflakeSettings(opts.env);
  let conn: SnowflakeConnection | undefined;
  const run = (c: SnowflakeConnection, sqlText: string, stream = false) => new Promise<SnowflakeStatement>((resolve, reject) => {
    c.execute({ sqlText, ...(stream ? { streamResult: true } : {}), complete: (err, stmt) => (err ? reject(err) : resolve(stmt)) });
  });
  try {
    conn = await (opts.snowflake ?? defaultSnowflake)(settings);
    await new Promise<void>((resolve, reject) => conn!.connect((err) => (err ? reject(err) : resolve())));
    await run(conn, `alter session set statement_timeout_in_seconds = ${Math.ceil(timeout / 1000)}, query_tag = 'kirbege-ledger-export', timezone = 'UTC'`);
    // One statement per call (the driver's default): an extra condition cannot add a second, writing statement.
    const stmt = await run(conn, select, true);
    const columns = (stmt.getColumns() ?? []).map((c) => c.getName());
    opts.write(`${columns.map(exportCell).join(',')}\n`);
    let rows = 0;
    let buf: string[] = [];
    for await (const r of stmt.streamRows()) {
      buf.push(`${columns.map((c) => exportCell(r[c])).join(',')}\n`);
      rows++;
      if (buf.length >= batch) { opts.write(buf.join('')); buf = []; }
    }
    if (buf.length) opts.write(buf.join(''));
    return { rows, columns };
  } catch (err) {
    if (err instanceof LedgerExportError) throw err;
    throw new LedgerExportError(redactWarehouse(`The Snowflake export failed: ${(err as Error).message}`, opts.env));
  } finally {
    if (conn) await new Promise<void>((resolve) => conn!.destroy(() => resolve()));
  }
}

/** BigQuery returns timestamps and big numbers as wrapper objects with a `value`. */
function bqValue(v: unknown): unknown {
  return v && typeof v === 'object' && 'value' in (v as Record<string, unknown>) ? (v as { value: unknown }).value : v;
}
