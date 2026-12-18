/**
 * What every output says about itself (src/notice.ts), and the property behind it: Kirbege claims certainty only
 * when the provider's own data proves it. Given usage records alone, nothing is ever confirmed.
 */
import { describe, expect, it } from 'vitest';
import { buildCorrections, correctionsSummary, csvPreamble, DIAGNOSTIC_NOTICE, DIAGNOSTIC_NOTICE_SHORT, formatAssuranceMarkdown, parseLedger, type AssuranceReport, type Discrepancy } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const plan = { name: 'std', model: { currency: 'usd', includedUnits: 10, usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const ledger = parseLedger(['id,customer,quantity,timestamp', 'e1,cus_a,500,2026-01-10T12:00:00Z', 'e2,cus_b,40,2026-01-11T12:00:00Z'].join('\n'), 'ledger.csv');

describe('the diagnostic notice', () => {
  it('says what a finding is not, without promising anything', () => {
    expect(DIAGNOSTIC_NOTICE).toMatch(/not an accounting, legal or tax determination/);
    expect(DIAGNOSTIC_NOTICE).toMatch(/not that a customer owes the amount/);
    expect(DIAGNOSTIC_NOTICE).toMatch(/differences outside them are not detected/);
    for (const text of [DIAGNOSTIC_NOTICE, DIAGNOSTIC_NOTICE_SHORT]) expect(text).not.toMatch(/guarantee|100%|every discrepancy|certif|compliant/i);
  });

  it('closes every Markdown report, findings or not', () => {
    const report = reconcileRevenue({ period, plan, aggregation: 'sum', usage: ledger, detectedAt: '2026-02-02T00:00:00Z' });
    expect(formatAssuranceMarkdown(report)).toContain(DIAGNOSTIC_NOTICE);
    expect(formatAssuranceMarkdown({ ...report, discrepancies: [] })).toContain(DIAGNOSTIC_NOTICE);
  });

  it('opens the corrections summary, before any charge to bill', () => {
    const d = { id: 'disc_1', category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer: 'acme', period, title: 't', expected: '5', actual: '0', measure: 'units', units: '5',
      impact: { amountMinor: 50, amount: '0.50', currency: 'usd', direction: 'under_billed', method: '' }, evidence: [], detectedAt: period.end, status: 'open',
      recovery: { action: 'invoice_item', text: 'Bill it.' } } as unknown as Discrepancy;
    const report = { version: 1, period, currency: 'usd', minorUnitDigits: 2, discrepancies: [d] } as unknown as AssuranceReport;
    const md = correctionsSummary(buildCorrections(report, { provider: 'stripe', eventName: 'api', usage: [] }), report, { provider: 'stripe', files: { resend: 'r', cancel: 'c', charges: 'x' } });
    expect(md.indexOf(DIAGNOSTIC_NOTICE)).toBeGreaterThan(0);
    expect(md.indexOf(DIAGNOSTIC_NOTICE)).toBeLessThan(md.indexOf('Bill or credit by hand'));
  });

  it('a CSV preamble is comment lines only: a scope line cannot break out onto a row of its own', () => {
    const p = csvPreamble({ generatedAt: '2026-02-02T00:00:00.000Z', scope: ['Project A', 'evil\n=HYPERLINK("x")'] });
    expect(p.trimEnd().split('\n').every((l) => l.startsWith('# '))).toBe(true);
    expect(p).toContain(DIAGNOSTIC_NOTICE_SHORT);
  });

  it('a name with a separator in it starts no formula in a spreadsheet cell of its own', () => {
    for (const name of ['A,=HYPERLINK("http://x","y")', 'A, =1+1', 'A;+1+1', 'A\t-1+1', 'A," @SUM(1)', 'A|=1', 'A,,=1']) {
      const line = csvPreamble({ generatedAt: 'now', scope: [`Organization x, project ${name} (slug)`] }).split('\n')[1]!;
      for (const cell of line.split(/[,;|\t]/)) expect(cell, name).not.toMatch(/^["\s]*[=+\-@]/);
      expect(line.startsWith('# '), name).toBe(true);
    }
    // An ordinary name is left as it is.
    expect(csvPreamble({ generatedAt: 'now', scope: ['Organization x, project A, B & Co - EU (a-b)'] })).toContain('\n# Organization x, project A, B & Co - EU (a-b)\n');
  });
});

describe('no false certainty from missing sources', () => {
  it('with usage records alone (no provider counts, no invoices), nothing is confirmed and no money is counted as confirmed', () => {
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage: ledger, detectedAt: '2026-02-02T00:00:00Z' });
    expect(r.discrepancies.filter((d) => d.confidence === 'confirmed')).toEqual([]);
    expect([r.summary.confirmedUnderBilledMinor, r.summary.confirmedOverBilledMinor]).toEqual([0, 0]);
    // And it says what it could not check.
    expect(r.notChecked.length).toBeGreaterThan(0);
  });
});
