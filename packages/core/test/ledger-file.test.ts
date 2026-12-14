import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseLedger, parseLedgerFile } from '../src/index.js';

describe('parseLedgerFile (read in 1 MB chunks)', () => {
  it('gives exactly the rows parseLedger gives, across chunk boundaries, CRLF, a BOM, blank lines and multi-byte text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-ledger-file-'));
    const rows = ['id,customer,quantity,timestamp,name'];
    // ~3 MB: lines of varying length with 2-, 3- and 4-byte characters, so chunk ends fall inside characters and lines.
    for (let i = 0; i < 40_000; i++) rows.push(`evt_${i},cus_${i % 97},${(i % 13) + 0.25},2026-02-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z,"Café ${'日本'.repeat(i % 7)} 🚀 ${i}"`);
    const text = `\uFEFF${rows.join('\r\n')}\r\n\r\n`;
    writeFileSync(join(dir, 'u.csv'), text);
    const fromFile = parseLedgerFile(join(dir, 'u.csv'), 'u.csv', { keepFields: ['name'] });
    expect(fromFile).toHaveLength(40_000);
    expect(fromFile).toEqual(parseLedger(text, 'u.csv', { keepFields: ['name'] }));
    expect(fromFile[39_999]!.fields!.name).toBe(`Café ${'日本'.repeat(39_999 % 7)} 🚀 39999`);
    writeFileSync(join(dir, 'u.jsonl'), `${fromFile.slice(0, 5).map((r) => JSON.stringify(r)).join('\n')}\n`);
    expect(parseLedgerFile(join(dir, 'u.jsonl'), 'u.jsonl')).toHaveLength(5);
    expect(() => parseLedgerFile(join(dir, 'missing.csv'), 'missing.csv')).toThrow('Cannot read');
    writeFileSync(join(dir, 'empty.csv'), '\n\n');
    expect(() => parseLedgerFile(join(dir, 'empty.csv'), 'empty.csv')).toThrow('empty.csv is empty');
  });
});

describe('compact reading (totals only)', () => {
  it('sums per customer inside the period, keeps the latest time and the row count, and gives the same report', async () => {
    const { reconcileRevenue } = await import('../src/index.js');
    const text = 'id,customer,quantity,timestamp,name\n' + [
      'a1,acme,10.5,2026-02-01T00:00:00Z,Acme', 'a2,acme,4.5,2026-02-20T00:00:00Z,Acme', 'a0,acme,99,2026-01-31T23:59:59Z,Acme',
      'b1,bolt,7,1770000000,Bolt', 'b2,bolt,3,2026-03-01T00:00:00Z,Bolt', 'z1,zed,5,2026-01-15T00:00:00Z,Zed',
      'n1,acme,2,,Acme', 'i1,acme,1000,2026-02-05T00:00:00Z,Acme',
    ].join('\n').concat('\n');
    const outside = { before: 0, after: 0 };
    const period = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
    const rows = parseLedger(text, 'u.csv', { compact: { period, outside }, keepFields: ['name'] });
    expect(outside).toEqual({ before: 2, after: 1 });
    expect(rows.find((r) => r.customer === 'acme' && r.timestamp)).toMatchObject({ quantity: '1015', count: 3, timestamp: '2026-02-20T00:00:00Z' });
    expect(rows.find((r) => r.customer === 'acme' && !r.timestamp)).toMatchObject({ quantity: '2', count: 1 });
    expect(rows.find((r) => r.customer === 'zed')).toMatchObject({ quantity: '0', count: 0 });
    const plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
    const run = (usage: typeof rows) => reconcileRevenue({ period, plan, aggregation: 'sum', usage, detectedAt: '2026-03-05T00:00:00Z', providerTotals: { acme: '1000', bolt: '7', zed: '4' }, providerSource: 'p.csv' });
    const full = run(parseLedger(text, 'u.csv', { keepFields: ['name'] }));
    const compacted = run(rows);
    expect(compacted.discrepancies.map((d) => [d.id, d.impact.amountMinor])).toEqual(full.discrepancies.map((d) => [d.id, d.impact.amountMinor]));
    expect(compacted.summary).toEqual(full.summary);
    expect(compacted.warnings).toEqual(full.warnings);
  });
});

describe('compact reading with a pricing dimension and with count aggregation', () => {
  // A small seeded generator, so a failure can be replayed.
  const rng = (seed: number) => () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
  const period = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
  const models = ['small', 'large', 'vision'];
  const plans = Object.fromEntries(models.map((m, i) => [m, { name: m, model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: ['0.002', '0.015', '0.04'][i]! } } }]));

  function ledger(seed: number): string {
    const r = rng(seed);
    const rows = ['id,customer,quantity,timestamp,model,billable,name'];
    for (let i = 0; i < 3_000; i++) {
      const c = `cus_${Math.floor(r() * 40)}`;
      const day = Math.floor(r() * 90) - 30; // a month either side of the period too
      const t = r() < 0.03 ? '' : new Date(Date.parse(period.start) + day * 86_400_000 + Math.floor(r() * 86_400_000)).toISOString();
      const model = r() < 0.02 ? '' : models[Math.floor(r() * models.length)]!;
      const billable = r() < 0.08 ? 'false' : r() < 0.5 ? 'true' : '';
      rows.push(`e${i},${c},${(Math.floor(r() * 5_000) / 100).toFixed(2)},${t},${model},${billable},${r() < 0.9 ? `Name ${c}` : ''}`);
    }
    return `${rows.join('\n')}\n`;
  }

  it('gives the same report as reading every row, for sum and count, with and without a dimension', async () => {
    const { reconcileRevenue, reconcileRevenueByDimension } = await import('../src/index.js');
    for (const seed of [1, 7, 42, 2026]) {
      const text = ledger(seed);
      const r = rng(seed + 1);
      // What the provider counted: mostly right, some customers off, some missing, some it alone knows.
      const providerTotals: Record<string, Record<string, string>> = {};
      for (const m of [...models, '(none)']) {
        providerTotals[m] = {};
        for (let c = 0; c < 45; c++) if (r() < 0.7) providerTotals[m]![`cus_${c}`] = String(Math.floor(r() * 3_000));
      }
      for (const aggregation of ['sum', 'count'] as const) {
        const keepFields = ['name', 'model'];
        const full = parseLedger(text, 'u.csv', { keepFields });
        const compacted = parseLedger(text, 'u.csv', { keepFields, compact: { period } });
        expect(compacted.length).toBeLessThan(full.length / 5);
        const base = { period, aggregation, detectedAt: '2026-03-05T00:00:00Z', providerSource: 'p.csv' };
        const byDim = (usage: typeof full) => reconcileRevenueByDimension({ ...base, usage, providerTotals, dimension: { key: 'model', plans: { ...plans, '(none)': plans.small! } } });
        expect(byDim(compacted)).toEqual(byDim(full));
        const flat = (usage: typeof full) => reconcileRevenue({ ...base, usage, plan: plans.large!, providerTotals: providerTotals.large! });
        expect(flat(compacted)).toEqual(flat(full));
      }
    }
  }, 60_000);

  it('keeps a dimension value seen only outside the period, and does not turn non-billable rows into billable ones', () => {
    const text = [
      'id,customer,quantity,timestamp,model,billable',
      'a,acme,5,2026-01-10T00:00:00Z,vision,', // only outside, billable
      'b,bolt,5,2026-01-10T00:00:00Z,large,false', // only outside, not billable
      'c,acme,1,2026-02-10T00:00:00Z,small,',
    ].join('\n');
    const rows = parseLedger(text, 'u.csv', { keepFields: ['model'], compact: { period } });
    expect(rows).toContainEqual({ customer: 'acme', quantity: '0', timestamp: period.start, fields: { model: 'vision' }, count: 0 });
    expect(rows).toContainEqual({ customer: 'bolt', quantity: '0', timestamp: period.start, billable: false, fields: { model: 'large' }, count: 0 });
  });
});

describe('ledger check: Stripe meter limits', () => {
  it('warns about values with more than 15 significant digits and customers over 100 dimension values, only for Stripe', async () => {
    const { checkLedger } = await import('../src/index.js');
    const rows = ['id,customer,quantity,timestamp,model', 'e1,acme,1234567890.1234567,2026-01-02T00:00:00Z,m0', 'e2,acme,12.5000000000000000,2026-01-02T00:00:00Z,m1'];
    for (let i = 0; i < 101; i++) rows.push(`b${i},bolt,1,2026-01-02T00:00:00Z,m${i}`);
    const text = `${rows.join('\n')}\n`;
    const values = Array.from({ length: 101 }, (_, i) => `m${i}`);
    const r = checkLedger(text, 'usage.csv', { stripeLimits: true, dimension: { key: 'model', values } });
    const msgs = r.problems.map((p) => p.message);
    expect(msgs.some((m) => /^1 quantity has more than 15 significant digits/.test(m))).toBe(true); // 12.5000… is 3 digits
    expect(r.problems.find((p) => /more than 100 distinct model values/.test(p.message))!.examples).toEqual(['bolt: 101']);
    expect(checkLedger(text, 'usage.csv', { dimension: { key: 'model', values } }).problems.some((p) => /Stripe/.test(p.message))).toBe(false);
  });
});
