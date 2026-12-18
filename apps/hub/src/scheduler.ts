/**
 * Scheduled jobs, claimed in Postgres (migrations 028 and 034). Every hub process ticks; for each job that is due, one
 * atomic `update … returning` decides which process runs it. The table is the whole queue: it works the same on the
 * embedded PGlite and on a real Postgres, and needs no worker process or extra service.
 *
 * Ownership. A claim writes a fresh token (claim_token) with the lease. Renewing the lease, releasing it and recording
 * how the run ended are each one statement that matches the token, so the database decides whose lease it is:
 *   - a worker that outlived its lease (a stalled process, a job slower than its lease) changes nothing once another
 *     worker has claimed the job: it cannot release that worker's lease or write its own outcome over it;
 *   - while a job runs, its worker renews the lease, so a slow job that is alive is not taken over and run twice;
 *   - when a renewal finds the lease gone, the job is told (an AbortSignal) so it can stop early.
 * What this cannot do is stop a job already running in a process that lost its lease: a job whose effects must not
 * happen twice has to claim its own work atomically too (the alert and digest jobs do, each row with its own update).
 */
import { uuid } from './crypto.js';
import type { Db } from './db.js';
import type { Logger } from './log.js';

export interface Job {
  name: string;
  /** Time between runs, in milliseconds. */
  everyMs: number;
  /** How long a claim holds before another process may take the job over (default: the period, at most 1 hour). */
  leaseMs?: number;
  /** How often a running job renews its lease (default: a third of the lease). */
  renewEveryMs?: number;
  /** Run at the first tick after the job is first seen (default true); false waits one period. */
  runAtStart?: boolean;
  /** `signal` aborts when this worker no longer holds the job's lease: another worker may be running it. */
  run: (ctx?: { signal: AbortSignal }) => Promise<void>;
}

/** A claim on a job: the name and the token only this claim knows. */
export interface Lease { name: string; token: string }

const leaseOf = (job: Pick<Job, 'everyMs' | 'leaseMs'>) => job.leaseMs ?? Math.min(job.everyMs, 3_600_000);

/** Claims the job if it is due and not held. The lease returned is the proof of ownership; null when not claimed. */
export async function claimLease(db: Db, job: Job, now: Date): Promise<Lease | null> {
  const first = job.runAtStart === false ? new Date(now.getTime() + job.everyMs) : now;
  const token = uuid();
  return db.system(async (tx) => {
    await tx.query('insert into scheduled_jobs (name, next_run_at) values ($1, $2) on conflict (name) do nothing', [job.name, first]);
    const rows = await tx.query(
      `update scheduled_jobs set next_run_at = $2::timestamptz + ($3::bigint * interval '1 millisecond'),
         locked_until = $2::timestamptz + ($4::bigint * interval '1 millisecond'), last_started_at = $2, claim_token = $5::uuid
       where name = $1 and next_run_at <= $2 and (locked_until is null or locked_until <= $2)
       returning name`,
      [job.name, now, job.everyMs, leaseOf(job), token],
    );
    return rows.length === 1 ? { name: job.name, token } : null;
  });
}

/** Claims the job if it is due and not held; true means this process must run it now. */
export async function claimJob(db: Db, job: Job, now: Date): Promise<boolean> {
  return (await claimLease(db, job, now)) !== null;
}

/** Extends the lease to `leaseMs` from now. False when this claim no longer holds the job (another worker took it). */
export async function renewLease(db: Db, lease: Lease, now: Date, leaseMs: number): Promise<boolean> {
  const rows = await db.system((tx) => tx.query(
    `update scheduled_jobs set locked_until = $3::timestamptz + ($4::bigint * interval '1 millisecond')
     where name = $1 and claim_token = $2::uuid returning name`,
    [lease.name, lease.token, now, leaseMs]));
  return rows.length === 1;
}

/** Releases the lease and records how the run ended. False (and nothing written) when the claim is no longer this one. */
export async function releaseLease(db: Db, lease: Lease, now: Date, error: string | null): Promise<boolean> {
  const rows = await db.system((tx) => tx.query(
    `update scheduled_jobs set locked_until = null, claim_token = null, last_finished_at = $3, last_error = $4
     where name = $1 and claim_token = $2::uuid returning name`,
    [lease.name, lease.token, now, error]));
  return rows.length === 1;
}

/** One pass over the jobs: runs, one after another, those this process claims. Returns the names it ran. */
export async function tick(db: Db, jobs: Job[], log: Logger, now: () => Date = () => new Date()): Promise<string[]> {
  const ran: string[] = [];
  for (const job of jobs) {
    let lease: Lease | null = null;
    try {
      lease = await claimLease(db, job, now());
    } catch (err) {
      log.error('job claim failed', { job: job.name, error: (err as Error).name });
      continue;
    }
    if (!lease) continue;
    const held = lease;
    const leaseMs = leaseOf(job);
    // While the job runs, keep the lease: without this a job slower than its lease is started again beside itself.
    const lost = new AbortController();
    let renewing: Promise<void> | null = null;
    const beat = setInterval(() => {
      if (renewing || lost.signal.aborted) return;
      renewing = renewLease(db, held, now(), leaseMs).then((mine) => {
        if (!mine && !lost.signal.aborted) {
          lost.abort();
          log.warn('job lost its lease while running: another worker may run it', { job: job.name });
        }
      }, (err: unknown) => {
        // The database could not be reached: the lease stands until it expires, and the next beat tries again.
        log.warn('job lease not renewed', { job: job.name, error: (err as Error).name });
      }).finally(() => { renewing = null; });
    }, Math.max(1, job.renewEveryMs ?? Math.floor(leaseMs / 3)));
    beat.unref();
    let error: string | null = null;
    try {
      await job.run({ signal: lost.signal });
    } catch (err) {
      error = (err as Error).name || 'Error';
      log.error('job failed', { job: job.name, error });
    } finally {
      clearInterval(beat);
      await renewing; // a renewal in flight must not land after the release
    }
    ran.push(job.name);
    try {
      if (!(await releaseLease(db, held, now(), error))) log.warn('job finished after its lease was taken over: not recorded', { job: job.name });
    } catch { /* the lease expires on its own */ }
  }
  return ran;
}

/**
 * Ticks every `everyMs` (default one minute) until stopped. Each job has its own tick: a job still running from an
 * earlier tick is skipped, and the others are not held back by it. (They were run one after another in one tick, so
 * a scan of a large Stripe account kept missed-run alerts and alert retries waiting until it was done.)
 */
export function startScheduler(db: Db, jobs: Job[], log: Logger, everyMs = 60_000): { stop: () => Promise<void> } {
  const running = new Map<string, Promise<unknown>>();
  let stopped = false;
  const go = () => {
    if (stopped) return;
    for (const job of jobs) {
      if (running.has(job.name)) continue; // still busy with its last run: skip it this time
      running.set(job.name, tick(db, [job], log).catch(() => undefined).finally(() => { running.delete(job.name); }));
    }
  };
  go();
  const timer = setInterval(go, everyMs);
  timer.unref();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await Promise.all(running.values());
    },
  };
}
