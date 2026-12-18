import { describe, expect, it } from 'vitest';
import { exposureOf, recoveryPath, RECOVERY_PATHS, type ExposureFinding } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const now = new Date('2026-02-01T00:20:00Z');
let n = 0;
const f = (over: Partial<ExposureFinding>): ExposureFinding => ({
  id: `disc_${(n++).toString(16).padStart(16, '0')}`, customer: 'acme', period, category: 'missing_usage', confidence: 'confirmed',
  amountMinor: 1000, currency: 'usd', status: 'open', ...over,
});

describe('recovery paths', () => {
  it('puts each finding on the path its confidence, money and deadline allow', () => {
    expect(recoveryPath({ confidence: 'confirmed', amountMinor: 100, action: 'resend', deadline: '2026-02-01T01:00:00Z' }, now)).toBe('before_close');
    expect(recoveryPath({ confidence: 'confirmed', amountMinor: -100, action: 'cancel', deadline: '2026-02-01T01:00:00Z' }, now)).toBe('before_close');
    // The same finding an hour later: the invoice has closed.
    expect(recoveryPath({ confidence: 'confirmed', amountMinor: 100, action: 'resend', deadline: '2026-02-01T01:00:00Z' }, new Date('2026-02-01T01:00:00Z'))).toBe('manual');
    expect(recoveryPath({ confidence: 'confirmed', amountMinor: -100, action: 'cancel', deadline: '2026-02-01T01:00:00Z' }, new Date('2026-02-01T02:00:00Z'))).toBe('credit');
    expect(recoveryPath({ confidence: 'confirmed', amountMinor: 100, action: 'invoice_item' }, now)).toBe('manual');
    expect(recoveryPath({ confidence: 'confirmed', amountMinor: -100, action: 'credit' }, now)).toBe('credit');
    // Never acted on before it is confirmed, however close the deadline.
    expect(recoveryPath({ confidence: 'potential', amountMinor: 100, action: 'resend', deadline: '2026-02-01T01:00:00Z' }, now)).toBe('investigate');
    expect(recoveryPath({ confidence: 'investigate', amountMinor: 100 }, now)).toBe('investigate');
    expect(recoveryPath({ confidence: 'confirmed', amountMinor: 0, action: 'none' }, now)).toBe('other');
    expect(recoveryPath({ confidence: 'confirmed', amountMinor: null, action: 'fix_setup' }, now)).toBe('other');
  });
});

describe('revenue at risk', () => {
  const findings = [
    f({ amountMinor: 10_000, action: 'resend', deadline: '2026-02-01T01:00:00Z', provider: 'stripe' }),
    f({ amountMinor: 20_000, action: 'invoice_item', category: 'delayed_usage', customer: 'cove', provider: 'stripe' }),
    f({ amountMinor: -12_000, action: 'credit', category: 'pricing', customer: 'bolt', provider: 'stripe' }),
    f({ amountMinor: -18_000, confidence: 'potential', action: 'credit', category: 'duplicate_usage', customer: 'bolt', provider: 'stripe' }),
    f({ amountMinor: 5_000, confidence: 'potential', action: 'resend', deadline: '2026-02-01T01:00:00Z', provider: 'stripe' }),
    f({ amountMinor: 7_777, confidence: 'investigate', action: 'investigate', category: 'unexplained_difference', customer: 'dune' }),
    f({ amountMinor: 3_000, status: 'resolved', resolution: 'invoiced', recoveredMinor: 3_000, recoveredRef: 'ii_1' }),
    f({ amountMinor: -400, status: 'resolved', resolution: 'credited', recoveredMinor: 400, recoveredRef: 'cn_1' }),
    f({ amountMinor: 900, status: 'ignored' }),
    f({ amountMinor: 999, currency: 'eur' }),
  ];
  const e = exposureOf(findings, { currency: 'USD', now });

  it('keeps confirmed and potential apart, and never counts "to investigate" money', () => {
    expect(e.confirmed).toEqual({ underMinor: 30_000, overMinor: 12_000, count: 3 });
    expect(e.potential).toEqual({ underMinor: 5_000, overMinor: 18_000, count: 2 });
    expect(e.revenueAtRisk).toEqual({ confirmedMinor: 30_000, potentialMinor: 5_000 });
    expect(e.investigateCount).toBe(1);
    expect(e.paths.investigate).toEqual({ underMinor: 5_000, overMinor: 18_000, count: 3 });
  });

  it('sizes "to investigate" findings apart, so a project with nothing else does not read as nothing found', () => {
    expect(e.investigate).toEqual({ underMinor: 7_777, overMinor: 0, count: 1 });
    const only = exposureOf([
      f({ amountMinor: 4_200, confidence: 'investigate', action: 'investigate', category: 'unexplained_difference', customer: 'dune' }),
      f({ amountMinor: -900, confidence: 'investigate', action: 'investigate', category: 'unexplained_difference', customer: 'elm' }),
      f({ amountMinor: null, confidence: 'investigate', action: 'investigate', category: 'unmapped_customer', customer: 'fir' }),
    ], { currency: 'usd', now });
    // A size in each direction, never netted, and the finding without an amount is still counted.
    expect(only.investigate).toEqual({ underMinor: 4_200, overMinor: 900, count: 3 });
    expect(only.investigateCount).toBe(3);
    // None of it is money at risk, on any total, path or breakdown.
    expect(only.revenueAtRisk).toEqual({ confirmedMinor: 0, potentialMinor: 0 });
    expect(only.confirmed).toEqual({ underMinor: 0, overMinor: 0, count: 0 });
    expect(only.potential).toEqual({ underMinor: 0, overMinor: 0, count: 0 });
    expect(only.paths.investigate).toEqual({ underMinor: 0, overMinor: 0, count: 3 });
    expect(only.byCategory).toEqual([]);
    expect(only.byProvider).toEqual([]);
    expect(only.openCount).toBe(3);
  });

  it('places every open finding on exactly one path, and the paths add up to the totals', () => {
    expect(e.paths.before_close).toEqual({ underMinor: 10_000, overMinor: 0, count: 1, nextDeadline: '2026-02-01T01:00:00Z' });
    expect(e.paths.manual).toEqual({ underMinor: 20_000, overMinor: 0, count: 1 });
    expect(e.paths.credit).toEqual({ underMinor: 0, overMinor: 12_000, count: 1 });
    const sum = (k: 'underMinor' | 'overMinor' | 'count') => RECOVERY_PATHS.reduce((s, p) => s + e.paths[p][k], 0);
    expect(sum('count')).toBe(e.openCount);
    expect(sum('underMinor')).toBe(e.confirmed.underMinor + e.potential.underMinor);
    expect(sum('overMinor')).toBe(e.confirmed.overMinor + e.potential.overMinor);
  });

  it('counts settled money as recovered or refunded, and leaves other currencies out', () => {
    expect(e.recoveredMinor).toBe(3_000);
    expect(e.refundedMinor).toBe(400);
    expect(e.otherCurrency).toBe(1);
    expect(e.openCount).toBe(6);
    expect(e.customers).toBe(4);
    expect(e.periods).toBe(1);
  });

  it('breaks the money down by category and provider, largest confirmed first', () => {
    // To-investigate findings carry no money, so they are counted (investigateCount), not broken down.
    expect(e.byCategory.map((c) => c.category)).toEqual(['delayed_usage', 'pricing', 'missing_usage', 'duplicate_usage']);
    expect(e.byCategory[2]).toEqual({ category: 'missing_usage', confirmed: { underMinor: 10_000, overMinor: 0, count: 1 }, potential: { underMinor: 5_000, overMinor: 0, count: 1 } });
    expect(e.byProvider.map((p) => [p.provider, p.confirmed.underMinor, p.potential.overMinor])).toEqual([['stripe', 30_000, 18_000]]);
  });

  it('counts a finding once, however many runs report it', () => {
    const one = f({ amountMinor: 500, action: 'resend', deadline: '2026-02-01T01:00:00Z' });
    const twice = exposureOf([one, { ...one }, { ...one, amountMinor: 700 }], { currency: 'usd', now });
    expect(twice.confirmed).toEqual({ underMinor: 700, overMinor: 0, count: 1 }); // the latest evidence
    expect(twice.openCount).toBe(1);
  });

  it('adds integers only: no rounding drift over many small findings', () => {
    const many = Array.from({ length: 1000 }, () => f({ amountMinor: 1, action: 'invoice_item' }));
    expect(exposureOf(many, { currency: 'usd', now }).confirmed.underMinor).toBe(1000);
  });
});

describe('recovered money and its document', () => {
  it('counts billed after and credited only with a provider document, and reports the rest apart', async () => {
    const { exposureOf } = await import('../src/index.js');
    const base = { customer: 'c', period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, category: 'missing_usage', confidence: 'confirmed' as const, currency: 'usd', status: 'resolved' };
    const e = exposureOf([
      { ...base, id: 'a', amountMinor: 1000, resolution: 'invoiced', recoveredMinor: 1000, recoveredRef: 'ii_1' },
      { ...base, id: 'b', amountMinor: 500, resolution: 'invoiced', recoveredMinor: 500 },
      { ...base, id: 'c', amountMinor: -300, resolution: 'credited', recoveredMinor: 300 },
      { ...base, id: 'd', amountMinor: 200, resolution: 'usage_corrected', recoveredMinor: 200 },
    ], { currency: 'usd', now: new Date('2026-02-10T00:00:00Z') });
    expect(e.recoveredMinor).toBe(1200); // 1000 with its document + 200 corrected before the close
    expect(e.refundedMinor).toBe(0);
    expect(e.unevidencedMinor).toBe(800);
    // A credit does not settle usage nobody billed, nor does billing more settle over-billing.
    const wrong = exposureOf([
      { ...base, id: 'a', amountMinor: 1000, resolution: 'credited', recoveredMinor: 1000, recoveredRef: 'cn_1' },
      { ...base, id: 'b', amountMinor: -300, resolution: 'invoiced', recoveredMinor: 300, recoveredRef: 'ii_1' },
    ], { currency: 'usd', now: new Date('2026-02-10T00:00:00Z') });
    expect([wrong.recoveredMinor, wrong.refundedMinor, wrong.outcomes.billedAfter.minor, wrong.outcomes.credited.minor]).toEqual([0, 0, 0, 0]);
  });

  it('a credit on a finding with no amount, or an amount of nothing, counts with its document: it is not known to be usage that was not billed', async () => {
    // Before: counted nowhere, neither as credited nor as recovered (2026-12-16 code review).
    const { exposureOf } = await import('../src/index.js');
    const base = { customer: 'c', period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, category: 'duplicate_usage', confidence: 'confirmed' as const, currency: 'usd', status: 'resolved', resolution: 'credited' };
    const e = exposureOf([
      { ...base, id: 'a', amountMinor: null, recoveredMinor: 5000, recoveredRef: 'cn_1' },
      { ...base, id: 'b', amountMinor: 0, recoveredMinor: 700, recoveredRef: 'cn_2' },
      { ...base, id: 'c', amountMinor: null, recoveredMinor: 300 },
      { ...base, id: 'd', amountMinor: null, resolution: 'invoiced', recoveredMinor: 900, recoveredRef: 'ii_1' },
    ], { currency: 'usd', now: new Date('2026-02-10T00:00:00Z') });
    expect([e.refundedMinor, e.recoveredMinor, e.unevidencedMinor]).toEqual([5700, 900, 300]);
    expect([e.outcomes.credited, e.outcomes.billedAfter]).toEqual([{ minor: 5700, count: 3 }, { minor: 900, count: 1 }]);
  });
});
