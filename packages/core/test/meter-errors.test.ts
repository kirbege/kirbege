import { describe, expect, it } from 'vitest';
import { applyMeterRejections, causeInfo, meterRejectionNotes, parseLedger, parseRecording, parseStripeMeterErrors, parseTestFile, submittedFromRecording, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

// The shape of a fetched v1.billing.meter.error_report_triggered event, from Stripe's documentation.
const report = (samples: { id: string; code: string; message?: string }[], extra: Record<string, unknown> = {}) => ({
  id: 'evt_test_1', object: 'v2.core.event', type: 'v1.billing.meter.error_report_triggered', created: '2026-01-10T12:01:00Z',
  related_object: { id: 'mtr_123', type: 'billing.meter', url: '/v1/billing/meters/mtr_123' },
  data: {
    developer_message_summary: `There are ${samples.length} invalid events`,
    reason: {
      error_count: samples.length,
      error_types: [...new Set(samples.map((s) => s.code))].map((code) => ({
        code, error_count: samples.filter((s) => s.code === code).length,
        sample_errors: samples.filter((s) => s.code === code).map((s) => ({ error_message: s.message ?? 'invalid', request: { identifier: s.id, idempotency_key: `idem_${s.id}` } })),
      })),
      ...extra,
    },
    validation_start: '2026-01-10T12:00:00Z', validation_end: '2026-01-10T12:00:10Z',
  },
});

describe('parsing Stripe meter error reports', () => {
  it('reads events, arrays and JSON Lines; counts by code; keeps sample identifiers', () => {
    const one = report([{ id: 'e2', code: 'meter_event_customer_not_found', message: 'No customer cus_gone' }, { id: 'e3', code: 'meter_event_invalid_value' }]);
    for (const text of [JSON.stringify(one), JSON.stringify([one]), JSON.stringify({ data: [one] }), JSON.stringify(one) + '\n']) {
      const r = parseStripeMeterErrors(text, 'errors.json');
      expect(r.reports).toBe(1);
      expect(r.total).toBe(2);
      expect(r.byCode).toEqual({ meter_event_customer_not_found: 1, meter_event_invalid_value: 1 });
      expect(r.rejections.map((x) => [x.identifier, x.code])).toEqual([['e2', 'meter_event_customer_not_found'], ['e3', 'meter_event_invalid_value']]);
      expect(r.rejections[0]).toMatchObject({ message: 'No customer cus_gone', reportedUpTo: '2026-01-10T12:00:10Z', meter: 'mtr_123' });
      expect(r.window).toEqual({ start: '2026-01-10T12:00:00Z', end: '2026-01-10T12:00:10Z' });
    }
  });

  it('counts errors beyond the samples, and skips events of other types', () => {
    const big = report([{ id: 'e2', code: 'no_meter' }]);
    big.data.reason.error_count = 40;
    (big.data.reason.error_types[0] as { error_count: number }).error_count = 40;
    const r = parseStripeMeterErrors(JSON.stringify([big, { type: 'invoice.paid', data: {} }]));
    expect(r).toMatchObject({ reports: 1, total: 40, skipped: 1 });
    expect(r.rejections).toHaveLength(1);
    const notes = meterRejectionNotes(r, null);
    expect(notes.warnings.join(' ')).toContain('1 of 40 invalid events have an identifier');
  });

  it('reads a CSV export of invalid events (identifier, error_code)', () => {
    const r = parseStripeMeterErrors('identifier,error_code,error_message\ne2,timestamp_too_far_in_past,"too old, 40 days"\n,no_meter,\n', 'invalid.csv');
    expect(r.total).toBe(2);
    expect(r.rejections.map((x) => x.identifier)).toEqual(['e2', null]);
    expect(r.rejections[0]!.message).toBe('too old, 40 days');
    expect(() => parseStripeMeterErrors('identifier,foo\ne1,x', 'x.csv')).toThrow(/error code column/);
  });
});

describe('rejected events in reconciliation', () => {
  const file = parseTestFile({
    version: 1,
    meter: { eventName: 'api_calls', profile: 'stripe' },
    plans: { std: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } },
  });
  const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const T = '2026-01-10T12:00:00Z';
  const usage = parseLedger(['id,customer,quantity,timestamp', `e1,cus_a,5,${T}`, `e2,cus_a,7,${T}`].join('\n'), 'ledger.csv');
  const rec = (id: string, receivedAt = T): RecordedEvent => ({ id, customer: 'cus_a', eventName: 'api_calls', quantity: id === 'e1' ? '5' : '7', timestamp: T, receivedAt });
  const errors = parseStripeMeterErrors(JSON.stringify(report([{ id: 'e2', code: 'meter_event_customer_not_found', message: 'No such customer' }, { id: 'zz', code: 'no_meter' }])), 'errors.json');

  it('Kirbege\'s model predicts both events counted, so nothing is found without the report', () => {
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage, detectedAt: T, submitted: submittedFromRecording(file, [rec('e1'), rec('e2')], period, 'rec.jsonl') });
    expect(r.discrepancies).toEqual([]);
  });

  it('with Stripe\'s report, the rejected event is confirmed missing, with Stripe as the evidence', () => {
    const match = applyMeterRejections(submittedFromRecording(file, [rec('e1'), rec('e2')], period, 'rec.jsonl'), errors);
    expect(match.matched).toBe(1);
    expect(match.unmatched).toEqual(['zz']);
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage, detectedAt: T, submitted: match.submitted, submittedSource: 'rec.jsonl' });
    expect(r.discrepancies).toHaveLength(1);
    const d = r.discrepancies[0]!;
    expect(d).toMatchObject({ customer: 'cus_a', category: 'missing_usage', confidence: 'confirmed', units: '7', cause: 'dropped:rejected:stripe:meter_event_customer_not_found' });
    expect(d.impact.amountMinor).toBe(70);
    expect(d.title).toContain('the provider rejected it (meter_event_customer_not_found)');
    expect(d.evidence.map((e) => e.kind)).toContain('provider_rejected');
    expect(d.evidence.map((e) => e.kind)).not.toContain('model');
    expect(r.summary.confirmedUnderBilledMinor).toBe(70);
    expect(causeInfo(d.cause).label).toBe('events were rejected by Stripe: the customer does not exist in Stripe');
    expect(d.recovery.action).not.toBe('investigate');
  });

  it('a resend after the report\'s window is not marked, and the finding is not confirmed: Stripe may have accepted it', () => {
    const match = applyMeterRejections(submittedFromRecording(file, [rec('e1'), rec('e2'), rec('e2', '2026-01-11T09:00:00Z')], period, 'rec.jsonl'), errors);
    expect(match.matched).toBe(1);
    // The model still calls the resend a duplicate of the first attempt; that is its prediction, not Stripe's.
    expect(match.submitted.map((e) => e.status)).toEqual(['counted', 'rejected', 'duplicate']);
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage, detectedAt: T, submitted: match.submitted });
    expect(r.discrepancies.map((d) => d.confidence)).toEqual(['potential']);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
  });

  it('a list without times marks as many sends as it lists: a resend it does not list may have been accepted (2026-12-16 review)', () => {
    const csv = (rows: number) => parseStripeMeterErrors(`identifier,error_code\n${'e2,meter_event_customer_not_found\n'.repeat(rows)}`, 'invalid.csv');
    // In the log's order or not, the first to arrive is the one that was rejected.
    const sent = submittedFromRecording(file, [rec('e1'), rec('e2'), rec('e2', '2026-01-11T09:00:00Z')], period, 'rec.jsonl');
    for (const log of [sent, [...sent].reverse()]) {
      const once = applyMeterRejections(log, csv(1));
      expect([once.matched, once.submitted.filter((e) => e.status === 'rejected').map((e) => e.receivedAt)]).toEqual([1, [T]]);
      const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage, detectedAt: T, submitted: once.submitted });
      expect([r.discrepancies.map((d) => d.confidence), r.summary.confirmedUnderBilledMinor]).toEqual([['potential'], 0]);
    }
    const both = applyMeterRejections(sent, csv(2));
    expect(both.matched).toBe(2);
    expect(reconcileRevenue({ period, plan, aggregation: 'sum', usage, detectedAt: T, submitted: both.submitted }).summary.confirmedUnderBilledMinor).toBe(70);
  });

  it('too-old events are not offered for resending', () => {
    const old = parseStripeMeterErrors('identifier,error_code\ne2,timestamp_too_far_in_past\n');
    const match = applyMeterRejections(submittedFromRecording(file, [rec('e1'), rec('e2')], period, 'rec.jsonl'), old);
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage, detectedAt: T, submitted: match.submitted, rules: { provider: 'stripe', graceSeconds: 3600 } as never });
    const d = r.discrepancies[0]!;
    expect(d.category).toBe('delayed_usage');
    expect(d.recovery.action).not.toBe('resend');
  });
});

describe('requests the send log records as refused', () => {
  const file = parseTestFile({
    version: 1,
    meter: { eventName: 'api_calls', profile: 'stripe' },
    plans: { std: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } },
  });
  const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const T = '2026-01-10T12:00:00Z';
  const usage = parseLedger(['id,customer,quantity,timestamp', `e1,cus_a,5,${T}`, `e2,cus_a,7,${T}`].join('\n'), 'ledger.csv');
  const line = (id: string, extra: Record<string, unknown> = {}) => JSON.stringify({ provider: 'stripe', sentAt: T, ...extra, body: { event_name: 'api_calls', identifier: id, timestamp: String(Date.parse(T) / 1000), payload: { stripe_customer_id: 'cus_a', value: id === 'e1' ? '5' : '7' } } });
  const log = `${line('e1')}\n${line('e2', { outcome: 'rejected', status: 404 })}\n`;

  it('are dropped by default, as before', () => {
    expect(parseRecording(log, 'sent.jsonl').map((e) => e.id)).toEqual(['e1']);
  });

  it('with keepRefused, become a confirmed "sent, refused" finding with the send log as evidence, not "never sent"', () => {
    const recorded = parseRecording(log, 'sent.jsonl', { keepRefused: true });
    expect(recorded[1]!.refused).toEqual({ outcome: 'rejected', status: 404, ref: 'sent.jsonl:2' });
    const submitted = submittedFromRecording(file, recorded, period, 'sent.jsonl');
    expect(submitted.map((e) => [e.id, e.status, e.reason])).toEqual([['e1', 'counted', undefined], ['e2', 'rejected', 'http:404']]);
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage, detectedAt: T, submitted, submittedSource: 'sent.jsonl' });
    expect(r.discrepancies).toHaveLength(1);
    const d = r.discrepancies[0]!;
    expect(d).toMatchObject({ confidence: 'confirmed', cause: 'dropped:rejected:http:404', units: '7' });
    expect(d.impact.amountMinor).toBe(70);
    expect(d.title).toContain('the provider rejected it (HTTP 404)');
    expect(d.evidence.find((e) => e.kind === 'provider_rejected')?.detail).toContain('answered the request with an error');
    expect(causeInfo(d.cause).label).toBe('events were refused by the provider when sent (HTTP 404)');
    // A 4xx is about the event, and a 429 is not. A 5xx, a timeout or a conflict does not say whether it was counted.
    expect(causeInfo(d.cause).advice).toContain('fix it and send the events again');
    for (const status of [503, 408, 409]) {
      const advice = causeInfo(`dropped:rejected:http:${status}`).advice;
      expect(advice).toContain('does not say whether the event was counted');
      expect(advice).not.toContain('customer ID');
    }
    expect(causeInfo('dropped:rejected:http:429').advice).toContain('limiting requests');
    expect(causeInfo('dropped:rejected:http:429').advice).toContain('Nothing is wrong with the events');
  });
});
