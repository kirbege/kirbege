/**
 * A read-only HTTP client shared by the provider adapters. The rules every adapter follows:
 *   - a provider key is used only with explicit consent (allowLiveRead), because most providers cannot tell a
 *     test key from a production one;
 *   - only GET is sent: anything else is refused before it leaves the machine;
 *   - the key is never logged: every error message passes through redact();
 *   - only HTTPS, except for localhost (a self-hosted instance on the same machine).
 */
import { Decimal } from 'decimal.js';
import { DEFAULT_DEADLINE_MS, DEFAULT_TIMEOUT_MS, exactMinor, fetchText, globalFetch, HttpAbortError, HttpTimeoutError, timeLimit, withRetries, type RetryOptions } from '@kirbege/core';

export class ProviderSafetyError extends Error {
  override name = 'ProviderSafetyError';
}

export class ProviderApiError extends Error {
  override name = 'ProviderApiError';
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number; headers?: { get(name: string): string | null }; text: () => Promise<string> }>;

export interface ClientOptions {
  fetch?: FetchLike;
  baseUrl?: string;
  allowLiveRead?: boolean;
  /** Basic auth with the key as the user name (Chargebee), instead of a Bearer token. */
  basicAuth?: boolean;
  /**
   * The address itself proves the data is not live (Polar's sandbox, a Chargebee "-test" site): then no consent
   * is needed. Set only by the adapters, from the address.
   */
  testData?: boolean;
  /** Retries on rate limits and brief outages (tests make the waits instant). */
  retry?: RetryOptions;
  /** How long one request may take to answer completely, body included. Default 60 s. */
  timeoutMs?: number;
  /** How long a read may take with all its retries and the waits between them. Default 180 s. */
  deadlineMs?: number;
  /** Cancels this client's requests. */
  signal?: AbortSignal;
}

export type Query = Record<string, string | number | boolean | undefined | (string | number)[]>;

export class ReadOnlyClient {
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #retry: RetryOptions;
  readonly #auth: string;
  readonly #timeoutMs: number;
  readonly #deadlineMs: number;
  readonly #signal: AbortSignal | undefined;
  /** "test" when the address proves test data, else "live". */
  readonly mode: 'test' | 'live';
  readonly base: string;
  requests = 0;

  constructor(readonly provider: string, token: string | undefined, envName: string, defaultBase: string, opts: ClientOptions = {}) {
    const t = token?.trim();
    if (!t) throw new ProviderSafetyError(`No ${provider} key. Set ${envName}, ideally to a key with read-only access.`);
    if (!opts.allowLiveRead && !opts.testData) {
      throw new ProviderSafetyError(`${provider} keys do not show whether they are for test or production data, so Kirbege treats every one as live. Reading it needs explicit consent: pass --allow-live-read (or assure.allowLiveRead). Kirbege only sends GET requests to ${provider}.`);
    }
    const base = (opts.baseUrl ?? defaultBase).replace(/\/+$/, '');
    let url: URL;
    try { url = new URL(base); } catch { throw new ProviderSafetyError(`${provider} address "${base}" is not a URL`); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new ProviderSafetyError(`The ${provider} address must use https (plain http only for localhost), so the key is never sent unencrypted.`);
    this.#token = t;
    this.#fetch = opts.fetch ?? globalFetch;
    this.#retry = opts.retry ?? {};
    this.#auth = opts.basicAuth ? `Basic ${Buffer.from(`${t}:`).toString('base64')}` : `Bearer ${t}`;
    this.mode = opts.testData ? 'test' : 'live';
    this.base = base;
    this.#timeoutMs = timeLimit(opts.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
    this.#deadlineMs = timeLimit(opts.deadlineMs, DEFAULT_DEADLINE_MS, 'deadlineMs');
    this.#signal = opts.signal;
  }

  redact(text: string): string {
    return text.split(this.#token).join('[REDACTED]').split(this.#auth.replace(/^\S+ /, '')).join('[REDACTED]');
  }

  async get<T>(path: string, query: Query = {}): Promise<T> {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined) continue;
      for (const one of Array.isArray(v) ? v : [v]) parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(one))}`);
    }
    const url = `${this.base}${path}${parts.length ? `?${parts.join('&')}` : ''}`;
    this.requests++;
    let res;
    try {
      const cancel = this.#signal ? { signal: this.#signal } : {};
      res = await withRetries(
        ({ remainingMs }) => fetchText(this.#fetch, url, { method: 'GET', headers: { Authorization: this.#auth, Accept: 'application/json', 'User-Agent': 'kirbege/0.1' } },
          { timeoutMs: Math.max(1, Math.min(this.#timeoutMs, remainingMs ?? this.#timeoutMs)), ...cancel }),
        { ...this.#retry, deadlineMs: this.#deadlineMs, ...cancel });
    } catch (err) {
      if (err instanceof HttpTimeoutError) {
        throw new HttpTimeoutError(this.redact(`${this.provider} GET ${path} ${err.phase === 'body' ? 'started to answer but did not finish' : 'did not answer'} within ${Math.round(err.timeoutMs / 100) / 10} s.`), err.timeoutMs, err.phase);
      }
      if (err instanceof HttpAbortError || this.#signal?.aborted) throw new HttpAbortError(this.redact(`${this.provider} GET ${path} was cancelled.`));
      throw new Error(this.redact(`Network error calling ${this.provider} GET ${path}: ${(err as Error)?.message ?? String(err)}`));
    }
    const text = res.text;
    let json: unknown;
    try { json = JSON.parse(text); } catch { throw new ProviderApiError(this.redact(`${this.provider} GET ${path} returned non-JSON (HTTP ${res.status})`), res.status); }
    if (res.status >= 400) {
      const o = json as { error?: string | { message?: string }; message?: string; title?: string; detail?: string };
      const message = typeof o.error === 'string' ? o.error : o.error?.message ?? o.message ?? o.detail ?? o.title ?? `HTTP ${res.status}`;
      throw new ProviderApiError(this.redact(`${this.provider} GET ${path}: ${message}`), res.status);
    }
    return json as T;
  }
}

/**
 * How every adapter turns a provider's amount into minor units (one policy, core's minor.ts):
 *   - an integer the provider sends as a JSON number (cents) goes through exactMinor, which refuses a fraction and
 *     anything past 2^53 - 1 (JSON parsing has rounded such a value before anyone can look at it);
 *   - a decimal string in major units goes through toMinor below;
 *   - lines and invoices are added up with addMinor, which refuses a total past the same limit.
 * Nothing is rounded or cut off on the way, except where a provider bills finer than the currency's minor unit and
 * the adapter says so in a warning (3scale).
 */

/** The subscription an invoice bills, as the `subscription` of a normalized invoice: none when the provider names none, the sorted list when several. */
export function subscriptionOf(ids: (string | null | undefined)[]): { subscription?: string } {
  const known = [...new Set(ids.filter((s): s is string => typeof s === 'string' && s !== ''))].sort();
  return known.length ? { subscription: known.join('+') } : {};
}

/**
 * A decimal string in major units ("12.50") to integer minor units, or null when it is finer than the minor unit.
 * An amount too large to hold exactly as a number (past 2^53 - 1 minor units) is an error, never a rounded value.
 */
export function toMinor(amount: string, digits: number): number | null {
  const v = new Decimal(amount).times(new Decimal(10).pow(digits));
  return v.isInteger() ? exactMinor(v.toFixed(), `amount ${amount}`) : null;
}

/**
 * ISO period helpers. Some providers end a period inclusively, on its last second ("…T23:59:59Z", or
 * "…T23:59:59+00:00" from Ruby's DateTime#iso8601 in Lago); Kirbege periods end exclusively. Any end on a
 * :59 second, in any time zone, is read as the next whole second.
 */
export const ms = (iso: string) => Date.parse(iso);
export const inclusiveEnd = (iso: string) => {
  const t = ms(iso);
  return Math.floor(t / 1000) % 60 === 59 ? Math.floor(t / 1000) * 1000 + 1000 : t;
};

const ZERO = new Set(['bif', 'clp', 'djf', 'gnf', 'isk', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
const THREE = new Set(['bhd', 'iqd', 'jod', 'kwd', 'lyd', 'omr', 'tnd']);
/**
 * ISO 4217 minor-unit digits, for providers that write amounts the ISO way. Not core's currencyDigits, which
 * follows Stripe (Stripe sends ISK and UGX as two-decimal amounts, and has its own zero-decimal list).
 */
export const currencyDigits = (currency: string) => (ZERO.has(currency.toLowerCase()) ? 0 : THREE.has(currency.toLowerCase()) ? 3 : 2);
