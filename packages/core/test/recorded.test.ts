import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadTestFile, parseRecording, parseTestFileText, recordingProvider, RecordingError, runTestFile, writtenByRecorder } from '../src/index.js';

const jsonl = (...objs: unknown[]) => objs.map((o) => JSON.stringify(o)).join('\n');

describe('writtenByRecorder', () => {
  it('only when every line carries the recorder\'s mark: one line without it makes the file a send log', () => {
    const by = { by: 'kirbege record', provider: 'stripe', sentAt: '2026-01-15T12:00:05Z', body: {} };
    const log = { provider: 'stripe', sentAt: '2026-01-15T12:00:05Z', outcome: 'accepted', body: {} };
    expect(writtenByRecorder(`${jsonl(by, by)}\n\n`)).toBe(true);
    expect(writtenByRecorder(jsonl(by, log))).toBe(false);
    expect(writtenByRecorder(jsonl(by, { ...by, by: 'someone else' }))).toBe(false);
    expect(writtenByRecorder(`${jsonl(by)}\nnot json`)).toBe(false);
    expect(writtenByRecorder(`${jsonl(by)}\nnull`)).toBe(false);
    expect(writtenByRecorder('\n')).toBe(false);
    // The mark changes nothing in what is read.
    expect(parseRecording(jsonl(by), 'r')).toEqual(parseRecording(jsonl(log), 'r'));
  });
});

describe('parseRecording', () => {
  it('maps Stripe meter events: unix seconds, customer and value keys, auto IDs when no identifier', () => {
    const ev = parseRecording(jsonl(
      { provider: 'stripe', sentAt: '2026-01-15T12:00:05Z', body: { event_name: 'api', identifier: 'i1', timestamp: '1768478400', payload: { stripe_customer_id: 'cus_1', value: '2' } } },
      { provider: 'stripe', sentAt: '2026-01-15T12:00:06Z', body: { event_name: 'api', payload: { org: 'cus_2', units: '4' } } },
    ), 'rec.jsonl', { customerKey: 'org', valueKey: 'units' });
    expect(ev[0]).toEqual({ id: 'i1', customer: '(missing customer)', eventName: 'api', quantity: '', timestamp: '2026-01-15T12:00:00Z', receivedAt: '2026-01-15T12:00:05Z', provider: 'stripe' });
    // No timestamp: Stripe uses the time it received the event.
    expect(ev[1]).toEqual({ id: 'auto:rec.jsonl:2', customer: 'cus_2', eventName: 'api', quantity: '4', timestamp: '2026-01-15T12:00:06Z', timeAssumed: true, receivedAt: '2026-01-15T12:00:06Z', provider: 'stripe' });
  });

  it('maps a Metronome request to one batch, quantity from the aggregation property or 1 for counts', () => {
    const line = { provider: 'metronome', sentAt: '2026-01-15T12:00:00Z', body: [
      { transaction_id: 't1', customer_id: 'c1', event_type: 'gen', timestamp: '2026-01-15T11:00:00Z', properties: { num_images: '3' } },
      { transaction_id: 't2', customer_id: 'c1', event_type: 'gen', timestamp: '2026-01-15T11:01:00Z', properties: {} },
    ] };
    const ev = parseRecording(jsonl(line, line), 'r', { quantityProperty: 'num_images' });
    expect(ev.map((e) => [e.id, e.quantity, e.batch])).toEqual([['t1', '3', 'request-1'], ['t2', '', 'request-1'], ['t1', '3', 'request-2'], ['t2', '', 'request-2']]);
    expect(parseRecording(jsonl(line), 'r')[0]!.quantity).toBe('1');
  });

  it('passes Kirbege-shaped events through, for apps in any language', () => {
    expect(parseRecording(jsonl({ id: 'e1', customer: 'c', timestamp: '2026-01-15T11:00:00Z', quantity: 5, idempotencyKey: 'k' }), 'r')).toEqual([
      { id: 'e1', customer: 'c', eventName: '', quantity: '5', timestamp: '2026-01-15T11:00:00Z', idempotencyKey: 'k' },
    ]);
  });

  it('keeps malformed values so the meter rejects them, with the likely cause for millisecond timestamps', () => {
    const [e] = parseRecording(jsonl({ provider: 'stripe', sentAt: '2026-01-15T12:00:00Z', body: { event_name: 'api', timestamp: '1768478400000', payload: { stripe_customer_id: 'c', value: 'x' } } }), 'r');
    expect(e!.timestamp).toMatch(/looks like milliseconds/);
    expect(e!.quantity).toBe('x');
  });

  it.each([
    ['not json', /not valid JSON/],
    [JSON.stringify({ provider: 'metronome', body: { usage: [] } }), /bare JSON array/],
    [JSON.stringify({ provider: 'chargebee', body: {} }), /unknown provider/],
    [JSON.stringify({ provider: 'stripe', sentAt: 'yesterday', body: {} }), /sentAt "yesterday"/],
    [JSON.stringify({ provider: 'stripe', body: { payload: {} } }), /no timestamp and the line has no sentAt/],
    [JSON.stringify({ id: 'x' }), /needs string id, customer and timestamp/],
  ])('rejects %s with a line number', (line, msg) => {
    expect(() => parseRecording(`\n${line}`, 'rec.jsonl')).toThrow(RecordingError);
    expect(() => parseRecording(`\n${line}`, 'rec.jsonl')).toThrow(/rec\.jsonl:2/);
    expect(() => parseRecording(`\n${line}`, 'rec.jsonl')).toThrow(msg);
  });
});

describe('scenario eventsFile', () => {
  const suite = (eventsFile: string, extra = '') => `
version: 1
meter: { eventName: api }
plans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }
scenarios:
  - name: s
    plan: p
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    eventsFile: ${eventsFile}
${extra}    expect: { customers: { cus_1: { usage: 5 } }, eventStatus: { i1: [counted, duplicate] } }
`;
  const recording = jsonl(
    { provider: 'stripe', sentAt: '2026-01-15T12:00:00Z', body: { event_name: 'api', identifier: 'i1', timestamp: '1768478400', payload: { stripe_customer_id: 'cus_1', value: '3' } } },
    { provider: 'stripe', sentAt: '2026-01-15T12:00:30Z', body: { event_name: 'api', identifier: 'i1', timestamp: '1768478430', payload: { stripe_customer_id: 'cus_1', value: '3' } } },
  );

  it('loads the recording relative to the scenario file, after inline events, with eventStatus on recorded IDs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-ef-'));
    writeFileSync(join(dir, 'rec.jsonl'), recording);
    writeFileSync(join(dir, 'tests.yml'), suite('rec.jsonl', '    events: [{ id: inline, customer: cus_1, quantity: 2, timestamp: "2026-01-10T00:00:00Z" }]\n'));
    const run = runTestFile(loadTestFile(join(dir, 'tests.yml')));
    expect(run.failed).toBe(0);
    expect(run.passed).toBe(1);
  });

  it('accepts the object form with mapping keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-ef-'));
    writeFileSync(join(dir, 'rec.jsonl'), recording.replaceAll('stripe_customer_id', 'org'));
    writeFileSync(join(dir, 'tests.yml'), suite('{ path: rec.jsonl, customerKey: org }', '    events: [{ id: inline, customer: cus_1, quantity: 2, timestamp: "2026-01-10T00:00:00Z" }]\n'));
    expect(runTestFile(loadTestFile(join(dir, 'tests.yml'))).failed).toBe(0);
  });

  it('a missing or empty recording is a configuration error, never a silent pass', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-ef-'));
    writeFileSync(join(dir, 'tests.yml'), suite('missing.jsonl'));
    expect(() => loadTestFile(join(dir, 'tests.yml'))).toThrow(/cannot read missing\.jsonl[\s\S]*Run the tests that record it first/);
    writeFileSync(join(dir, 'empty.jsonl'), '\n');
    writeFileSync(join(dir, 'tests.yml'), suite('empty.jsonl'));
    expect(() => loadTestFile(join(dir, 'tests.yml'))).toThrow(/no recorded events/);
  });

  it('is refused where no file system is available (browser playground)', () => {
    expect(() => parseTestFileText(suite('rec.jsonl'))).toThrow(ConfigError);
    expect(() => parseTestFileText(suite('rec.jsonl'))).toThrow(/only be loaded from disk/);
  });
});

describe('sessions and providers in a recording', () => {
  const stripeLine = (id: string, session?: string) => ({ provider: 'stripe', sentAt: '2026-01-15T12:00:05Z', ...(session ? { session } : {}), body: { event_name: 'api', identifier: id, timestamp: '1768478400', payload: { stripe_customer_id: 'cus_1', value: '2' } } });

  it('reads one session of a file that holds several, and never merges them', () => {
    const text = jsonl(stripeLine('a', '1'), stripeLine('a', '2'), stripeLine('b', '2'));
    expect(parseRecording(text, 'rec.jsonl', { session: '2' }).map((e) => e.id)).toEqual(['a', 'b']);
    expect(parseRecording(text, 'rec.jsonl', { session: '1' }).map((e) => e.id)).toEqual(['a']);
    expect(() => parseRecording(text, 'rec.jsonl')).toThrow(/holds 2 sessions \(1, 2\)[\s\S]*eventsFile: \{ path, session \}[\s\S]*--recording-session/);
    expect(() => parseRecording(text, 'rec.jsonl', { session: 'nope' })).toThrow(/no session "nope" \(it holds: 1, 2\)/);
    // One session, or lines that name none (a production send log), need nothing.
    expect(parseRecording(jsonl(stripeLine('a', 'only'), stripeLine('b', 'only')), 'rec.jsonl')).toHaveLength(2);
    expect(parseRecording(jsonl(stripeLine('a'), stripeLine('b')), 'rec.jsonl')).toHaveLength(2);
  });

  it('names each event\'s provider, and settles whose rules judge the recording', () => {
    const metronome = { provider: 'metronome', sentAt: '2026-01-15T12:00:00Z', body: [{ transaction_id: 't1', customer_id: 'c1', event_type: 'api', timestamp: '2026-01-15T11:00:00Z' }] };
    const mixed = parseRecording(jsonl(stripeLine('a'), metronome), 'rec.jsonl');
    expect(mixed.map((e) => e.provider)).toEqual(['stripe', 'metronome']);
    expect(() => recordingProvider(mixed, undefined, 'rec.jsonl')).toThrow(/holds requests for stripe and metronome[\s\S]*provider/);
    const only = parseRecording(jsonl(stripeLine('a'), metronome), 'rec.jsonl', { provider: 'metronome' });
    expect(only.map((e) => e.id)).toEqual(['t1']);
    expect(recordingProvider(only, undefined, 'rec.jsonl')).toBe('metronome');
    expect(recordingProvider(only, 'metronome', 'rec.jsonl')).toBe('metronome');
    expect(() => recordingProvider(only, 'stripe', 'rec.jsonl')).toThrow(/holds metronome requests, but meter.profile is stripe/);
    // Kirbege-format lines name no provider: the file's profile stands.
    expect(recordingProvider(parseRecording(jsonl({ id: 'x', customer: 'c', timestamp: '2026-01-15T12:00:00Z' }), 'rec.jsonl'), 'lago', 'rec.jsonl')).toBeUndefined();
  });

  it('reads a Stripe v2 request (the meter event stream) as one event each, with ISO timestamps', () => {
    const ev = parseRecording(jsonl({ provider: 'stripe', api: 'v2', sentAt: '2026-01-15T12:00:05Z', outcome: 'accepted', status: 200, body: { events: [
      { event_name: 'api', identifier: 'v2-1', timestamp: '2026-01-15T12:00:00Z', payload: { stripe_customer_id: 'cus_1', value: '7' } },
      { event_name: 'api', payload: { stripe_customer_id: 'cus_2', value: '1' } },
    ] } }), 'send.jsonl');
    expect(ev).toEqual([
      { id: 'v2-1', customer: 'cus_1', eventName: 'api', quantity: '7', timestamp: '2026-01-15T12:00:00Z', receivedAt: '2026-01-15T12:00:05Z', provider: 'stripe' },
      { id: 'auto:send.jsonl:1#1', customer: 'cus_2', eventName: 'api', quantity: '1', timestamp: '2026-01-15T12:00:05Z', timeAssumed: true, receivedAt: '2026-01-15T12:00:05Z', provider: 'stripe' },
    ]);
  });
});
