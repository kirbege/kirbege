import { describe, expect, it } from 'vitest';
import { auditInputFromData, buildAudit, formatAuditMarkdown, sha256Text, type AssuranceInput } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const input: AssuranceInput = {
  period, plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum', usageSource: 'ledger.csv',
  usage: [{ id: 'e1', customer: 'acme', quantity: '100', timestamp: '2026-01-02T00:00:00Z' }, { id: 'e2', customer: 'bolt', quantity: '50', timestamp: '2026-01-03T00:00:00Z' }],
  providerTotals: { acme: '100', bolt: '40' }, providerSource: 'stripe', detectedAt: '2026-02-03T00:00:00Z', rules: { provider: 'stripe' },
};

describe('report audit', () => {
  it('records inputs, parameters and control totals, and the totals tie', () => {
    const r = reconcileRevenue(input);
    const a = buildAudit(r, { version: '0.1.0', inputs: [{ role: 'usage export', source: 'ledger.csv', sha256: sha256Text('x'), records: 2 }, auditInputFromData('provider usage', 'Stripe API', input.providerTotals, 2)], parameters: { period: 'jan', tolerance: '0', unset: undefined } });
    expect(a.parameters).toEqual({ period: 'jan', tolerance: '0' });
    expect(a.controlTotals).toMatchObject({ customers: 2, ledgerUnits: '150', billedUnits: '140', findings: 1, confirmedUnderBilledMinor: 100 });
    expect(a.ties.every((t) => t.ok)).toBe(true);
    expect(a.inputs[1]!.sha256).toBe(sha256Text(JSON.stringify(input.providerTotals)));
    const md = formatAuditMarkdown(a);
    expect(md).toContain('| provider usage | Stripe API | 2 |');
    expect(md).toContain('✓ Customers\' recorded usage adds up to the total: 150 = 150');
  });

  it('reports a total that does not tie, instead of hiding it', () => {
    const r = reconcileRevenue(input);
    r.summary.ledgerUnits = '151';
    const a = buildAudit(r, { version: '0.1.0', inputs: [], parameters: {} });
    expect(a.ties[0]).toMatchObject({ ok: false, detail: '150 = 151' });
    expect(formatAuditMarkdown(a)).toContain('✗ Customers\' recorded usage adds up to the total');
  });
});
