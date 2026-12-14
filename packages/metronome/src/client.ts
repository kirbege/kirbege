/**
 * Minimal, READ-ONLY Metronome REST client.
 *
 * Metronome API tokens do not say whether they belong to a sandbox or to production, and no response says so
 * either. So every Metronome token is treated as possibly live:
 *   - it is used only with explicit consent (allowLiveRead, the CLI's --allow-live-read);
 *   - only reads are sent: GET, plus the queries that Metronome exposes as POST (READ_ONLY_POSTS). Anything else is
 *     refused before it is sent;
 *   - the token is never logged: errors are passed through redact().
 * Ask Metronome support for a token scoped to read-only access.
 */

import { apiBase, DEFAULT_DEADLINE_MS, DEFAULT_TIMEOUT_MS, fetchText, globalFetch, HttpAbortError, HttpTimeoutError, timeLimit, withRetries, type RetryOptions } from '@kirbege/core';

export class MetronomeSafetyError extends Error {
  override name = 'MetronomeSafetyError';
}

export class MetronomeApiError extends Error {
  override name = 'MetronomeApiError';
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Metronome endpoints that are queries although they use POST. Nothing else may be POSTed. */
export const READ_ONLY_POSTS = new Set([
  '/v1/usage', '/v1/usage/groups',
  // Pricing reads (drift, import): Metronome's contract-pricing API reads with POST.
  '/v1/contract-pricing/rate-cards/getRates', '/v1/contract-pricing/rate-cards/get', '/v1/contract-pricing/products/get',
  // Contract reads (assure): a customer's overrides, commits and credits. "For a given customer, lists a page of
  // their contracts" (Metronome API reference). Added with the owner's written approval, 2026-12-09.
  '/v2/contracts/list',
]);

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number;
  headers?: { get(name: string): string | null };
  text: () => Promise<string>;
}>;

export class MetronomeClient {
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #retry: RetryOptions;
  readonly #base: string;
  readonly #timeoutMs: number;
  readonly #deadlineMs: number;
  readonly #signal: AbortSignal | undefined;
  requests = 0;

  /**
   * timeoutMs: how long one request may take to answer completely (default 60 s). deadlineMs: how long a call may
   * take with its retries and waits (default 180 s). signal: cancels this client's requests.
   */
  constructor(token: string | undefined, opts: { fetch?: FetchLike; baseUrl?: string; allowLiveRead?: boolean; retry?: RetryOptions; timeoutMs?: number; deadlineMs?: number; signal?: AbortSignal } = {}) {
    const t = token?.trim();
    if (!t) throw new MetronomeSafetyError('No Metronome token. Set METRONOME_API_TOKEN to an API token, ideally one Metronome support has scoped to read-only access.');
    if (!opts.allowLiveRead) {
      throw new MetronomeSafetyError('Metronome tokens do not show whether they are sandbox or production, so Kirbege treats every one as live. Reading it needs explicit consent: pass --allow-live-read. Kirbege only sends read requests to Metronome.');
    }
    this.#token = t;
    this.#fetch = opts.fetch ?? globalFetch;
    this.#retry = opts.retry ?? {};
    this.#base = apiBase('Metronome', opts.baseUrl ?? 'https://api.metronome.com', (m) => new MetronomeSafetyError(m));
    this.#timeoutMs = timeLimit(opts.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
    this.#deadlineMs = timeLimit(opts.deadlineMs, DEFAULT_DEADLINE_MS, 'deadlineMs');
    this.#signal = opts.signal;
  }

  redact(text: string): string {
    return text.split(this.#token).join('[REDACTED]');
  }

  async request<T>(method: 'GET' | 'POST', path: string, opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {}): Promise<T> {
    const route = path.split('?')[0]!;
    if (method !== 'GET' && !(method === 'POST' && READ_ONLY_POSTS.has(route))) {
      throw new MetronomeSafetyError(`Refusing ${method} ${route}: Kirbege only reads from Metronome.`);
    }
    const qs = Object.entries(opts.query ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
    const url = `${this.#base}${path}${qs ? `?${qs}` : ''}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.#token}`, 'User-Agent': 'kirbege/0.1' };
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    this.requests++;
    let res;
    try {
      // Every request this client sends is a read (see READ_ONLY_POSTS), so all of them may be retried.
      const cancel = this.#signal ? { signal: this.#signal } : {};
      res = await withRetries(
        ({ remainingMs }) => fetchText(this.#fetch, url, method === 'POST' ? { method, headers, body: JSON.stringify(opts.body ?? {}) } : { method, headers },
          { timeoutMs: Math.max(1, Math.min(this.#timeoutMs, remainingMs ?? this.#timeoutMs)), ...cancel }),
        { ...this.#retry, deadlineMs: this.#deadlineMs, ...cancel });
    } catch (err) {
      if (err instanceof HttpTimeoutError) {
        throw new HttpTimeoutError(this.redact(`Metronome ${method} ${route} ${err.phase === 'body' ? 'started to answer but did not finish' : 'did not answer'} within ${Math.round(err.timeoutMs / 100) / 10} s.`), err.timeoutMs, err.phase);
      }
      if (err instanceof HttpAbortError || this.#signal?.aborted) throw new HttpAbortError(this.redact(`Metronome ${method} ${route} was cancelled.`));
      throw new Error(this.redact(`Network error calling Metronome ${method} ${route}: ${(err as Error)?.message ?? String(err)}`));
    }
    const text = res.text;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new MetronomeApiError(this.redact(`Metronome ${method} ${route} returned non-JSON (HTTP ${res.status})`), res.status);
    }
    if (res.status >= 400) {
      const message = (json as { message?: string }).message ?? `HTTP ${res.status}`;
      throw new MetronomeApiError(this.redact(`Metronome ${method} ${route}: ${message}`), res.status);
    }
    return json as T;
  }
}
