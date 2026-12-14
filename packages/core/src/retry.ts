/**
 * Retries for read requests to billing providers. A run over thousands of customers meets rate limits (429)
 * and brief outages (502, 503, 504); one such answer should not fail a nightly job. Only reads are retried:
 * a write is never sent twice. Retry-After is honoured; otherwise the wait doubles (0.5 s, 1 s, 2 s, 4 s).
 *
 * With `deadlineMs` the whole call (every attempt and every wait) has one time budget. Each attempt is told what is
 * left of it, so it can limit itself to that. A wait that would use up the rest is not started: the provider's last
 * answer is returned at once instead, since no further attempt could follow it.
 */
import { HttpAbortError } from './http.js';

export interface RetryResponse { status: number; headers?: { get(name: string): string | null } }

export const RETRYABLE = new Set([429, 502, 503, 504]);

export interface RetryOptions {
  retries?: number;
  /** Replaces the wait (tests make it instant). With a signal, it should end early by rejecting when it aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxWaitMs?: number;
  /** The budget for all attempts and waits together, in milliseconds. Without it there is none. */
  deadlineMs?: number;
  /** Cancels the waits between attempts (the attempts themselves are the sender's to cancel). */
  signal?: AbortSignal;
  /** The clock, in milliseconds (tests). */
  now?: () => number;
}
export interface RetryAttempt { attempt: number; /** What is left of deadlineMs when this attempt starts. */ remainingMs?: number }

const cancelled = () => new HttpAbortError('The request was cancelled while waiting to retry');
const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const done = () => { signal?.removeEventListener('abort', stop); resolve(); };
  const timer = setTimeout(done, ms);
  const stop = () => { clearTimeout(timer); reject(cancelled()); };
  signal?.addEventListener('abort', stop, { once: true });
});

export async function withRetries<R extends RetryResponse>(
  send: (attempt: RetryAttempt) => Promise<R>,
  opts: RetryOptions = {},
): Promise<R> {
  const retries = opts.retries ?? 4;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const started = now();
  const left = () => (opts.deadlineMs === undefined ? undefined : opts.deadlineMs - (now() - started));
  for (let attempt = 0; ; attempt++) {
    const remainingMs = left();
    const res = await send({ attempt, ...(remainingMs !== undefined ? { remainingMs } : {}) });
    if (!RETRYABLE.has(res.status) || attempt >= retries) return res;
    const after = Number(res.headers?.get('retry-after'));
    const wait = Math.min(Number.isFinite(after) && after > 0 ? after * 1000 : 500 * 2 ** attempt, opts.maxWaitMs ?? 30_000);
    const budget = left();
    if (budget !== undefined && wait >= budget) return res;
    if (opts.signal?.aborted) throw cancelled();
    await sleep(wait, opts.signal);
    // A wait that ran over (a suspended machine, a slow custom sleep) leaves no time for another attempt.
    const afterWait = left();
    if (afterWait !== undefined && afterWait <= 0) return res;
  }
}
