/**
 * Who owns a scheduled job's lease. A worker whose lease ran out while it was still working (a stalled process, a job
 * slower than its lease) must not touch the claim of the worker that took the job over: not release it, not renew
 * it, not overwrite what it recorded.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, type Db } from '../src/db.js';
import { silentLogger, type Logger } from '../src/log.js';
import { claimJob, claimLease, releaseLease, renewLease, tick, type Job } from '../src/scheduler.js';
import { testDb } from './helpers.js';

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 0, min));
const open: Db[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((d) => d.close())); });
async function freshDb() {
  const db = await testDb();
  open.push(db);
  await migrate(db);
  return db;
}
const row = async (db: Db, name: string) => (await db.system((tx) => tx.query<{ locked_until: Date | null; claim_token: string | null; last_error: string | null; last_finished_at: Date | null }>(
  'select locked_until, claim_token, last_error, last_finished_at from scheduled_jobs where name = $1', [name])))[0]!;
/** A worker: one tick of a hub process whose job runs until the test lets it finish (or fail). */
function worker(db: Db, job: Omit<Job, 'run'>, clock: { now: Date }, log: Logger = silentLogger) {
  let finish!: (err?: Error) => void;
  let started!: () => void;
  const running = new Promise<void>((r) => { started = r; });
  let signal: AbortSignal | undefined;
  const run: Job['run'] = (ctx) => { signal = ctx?.signal; started(); return new Promise<void>((resolve, reject) => { finish = (err) => (err ? reject(err) : resolve()); }); };
  const done = tick(db, [{ ...job, run }], log, () => clock.now);
  return { running, done, finish: (err?: Error) => finish(err), lost: () => signal?.aborted ?? false };
}

describe('scheduler lease ownership', () => {
  // The lease is longer than the period, so the job is due again while a lease is still held: the case in which a
  // lease released by the wrong worker lets a third one in.
  const job = { name: 'scan', everyMs: 15 * 60_000, leaseMs: 60 * 60_000 };

  it('a worker that outlived its lease cannot release the lease of the worker that took over', async () => {
    const db = await freshDb();
    const warnings: string[] = [];
    const log: Logger = { ...silentLogger, warn: (m, f) => { warnings.push(`${m} ${String(f?.job)}`); } };
    // Worker A claims the job and stalls past its lease.
    const clockA = { now: at(0) };
    const a = worker(db, job, clockA, log);
    await a.running;
    // Worker B takes the job over once A's lease has expired.
    const clockB = { now: at(61) };
    const b = worker(db, job, clockB);
    await b.running;
    const held = await row(db, job.name);
    expect(new Date(held.locked_until!).toISOString()).toBe(at(121).toISOString());
    // Worker A finishes, late, and with an error.
    clockA.now = at(62);
    a.finish(new RangeError('too slow'));
    expect(await a.done).toEqual(['scan']);
    // B's lease is untouched, and A's outcome is not recorded over B's run.
    expect(await row(db, job.name)).toMatchObject({ locked_until: held.locked_until, claim_token: held.claim_token, last_error: null, last_finished_at: null });
    expect(warnings).toEqual(['job finished after its lease was taken over: not recorded scan']);
    // Worker C finds the job due again (its period has passed) but held: it must not start a second run beside B's.
    expect(await claimJob(db, { ...job, run: async () => undefined }, at(80))).toBe(false);
    expect(await claimJob(db, { ...job, run: async () => undefined }, at(120))).toBe(false);
    // B finishes: its lease is released and its outcome recorded. Then the job can be claimed again.
    clockB.now = at(100);
    b.finish();
    await b.done;
    const after = await row(db, job.name);
    expect(after).toMatchObject({ locked_until: null, claim_token: null, last_error: null });
    expect(new Date(after.last_finished_at!).toISOString()).toBe(at(100).toISOString());
    expect(await claimJob(db, { ...job, run: async () => undefined }, at(101))).toBe(true);
  }, 60_000);

  it('only the owner renews or releases a lease; a renewed lease keeps others out', async () => {
    const db = await freshDb();
    const j: Job = { ...job, run: async () => undefined };
    const a = (await claimLease(db, j, at(0)))!;
    expect(a.token).toMatch(/^[0-9a-f-]{36}$/);
    expect(await claimLease(db, j, at(30))).toBeNull(); // held
    // A is slow but alive: it renews, so its lease now runs to minute 110 and nobody takes over at minute 61.
    expect(await renewLease(db, a, at(50), j.leaseMs!)).toBe(true);
    expect(await claimLease(db, j, at(61))).toBeNull();
    // A stops renewing. B takes over after the renewed lease ends.
    const b = (await claimLease(db, j, at(111)))!;
    expect(b.token).not.toBe(a.token);
    // Nothing A does now reaches B's claim.
    expect(await renewLease(db, a, at(112), j.leaseMs!)).toBe(false);
    expect(await releaseLease(db, a, at(112), 'Error')).toBe(false);
    expect(await row(db, j.name)).toMatchObject({ claim_token: b.token, last_error: null });
    expect(await claimLease(db, j, at(130))).toBeNull();
    // A lease that expired with nobody taking over is still its owner's to renew and to release.
    expect(await renewLease(db, b, at(500), j.leaseMs!)).toBe(true);
    expect(await releaseLease(db, b, at(501), null)).toBe(true);
    expect(await releaseLease(db, b, at(502), null)).toBe(false); // once
    // A forged or malformed token releases nothing.
    const c = (await claimLease(db, j, at(520)))!;
    expect(await releaseLease(db, { name: j.name, token: '00000000-0000-4000-8000-000000000000' }, at(521), null)).toBe(false);
    expect((await row(db, j.name)).claim_token).toBe(c.token);
  }, 60_000);

  it('a running job keeps its lease alive, and is told when it has lost it', async () => {
    const db = await freshDb();
    // A short lease, renewed every 20 ms of real time while the job runs.
    const quick = { name: 'quick', everyMs: 60_000, leaseMs: 60_000, renewEveryMs: 20 };
    const clock = { now: at(0) };
    const a = worker(db, quick, clock);
    await a.running;
    const first = (await row(db, quick.name)).locked_until!;
    clock.now = at(5);
    await expect.poll(async () => new Date((await row(db, quick.name)).locked_until!).getTime(), { timeout: 5000 }).toBe(at(6).getTime());
    expect(new Date(first).getTime()).toBe(at(1).getTime());
    expect(a.lost()).toBe(false);
    // Someone else's claim replaces A's (as after a long stall): A's next renewal fails, and its job is told to stop.
    await db.system((tx) => tx.query("update scheduled_jobs set claim_token = gen_random_uuid(), locked_until = $2 where name = $1", [quick.name, at(30)]));
    await expect.poll(() => a.lost(), { timeout: 5000 }).toBe(true);
    a.finish();
    await a.done;
    expect(new Date((await row(db, quick.name)).locked_until!).getTime()).toBe(at(30).getTime());
  }, 60_000);

  it('two processes claiming at the same moment: exactly one gets the lease', async () => {
    const db = await freshDb();
    const j: Job = { name: 'race', everyMs: 60_000, run: async () => undefined };
    const claims = await Promise.all(Array.from({ length: 8 }, () => claimLease(db, j, at(0))));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect((await row(db, j.name)).claim_token).toBe(claims.find(Boolean)!.token);
  }, 60_000);
});
