/**
 * Time limits of the Stripe client. The servers here are real (a local socket that never answers, or answers and
 * stalls) and so is fetch, so what is tested is what a hung connection does to a run.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpAbortError, HttpTimeoutError } from '@kirbege/core';
import { StripeApiError, StripeClient, type FetchLike } from '../src/index.js';

const KEY = 'sk_test_51FakeKeyForTimeoutTestsOnly0000000000';
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((done) => { s.closeAllConnections(); s.close(() => done()); })));
});

/** A local server; `handle` decides what (if anything) each request gets back. */
async function serve(handle: (req: IncomingMessage, res: ServerResponse, n: number) => void) {
  const seen: string[] = [];
  const server = createServer((req, res) => { seen.push(`${req.method} ${req.url}`); handle(req, res, seen.length); });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const silent = () => serve(() => { /* accepts the request and never answers */ });
const stalls = () => serve((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"object":"list","data":['); /* never ends */ });

/** The rejection of `work` and how long it took, on the clock timers run by, read before the request starts. */
const timed = async <T>(work: () => Promise<T>) => {
  const at = performance.now();
  const error = await work().then(() => { throw new Error('expected a rejection'); }, (e: unknown) => e as Error);
  return { error, ms: performance.now() - at };
};
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ status, headers: { get: (h: string) => headers[h.toLowerCase()] ?? null }, text: async () => JSON.stringify(body) });
const METHODS = ['GET', 'POST', 'DELETE'] as const;

describe('a connection that never answers', () => {
  it.each(METHODS)('%s fails at the configured timeout, and is sent once', async (method) => {
    const api = await silent();
    const c = new StripeClient(KEY, { baseUrl: api.baseUrl, timeoutMs: 150 });
    const { error, ms } = await timed(() => c.request(method, '/v1/billing/meters', { limit: 1 }));
    expect(error).toBeInstanceOf(HttpTimeoutError);
    expect(error).toMatchObject({ name: 'HttpTimeoutError', timeoutMs: 150, phase: 'response' });
    expect(error.message).toMatch(new RegExp(`^Stripe ${method} /v1/billing/meters did not answer within 0\\.2 s\\.`));
    expect(error.message).not.toMatch(/Network error/);
    // A write that timed out is not known to have failed: the message says so, and it was not sent again.
    if (method === 'GET') expect(error.message).not.toMatch(/may or may not/); else expect(error.message).toMatch(/not retried: it may or may not have been applied/);
    expect(ms).toBeGreaterThanOrEqual(145); // not before the limit (a timer may fire a millisecond or two early)
    expect(ms).toBeLessThan(1500);
    expect(api.seen).toHaveLength(1);
  });

  it('a per-request limit overrides the client\'s', async () => {
    const api = await silent();
    const c = new StripeClient(KEY, { baseUrl: api.baseUrl, timeoutMs: 60_000 });
    const { error, ms } = await timed(() => c.request('GET', '/v1/prices', {}, {}, { timeoutMs: 100 }));
    expect(error).toMatchObject({ name: 'HttpTimeoutError', timeoutMs: 100 });
    expect(ms).toBeLessThan(1500);
  });
});

describe('an answer whose body never completes', () => {
  it.each(METHODS)('%s fails at the timeout instead of reading for ever', async (method) => {
    const api = await stalls();
    const c = new StripeClient(KEY, { baseUrl: api.baseUrl, timeoutMs: 200 });
    const { error, ms } = await timed(() => c.request(method, '/v1/invoices'));
    expect(error).toMatchObject({ name: 'HttpTimeoutError', phase: 'body', timeoutMs: 200 });
    expect(error.message).toContain(`Stripe ${method} /v1/invoices started to answer but did not finish within 0.2 s.`);
    expect(ms).toBeLessThan(1500);
    expect(api.seen).toHaveLength(1);
  });

  it('holds even when the transport ignores its abort signal', async () => {
    const signals: AbortSignal[] = [];
    const deaf: FetchLike = async (_url, init) => { signals.push(init.signal!); return { status: 200, text: () => new Promise<string>(() => {}) }; };
    const body = await timed(() => new StripeClient(KEY, { fetch: deaf, timeoutMs: 50 }).request('GET', '/v1/prices'));
    expect(body.error).toMatchObject({ name: 'HttpTimeoutError', phase: 'body' });
    const never: FetchLike = (_url, init) => { signals.push(init.signal!); return new Promise(() => {}); };
    const head = await timed(() => new StripeClient(KEY, { fetch: never, timeoutMs: 50 }).request('POST', '/v1/billing/meter_events', { event_name: 'x' }));
    expect(head.error).toMatchObject({ name: 'HttpTimeoutError', phase: 'response' });
    // The transport was told to stop both times.
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  });
});

describe('retries', () => {
  /** A clock the test moves: sleeping advances it, so a three-minute deadline runs in no time. */
  const clock = () => { let t = 0; const waits: number[] = []; return { waits, now: () => t, sleep: async (ms: number) => { waits.push(ms); t += ms; }, pass: (ms: number) => { t += ms; } }; };

  it('a read keeps Retry-After, then doubles its wait', async () => {
    const k = clock();
    const answers = [json(429, { error: { message: 'slow down' } }, { 'retry-after': '2' }), json(503, {}), json(200, { ok: true })];
    let n = 0;
    const c = new StripeClient(KEY, { fetch: async () => answers[n++]!, retry: { sleep: k.sleep, now: k.now } });
    await expect(c.request('GET', '/v1/prices')).resolves.toEqual({ ok: true });
    expect(k.waits).toEqual([2000, 1000]);
  });

  it('a read stops retrying when the next wait would pass the deadline, and reports Stripe\'s last answer', async () => {
    const k = clock();
    let calls = 0;
    const busy: FetchLike = async () => { calls++; k.pass(1000); return json(429, { error: { message: 'Too many requests', type: 'rate_limit_error' } }, { 'retry-after': '30' }); };
    const c = new StripeClient(KEY, { fetch: busy, deadlineMs: 70_000, retry: { sleep: k.sleep, now: k.now } });
    const { error } = await timed(() => c.request('GET', '/v1/invoices'));
    // 1 s + 30 s wait + 1 s + 30 s wait + 1 s = 63 s: 7 s are left, less than the 30 s Stripe asked for.
    expect(error).toBeInstanceOf(StripeApiError);
    expect(error).toMatchObject({ status: 429, message: 'Too many requests' });
    expect(calls).toBe(3);
    expect(k.waits).toEqual([30_000, 30_000]);
    expect(k.now()).toBeLessThanOrEqual(70_000);
  });

  it('no wait is longer than what is left of the deadline, for any deadline', async () => {
    for (const deadlineMs of [1, 499, 500, 501, 1499, 1500, 3500, 7500, 20_000]) {
      const k = clock();
      const c = new StripeClient(KEY, { fetch: async () => json(503, {}), deadlineMs, retry: { sleep: k.sleep, now: k.now } });
      await expect(c.request('GET', '/v1/prices')).rejects.toMatchObject({ status: 503 });
      expect(k.waits.reduce((a, b) => a + b, 0)).toBeLessThan(deadlineMs);
    }
  });

  it('an attempt gets only what is left of the deadline', async () => {
    let calls = 0;
    const api = await serve((_req, res, n) => { calls = n; if (n === 1) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{}'); } /* the second never answers */ });
    const c = new StripeClient(KEY, { baseUrl: api.baseUrl, timeoutMs: 5000, deadlineMs: 400, retry: { maxWaitMs: 100 } });
    const { error, ms } = await timed(() => c.request('GET', '/v1/prices'));
    expect(error).toBeInstanceOf(HttpTimeoutError);
    expect((error as HttpTimeoutError).timeoutMs).toBeLessThanOrEqual(300);
    expect(ms).toBeLessThan(1500); // the deadline, not the 5 s per-request limit
    expect(calls).toBe(2);
  });

  it.each(['POST', 'DELETE'] as const)('%s is never retried: not on 429 or 503, not on a timeout, not on a network error', async (method) => {
    for (const status of [429, 502, 503, 504]) {
      let calls = 0;
      const waits: number[] = [];
      const c = new StripeClient(KEY, { fetch: async () => { calls++; return json(status, { error: { message: 'try later' } }, { 'retry-after': '1' }); }, retry: { sleep: async (ms) => { waits.push(ms); } } });
      await expect(c.request(method, '/v1/billing/meter_events', { event_name: 'x' })).rejects.toMatchObject({ status });
      expect([calls, waits]).toEqual([1, []]);
    }
    let calls = 0;
    const down = new StripeClient(KEY, { fetch: async () => { calls++; throw new Error('ECONNRESET'); } });
    await expect(down.request(method, '/v1/billing/meter_events')).rejects.toThrow('Network error calling Stripe');
    expect(calls).toBe(1);
    const api = await silent();
    await expect(new StripeClient(KEY, { baseUrl: api.baseUrl, timeoutMs: 100 }).request(method, '/v1/billing/meter_events')).rejects.toBeInstanceOf(HttpTimeoutError);
    expect(api.seen).toHaveLength(1);
  });

  it('a timed-out read is not sent again either: a timeout is not a rate limit', async () => {
    const api = await silent();
    await expect(new StripeClient(KEY, { baseUrl: api.baseUrl, timeoutMs: 100 }).request('GET', '/v1/prices')).rejects.toBeInstanceOf(HttpTimeoutError);
    expect(api.seen).toHaveLength(1);
  });
});

describe('cancelling', () => {
  it('a cancelled request fails as cancelled, at once, not as a network error or a timeout', async () => {
    const api = await silent();
    const ac = new AbortController();
    const c = new StripeClient(KEY, { baseUrl: api.baseUrl, timeoutMs: 30_000 });
    setTimeout(() => ac.abort(), 80);
    const { error, ms } = await timed(() => c.request('GET', '/v1/prices', {}, {}, { signal: ac.signal }));
    expect(error).toBeInstanceOf(HttpAbortError);
    expect(error).not.toBeInstanceOf(HttpTimeoutError);
    expect(error.message).toBe('Stripe GET /v1/prices was cancelled.');
    expect(ms).toBeLessThan(1500);
  });

  it('a request cancelled beforehand is not sent; the client\'s own signal cancels every request', async () => {
    let calls = 0;
    const ac = new AbortController();
    const c = new StripeClient(KEY, { fetch: async () => { calls++; return json(200, {}); }, signal: ac.signal });
    await expect(c.request('GET', '/v1/prices')).resolves.toEqual({});
    ac.abort();
    for (const method of METHODS) await expect(c.request(method, '/v1/prices')).rejects.toBeInstanceOf(HttpAbortError);
    expect(calls).toBe(1);
    await expect(c.request('POST', '/v1/prices')).rejects.toThrow('It may or may not have been applied.');
  });

  it('cancelling ends the wait between retries', async () => {
    const ac = new AbortController();
    let calls = 0;
    const c = new StripeClient(KEY, { fetch: async () => { calls++; return json(429, {}, { 'retry-after': '20' }); } });
    setTimeout(() => ac.abort(), 60);
    const { error, ms } = await timed(() => c.request('GET', '/v1/prices', {}, {}, { signal: ac.signal }));
    expect(error).toBeInstanceOf(HttpAbortError);
    expect([calls, ms < 1500]).toEqual([1, true]);
  });
});

describe('the credential never appears in an error', () => {
  const TOKEN = 'opaque-OAuth.token~123'; // a Stripe Apps access token: no documented shape for a pattern to find
  /** The same transport behind a secret key and behind an OAuth token (which may only read). */
  const clients = (transport: (secret: string) => FetchLike, extra: { timeoutMs?: number } = {}) => [
    { secret: KEY, client: new StripeClient(KEY, { fetch: transport(KEY), ...extra }) },
    { secret: TOKEN, client: new StripeClient(TOKEN, { fetch: transport(TOKEN), oauth: { livemode: false }, ...extra }) },
  ];
  const leaks = (error: Error, secret: string) => [error.message, String(error.stack), inspect(error, { depth: 6, showHidden: true }), JSON.stringify(error, Object.getOwnPropertyNames(error))].filter((t) => t.includes(secret));

  it('not from a transport error that quotes the request, its headers or the key', async () => {
    const loud: FetchLike = async (url, init) => { const e = new Error(`connect failed for ${url} with ${JSON.stringify(init.headers)}`); (e as Error & { cause?: unknown }).cause = init.headers; throw e; };
    for (const { secret, client } of clients(() => loud)) {
      const { error } = await timed(() => client.request('GET', '/v1/prices'));
      expect(error.message).toMatch(/^Network error calling Stripe GET \/v1\/prices: connect failed/);
      expect(leaks(error, secret)).toEqual([]);
      expect(error.cause).toBeUndefined();
    }
  });

  it('not from a timeout, a cancellation whose reason holds the key, or a thrown non-error', async () => {
    for (const { secret, client } of clients(() => () => new Promise(() => {}), { timeoutMs: 40 })) {
      for (const method of secret === KEY ? METHODS : ['GET'] as const) {
        const { error } = await timed(() => client.request(method, '/v1/billing/meter_events', { event_name: 'x' }));
        expect(error).toBeInstanceOf(HttpTimeoutError);
        expect(leaks(error, secret)).toEqual([]);
      }
    }
    for (const secret of [KEY, TOKEN]) {
      const ac = new AbortController();
      const client = new StripeClient(secret, { fetch: () => new Promise(() => {}), ...(secret === TOKEN ? { oauth: { livemode: false } } : {}) });
      setTimeout(() => ac.abort(new Error(`stop Bearer ${secret}`)), 20);
      const { error } = await timed(() => client.request(secret === TOKEN ? 'GET' : 'DELETE', '/v1/prices/price_1', {}, {}, { signal: ac.signal }));
      expect(error).toBeInstanceOf(HttpAbortError);
      expect(leaks(error, secret)).toEqual([]);
    }
    for (const { secret, client } of clients((secret) => async () => { throw `Bearer ${secret}`; })) {
      const { error } = await timed(() => client.request('GET', '/v1/prices'));
      expect(error.message).toContain('Network error calling Stripe GET /v1/prices');
      expect(leaks(error, secret)).toEqual([]);
    }
  });

  it('not from an error body or a non-JSON answer that echoes it', async () => {
    for (const { secret, client } of clients((secret) => async () => json(401, { error: { message: `Invalid API Key provided: ${secret}`, type: 'invalid_request_error' } }))) {
      const { error } = await timed(() => client.request('GET', '/v1/prices'));
      expect(error).toBeInstanceOf(StripeApiError);
      expect(error.message).toContain('Invalid API Key provided');
      expect(leaks(error, secret)).toEqual([]);
    }
    for (const { secret, client } of clients((secret) => async () => ({ status: 502, text: async () => `<html>bad gateway for Bearer ${secret}</html>` }), { timeoutMs: 1000 })) {
      const { error } = await timed(() => client.request('GET', '/v1/prices', {}, {}, { deadlineMs: 1 }));
      expect(error).toMatchObject({ name: 'StripeApiError', status: 502 });
      expect(leaks(error, secret)).toEqual([]);
    }
  });

  it('a limit that is not a positive number is refused when the client is made', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new StripeClient(KEY, { timeoutMs: bad })).toThrow(/timeoutMs must be a positive number/);
      expect(() => new StripeClient(KEY, { deadlineMs: bad })).toThrow(/deadlineMs must be a positive number/);
    }
  });
});
