/**
 * Where a customer's ledger and their sends part (engine/trace.ts), called directly. Each case states the whole
 * evidence, worked out by hand: the edges of the period, of a day and of an hour are where a wrong comparison hides.
 */
import { describe, expect, it } from 'vitest';
import { createContext, D } from '../src/engine/context.js';
import { traceTotals } from '../src/engine/trace.js';
import type { AppUsageRecord, AssuranceInput, SubmittedEvent } from '../src/assurance.js';

const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '1' } } };
const row = (quantity: number, timestamp?: string, over: Partial<AppUsageRecord> = {}): AppUsageRecord => ({ customer: 'a', quantity: String(quantity), ...(timestamp ? { timestamp } : {}), ...over });
const send = (quantity: number, timestamp: string, over: Partial<SubmittedEvent> = {}): SubmittedEvent => ({ id: `e_${timestamp}`, customer: 'a', quantity: String(quantity), timestamp, status: 'counted', message: '', ...over });
const trace = (residual: number, usage: AppUsageRecord[], submitted: SubmittedEvent[] | undefined, over: Partial<AssuranceInput> = {}) => {
  const ctx = createContext({ period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan, aggregation: 'sum', usage, ...(submitted ? { submitted } : {}), detectedAt: '2026-02-02T00:00:00Z', ...over });
  const { evidence, boundary } = traceTotals(ctx, 'a', new D(residual));
  return { evidence, ...(boundary ? { boundary: { ...boundary, units: boundary.units.toString() } } : {}) };
};
const byDay = (detail: string) => ({ kind: 'model', ref: 'by day', detail: `a: the two differ most on ${detail}` });

// Usage recorded to the end of January, and sends that stopped on the 20th at 10:00.
const TAIL_ROWS = [
  row(10, '2026-01-05T00:00:00Z'), row(5, '2026-01-20T10:00:00Z'), // as old as the last send: carried by it
  row(3, '2026-01-31T22:00:00Z'), row(4, '2026-01-31T23:00:00Z'),
  row(50, '2026-02-01T00:00:00Z'), // February's
];
const TAIL_SENDS = [send(5, '2026-01-20T10:00:00Z', { status: 'late' }), send(10, '2026-01-05T00:00:00Z')];
const NEXT = [send(9, '2026-02-02T00:00:00Z', { status: 'outside_period' }), send(7, '2026-02-01T00:00:00Z', { status: 'outside_period', ref: 'sent.jsonl:9' }), send(8, '2026-02-03T00:00:00Z', { status: 'outside_period' })];

describe('traceTotals: less billed than recorded', () => {
  it('names what the ledger holds after the last send of the period, and the first send after it', () => {
    expect(trace(7, TAIL_ROWS, [...TAIL_SENDS, ...NEXT], { usageSource: 'usage.csv', submittedSource: 'sent.jsonl' })).toEqual({
      evidence: [
        { kind: 'ledger', ref: 'usage.csv', detail: 'a: 7 units are dated after the last send counted in this period (2026-01-20T10:00:00Z), the size of the difference' },
        { kind: 'submitted', ref: 'sent.jsonl:9', detail: 'a: the first send after the period ended is dated 2026-02-01T00:00:00Z and carries 7 units, counted in the next period' },
      ],
      boundary: { kind: 'tail', at: '2026-01-20T10:00:00Z', units: '7' },
    });
  });

  it('names the inputs by default, and the log when a send has no place of its own', () => {
    const first = [send(7, '2026-02-01T00:00:00Z', { status: 'outside_period' })];
    expect(trace(7, TAIL_ROWS, [...TAIL_SENDS, ...first]).evidence.map((e) => e.ref)).toEqual(['ledger', 'send log']);
    expect(trace(7, TAIL_ROWS, [...TAIL_SENDS, ...first], { submittedSource: 'sent.jsonl' }).evidence[1]!.ref).toBe('sent.jsonl');
  });

  it('is the boundary only when it is the size of the difference, within the tolerance; otherwise the days are compared', () => {
    const off = trace(8, TAIL_ROWS, TAIL_SENDS);
    expect(off.evidence).toEqual([
      { kind: 'ledger', ref: 'ledger', detail: 'a: 7 units are dated after the last send counted in this period (2026-01-20T10:00:00Z)' },
      byDay('2026-01-31 (UTC): 7 recorded, 0 sent (7 more recorded than sent); in that day, most in the hour from 23:00: 4 recorded, 0 sent (4 more recorded than sent)'),
    ]);
    expect(off).not.toHaveProperty('boundary');
    expect(trace(8, TAIL_ROWS, TAIL_SENDS, { tolerance: '1' }).boundary).toEqual({ kind: 'tail', at: '2026-01-20T10:00:00Z', units: '7' });
  });

  it('says nothing of usage after the last send when there is none', () => {
    expect(trace(3, [row(10, '2026-01-05T00:00:00Z')], [send(7, '2026-01-05T06:00:00Z')])).toEqual({ evidence: [] });
  });

  it('with no send in the period, only the first one after it is named', () => {
    expect(trace(10, [row(10, '2026-01-05T00:00:00Z')], [send(10, '2026-02-03T00:00:00Z', { status: 'outside_period' })]).evidence)
      .toEqual([{ kind: 'submitted', ref: 'send log', detail: 'a: the first send after the period ended is dated 2026-02-03T00:00:00Z and carries 10 units, counted in the next period' }]);
  });
});

describe('traceTotals: more billed than recorded', () => {
  const ROWS = [
    row(4, '2025-12-31T10:00:00Z'), // as old as December's last send: carried by it
    row(8, '2025-12-31T12:00:00Z'), row(3, '2026-01-01T00:00:00Z'), row(5, '2026-01-20T00:00:00Z'),
  ];
  const SENDS = [
    send(5, '2026-01-20T00:00:00Z'), send(11, '2026-01-01T00:00:00Z'), send(1, '2026-01-22T00:00:00Z'),
    send(2, '2025-12-30T00:00:00Z', { status: 'outside_period' }), send(4, '2025-12-31T10:00:00Z', { status: 'outside_period' }),
  ];

  it('names usage dated before the period that the first send of it carried in', () => {
    expect(trace(-8, ROWS, SENDS)).toEqual({
      evidence: [{ kind: 'ledger', ref: 'ledger', detail: 'a: 8 units are dated before this period and after the last send of the one before (2025-12-31T10:00:00Z), the size of the difference; the first send of this period is dated 2026-01-01T00:00:00Z' }],
      boundary: { kind: 'head', at: '2025-12-31T10:00:00Z', units: '8' },
    });
  });

  it('is not the boundary when its size is another', () => {
    const off = trace(-9, ROWS, SENDS);
    expect(off.evidence).toEqual([
      { kind: 'ledger', ref: 'ledger', detail: 'a: 8 units are dated before this period and after the last send of the one before (2025-12-31T10:00:00Z); the first send of this period is dated 2026-01-01T00:00:00Z' },
      byDay('2026-01-01 (UTC): 3 recorded, 11 sent (8 more sent than recorded); in that day, most in the hour from 00:00: 3 recorded, 11 sent (8 more sent than recorded)'),
    ]);
    expect(off).not.toHaveProperty('boundary');
  });

  it('says nothing of usage before the period when there is none, or no send before it to measure from', () => {
    const near = [row(10, '2026-01-01T00:00:00Z')];
    expect(trace(-3, near, [send(5, '2025-12-31T23:00:00Z', { status: 'outside_period' }), send(13, '2026-01-01T06:00:00Z')])).toEqual({ evidence: [] });
    // A send whose time cannot be read is no send before the period.
    expect(trace(-3, [row(6, '2025-12-31T23:00:00Z'), ...near], [send(5, 'soon', { status: 'outside_period' }), send(13, '2026-01-01T06:00:00Z')])).toEqual({ evidence: [] });
  });
});

describe('traceTotals: the day and the hour', () => {
  it('names the day that differs most, and the hour in it, not a larger hour of another day', () => {
    // On the 3rd the same 30 units are an hour apart: nothing over the day, 30 in each hour. On the 10th 8 are missing.
    const rows = [row(30, '2026-01-03T05:50:00Z'), row(20, '2026-01-10T08:00:00Z'), row(5, '2026-01-10T09:30:00Z'), row(4, '2026-01-12T00:00:00Z')];
    const sends = [send(30, '2026-01-03T06:10:00Z'), send(12, '2026-01-10T08:05:00Z'), send(5, '2026-01-10T09:40:00Z'), send(4, '2026-01-12T00:00:00Z')];
    expect(trace(8, rows, sends)).toEqual({ evidence: [byDay('2026-01-10 (UTC): 25 recorded, 17 sent (8 more recorded than sent); in that day, most in the hour from 08:00: 20 recorded, 12 sent (8 more recorded than sent)')] });
  });

  it('a day runs from its midnight to just before the next: the midnight after belongs to the next day', () => {
    const sameDay = [row(1, '2026-01-20T00:00:00Z')];
    const sameSend = [send(1, '2026-01-20T00:00:00Z')];
    // The 10th differs by 8, at its first instant. The 11th agrees over the day and differs by 100 in its first hour.
    const recorded = trace(8, [row(8, '2026-01-10T00:00:00Z'), row(2, '2026-01-10T05:00:00Z'), row(100, '2026-01-11T00:00:00Z'), ...sameDay], [send(2, '2026-01-10T05:00:00Z'), send(100, '2026-01-11T09:00:00Z'), ...sameSend]);
    expect(recorded.evidence).toEqual([byDay('2026-01-10 (UTC): 10 recorded, 2 sent (8 more recorded than sent); in that day, most in the hour from 00:00: 8 recorded, 0 sent (8 more recorded than sent)')]);
    const sent = trace(-8, [row(2, '2026-01-10T05:00:00Z'), row(100, '2026-01-11T09:00:00Z'), ...sameDay], [send(8, '2026-01-10T00:00:00Z'), send(2, '2026-01-10T05:00:00Z'), send(100, '2026-01-11T00:00:00Z'), ...sameSend]);
    expect(sent.evidence).toEqual([byDay('2026-01-10 (UTC): 2 recorded, 10 sent (8 more sent than recorded); in that day, most in the hour from 00:00: 0 recorded, 8 sent (8 more sent than recorded)')]);
  });

  it('the period\'s first instant is in it and its end is not', () => {
    const r = trace(-8, [row(22, '2026-01-01T00:00:00Z'), row(5, '2026-01-15T12:00:00Z'), row(100, '2026-02-01T00:00:00Z')], [send(30, '2026-01-01T00:00:00Z'), send(5, '2026-01-15T12:00:00Z'), send(300, '2026-02-01T00:00:00Z', { status: 'outside_period' })]);
    expect(r.evidence).toEqual([byDay('2026-01-01 (UTC): 22 recorded, 30 sent (8 more sent than recorded); in that day, most in the hour from 00:00: 22 recorded, 30 sent (8 more sent than recorded)')]);
  });

  it('needs more than a day of data, and a day that differs', () => {
    expect(trace(3, [row(10, '2026-01-05T00:00:00Z')], [send(7, '2026-01-06T00:00:00Z')]).evidence).toEqual([]);
    expect(trace(3, [row(10, '2026-01-05T00:00:00Z')], [send(7, '2026-01-06T00:00:01Z')]).evidence).toHaveLength(1);
    const even = ['2026-01-05T00:00:00Z', '2026-01-09T00:00:00Z'];
    expect(trace(3, even.map((t) => row(5, t)), even.map((t) => send(5, t))).evidence).toEqual([]);
  });
});

describe('traceTotals: what it does not place in time', () => {
  it('reads only this customer\'s billable rows and the sends that reached a total', () => {
    const noise = [row(1, undefined, { customer: 'b' }), row(1, undefined, { billable: false }), row(0, undefined, { count: 0 })];
    const others = [send(90, '2026-01-31T23:30:00Z', { customer: 'b' }), send(90, '2026-01-31T23:30:00Z', { status: 'rejected' }), send(90, '2026-01-31T23:30:00Z', { status: 'duplicate' })];
    expect(trace(7, [...noise, ...TAIL_ROWS], [...others, ...TAIL_SENDS])).toEqual(trace(7, TAIL_ROWS, TAIL_SENDS));
    expect(trace(7, TAIL_ROWS, TAIL_SENDS).boundary!.units).toBe('7');
  });

  it('says nothing when a row has no time, a side is empty, or units are not added up', () => {
    expect(trace(7, [...TAIL_ROWS, row(1)], TAIL_SENDS)).toEqual({ evidence: [] });
    expect(trace(7, TAIL_ROWS, undefined)).toEqual({ evidence: [] });
    expect(trace(7, TAIL_ROWS, [])).toEqual({ evidence: [] });
    expect(trace(-15, [], TAIL_SENDS)).toEqual({ evidence: [] });
    for (const aggregation of ['count', 'last'] as const) expect(trace(7, TAIL_ROWS, TAIL_SENDS, { aggregation }), aggregation).toEqual({ evidence: [] });
  });
});
