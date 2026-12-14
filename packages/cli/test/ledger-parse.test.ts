import { describe, expect, it } from 'vitest';
import { aggregateLedger, parseLedger } from '../../core/src/index.js';

describe('ledger parsing', () => {
  it('reads CSV and JSON Lines with common column names, and aggregates within a period', () => {
    const csv = parseLedger('customer_id,units,created_at\n"cus_a",2,2026-01-02T00:00:00Z\ncus_a,3,2026-02-02T00:00:00Z\n', 'l.csv');
    expect(aggregateLedger(csv, 'sum', { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' })).toEqual({ cus_a: '2' });
    const jsonl = parseLedger('{"customer":"c","value":1.5,"timestamp":"1767225600"}\n{"customer":"c","value":2}', 'l.jsonl');
    expect(aggregateLedger(jsonl, 'sum')).toEqual({ c: '3.5' });
    expect(aggregateLedger(jsonl, 'count')).toEqual({ c: '2' });
    expect(() => parseLedger('customer,quantity\nc,abc', 'bad.csv')).toThrow(/bad.csv: row 1: quantity "abc"/);
  });
});
