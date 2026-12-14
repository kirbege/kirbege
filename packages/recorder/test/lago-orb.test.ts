import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { startRecordingServer } from '../src/index.js';

/** The requests below carry fixed timestamps (January 2026): the provider's clock is set beside them, or they would be refused as too old. */
const NOW = () => new Date('2026-01-15T12:00:00Z');

describe('recording Lago and Orb', () => {
  it('records each and answers in the provider\'s shape', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'lo-')), 'rec.jsonl');
    const server = await startRecordingServer({ now: NOW, file });
    try {
      const post = (path: string, body: unknown) => fetch(`${server.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const orb = await post('/v1/ingest', { events: [{ idempotency_key: 'k1', external_customer_id: 'c', event_name: 'api', timestamp: '2026-01-15T12:00:00Z', properties: {} }] });
      expect(await orb.json()).toEqual({ validation_failed: [] });
      const metronome = await post('/v1/ingest', [{ transaction_id: 't1', customer_id: 'c', event_type: 'api', timestamp: '2026-01-15T12:00:00Z' }]);
      expect(metronome.status).toBe(200);
      const lago = await post('/api/v1/events', { event: { transaction_id: 'l1', external_subscription_id: 's', code: 'api' } });
      expect(await lago.json()).toEqual({ event: { transaction_id: 'l1', external_subscription_id: 's', code: 'api' } });
      const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { provider: string });
      expect(lines.map((l) => l.provider)).toEqual(['orb', 'metronome', 'lago']);
    } finally {
      await server.close();
    }
  });

  // As a real Lago v1.57.0 answered on 2026-12-01 (docs/open-source-verification.md).
  it('answers Lago like Lago: repeats and non-unix timestamps refused with 422, batches all-or-nothing', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'lo-')), 'rec.jsonl');
    const server = await startRecordingServer({ now: NOW, file });
    try {
      const post = (path: string, body: unknown) => fetch(`${server.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const ev = (tx: string, sub = 'acme', extra = {}) => ({ transaction_id: tx, external_subscription_id: sub, code: 'tokens', properties: { total_tokens: 10 }, ...extra });
      expect((await post('/api/v1/events', { event: ev('a') })).status).toBe(200);
      const again = await post('/api/v1/events', { event: ev('a') });
      expect(again.status).toBe(422);
      expect(await again.json()).toMatchObject({ code: 'validation_errors', error_details: { transaction_id: ['value_already_exist'] } });
      expect((await post('/api/v1/events', { event: ev('a', 'bolt') })).status).toBe(200); // another subscription
      const iso = await post('/api/v1/events', { event: ev('b', 'acme', { timestamp: '2026-12-01T10:00:00Z' }) });
      expect(await iso.json()).toMatchObject({ error_details: { timestamp: ['invalid_format'] } });
      expect((await post('/api/v1/events', { event: ev('c', 'acme', { timestamp: 1764583200 }) })).status).toBe(200);
      // One repeat refuses the batch, so its new event is not taken either: sending it again later succeeds.
      const batch = await post('/api/v1/events/batch', { events: [ev('d'), ev('a')] });
      expect(batch.status).toBe(422);
      expect(await batch.json()).toMatchObject({ error_details: { 1: { transaction_id: ['value_already_exist'] } } });
      expect((await post('/api/v1/events', { event: ev('d') })).status).toBe(200);
      // Everything is recorded as sent, refused or not: the model decides what Lago kept.
      expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(7);
    } finally {
      await server.close();
    }
  });
});
