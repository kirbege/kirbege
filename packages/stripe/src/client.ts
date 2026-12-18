/**
 * Minimal Stripe REST client.
 *
 * Safety rules (from the Kirbege spec):
 *   - Test-mode keys (sk_test_, rk_test_) may read and write. Every response is checked for livemode: true, and
 *     the run aborts if one appears.
 *   - Live data is READ-ONLY and needs explicit configuration: only a restricted live key (rk_live_), only with
 *     allowLiveRead (the CLI's --allow-live-read), and only GET requests: any other method is refused before it
 *     is sent. A live secret key (sk_live_) is always refused: it can do anything.
 *   - The key is never logged: errors and messages are passed through redact().
 *   - The key is read from the environment by the caller and kept only in memory.
 *   - A redirect is never followed: the key goes to the address that was checked and nowhere else. Stripe's API
 *     does not redirect its calls; an answer that does is refused.
 *
 * Time limits: every request (GET, POST, DELETE) has `timeoutMs` to answer completely, body included. A read with
 * its retries and the waits between them has `deadlineMs` in all. A write is sent once: when it times out, whether
 * Stripe applied it is not known, and the error says so. A request the caller cancels (an AbortSignal) fails with
 * HttpAbortError, a timeout with HttpTimeoutError: neither is reported as a network error.
 */

import { apiBase, apiPath, DEFAULT_DEADLINE_MS, DEFAULT_TIMEOUT_MS, fetchText, globalFetch, HttpAbortError, HttpTimeoutError, KIRBEGE_VERSION, timeLimit, withRetries, type RetryOptions } from '@kirbege/core';

export class StripeSafetyError extends Error {
  override name = 'StripeSafetyError';
}

export class StripeApiError extends Error {
  override name = 'StripeApiError';
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly type: string | undefined,
  ) {
    super(message);
  }
}

const TEST_KEY = /^(sk|rk)_test_[A-Za-z0-9]+$/;


/** Throws unless `key` is a Stripe test-mode secret or restricted key. Never echoes the key. */
export function assertTestKey(key: string | undefined): asserts key is string {
  if (!key) throw new StripeSafetyError('No Stripe key. Set STRIPE_SECRET_KEY to a test-mode key (sk_test_... or, better, a restricted rk_test_...), or to a restricted live key (rk_live_..., read permissions only) and add --allow-live-read.');
  const k = key.trim();
  if (/^(sk|rk)_live_/.test(k)) throw new StripeSafetyError('Refusing a LIVE Stripe key. Kirbege only talks to Stripe test mode.');
  if (/^pk_/.test(k)) throw new StripeSafetyError('That is a publishable key. Kirbege needs a test-mode secret or restricted key (sk_test_/rk_test_).');
  if (!TEST_KEY.test(k)) throw new StripeSafetyError('Unrecognized Stripe key format. Expected sk_test_... or rk_test_....');
}

/**
 * Removes anything that looks like a Stripe credential from a string: secret, restricted and publishable keys (their
 * prefix kept, so a reader can tell which kind it was), OAuth refresh tokens (rt_, from Connect Stripe) and webhook
 * signing secrets (whsec_).
 */
export function redact(text: string): string {
  return text
    .replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9]+/g, '$1_$2_[REDACTED]')
    .replace(/\b(rt|whsec)_[A-Za-z0-9_]{8,}/g, '$1_[REDACTED]');
}

export interface Params {
  [key: string]: string | number | boolean | undefined | Params;
}

/** Stripe's form encoding: nested objects become key[sub]=value. */
export function formEncode(params: Params, prefix = ''): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') {
      const nested = formEncode(v, key);
      if (nested) parts.push(nested);
    } else {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return parts.join('&');
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'manual' }) => Promise<{
  status: number;
  headers?: { get(name: string): string | null };
  text: () => Promise<string>;
}>;

export interface StripeClientOptions {
  fetch?: FetchLike;
  baseUrl?: string;
  allowLiveRead?: boolean;
  retry?: RetryOptions;
  oauth?: { livemode: boolean };
  /** How long one request may take to answer completely, body included. Default 60 s. */
  timeoutMs?: number;
  /** How long a read may take with all its retries and the waits between them. Default 180 s. */
  deadlineMs?: number;
  /** Cancels every request of this client that is in flight or waiting to retry. */
  signal?: AbortSignal;
}

/** Per-request overrides of the client's limits. */
export interface StripeRequestOptions { timeoutMs?: number; deadlineMs?: number; signal?: AbortSignal }

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

export class StripeClient {
  readonly #key: string;
  readonly #fetch: FetchLike;
  readonly #retry: RetryOptions;
  readonly #base: string;
  readonly #timeoutMs: number;
  readonly #deadlineMs: number;
  readonly #signal: AbortSignal | undefined;
  requests = 0;

  /** 'test': test mode, reads and writes. 'live-read': live mode, GET only. */
  readonly mode: 'test' | 'live-read';

  /** A Stripe Apps OAuth access token: GET only in either mode (the app's permissions are read-only anyway). */
  readonly #getOnly: boolean;

  constructor(key: string | undefined, opts: StripeClientOptions = {}) {
    const k = key?.trim();
    this.#getOnly = Boolean(opts.oauth);
    if (opts.oauth) {
      // The token's format is not documented, so the mode comes from the token response, not a prefix.
      if (!k) throw new StripeSafetyError('No OAuth access token');
      if (opts.oauth.livemode && !opts.allowLiveRead) throw new StripeSafetyError('That is a LIVE connection. Reading live billing data needs explicit consent.');
      this.mode = opts.oauth.livemode ? 'live-read' : 'test';
    } else if (k && /^rk_live_[A-Za-z0-9]+$/.test(k)) {
      if (!opts.allowLiveRead) throw new StripeSafetyError('That is a LIVE key. Reading live billing data needs explicit consent: pass --allow-live-read (accepted only by commands that just read: assure, drift --from stripe, import --from stripe). Kirbege never writes to a live account.');
      this.mode = 'live-read';
    } else if (k && /^sk_live_/.test(k)) {
      throw new StripeSafetyError(opts.allowLiveRead
        ? 'Refusing a live SECRET key: it can change anything in the account. Create a restricted key (rk_live_...) with Read access to Billing Meters, Invoices and Prices only (and Customers if you map customers by metadata), and use that.'
        : 'Refusing a LIVE Stripe key. Use a test-mode key, or for read-only reconciliation of live data a restricted rk_live_ key with --allow-live-read.');
    } else {
      assertTestKey(key);
      this.mode = 'test';
    }
    this.#key = k!;
    this.#fetch = opts.fetch ?? globalFetch;
    this.#retry = opts.retry ?? {};
    this.#base = apiBase('Stripe', opts.baseUrl ?? 'https://api.stripe.com', (m) => new StripeSafetyError(m));
    this.#timeoutMs = timeLimit(opts.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
    this.#deadlineMs = timeLimit(opts.deadlineMs, DEFAULT_DEADLINE_MS, 'deadlineMs');
    this.#signal = opts.signal;
  }

  /**
   * Removes the credential from a message: anything shaped like a Stripe key, and this client's own key or token
   * whatever its shape (an OAuth access token has no documented format, so no pattern can be relied on to find it).
   */
  #redact(text: string): string {
    // A key of Stripe's own shape is left to redact(), which keeps its prefix (rk_live_[REDACTED]) so a reader can tell
    // which kind of key was involved; anything else is taken out whole first.
    return redact(/^(sk|rk|pk)_(test|live)_[A-Za-z0-9]+$/.test(this.#key) ? text : text.split(this.#key).join('[REDACTED]'));
  }

  async request<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'DELETE', path: string, params: Params = {}, extraHeaders: Record<string, string> = {}, limits: StripeRequestOptions = {}): Promise<T> {
    if ((this.mode === 'live-read' || this.#getOnly) && method !== 'GET') {
      throw new StripeSafetyError(`Refusing ${method} ${path}: Kirbege only reads ${this.#getOnly ? 'through a Stripe connection' : 'live data'}.`);
    }
    apiPath('Stripe', path, (m) => new StripeSafetyError(m));
    const body = formEncode(params);
    const url = method === 'GET' && body ? `${this.#base}${path}?${body}` : `${this.#base}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#key}`,
      'User-Agent': `kirbege-stripe/${KIRBEGE_VERSION}`,
      ...extraHeaders,
    };
    if (method !== 'GET') headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const timeoutMs = timeLimit(limits.timeoutMs, this.#timeoutMs, 'timeoutMs');
    const deadlineMs = timeLimit(limits.deadlineMs, this.#deadlineMs, 'deadlineMs');
    const signal = this.#signal && limits.signal ? AbortSignal.any([this.#signal, limits.signal]) : this.#signal ?? limits.signal;
    const cancel = signal ? { signal } : {};
    this.requests++;
    let res;
    try {
      // Reads are retried on rate limits and brief outages, inside one deadline: an attempt gets what is left of it
      // when that is less than the per-request limit. A write (test-mode probe) is never sent twice.
      res = method === 'GET'
        ? await withRetries(
          ({ remainingMs }) => fetchText(this.#fetch, url, { method, headers, redirect: 'manual' as const }, { timeoutMs: Math.max(1, Math.min(timeoutMs, remainingMs ?? timeoutMs)), ...cancel }),
          { ...this.#retry, deadlineMs, ...cancel })
        : await fetchText(this.#fetch, url, { method, headers, body, redirect: 'manual' as const }, { timeoutMs, ...cancel });
    } catch (err) {
      // No case passes on the original error or its cause: only a message, with the credential taken out.
      if (err instanceof HttpTimeoutError) {
        const what = err.phase === 'body' ? 'started to answer but did not finish' : 'did not answer';
        const unknown = method === 'GET' ? '' : ' The request was not retried: it may or may not have been applied.';
        throw new HttpTimeoutError(this.#redact(`Stripe ${method} ${path} ${what} within ${seconds(err.timeoutMs)}.${unknown}`), err.timeoutMs, err.phase);
      }
      if (err instanceof HttpAbortError || signal?.aborted) {
        throw new HttpAbortError(this.#redact(`Stripe ${method} ${path} was cancelled.${method === 'GET' ? '' : ' It may or may not have been applied.'}`));
      }
      throw new Error(this.#redact(`Network error calling Stripe ${method} ${path}: ${(err as Error)?.message ?? String(err)}`));
    }
    // Not followed (redirect: 'manual'): a live key is for GET requests to this address, and a redirect could name another.
    if (res.status >= 300 && res.status < 400) {
      throw new StripeSafetyError(`Stripe answered ${method} ${path} with a redirect (HTTP ${res.status}). Kirbege does not follow redirects from a billing provider: the key is sent only to the address it was given.`);
    }
    const text = res.text;
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new StripeApiError(this.#redact(`Stripe ${method} ${path} returned non-JSON (HTTP ${res.status})`), res.status, undefined, undefined);
    }
    if (json.livemode === true && this.mode === 'test') throw new StripeSafetyError(`Stripe returned a LIVE-mode object from ${path}; aborting.`);
    if (res.status >= 400 || json.error) {
      const e = (json.error ?? {}) as { message?: string; code?: string; type?: string };
      throw new StripeApiError(this.#redact(typeof e.message === 'string' ? e.message : `HTTP ${res.status}`), res.status, e.code, e.type);
    }
    return json as T;
  }
}
