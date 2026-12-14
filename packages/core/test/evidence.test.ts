import { describe, expect, it } from 'vitest';
import { buildEvidencePack, csvCell, evidenceSlug, reconcileRevenue, type AssuranceInput, type NormalizedInvoice } from '../src/index.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const plan = { name: 'growth', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.20' } } };
const usage = [
  { id: 'e1', customer: 'acme', quantity: '600', timestamp: '2026-01-15T12:00:00Z' },
  { id: 'e2', customer: 'acme', quantity: '700', timestamp: '2026-01-15T13:00:00Z' },
  { id: 'e3', customer: 'acme', quantity: '50', timestamp: '2026-01-20T09:00:00Z', billable: false },
  { id: 'e4', customer: 'bolt', quantity: '900', timestamp: '2026-01-16T12:00:00Z' },
  { id: 'old', customer: 'acme', quantity: '5', timestamp: '2025-12-31T23:59:59Z' },
];
const inv = (customer: string, q: number, amount: number): NormalizedInvoice => ({ id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', source: 'invoices.json', totalMinor: amount, lines: [{ id: 'il', kind: 'usage', description: 'API requests', quantity: String(q), amountMinor: amount }] });

function report(invoices: NormalizedInvoice[]) {
  const input: AssuranceInput = { period, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z', invoices, invoicesSource: 'invoices.json', rules: { provider: 'stripe' } };
  return reconcileRevenue(input);
}

describe('evidence packs', () => {
  it('shows one customer\'s usage, invoice and a matching verdict, with only their events in the CSV', () => {
    const invoices = [inv('acme', 1300, 26000), inv('bolt', 900, 18000)];
    const p = buildEvidencePack({ report: report(invoices), customer: 'acme', usage, invoices, generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' });
    expect(p.markdown).toContain('# Usage and billing evidence: acme');
    expect(p.markdown).toContain('**Billing matches the usage recorded.**');
    expect(p.markdown).toContain('| Usage recorded (billable) | 1,300 units in 2 events |');
    expect(p.markdown).toContain('| Recorded, not billable | 1 event (');
    expect(p.markdown).toContain("| The plan's charge for the usage recorded | 260.00 USD |");
    expect(p.markdown).toContain('| API requests | usage | 1,300 | 260.00 USD |');
    expect(p.markdown).toContain('| 2026-01-15 | 2 | 1,300 |');
    expect(p.markdown).toContain(p.eventsSha256);
    expect(p.eventsCsv).toBe('id,timestamp,quantity,billable\ne1,2026-01-15T12:00:00Z,600,true\ne2,2026-01-15T13:00:00Z,700,true\ne3,2026-01-20T09:00:00Z,50,false\n');
    expect(p.markdown).not.toContain('bolt');
    expect(p.eventsCsv).not.toContain('bolt');
  });

  it('lists the differences when billing does not match', () => {
    const invoices = [inv('acme', 1200, 24000)];
    const p = buildEvidencePack({ report: report(invoices), customer: 'acme', usage, invoices, generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' });
    expect(p.markdown).toMatch(/\*\*1 difference found\*\*/);
    expect(p.markdown).toContain('## Differences');
    expect(p.markdown).toMatch(/\| confirmed \| .* \| 20\.00 USD not billed \| open \|/);
  });

  it('never names another customer, even in a finding about usage sent under the wrong one', () => {
    const input: AssuranceInput = {
      period, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z', rules: { provider: 'stripe' },
      submitted: [
        { id: 'e1', customer: 'acme', quantity: '600', timestamp: '2026-01-15T12:00:00Z', receivedAt: '2026-01-15T12:00:01Z', status: 'counted', message: 'counted' },
        { id: 'e2', customer: 'bolt', quantity: '700', timestamp: '2026-01-15T13:00:00Z', receivedAt: '2026-01-15T13:00:01Z', status: 'counted', message: 'counted' },
        { id: 'e4', customer: 'bolt', quantity: '900', timestamp: '2026-01-16T12:00:00Z', receivedAt: '2026-01-16T12:00:01Z', status: 'counted', message: 'counted' },
      ],
      submittedSource: 'send.jsonl',
    };
    const r = reconcileRevenue(input);
    expect(r.discrepancies.some((d) => d.customer === 'acme' && d.title.includes('bolt'))).toBe(true);
    const p = buildEvidencePack({ report: r, customer: 'acme', usage, generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' });
    expect(p.markdown).not.toContain('bolt');
    expect(p.markdown).toContain('another customer');
  });

  it('makes file-safe names', () => {
    expect(evidenceSlug('acct/123 x')).toBe('acct_123_x');
    expect(evidenceSlug('../../etc')).toBe('.._.._etc');
    expect(evidenceSlug('')).toBe('customer');
  });
});

describe('CSV cells are safe to open in a spreadsheet', () => {
  it('neutralizes formulas in the events CSV of an evidence pack, and the pack still names the CSV it holds', async () => {
    const { createHash } = await import('node:crypto');
    const hostile = [
      { id: '=HYPERLINK("https://evil.example","Click")', customer: 'acme', quantity: '600', timestamp: '2026-01-15T12:00:00Z' },
      { id: '@SUM(1+1)', customer: 'acme', quantity: '-3', timestamp: '2026-01-15T13:00:00Z' },
    ];
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage: hostile, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z' });
    const p = buildEvidencePack({ report: r, customer: 'acme', usage: hostile, generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' });
    const lines = p.eventsCsv.trim().split('\n');
    expect(lines[1]).toBe(`"'=HYPERLINK(""https://evil.example"",""Click"")",2026-01-15T12:00:00Z,600,true`);
    expect(lines.some((l) => l.startsWith("'@SUM(1+1),2026-01-15T13:00:00Z,-3,"))).toBe(true);
    expect(createHash('sha256').update(p.eventsCsv).digest('hex')).toBe(p.eventsSha256);
    expect(p.markdown).toContain(p.eventsSha256);
  });

  it('csvCell: formulas get an apostrophe, numbers (negative too) and ordinary text do not', () => {
    expect(['=1+1', '+1', '-x', '@a', '\tx', '\rx'].map(csvCell)).toEqual(["'=1+1", "'+1", "'-x", "'@a", "'\tx", `"'\rx"`]);
    expect(['-5', '-5.25', '12', 'acme', '', null, undefined, 7].map(csvCell)).toEqual(['-5', '-5.25', '12', 'acme', '', '', '', '7']);
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
  });
});
