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

const sent = (id: string, value: string, at: string) => JSON.stringify({ provider: 'stripe', sentAt: at, body: { event_name: 'api_requests', identifier: id, timestamp: String(Date.parse(at) / 1000), payload: { stripe_customer_id: 'acme', value } } });

describe('assure --stripe-meter-errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-meter-errors-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\nevt_1,acme,600,2026-02-03T10:00:00Z\nevt_2,acme,500,2026-02-04T10:00:00Z\n');
  writeFileSync(join(dir, 'recording.jsonl'), `${sent('evt_1', '600', '2026-02-03T10:00:00Z')}\n${sent('evt_2', '500', '2026-02-04T10:00:00Z')}\n`);
  writeFileSync(join(dir, 'errors.json'), JSON.stringify({
    type: 'v1.billing.meter.error_report_triggered',
    related_object: { id: 'mtr_1', type: 'billing.meter' },
    data: {
      reason: { error_count: 3, error_types: [{ code: 'meter_event_customer_not_found', error_count: 3, sample_errors: [{ error_message: 'No such customer: acme', request: { identifier: 'evt_2' } }] }] },
      validation_start: '2026-02-04T10:00:00Z', validation_end: '2026-02-04T10:00:10Z',
    },
  }));
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: stripe }
plans:
  growth: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
assure: { ledger: ledger.csv, period: 2026-02, recording: recording.jsonl, failOn: confirmed }
`);
  const cfg = join(dir, 'kirbege.yml');

  it('without the report, Kirbege predicts both events counted', async () => {
    const r = await cli(['assure', '-c', cfg], '2026-03-05T00:00:00Z');
    expect(r.code).toBe(0);
    expect(r.out).toContain('No discrepancies found.');
    expect(r.out).toContain('Chain coverage: 2 of 4 links checked, 1 in part');
  });

  it('with it, the rejected event is a finding with Stripe\'s reason, and the report says what samples miss', async () => {
    const r = await cli(['assure', '-c', cfg, '--stripe-meter-errors', join(dir, 'errors.json'), '--json'], '2026-03-05T00:00:00Z');
    expect(r.code).toBe(0); // failOn: confirmed, and no invoice was read
    const report = JSON.parse(r.out) as { discrepancies: { confidence: string; cause: string; impact: { amountMinor: number } }[]; compared: string[]; warnings: string[]; coverage: { checked: number } };
    expect(report.discrepancies).toHaveLength(1);
    expect(report.discrepancies[0]).toMatchObject({ confidence: 'potential', notKnown: ['subscribed', 'discount', 'credit'], cause: 'dropped:rejected:stripe:meter_event_customer_not_found', impact: { amountMinor: 5000 } });
    expect(report.compared).toContain("Stripe's meter error reports (3 invalid events, 1 matched to what you sent)");
    expect(report.warnings.join('\n')).toContain('1 of 3 invalid events have an identifier Kirbege can match');
    expect(report.coverage.checked).toBe(2); // the send log, and Stripe's close
  });

  it('can come from the config, and a bad file is a config error', async () => {
    writeFileSync(join(dir, 'cfg2.yml'), `version: 1
meter: { eventName: api_requests, profile: stripe }
plans:
  growth: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
assure: { ledger: ledger.csv, period: 2026-02, recording: recording.jsonl, stripeMeterErrors: errors.json, failOn: never }
`);
    expect((await cli(['assure', '-c', join(dir, 'cfg2.yml')], '2026-03-05T00:00:00Z')).out).toContain('rejected by Stripe: the customer does not exist in Stripe');
    writeFileSync(join(dir, 'bad.csv'), 'identifier,nothing\nevt_2,x\n');
    const bad = await cli(['assure', '-c', cfg, '--stripe-meter-errors', join(dir, 'bad.csv')], '2026-03-05T00:00:00Z');
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('no error code column');
  });
});

describe('assure --stripe-meter-errors stripe (read from the API)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-meter-errors-api-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\nevt_1,acme,600,2026-02-03T10:00:00Z\nevt_2,acme,500,2026-02-04T10:00:00Z\n');
  writeFileSync(join(dir, 'recording.jsonl'), `${sent('evt_1', '600', '2026-02-03T10:00:00Z')}\n${sent('evt_2', '500', '2026-02-04T10:00:00Z')}\n`);
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: stripe }
plans:
  growth: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
assure: { ledger: ledger.csv, period: 2026-02, recording: recording.jsonl, stripeMeterErrors: stripe, meter: mtr_1, failOn: never }
`);
  const full = {
    id: 'evt_err_1', object: 'v2.core.event', type: 'v1.billing.meter.error_report_triggered', livemode: false, created: '2026-02-04T10:02:00Z',
    related_object: { id: 'mtr_1', type: 'billing.meter' },
    data: {
      reason: { error_count: 1, error_types: [{ code: 'meter_event_customer_not_found', error_count: 1, sample_errors: [{ error_message: 'No such customer: acme', request: { identifier: 'evt_2' } }] }] },
      validation_start: '2026-02-04T10:00:00Z', validation_end: '2026-02-04T10:00:10Z',
    },
  };
  const calls: { method: string; url: string; version?: string }[] = [];
  const fetch = async (url: string, init: { method: string; headers: Record<string, string> }) => {
    calls.push({ method: init.method, url, version: init.headers['Stripe-Version'] });
    const u = new URL(url);
    const body = u.pathname === '/v2/core/events' && !u.searchParams.has('page')
      ? { data: [{ id: 'evt_other', type: 'v1.billing.meter.created' }, { id: 'evt_old', type: 'v1.billing.meter.error_report_triggered', created: '2026-01-10T00:00:00Z' }], next_page_url: '/v2/core/events?object_id=mtr_1&page=p2' }
      : u.pathname === '/v2/core/events' ? { data: [{ id: 'evt_err_1', type: 'v1.billing.meter.error_report_triggered', created: '2026-02-04T10:02:00Z' }], next_page_url: null }
        : u.pathname === '/v2/core/events/evt_err_1' ? full : { error: { message: 'not found' } };
    return { status: 'error' in body ? 404 : 200, text: async () => JSON.stringify(body) };
  };

  it('lists the meter\'s events, fetches each error report in full, and finds the rejected event: GET only', async () => {
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: () => {}, color: false, now: () => new Date('2026-03-05T00:00:00Z'), env: { STRIPE_SECRET_KEY: 'rk_test_abc123' }, fetch };
    const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json'], io);
    expect(code).toBe(0);
    const report = JSON.parse(out) as { discrepancies: { confidence: string; cause: string }[]; compared: string[] };
    expect(report.discrepancies).toEqual([expect.objectContaining({ confidence: 'potential', notKnown: ['subscribed', 'discount', 'credit'], cause: 'dropped:rejected:stripe:meter_event_customer_not_found' })]);
    expect(report.compared.join('\n')).toContain("Stripe's meter error reports (1 invalid event, 1 matched to what you sent)");
    expect(calls.every((c) => c.method === 'GET' && c.version === '2025-09-30.clover')).toBe(true);
    // Two pages listed, one report fetched; the older one (before the period) and other event types are skipped.
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/v2/core/events', '/v2/core/events', '/v2/core/events/evt_err_1']);
  });
});
