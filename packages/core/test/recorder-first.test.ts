/**
 * What a recording decides by itself: whose rules judge it, which of the file's meters an event belongs to, and
 * what a provider that refuses a whole request does to the events that came with a repeat.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkRecordedEvents, compareBaseline, ConfigError, createBaseline, formatBaselineText, loadTestFile, parseBaseline, parseLedger, parseRecording, parseTestFile,
  parseTestFileText, runTestFile, serializeBaseline, submittedFromRecording,
} from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const jsonl = (...objs: unknown[]) => objs.map((o) => JSON.stringify(o)).join('\n');
const dir = () => mkdtempSync(join(tmpdir(), 'kirbege-rf-'));

describe('a recording is judged by the provider it was sent to', () => {
  // Metronome keeps a transaction_id for 34 days; Stripe's identifier lasts 24 hours. Two sends 3 days apart tell them apart.
  const metronome = jsonl(
    { provider: 'metronome', sentAt: '2026-01-10T12:00:00Z', body: [{ transaction_id: 't1', customer_id: 'c1', event_type: 'api', timestamp: '2026-01-10T12:00:00Z', properties: { quantity: 4 } }] },
    { provider: 'metronome', sentAt: '2026-01-13T12:00:00Z', body: [{ transaction_id: 't1', customer_id: 'c1', event_type: 'api', timestamp: '2026-01-13T12:00:00Z', properties: { quantity: 4 } }] },
  );
  const suite = (meter: string) => `
version: 1
meter: ${meter}
plans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }
scenarios:
  - name: s
    plan: p
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    eventsFile: { path: rec.jsonl, quantityProperty: quantity }
    expect: { customers: { c1: { usage: 4 } }, events: { counted: 1, duplicate: 1 } }
`;

  it('a scenario with no meter.profile takes the recording\'s provider', () => {
    const d = dir();
    writeFileSync(join(d, 'rec.jsonl'), metronome);
    writeFileSync(join(d, 'tests.yml'), suite('{ eventName: api }'));
    const file = loadTestFile(join(d, 'tests.yml'));
    expect(file.scenarios[0]!.meter?.profile).toBe('metronome');
    expect(runTestFile(file).failed).toBe(0); // by Stripe's 24-hour rule the repeat would count: usage 8
  });

  it('a profile that is not the recording\'s provider is refused, not silently applied', () => {
    const d = dir();
    writeFileSync(join(d, 'rec.jsonl'), metronome);
    writeFileSync(join(d, 'tests.yml'), suite('{ eventName: api, profile: stripe }'));
    expect(() => loadTestFile(join(d, 'tests.yml'))).toThrow(ConfigError);
    expect(() => loadTestFile(join(d, 'tests.yml'))).toThrow(/holds metronome requests, but meter\.profile is stripe/);
    writeFileSync(join(d, 'tests.yml'), suite('{ eventName: api, profile: metronome }'));
    expect(runTestFile(loadTestFile(join(d, 'tests.yml'))).failed).toBe(0);
  });

  it('checkRecordedEvents (the recorder\'s /bill and /expect) does the same', () => {
    const events = parseRecording(metronome, 'rec.jsonl', { quantityProperty: 'quantity' });
    const open = parseTestFileText('version: 1\nmeter: { eventName: api }\nplans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }', 'b.yml');
    expect(checkRecordedEvents(open, events, { period }).customers.c1!.usage).toBe('4');
    const stripe = parseTestFileText('version: 1\nmeter: { eventName: api, profile: stripe }\nplans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }', 'b.yml');
    expect(() => checkRecordedEvents(stripe, events, { period })).toThrow(/holds metronome requests, but meter\.profile is stripe/);
  });

  it('assure refuses a send log of another provider than the file\'s (an unset profile means Stripe)', () => {
    const open = parseTestFile({ version: 1, meter: { eventName: 'api' }, plans: { p: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } } });
    const events = parseRecording(metronome, 'send.jsonl', { quantityProperty: 'quantity' });
    expect(() => submittedFromRecording(open, events, period, 'send.jsonl')).toThrow(ConfigError);
    expect(() => submittedFromRecording(open, events, period, 'send.jsonl')).toThrow(/set meter\.profile: metronome/);
    const right = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'metronome' }, plans: { p: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } } });
    expect(submittedFromRecording(right, events, period, 'send.jsonl').filter((e) => e.status === 'counted')).toHaveLength(1);
  });
});

describe('Lago refuses a whole request that holds an identifier it already has', () => {
  const lago = (events: unknown[]) => parseTestFile({
    version: 1, meter: { eventName: 'api', profile: 'lago' },
    plans: { p: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } },
    scenarios: [{ name: 's', plan: 'p', period, events, expect: { events: { duplicate: 1 } } }],
  });
  const at = (id: string, t: string, batch?: string) => ({ id, customer: 'c1', quantity: 2, timestamp: t, receivedAt: t, ...(batch ? { batch } : {}) });

  it('the other events of that request are not counted either (from two rules measured on Lago v1.57.0; the combination was not run)', () => {
    const run = runTestFile(lago([
      at('e1', '2026-01-10T00:00:00Z'),
      at('e1', '2026-01-11T00:00:00Z', 'b2'), at('e2', '2026-01-11T00:00:00Z', 'b2'), at('e3', '2026-01-11T00:00:00Z', 'b2'),
      at('e4', '2026-01-12T00:00:00Z', 'b3'), at('e5', '2026-01-12T00:00:00Z', 'b3'),
    ]));
    const s = run.scenarios[0]!;
    expect(s.eventCounts).toMatchObject({ counted: 3, duplicate: 1, rejected: 2 });
    expect(s.customers.map((c) => [c.customerId, c.usage])).toEqual([['c1', '6']]);
    const refused = s.outcomes.filter((o) => o.reason === 'batch_rejected');
    expect(refused.map((o) => o.eventId)).toEqual(['e2', 'e3']);
    expect(refused[0]!.message).toMatch(/whole request \(batch "b2"\) was refused because event e1 repeats an identifier/);
  });

  it('a retry of the whole batch after a lost response is refused whole: nothing is double counted, nothing new arrives', () => {
    const first = [at('e1', '2026-01-10T00:00:00Z', 'b1'), at('e2', '2026-01-10T00:00:00Z', 'b1')];
    const retry = [at('e1', '2026-01-10T00:00:05Z', 'b2'), at('e2', '2026-01-10T00:00:05Z', 'b2')];
    const s = runTestFile(lago([...first, ...retry])).scenarios[0]!;
    expect(s.customers.map((c) => [c.customerId, c.usage])).toEqual([['c1', '4']]);
    expect(s.eventCounts).toMatchObject({ counted: 2 });
    expect((s.eventCounts.duplicate ?? 0) + (s.eventCounts.rejected ?? 0)).toBe(2);
  });

  it('other providers keep the rest of a request with a repeat in it', () => {
    const file = parseTestFile({
      version: 1, meter: { eventName: 'api', profile: 'metronome' },
      plans: { p: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } },
      scenarios: [{ name: 's', plan: 'p', period, events: [at('e1', '2026-01-10T00:00:00Z'), at('e1', '2026-01-11T00:00:00Z', 'b2'), at('e2', '2026-01-11T00:00:00Z', 'b2')], expect: { events: { duplicate: 1 } } }],
    });
    expect(runTestFile(file).scenarios[0]!.eventCounts).toMatchObject({ counted: 2, duplicate: 1 });
  });
});

describe('several meters in one file', () => {
  const file = parseTestFileText(`
version: 1
meter: { eventName: api_calls, profile: stripe }
dimension: { key: event_name, plans: { tokens: per_token } }
plans:
  per_call: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
  per_token: { currency: usd, usage: { type: per_unit, unitPrice: "0.001" } }
`, 'billing.yml');
  const ev = (id: string, eventName: string, quantity: string) => ({ id, customer: 'c1', eventName, quantity, timestamp: '2026-01-15T12:00:00Z' });
  const events = [ev('a', 'api_calls', '3'), ev('b', 'tokens', '4000'), ev('c', 'api_calls', '2'), ev('d', 'typo_meter', '9')];

  it('a check of one meter leaves the other meters\' events out, and still refuses an event for no meter', () => {
    const calls = checkRecordedEvents(file, events, { plan: 'per_call', period });
    expect(calls.customers.c1).toMatchObject({ usage: '5', total: '0.50' });
    expect(calls.notCounted.map((n) => [n.id, n.status])).toEqual([['d', 'rejected']]);
    const tokens = checkRecordedEvents(file, events, { eventName: 'tokens', period });
    expect(tokens.plan).toBe('per_token');
    expect(tokens.customers.c1).toMatchObject({ usage: '4000', total: '4.00' });
    expect(tokens.events).toMatchObject({ counted: 1 });
  });

  it('an unknown meter is an error that lists the file\'s meters', () => {
    expect(() => checkRecordedEvents(file, events, { eventName: 'nope' })).toThrow(/Unknown meter "nope"\. The file's meters: api_calls, tokens/);
  });

  it('credits and meter settings can be set for one check, as in a scenario', () => {
    const one = parseTestFileText('version: 1\nmeter: { eventName: api }\nplans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }', 'b.yml');
    const e = [{ id: 'a', customer: 'c1', eventName: 'api', quantity: '10', timestamp: '2026-01-15T12:00:00Z' }, { id: 'a', customer: 'c1', eventName: 'api', quantity: '10', timestamp: '2026-01-15T13:00:00Z' }];
    expect(checkRecordedEvents(one, e, { period }).customers.c1!.usage).toBe('10');
    expect(checkRecordedEvents(one, e, { period, meter: { dedupeWindowHours: 0 } }).customers.c1!.usage).toBe('20');
    // A prepaid balance of 4 is drawn down before anything is charged.
    const withCredits = checkRecordedEvents(one, e, { period, credits: { c1: '4' }, expect: { customers: { c1: { usage: 10, total: '6' } } } });
    expect(withCredits.report).not.toMatch(/✗/);
    expect(withCredits.passed).toBe(true);
  });
});

describe('a baseline keeps how many events were counted and refused', () => {
  const file = (second: { id: string; quantity: number }) => parseTestFile({
    version: 1, meter: { eventName: 'api' },
    plans: { p: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } },
    scenarios: [{ name: 's', plan: 'p', period, events: [
      { id: 'a', customer: 'c1', quantity: 2, timestamp: '2026-01-05T00:00:00Z' },
      { id: second.id, customer: 'c1', quantity: second.quantity, timestamp: '2026-01-05T00:01:00Z' },
      // Free usage: a change in what is counted here moves no total.
      { id: 'z', customer: 'c1', quantity: 0, timestamp: '2026-01-05T00:02:00Z' },
    ], expect: { usage: 2 } }],
  });

  it('a change in the counts is a regression even when no total moved', () => {
    const before = createBaseline(runTestFile(file({ id: 'b', quantity: 0 })));
    expect(before.scenarios.s!.events).toEqual({ counted: 3 });
    expect(parseBaseline(JSON.parse(serializeBaseline(before)))).toEqual(before);
    const cmp = compareBaseline(before, runTestFile(file({ id: 'a', quantity: 0 })), 0);
    expect(cmp.regressions).toBe(2);
    expect(cmp.changes.map((c) => [c.customer, c.field, c.previous, c.current])).toEqual([['(events)', 'counted', '3', '2'], ['(events)', 'duplicate', '0', '1']]);
    expect(formatBaselineText(cmp)).toMatch(/counted[\s\S]*3[\s\S]*2/);
  });

  it('a baseline written before counts were kept still compares, on totals only', () => {
    const old = createBaseline(runTestFile(file({ id: 'b', quantity: 0 })));
    delete old.scenarios.s!.events;
    expect(compareBaseline(parseBaseline(JSON.parse(serializeBaseline(old))), runTestFile(file({ id: 'a', quantity: 0 })), 0).regressions).toBe(0);
  });
});

describe('an event absent from the send log, against what the provider counted', () => {
  it('is not a confirmed loss when the provider\'s count holds it', async () => {
    const { reconcileRevenue } = await import('../src/index.js');
    const usage = parseLedger(['id,customer,quantity,timestamp', 'e1,c1,10,2026-01-10T00:00:00Z', 'e2,c1,10,2026-01-11T00:00:00Z', 'e3,c1,10,2026-01-12T00:00:00Z'].join('\n'), 'ledger.csv');
    const plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '1' } } };
    const day: Record<string, string> = { e1: '10', e2: '11', e3: '12' };
    const sent = (ids: string[]) => ids.map((id) => ({ id, customer: 'c1', quantity: '10', timestamp: `2026-01-${day[id]}T00:00:00Z`, status: 'counted' as const }));
    const base = { period, plan, aggregation: 'sum' as const, usage, usageSource: 'ledger.csv', detectedAt: '2026-02-02T00:00:00Z', submittedSource: 'send.jsonl', providerSource: 'stripe' };
    // The log lacks e2 (a hole in the middle); the provider counted all 30.
    const whole = reconcileRevenue({ ...base, submitted: sent(['e1', 'e3']), providerTotals: { c1: '30' } });
    expect(whole.discrepancies.filter((d) => d.confidence === 'confirmed')).toEqual([]);
    expect(whole.summary.confirmedUnderBilledMinor).toBe(0);
    expect(whole.warnings.join('\n')).toMatch(/send log has a gap/);
    // The provider is short by exactly that event: confirmed, with the count as evidence.
    const short = reconcileRevenue({ ...base, submitted: sent(['e1', 'e3']), providerTotals: { c1: '20' } });
    const never = short.discrepancies.filter((d) => d.cause === 'never_sent');
    expect(never.map((d) => [d.confidence, d.impact.amountMinor])).toEqual([['confirmed', 1000]]);
    expect(short.summary.confirmedUnderBilledMinor).toBe(1000);
  });
});
