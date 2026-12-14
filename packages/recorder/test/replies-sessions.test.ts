/**
 * What the recorder answers (the provider's refusals, from the same rules the bill is computed with), sessions for
 * tests that run in parallel, Idempotency-Key, forwarding to a local mock, and billing checks in-process.
 */
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseRecording, parseTestFileText } from '../../core/src/index.js';
import { createRecorder, createSendLog, RecorderExposureError, startRecordingServer, type RecordingServer } from '../src/index.js';

const NOW = () => new Date('2026-01-15T12:00:00Z');
const TS = 1768478400; // 2026-01-15T12:00:00Z
const tmp = () => join(mkdtempSync(join(tmpdir(), 'kirbege-replies-')), 'usage.jsonl');
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { session: string; status: number; body: { identifier?: string } });
const STRIPE = 'https://api.stripe.com/v1/billing/meter_events';
const METRONOME = 'https://api.metronome.com/v1/ingest';
const form = (o: { id?: string; ts?: number; customer?: string; value?: string; name?: string }) => {
  const p = new URLSearchParams({ event_name: o.name ?? 'api', timestamp: String(o.ts ?? TS), 'payload[stripe_customer_id]': o.customer ?? 'cus_1' });
  if (o.id !== undefined) p.set('identifier', o.id);
  if (o.value !== '') p.set('payload[value]', o.value ?? '1');
  return p;
};
const stripe = async (f: typeof fetch, o: Parameters<typeof form>[0], headers: Record<string, string> = {}) => {
  const res = await f(STRIPE, { method: 'POST', body: form(o), headers });
  return { status: res.status, body: (await res.json()) as { error?: { type: string; message: string; param?: string } }, replayed: res.headers.get('idempotent-replayed') };
};
const BILLING = parseTestFileText(`
version: 1
meter: { eventName: api, profile: stripe }
plans:
  api: { currency: usd, usage: { type: per_unit, unitPrice: "0.05" } }
`, 'billing.yml');

let server: RecordingServer | undefined;
let mock: Server | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  await new Promise<void>((r) => (mock ? mock.close(() => r()) : r()));
  mock = undefined;
});

describe('Stripe\'s refusals, as measured in test mode', () => {
  it('an identifier Stripe already holds is refused with 400, within 24 hours and across customers', async () => {
    const file = tmp();
    let t = NOW().getTime();
    const r = createRecorder({ file, now: () => new Date(t) });
    expect((await stripe(r.fetch, { id: 'a' })).status).toBe(200);
    const again = await stripe(r.fetch, { id: 'a', customer: 'cus_2' });
    expect(again).toMatchObject({ status: 400, body: { error: { type: 'invalid_request_error', message: 'An event already exists with identifier a.', param: 'identifier' } } });
    // The refused request is in the file with its answer, and the bill explains it the same way.
    expect(lines(file).map((l) => [l.body.identifier, l.status])).toEqual([['a', 200], ['a', 400]]);
    // After the 24-hour window Stripe takes the identifier again.
    t += 25 * 3_600_000;
    expect((await stripe(r.fetch, { id: 'a', ts: TS + 25 * 3600 })).status).toBe(200);
  });

  it('a timestamp out of range or an identifier over 100 characters is refused, and does not take the identifier', async () => {
    const r = createRecorder({ file: tmp(), now: NOW });
    const old = await stripe(r.fetch, { id: 'old', ts: TS - 36 * 86400 });
    expect(old.status).toBe(400);
    expect(old.body.error).toMatchObject({ type: 'invalid_request_error', param: 'timestamp' });
    expect((await stripe(r.fetch, { id: 'ahead', ts: TS + 6 * 60 })).status).toBe(400);
    expect((await stripe(r.fetch, { id: 'ms', ts: TS * 1000 })).status).toBe(400);
    const long = await stripe(r.fetch, { id: 'x'.repeat(101) });
    expect(long.body.error).toMatchObject({ param: 'identifier', message: expect.stringContaining('must be at most 100 characters') });
    expect((await stripe(r.fetch, { id: 'x'.repeat(100) })).status).toBe(200);
    // The refused event left nothing behind: sent again with a good timestamp, it is accepted.
    expect((await stripe(r.fetch, { id: 'old' })).status).toBe(200);
    expect((await stripe(r.fetch, { id: 'in-range', ts: TS - 34 * 86400 })).status).toBe(200);
  });

  it('with a scenario file: an event for no meter, or without a numeric value, is refused too', async () => {
    const r = createRecorder({ file: tmp(), now: NOW, billing: { file: BILLING } });
    expect((await stripe(r.fetch, { id: 'a', name: 'api_typo' })).body.error).toMatchObject({ param: 'event_name', message: expect.stringContaining('No active meter found for event name api_typo') });
    expect((await stripe(r.fetch, { id: 'b', value: 'ten' })).status).toBe(400);
    expect((await stripe(r.fetch, { id: 'c', value: '' })).status).toBe(400);
    expect((await stripe(r.fetch, { id: 'd', value: '2.5' })).status).toBe(200);
    // A count meter counts events; no value is demanded of them.
    const counting = parseTestFileText('version: 1\nmeter: { eventName: api, profile: stripe, aggregation: count }\nplans: { api: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }', 'count.yml');
    expect((await stripe(createRecorder({ file: tmp(), now: NOW, billing: { file: counting } }).fetch, { id: 'c', value: '' })).status).toBe(200);
    // Without a scenario file the recorder does not know the meters, so it cannot refuse these.
    const open = createRecorder({ file: tmp(), now: NOW });
    expect((await stripe(open.fetch, { id: 'a', name: 'api_typo' })).status).toBe(200);
  });

  it('a response lost after Stripe took the event: the retry gets the 400, and one event is billed', async () => {
    const r = createRecorder({ file: tmp(), now: NOW, billing: { file: BILLING }, loseResponses: [1] });
    await expect(stripe(r.fetch, { id: 'a', value: '4' })).rejects.toThrow(TypeError);
    expect((await stripe(r.fetch, { id: 'a', value: '4' })).status).toBe(400);
    const bill = r.bill();
    expect(bill.customers.cus_1).toMatchObject({ usage: '4', total: '0.20' });
    expect(bill.events).toMatchObject({ counted: 1, duplicate: 1 });
  });
});

describe('Metronome and Orb', () => {
  const event = (id: string, timestamp = '2026-01-15T11:00:00Z') => ({ transaction_id: id, customer_id: 'c1', event_type: 'api', timestamp });
  const ingest = async (f: typeof fetch, body: unknown) => {
    const res = await f(METRONOME, { method: 'POST', body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as { message?: string } };
  };

  it('Metronome refuses the whole request for one event out of range, and accepts a repeat (measured in a sandbox)', async () => {
    const file = tmp();
    const r = createRecorder({ file, now: NOW });
    const refused = await ingest(r.fetch, [event('t1'), event('t-old', '2025-12-01T00:00:00Z')]);
    expect(refused.status).toBe(400);
    expect(refused.body.message).toMatch(/refuses the whole request: event t-old/);
    // Nothing of the refused request was taken: t1 is new when it comes again.
    expect((await ingest(r.fetch, [event('t1')])).status).toBe(200);
    expect((await ingest(r.fetch, [event('t1')])).status).toBe(200); // a repeat is accepted, and dropped
    expect((await ingest(r.fetch, [event('x'.repeat(129))])).status).toBe(400);
    expect((await ingest(r.fetch, { events: [event('t2')] })).status).toBe(400); // not a bare array
    const billed = parseRecording(readFileSync(file, 'utf8'), 'usage.jsonl');
    expect(billed.filter((e) => e.id === 't1')).toHaveLength(3);
  });

  it('Orb lists the events that failed in a 400 (from its documentation, not measured)', async () => {
    const r = createRecorder({ file: tmp(), now: NOW });
    const orb = (events: unknown[]) => r.fetch('https://api.withorb.com/v1/ingest', { method: 'POST', body: JSON.stringify({ events }) });
    const ok = { idempotency_key: 'k1', external_customer_id: 'c1', event_name: 'api', timestamp: '2026-01-15T11:00:00Z', properties: {} };
    expect(await (await orb([ok])).json()).toEqual({ validation_failed: [] });
    // The model's Orb rule is the future limit (an old event is taken, and billed or not by the grace period).
    const res = await orb([{ ...ok, idempotency_key: 'k2', timestamp: '2026-01-15T12:10:00Z' }]);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ validation_failed: [{ idempotency_key: 'k2' }] });
  });
});

describe('Idempotency-Key (from Stripe\'s documentation, not measured for meter events)', () => {
  it('the same key and body again gets the first answer and is not ingested twice, even without an identifier', async () => {
    const file = tmp();
    const r = createRecorder({ file, now: NOW, billing: { file: BILLING } });
    const key = { 'Idempotency-Key': 'stripe-node-retry-1' };
    expect(await stripe(r.fetch, { value: '3' }, key)).toMatchObject({ status: 200, replayed: null });
    expect(await stripe(r.fetch, { value: '3' }, key)).toMatchObject({ status: 200, replayed: 'true' });
    expect(lines(file)).toHaveLength(1);
    expect(r.bill().customers.cus_1!.usage).toBe('3');
    // Another body under the same key is an error; another key is another event.
    expect((await stripe(r.fetch, { value: '9' }, key)).body.error).toMatchObject({ type: 'idempotency_error' });
    expect((await stripe(r.fetch, { value: '3' }, { 'Idempotency-Key': 'other' })).status).toBe(200);
    expect(r.bill().customers.cus_1!.usage).toBe('6');
  });

  it('a refusal is not saved: a retry under the same key is judged again', async () => {
    // Stripe saves no result for a request that failed validation. A timestamp 10 minutes ahead is refused; sent
    // again with the same key once the clock has caught up, it is accepted (a saved refusal would refuse it again).
    let clock = NOW().getTime();
    const r = createRecorder({ file: tmp(), now: () => new Date(clock) });
    const key = { 'Idempotency-Key': 'k' };
    const ahead = { id: 'early', ts: TS + 600 };
    expect(await stripe(r.fetch, ahead, key)).toMatchObject({ status: 400, replayed: null });
    clock += 6 * 60_000;
    expect(await stripe(r.fetch, ahead, key)).toMatchObject({ status: 200, replayed: null });
    expect(await stripe(r.fetch, ahead, key)).toMatchObject({ status: 200, replayed: 'true' });
  });

  it('a new session forgets the keys', async () => {
    const r = createRecorder({ file: tmp(), now: NOW });
    const key = { 'Idempotency-Key': 'k' };
    expect(await stripe(r.fetch, { id: 'a' }, key)).toMatchObject({ status: 200, replayed: null });
    expect(await stripe(r.fetch, { id: 'a' }, key)).toMatchObject({ status: 200, replayed: 'true' });
    r.reset();
    expect(await stripe(r.fetch, { id: 'a' }, key)).toMatchObject({ status: 200, replayed: null });
  });
});

describe('sessions', () => {
  it('each reset is a fresh account, labelled in the file; a file with several is read one session at a time', async () => {
    const file = tmp();
    const r = createRecorder({ file, now: NOW, billing: { file: BILLING } });
    await stripe(r.fetch, { id: 'a', value: '2' });
    expect(r.reset({ failRequests: [1] })).toBe('2');
    expect((await stripe(r.fetch, { id: 'a', value: '5' })).status).toBe(503); // fault numbers start again
    expect((await stripe(r.fetch, { id: 'a', value: '5' })).status).toBe(200); // and identifier "a" is new again
    expect(r.bill().customers.cus_1!.usage).toBe('5');
    expect(lines(file).map((l) => l.session)).toEqual(['1', '2']);
    const text = readFileSync(file, 'utf8');
    expect(() => parseRecording(text, 'usage.jsonl')).toThrow(/holds 2 sessions/);
    expect(parseRecording(text, 'usage.jsonl', { session: '1' }).map((e) => e.quantity)).toEqual(['2']);
  });

  it('tests in parallel name their own session, by header or in the base URL, and share nothing', async () => {
    const file = tmp();
    server = await startRecordingServer({ file, now: NOW, billing: { file: BILLING } });
    const post = (path: string, o: Parameters<typeof form>[0], headers: Record<string, string> = {}) => fetch(`${server!.url}${path}/v1/billing/meter_events`, { method: 'POST', body: form(o), headers });
    const control = async (path: string, init: RequestInit = {}) => (await fetch(`${server!.url}${path}`, init)).json() as Promise<Record<string, unknown>>;
    // "checkout" fails its first request; "search" must not see that fault, or the identifier.
    expect(await control('/__kirbege/reset', { method: 'POST', body: JSON.stringify({ failRequests: [1], session: 'checkout' }) })).toEqual({ ok: true, session: 'checkout' });
    expect((await post('/session/search', { id: 'e1', value: '7' })).status).toBe(200);
    expect((await post('', { id: 'e1', value: '1' }, { 'X-Kirbege-Session': 'checkout' })).status).toBe(503);
    expect((await post('/session/checkout', { id: 'e1', value: '1' })).status).toBe(200);
    expect((await post('', { id: 'e1', value: '100' })).status).toBe(200); // no session named: the current one
    const usage = async (path: string, init: RequestInit = {}) => ((await control(path, init)).customers as Record<string, { usage: string }>).cus_1!.usage;
    expect(await usage('/session/search/__kirbege/bill')).toBe('7');
    expect(await usage('/__kirbege/bill?session=checkout')).toBe('1');
    expect(await usage('/__kirbege/bill', { headers: { 'X-Kirbege-Session': 'checkout' } })).toBe('1');
    expect(await usage('/__kirbege/bill')).toBe('100');
    const checked = await control('/__kirbege/expect', { method: 'POST', body: JSON.stringify({ session: 'search', expect: { customers: { cus_1: { usage: 7, total: '0.35' } } } }) });
    expect(checked.passed).toBe(true);
    expect((await control('/__kirbege/health?session=search')).session).toBe('search');
    expect(new Set(lines(file).map((l) => l.session))).toEqual(new Set(['search', 'checkout', '1']));
    // A name used again is a new session with a new label, so the file never merges two tests.
    expect((await control('/__kirbege/reset', { method: 'POST', body: JSON.stringify({ session: 'checkout' }) })).session).toBe('checkout#2');
    expect((await post('/session/checkout', { id: 'e1', value: '3' })).status).toBe(200);
    expect(await usage('/__kirbege/bill?session=checkout')).toBe('3');
  });

  it('a session can have its own clock', async () => {
    const file = tmp();
    server = await startRecordingServer({ file, now: NOW });
    await fetch(`${server.url}/__kirbege/clock?session=march`, { method: 'PUT', body: JSON.stringify({ now: '2026-03-01T00:00:00Z' }) });
    const march = Math.floor(Date.parse('2026-03-01T00:00:00Z') / 1000);
    expect((await fetch(`${server.url}/session/march/v1/billing/meter_events`, { method: 'POST', body: form({ id: 'm', ts: march }) })).status).toBe(200);
    expect((await fetch(`${server.url}/v1/billing/meter_events`, { method: 'POST', body: form({ id: 'j' }) })).status).toBe(200);
    expect((await fetch(`${server.url}/v1/billing/meter_events`, { method: 'POST', body: form({ id: 'm2', ts: march }) })).status).toBe(400); // months ahead of the base clock
  });
});

describe('billing checks in-process', () => {
  it('expect, bill and reset on createRecorder, with credits, meter settings and several meters', async () => {
    const file = parseTestFileText(`
version: 1
meter: { eventName: api, profile: stripe }
dimension: { key: event_name, plans: { tokens: per_token } }
plans:
  api: { currency: usd, usage: { type: per_unit, unitPrice: "0.05" } }
  per_token: { currency: usd, usage: { type: per_unit, unitPrice: "0.001" } }
`, 'billing.yml');
    const r = createRecorder({ file: tmp(), now: NOW, billing: { file } });
    await stripe(r.fetch, { id: 'a', value: '10' });
    await stripe(r.fetch, { id: 'b', value: '3000', name: 'tokens' });
    const ok = r.expect({ customers: { cus_1: { usage: 10, total: '0.50' } } }, { plan: 'api' });
    expect(ok.passed).toBe(true);
    const bad = r.expect({ customers: { cus_1: { usage: 11 } } }, { plan: 'api', name: 'ten calls' });
    expect(bad.passed).toBe(false);
    expect(bad.report).toMatch(/✗ ten calls[\s\S]*usage: expected 11, got 10/);
    expect(r.expect({ customers: { cus_1: { total: '0.20' } } }, { plan: 'api', credits: { cus_1: '0.30' } }).passed).toBe(true);
    expect(r.expect({ usage: 3000, total: '3.00' }, { eventName: 'tokens' }).passed).toBe(true);
    const bill = r.bill({ plan: 'api' });
    expect(bill.customers.cus_1).toMatchObject({ usage: '10' });
    expect(bill.meters?.tokens?.customers.cus_1).toMatchObject({ usage: '3000', total: '3.00' });
    r.reset();
    expect(r.bill({ plan: 'api' }).customers).toEqual({});
    expect(() => createRecorder({ file: tmp() }).bill()).toThrow(/need the scenario file/);
  });
});

describe('forwarding what is not a usage request', () => {
  it('goes to a mock on this machine and comes back; usage requests are still recorded here', async () => {
    const seen: string[] = [];
    mock = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push(`${req.method} ${req.url} ${body} ${req.headers.authorization ?? ''}`);
        res.writeHead(201, { 'content-type': 'application/json', 'x-mock': 'yes' });
        res.end(JSON.stringify({ id: 'cus_mock', object: 'customer' }));
      });
    });
    await new Promise<void>((r) => mock!.listen(0, '127.0.0.1', () => r()));
    const target = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
    const file = tmp();
    server = await startRecordingServer({ file, now: NOW, forward: target });
    const res = await fetch(`${server.url}/session/t1/v1/customers?expand=x`, { method: 'POST', body: 'name=Test', headers: { authorization: 'Bearer sk_test_local', 'content-type': 'application/x-www-form-urlencoded' } });
    expect([res.status, res.headers.get('x-mock'), await res.json()]).toEqual([201, 'yes', { id: 'cus_mock', object: 'customer' }]);
    expect(seen).toEqual(['POST /v1/customers?expand=x name=Test Bearer sk_test_local']);
    expect((await fetch(`${server.url}/v1/billing/meter_events`, { method: 'POST', body: form({ id: 'a' }) })).status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(lines(file)).toHaveLength(1);
    expect(server.unexpected).toEqual(['POST /v1/customers']);
    // A path that would resolve to another host stays on the mock: it is sent there as a path, never as a URL.
    const odd = await fetch(`${server.url}/session/t1//api.stripe.com/v1/customers`, { method: 'POST', body: 'name=Elsewhere' });
    expect(odd.status).toBe(201);
    expect(seen[1]).toBe('POST //api.stripe.com/v1/customers name=Elsewhere ');
    expect((await fetch(`${server.url}/session/%E0%A4%A/v1/billing/meter_events`, { method: 'POST', body: form({ id: 'b' }) })).status).toBe(200);
  });

  it('never to a provider or any other machine', async () => {
    for (const forward of ['https://api.stripe.com', 'http://api.stripe.com', 'https://127.0.0.1:8443', 'http://192.168.1.4:9000', 'http://example.com', 'nonsense']) {
      await expect(startRecordingServer({ file: tmp(), forward })).rejects.toThrow(RecorderExposureError);
    }
  });

  it('without it, another request still gets a 404 that says so', async () => {
    server = await startRecordingServer({ file: tmp(), now: NOW });
    const res = await fetch(`${server.url}/v1/customers`, { method: 'POST', body: 'name=x' });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/is not a usage request[\s\S]*--forward/);
  });
});

describe('the production send log and Stripe\'s v2 API', () => {
  it('logs a meter event stream request as one line with its events, cut down like v1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sendlog-v2-'));
    const file = join(dir, 'send.jsonl');
    const upstream = (async () => new Response('{}', { status: 200 })) as typeof fetch;
    const f = createSendLog({ file, fetch: upstream, now: NOW }) as typeof fetch & { flush: () => Promise<unknown> };
    const events = [
      { event_name: 'api', identifier: 'v2-1', timestamp: '2026-01-15T11:59:00Z', payload: { stripe_customer_id: 'cus_1', value: '7', note: 'private detail' } },
      { event_name: 'api', identifier: 'v2-2', timestamp: '2026-01-15T11:59:30Z', payload: { stripe_customer_id: 'cus_2', value: '1' } },
    ];
    await f('https://meter-events.stripe.com/v2/billing/meter_event_stream', { method: 'POST', headers: { Authorization: 'Bearer session-token-never-logged', 'Content-Type': 'application/json' }, body: JSON.stringify({ events }) });
    await f('https://api.stripe.com/v2/billing/meter_event_session', { method: 'POST', headers: { Authorization: 'Bearer sk_live_never_logged' } }); // not usage
    await f.flush();
    const text = readFileSync(file, 'utf8');
    expect(text.trim().split('\n')).toHaveLength(1);
    expect(text).not.toMatch(/private detail|never-logged|never_logged/);
    expect(JSON.parse(text)).toMatchObject({ provider: 'stripe', api: 'v2', outcome: 'accepted', status: 200, body: { events: [{ identifier: 'v2-1', payload: { stripe_customer_id: 'cus_1', value: '7' } }, { identifier: 'v2-2' }] } });
    expect(parseRecording(text, 'send.jsonl').map((e) => [e.id, e.customer, e.quantity, e.timestamp])).toEqual([['v2-1', 'cus_1', '7', '2026-01-15T11:59:00Z'], ['v2-2', 'cus_2', '1', '2026-01-15T11:59:30Z']]);
  });
});
