/**
 * Who can reach the recording server's control endpoints (reset, clock, bill, expect, health). On this machine only,
 * they are open. Beyond it, the server does not start unless a control token is set or the exposure is accepted in
 * so many words; with a token, every control request must carry it.
 */
import { request } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isLoopbackHost, RecorderExposureError, startRecordingServer, type RecordingServer } from '../src/index.js';

/** The requests below carry fixed timestamps (January 2026): the provider's clock is set beside them, or they would be refused as too old. */
const NOW = () => new Date('2026-01-20T08:00:00Z');

const tmp = () => join(mkdtempSync(join(tmpdir(), 'kirbege-srv-exposure-')), 'usage.jsonl');
const TOKEN = 'control-token-for-tests';
interface Reply { status: number; body: { error?: { message: string } } & Record<string, unknown>; headers: Record<string, unknown> }
function call(base: string, method: string, path: string, o: { body?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, { method, headers: { ...(o.body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(o.body)) }), ...(o.headers ?? {}) } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {}, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(o.body);
  });
}
const bearer = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });
const meterEvent = (id: string) => new URLSearchParams({ event_name: 'api', identifier: id, timestamp: '1768478400', 'payload[stripe_customer_id]': 'cus_1', 'payload[value]': '3' }).toString();
const sendEvent = (base: string, id: string) => call(base, 'POST', '/v1/billing/meter_events', { body: meterEvent(id), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
/** An address of this machine that is not loopback, when it has one (a CI runner or a laptop on a network does). */
const lanAddress = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
const CONTROL: [string, string, string?][] = [
  ['GET', '/__kirbege/health'], ['PUT', '/__kirbege/clock', '{"now":"2026-01-15T12:00:00Z"}'], ['POST', '/__kirbege/reset', '{"loseResponses":[1]}'],
  ['GET', '/__kirbege/bill'], ['POST', '/__kirbege/expect', '{"expect":{}}'], ['GET', '/__kirbege/anything-else'],
];

let server: RecordingServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('recording server: loopback (the default)', () => {
  it('listens on 127.0.0.1 and its control endpoints need no token', async () => {
    server = await startRecordingServer({ now: NOW, file: tmp() });
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect((await call(server.url, 'GET', '/__kirbege/health')).body).toEqual({ ok: true, requests: 0, recorded: 0, session: '1' });
    expect((await call(server.url, 'PUT', '/__kirbege/clock', { body: '{"now":"2026-01-15T12:00:00Z"}' })).status).toBe(200);
    expect((await call(server.url, 'POST', '/__kirbege/reset', { body: '{}' })).status).toBe(200);
  });

  it('is not reachable on the machine\'s network address', async (ctx) => {
    if (!lanAddress) return ctx.skip();
    server = await startRecordingServer({ now: NOW, file: tmp() });
    await expect(call(`http://${lanAddress}:${server.port}`, 'POST', '/__kirbege/reset', { body: '{}' })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('every loopback spelling counts as loopback; nothing else does', () => {
    for (const h of ['127.0.0.1', '127.8.9.10', 'localhost', 'LOCALHOST', '::1', '[::1]', '::ffff:127.0.0.1']) expect([h, isLoopbackHost(h)]).toEqual([h, true]);
    for (const h of ['0.0.0.0', '::', '192.168.1.20', '10.0.0.5', '172.17.0.2', 'recorder', 'localhost.example.com', '127.0.0.1.example.com', '1127.0.0.1', '127.0.0.999', '']) expect([h, isLoopbackHost(h)]).toEqual([h, false]);
  });

  it('a control token is honoured on loopback too', async () => {
    server = await startRecordingServer({ now: NOW, file: tmp(), controlToken: TOKEN });
    expect((await call(server.url, 'POST', '/__kirbege/reset', { body: '{}' })).status).toBe(401);
    expect((await call(server.url, 'POST', '/__kirbege/reset', { body: '{}', ...bearer(TOKEN) })).status).toBe(200);
  });

  it('a page whose name was made to resolve to this machine cannot read or drive the control endpoints', async () => {
    server = await startRecordingServer({ now: NOW, file: tmp() });
    await sendEvent(server.url, 'e1');
    // DNS rebinding: the browser treats the page and the server as one origin, so it sends no Origin header; the
    // request still names the page's host.
    for (const host of [`evil.example:${server.port}`, 'evil.example', `127.0.0.1.evil.example:${server.port}`]) {
      for (const [method, path, body] of [['GET', '/__kirbege/requests'], ['POST', '/__kirbege/reset', '{"failRequests":[1]}']] as const) {
        const r = await call(server.url, method, path, { body, headers: { host } });
        expect([host, path, r.status]).toEqual([host, path, 403]);
        expect(r.body.error?.message).toContain('must be addressed to this machine');
      }
    }
    for (const host of [`127.0.0.1:${server.port}`, `localhost:${server.port}`, `[::1]:${server.port}`, 'localhost']) {
      expect([host, (await call(server.url, 'GET', '/__kirbege/requests', { headers: { host } })).status]).toEqual([host, 200]);
    }
    // Usage requests are what SDKs send, under whatever name the test's network gives the server.
    expect((await call(server.url, 'POST', '/v1/billing/meter_events', { body: meterEvent('e2'), headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'recorder:12111' } })).status).toBe(200);
    await server.close(); server = undefined;
    // With a control token the name does not matter: the page does not hold the token.
    server = await startRecordingServer({ now: NOW, file: tmp(), controlToken: TOKEN });
    expect((await call(server.url, 'GET', '/__kirbege/health', { headers: { host: 'recorder.internal', authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
    expect((await call(server.url, 'GET', '/__kirbege/health', { headers: { host: 'evil.example' } })).status).toBe(401);
  });

  it('a web page of another origin cannot drive the control endpoints; a caller with no Origin, or the server\'s own, can', async () => {
    const file = tmp();
    server = await startRecordingServer({ now: NOW, file });
    await sendEvent(server.url, 'e1');
    for (const origin of ['https://evil.example', 'http://127.0.0.1', `http://localhost:${server.port}`, 'null']) {
      const r = await call(server.url, 'POST', '/__kirbege/reset', { body: '{"failRequests":[1]}', headers: { origin } });
      expect([origin, r.status, r.body.error?.message]).toEqual([origin, 403, 'Kirbege recording server: control requests from another origin are refused']);
    }
    // Nothing was reset: the next usage request is the session's second, and is not failed.
    expect((await sendEvent(server.url, 'e2')).status).toBe(200);
    expect((await call(server.url, 'GET', '/__kirbege/health')).body).toMatchObject({ requests: 2, recorded: 2 });
    expect((await call(server.url, 'POST', '/__kirbege/reset', { body: '{}', headers: { origin: server.url } })).status).toBe(200);
    // Usage requests are what SDKs send, from anywhere: an Origin header does not matter to them.
    expect((await call(server.url, 'POST', '/v1/billing/meter_events', { body: meterEvent('e3'), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://app.example' } })).status).toBe(200);
  });
});

describe('recording server: beyond loopback', () => {
  it('does not start on a non-loopback interface without a token or an acknowledgment', async () => {
    for (const host of ['0.0.0.0', '::', '192.168.1.20', 'recorder.internal']) {
      const err = await startRecordingServer({ now: NOW, file: tmp(), host }).then((s) => { server = s; return null; }, (e: unknown) => e);
      expect(err).toBeInstanceOf(RecorderExposureError);
      expect((err as Error).message).toContain(`will not listen on ${host} with its control endpoints`);
      expect((err as Error).message).toContain('--control-token');
    }
    // allowRemoteControl must be exactly true: a stray truthy value is not an acknowledgment.
    await expect(startRecordingServer({ now: NOW, file: tmp(), host: '0.0.0.0', allowRemoteControl: 'yes' as unknown as boolean })).rejects.toBeInstanceOf(RecorderExposureError);
  });

  it('refuses a control token too short to be a secret, or with spaces', async () => {
    for (const controlToken of ['', 'short', 'has a space in it 123']) {
      await expect(startRecordingServer({ now: NOW, file: tmp(), host: '0.0.0.0', controlToken })).rejects.toThrow('at least 16 characters');
    }
  });

  it('with a token: every control endpoint answers 401 without it, and none of them acts', async () => {
    const file = tmp();
    server = await startRecordingServer({ now: NOW, file, host: '0.0.0.0', controlToken: TOKEN });
    const base = `http://127.0.0.1:${server.port}`;
    expect((await sendEvent(base, 'e1')).status).toBe(200); // recording needs no token
    for (const [method, path, body] of CONTROL) {
      for (const headers of [{}, { authorization: 'Bearer wrong-token-0123456789' }, { authorization: `Bearer ${TOKEN}x` }, { authorization: `Basic ${TOKEN}` }, { authorization: TOKEN }, { 'x-control-token': TOKEN }]) {
        const r = await call(base, method, path, { ...(body ? { body } : {}), headers });
        expect([method, path, r.status]).toEqual([method, path, 401]);
        expect(r.headers['www-authenticate']).toBe('Bearer');
        expect(JSON.stringify(r.body)).not.toContain(TOKEN);
      }
    }
    // The reset that asked to lose response 1 never happened, and the clock did not move.
    expect((await sendEvent(base, 'e2')).status).toBe(200);
    const recorded = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { sentAt: string });
    expect(recorded).toHaveLength(2);
    expect(recorded.every((r) => !r.sentAt.startsWith('2026-01-15T12:00'))).toBe(true);
    // With the token they work.
    expect((await call(base, 'GET', '/__kirbege/health', bearer(TOKEN))).body).toEqual({ ok: true, requests: 2, recorded: 2, session: '1' });
    expect((await call(base, 'PUT', '/__kirbege/clock', { body: '{"now":"2026-01-15T12:00:00Z"}', ...bearer(TOKEN) })).status).toBe(200);
    expect((await call(base, 'POST', '/__kirbege/reset', { body: '{"failRequests":[1]}', ...bearer(TOKEN) })).status).toBe(200);
    expect((await sendEvent(base, 'e3')).status).toBeGreaterThanOrEqual(400);
  });

  it('with a token, reached over the network address: the same rule', async (ctx) => {
    if (!lanAddress) return ctx.skip();
    server = await startRecordingServer({ now: NOW, file: tmp(), host: '0.0.0.0', controlToken: TOKEN });
    const base = `http://${lanAddress}:${server.port}`;
    expect((await call(base, 'POST', '/__kirbege/reset', { body: '{}' })).status).toBe(401);
    expect((await call(base, 'PUT', '/__kirbege/clock', { body: '{"now":"2026-01-15T12:00:00Z"}' })).status).toBe(401);
    expect((await call(base, 'POST', '/__kirbege/reset', { body: '{}', ...bearer(TOKEN) })).status).toBe(200);
  });

  it('with the exposure accepted on purpose, the control endpoints are open', async () => {
    server = await startRecordingServer({ now: NOW, file: tmp(), host: '0.0.0.0', allowRemoteControl: true });
    expect((await call(`http://127.0.0.1:${server.port}`, 'POST', '/__kirbege/reset', { body: '{}' })).status).toBe(200);
  });
});
