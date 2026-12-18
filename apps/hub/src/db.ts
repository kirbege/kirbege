/**
 * Database access. One interface over node-postgres (production) and PGlite (tests and local development: real
 * Postgres compiled to WebAssembly, so row-level security behaves the same).
 *
 * Two kinds of access, kept apart on purpose:
 *   - db.tenant(orgId, fn): everything that touches an organization's data. Runs as role hub_app with
 *     app.org_id set, so Postgres row-level security confines every query to that organization, even a buggy one.
 *   - db.system(fn): what must look across organizations, as the owner role: resolving a token, a session or a
 *     user's memberships, creating an organization, sign-in state (flows, passkeys, rate limits) and the scheduled
 *     jobs. Never used to read or write one organization's findings, runs or settings.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from './log.js';

export interface Tx {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** The hub's clock (Db.clock): what a transaction stamps its own records with, such as an audit entry's time. */
  now(): Date;
}

/** For the few transactions that are slow by nature (deleting an organization or an account with years of findings). */
export interface TxOptions {
  /** This transaction's own limit per statement, instead of the hub's (PostgresOptions.statementTimeoutMs). */
  statementTimeoutMs?: number;
}

/** The limit for a statement that deletes everything an organization or a person has. */
export const SLOW_STATEMENT_TIMEOUT_MS = 15 * 60_000;

export interface Db {
  /** A transaction as the owner role (bypasses row-level security). */
  system<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T>;
  /** A transaction as hub_app with app.org_id (and app.user_id) set. */
  tenant<T>(orgId: string, fn: (tx: Tx) => Promise<T>, userId?: string, opts?: TxOptions): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
  /**
   * The clock transactions read (Tx.now). The wall clock unless the application was given another (createApp sets
   * it from its own `now`), so that what a request writes carries the same time as everything else it does.
   */
  clock?: () => Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What a tenant transaction runs before anything else: the role row-level security applies to, and whose rows it may
 * see. Both ids are checked to be UUIDs and then written into the statement, so the whole entry is one round trip to
 * the database (it was three: begin, set role, set_config).
 */
function tenantSql(orgId: string, userId?: string): string {
  if (!UUID.test(orgId)) throw new Error('invalid organization id');
  if (userId !== undefined && userId !== '' && !UUID.test(userId)) throw new Error('invalid user id');
  return `set local role hub_app; select set_config('app.org_id', '${orgId}', true), set_config('app.user_id', '${userId ?? ''}', true)`;
}

export async function createPgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  // PGlite is single-connection: serialize transactions.
  let chain: Promise<unknown> = Promise.resolve();
  const run = async <T>(fn: (tx: Tx) => Promise<T>, tenant?: { orgId: string; userId?: string }): Promise<T> => {
    // An id that is not one is refused here, as a rejection like every other failure (the function is async).
    const entry = tenant ? tenantSql(tenant.orgId, tenant.userId) : null;
    const next = chain.then(() => pg.transaction(async (t) => {
      const tx: Tx = { query: async <R>(sql: string, params?: unknown[]) => (await t.query<R>(sql, params as never[])).rows, now: () => db.clock?.() ?? new Date() };
      if (entry) await t.exec(entry);
      return fn(tx);
    }));
    chain = next.catch(() => undefined);
    return next as Promise<T>;
  };
  const db: Db = {
    system: (fn) => run(fn),
    tenant: (orgId, fn, userId) => run(fn, { orgId, ...(userId ? { userId } : {}) }),
    exec: async (sql) => { await pg.exec(sql); },
    close: async () => { await pg.close(); },
  };
  return db;
}

export interface PostgresOptions {
  /**
   * A statement running longer than this is cancelled by Postgres, and a transaction left idle this long is ended
   * (HUB_DB_STATEMENT_TIMEOUT_MS; 0: no limit). Without it one stuck query holds a connection for good, and ten of
   * them stop the hub.
   */
  statementTimeoutMs?: number;
  /** How long a request waits for a connection (a free one, or a new one to open) before it fails. */
  connectTimeoutMs?: number;
  /** Connections kept at most (HUB_DB_POOL_MAX). */
  poolMax?: number;
}

export const DB_STATEMENT_TIMEOUT_MS = 60_000;
export const DB_CONNECT_TIMEOUT_MS = 10_000;
export const DB_POOL_MAX = 10;
/** What node-postgres says when no answer came within a query's own time limit (the client-side backstop below). */
const READ_TIMEOUT = 'Query read timeout';

/** The pool had no connection to give within the wait: the hub is busy or the database is unreachable. */
export class DbUnavailableError extends Error {
  constructor(cause: unknown) {
    super('no database connection was available in time', { cause });
    this.name = 'DbUnavailableError';
  }
}

/** The request can be tried again shortly: no connection in time, or the database cancelled a statement at its time limit. */
export function isDbBusy(err: unknown): boolean {
  if (err instanceof DbUnavailableError) return true;
  const code = (err as { code?: unknown } | null)?.code;
  // 57014 query_canceled (statement_timeout), 25P03 idle_in_transaction_session_timeout, 53300 too_many_connections.
  return code === '57014' || code === '25P03' || code === '53300' || (err instanceof Error && err.message === READ_TIMEOUT);
}

export async function createPostgresDb(connectionString: string, log?: Logger, opts: PostgresOptions = {}): Promise<Db> {
  const { default: pg } = await import('pg');
  const statementMs = Math.max(0, Math.floor(opts.statementTimeoutMs ?? DB_STATEMENT_TIMEOUT_MS));
  const pool = new pg.Pool({
    connectionString, max: opts.poolMax ?? DB_POOL_MAX,
    // Without this a request waits for a connection for ever: when the pool is exhausted or the database is down,
    // requests pile up until the process runs out of memory instead of failing one by one.
    connectionTimeoutMillis: opts.connectTimeoutMs ?? DB_CONNECT_TIMEOUT_MS,
    keepAlive: true,
  });
  // An idle client whose connection the server closes (Neon suspending a compute, a restart, a network blip) emits
  // 'error' on the pool; without a listener that crashes the process. The pool drops the client and opens a new one.
  pool.on('error', (err) => log?.warn('idle database connection lost', { code: (err as { code?: string }).code ?? err.name }));
  // Set inside each transaction ("set local"), not as connection settings: a connection pooler in transaction mode
  // (PgBouncer, Neon's pooled address) refuses or forgets settings sent when the connection opens.
  // A transaction may ask for a longer limit (TxOptions), never for none where the hub has one.
  const limitFor = (opts?: TxOptions) => (statementMs > 0 && opts?.statementTimeoutMs ? Math.max(statementMs, Math.floor(opts.statementTimeoutMs)) : statementMs);
  /**
   * A client in use. The pool listens for a lost connection only while a client is idle; in use, an 'error' event
   * with no listener would end the process. Here it is remembered, and the client is discarded on release.
   */
  const checkout = async () => {
    let client;
    try {
      client = await pool.connect();
    } catch (err) {
      if (err instanceof Error && /timeout exceeded when trying to connect/.test(err.message)) throw new DbUnavailableError(err);
      throw err;
    }
    const state: { lost?: Error } = {};
    const onLost = (err: Error) => { state.lost = err; };
    client.on('error', onLost);
    return { client, state, release: () => { client.removeListener('error', onLost); client.release(state.lost); } };
  };
  const run = async <T>(fn: (tx: Tx) => Promise<T>, tenant?: { orgId: string; userId?: string }, opts?: TxOptions): Promise<T> => {
    const limitMs = limitFor(opts);
    const limits = limitMs > 0 ? `set local statement_timeout = ${limitMs}; set local idle_in_transaction_session_timeout = ${limitMs}; ` : '';
    // The ids are checked (and refused) here, before a connection is taken.
    const entry = `begin; ${limits}${tenant ? tenantSql(tenant.orgId, tenant.userId) : ''}`;
    const { client, state, release } = await checkout();
    try {
      await client.query(entry);
      const tx: Tx = {
        now: () => db.clock?.() ?? new Date(),
        query: async <R>(sql: string, params?: unknown[]) => {
          try {
            // query_timeout is the client's own limit, a little past the database's: the answer to a network that
            // has gone silent, where the database's cancel would never arrive.
            const config = { text: sql, ...(params ? { values: params } : {}), ...(limitMs > 0 ? { query_timeout: limitMs + 5_000 } : {}) };
            return (await client.query(config)).rows as R[];
          } catch (err) {
            // The statement may still be running on this connection: it cannot be used again.
            if (err instanceof Error && err.message === READ_TIMEOUT) state.lost = err;
            throw err;
          }
        },
      };
      const out = await fn(tx);
      await client.query('commit');
      return out;
    } catch (err) {
      if (!state.lost) await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      release();
    }
  };
  const db: Db = {
    system: (fn, opts) => run(fn, undefined, opts),
    tenant: (orgId, fn, userId, opts) => run(fn, { orgId, ...(userId ? { userId } : {}) }, opts),
    // One client for the whole script: a script that fails inside begin ... commit must be rolled back on the same
    // connection, or the pool would hand out a connection stuck in an aborted transaction. No time limit: migrations
    // build indexes.
    exec: async (sql) => {
      const { client, state, release } = await checkout();
      try {
        await client.query(sql);
      } catch (err) {
        if (!state.lost) await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        release();
      }
    },
    close: async () => { await pool.end(); },
  };
  return db;
}

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

/** Any constant shared by every hub: the key of the advisory lock migrations take. */
const MIGRATION_LOCK = 4_242_017;

/** Applies migrations/NNN_*.sql in order, each once. */
export async function migrate(db: Db, dir = MIGRATIONS): Promise<string[]> {
  await db.exec(`begin;\nselect pg_advisory_xact_lock(${MIGRATION_LOCK});\ncreate table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now());\ncommit;`);
  const done = new Set((await db.system((tx) => tx.query<{ name: string }>('select name from schema_migrations'))).map((r) => r.name));
  const applied: string[] = [];
  for (const name of readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort()) {
    if (done.has(name)) continue;
    const sql = readFileSync(join(dir, name), 'utf8');
    // Two hubs can start at once (a zero-downtime deploy starts the new one before stopping the old). The lock makes
    // the second wait; claiming the name first makes it fail on the primary key, roll back and skip the migration.
    try {
      await db.exec(`begin;\nselect pg_advisory_xact_lock(${MIGRATION_LOCK});\ninsert into schema_migrations (name) values ('${name.replace(/'/g, "''")}');\n${sql}\ncommit;`);
    } catch (err) {
      if ((err as { code?: string }).code === '23505' && /schema_migrations/.test(String((err as { constraint?: string }).constraint ?? (err as Error).message))) continue;
      throw err;
    }
    applied.push(name);
  }
  return applied;
}
