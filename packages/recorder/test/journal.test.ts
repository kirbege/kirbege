/** The request log (GET /__kirbege/requests, recorder.journal()) and the requests that were not usage requests. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closestUsageRoute, createRecorder, startRecordingServer, type RecordingServer } from '../src/index.js';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'kirbege-journal-')), 'usage.jsonl');
const NOW = () => new Date('2026-01-15T12:00:05Z');
const meterEvent = (id: string, customer = 'cus_1', value = '3') =>
  new URLSearchParams({ event_name: 'api', identifier: id, timestamp: '1768478400', 'payload[stripe_customer_id]': customer, 'payload[value]': value });

let server: RecordingServer | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

describe('closestUsageRoute', () => {
  it('names the usage request a near miss meant', () => {
    expect(closestUsageRoute('POST', '/v1/billing/meter_event')).toBe('POST /v1/billing/meter_events');
    expect(closestUsageRoute('POST', '/v1/billing/meterevents')).toBe('POST /v1/billing/meter_events');
    expect(closestUsageRoute('GET', '/v1/billing/meter_events')).toBe('POST /v1/billing/meter_events');
    expect(closestUsageRoute('POST', '/stripe/v1/billing/meter_events')).toBe('POST /v1/billing/meter_events');
    expect(closestUsageRoute('POST', '/v1/ingest/')).toBe('POST /v1/ingest'); // the trailing slash makes it another path
    expect(closestUsageRoute('POST', '/v1/ingestion')).toBe('POST /v1/ingest');
  });
  it('gives no hint for requests that are clearly something else', () => {
    expect(closestUsageRoute('POST', '/v1/customers')).toBeNull();
    expect(closestUsageRoute('GET', '/v1/invoices/upcoming')).toBeNull();
    expect(closestUsageRoute('POST', '/v1/billing/meter_events')).toBeNull();
  });
});

describe('request log over HTTP', () => {
  it('lists every usage request of the session with what happened to it, filtered by customer and outcome', async () => {
    server = await startRecordingServer({ file: tmp(), now: NOW });
    await fetch(`${server.url}/__kirbege/reset`, { method: 'POST', body: JSON.stringify({ failRequests: [2], loseResponses: [3] }) });
    await fetch(`${server.url}/v1/billing/meter_events`, { method: 'POST', body: meterEvent('a') });
    await fetch(`${server.url}/v1/billing/meter_events`, { method: 'POST', body: meterEvent('b', 'cus_2') });
    await fetch(`${server.url}/v1/billing/meter_events`, { method: 'POST', body: meterEvent('c', 'cus_2') }).catch(() => undefined);
    await fetch(`${server.url}/v1/billing/meter_events`, { method: 'POST', body: meterEvent('a') }); // already held: refused

    const all = (await (await fetch(`${server.url}/__kirbege/requests`)).json()) as { session: string; requests: { request: number; outcome: string; status?: number; customers: string[]; events: number; body: { identifier: string }; sentAt?: string }[] };
    expect(all.requests.map((r) => [r.request, r.outcome, r.status ?? null, r.body.identifier])).toEqual([
      [1, 'recorded', 200, 'a'], [2, 'failed', 503, 'b'], [3, 'lost', null, 'c'], [4, 'refused', 400, 'a'],
    ]);
    expect(all.requests[0]).toMatchObject({ customers: ['cus_1'], events: 1, sentAt: '2026-01-15T12:00:05.000Z' });
    expect(all.requests[1]!.sentAt).toBeUndefined();

    const cus2 = (await (await fetch(`${server.url}/__kirbege/requests?customer=cus_2`)).json()) as { requests: { request: number }[] };
    expect(cus2.requests.map((r) => r.request)).toEqual([2, 3]);
    const refused = (await (await fetch(`${server.url}/__kirbege/requests?outcome=refused&limit=1`)).json()) as { requests: { request: number }[] };
    expect(refused.requests.map((r) => r.request)).toEqual([4]);
    expect((await fetch(`${server.url}/__kirbege/requests?outcome=nope`)).status).toBe(400);
  });

  it('keeps sessions apart: a named session has its own log, and reset starts a new one', async () => {
    server = await startRecordingServer({ file: tmp(), now: NOW });
    await fetch(`${server.url}/session/t1/v1/billing/meter_events`, { method: 'POST', body: meterEvent('a') });
    await fetch(`${server.url}/v1/billing/meter_events`, { method: 'POST', body: meterEvent('b') });
    const t1 = (await (await fetch(`${server.url}/session/t1/__kirbege/requests`)).json()) as { session: string; requests: unknown[] };
    expect(t1).toMatchObject({ session: 't1' });
    expect(t1.requests).toHaveLength(1);
    await fetch(`${server.url}/__kirbege/reset`, { method: 'POST' });
    const fresh = (await (await fetch(`${server.url}/__kirbege/requests`)).json()) as { requests: unknown[] };
    expect(fresh.requests).toEqual([]);
  });

  it('lists the requests that were not usage requests, with a hint, by session', async () => {
    server = await startRecordingServer({ file: tmp(), now: NOW });
    const r = await fetch(`${server.url}/session/t2/v1/billing/meter_event`, { method: 'POST', body: meterEvent('a') });
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { message: string } }).error.message).toContain('Did you mean POST /v1/billing/meter_events?');
    await fetch(`${server.url}/v1/customers`);
    const t2 = (await (await fetch(`${server.url}/session/t2/__kirbege/requests/unmatched`)).json()) as { unmatched: unknown[] };
    expect(t2.unmatched).toEqual([{ method: 'POST', path: '/v1/billing/meter_event', session: 't2', hint: 'POST /v1/billing/meter_events', forwarded: false }]);
    const all = (await (await fetch(`${server.url}/__kirbege/requests/unmatched?all=1`)).json()) as { unmatched: unknown[] };
    expect(all.unmatched).toHaveLength(2);
    expect(server.unmatched).toHaveLength(2);
  });

  it('needs the control token like the other control endpoints', async () => {
    server = await startRecordingServer({ file: tmp(), now: NOW, controlToken: 'a-token-of-16-chars' });
    expect((await fetch(`${server.url}/__kirbege/requests`)).status).toBe(401);
    expect((await fetch(`${server.url}/__kirbege/requests/unmatched`)).status).toBe(401);
  });
});

describe('request log in process', () => {
  it('recorder.journal() and the hint on an unexpected request', async () => {
    const recorder = createRecorder({ file: tmp(), now: NOW, rateLimitRequests: [2] });
    await recorder.fetch('https://api.stripe.com/v1/billing/meter_events', { method: 'POST', body: meterEvent('a').toString() });
    await recorder.fetch('https://api.stripe.com/v1/billing/meter_events', { method: 'POST', body: meterEvent('b').toString() });
    expect(recorder.journal().map((e) => e.outcome)).toEqual(['recorded', 'rate_limited']);
    expect(recorder.journal({ outcome: 'rate_limited' })[0]).toMatchObject({ request: 2, status: 429 });
    await expect(recorder.fetch('https://api.stripe.com/v1/billing/meter_event', { method: 'POST', body: '' })).rejects.toThrow('did you mean POST /v1/billing/meter_events?');
  });
});
