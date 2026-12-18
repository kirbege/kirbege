import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkLedger, formatLedgerCheck, parseLedger, parseLedgerFile } from '../src/index.js';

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

describe('a tab-separated row with an empty first or last cell', () => {
  // psql -A -F with a tab writes an empty value as nothing at all, so the row begins or ends with a tab.
  const tsv = 'note\tcustomer_id\tquantity\ttimestamp\tevent_id\tregion\r\n\tacme\t5\t2026-11-03T00:00:00Z\te1\t\r\nfirst\tbolt\t7\t2026-11-03T00:00:01Z\te2\teu\r\n\t\t\t\t\t\r\n';
  const want = [
    { id: 'e1', customer: 'acme', quantity: '5', timestamp: '2026-11-03T00:00:00Z' },
    { id: 'e2', customer: 'bolt', quantity: '7', timestamp: '2026-11-03T00:00:01Z', fields: { note: 'first', region: 'eu' } },
  ];

  it('keeps every cell in its column, from a text and from a file', () => {
    expect(parseLedger(tsv, 'u.tsv', { keepFields: ['note', 'region'] })).toMatchObject(want);
    expect(parseLedger(tsv, 'u.tsv')).toHaveLength(2);
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-ledger-tsv-'));
    writeFileSync(join(dir, 'u.tsv'), `\uFEFF${tsv}`);
    expect(parseLedgerFile(join(dir, 'u.tsv'), 'u.tsv', { keepFields: ['note', 'region'] })).toEqual(parseLedger(tsv, 'u.tsv', { keepFields: ['note', 'region'] }));
  });

  it('is checked the same way it is read', () => {
    expect(checkLedger(tsv, 'u.tsv')).toMatchObject({ format: 'tsv', ok: true, rows: 2, customers: 2 });
  });

  it('spaces at the ends of a line, and a comma-separated file, are read as before', () => {
    expect(parseLedger('  customer\tquantity\ttimestamp  \n  acme\t5\t2026-11-03T00:00:00Z  \n', 'u.tsv')).toMatchObject([{ customer: 'acme', quantity: '5' }]);
    expect(parseLedger('\tcustomer,quantity,timestamp\t\n\tacme,5,2026-11-03T00:00:00Z\t\n', 'u.csv')).toMatchObject([{ customer: 'acme', quantity: '5', timestamp: '2026-11-03T00:00:00Z' }]);
    expect(parseLedger('\t{"customer":"acme","quantity":5,"timestamp":"2026-11-03T00:00:00Z"}\t\n', 'u.jsonl')).toMatchObject([{ customer: 'acme', quantity: '5' }]);
  });
});

describe('a row that does not line up with the header', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-uneven-'));
  const HEAD = 'id,customer,quantity,timestamp\n1,acme,100,2026-11-05T00:00:00Z\n';
  const T = '2026-11-06T00:00:00Z';
  // What is refused, and why: from a text, from a file, and by the check, always the same reason.
  it.each([
    ['a comma with no quotes', `2,Acme, Inc,5,${T}\n`, '5 cells where the header has 4: a value with a comma in it needs quotes ("Acme, Inc")'],
    ['a last row cut off', '2,acme,5', '3 cells where the header has 4: the row is cut short (an export that was interrupted?)'],
    ['one cell', '(2 rows)\n', '1 cell where the header has 4: the row is cut short (an export that was interrupted?)'],
    ['a line break in quotes', `2,"two\nlines",5,${T}\n`, '2 cells where the header has 4, and a quote with no pair: a line break inside a value is not supported, so export the value without it'],
  ])('%s', (_name, row, why) => {
    const text = HEAD + row;
    expect(() => parseLedger(text, 'u.csv')).toThrow(`u.csv: row 2: ${why}`);
    writeFileSync(join(dir, 'u.csv'), text);
    expect(() => parseLedgerFile(join(dir, 'u.csv'), 'u.csv')).toThrow(`u.csv: row 2: ${why}`);
    // Totals only (assure without a send log) reads the same way.
    expect(() => parseLedger(text, 'u.csv', { compact: { period: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' } } })).toThrow(why);
    const check = checkLedger(text, 'u.csv');
    expect(check.ok).toBe(false);
    expect(check.problems[0]).toEqual({ level: 'error', message: expect.stringMatching(/rows? do(es)? not line up with the header/), examples: expect.arrayContaining([`row 3: ${why}`]) });
    // The rows that cannot be read are counted, and nothing else is said about what is in them.
    expect(check.problems).toHaveLength(1);
    expect(check.quantity.total).toBe('100');
    expect(check.rows).toBeGreaterThan(1);
  });

  it('a tab-separated row: a tab inside a value, and a row cut short', () => {
    const head = 'id\tcustomer\tquantity\n1\tacme\t100\n';
    expect(() => parseLedger(`${head}2\tac\tme\t5\n`, 'u.tsv')).toThrow('u.tsv: row 2: 4 cells where the header has 3: a tab inside a value must be written \\t');
    expect(() => parseLedger(`${head}2\tacme`, 'u.tsv')).toThrow('u.tsv: row 2: 2 cells where the header has 3: the row is cut short');
  });

  it('commas at the end of a line change nothing: empty cells past the header, and a last column with no name', () => {
    const want = parseLedger(`${HEAD}2,"Acme, Inc",5,${T}\n`, 'u.csv').map((r) => [r.id, r.customer, r.quantity, r.timestamp]);
    expect(want[1]).toEqual(['2', 'Acme, Inc', '5', T]);
    for (const text of [`${HEAD}2,"Acme, Inc",5,${T},,\n`, `${HEAD.replace('timestamp\n', 'timestamp,\n')}2,"Acme, Inc",5,${T}\n`]) {
      expect(parseLedger(text, 'u.csv').map((r) => [r.id, r.customer, r.quantity, r.timestamp])).toEqual(want);
      expect(checkLedger(text, 'u.csv').ok).toBe(true);
    }
    // A named last column with no cell is a row cut short, even when the cell before it is there.
    expect(() => parseLedger('customer,quantity,timestamp\nacme,5\n', 'u.csv')).toThrow('row 1: 2 cells where the header has 3');
  });

  it('JSON Lines have no header: a row without a field is read as before', () => {
    expect(parseLedger('{"customer":"acme","quantity":5}\n{"customer":"bolt","quantity":1,"note":"x"}\n', 'u.jsonl')).toHaveLength(2);
  });
});

describe('an export with a header and no rows', () => {
  it.each(['customer,quantity\n', 'customer,quantity', 'customer\tquantity\n\n'])('the check does not call it ready (%j)', (text) => {
    const r = checkLedger(text, 'u.csv');
    expect(r.ok).toBe(false);
    expect(r.problems.filter((p) => p.level === 'error')).toEqual([{ level: 'error', message: "u.csv has a header and no rows. Its columns are found, but there is no usage to reconcile: if this is your export, it returned nothing, so check the query's dates and conditions" }]);
    expect(formatLedgerCheck(r, 'u.csv')).not.toContain('Ready');
  });

  it('a header alone is still how to ask for a mapping: the suggestion comes, and no word about rows', () => {
    const r = checkLedger('event_uuid,account_ref,units_used,occurred_at\n', 'h.csv');
    expect(r.suggestion?.columns).toMatchObject({ customer: 'account_ref', quantity: 'units_used' });
    expect(r.problems.map((p) => p.message).join()).not.toContain('no rows');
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
