import { describe, expect, it } from 'vitest';
import { coverageOf, coverageSummary, exposureFromReport, exposureOf, formatAssurance, formatAssuranceMarkdown, parseLedger, parseTestFile, submittedFromRecording, type AssuranceInput, type ExposureFinding, type NormalizedInvoice, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const now = new Date('2026-02-03T00:00:00Z');
let n = 0;
const f = (over: Partial<ExposureFinding>): ExposureFinding => ({
  id: `disc_${(n++).toString(16).padStart(16, '0')}`, customer: 'acme', period, category: 'missing_usage', confidence: 'confirmed',
  amountMinor: 1000, currency: 'usd', status: 'open', ...over,
});

describe('outcomes of settled findings', () => {
  const e = exposureOf([
    f({ status: 'resolved', resolution: 'usage_corrected', amountMinor: 4_000, recoveredMinor: 4_000 }),
    f({ status: 'resolved', resolution: 'usage_corrected', amountMinor: 1_000, recoveredMinor: 900 }),
    f({ status: 'resolved', resolution: 'invoiced', amountMinor: 2_500, recoveredMinor: 2_500, recoveredRef: 'ii_1' }),
    // Over-billing cancelled before the invoice: nobody was billed for it, and it is no revenue.
    f({ status: 'resolved', resolution: 'usage_corrected', amountMinor: -5_000, recoveredMinor: 5_000 }),
    f({ status: 'resolved', resolution: 'invoiced', amountMinor: -60, recoveredMinor: 60, recoveredRef: 'in_9' }),
    f({ status: 'resolved', resolution: 'credited', amountMinor: -700, recoveredMinor: 700, recoveredRef: 'cn_1' }),
    f({ status: 'resolved', resolution: 'written_off', amountMinor: 300 }),
    // A potential finding written off is never counted as confirmed money.
    f({ status: 'resolved', resolution: 'written_off', amountMinor: 9_999, confidence: 'potential' }),
    f({ status: 'resolved', resolution: 'not_an_issue', amountMinor: 5_000, confidence: 'potential' }),
    f({ status: 'ignored', amountMinor: 50 }),
    f({ amountMinor: 1_234 }),
  ], { currency: 'usd', now });

  it('reports prevented, billed after, credited and written off separately, in exact minor units', () => {
    expect(e.outcomes).toEqual({
      prevented: { minor: 4_900, count: 2 },
      overPrevented: { minor: 5_000, count: 1 },
      billedAfter: { minor: 2_500, count: 2 },
      credited: { minor: 700, count: 1 },
      writtenOff: { minor: 300, count: 2 },
      falsePositive: 1,
      ignored: 1,
    });
  });

  it('recovered is prevented plus billed after, and never over-billing that was stopped', () => {
    expect(e.recoveredMinor).toBe(4_900 + 2_500);
    expect(e.refundedMinor).toBe(700);
    expect(e.openCount).toBe(1);
    expect(e.revenueAtRisk.confirmedMinor).toBe(1_234);
  });

  it('settled findings carried in a report are counted by the CLI too', () => {
    const report = {
      currency: 'usd',
      discrepancies: [
        { id: 'disc_00000000000000aa', customer: 'a', period, category: 'missing_usage', confidence: 'confirmed', impact: { amountMinor: 500, currency: 'usd' }, status: 'resolved', resolution: { kind: 'usage_corrected', recoveredMinor: 500 } },
      ],
    } as unknown as Parameters<typeof exposureFromReport>[0];
    expect(exposureFromReport(report, now).outcomes.prevented).toEqual({ minor: 500, count: 1 });
  });
});

describe('chain coverage', () => {
  const file = parseTestFile({
    version: 1,
    meter: { eventName: 'api_calls', profile: 'stripe' },
    plans: { std: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } },
  });
  const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
  const T = '2026-01-10T12:00:00Z';
  const usage = parseLedger(['id,customer,quantity,timestamp', `e1,cus_a,5,${T}`].join('\n'), 'ledger.csv');
  const rec: RecordedEvent = { id: 'e1', customer: 'cus_a', eventName: 'api_calls', quantity: '5', timestamp: T, receivedAt: T };
  const base = (over: Partial<AssuranceInput>): AssuranceInput => ({ period, plan, aggregation: 'sum', usage, detectedAt: T, ...over });
  const invoice: NormalizedInvoice = { id: 'in_1', customer: 'cus_a', status: 'paid', period, currency: 'usd', totalMinor: 50, source: 'invoices.json', lines: [{ id: 'l1', kind: 'usage', quantity: '5', amountMinor: 50 }] };

  it('a ledger alone checks nothing', () => {
    const c = coverageOf(reconcileRevenue(base({})));
    expect(c.checks.map((k) => k.state)).toEqual(['not_checked', 'not_checked', 'not_checked', 'not_checked']);
    expect(coverageSummary(c)).toBe('0 of 4 links checked');
  });

  it('a send log alone checks the first link, and the count only in part (a prediction)', () => {
    const c = coverageOf(reconcileRevenue(base({ submitted: submittedFromRecording(file, [rec], period, 'rec.jsonl'), submittedSource: 'rec.jsonl' })));
    expect(c.checks.map((k) => [k.key, k.state])).toEqual([['sent', 'checked'], ['counted', 'partial'], ['invoiced', 'not_checked'], ['close', 'not_checked']]);
    expect(coverageSummary(c)).toBe('1 of 4 links checked, 1 in part');
  });

  it('send log, provider totals, invoices and the close: every link', () => {
    const r = reconcileRevenue(base({
      submitted: submittedFromRecording(file, [rec], period, 'rec.jsonl'), submittedSource: 'rec.jsonl',
      providerTotals: { cus_a: '5' }, providerSource: 'Stripe meter mtr_1', invoices: [invoice], invoicesSource: 'invoices.json',
    }));
    const c = coverageOf({ ...r, close: { closesAt: '2026-02-01T01:00:00Z', provider: 'stripe' } as never });
    expect(c).toMatchObject({ checked: 4, partial: 0, of: 4 });
    expect(c.checks[1]!.detail).toBe('Stripe meter mtr_1');
    r.coverage = c;
    expect(formatAssurance(r)).toContain('Chain coverage: 4 of 4 links checked');
    expect(formatAssuranceMarkdown(r)).toContain('**Chain coverage: 4 of 4 links checked**');
  });

  it('a send log without matching identifiers is compared in totals only', () => {
    const noIds = parseLedger(['customer,quantity,timestamp', `cus_a,5,${T}`].join('\n'), 'ledger.csv');
    const c = coverageOf(reconcileRevenue(base({ usage: noIds, submitted: submittedFromRecording(file, [rec], period, 'rec.jsonl'), submittedSource: 'rec.jsonl' })));
    expect(c.checks[0]).toMatchObject({ key: 'sent', state: 'partial' });
  });
});
