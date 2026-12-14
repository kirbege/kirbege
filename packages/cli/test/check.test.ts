import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const dir = () => mkdtempSync(join(tmpdir(), 'kirbege-check-cli-'));
function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), color: false } };
}
const node = (code: string) => ['--', process.execPath, '-e', code];

/** An application that sends 361 units, does not save that it did, and half an hour later sends 720 under the same identifier. */
const APP = `
const send = (id, value, extra = {}) => fetch(process.env.KIRBEGE_RECORDER_URL + '/v1/billing/meter_events', { method: 'POST',
  body: new URLSearchParams({ event_name: 'traces', identifier: id, 'payload[stripe_customer_id]': 'cus_a', 'payload[value]': String(value), ...extra }) });
(async () => {
  await send('org:44472', 361);
  const again = await send('org:44472', 720);
  if (again.status !== 400) process.exit(9);
  await send('org:45192', 357);
  await send('gone', 5);          // request 4: the fault below answers 503, and the application drops it
})();`;

describe('kirbege check', () => {
  it('reads what `record --keep-failed` wrote: the growth that was refused and the send that was dropped, exit 1', async () => {
    const d = dir();
    const file = join(d, 'usage.jsonl');
    expect(await main(['record', '-o', file, '--port', '0', '--keep-failed', '--fail-requests', '4', ...node(APP)], io().io)).toBe(0);
    const t = io();
    expect(await main(['check', file, '-o', join(d, 'check.json')], t.io)).toBe(1);
    const text = t.out.join('');
    expect(text).toContain('Send log check · usage.jsonl · stripe');
    expect(text).toContain('4 requests, 4 events (2 accepted), 1 customer');
    expect(text).toContain('✗ 1 send repeated an identifier Stripe already held, carrying more units than the first: 359 units were not counted');
    expect(text).toContain('✗ 1 event failed or was refused and never reached Stripe afterwards: 5 units');
    expect(text).toContain('! 2 of 2 events were sent with no time of their own');
    const saved = JSON.parse(readFileSync(join(d, 'check.json'), 'utf8')) as { findings: { check: string; level: string }[] };
    expect(saved.findings.map((f) => f.check)).toEqual(['resend_grew', 'never_resent', 'no_timestamp']);

    const never = io();
    expect(await main(['check', file, '--fail-on', 'never', '--json'], never.io)).toBe(0);
    expect((JSON.parse(never.out.join('')) as { requests: number }).requests).toBe(4);
  });

  it('--fail-on risk fails on a risk alone; the default does not', async () => {
    const d = dir();
    const file = join(d, 'log.jsonl');
    writeFileSync(file, `${JSON.stringify({ provider: 'stripe', sentAt: '2026-01-10T12:00:00Z', status: 200, body: { event_name: 'api', timestamp: '1768046400', payload: { stripe_customer_id: 'cus_a', value: '2' } } })}\n`);
    expect(await main(['check', file], io().io)).toBe(0);
    expect(await main(['check', file, '--fail-on', 'risk'], io().io)).toBe(1);
  });

  it('takes the meter\'s settings and payload keys from the config, and period ends from the flags', async () => {
    const d = dir();
    const config = join(d, 'billing.yml');
    writeFileSync(config, 'version: 1\nmeter: { eventName: usage, profile: stripe, eventTimeWindow: day }\nplans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" } } }\nassure: { customerKey: customer_id, valueKey: units }\n');
    const line = (sentAt: string, ts: string, units: number) => JSON.stringify({ provider: 'stripe', sentAt, status: 200, body: { event_name: 'usage', timestamp: String(Date.parse(ts) / 1000), payload: { customer_id: 'cus_a', units: String(units) } } });
    const file = join(d, 'log.jsonl');
    writeFileSync(file, [line('2026-01-11T00:00:00Z', '2026-01-10T00:00:00Z', 700), line('2026-01-11T12:00:00Z', '2026-01-10T12:00:00Z', 700), line('2026-01-11T18:00:00Z', '2026-01-10T18:00:00Z', 30)].join('\n'));
    const t = io();
    expect(await main(['check', file, '-c', config, '--period-end', '2026-01-11T06:00:00Z', '--fail-on', 'never'], t.io)).toBe(0);
    const text = t.out.join('');
    expect(text).toContain('2 events were replaced by a later event with another value in the same day (1400 units in all)');
    // The day was counted before the period's invoice closed: its later reports replace it, and are not late usage.
    expect(text).not.toContain('reached Stripe more than 1 h after it ended');
    expect(text).not.toContain('calendar months');
    const plain = io();
    expect(await main(['check', file, '--customer-key', 'customer_id', '--value-key', 'units', '--period-end', '2026-01-11T06:00:00Z', '--fail-on', 'never'], plain.io)).toBe(0);
    expect(plain.out.join('')).toContain('2 events dated in a billing period reached Stripe more than 1 h after it ended');
  });

  it('bad arguments exit 2', async () => {
    const t = io();
    expect(await main(['check', join(dir(), 'nope.jsonl')], t.io)).toBe(2);
    expect(t.err.join('')).toContain('not found. Write one with `kirbege record -o');
    const file = join(dir(), 'log.jsonl');
    writeFileSync(file, 'not json\n');
    expect(await main(['check', file], io().io)).toBe(2);
    writeFileSync(file, '');
    expect(await main(['check', file, '--fail-on', 'sometimes'], io().io)).toBe(2);
    expect(await main(['check', file, '--period-end', 'friday'], io().io)).toBe(2);
  });
});
