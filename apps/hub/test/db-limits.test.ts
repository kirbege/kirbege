/**
 * The database layer's limits (db.ts): a statement has a time limit, a request waits only so long for a connection,
 * a connection lost in mid-use neither ends the process nor goes back into the pool, and the hub answers 503 with
 * Retry-After when the database is busy.
 *
 * The parts that need a real server run with HUB_TEST_DATABASE_URL (CI's hub-postgres job); the embedded database
 * has one connection and no pool.
 */
import { describe, expect, it } from 'vitest';
import { createPostgresDb, DbUnavailableError, isDbBusy, migrate, SLOW_STATEMENT_TIMEOUT_MS, type Db } from '../src/db.js';
import type { Logger } from '../src/log.js';
import { startHub, testDatabaseUrl } from './helpers.js';

describe('a busy database is a 503, not a 500', () => {
  it('knows which errors mean "try again shortly"', () => {
    expect(isDbBusy(new DbUnavailableError(new Error('timeout exceeded when trying to connect')))).toBe(true);
    expect(isDbBusy(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }))).toBe(true);
    expect(isDbBusy(Object.assign(new Error('terminating connection due to idle-in-transaction timeout'), { code: '25P03' }))).toBe(true);
    expect(isDbBusy(Object.assign(new Error('sorry, too many clients already'), { code: '53300' }))).toBe(true);
    expect(isDbBusy(new Error('Query read timeout'))).toBe(true);
    // A bug or a broken statement is not: it must stay a 500 with a reference.
    expect(isDbBusy(Object.assign(new Error('relation "x" does not exist'), { code: '42P01' }))).toBe(false);
    expect(isDbBusy(new TypeError('x is not a function'))).toBe(false);
    expect(isDbBusy(null)).toBe(false);
  });

  it('answers a page and an API call with 503 and Retry-After, in fixed words, and logs it once', async () => {
    const lines: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
    const log: Logger = {
      info: (msg, fields = {}) => lines.push({ level: 'info', msg, fields }),
      warn: (msg, fields = {}) => lines.push({ level: 'warn', msg, fields }),
      error: (msg, fields = {}) => lines.push({ level: 'error', msg, fields }),
    };
    const hub = await startHub({ log });
    const owner = await new hub.Browser().signIn('owner@busy.test');
    const org = await owner.setUp('Busy Co');
    // From here every tenant transaction finds the pool empty.
    const tenant = hub.db.tenant;
    hub.db.tenant = () => Promise.reject(new DbUnavailableError(new Error('timeout exceeded when trying to connect to postgres://user:secret@db.internal:5432/x')));
    try {
      const page = await owner.get(org.base);
      expect(page.res.status).toBe(503);
      expect(page.res.headers.get('Retry-After')).toBe('5');
      expect(page.text).toContain('The hub is busy, or its database did not answer in time. Nothing was changed.');
      expect(page.text).not.toContain('db.internal');
      const api = await hub.api(org.token, '/api/v1/discrepancies');
      expect(api.status).toBe(503);
      expect(api.headers.get('Retry-After')).toBe('5');
      const body = await api.json() as { error: string; requestId: string };
      expect(body.error).toContain('The hub is busy');
      expect(body.error).toContain(body.requestId);
      expect(JSON.stringify(body)).not.toContain('secret');
    } finally {
      hub.db.tenant = tenant;
    }
    const busy = lines.filter((l) => l.msg === 'database busy');
    expect(busy).toHaveLength(2);
    expect(busy[0]!.fields).toMatchObject({ status: 503, error: 'DbUnavailableError' });
    expect(lines.filter((l) => l.msg === 'unhandled')).toEqual([]);
    expect((await owner.get(org.base)).res.status).toBe(200);
  }, 60_000);
});

describe.skipIf(!process.env.HUB_TEST_DATABASE_URL)('limits on a real Postgres', () => {
  const open = async (opts: Parameters<typeof createPostgresDb>[2], log?: Logger): Promise<Db> => createPostgresDb((await testDatabaseUrl())!, log, opts);

  it('cancels a statement at the time limit, rolls back, and the connection serves the next request', async () => {
    const db = await open({ statementTimeoutMs: 300, poolMax: 1 });
    try {
      await db.exec('create table t (n int)');
      const started = Date.now();
      const err = await db.system(async (tx) => { await tx.query('insert into t values (1)'); await tx.query('select pg_sleep(5)'); }).catch((e: unknown) => e);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect((err as { code?: string }).code).toBe('57014');
      expect(isDbBusy(err)).toBe(true);
      // Rolled back, and the one connection of the pool is usable again.
      expect(await db.system((tx) => tx.query('select n from t'))).toEqual([]);
      // The limit is the transaction's own: it does not stay on the connection.
      expect((await db.system((tx) => tx.query<{ v: string }>("select current_setting('statement_timeout') as v")))[0]!.v).toBe('300ms');
    } finally { await db.close(); }
  }, 60_000);

  it('a slow transaction may ask for longer, never for less than the hub\'s limit', async () => {
    const db = await open({ statementTimeoutMs: 300, poolMax: 1 });
    try {
      const limit = (opts?: { statementTimeoutMs: number }) => db.system(async (tx) => (await tx.query<{ v: string }>("select current_setting('statement_timeout') as v"))[0]!.v, opts);
      expect(await limit({ statementTimeoutMs: SLOW_STATEMENT_TIMEOUT_MS })).toBe('15min');
      expect(await limit({ statementTimeoutMs: 10 })).toBe('300ms');
      expect(await db.system(async (tx) => { await tx.query('select pg_sleep(0.6)'); return 'done'; }, { statementTimeoutMs: 5_000 })).toBe('done');
    } finally { await db.close(); }
  }, 60_000);

  it('a transaction left idle is ended by the database, and its connection is not reused', async () => {
    const db = await open({ statementTimeoutMs: 300, poolMax: 1 });
    try {
      const err = await db.system(async (tx) => {
        await tx.query('select 1');
        await new Promise((r) => setTimeout(r, 900)); // the application stalls with the transaction open
        return tx.query('select 2');
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      // The pool's one slot holds a working connection again.
      expect(await db.system((tx) => tx.query<{ n: number }>('select 3 as n'))).toEqual([{ n: 3 }]);
    } finally { await db.close(); }
  }, 60_000);

  it('a request waits only so long for a connection: the pool exhausted is DbUnavailableError, and it recovers', async () => {
    const db = await open({ statementTimeoutMs: 10_000, poolMax: 1, connectTimeoutMs: 300 });
    try {
      let release: () => void = () => undefined;
      const held = db.system(async (tx) => { await tx.query('select 1'); await new Promise<void>((r) => { release = r; }); });
      await new Promise((r) => setTimeout(r, 100));
      const started = Date.now();
      const err = await db.system((tx) => tx.query('select 1')).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DbUnavailableError);
      expect(isDbBusy(err)).toBe(true);
      expect(Date.now() - started).toBeLessThan(3_000);
      release();
      await held;
      expect(await db.system((tx) => tx.query<{ n: number }>('select 4 as n'))).toEqual([{ n: 4 }]);
    } finally { await db.close(); }
  }, 60_000);

  it('a connection the server ends in mid-use fails that request only: the process goes on and the pool replaces it', async () => {
    const warned: string[] = [];
    const log: Logger = { info: () => undefined, warn: (m) => warned.push(m), error: () => undefined };
    const db = await open({ statementTimeoutMs: 10_000, poolMax: 2 }, log);
    try {
      const err = await db.system(async (tx) => {
        const [{ pid }] = await tx.query<{ pid: number }>('select pg_backend_pid() as pid') as [{ pid: number }];
        // Another connection ends this one, as a failover or an administrator would.
        await db.system((other) => other.query('select pg_terminate_backend($1)', [pid]));
        await new Promise((r) => setTimeout(r, 200));
        return tx.query('select 1');
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      for (let i = 0; i < 4; i++) expect(await db.system((tx) => tx.query<{ n: number }>('select 5 as n'))).toEqual([{ n: 5 }]);
    } finally { await db.close(); }
  }, 60_000);

  it('migrations and the whole schema apply with the limits on', async () => {
    const db = await open({ statementTimeoutMs: 60_000, poolMax: 2 });
    try {
      expect((await migrate(db)).length).toBeGreaterThan(40);
      expect(await migrate(db)).toEqual([]);
      const [{ n }] = await db.system((tx) => tx.query<{ n: number }>("select count(*)::int as n from pg_indexes where indexname in ('notification_outbox_due', 'memberships_user', 'runs_org_uploaded', 'discrepancies_org_seen')")) as [{ n: number }];
      expect(n).toBe(4);
    } finally { await db.close(); }
  }, 120_000);
});

