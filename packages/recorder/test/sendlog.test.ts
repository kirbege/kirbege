import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRecording } from '../../core/src/index.js';
import { createSendLog } from '../src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'sendlog-'));
const at = new Date('2026-01-15T12:00:00Z');

/** A provider that answers with the given statuses in turn, or throws for null. */
function provider(statuses: (number | null)[]) {
  const seen: { url: string; headers: unknown }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), headers: init?.headers });
    const s = statuses.shift();
    if (s === null || s === undefined) throw new Error('socket hang up');
    return new Response('{}', { status: s });
  }) as typeof fetch;
  return { f, seen };
}

const stripeBody = (id: string, customer: string, value: string) => new URLSearchParams({
  event_name: 'api_requests', identifier: id, timestamp: '1768478400',
  'payload[stripe_customer_id]': customer, 'payload[value]': value, 'payload[internal_note]': 'secret customer detail',
}).toString();

describe('production send log', () => {
  it('passes requests through untouched and logs only what reconciliation needs', async () => {
    const up = provider([200, 400, 503, null, 200]);
    const file = join(dir, 'stripe-{date}.jsonl');
    const f = createSendLog({ file, fetch: up.f, now: () => at }) as typeof fetch & { flush: () => Promise<unknown> };
    const headers = { Authorization: 'Bearer sk_live_never_logged', 'Content-Type': 'application/x-www-form-urlencoded' };
    const send = (body: string) => f('https://api.stripe.com/v1/billing/meter_events', { method: 'POST', headers, body });
    expect((await send(stripeBody('e1', 'cus_a', '5'))).status).toBe(200);
    expect((await send(stripeBody('e1', 'cus_a', '5'))).status).toBe(400); // duplicate: refused
    expect((await send(stripeBody('e2', 'cus_a', '7'))).status).toBe(503);
    await expect(send(stripeBody('e3', 'cus_b', '1'))).rejects.toThrow('socket hang up'); // the error still reaches the app
    await f('https://api.stripe.com/v1/customers', { method: 'POST', headers, body: 'email=x@y.z' }); // not usage: not logged
    await f.flush();
    expect(up.seen).toHaveLength(5);
    expect((up.seen[0]!.headers as Record<string, string>).Authorization).toBe('Bearer sk_live_never_logged');

    const text = readFileSync(join(dir, 'stripe-2026-01-15.jsonl'), 'utf8');
    expect(text).not.toContain('sk_live');
    expect(text).not.toContain('secret customer detail');
    expect(text).not.toContain('x@y.z');
    const lines = text.trim().split('\n').map((l) => JSON.parse(l) as { outcome: string; body: { identifier: string; payload: Record<string, string> } });
    expect(lines.map((l) => [l.body.identifier, l.outcome])).toEqual([['e1', 'accepted'], ['e1', 'rejected'], ['e2', 'failed'], ['e3', 'unknown']]);
    expect(lines[0]!.body.payload).toEqual({ stripe_customer_id: 'cus_a', value: '5' });

    // Read as what was sent and taken: a request that was refused, failed or got no answer is not among it.
    expect(parseRecording(text, 'log').map((e) => e.id)).toEqual(['e1']);
    // assure and check keep those, each with what the log says of it. No answer ("unknown") is a failed send with no status.
    expect(parseRecording(text, 'log', { keepRefused: true }).map((e) => [e.id, e.refused?.outcome ?? 'sent', e.refused?.status ?? null]))
      .toEqual([['e1', 'sent', null], ['e1', 'rejected', 400], ['e2', 'failed', 503], ['e3', 'failed', null]]);
  });

  it('keeps only the Metronome properties it is told to', async () => {
    const up = provider([200]);
    const file = join(dir, 'metronome.jsonl');
    const f = createSendLog({ file, fetch: up.f, now: () => at, metronomeProperties: ['tokens', 'model'] }) as typeof fetch & { flush: () => Promise<unknown> };
    await f('https://api.metronome.com/v1/ingest', { method: 'POST', body: JSON.stringify([{ transaction_id: 't1', customer_id: 'c', event_type: 'tokens', timestamp: '2026-01-15T12:00:00Z', properties: { tokens: '120', model: 'large', prompt: 'private user text' } }]) });
    await f.flush();
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('private user text');
    expect(parseRecording(text, 'log', { quantityProperty: 'tokens' })).toEqual([expect.objectContaining({ id: 't1', customer: 'c', quantity: '120' })]);
  });

  it('never breaks a request when the log cannot be written', async () => {
    const up = provider([200, 200]);
    const errors: string[] = [];
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'a-file'), ''); // a file where a folder should be: every write fails
    const f = createSendLog({ file: join(dir, 'a-file', 'x.jsonl'), fetch: up.f, onError: (e) => errors.push(e.message) }) as typeof fetch & { flush: () => Promise<unknown> };
    expect((await f('https://api.stripe.com/v1/billing/meter_events', { method: 'POST', body: stripeBody('e', 'c', '1') })).status).toBe(200);
    expect((await f('https://api.stripe.com/v1/billing/meter_events', { method: 'POST', body: stripeBody('e', 'c', '1') })).status).toBe(200);
    await f.flush();
    expect(errors).toHaveLength(1); // told once
  });
});
