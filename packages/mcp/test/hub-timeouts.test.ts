/**
 * The hub source against a hub that misbehaves, over real sockets: one that accepts the connection and says nothing,
 * one that sends headers and stalls in the body, one whose answer never ends. Each must end in an error an assistant
 * can read, within the limit, and without the token in it.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { hubOptionsFromEnv, hubSource, type HubFetch } from '../src/index.js';

const token = `kbk_${'t'.repeat(43)}`;
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); })));
});
/**
 * A hub for one test. `closed` is 1 once the request's connection has closed: the first connection this server
 * accepts, since the client connects for the request (a later one is the client's pool connecting again, which
 * idles out by itself). It is counted on the connection, not in the request handler: on a slow machine the limit can
 * end while the connection is still being made, and then the server accepts and closes a connection that never
 * carried a request, which a count kept in the handler misses.
 */
async function hub(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; closed: () => number; seen: () => number }> {
  let closed = 0;
  let seen = 0;
  let accepted = 0;
  const server = createServer((req, res) => { seen++; handler(req, res); });
  server.on('connection', (socket) => { if (accepted++ === 0) socket.once('close', () => { closed = 1; }); });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, closed: () => closed, seen: () => seen };
}
/** The error and how long it took. The clock is read before the request starts. */
async function failing(work: () => Promise<unknown>): Promise<{ message: string; ms: number }> {
  const t0 = performance.now();
  try {
    await work();
  } catch (err) {
    return { message: (err as Error).message, ms: performance.now() - t0 };
  }
  throw new Error('expected the request to fail');
}
const ok = (res: ServerResponse, body: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

describe('hub source: time limits', () => {
  it('a hub that accepts the connection and never answers ends in an error at the limit, and the connection is closed', async () => {
    const h = await hub(() => undefined);
    const r = await failing(() => hubSource(h.url, token, undefined, { timeoutMs: 150 }).findings({}));
    expect(r.message).toBe('The hub did not answer within 150 ms');
    expect(r.ms).toBeGreaterThanOrEqual(145);
    expect(r.ms).toBeLessThan(3000);
    await expect.poll(() => h.closed(), { timeout: 3000 }).toBe(1);
  });

  it('a hub that sends headers and stalls in the body ends in an error at the limit too', async () => {
    const h = await hub((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"data":['); });
    const r = await failing(() => hubSource(h.url, token, undefined, { timeoutMs: 150 }).findings({}));
    expect(r.message).toBe('The hub started to answer but did not finish within 150 ms');
    expect(r.ms).toBeLessThan(3000);
    await expect.poll(() => h.closed(), { timeout: 3000 }).toBe(1);
  });

  it('a body that trickles for ever does not reset the limit: the limit is for the whole request', async () => {
    const timers: NodeJS.Timeout[] = [];
    const h = await hub((_req, res) => { res.writeHead(200); timers.push(setInterval(() => res.write(' '), 20)); });
    const r = await failing(() => hubSource(h.url, token, undefined, { timeoutMs: 200 }).findings({}));
    timers.forEach(clearInterval);
    expect(r.message).toMatch(/did not finish within 200 ms/);
    expect(r.ms).toBeLessThan(3000);
  });

  it('a transport that ignores its signal still cannot hold the caller', async () => {
    const deaf: HubFetch = () => new Promise(() => undefined);
    const r = await failing(() => hubSource('https://hub.example.com', token, deaf, { timeoutMs: 100 }).summary());
    expect(r.message).toBe('The hub did not answer within 100 ms');
    const deafBody: HubFetch = async () => ({ status: 200, text: () => new Promise<string>(() => undefined) });
    expect((await failing(() => hubSource('https://hub.example.com', token, deafBody, { timeoutMs: 100 }).summary())).message).toMatch(/started to answer but did not finish/);
  });

  it('a cancelled request stops at once and says so; one cancelled beforehand is never sent', async () => {
    const h = await hub(() => undefined);
    const ac = new AbortController();
    const source = hubSource(h.url, token, undefined, { timeoutMs: 60_000, signal: ac.signal });
    const pending = failing(() => source.findings({}));
    await expect.poll(() => h.seen(), { timeout: 3000 }).toBe(1);
    ac.abort();
    const r = await pending;
    expect(r.message).toBe('The request to the hub was cancelled');
    expect(r.ms).toBeLessThan(3000);
    await expect.poll(() => h.closed(), { timeout: 3000 }).toBe(1);
    expect((await failing(() => source.findings({}))).message).toBe('The request to the hub was cancelled');
    expect(h.seen()).toBe(1);
  });

  it('a slow hub inside the limit is read normally', async () => {
    const h = await hub((req, res) => { setTimeout(() => ok(res, req.url!.includes('exposure') ? {} : { data: [], minorUnitDigits: 2 }), 60); });
    await expect(hubSource(h.url, token, undefined, { timeoutMs: 5000 }).findings({})).resolves.toEqual([]);
  });
});

describe('hub source: answer size', () => {
  it('an answer larger than the limit is refused without being read to the end', async () => {
    let written = 0;
    const timers: NodeJS.Timeout[] = [];
    // No Content-Length, and no end: only counting what arrives can stop this.
    const h = await hub((_req, res) => { res.writeHead(200); timers.push(setInterval(() => { written += 4096; res.write('x'.repeat(4096)); }, 2)); });
    const r = await failing(() => hubSource(h.url, token, undefined, { timeoutMs: 10_000, maxResponseBytes: 64 * 1024 }).findings({}));
    expect(r.message).toMatch(/^The hub's answer is larger than 65536 bytes: narrow the request/);
    expect(r.ms).toBeLessThan(5000);
    await expect.poll(() => h.closed(), { timeout: 3000 }).toBe(1);
    timers.forEach(clearInterval);
    expect(written).toBeLessThan(8 * 1024 * 1024);
  });

  it('an answer that declares a size over the limit is refused before any of it is read', async () => {
    const big = JSON.stringify({ data: [], pad: 'x'.repeat(5000) });
    const h = await hub((_req, res) => { res.writeHead(200, { 'content-length': String(Buffer.byteLength(big)) }); res.end(big); });
    expect((await failing(() => hubSource(h.url, token, undefined, { maxResponseBytes: 1000 }).findings({}))).message).toMatch(/larger than 1000 bytes/);
    await expect(hubSource(h.url, token, undefined, { maxResponseBytes: 6000 }).findings({})).resolves.toEqual([]);
  });

  it('counts bytes, not characters, and a fake transport without a stream is still checked', async () => {
    const body = JSON.stringify({ data: [], pad: 'é'.repeat(100) }); // 100 characters, 200 bytes
    const fake: HubFetch = async () => ({ status: 200, text: async () => body });
    expect((await failing(() => hubSource('https://hub.example.com', token, fake, { maxResponseBytes: 150 }).findings({}))).message).toMatch(/larger than 150 bytes/);
    await expect(hubSource('https://hub.example.com', token, fake, { maxResponseBytes: 300 }).findings({})).resolves.toEqual([]);
  });
});

describe('hub source: errors never show the token', () => {
  it('not in a transport error, a hub error that echoes it, a failed body read, or a non-Error thrown', async () => {
    const cases: HubFetch[] = [
      async () => { throw new Error(`connect ECONNREFUSED (Authorization: Bearer ${token})`); },
      async () => { throw `bad ${token}`; }, // eslint-disable-line @typescript-eslint/only-throw-error
      async () => ({ status: 403, text: async () => JSON.stringify({ error: `token ${token} is read-only` }) }),
      async () => ({ status: 200, text: async () => { throw new Error(`socket hang up for ${token}`); } }),
      async () => ({ status: 502, text: async () => `<html>${token}</html>` }),
      async () => ({ status: 500, text: async () => 'null' }),
    ];
    for (const f of cases) {
      const r = await failing(() => hubSource('https://hub.example.com', token, f).findings({}));
      expect(r.message).not.toContain(token);
      expect(r.message).not.toContain('Bearer kbk_');
    }
    expect((await failing(() => hubSource('https://hub.example.com', token, cases[3]!).findings({}))).message).toBe('Could not reach the hub: socket hang up for [REDACTED]');
  });
});

describe('hub source: limits as configured', () => {
  it('reads them from the environment and refuses what is not a whole positive number', () => {
    expect(hubOptionsFromEnv({})).toEqual({});
    expect(hubOptionsFromEnv({ KIRBEGE_HUB_TIMEOUT_MS: ' 5000 ', KIRBEGE_HUB_MAX_RESPONSE_BYTES: '1048576' })).toEqual({ timeoutMs: 5000, maxResponseBytes: 1048576 });
    for (const bad of ['0', '-5', '1.5', 'soon', '1e3']) {
      expect(() => hubOptionsFromEnv({ KIRBEGE_HUB_TIMEOUT_MS: bad })).toThrow(`KIRBEGE_HUB_TIMEOUT_MS must be a whole number greater than 0, got "${bad}"`);
    }
    expect(() => hubOptionsFromEnv({ KIRBEGE_HUB_MAX_RESPONSE_BYTES: 'big' })).toThrow('KIRBEGE_HUB_MAX_RESPONSE_BYTES');
    expect(() => hubSource('https://hub.example.com', token, undefined, { timeoutMs: 0 })).toThrow('timeoutMs must be a positive number');
    expect(() => hubSource('https://hub.example.com', token, undefined, { maxResponseBytes: Number.NaN })).toThrow('maxResponseBytes must be a positive number');
  });
});
