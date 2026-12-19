/** Scheduled jobs claimed in Postgres: once per period across processes, kept across restarts, taken over when a lease expires. */
import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db.js';
import { testDb } from './helpers.js';
import { silentLogger } from '../src/log.js';
import { claimJob, startScheduler, tick, type Job } from '../src/scheduler.js';
import type { Db } from '../src/db.js';
import type { Logger } from '../src/log.js';

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 0, min));

// Each test's database is closed when the test ends: an in-memory Postgres holds over 200 MB, and the eight of this
// file left open came to 2.3 GB in one worker, most of a CI runner's 3 GB for the whole job.
const open: Db[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((d) => d.close().catch(() => undefined))); });
async function freshDb() {
  const db = await testDb(); // PGlite, or a real Postgres with HUB_TEST_DATABASE_URL (CI's hub-postgres job)
  open.push(db);
  await migrate(db);
  return db;
}

describe('scheduler', () => {
  it('runs a job once per period, however many processes tick', async () => {
    const db = await freshDb();
    let runs = 0;
    const job: Job = { name: 'count', everyMs: 15 * 60_000, run: async () => { runs++; } };
    // Three processes tick at the same moment, then again a minute later: one run.
    await Promise.all([0, 1, 2].map(() => tick(db, [job], silentLogger, () => at(0))));
    await Promise.all([0, 1, 2].map(() => tick(db, [job], silentLogger, () => at(1))));
    expect(runs).toBe(1);
    // A period later, one more.
    await Promise.all([0, 1, 2].map(() => tick(db, [job], silentLogger, () => at(15))));
    expect(runs).toBe(2);
  }, 60_000);

  it('keeps the schedule across a restart: a new process does not repeat a run that just finished', async () => {
    const db = await freshDb();
    let runs = 0;
    const job: Job = { name: 'purge', everyMs: 24 * 3_600_000, run: async () => { runs++; } };
    await tick(db, [job], silentLogger, () => at(0));
    await tick(db, [{ ...job }], silentLogger, () => at(5)); // "restarted" process, same database
    expect(runs).toBe(1);
  }, 60_000);

  it('waits one period first with runAtStart false', async () => {
    const db = await freshDb();
    let runs = 0;
    const job: Job = { name: 'later', everyMs: 60 * 60_000, runAtStart: false, run: async () => { runs++; } };
    await tick(db, [job], silentLogger, () => at(0));
    expect(runs).toBe(0);
    await tick(db, [job], silentLogger, () => at(60));
    expect(runs).toBe(1);
  }, 60_000);

  it('records a failure and runs the next job anyway', async () => {
    const db = await freshDb();
    const ran: string[] = [];
    const jobs: Job[] = [
      { name: 'bad', everyMs: 60_000, run: async () => { throw new TypeError('boom'); } },
      { name: 'good', everyMs: 60_000, run: async () => { ran.push('good'); } },
    ];
    expect(await tick(db, jobs, silentLogger, () => at(0))).toEqual(['bad', 'good']);
    expect(ran).toEqual(['good']);
    const rows = await db.system((tx) => tx.query<{ name: string; last_error: string | null; locked_until: unknown }>('select name, last_error, locked_until from scheduled_jobs order by name'));
    expect(rows).toEqual([
      { name: 'bad', last_error: 'TypeError', locked_until: null },
      { name: 'good', last_error: null, locked_until: null },
    ]);
  }, 60_000);

  it('lets another process take a job over when the one that claimed it died', async () => {
    const db = await freshDb();
    const job: Job = { name: 'scan', everyMs: 15 * 60_000, leaseMs: 5 * 60_000, run: async () => undefined };
    expect(await claimJob(db, job, at(0))).toBe(true); // claimed, then the process dies: never finished
    expect(await claimJob(db, job, at(15))).toBe(true); // due again and the lease has expired
    // A held lease blocks even a due job.
    const long: Job = { name: 'long', everyMs: 60_000, leaseMs: 30 * 60_000, run: async () => undefined };
    expect(await claimJob(db, long, at(0))).toBe(true);
    expect(await claimJob(db, long, at(2))).toBe(false);
    expect(await claimJob(db, long, at(30))).toBe(true);
  }, 60_000);

  it('a claim that fails (the database unreachable) is logged and the other jobs still get their turn', async () => {
    const db = await freshDb();
    const errors: string[] = [];
    const log: Logger = { ...silentLogger, error: (m, f) => { errors.push(`${m} ${f?.job}`); } };
    let calls = 0;
    // The first claim fails, the next ones reach the real database.
    const flaky: Db = { ...db, system: (fn) => (calls++ === 0 ? Promise.reject(new Error('connection refused')) : db.system(fn)) };
    let ran = 0;
    const jobs: Job[] = [{ name: 'a', everyMs: 60_000, run: async () => { ran++; } }, { name: 'b', everyMs: 60_000, run: async () => { ran++; } }];
    expect(await tick(flaky, jobs, log, () => at(0))).toEqual(['b']);
    expect(errors).toEqual(['job claim failed a']);
    expect(ran).toBe(1);
  }, 60_000);

  it('startScheduler: a tick never overlaps the last one, and stop waits for the running tick', async () => {
    const db = await freshDb();
    let running = 0;
    let most = 0;
    let runs = 0;
    let release: () => void = () => undefined;
    // No lease and due every millisecond: the database would hand the job out again at once, so only the scheduler's
    // own rule (skip a tick while the last one runs) keeps a second run from starting.
    const job: Job = { name: 'slow', everyMs: 1, leaseMs: 0, run: async () => {
      running++; most = Math.max(most, running); runs++;
      await new Promise<void>((r) => { release = r; });
      running--;
    } };
    // Ticks every 5 ms while the first run is held open: the interval keeps firing, and every tick is skipped.
    const s = startScheduler(db, [job], silentLogger, 5);
    await expect.poll(() => runs).toBe(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toBe(1);
    let stopped = false;
    const stopping = s.stop().then(() => { stopped = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false); // still waiting for the run in progress
    release();
    await stopping;
    expect(running).toBe(0);
    expect(most).toBe(1);
    // Stopped: no more ticks.
    await new Promise((r) => setTimeout(r, 30));
    expect(runs).toBe(1);
  }, 60_000);

  it('startScheduler: a job that is still running does not hold the others back', async () => {
    const db = await freshDb();
    let release: () => void = () => undefined;
    let slowRuns = 0;
    let quickRuns = 0;
    const slow: Job = { name: 'slow-scan', everyMs: 1, leaseMs: 0, run: async () => { slowRuns++; await new Promise<void>((r) => { release = r; }); } };
    const quick: Job = { name: 'alert-retries', everyMs: 1, leaseMs: 0, run: async () => { quickRuns++; } };
    // The slow job is listed first: run one after another in a tick, the quick one would wait behind it for good.
    const s = startScheduler(db, [slow, quick], silentLogger, 5);
    await expect.poll(() => quickRuns).toBeGreaterThanOrEqual(3);
    expect(slowRuns).toBe(1);
    release();
    await s.stop();
  }, 60_000);
});
