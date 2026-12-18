/**
 * A voided invoice bills nobody. Each provider's reader leaves it out; one given in a file (--invoices) was read as
 * issued: 150 units voided and 100 reissued were 250 billed, and 15.00 confirmed over-billed (2026-12-16 review).
 */
import { describe, expect, it } from 'vitest';
import { compareMigration, ConfigError, formatMigrationMarkdown, parseInvoices, parseLedger, type AssuranceInput } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const invoice = (id: string, status: string | undefined, quantity: number, customer = 'acme', amountMinor = quantity * 10) => ({
  id, customer, period, currency: 'usd', ...(status ? { status } : {}), totalMinor: amountMinor,
  lines: [{ id: `${id}_l`, kind: 'usage', quantity: String(quantity), amountMinor }],
});
const file = (...invoices: object[]) => parseInvoices(JSON.stringify(invoices), 'invoices.json');
const run = (invoices: object[], more: Partial<AssuranceInput> = {}) => reconcileRevenue({
  period, plan: { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum',
  usage: parseLedger('id,customer,quantity,timestamp\ne1,acme,100,2026-01-10T12:00:00Z', 'usage.csv'),
  providerTotals: { acme: '100' }, providerSource: 'meter', invoices: file(...invoices), invoicesSource: 'invoices.json', detectedAt: '2026-02-10T00:00:00Z', ...more,
});

describe('assure: a void invoice in a file', () => {
  it('beside its reissue is not billed usage: no finding, 10.00 invoiced, and a line saying what was left out', () => {
    for (const status of ['void', 'VOID', 'voided', 'deleted', 'cancelled', 'canceled', ' Void ']) {
      const r = run([invoice('inv_1', status, 150), invoice('inv_2', 'paid', 100)]);
      expect([r.discrepancies, r.customers[0]!.invoicedTotalMinor], status).toEqual([[], 1000]);
      expect(r.warnings.filter((w) => w.includes('void'))).toEqual(['Invoice inv_1 for acme is left out: void, which bills nobody.']);
    }
  });

  it('issued, the same two are 15.00 over-billed: statuses that bill are still read', () => {
    for (const status of ['paid', 'open', 'uncollectible', undefined]) {
      const r = run([invoice('inv_1', status, 150), invoice('inv_2', 'paid', 100)]);
      expect(r.discrepancies.map((d) => [d.confidence, d.impact.amountMinor]), String(status)).toEqual([['confirmed', -1500]]);
      expect(r.warnings.join()).not.toContain('void');
    }
  });

  it('the same content as its reissue is no duplicate', () => {
    expect(run([invoice('inv_1', 'void', 100), invoice('inv_2', 'paid', 100)]).discrepancies).toEqual([]);
  });

  it('a customer whose only invoice is void has none', () => {
    expect(run([invoice('inv_1', 'void', 100)]).discrepancies.map((d) => [d.category, d.impact.amountMinor])).toEqual([['missing_invoice', 1000]]);
  });

  it('one ID, void in one export and paid in another, is still refused: which stands is not known here', () => {
    expect(() => run([invoice('inv_1', 'paid', 100), invoice('inv_1', 'void', 100)])).toThrow(ConfigError);
    // Twice the same void invoice is one, and bills nobody: one line about it, not two.
    expect(run([invoice('inv_1', 'void', 100), invoice('inv_1', 'void', 100), invoice('inv_2', 'paid', 100)]).warnings.filter((w) => w.includes('inv_1'))).toHaveLength(1);
  });
});

describe('migrate compare: void invoices in a file', () => {
  const compare = (from: object[], to: object[]) => compareMigration(file(...from), file(...to), { period });
  it('are excluded on either side, as the report says', () => {
    const match = compare([invoice('old_1', 'void', 150), invoice('old_2', 'paid', 100)], [invoice('new_1', 'paid', 100)]);
    expect([match.customers[0]!.old.amountMinor, match.customers[0]!.new.amountMinor, match.customers[0]!.diffMinor]).toEqual([1000, 1000, 0]);
    // 15.00 of under-billing that a void invoice on the new side hid.
    const short = compare([invoice('old_1', 'paid', 250)], [invoice('new_1', 'paid', 100), invoice('new_2', 'void', 150)]);
    expect(short.customers[0]!.diffMinor).toBe(-1500);
    expect(short.warnings.join('\n')).toContain('new_2 for acme is left out: void');
    expect(formatMigrationMarkdown(short, { generatedAt: '2026-02-10T00:00:00Z', version: 'test' })).toContain('void invoices excluded');
  });
});
