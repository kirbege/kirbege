import { describe, expect, it } from 'vitest';
import { parseLedger, parseTimestamp } from '../src/index.js';

describe('database timestamps in exports', () => {
  it('reads Postgres, BigQuery and Snowflake styles, and never guesses a missing timezone', async () => {
    const { normalizeSqlTimestamp } = await import('../src/reconcile.js');
    expect(normalizeSqlTimestamp('2026-01-15 12:00:00+00')).toBe('2026-01-15T12:00:00Z');
    expect(normalizeSqlTimestamp('2026-01-15 12:00:00.123456+00:00')).toBe('2026-01-15T12:00:00.123456Z');
    expect(normalizeSqlTimestamp('2026-01-15 12:00:00 UTC')).toBe('2026-01-15T12:00:00Z');
    expect(normalizeSqlTimestamp('2026-01-15 13:00:00+01')).toBe('2026-01-15T13:00:00+01:00');
    expect(normalizeSqlTimestamp('2026-01-15 13:00:00 +0100')).toBe('2026-01-15T13:00:00+01:00');
    expect(normalizeSqlTimestamp('2026-01-15T12:00:00Z')).toBe('2026-01-15T12:00:00Z');
    expect(normalizeSqlTimestamp('2026-01-15 12:00:00')).toBe('2026-01-15 12:00:00');
    expect(normalizeSqlTimestamp('1768478400')).toBe('1768478400');
  });
});

describe('parseLedger on large exports', () => {
  it('keeps only the columns asked for, and still reads quoted CSV', () => {
    const csv = 'id,customer,quantity,timestamp,model,name\nr1,cus_a,5,2026-01-01T00:00:00Z,gpt-a,"Acme, Inc."\nr2,cus_a,7,2026-01-01 00:00:01+00,"gpt ""b""",Acme\n';
    const all = parseLedger(csv, 'l');
    expect(all[0]!.fields).toEqual({ id: 'r1', customer: 'cus_a', quantity: '5', timestamp: '2026-01-01T00:00:00Z', model: 'gpt-a', name: 'Acme, Inc.' });
    expect(all[1]).toMatchObject({ id: 'r2', quantity: '7', timestamp: '2026-01-01T00:00:01Z', fields: { model: 'gpt "b"' } });
    const lean = parseLedger(csv, 'l', { keepFields: ['name'] });
    expect(lean.map((r) => r.fields)).toEqual([{ name: 'Acme, Inc.' }, { name: 'Acme' }]);
    expect(parseLedger(csv, 'l', { keepFields: [] })[0]!.fields).toBeUndefined();
  });

  it('falls back to the next column of a kind when one is blank, and numbers rows as before', () => {
    const rows = parseLedger('customer,customer_id,quantity\n,cus_b,3\n\ncus_c,,4\n', 'l');
    expect(rows.map((r) => r.customer)).toEqual(['cus_b', 'cus_c']);
    expect(() => parseLedger('customer,quantity\ncus_a,1\n\ncus_b,x\n', 'l')).toThrow('l: row 2: quantity "x"');
  });
});

describe('parseTimestamp fast path', () => {
  it('agrees with the full parser', () => {
    for (const t of ['2026-01-15T12:00:00Z', '2024-02-29T23:59:59Z', '1999-12-31T00:00:00Z']) expect(parseTimestamp(t)).toBe(Date.parse(t));
    for (const t of ['2026-02-29T00:00:00Z', '2026-01-15T24:00:00Z', '2026-13-01T00:00:00Z', '2026-01-15T12:00:60Z']) expect(parseTimestamp(t)).toBeNull();
    expect(parseTimestamp('0050-01-01T00:00:00Z')).toBe(Date.parse('0050-01-01T00:00:00Z')); // not 1950
    expect(parseTimestamp('2026-01-15T12:00:00+01:00')).toBe(Date.parse('2026-01-15T11:00:00Z'));
  });
});
