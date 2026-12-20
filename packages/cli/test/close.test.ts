import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

async function cli(args: string[], now: string) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date(now) };
  return { code: await main(args, io), out, err };
}

describe('assure --period closing', () => {
  it('in the hour after February ends, checks February and says what to send before Stripe closes the invoice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-close-'));
    writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\nevt_1,acme,600,2026-02-03T10:00:00Z\nevt_2,acme,500,2026-02-04T10:00:00Z\n');
    writeFileSync(join(dir, 'recording.jsonl'), `${JSON.stringify({ provider: 'stripe', sentAt: '2026-02-03T10:00:03Z', body: { event_name: 'api_requests', identifier: 'evt_1', timestamp: String(Date.parse('2026-02-03T10:00:00Z') / 1000), payload: { stripe_customer_id: 'acme', value: '600' } } })}\n`);
    writeFileSync(join(dir, 'provider-usage.csv'), 'customer,quantity\nacme,600\n');
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: stripe }
plans:
  growth: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
assure: { ledger: ledger.csv, period: closing, recording: recording.jsonl, usage: { file: provider-usage.csv } }
`);
    const r = await cli(['assure', '-c', join(dir, 'kirbege.yml')], '2026-03-01T00:15:00Z');
    expect(r.code).toBe(1);
    expect(r.out).toContain('Revenue assurance · 2026-02-01 to 2026-03-01');
    expect(r.out).toContain("Stripe closes this period's invoice at 2026-03-01 01:00 UTC, in 45m (grace 1h; the period has ended).");
    expect(r.out).toContain('2026-03-01 01:00 UTC · acme · send the usage (50.00 USD not billed, potential)');
    expect(r.out).toContain('Delivery to Stripe: 1 event · median 3s');
    const json = JSON.parse((await cli(['assure', '-c', join(dir, 'kirbege.yml'), '--json'], '2026-03-01T00:15:00Z')).out) as { close: { state: string; fixable: unknown[] } };
    expect(json.close.state).toBe('grace');
    expect(json.close.fixable).toHaveLength(1);
    // From 01:00, "closing" is March.
    expect((await cli(['assure', '-c', join(dir, 'kirbege.yml')], '2026-03-01T01:00:00Z')).out).toContain('2026-03-01 to 2026-04-01');
  });
});
