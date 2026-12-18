import { describe, expect, it } from 'vitest';
import { parseLedger, parseTestFile, submittedFromRecording, type NormalizedInvoice, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

// One period, two events for cus_a: e1 on time, e2 sent two hours after the invoice closed (grace 1 hour).
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
const LATE = '2026-02-01T02:00:00Z';
const usage = parseLedger(['id,customer,quantity,timestamp', `e1,cus_a,1100,${T}`, `e2,cus_a,700,2026-01-20T12:00:00Z`].join('\n'), 'ledger.csv');
const rec = (id: string, quantity: string, ts: string, receivedAt: string): RecordedEvent => ({ id, customer: 'cus_a', eventName: 'api', quantity, timestamp: ts, receivedAt });
const sent = [rec('e1', '1100', T, T), rec('e2', '700', '2026-01-20T12:00:00Z', LATE)];
const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const invoice = (qty: number): NormalizedInvoice => ({ id: 'in_1', customer: 'cus_a', status: 'open', period, currency: 'usd', totalMinor: qty * 10, source: 'invoices.json', lines: [{ id: 'l1', kind: 'usage', quantity: String(qty), amountMinor: qty * 10 }] });

function run(profile: 'stripe' | 'polar' | 'lago', over: { providerTotals?: Record<string, string>; invoices?: NormalizedInvoice[]; events?: RecordedEvent[] } = {}) {
  const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile, lateArrivalGraceSeconds: 3600 }, plans: { std: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } } });
  const lateEvents = profile === 'stripe' ? 'counted_not_billed' : profile === 'polar' ? 'billed_next_period' : 'not_counted';
  return reconcileRevenue({
    period, plan, aggregation: 'sum', usage, detectedAt: '2026-02-03T00:00:00Z',
    submitted: submittedFromRecording(file, over.events ?? sent, period, 'sent.jsonl'), submittedSource: 'sent.jsonl',
    rules: { provider: profile, maxEventAgeDays: 35, cancelWindowHours: null, lateArrivalGraceSeconds: 3600, lateEvents },
    ...(over.providerTotals ? { providerTotals: over.providerTotals, providerSource: 'meter' } : {}),
    ...(over.invoices ? { invoices: over.invoices, invoicesSource: 'invoices.json' } : {}),
  });
}
const summary = (r: ReturnType<typeof run>) => r.discrepancies.map((d) => [d.category, d.confidence, d.cause, d.impact.amountMinor]);

describe('late events, counted but not billed (Stripe, OpenMeter)', () => {
  it('meter counts it, invoice does not: ONE confirmed finding, no invoice-quantity or unexplained duplicate', () => {
    const r = run('stripe', { providerTotals: { cus_a: '1800' }, invoices: [invoice(1100)] });
    expect(summary(r)).toEqual([['delayed_usage', 'confirmed', 'late_not_invoiced', 7000]]);
    const d = r.discrepancies[0]!;
    expect(d.title).toContain('reached Stripe after this period\'s invoice was finalized');
    expect(d.evidence.some((e) => e.kind === 'invoice' && e.detail.includes('bills 1100 units; the provider counted 1800'))).toBe(true);
    expect(r.summary.confirmedUnderBilledMinor).toBe(7000);
  });

  it('the invoice short by more than the late events: they are confirmed, the rest is still an invoice finding', () => {
    const r = run('stripe', { providerTotals: { cus_a: '1800' }, invoices: [invoice(1000)] });
    expect(summary(r)).toEqual([['delayed_usage', 'confirmed', 'late_not_invoiced', 7000], ['invoice_quantity', 'confirmed', 'invoice_quantity', 1000]]);
  });

  it('the invoice short by less than the late events: it bills some of them, and what it lacks is said once', () => {
    const r = run('stripe', { providerTotals: { cus_a: '1800' }, invoices: [invoice(1500)] });
    // Before: 70.00 potential beside the 30.00, for units that are partly the same and partly billed.
    expect(summary(r)).toEqual([['invoice_quantity', 'confirmed', 'invoice_quantity', 3000]]);
    expect(r.discrepancies[0]!.evidence.map((e) => e.detail).join('\n')).toContain('1 event (700 units) arrived after the invoice was closed, by the send log: that may be why it is short');
  });

  it('the invoice bills everything that was counted, the late events with it: nothing is unbilled (before: 70.00 potential)', () => {
    for (const status of ['open', 'draft']) {
      const r = run('stripe', { providerTotals: { cus_a: '1800' }, invoices: [{ ...invoice(1800), status }] });
      expect(summary(r)).toEqual([]);
      expect(r.warnings.join('\n')).toContain('arrived after the invoice was closed, and the invoice bills it, in part or in full (events by customer: cus_a: 1)');
    }
  });

  it('the cause group counts the late events, not the customers they belong to', () => {
    // Three late events for two customers. The title used to read "2 events": the number of customers.
    const ledger = parseLedger(['id,customer,quantity,timestamp', `a1,cus_a,100,${T}`, `a2,cus_a,200,${T}`, `b1,cus_b,300,${T}`].join('\n'), 'ledger.csv');
    const late = (id: string, customer: string, quantity: string): RecordedEvent => ({ id, customer, eventName: 'api', quantity, timestamp: T, receivedAt: LATE });
    const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe', lateArrivalGraceSeconds: 3600 }, plans: { std: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } } });
    const r = reconcileRevenue({
      period, plan, aggregation: 'sum', usage: ledger, detectedAt: '2026-02-03T00:00:00Z',
      submitted: submittedFromRecording(file, [late('a1', 'cus_a', '100'), late('a2', 'cus_a', '200'), late('b1', 'cus_b', '300')], period, 'sent.jsonl'), submittedSource: 'sent.jsonl',
      rules: { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: null, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' },
    });
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]).toMatchObject({ cause: 'late_not_invoiced', findings: 3, customers: 2 });
    expect(r.groups[0]!.title).toBe('3 events reached the provider after the invoice was finalized: counted, but not billed across 2 customers');
  });

  it('without invoices it stays potential, and the meter total including it is no unexplained difference', () => {
    expect(summary(run('stripe', { providerTotals: { cus_a: '1800' } }))).toEqual([['delayed_usage', 'potential', 'late_not_invoiced', 7000]]);
  });
});

describe('a late event that was sent more than once (2026-12-16 review)', () => {
  // The first answer was lost, or an error: the sender tried again, and one attempt was taken after the invoice closed.
  const twice = { resent: [...sent, rec('e2', '700', '2026-01-20T12:00:00Z', '2026-02-01T02:01:00Z')], 'a 503 first': [sent[0]!, { ...sent[1]!, receivedAt: '2026-02-01T01:59:00Z', answer: { status: 503 } } as RecordedEvent, sent[1]!] };
  for (const [name, events] of Object.entries(twice)) {
    it(`${name}: still one event, not billed once`, () => {
      expect(summary(run('stripe', { providerTotals: { cus_a: '1800' }, invoices: [invoice(1100)], events }))).toEqual([['delayed_usage', 'confirmed', 'late_not_invoiced', 7000]]);
      expect(summary(run('stripe', { providerTotals: { cus_a: '1800' }, invoices: [invoice(1800)], events }))).toEqual([]);
      const next = run('polar', { providerTotals: { cus_a: '1800' }, events });
      expect(summary(next)).toEqual([]);
      expect(next.notChecked.join(' ')).toContain('1 event reached Polar after this period\'s invoice');
    });
  }
});

describe('late events billed on the next invoice (Polar)', () => {
  it('are not lost, so not findings; the report says to check the next invoice', () => {
    const r = run('polar', { providerTotals: { cus_a: '1800' } });
    expect(r.discrepancies).toEqual([]);
    expect(r.notChecked.join(' ')).toContain('1 event reached Polar after this period\'s invoice: it bills it on the next invoice');
  });
});

describe('late events in neither total (Lago, and the default)', () => {
  it('are unchanged: a potential loss that the provider total confirms', () => {
    const r = run('lago', { providerTotals: { cus_a: '1100' } });
    expect(summary(r)).toEqual([['delayed_usage', 'confirmed', 'dropped:late', 7000]]);
  });
});
