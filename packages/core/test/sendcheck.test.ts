import { describe, expect, it } from 'vitest';
import { checkRecording, formatSendCheck, type SendCheckName } from '../src/index.js';

const unix = (isoTime: string) => String(Date.parse(isoTime) / 1000);
interface Line { at: string; id?: string; customer?: string; value?: number; ts?: string | null; status?: number; outcome?: string; session?: string; name?: string }
/** A recorder line for a Stripe meter event. `ts: null` sends no timestamp. */
const line = (l: Line) => JSON.stringify({
  provider: 'stripe', sentAt: l.at, ...(l.session ? { session: l.session } : {}), ...(l.outcome ? { outcome: l.outcome } : {}), status: l.status ?? 200,
  body: { event_name: l.name ?? 'api', ...(l.id ? { identifier: l.id } : {}), ...(l.ts === null ? {} : { timestamp: unix(l.ts ?? l.at) }), payload: { stripe_customer_id: l.customer ?? 'cus_a', value: String(l.value ?? 1) } },
});
const check = (lines: Line[], opts: Parameters<typeof checkRecording>[2] = {}) => checkRecording(lines.map(line).join('\n'), 'send.jsonl', opts);
const found = (r: ReturnType<typeof check>) => Object.fromEntries(r.findings.map((f) => [f.check, f])) as Partial<Record<SendCheckName, (typeof r.findings)[number]>>;

describe('checkRecording: a send log read on its own', () => {
  it('finds nothing in events sent once, with an identifier and a time, inside their period', () => {
    const r = check([{ at: '2026-01-10T12:00:00Z', id: 'a' }, { at: '2026-01-10T12:01:00Z', id: 'b', customer: 'cus_b', value: 4 }]);
    expect(r.findings).toEqual([]);
    expect(r).toMatchObject({ requests: 2, events: 2, delivered: 2, customers: 2, provider: 'stripe', from: '2026-01-10T12:00:00Z', to: '2026-01-10T12:01:00Z' });
    expect(formatSendCheck(r)).toContain('Nothing found in how the usage was sent.');
    expect(r.notChecked[0]).toContain('Whether all usage was sent');
  });

  it('names the provider as it writes its own name', () => {
    const event = (status: number, outcome?: string) => JSON.stringify({
      provider: 'openmeter', sentAt: '2026-01-10T12:00:00Z', status, ...(outcome ? { outcome } : {}),
      body: { specversion: '1.0', type: 'api', id: 'evt-1', source: 'app', subject: 'cus_a', time: '2026-01-10T12:00:00Z', data: { value: 5 } },
    });
    const r = checkRecording(event(503, 'failed'), 'send.jsonl');
    expect(r.provider).toBe('openmeter');
    expect(found(r).never_resent?.title).toContain('never reached OpenMeter afterwards');
  });

  it('a request Orb refuses in part: only the events its rules refuse are counted as refused', () => {
    const orb = (sentAt: string, events: [string, string, number][]) => JSON.stringify({
      provider: 'orb', sentAt, status: 400,
      body: { events: events.map(([key, timestamp, amount]) => ({ idempotency_key: key, external_customer_id: 'cus_a', event_name: 'api', timestamp, properties: { amount } })) },
    });
    const opts = { recording: { quantityProperty: 'amount' }, meter: { maxEventAgeDays: 0.5 } };
    // 13 hours old and 2 hours old in one request, with Orb's documented 12-hour limit.
    const r = checkRecording(orb('2026-01-10T14:00:00Z', [['old', '2026-01-10T01:00:00Z', 40], ['fresh', '2026-01-10T12:00:00Z', 7]]), 'send.jsonl', opts);
    expect(found(r).never_resent).toMatchObject({ events: 1, units: '40' });
    expect(r.delivered).toBe(1);
    expect(r.notChecked.join(' ')).toContain('Whether Orb kept the rest of a request it refused in part: its documentation does not say. 1 event in such requests is read as kept');
    // A refusal the rules do not explain (a bad key, say) is a refusal of everything in the request.
    const whole = checkRecording(orb('2026-01-10T14:00:00Z', [['a', '2026-01-10T12:00:00Z', 40], ['b', '2026-01-10T12:00:00Z', 7]]), 'send.jsonl', opts);
    expect(found(whole).never_resent).toMatchObject({ events: 2, units: '47' });
    expect(whole.notChecked.join(' ')).not.toContain('refused in part');
  });

  it('a larger amount sent again under an identifier the provider holds: the growth is not counted', () => {
    const r = check([
      { at: '2026-01-10T14:15:00Z', id: 'org:44472', value: 361 },
      { at: '2026-01-10T14:45:00Z', id: 'org:44472', value: 720, status: 400 },
      { at: '2026-01-10T14:45:01Z', id: 'org:44472', value: 700, status: 400 },
      { at: '2026-01-10T15:15:00Z', id: 'org:45192', value: 357 },
    ]);
    const f = found(r).resend_grew!;
    expect(f).toMatchObject({ level: 'problem', events: 1, units: '359' });
    expect(f.title).toBe('1 send repeated an identifier Stripe already held, carrying more units than the first: 359 units were not counted');
    expect(f.examples).toEqual(['line 2: org:44472 · cus_a · 720 units · sent 2026-01-10T14:45:00Z · 361 were counted under it (line 1)']);
  });

  it('the same usage sent again is a retry: named only when the application keeps at it', () => {
    const once = check([{ at: '2026-01-10T12:00:00Z', id: 'e1' }, { at: '2026-01-10T12:00:05Z', id: 'e1', status: 400 }]);
    expect(once.findings).toEqual([]);
    const many = check([{ at: '2026-01-10T12:00:00Z', id: 'e1' }, ...[5, 15, 35, 75].map((s) => ({ at: `2026-01-10T12:01:${String(s % 60).padStart(2, '0')}Z`, id: 'e1', status: 400 }))]);
    expect(found(many).refused_repeatedly).toMatchObject({ level: 'risk', events: 1, title: '1 identifier was sent again 4 times after Stripe held it, with the same usage' });
  });

  it('an identifier reused for a smaller amount or another customer is a risk of its own', () => {
    const r = check([{ at: '2026-01-10T12:00:00Z', id: 'x', value: 9 }, { at: '2026-01-10T12:05:00Z', id: 'x', value: 2 }, { at: '2026-01-10T12:06:00Z', id: 'x', value: 9, customer: 'cus_b' }]);
    expect(found(r).identifier_reused).toMatchObject({ level: 'risk', events: 2 });
    expect(found(r).resend_grew).toBeUndefined();
  });

  it('after Stripe forgets an identifier (24 hours), the same one is a new event', () => {
    const r = check([{ at: '2026-01-10T12:00:00Z', id: 'x', value: 5 }, { at: '2026-01-11T12:00:01Z', id: 'x', value: 50 }]);
    expect(r.findings).toEqual([]);
  });

  it('a send that failed and whose identifier never arrives afterwards; one that is sent again is fine', () => {
    const r = check([
      { at: '2026-01-10T12:00:00Z', id: 'kept', value: 3, outcome: 'failed', status: 503 },
      { at: '2026-01-10T12:00:10Z', id: 'kept', value: 3 },
      { at: '2026-01-10T12:01:00Z', id: 'dropped', value: 8, outcome: 'failed', status: 503 },
      { at: '2026-01-10T12:01:10Z', id: 'dropped', value: 8, outcome: 'failed', status: 429 },
      { at: '2026-01-10T12:02:00Z', id: 'refused', value: 2, status: 400 },
      { at: '2026-01-10T12:03:00Z', value: 6, outcome: 'failed', status: 503 },
    ]);
    expect(found(r).never_resent).toMatchObject({ level: 'problem', events: 2, units: '10', title: '2 events failed or were refused and never reached Stripe afterwards: 10 units' });
    expect(found(r).failed_without_identifier).toMatchObject({ level: 'note', events: 1 });
    expect(r.delivered).toBe(1);
    expect(r.notChecked.join(' ')).not.toContain('holds no failed requests');
    expect(check([{ at: '2026-01-10T12:00:00Z', id: 'a' }]).notChecked.join(' ')).toContain('the log holds no failed requests');
  });

  it('events with no identifier and no time of their own are risks, counted once each', () => {
    const r = check([{ at: '2026-01-10T12:00:00Z', ts: null }, { at: '2026-01-10T12:01:00Z', ts: null }, { at: '2026-01-10T12:02:00Z', id: 'c' }]);
    expect(found(r).no_identifier!.title).toBe('2 of 3 events were sent with no identifier');
    expect(found(r).no_timestamp!.title).toBe('2 of 3 events were sent with no time of their own');
  });

  describe('at the end of a billing period', () => {
    const lines: Line[] = [
      { at: '2026-01-31T23:50:00Z', id: 'on-time', value: 5 },
      { at: '2026-02-01T00:05:00Z', id: 'in-grace', value: 7, ts: '2026-01-31T23:00:00Z' },
      { at: '2026-02-01T06:10:00Z', id: 'too-late', value: 40, ts: '2026-01-31T22:00:00Z' },
      { at: '2026-02-01T06:10:01Z', id: 'next-period', value: 3 },
      { at: '2026-02-01T00:20:00Z', value: 2, ts: null },
    ];

    it('takes calendar months when no period is given, and says so', () => {
      const r = check(lines);
      expect(r.periodEnds).toEqual([{ at: '2026-02-01T00:00:00Z', assumed: true }]);
      expect(found(r).after_invoice_closed).toMatchObject({ level: 'problem', events: 1, units: '40' });
      expect(found(r).after_invoice_closed!.title).toBe('1 event dated in a billing period reached Stripe more than 1 h after it ended: 40 units are not on that period\'s invoice');
      expect(found(r).arrived_in_grace!.title).toBe('1 event arrived after its period ended and before its invoice closed; the latest came 5 min after the end, with 55 min to spare');
      expect(found(r).no_timestamp!.title).toBe('1 of 5 events were sent with no time of their own; 1 of them arrived in the hour after a period ended');
      expect(r.notChecked.join(' ')).toContain('calendar months in UTC were taken (2026-02-01T00:00:00Z)');
    });

    it('uses the period ends and the grace period it is given', () => {
      const r = check(lines, { periodEnds: ['2026-01-31T23:55:00Z'], meter: { lateArrivalGraceSeconds: 0 } });
      expect(r.periodEnds).toEqual([{ at: '2026-01-31T23:55:00Z', assumed: false }]);
      expect(found(r).after_invoice_closed).toMatchObject({ events: 2, units: '47' });
      expect(() => check(lines, { periodEnds: ['yesterday'] })).toThrow(/not an ISO-8601 time/);
    });
  });

  it('a meter that keeps the last value: a running total that falls', () => {
    const totals = [{ at: '2026-01-10T12:00:00Z', id: 't1', value: 500 }, { at: '2026-01-11T12:00:00Z', id: 't2', value: 900 }, { at: '2026-01-12T12:00:00Z', id: 't3', value: 40 }, { at: '2026-01-13T12:00:00Z', id: 't4', value: 90 }];
    expect(check(totals).findings).toEqual([]);
    const r = check(totals, { meter: { aggregation: 'last' } });
    expect(found(r).total_fell).toMatchObject({ level: 'problem', events: 1 });
    expect(found(r).total_fell!.examples[0]).toContain('fell from 900 at 2026-01-12T12:00:00Z');
  });

  it('a running total that starts again where a period starts is not a fall, and each meter has its own total', () => {
    const last = { meter: { aggregation: 'last' as const } };
    const lines: Line[] = [
      { at: '2026-01-30T12:00:00Z', id: 't1', value: 900 }, { at: '2026-01-30T12:00:01Z', id: 'o1', value: 0, name: 'other' },
      { at: '2026-01-31T12:00:00Z', id: 't2', value: 950 }, { at: '2026-01-31T12:00:01Z', id: 'o2', value: 0, name: 'other' },
      { at: '2026-02-01T12:00:00Z', id: 't3', value: 30 }, { at: '2026-02-02T12:00:00Z', id: 't4', value: 70 },
    ];
    expect(check(lines, last).findings).toEqual([]);
    // The same totals with the period ending two days later: the count began again early.
    const early = check(lines, { ...last, periodEnds: ['2026-02-03T00:00:00Z'] });
    expect(found(early).total_fell).toMatchObject({ events: 1 });
    expect(found(early).total_fell!.examples[0]).toContain('fell from 950 at 2026-02-01T12:00:00Z');
  });

  it('a meter that keeps one event per day: a second report that arrives after the invoice closed is not usage the invoice missed', () => {
    const day = { meter: { eventTimeWindow: 'day' as const } };
    // Yesterday's total at 00:00 and again at 12:00, dated a day earlier, across the end of January.
    const twice: Line[] = [
      { at: '2026-02-01T00:00:00Z', value: 700, ts: '2026-01-31T00:00:00Z' },
      { at: '2026-02-01T12:00:00Z', value: 700, ts: '2026-01-31T12:00:00Z' },
    ];
    expect(check(twice, day).findings.map((f) => f.check)).toEqual(['no_identifier', 'arrived_in_grace', 'window_repeated']);
    // With only the noon report, the day reached the provider after the invoice closed.
    expect(found(check(twice.slice(1), { ...day, periodEnds: ['2026-02-01T00:00:00Z'] })).after_invoice_closed).toMatchObject({ events: 1, units: '700' });
    expect(found(check(twice)).after_invoice_closed).toMatchObject({ events: 1 });
  });

  it('a meter that keeps one event per day: a repeat of the day\'s value is a note, another value a risk', () => {
    const day = { meter: { eventTimeWindow: 'day' as const } };
    const twice = check([{ at: '2026-01-11T00:00:00Z', value: 700, ts: '2026-01-10T00:00:00Z', id: 'a' }, { at: '2026-01-11T12:00:00Z', value: 700, ts: '2026-01-10T12:00:00Z', id: 'b' }], day);
    expect(twice.findings.map((f) => [f.check, f.level])).toEqual([['window_repeated', 'note']]);
    const each = check([{ at: '2026-01-10T09:00:00Z', value: 3, id: 'a' }, { at: '2026-01-10T10:00:00Z', value: 4, id: 'b' }, { at: '2026-01-10T11:00:00Z', value: 5, id: 'c' }], day);
    expect(found(each).window_replaced).toMatchObject({ level: 'risk', events: 2, units: '7' });
    expect(found(each).window_replaced!.title).toBe('2 events were replaced by a later event with another value in the same day (7 units in all): the meter keeps one event per customer and day');
  });

  it('each session of a recording is a fresh account: identifiers are not compared across them', () => {
    const r = check([{ at: '2026-01-10T12:00:00Z', id: 'x', value: 5, session: '1' }, { at: '2026-01-10T12:05:00Z', id: 'x', value: 50, session: '2' }]);
    expect(r.sessions).toBe(2);
    expect(r.findings).toEqual([]);
    const one = checkRecording([{ at: '2026-01-10T12:00:00Z', id: 'x', session: '1' }, { at: '2026-01-10T12:05:00Z', id: 'y', session: '2' }].map(line).join('\n'), 'send.jsonl', { recording: { session: '2' } });
    expect(one).toMatchObject({ sessions: 1, requests: 1, events: 1 });
  });

  it('prints problems first, each with what to do and its examples, and says what it could not check', () => {
    const text = formatSendCheck(check([{ at: '2026-01-10T12:00:00Z', ts: null }, { at: '2026-01-10T14:15:00Z', id: 'o', value: 1 }, { at: '2026-01-10T14:45:00Z', id: 'o', value: 3, status: 400 }]));
    expect(text).toContain('1 problem, 2 risks, 0 notes. Problems are usage the provider did not count, by its answer in the log or by its rules as Kirbege models them; nothing here is a measured loss.');
    expect(text.indexOf('✗ 1 send repeated')).toBeLessThan(text.indexOf('! 1 of 2 events were sent with no identifier'));
    expect(text).toContain('    line 3: o · cus_a · 3 units · sent 2026-01-10T14:45:00Z · 1 were counted under it (line 2)');
    expect(text).toContain('Not checked:\n  - Whether all usage was sent');
  });
});
