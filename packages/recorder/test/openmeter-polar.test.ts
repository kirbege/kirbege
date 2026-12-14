import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRecording } from '../../core/src/index.js';
import { createSendLog, startRecordingServer } from '../src/index.js';

// Replies as each provider's source gives them: openmeterio/openmeter @ b39e088, polarsource/polar @ 4dcc4ee.
describe('recording OpenMeter and Polar', () => {
  const T = '2026-01-15T12:00:00Z';
  const at = () => new Date(T);
  const post = (url: string, path: string, body: unknown, type = 'application/json') =>
    fetch(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify(body) });

  it('answers OpenMeter with 204 and tells it from Lago on the shared path', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'omp-')), 'rec.jsonl');
    const server = await startRecordingServer({ file, now: at });
    try {
      const ce = (id: string) => ({ specversion: '1.0', id, source: 'api', type: 'tokens', subject: 'acme', time: T, data: { tokens: 5 } });
      const one = await post(server.url, '/api/v1/events', ce('e1'), 'application/cloudevents+json');
      expect(one.status).toBe(204);
      expect(await one.text()).toBe('');
      // A resend is accepted the same way: OpenMeter drops duplicates silently, after answering.
      expect((await post(server.url, '/api/v1/events', [ce('e1'), ce('e2')], 'application/cloudevents-batch+json')).status).toBe(204);
      expect((await post(server.url, '/api/v1/events', { event: { transaction_id: 'l1', external_subscription_id: 's', code: 'tokens' } })).status).toBe(200);
      const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { provider: string });
      expect(lines.map((l) => l.provider)).toEqual(['openmeter', 'openmeter', 'lago']);
    } finally {
      await server.close();
    }
  });

  it('answers Polar like Polar: duplicates counted and skipped, a future timestamp refuses the request', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'omp-')), 'rec.jsonl');
    const server = await startRecordingServer({ file, now: at });
    try {
      const ev = (id: string | null, timestamp = T) => ({ name: 'tokens', external_customer_id: 'acme', ...(id ? { external_id: id } : {}), timestamp, metadata: { tokens: 5 } });
      const first = await post(server.url, '/v1/events/ingest', { events: [ev('x1'), ev(null), ev(null)] });
      expect(await first.json()).toEqual({ inserted: 3, duplicates: 0 });
      expect(await (await post(server.url, '/v1/events/ingest', { events: [ev('x1'), ev('x2')] })).json()).toEqual({ inserted: 1, duplicates: 1 });
      const ahead = await post(server.url, '/v1/events/ingest', { events: [ev('x3'), ev('x4', '2026-01-15T12:00:10Z')] });
      expect(ahead.status).toBe(422);
      expect(await ahead.json()).toMatchObject({ detail: [{ loc: ['body', 'events', 1, 'timestamp'], msg: 'Value error, Timestamp must be in the past.' }] });
      // Refused whole, so x3 was not taken: sending it again inserts it.
      expect(await (await post(server.url, '/v1/events/ingest', { events: [ev('x3')] })).json()).toEqual({ inserted: 1, duplicates: 0 });
      expect(parseRecording(readFileSync(file, 'utf8'), 'rec').map((e) => e.customer)).toContain('acme');
    } finally {
      await server.close();
    }
  });

  it('logs production sends to both, with only the fields reconciliation needs', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'omp-')), 'send.jsonl');
    const upstream = (async () => new Response(null, { status: 204 })) as typeof fetch;
    const f = createSendLog({ file, fetch: upstream, now: at, metronomeProperties: ['tokens'] }) as typeof fetch & { flush: () => Promise<unknown> };
    await f('https://openmeter.cloud/api/v1/events', { method: 'POST', body: JSON.stringify({ specversion: '1.0', id: 'e1', source: 'api', type: 'tokens', subject: 'acme', time: T, data: { tokens: 5, prompt: 'private text' } }) });
    await f('https://api.polar.sh/v1/events/ingest', { method: 'POST', body: JSON.stringify({ events: [{ name: 'tokens', external_customer_id: 'acme', external_id: 'x1', metadata: { tokens: 7, email: 'a@b.c' } }] }) });
    await f.flush();
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('private text');
    expect(text).not.toContain('a@b.c');
    const lines = text.trim().split('\n').map((l) => JSON.parse(l) as { provider: string; outcome: string });
    expect(lines.map((l) => [l.provider, l.outcome])).toEqual([['openmeter', 'accepted'], ['polar', 'accepted']]);
    const events = parseRecording(text, 'send', { quantityProperty: 'tokens' });
    expect(events.map((e) => [e.id, e.customer, e.quantity])).toEqual([['e1', 'acme', '5'], ['x1', 'acme', '7']]);
  });
});
