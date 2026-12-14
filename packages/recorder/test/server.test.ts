/**
 * The recording server, driven by a plain node:http client (not fetch), the way an SDK in another language
 * would reach it.
 */
import { request } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startRecordingServer, type RecordingServer } from '../src/index.js';
import { parseRecording } from '../../core/src/recorded.js';
import { parseTestFileText } from '../../core/src/config.js';

/** The requests below carry fixed timestamps (January 2026): the provider's clock is set beside them, or they would be refused as too old. */
const NOW = () => new Date('2026-01-15T12:00:00Z');

const tmp = () => join(mkdtempSync(join(tmpdir(), 'kirbege-srv-')), 'usage.jsonl');
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

interface Reply { status: number; body: unknown }
function call(base: string, method: string, path: string, body?: string, type = 'application/x-www-form-urlencoded'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, { method, headers: body === undefined ? {} : { 'content-type': type, 'content-length': Buffer.byteLength(body) } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const meterEvent = (id: string, value = '3') =>
  new URLSearchParams({ event_name: 'api', identifier: id, timestamp: '1768478400', 'payload[stripe_customer_id]': 'cus_1', 'payload[value]': value }).toString();

let server: RecordingServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('recording server', () => {
  it('records Stripe meter events and answers like Stripe; the recording loads as scenario events', async () => {
    const file = tmp();
    server = await startRecordingServer({ file, now: () => new Date('2026-01-15T12:00:05Z') });
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const r = await call(server.url, 'POST', '/v1/billing/meter_events', meterEvent('a'));
    expect(r).toEqual({ status: 200, body: { object: 'billing.meter_event', event_name: 'api', identifier: 'a', livemode: false } });
    expect(lines(file)[0]).toMatchObject({ provider: 'stripe', sentAt: '2026-01-15T12:00:05.000Z', request: 1 });
    expect(parseRecording(readFileSync(file, 'utf8'), 'usage.jsonl')).toEqual([
      { id: 'a', customer: 'cus_1', eventName: 'api', quantity: '3', timestamp: '2026-01-15T12:00:00Z', receivedAt: '2026-01-15T12:00:05.000Z', provider: 'stripe' },
    ]);
  });

  it('records a Metronome ingest request as one batch', async () => {
    const file = tmp();
    server = await startRecordingServer({ now: NOW, file });
    const body = JSON.stringify([{ transaction_id: 't1', customer_id: 'c', event_type: 'e', timestamp: '2026-01-15T12:00:00Z' }]);
    expect((await call(server.url, 'POST', '/v1/ingest', body, 'application/json')).status).toBe(200);
    expect(lines(file)[0]).toMatchObject({ provider: 'metronome', body: [{ transaction_id: 't1' }] });
  });

  it('a lost response is recorded and the connection drops, as a network error', async () => {
    const file = tmp();
    server = await startRecordingServer({ now: NOW, file, loseResponses: [1] });
    await expect(call(server.url, 'POST', '/v1/billing/meter_events', meterEvent('a'))).rejects.toThrow(/socket hang up|ECONNRESET/);
    // Stripe took the first copy, so the retry is refused as Stripe refuses it: 400, the identifier already exists.
    const retry = await call(server.url, 'POST', '/v1/billing/meter_events', meterEvent('a'));
    expect(retry).toMatchObject({ status: 400, body: { error: { type: 'invalid_request_error', message: 'An event already exists with identifier a.' } } });
    expect(lines(file).map((l) => [l.body.identifier, l.status])).toEqual([['a', 200], ['a', 400]]);
    expect([server.requests, server.recorded]).toEqual([2, 2]);
  });

  it('a failed request is answered 503 and not recorded', async () => {
    const file = tmp();
    server = await startRecordingServer({ now: NOW, file, failRequests: [1] });
    expect((await call(server.url, 'POST', '/v1/billing/meter_events', meterEvent('a'))).status).toBe(503);
    expect(lines(file)).toEqual([]);
  });

  it('answers any other request 404 and reports it, so nothing is silently faked', async () => {
    const seen: string[] = [];
    server = await startRecordingServer({ now: NOW, file: tmp(), onUnexpected: (m, p) => seen.push(`${m} ${p}`) });
    const r = await call(server.url, 'POST', '/v1/customers', 'email=x');
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).toMatch(/not a usage request/);
    expect(seen).toEqual(['POST /v1/customers']);
    expect(server.unexpected).toEqual(['POST /v1/customers']);
    expect(server.requests).toBe(0);
  });

  it('PUT /__kirbege/clock moves sentAt, for tests that fake time', async () => {
    const file = tmp();
    let real = Date.parse('2026-11-30T09:00:00Z');
    server = await startRecordingServer({ file, now: () => new Date(real) });
    expect((await call(server.url, 'PUT', '/__kirbege/clock', JSON.stringify({ now: '2026-01-15T12:00:00Z' }), 'application/json')).status).toBe(200);
    real += 2000; // time keeps running from the new instant
    await call(server.url, 'POST', '/v1/billing/meter_events', meterEvent('a'));
    expect(lines(file)[0].sentAt).toBe('2026-01-15T12:00:02.000Z');
    expect((await call(server.url, 'PUT', '/__kirbege/clock', '{"now":"soon"}', 'application/json')).status).toBe(400);
    expect((await call(server.url, 'GET', '/__kirbege/health')).body).toEqual({ ok: true, requests: 1, recorded: 1, session: '1' });
  });
});

const BILLING = parseTestFileText(`
version: 1
meter: { eventName: api, profile: stripe }
plans:
  api: { currency: usd, usage: { type: per_unit, unitPrice: "0.05" } }
`, 'billing.yml');
const json = (body: unknown) => JSON.stringify(body);
const send = (url: string, id: string, customer: string, value: string) =>
  call(url, 'POST', '/v1/billing/meter_events', new URLSearchParams({ event_name: 'api', identifier: id, timestamp: '1768478400', 'payload[stripe_customer_id]': customer, 'payload[value]': value }).toString());

describe('billing assertions from the app\'s own tests', () => {
  it('GET /__kirbege/bill prices what was recorded, and says why an event was not counted', async () => {
    server = await startRecordingServer({ file: tmp(), now: () => new Date('2026-01-15T12:00:05Z'), billing: { file: BILLING } });
    await send(server.url, 'a1', 'cus_a', '2');
    await send(server.url, 'a1', 'cus_a', '2'); // a retry with the same identifier
    await send(server.url, 'a1', 'cus_b', '5'); // account-wide identifiers: dropped
    const r = await call(server.url, 'GET', '/__kirbege/bill');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      passed: true, plan: 'api',
      customers: { cus_a: { usage: '2', total: '0.10', currency: 'usd' }, cus_b: { usage: '0', total: '0.00' } },
      events: { counted: 1, duplicate: 2 },
    });
    expect(JSON.stringify((r.body as { notCounted: unknown[] }).notCounted)).toMatch(/cus_b/);
  });

  it('POST /__kirbege/expect returns the same verdict, mismatches and explanations as a scenario', async () => {
    server = await startRecordingServer({ file: tmp(), now: () => new Date('2026-01-15T12:00:05Z'), billing: { file: BILLING } });
    await send(server.url, 'a1', 'cus_a', '1');
    await send(server.url, 'a2', 'cus_a', '2');
    await send(server.url, 'a2-retry', 'cus_a', '2'); // retry under a new identifier: billed twice
    const ok = await call(server.url, 'POST', '/__kirbege/expect', json({ expect: { customers: { cus_a: { usage: 5 } } } }), 'application/json');
    expect(ok.body).toMatchObject({ passed: true });
    const bad = await call(server.url, 'POST', '/__kirbege/expect', json({ name: 'retry billed once', expect: { customers: { cus_a: { usage: 3, total: '0.15' } } } }), 'application/json');
    expect(bad.status).toBe(200);
    const b = bad.body as { passed: boolean; mismatches: { path: string }[]; hints: string[]; report: string };
    expect(b.passed).toBe(false);
    expect(b.mismatches.map((m) => m.path)).toEqual(['customers.cus_a.usage', 'customers.cus_a.total']);
    expect(b.hints.join('\n')).toMatch(/a2, a2-retry have the same customer, quantity and timestamp but different identifiers/);
    expect(b.report).toMatch(/✗ retry billed once[\s\S]*usage: expected 3, got 5/);
  });

  it('POST /__kirbege/reset starts a fresh session with its own faults; the file keeps everything', async () => {
    const file = tmp();
    server = await startRecordingServer({ file, now: () => new Date('2026-01-15T12:00:05Z'), billing: { file: BILLING } });
    await send(server.url, 'a1', 'cus_a', '1');
    expect((await call(server.url, 'POST', '/__kirbege/reset', json({ loseResponses: [1] }), 'application/json')).status).toBe(200);
    await expect(send(server.url, 'a1', 'cus_a', '7')).rejects.toThrow(/socket hang up|ECONNRESET/); // fresh account: a1 is new
    const r = await call(server.url, 'GET', '/__kirbege/bill');
    expect(r.body).toMatchObject({ customers: { cus_a: { usage: '7' } }, events: { counted: 1, duplicate: 0 } });
    expect(lines(file)).toHaveLength(2);
    expect((await call(server.url, 'POST', '/__kirbege/reset', json({ loseResponses: ['x'] }), 'application/json')).status).toBe(400);
  });

  it('explains configuration problems with HTTP 400', async () => {
    server = await startRecordingServer({ now: NOW, file: tmp() });
    expect(JSON.stringify((await call(server.url, 'GET', '/__kirbege/bill')).body)).toMatch(/--config billing-tests.yml/);
    await server.close();
    server = await startRecordingServer({ now: NOW, file: tmp(), billing: { file: BILLING } });
    const unknownPlan = await call(server.url, 'GET', '/__kirbege/bill?plan=pro');
    expect(unknownPlan.status).toBe(400);
    expect((unknownPlan.body as { error: { message: string } }).error.message).toMatch(/Unknown plan "pro"/);
    const typo = await call(server.url, 'POST', '/__kirbege/expect', json({ expect: { custmers: {} } }), 'application/json');
    expect(typo.status).toBe(400);
    expect(JSON.stringify(typo.body)).toMatch(/custmers/);
  });
});

describe('corrections and delayed delivery through the recording server', () => {
  it('records Stripe cancellations and applies them to the session bill', async () => {
    server = await startRecordingServer({ file: tmp(), now: () => new Date('2026-01-15T12:00:05Z'), billing: { file: BILLING } });
    await send(server.url, 'a1', 'cus_a', '7');
    const adj = await call(server.url, 'POST', '/v1/billing/meter_event_adjustments', new URLSearchParams({ event_name: 'api', type: 'cancel', 'cancel[identifier]': 'a1' }).toString());
    expect(adj.body).toMatchObject({ object: 'billing.meter_event_adjustment', status: 'pending' });
    const r = await call(server.url, 'GET', '/__kirbege/bill');
    expect(r.body).toMatchObject({ customers: { cus_a: { usage: '0' } }, events: { cancelled: 1, adjustment: 1 } });
  });

  it('a delayed request arrives after later ones: a correction sent before it lands finds nothing to cancel', async () => {
    server = await startRecordingServer({ file: tmp(), now: () => new Date('2026-01-15T12:00:05Z'), billing: { file: BILLING } });
    await call(server.url, 'POST', '/__kirbege/reset', json({ delayRequests: { 1: 3600 } }), 'application/json');
    await send(server.url, 'a1', 'cus_a', '7'); // held in a queue for an hour
    await call(server.url, 'POST', '/v1/billing/meter_event_adjustments', new URLSearchParams({ event_name: 'api', type: 'cancel', 'cancel[identifier]': 'a1' }).toString());
    const r = await call(server.url, 'POST', '/__kirbege/expect', json({ expect: { customers: { cus_a: { usage: 0 } } } }), 'application/json');
    const b = r.body as { passed: boolean; report: string };
    expect(b.passed).toBe(false);
    expect(b.report).toMatch(/usage: expected 0, got 7[\s\S]*no accepted event has identifier "a1"/);
    expect((await call(server.url, 'POST', '/__kirbege/reset', json({ delayRequests: { x: 1 } }), 'application/json')).status).toBe(400);
  });
});
