import { describe, expect, it } from 'vitest';
import { applyPreviousReport, formatAssurance, formatAssuranceMarkdown, parseLedger, type AssuranceReport } from '../src/index.js';
import { reconcileRevenue } from './known.js';

// A finding marked fixed by correcting the usage is reopened only when the provider's own count still disagrees:
// a resend made outside the send log never shows in the recording, so the event layer alone can't judge it.
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const usage = parseLedger('id,customer,quantity,timestamp\ne1,acme,600,2026-01-10T00:00:00Z\ne2,acme,400,2026-01-11T00:00:00Z\n', 'ledger.csv');
const run = (providerTotals?: Record<string, string>) => reconcileRevenue({
  period, plan, aggregation: 'sum', usage, detectedAt: '2026-01-20T00:00:00Z', unit: 'tokens',
  ...(providerTotals ? { providerTotals, providerSource: 'provider.csv' } : {}),
});
const markedFixed = (r: AssuranceReport): AssuranceReport => ({
  ...r, discrepancies: r.discrepancies.map((d) => ({ ...d, status: 'resolved' as const, resolution: { kind: 'usage_corrected' as const } })),
});

describe('reopening fixes that did not take', () => {
  it('reopens a usage correction when the provider still counts less than the ledger', () => {
    const before = run({ acme: '600' });
    expect(before.discrepancies).toHaveLength(1);
    const after = applyPreviousReport(run({ acme: '600' }), markedFixed(before));
    const d = after.discrepancies[0]!;
    expect(d.status).toBe('open');
    expect(d.resolution).toBeUndefined();
    expect(d.reopened).toEqual({ resolution: 'usage_corrected', reason: 'Marked resolved (usage corrected), but the provider still counts 600 tokens against 1000 in your records: the correction has not reached the bill.' });
    expect(after.reopened).toEqual([d.id]);
    expect(formatAssurance(after)).toMatch(/Marked fixed, but the bill is still wrong \(1\):\n {2}acme · 40\.00 USD not billed · Marked resolved/);
    expect(formatAssurance(after)).toContain('· REOPENED');
    expect(formatAssuranceMarkdown(after)).toMatch(/\*\*1 marked fixed, but the bill is still wrong:\*\*\n\n- acme \(40\.00 USD not billed\): Marked resolved/);
  });

  it('a customer billed too much is said to be over-billed, never "not billed"', () => {
    const before = run({ acme: '1400' });
    const after = applyPreviousReport(run({ acme: '1400' }), markedFixed(before));
    expect(after.reopened).toHaveLength(1);
    const text = formatAssurance(after);
    expect(text).toMatch(/Marked fixed, but the bill is still wrong \(1\):\n {2}acme · 40\.00 USD over-billed, potential · Marked resolved/);
    expect(text).not.toContain('still not billed');
    const md = formatAssuranceMarkdown(after);
    expect(md).toMatch(/- acme \(40\.00 USD over-billed, potential\): Marked resolved/);
    expect(md).not.toContain('still not billed');
  });

  it('keeps it resolved once the provider\'s count matches, and other resolutions are never reopened', () => {
    const before = run({ acme: '600' });
    // A finding still produced by another layer, while the provider now counts everything: the fix landed.
    const landed = run({ acme: '600' });
    landed.customers[0]!.billedUsage = '1000';
    expect(applyPreviousReport(landed, markedFixed(before)).discrepancies[0]!.status).toBe('resolved');
    // Billed by hand: the usage layer keeps differing by design.
    const invoiced = { ...before, discrepancies: before.discrepancies.map((d) => ({ ...d, status: 'resolved' as const, resolution: { kind: 'invoiced' as const } })) };
    const r = applyPreviousReport(run({ acme: '600' }), invoiced);
    expect(r.discrepancies[0]!.status).toBe('resolved');
    expect(r.reopened).toBeUndefined();
  });

  it('without provider usage it can\'t tell: stays resolved, with a warning saying what would check it', () => {
    // Only a recording: e2 was never sent (as far as the send log knows; a resend by hand would not show there).
    const recordingOnly = () => reconcileRevenue({
      period, plan, aggregation: 'sum', usage, detectedAt: '2026-01-20T00:00:00Z',
      submitted: [{ id: 'e1', customer: 'acme', quantity: '600', timestamp: '2026-01-10T00:00:00Z', status: 'counted', message: 'counted' }], submittedSource: 'send.jsonl',
    });
    const before = recordingOnly();
    expect(before.discrepancies.map((d) => d.cause)).toEqual(['never_sent']);
    const r = applyPreviousReport(recordingOnly(), markedFixed(before));
    expect(r.discrepancies[0]!.status).toBe('resolved');
    expect(r.warnings.join('\n')).toMatch(/marked resolved \(usage corrected\) but is still found, and this run has no usage from the provider/);
  });
});
