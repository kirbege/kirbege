/**
 * The app writes its own ledger (createUsageLedger) and send log (createSendLog); `assure` reads both by month with
 * no export. A crash between the two writes is the case it exists for: recorded, never sent.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSendLog, createUsageLedger } from '../../recorder/src/index.js';
import { main } from '../src/cli.js';

describe('createUsageLedger', () => {
  it('writes exact quantities by event month, refuses bad records, and assure finds the event a crash never sent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-usage-ledger-'));
    const ledger = createUsageLedger({ file: join(dir, 'logs/ledger-{month}.jsonl') });
    const stripeFetch = (async () => new Response('{"object":"billing.meter_event"}', { status: 200 })) as typeof fetch;
    const sendLog = createSendLog({ file: join(dir, 'logs/usage-{month}.jsonl'), fetch: stripeFetch, now: () => new Date('2026-02-03T10:00:01Z') });
    const send = (id: string, customer: string, value: string, t: string) => sendLog('https://api.stripe.com/v1/billing/meter_events', {
      method: 'POST', body: new URLSearchParams({ event_name: 'api_requests', identifier: id, timestamp: String(Date.parse(t) / 1000), 'payload[stripe_customer_id]': customer, 'payload[value]': value }).toString(),
    });
    await ledger.record({ id: 'evt_1', customer: 'acme', quantity: 600, timestamp: '2026-02-03T10:00:00Z' });
    await send('evt_1', 'acme', '600', '2026-02-03T10:00:00Z');
    // Recorded, then the process died before sending.
    await ledger.record({ id: 'evt_2', customer: 'acme', quantity: '0.1', timestamp: '2026-02-02T10:00:00Z' });
    await ledger.record({ id: 'evt_jan', customer: 'acme', quantity: 5n, timestamp: '2026-01-31T23:59:59Z', fields: { model: 'large' } });
    await (sendLog as unknown as { flush: () => Promise<unknown> }).flush();
    expect(() => ledger.record({ id: '', customer: 'acme', quantity: 1 })).toThrow('id is required');
    expect(() => ledger.record({ id: 'x', customer: 'acme', quantity: Number.NaN })).toThrow('not a decimal number');
    expect(() => ledger.record({ id: 'x', customer: 'acme', quantity: '1e3' })).toThrow('not a decimal number');
    expect(readFileSync(join(dir, 'logs/ledger-2026-02.jsonl'), 'utf8')).toBe('{"id":"evt_1","customer":"acme","quantity":"600","timestamp":"2026-02-03T10:00:00.000Z"}\n{"id":"evt_2","customer":"acme","quantity":"0.1","timestamp":"2026-02-02T10:00:00.000Z"}\n');
    expect(readFileSync(join(dir, 'logs/ledger-2026-01.jsonl'), 'utf8')).toBe('{"model":"large","id":"evt_jan","customer":"acme","quantity":"5","timestamp":"2026-01-31T23:59:59.000Z"}\n');

    writeFileSync(join(dir, 'provider-usage.csv'), 'customer,quantity\nacme,600\n');
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: stripe }
plans:
  growth: { currency: usd, usage: { type: per_unit, unitPrice: "10" } }
assure: { ledger: "logs/ledger-{month}.jsonl", recording: "logs/usage-{month}.jsonl", usage: { file: provider-usage.csv }, period: 2026-02, failOn: never }
`);
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: (_: string) => {}, color: false, now: () => new Date('2026-03-05T00:00:00Z') };
    let err = ''; io.stderr = (s: string) => { err += s; };
    const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json'], io);
    expect(err).toBe('');
    expect(code).toBe(0);
    const report = JSON.parse(out) as { discrepancies: { confidence: string; cause: string; impact: { amountMinor: number } }[] };
    expect(report.discrepancies).toEqual([expect.objectContaining({ confidence: 'potential', notKnown: ['subscribed', 'discount', 'credit'], cause: 'never_sent', impact: expect.objectContaining({ amountMinor: 100 }) })]);
  });
});
