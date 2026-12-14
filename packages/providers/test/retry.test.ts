import { describe, expect, it } from 'vitest';
import { boundedFetch, fetchText, HttpAbortError, HttpTimeoutError, withRetries } from '@kirbege/core';
import { MetronomeClient } from '@kirbege/metronome';
import { StripeClient } from '@kirbege/stripe';
import { lagoClient } from '../src/index.js';

const answers = (...statuses: number[]) => {
  let i = 0;
  const seen: string[] = [];
  const fetch = async (_url: string, init: { method: string }) => {
    seen.push(init.method);
    const status = statuses[Math.min(i++, statuses.length - 1)]!;
    return { status, headers: { get: (h: string) => (h === 'retry-after' && status === 429 ? '2' : null) }, text: async () => JSON.stringify(status === 200 ? { subscriptions: [], meta: {} } : { error: 'slow down' }) };
  };
  return { fetch, seen };
};

describe('retries on rate limits and outages', () => {
  it('waits as asked (Retry-After), then doubles, and gives up after four retries', async () => {
    const waits: number[] = [];
    let n = 0;
    const res = await withRetries(async () => ({ status: [429, 503, 503, 200][n++]!, headers: { get: (h: string) => (h === 'retry-after' && n === 1 ? '3' : null) } }), { sleep: async (ms) => { waits.push(ms); } });
    expect(res.status).toBe(200);
    expect(waits).toEqual([3000, 1000, 2000]);
    const always = await withRetries(async () => ({ status: 503 }), { sleep: async () => {} });
    expect(always.status).toBe(503);
  });

  it('a provider read survives a 429', async () => {
    const api = answers(429, 200);
    const c = lagoClient('k', { allowLiveRead: true, fetch: api.fetch, retry: { sleep: async () => {} } });
    await expect(c.get('/subscriptions')).resolves.toMatchObject({ subscriptions: [] });
    expect(api.seen).toEqual(['GET', 'GET']);
  });

  it('a Stripe write is never sent twice', async () => {
    const api = answers(503, 200);
    const c = new StripeClient('sk_test_abc', { fetch: api.fetch as never, retry: { sleep: async () => {} } });
    await expect(c.request('POST', '/v1/billing/meter_events', { event_name: 'x' })).rejects.toThrow();
    expect(api.seen).toEqual(['POST']);
  });
});

describe('one time budget for a call with its retries', () => {
  const clock = () => { let t = 0; const waits: number[] = []; return { waits, now: () => t, sleep: async (ms: number) => { waits.push(ms); t += ms; }, pass: (ms: number) => { t += ms; } }; };

  it('tells each attempt what is left, and does not start a wait that would use up the rest', async () => {
    const k = clock();
    const left: (number | undefined)[] = [];
    const res = await withRetries(async ({ remainingMs }) => { left.push(remainingMs); k.pass(100); return { status: 503 }; }, { deadlineMs: 2000, sleep: k.sleep, now: k.now });
    // 100 + 500 + 100 + 1000 + 100 = 1800 ms; the next wait would be 2000 ms and 200 ms are left.
    expect(res.status).toBe(503);
    expect(left).toEqual([2000, 1400, 300]);
    expect(k.waits).toEqual([500, 1000]);
  });

  it('without a deadline nothing changes: four retries, no remaining time', async () => {
    const left: unknown[] = [];
    const waits: number[] = [];
    await withRetries(async (a) => { left.push(a.remainingMs); return { status: 502 }; }, { sleep: async (ms) => { waits.push(ms); } });
    expect(left).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(waits).toEqual([500, 1000, 2000, 4000]);
  });

  it('a wait that overran the deadline is not followed by another attempt', async () => {
    const k = clock();
    let calls = 0;
    const res = await withRetries(async () => { calls++; return { status: 429 }; }, { deadlineMs: 1000, now: k.now, sleep: async () => { k.pass(5000); } });
    expect([res.status, calls]).toEqual([429, 1]);
  });

  it('cancelling ends the wait', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const at = performance.now();
    await expect(withRetries(async () => ({ status: 429, headers: { get: () => '25' } }), { signal: ac.signal })).rejects.toBeInstanceOf(HttpAbortError);
    expect(performance.now() - at).toBeLessThan(1500);
  });
});

describe('time limits of the other clients', () => {
  const never = () => new Promise<never>(() => {});

  it('fetchText gives the status, headers and whole body, and leaves no timer behind', async () => {
    const res = await fetchText(async () => ({ status: 201, headers: { get: () => 'x' }, text: async () => 'body' }), 'http://x', { method: 'GET' }, { timeoutMs: 1000 });
    expect([res.status, res.text, res.headers?.get('a')]).toEqual([201, 'body', 'x']);
    await expect(fetchText(async () => { throw new TypeError('fetch failed'); }, 'http://x', {}, { timeoutMs: 1000 })).rejects.toThrow(TypeError);
  });

  it('a provider read that never answers, or never finishes, fails at the limit with the key left out', async () => {
    for (const fetch of [never, async () => ({ status: 200, text: never })]) {
      const lago = lagoClient('lago-key-123', { allowLiveRead: true, fetch, timeoutMs: 40 });
      const err = await lago.get('/subscriptions').catch((e: Error) => e);
      expect(err).toBeInstanceOf(HttpTimeoutError);
      expect((err as Error).message).toMatch(/^Lago GET \/subscriptions (did not answer|started to answer but did not finish) within 0 s\.$/);
      const metronome = new MetronomeClient('metronome-token-123', { allowLiveRead: true, fetch, timeoutMs: 40 });
      const merr = await metronome.request('POST', '/v1/usage', { body: {} }).catch((e: Error) => e);
      expect(merr).toBeInstanceOf(HttpTimeoutError);
      expect((merr as Error).message).not.toContain('metronome-token-123');
    }
  });

  it('a provider read can be cancelled, and its retries share one deadline', async () => {
    const ac = new AbortController();
    const lago = lagoClient('k', { allowLiveRead: true, fetch: never, signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(lago.get('/subscriptions')).rejects.toBeInstanceOf(HttpAbortError);
    let t = 0;
    const waits: number[] = [];
    const busy = new MetronomeClient('t', { allowLiveRead: true, deadlineMs: 45_000, fetch: async () => ({ status: 429, headers: { get: () => '30' }, text: async () => '{"message":"slow down"}' }),
      retry: { now: () => t, sleep: async (ms) => { waits.push(ms); t += ms; } } });
    await expect(busy.request('GET', '/v1/customers')).rejects.toMatchObject({ status: 429 });
    expect(waits).toEqual([30_000]);
  });

  it('the bounded fetch stops a request that never answers', async () => {
    const { createServer } = await import('node:http');
    const server = createServer(() => {});
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const { port } = server.address() as { port: number };
      await expect(boundedFetch(80)(`http://127.0.0.1:${port}/`)).rejects.toMatchObject({ name: 'TimeoutError' });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
