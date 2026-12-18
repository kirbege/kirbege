/**
 * The platform's fetch, typed as the little of it Kirbege uses. Each client declares the narrower shape it needs
 * (the provider clients, for instance, only ever send GET), so tests can pass a small fake; this is what they all
 * default to, with no cast.
 */
export interface HttpResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
}
export type HttpFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'follow' | 'manual' | 'error' }) => Promise<HttpResponse>;

export const globalFetch: HttpFetch = (url, init) => globalThis.fetch(url, init);

/**
 * Time limits for requests to billing providers. fetch has none of its own: a server that accepts the connection and
 * then says nothing, or sends headers and stalls in the body, would hang a nightly run (or a hub job) for ever.
 *   - HttpTimeoutError: the limit passed. `phase` says how far the request got. A write that timed out may or may not
 *     have been applied: the caller must not assume either.
 *   - HttpAbortError: the caller cancelled it (its own AbortSignal). Not a fault of the network or the provider.
 * Neither message contains the URL, a header or the body, so a credential cannot leak through them.
 */
export class HttpTimeoutError extends Error {
  override name = 'HttpTimeoutError';
  constructor(
    message: string,
    readonly timeoutMs: number,
    /** 'response': no status line and headers in time. 'body': headers came, the body did not finish. */
    readonly phase: 'response' | 'body',
  ) {
    super(message);
  }
}
export class HttpAbortError extends Error {
  override name = 'HttpAbortError';
}
/** The answer is larger than the caller allows. Reading stopped there: the rest was never held in memory. */
export class HttpResponseTooLargeError extends Error {
  override name = 'HttpResponseTooLargeError';
  constructor(readonly maxBytes: number) {
    super(`The answer is larger than ${maxBytes} bytes`);
  }
}

/**
 * The API address, checked: https, or plain http only to this machine (a local stand-in), so the key is never sent
 * unencrypted over a network, and nothing on it but a host and a path. Returns it without a trailing slash; `fail`
 * makes the client's own safety error, which never repeats the address: one that is refused may hold a password.
 */
export function apiBase(provider: string, base: string, fail: (message: string) => Error): string {
  const b = base.replace(/\/+$/, '');
  let url: URL;
  try { url = new URL(b); } catch { throw fail(`The ${provider} address is not a URL (it is not repeated here, in case it holds a password).`); }
  if (url.username || url.password || url.search || url.hash) throw fail(`The ${provider} address must be a host and a path only: no user name, password, query or fragment. Kirbege signs in with the key, and an address with a password in it ends up in logs.`);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw fail(`The ${provider} address must use https (plain http only for localhost), so the key is never sent unencrypted.`);
  return b;
}

/**
 * A request path, checked before it is joined to the API address: it starts with "/", and has no "." or ".." segment
 * (encoded or not), empty segment (a trailing "/" is fine: some APIs use one), backslash, "#", space or control character. An id put in a path (encoded with
 * encodeURIComponent, which leaves "." and ".." as they are) then cannot move the request to another route, where a
 * route check made on the path as written would not apply. Anything after "?" is the query and is left alone.
 */
export function apiPath(provider: string, path: string, fail: (message: string) => Error): string {
  const route = path.split('?')[0]!;
  const bad = !route.startsWith('/') || /[\\#\s\x00-\x1f\x7f]/.test(path)
    || route.slice(1).split('/').some((seg, i, all) => (seg === '' && i < all.length - 1) || /^(\.|%2e){1,2}$/i.test(seg));
  if (bad) throw fail(`Refusing a ${provider} request to "${route.slice(0, 120)}": not a plain API path.`);
  return path;
}

/** Per-attempt limit (to the end of the body) and the limit for one call with all its retries and waits. */
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_DEADLINE_MS = 180_000;
const MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout fires at once for anything longer

/** A limit in milliseconds as configured: a positive, finite number, or an error naming the option. */
export function timeLimit(value: number | undefined, fallback: number, name: string): number {
  const v = value ?? fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new RangeError(`${name} must be a positive number of milliseconds, got ${String(value)}`);
  return Math.min(Math.ceil(v), MAX_TIMER_MS);
}

export interface TextResponse { status: number; headers?: { get(name: string): string | null }; text: string }

type Body = { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(reason?: unknown): Promise<void> } };
interface Sent { status: number; headers?: { get(name: string): string | null }; text(): Promise<string>; body?: unknown }

/** The body as text, read piece by piece and given up the moment it passes `maxBytes`. */
async function readBounded(res: Sent, maxBytes: number, within: <T>(work: Promise<T>) => Promise<T>): Promise<string> {
  const declared = Number(res.headers?.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpResponseTooLargeError(maxBytes);
  const body = res.body as Body | null | undefined;
  if (!body || typeof body.getReader !== 'function') {
    // A transport without a stream (a test's fake): the size can only be checked once the text is there.
    const text = await within(res.text());
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new HttpResponseTooLargeError(maxBytes);
    return text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await within(reader.read());
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => undefined);
      throw new HttpResponseTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Sends one request and reads its whole body as text, within `timeoutMs` in total. The signal given to fetch is
 * aborted at the limit (and when the caller's `signal` aborts), which closes the connection; the wait itself also
 * ends then, so a fetch or a body stream that ignores its signal cannot hold the caller either. With `maxBytes`, a
 * body larger than that is refused (HttpResponseTooLargeError) and the connection closed, instead of read to the end.
 */
export async function fetchText<I extends object>(
  send: (url: string, init: I & { signal: AbortSignal }) => Promise<Sent>,
  url: string,
  init: I,
  limits: { timeoutMs: number; signal?: AbortSignal; maxBytes?: number },
): Promise<TextResponse> {
  const outer = limits.signal;
  if (outer?.aborted) throw new HttpAbortError('The request was cancelled before it was sent');
  const timeoutMs = timeLimit(limits.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
  const ac = new AbortController();
  let phase: 'response' | 'body' = 'response';
  let stop!: (err: Error) => void;
  const stopped = new Promise<never>((_, reject) => { stop = reject; });
  stopped.catch(() => undefined); // only ever raced: on its own it must not count as unhandled
  const end = (err: Error) => { stop(err); ac.abort(err); };
  const onAbort = () => end(new HttpAbortError(phase === 'body' ? 'The request was cancelled while its answer was being read' : 'The request was cancelled before an answer came'));
  const timer = setTimeout(() => end(new HttpTimeoutError(
    phase === 'body' ? `The answer started but did not finish within ${timeoutMs} ms` : `No answer within ${timeoutMs} ms`, timeoutMs, phase)), timeoutMs);
  outer?.addEventListener('abort', onAbort, { once: true });
  /** The first of the work and the stop; the work's own late rejection (the abort reaching it) is then nobody's. */
  const within = <T>(work: Promise<T>): Promise<T> => { work.catch(() => undefined); return Promise.race([work, stopped]); };
  try {
    const res = await within(send(url, { ...init, signal: ac.signal }));
    phase = 'body';
    let text: string;
    if (limits.maxBytes === undefined) text = await within(res.text());
    else {
      try {
        text = await readBounded(res, timeLimit(limits.maxBytes, 1, 'maxBytes'), within);
      } catch (err) {
        if (err instanceof HttpResponseTooLargeError) ac.abort(err); // close the connection: the rest is not wanted
        throw err;
      }
    }
    return { status: res.status, ...(res.headers ? { headers: res.headers } : {}), text };
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
  }
}

/**
 * The platform's fetch with a time limit, for the single requests that have no retries of their own (the hub's API,
 * sign-in providers, Slack, email). A caller's own signal replaces the limit. The limit also ends a body that stalls:
 * aborting the request's signal fails the read of its response.
 */
export const boundedFetch = (timeoutMs = 30_000): HttpFetch => (url, init) =>
  globalThis.fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(timeLimit(timeoutMs, 30_000, 'timeoutMs')) });
