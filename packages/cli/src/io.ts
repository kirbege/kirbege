/** What the CLI talks to: output, environment, HTTP implementations and clocks, all injectable for tests. */
import { readFileSync } from 'node:fs';
import { ConfigError, parseRecording, RecordingError, type RecordedEvent, type RecordingOptions } from '@kirbege/core';
import type { FetchLike as ProviderFetch } from '@kirbege/providers';
import type { FetchLike as MetronomeFetch } from '@kirbege/metronome';
import type { FetchLike } from '@kirbege/stripe';
import type { HubFetch } from './hub-client.js';
import type { PgFactory } from './ledger-export.js';

export const VERSION = '0.2.2';
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;

export interface Io {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  color: boolean;
  /** Environment to read STRIPE_SECRET_KEY from (default process.env). */
  env?: Record<string, string | undefined>;
  /** HTTP implementation for Stripe calls (tests inject a fake). */
  fetch?: FetchLike;
  /** HTTP implementation for Metronome calls (tests inject a fake). */
  metronomeFetch?: MetronomeFetch;
  /** Lago and Orb, for tests. */
  providerFetch?: ProviderFetch;
  /** HTTP for the webhook checks (tests). */
  webhookFetch?: typeof fetch;
  /** HTTP implementation for hub uploads (tests inject the hub app). */
  hubFetch?: HubFetch;
  /** Overrides for the probe's clock and waits (tests). */
  probe?: { now?: () => number; sleep?: (ms: number) => Promise<void> };
  /** `kirbege record` without a command stops when this aborts (default: on SIGINT/SIGTERM). */
  record?: { signal?: AbortSignal; onListening?: (url: string) => void };
  /** Asks a question and resolves to the answer (init). Without it, init uses flags and defaults. */
  prompt?: (question: string) => Promise<string>;
  /** Postgres client for `ledger export` (tests inject a fake). */
  pg?: PgFactory;
  /** BigQuery and Snowflake clients for `ledger export` (tests pass fakes). */
  bigquery?: import('./ledger-export.js').BigQueryFactory;
  snowflake?: import('./ledger-export.js').SnowflakeFactory;
  /** Clock for report timestamps (tests). */
  now?: () => Date;
}

export const defaultIo: Io = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
  // Questions only in an interactive terminal; in CI, init uses its flags and defaults.
  ...(process.stdin.isTTY ? {
    prompt: async (question: string) => {
      const { createInterface } = await import('node:readline/promises');
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return await rl.question(question); } finally { rl.close(); }
    },
  } : {}),
};

/** The time now, by the injected clock when there is one (tests). */
export const nowOf = (io: Io): Date => io.now?.() ?? new Date();

export function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    throw new ConfigError(`Cannot read ${path}: ${(err as Error).message}`);
  }
}

/** A send log from disk. What is wrong with it (an unreadable line, several sessions) is the user's to fix: said plainly, not thrown as a crash. */
export function readRecording(path: string, opts: RecordingOptions = {}): RecordedEvent[] {
  try {
    return parseRecording(readText(path), path, opts);
  } catch (err) {
    if (err instanceof RecordingError) throw new ConfigError(err.message);
    throw err;
  }
}
