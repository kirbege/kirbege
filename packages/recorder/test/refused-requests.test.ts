/**
 * Requests the provider refuses, or cannot read, must not take the test's billing checks down with them: the bill
 * lists them as not counted, with the reason. And a Stripe form body must never reach Object.prototype.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadTestFile, parseRecording, runTestFile } from '../../core/src/index.js';
import { createRecorder, decodeStripeForm } from '../src/index.js';

const NOW = () => new Date('2026-01-15T12:00:00Z');
const dir = () => mkdtempSync(join(tmpdir(), 'kirbege-refused-'));

function recorderFor(profile: string) {
  const d = dir();
  const config = join(d, 'billing-tests.yml');
  writeFileSync(config, `version: 1\nmeter: { eventName: api, profile: ${profile} }\nplans:\n  api: { currency: usd, usage: { type: per_unit, unitPrice: "0.05" } }\n`);
  const file = join(d, 'usage.jsonl');
  const recorder = createRecorder({ file, now: NOW, billing: { file: loadTestFile(config) } });
  const post = async (path: string, body: unknown) => (await recorder.fetch(`https://provider.example${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })).status;
  return { recorder, post, file, config, d };
}

describe('decodeStripeForm keeps keys as data', () => {
  afterEach(() => {
    for (const k of ['polluted', 'alsoPolluted', 'viaConstructor']) delete (Object.prototype as Record<string, unknown>)[k];
  });

  it('never writes to Object.prototype, whatever the keys', () => {
    const decoded = decodeStripeForm('__proto__[polluted]=yes&payload[__proto__][alsoPolluted]=1&constructor[prototype][viaConstructor]=1&payload[value]=3');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).alsoPolluted).toBeUndefined();
    expect(({} as Record<string, unknown>).viaConstructor).toBeUndefined();
    // The keys are kept as the app sent them, as own properties.
    expect(Object.hasOwn(decoded, '__proto__')).toBe(true);
    expect(JSON.parse(JSON.stringify(decoded))).toEqual(JSON.parse('{"__proto__":{"polluted":"yes"},"payload":{"__proto__":{"alsoPolluted":"1"},"value":"3"},"constructor":{"prototype":{"viaConstructor":"1"}}}'));
  });

  it('the recorder takes such a request without changing the process', async () => {
    const { post, recorder } = recorderFor('stripe');
    expect(await post('/v1/billing/meter_events', 'event_name=api&__proto__[polluted]=yes&payload[__proto__][alsoPolluted]=1&payload[stripe_customer_id]=cus_a&payload[value]=3')).toBe(200);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).alsoPolluted).toBeUndefined();
    expect(recorder.bill().customers.cus_a).toMatchObject({ usage: '3' });
  });

  it('a key sent as a value and then as a parent keeps the nested form instead of throwing', () => {
    expect(decodeStripeForm('payload=x&payload[value]=3')).toEqual({ payload: { value: '3' } });
  });
});

describe('a request the provider cannot read does not break the bill', () => {
  const metronomeEvent = (id: string) => ({ transaction_id: id, customer_id: 'c1', event_type: 'api', timestamp: '2026-01-15T11:59:00Z' });

  it('Metronome: a wrapped body is refused, marked in the file, and listed as not counted', async () => {
    const { post, recorder, file } = recorderFor('metronome');
    expect(await post('/v1/ingest', [metronomeEvent('t1')])).toBe(200);
    expect(await post('/v1/ingest', { usage: [metronomeEvent('t2')] })).toBe(400);
    expect(await post('/v1/ingest', 'not json')).toBe(400);

    const bill = recorder.bill();
    expect(bill.customers.c1).toMatchObject({ usage: '1', total: '0.05' });
    expect(bill.events).toMatchObject({ counted: 1, rejected: 2 });
    expect(bill.notCounted).toEqual([
      { id: 'unreadable:recording:2', customer: '(unreadable request)', status: 'rejected', message: expect.stringMatching(/^the request could not be read as usage events, so nothing in it was counted: Metronome ingest body must be a bare JSON array/) },
      expect.objectContaining({ id: 'unreadable:recording:3', status: 'rejected' }),
    ]);
    // An expectation the lost event breaks fails with the reason, instead of throwing.
    const check = recorder.expect({ customers: { c1: { usage: 2 } } });
    expect(check.passed).toBe(false);
    expect(check.report).toContain('could not be read as usage events');

    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { status: number; unreadable?: string });
    expect(lines.map((l) => [l.status, typeof l.unreadable])).toEqual([[200, 'undefined'], [400, 'string'], [400, 'string']]);
  });

  it('the recorded file reads back in a scenario (eventsFile) the same way', async () => {
    const { post, file, d } = recorderFor('metronome');
    await post('/v1/ingest', [metronomeEvent('t1')]);
    await post('/v1/ingest', { usage: [metronomeEvent('t2')] });
    const scenarioFile = join(d, 'scenario.yml');
    writeFileSync(scenarioFile, [
      'version: 1', 'meter: { eventName: api, profile: metronome }',
      'plans:', '  api: { currency: usd, usage: { type: per_unit, unitPrice: "0.05" } }',
      'scenarios:', '  - name: reads a refused request', '    plan: api',
      '    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }',
      `    eventsFile: ${JSON.stringify(file)}`,
      '    expect: { customers: { c1: { usage: 1 } }, events: { counted: 1, rejected: 1 } }', '',
    ].join('\n'));
    const run = runTestFile(loadTestFile(scenarioFile));
    expect(run.scenarios.map((s) => [s.status, s.error])).toEqual([['passed', undefined]]);
  });

  it.each([
    ['metronome', '/v1/ingest', [{ transaction_id: 't1', customer_id: 'c1', event_type: 'api' }], 400, /has no timestamp, and the provider requires one/],
    ['metronome', '/v1/ingest', [null], 400, /./],
    ['orb', '/v1/ingest', { events: [{}] }, 400, /./],
    ['polar', '/v1/events/ingest', {}, 422, /could not be read as usage events.*Polar ingest body must be/],
    ['polar', '/v1/events/ingest', 'not json', 422, /could not be read as usage events/],
    ['lago', '/api/v1/events', { events: 'x' }, 200, /could not be read as usage events.*Lago body must be/],
    ['lago', '/api/v1/events', 'not json', 200, /could not be read as usage events/],
  ] as const)('%s %s with body %j: answered %i, and the bill still works', async (profile, path, body, status, reason) => {
    const { post, recorder } = recorderFor(profile);
    expect(await post(path, body)).toBe(status);
    const bill = recorder.bill();
    expect(bill.events.counted).toBe(0);
    expect(bill.notCounted.length).toBeGreaterThan(0);
    expect(bill.notCounted.map((n) => n.message).join('\n')).toMatch(reason);
  });

  it('without the mark, a body that cannot be read is still a configuration error that names the line', () => {
    expect(() => parseRecording(JSON.stringify({ provider: 'metronome', sentAt: '2026-01-15T12:00:00Z', status: 400, body: { usage: [] } }), 'rec.jsonl')).toThrow(/rec\.jsonl:1: Metronome ingest body must be a bare JSON array/);
  });
});

describe('Stripe timestamps are whole unix seconds', () => {
  const event = (timestamp: string) => new URLSearchParams({ event_name: 'api', timestamp, 'payload[stripe_customer_id]': 'cus_a', 'payload[value]': '1' }).toString();
  const answer = async (timestamp: string) => {
    const { recorder } = recorderFor('stripe');
    const res = await recorder.fetch('https://api.stripe.com/v1/billing/meter_events', { method: 'POST', body: event(timestamp) });
    return { status: res.status, message: ((await res.json()) as { error?: { message?: string; param?: string } }).error?.message ?? '', bill: recorder.bill() };
  };

  it('takes unix seconds', async () => {
    const r = await answer('1768478340'); // 2026-01-15T11:59:00Z
    expect(r.status).toBe(200);
    expect(r.bill.customers.cus_a).toMatchObject({ usage: '1' });
  });

  it.each([
    ['an ISO-8601 time', '2026-01-15T11:59:00Z', /Stripe takes timestamps in whole unix seconds only and refuses "2026-01-15T11:59:00Z"/],
    ['a fraction of a second', '1768478340.5', /Stripe takes timestamps in whole unix seconds only and refuses "1768478340\.5"/],
    ['milliseconds', '1768478340000', /refuses "1768478340000" \(Stripe expects unix SECONDS; this looks like milliseconds\)/],
    ['an empty value', '', /Stripe takes timestamps in whole unix seconds only and refuses ""/],
  ])('refuses %s with a 400 that says what Stripe takes, and does not bill it', async (_what, timestamp, message) => {
    const r = await answer(timestamp);
    expect(r.status).toBe(400);
    expect(r.message).toMatch(message);
    expect(r.message).not.toContain('ISO-8601 with a timezone');
    expect(r.bill.events).toMatchObject({ counted: 0, rejected: 1 });
    expect(r.bill.notCounted[0]!.message).toMatch(message);
  });

  it('still reads ISO-8601 timestamps in a v2 request, where Stripe takes them', () => {
    const [e] = parseRecording(JSON.stringify({ provider: 'stripe', sentAt: '2026-01-15T12:00:00Z', body: { events: [{ event_name: 'api', timestamp: '2026-01-15T11:59:00Z', payload: { stripe_customer_id: 'cus_a', value: '1' } }] } }), 'send.jsonl');
    expect(e!.timestamp).toBe('2026-01-15T11:59:00Z');
  });
});
