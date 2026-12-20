/** Synthetic failures: timeouts, rate limits, outage windows and named presets, in-process and over HTTP. */
import { request } from 'node:http';
import { connect } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRecorder, FAULT_PRESETS, FAULT_PRESET_NAMES, resolveFaults, startRecordingServer } from '../src/index.js';

/** The requests below carry fixed timestamps (January 2026): the provider's clock is set beside them, or they would be refused as too old. */
const NOW = () => new Date('2026-01-15T12:00:00Z');

const tmp = () => join(mkdtempSync(join(tmpdir(), 'kirbege-faults-')), 'usage.jsonl');
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { body: { identifier: string } });
const event = (id: string) => new URLSearchParams({ event_name: 'api', identifier: id, timestamp: '1768478400', 'payload[stripe_customer_id]': 'cus_1', 'payload[value]': '1' });
const URL_ = 'https://api.stripe.com/v1/billing/meter_events';
const post = (f: typeof fetch, id: string, init: RequestInit = {}) => f(URL_, { method: 'POST', body: event(id), ...init });

describe('in-process faults', () => {
  it('a timeout never reaches the provider: rejects when the caller\'s signal fires, or at once without one', async () => {
    const file = tmp();
    const r = createRecorder({ now: NOW, file, timeoutRequests: [1, 2] });
    await expect(post(r.fetch, 'a', { signal: AbortSignal.timeout(20) })).rejects.toMatchObject({ name: 'TimeoutError' });
    await expect(post(r.fetch, 'b')).rejects.toMatchObject({ name: 'TimeoutError', message: expect.stringContaining('never reached the provider') });
    expect((await post(r.fetch, 'c')).status).toBe(200);
    expect(lines(file).map((l) => l.body.identifier)).toEqual(['c']);
  });

  it('a rate-limited request gets 429 with Retry-After and is not recorded', async () => {
    const file = tmp();
    const r = createRecorder({ now: NOW, file, rateLimitRequests: [1] });
    const res = await post(r.fetch, 'a');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('1');
    expect((await post(r.fetch, 'a')).status).toBe(200);
    expect(lines(file)).toHaveLength(1);
  });

  it('an outage window refuses everything inside it, by the recorder\'s clock', async () => {
    const file = tmp();
    let t = Date.parse('2026-01-31T20:59:59Z');
    const r = createRecorder({ file, now: () => new Date(t), outages: [{ from: '2026-01-31T21:00:00Z', to: '2026-02-01T00:00:00Z' }] });
    expect((await post(r.fetch, 'before')).status).toBe(200);
    t = Date.parse('2026-01-31T21:00:00Z');
    expect((await post(r.fetch, 'during')).status).toBe(503);
    t = Date.parse('2026-01-31T23:59:59Z');
    expect((await post(r.fetch, 'still')).status).toBe(503);
    t = Date.parse('2026-02-01T00:00:00Z');
    expect((await post(r.fetch, 'after')).status).toBe(200);
    expect(lines(file).map((l) => l.body.identifier)).toEqual(['before', 'after']);
  });

  it('an unanswered window: the provider accepts and records everything in it, and no answer arrives, retries included', async () => {
    const file = tmp();
    let t = Date.parse('2026-01-15T11:59:59Z');
    const r = createRecorder({ file, now: () => new Date(t), unanswered: [{ from: '2026-01-15T12:00:00Z', to: '2026-01-15T13:00:00Z' }] });
    const keyed = (id: string, key: string) => post(r.fetch, id, { headers: { 'idempotency-key': key } });
    expect((await keyed('before', 'k0')).status).toBe(200);
    t = Date.parse('2026-01-15T12:00:00Z');
    await expect(keyed('during', 'k1')).rejects.toThrow(/simulated lost response/);
    // The SDK's retry with the same Idempotency-Key is replayed by the provider, and that answer is lost too.
    await expect(keyed('during', 'k1')).rejects.toThrow(/simulated lost response/);
    // A second send of the same identifier under a new key is refused by the provider: the refusal is lost as well.
    await expect(keyed('during', 'k2')).rejects.toThrow(/simulated lost response/);
    t = Date.parse('2026-01-15T13:00:00Z');
    // Afterwards the application hears the provider again: it already holds the event.
    const again = await keyed('during', 'k3');
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: { message: string } }).error.message).toContain('An event already exists with identifier during');
    expect(r.journal().map((j) => j.outcome)).toEqual(['recorded', 'lost', 'lost', 'lost', 'refused']);
    expect(lines(file).map((l) => l.body.identifier)).toEqual(['before', 'during', 'during', 'during']);
    expect(() => resolveFaults({ unanswered: [{ from: '2026-01-15T13:00:00Z', to: '2026-01-15T12:00:00Z' }] })).toThrow(/unanswered window needs/);
  });

  it('keepFailed writes what a fault kept from the provider to the file, marked failed and never counted', async () => {
    const file = tmp();
    let t = Date.parse('2026-01-15T12:00:00Z');
    const r = createRecorder({ file, now: () => new Date(t), keepFailed: true, failRequests: [1], rateLimitRequests: [2], outages: [{ from: '2026-01-15T13:00:00Z', to: '2026-01-15T14:00:00Z' }] });
    expect((await post(r.fetch, 'a')).status).toBe(503);
    expect((await post(r.fetch, 'a')).status).toBe(429);
    expect((await post(r.fetch, 'a')).status).toBe(200);
    t = Date.parse('2026-01-15T13:30:00Z');
    expect((await post(r.fetch, 'b')).status).toBe(503);
    const written = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { by?: string; outcome?: string; fault?: string; status?: number; sentAt: string; body: { identifier: string } });
    // Every line, failed or not, says the recorder wrote it: in a test its count is the provider's.
    expect(written.every((l) => l.by === 'kirbege record')).toBe(true);
    expect(written.map((l) => [l.body.identifier, l.outcome ?? 'recorded', l.fault ?? '', l.status])).toEqual([
      ['a', 'failed', 'failed', 503], ['a', 'failed', 'rate_limited', 429], ['a', 'recorded', '', 200], ['b', 'failed', 'outage', 503],
    ]);
    expect(written[3]!.sentAt).toBe('2026-01-15T13:30:00.000Z');
    expect(r.recorded).toBe(1);
  });

  it('keepFaultsOnReset: a reset adds to the faults the recorder was started with, where it would replace them', async () => {
    const t = Date.parse('2026-01-15T12:30:00Z');
    const outages = [{ from: '2026-01-15T12:00:00Z', to: '2026-01-15T13:00:00Z' }];
    const plain = createRecorder({ file: tmp(), now: () => new Date(t), outages });
    plain.reset();
    expect((await post(plain.fetch, 'a')).status).toBe(200);
    const kept = createRecorder({ file: tmp(), now: () => new Date(t), outages, keepFaultsOnReset: true });
    kept.reset({ failRequests: [2] });
    expect((await post(kept.fetch, 'a')).status).toBe(503);
    expect(kept.journal().map((j) => j.outcome)).toEqual(['outage']);
    kept.reset({}, 'named');
    expect((await post(kept.fetch, 'b', { headers: { 'x-kirbege-session': 'named' } })).status).toBe(503);
  });

  it('noSdkRetryInOutage: an outage answers with Stripe-Should-Retry: false, and nothing else does', async () => {
    let t = Date.parse('2026-01-15T12:30:00Z');
    const outages = [{ from: '2026-01-15T12:00:00Z', to: '2026-01-15T13:00:00Z' }, { from: '2026-01-15T14:00:00Z', to: '2026-01-15T15:00:00Z', status: 429 }];
    const plain = createRecorder({ file: tmp(), now: () => new Date(t), outages });
    expect((await post(plain.fetch, 'a')).headers.get('stripe-should-retry')).toBeNull();
    const fast = createRecorder({ file: tmp(), now: () => new Date(t), outages, noSdkRetryInOutage: true, failRequests: [4] });
    const down = await post(fast.fetch, 'a');
    expect([down.status, down.headers.get('stripe-should-retry')]).toEqual([503, 'false']);
    t = Date.parse('2026-01-15T14:30:00Z');
    const limited = await post(fast.fetch, 'a');
    expect([limited.status, limited.headers.get('stripe-should-retry')]).toEqual([429, 'false']);
    // Outside the windows the SDK's own retry is what recovers a single failure: it is left alone.
    t = Date.parse('2026-01-15T16:00:00Z');
    const ok = await post(fast.fetch, 'a');
    expect([ok.status, ok.headers.get('stripe-should-retry')]).toEqual([200, null]);
    const single = await post(fast.fetch, 'b');
    expect([single.status, single.headers.get('stripe-should-retry')]).toEqual([503, null]);
  });

  it('noSdkRetryInOutage: an unanswered window breaks a Stripe answer off part-way (stripe-node gets a whole answer it cannot read); a response lost by number is dropped outright', async () => {
    const window = [{ from: '2026-01-15T00:00:00Z', to: '2026-01-16T00:00:00Z' }];
    // What the client saw of the answer before the connection closed: nothing, or its head and one byte of body.
    const seen = (port: number, path: string, body: string, agent = 'test') => new Promise<string>((resolve) => {
      let got = '';
      const socket = connect(port, '127.0.0.1', () => socket.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nUser-Agent: ${agent}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
      socket.on('data', (d) => { got += d.toString(); });
      socket.on('close', () => resolve(got));
      socket.on('error', () => resolve(got));
    });
    const form = (id: string) => new URLSearchParams({ event_name: 'api', identifier: id, timestamp: '1768478400', 'payload[stripe_customer_id]': 'c1', 'payload[value]': '1' }).toString();
    const plain = await startRecordingServer({ file: tmp(), now: NOW, unanswered: window });
    const fast = await startRecordingServer({ file: tmp(), now: NOW, unanswered: window, noSdkRetryInOutage: true, loseResponses: [2] });
    try {
      expect(await seen(plain.port, '/v1/billing/meter_events', form('a'))).toBe('');
      const cut = await seen(fast.port, '/v1/billing/meter_events', form('a'), 'Stripe/v1 PythonBindings/11.4.0');
      expect(cut).toMatch(/^HTTP\/1\.1 200 /);
      expect(cut.toLowerCase()).toContain('stripe-should-retry: false');
      // The body never completes: a chunked answer with no final chunk.
      expect(cut.endsWith('0\r\n\r\n')).toBe(false);
      expect(await seen(fast.port, '/v1/billing/meter_events', form('b'))).toBe('');
      // stripe-node before 23 never returns from that. It gets an answer that is complete and is not JSON.
      const whole = await seen(fast.port, '/v1/billing/meter_events', form('n'), 'Stripe/v1 NodeBindings/20.4.1');
      expect(whole).toMatch(/^HTTP\/1\.1 200 /);
      expect(whole.toLowerCase()).toContain('stripe-should-retry: false');
      expect(whole.split('\r\n\r\n')[1]).toMatch(/^(\{|1\r\n\{\r\n0)$/);
      // Another provider's client is not told anything by a Stripe header: its connection is dropped as before.
      expect(await seen(fast.port, '/v1/ingest', '[]')).toBe('');
      // A client that is no Stripe SDK (fetch, curl) retries nothing by itself and gets no status line, so a job that
      // looks only at the status cannot take the request for delivered.
      expect(await seen(fast.port, '/v1/billing/meter_events', form('f'), 'node')).toBe('');
      // Either way the provider has the event.
      expect([plain.recorded, fast.recorded]).toEqual([1, 5]);
    } finally {
      await plain.close();
      await fast.close();
    }
  });

  it('presets are named fault sets; explicit faults add to them', async () => {
    expect(FAULT_PRESET_NAMES).toEqual(['lost-response', 'server-error', 'timeout', 'rate-limited', 'late-delivery', 'flaky-network']);
    expect(resolveFaults({ preset: 'lost-response', failRequests: [5] })).toMatchObject({ loseResponses: [2], failRequests: [5] });
    expect(() => resolveFaults({ preset: 'nope' as never })).toThrow(/Unknown fault preset "nope"/);
    expect(() => resolveFaults({ outages: [{ from: '2026-02-01T00:00:00Z', to: '2026-01-01T00:00:00Z' }] })).toThrow(/to after from/);

    const file = tmp();
    const r = createRecorder({ now: NOW, file, preset: 'flaky-network' });
    const outcomes: string[] = [];
    for (let i = 1; i <= 8; i++) {
      try { outcomes.push(String((await post(r.fetch, `e${i}`)).status)); } catch (e) { outcomes.push((e as Error).name); }
    }
    expect(outcomes).toEqual(['200', 'TypeError', '503', 'TimeoutError', '429', '429', '200', '200']);
    expect(lines(file).map((l) => l.body.identifier)).toEqual(['e1', 'e2', 'e7', 'e8']);
    expect(FAULT_PRESETS['flaky-network'].delayRequests[8]).toBe(7200);
  });
});

describe('over HTTP', () => {
  const call = (base: string, path: string, body: string, type: string, timeoutMs = 0) => new Promise<{ status: number; headers: Record<string, unknown> } | 'timeout'>((resolve, reject) => {
    const req = request(`${base}${path}`, { method: 'POST', headers: { 'content-type': type, 'content-length': Buffer.byteLength(body) } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    if (timeoutMs) req.setTimeout(timeoutMs, () => { req.destroy(); resolve('timeout'); });
    req.on('error', reject);
    req.end(body);
  });

  it('reset takes presets, timeouts, rate limits and outages; a timeout holds the connection open', async () => {
    const file = tmp();
    const s = await startRecordingServer({ now: NOW, file, port: 0 });
    try {
      const reset = (b: unknown) => call(s.url, '/__kirbege/reset', JSON.stringify(b), 'application/json');
      expect(await reset({ preset: 'nope' })).toMatchObject({ status: 400 });
      expect(await reset({ outages: [{ from: 'x', to: 'y' }] })).toMatchObject({ status: 400 });
      expect(await reset({ unanswered: [{ from: 'x' }] })).toMatchObject({ status: 400 });
      expect(await reset({ unanswered: [{ from: '2026-01-15T13:00:00Z', to: '2026-01-15T12:00:00Z' }] })).toMatchObject({ status: 400 });
      expect(await reset({ preset: 'rate-limited', timeoutRequests: [1] })).toMatchObject({ status: 200 });
      const form = 'application/x-www-form-urlencoded';
      expect(await call(s.url, '/v1/billing/meter_events', event('a').toString(), form, 100)).toBe('timeout');
      const limited = await call(s.url, '/v1/billing/meter_events', event('b').toString(), form);
      expect(limited).toMatchObject({ status: 429, headers: { 'retry-after': '1' } });
      expect(await call(s.url, '/v1/billing/meter_events', event('c').toString(), form)).toMatchObject({ status: 429 });
      expect(await call(s.url, '/v1/billing/meter_events', event('d').toString(), form)).toMatchObject({ status: 200 });
      expect(lines(file).map((l) => l.body.identifier)).toEqual(['d']);
    } finally {
      await s.close();
    }
  });

  it('unknownCustomers: Stripe refuses that customer with 404 and keeps nothing, so the same event is accepted once the customer exists', async () => {
    const file = tmp();
    const r = createRecorder({ file, now: NOW, unknownCustomers: ['cus_gone'] });
    const gone = (id: string) => r.fetch(URL_, { method: 'POST', body: new URLSearchParams({ event_name: 'api', identifier: id, timestamp: '1768478400', 'payload[stripe_customer_id]': 'cus_gone', 'payload[value]': '1' }) });
    const refused = await gone('g1');
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({ error: { code: 'resource_missing', message: 'No such customer: \'cus_gone\'' } });
    // Another customer is unaffected, and the refusal is in the recording with its status.
    expect((await post(r.fetch, 'ok1')).status).toBe(200);
    expect(r.journal().map((j) => [j.outcome, j.status])).toEqual([['refused', 404], ['recorded', 200]]);
    r.reset();
    expect((await gone('g1')).status).toBe(200);
  });
});

describe('Stripe\'s v2 meter event requests', () => {
  const NOW_ISO = NOW().toISOString();
  const events = [
    { event_name: 'api', identifier: 'v2-1', timestamp: '2026-01-15T11:59:00Z', payload: { stripe_customer_id: 'cus_1', value: '7' } },
    { event_name: 'api', identifier: 'v2-2', timestamp: '2026-01-15T11:59:30Z', payload: { stripe_customer_id: 'cus_unknown', value: 'abc' } },
  ];
  const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('hands out a session token, accepts a stream request whatever its events hold, and records them as one v2 line', async () => {
    const file = tmp();
    const r = createRecorder({ file, now: NOW });
    const session = await (await r.fetch('https://api.stripe.com/v2/billing/meter_event_session', { method: 'POST' })).json() as { authentication_token: string; expires_at: string };
    expect(session.authentication_token).toMatch(/^kirbege_recorder_token_/);
    expect(Date.parse(session.expires_at) - Date.parse(NOW_ISO)).toBe(15 * 60_000);
    // The token request is not a usage request: nothing is numbered or written for it.
    expect(r.requests).toBe(0);

    const res = await r.fetch('https://meter-events.stripe.com/v2/billing/meter_event_stream', json({ events }));
    expect([res.status, await res.json()]).toEqual([200, {}]);
    const line = JSON.parse(readFileSync(file, 'utf8').trim()) as { provider: string; api: string; status: number; body: { events: unknown[] } };
    expect(line).toMatchObject({ provider: 'stripe', api: 'v2', status: 200, by: 'kirbege record' });
    expect(line.body.events).toHaveLength(2);
    expect(r.journal()[0]).toMatchObject({ provider: 'stripe', outcome: 'recorded', events: 2, customers: ['cus_1', 'cus_unknown'] });
  });

  it('one v2 meter event is recorded the same way, and faults apply to v2 requests by number and by window', async () => {
    const file = tmp();
    let t = Date.parse('2026-01-15T12:00:00Z');
    const r = createRecorder({ file, now: () => new Date(t), failRequests: [2], outages: [{ from: '2026-01-15T13:00:00Z', to: '2026-01-15T14:00:00Z' }], keepFailed: true });
    const one = await r.fetch('https://api.stripe.com/v2/billing/meter_events', json(events[0]));
    expect(await one.json()).toMatchObject({ object: 'v2.billing.meter_event', identifier: 'v2-1', created: '2026-01-15T12:00:00.000Z' });
    expect((await r.fetch('https://meter-events.stripe.com/v2/billing/meter_event_stream', json({ events }))).status).toBe(503);
    t = Date.parse('2026-01-15T13:30:00Z');
    expect((await r.fetch('https://meter-events.stripe.com/v2/billing/meter_event_stream', json({ events }))).status).toBe(503);
    expect(r.journal().map((j) => j.outcome)).toEqual(['recorded', 'failed', 'outage']);
    const written = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { api?: string; outcome?: string; body: { events: unknown[] } });
    expect(written.map((l) => [l.api ?? null, l.outcome ?? null, l.body.events.length])).toEqual([['v2', null, 1], [null, 'failed', 2], [null, 'failed', 2]]);
  });

  it('refuses only what cannot be a stream request: no JSON, no events, more than a hundred', async () => {
    const r = createRecorder({ file: tmp(), now: NOW });
    const stream = (init: RequestInit) => r.fetch('https://meter-events.stripe.com/v2/billing/meter_event_stream', init);
    expect((await stream({ method: 'POST', body: 'event_name=api' })).status).toBe(400);
    expect((await stream(json({ events: [] }))).status).toBe(400);
    expect((await stream(json({ events: Array.from({ length: 101 }, () => events[0]) }))).status).toBe(400);
    expect(r.journal().map((j) => [j.outcome, j.status])).toEqual([['refused', 400], ['refused', 400], ['refused', 400]]);
  });
});
