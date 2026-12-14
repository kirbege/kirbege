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
}

export interface Db {
  /** A transaction as the owner role (bypasses row-level security). */
  system<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** A transaction as hub_app with app.org_id (and app.user_id) set. */
  tenant<T>(orgId: string, fn: (tx: Tx) => Promise<T>, userId?: string): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function enterTenant(tx: Tx, orgId: string, userId?: string): Promise<void> {
  if (!UUID.test(orgId)) throw new Error('invalid organization id');
  await tx.query('set local role hub_app');
  await tx.query("select set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)", [orgId, userId ?? '']);
}

export async function createPgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  // PGlite is single-connection: serialize transactions.
  let chain: Promise<unknown> = Promise.resolve();
  const run = <T>(fn: (tx: Tx) => Promise<T>, tenant?: { orgId: string; userId?: string }): Promise<T> => {
    const next = chain.then(() => pg.transaction(async (t) => {
      const tx: Tx = { query: async <R>(sql: string, params?: unknown[]) => (await t.query<R>(sql, params as never[])).rows };
      if (tenant) await enterTenant(tx, tenant.orgId, tenant.userId);
      return fn(tx);
    }));
    chain = next.catch(() => undefined);
    return next as Promise<T>;
  };
  return {
    system: (fn) => run(fn),
    tenant: (orgId, fn, userId) => run(fn, { orgId, ...(userId ? { userId } : {}) }),
    exec: async (sql) => { await pg.exec(sql); },
    close: async () => { await pg.close(); },
  };
}

export async function createPostgresDb(connectionString: string, log?: Logger): Promise<Db> {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, max: 10 });
  // An idle client whose connection the server closes (Neon suspending a compute, a restart, a network blip) emits
  // 'error' on the pool; without a listener that crashes the process. The pool drops the client and opens a new one.
  pool.on('error', (err) => log?.warn('idle database connection lost', { code: (err as { code?: string }).code ?? err.name }));
  const run = async <T>(fn: (tx: Tx) => Promise<T>, tenant?: { orgId: string; userId?: string }): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const tx: Tx = { query: async <R>(sql: string, params?: unknown[]) => (await client.query(sql, params)).rows as R[] };
      if (tenant) await enterTenant(tx, tenant.orgId, tenant.userId);
      const out = await fn(tx);
      await client.query('commit');
      return out;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  };
  return {
    system: (fn) => run(fn),
    tenant: (orgId, fn, userId) => run(fn, { orgId, ...(userId ? { userId } : {}) }),
    // One client for the whole script: a script that fails inside begin ... commit must be rolled back on the same
    // connection, or the pool would hand out a connection stuck in an aborted transaction.
    exec: async (sql) => {
      const client = await pool.connect();
      try {
        await client.query(sql);
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    close: async () => { await pool.end(); },
  };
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
