/**
 * Inputs longer than one function call can take as arguments. `Math.min(...list)` and `list.push(...other)` pass
 * every item as an argument, and V8 stops at about 125,000 ("Maximum call stack size exceeded"); a usage export or a
 * send log is often longer than that.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkRecording, maxOf, minOf, parseLedger, parseLedgerFile, parseTestFile, resolveMeter, submittedFromRecording, type AssuranceInput, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

describe('minOf and maxOf', () => {
  it('read a list longer than a call can take, and agree with Math.min and Math.max on short and empty ones', () => {
    const list = Array.from({ length: 500_000 }, (_, i) => (i * 7919) % 500_009);
    expect(() => Math.max(...list)).toThrow(RangeError); // why they exist
    expect(minOf(list)).toBe(0);
    expect(maxOf(list)).toBe(list.reduce((m, v) => Math.max(m, v), 0));
    expect([minOf([3, -2, 8]), maxOf([3, -2, 8])]).toEqual([-2, 8]);
    expect([minOf([]), maxOf([])]).toEqual([Math.min(), Math.max()]);
    expect(maxOf(new Set([1, 5, 2]))).toBe(5);
  });
});

describe('a usage export of short rows', () => {
  it('is read from disk: one megabyte holds more rows than a call takes arguments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-large-'));
    const n = 400_000;
    let text = 'customer,quantity\n';
    for (let i = 0; i < n; i++) text += `c${i % 50},1\n`;
    writeFileSync(join(dir, 'u.csv'), text);
    const rows = parseLedgerFile(join(dir, 'u.csv'), 'u.csv');
    expect(rows).toHaveLength(n);
    expect(rows[n - 1]).toMatchObject({ customer: `c${(n - 1) % 50}`, quantity: '1' });
    // Blank lines by the hundred thousand (an export padded by a spreadsheet) are skipped the same way.
    writeFileSync(join(dir, 'blank.csv'), `customer,quantity\nacme,2\n${'\n'.repeat(600_000)}bolt,3\n`);
    expect(parseLedgerFile(join(dir, 'blank.csv'), 'blank.csv').map((r) => [r.customer, r.quantity])).toEqual([['acme', '2'], ['bolt', '3']]);
  });

  it('read for totals only keeps every digit of a sum longer than 20 digits', () => {
    const period = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
    const text = 'id,customer,quantity,timestamp\na,acme,12345678901234567890.5,2026-02-02T00:00:00Z\nb,acme,0.25,2026-02-03T00:00:00Z\nc,acme,0.25,2026-02-04T00:00:00Z\n';
    const duplicates = new Map<string, { rows: number; quantity: import('decimal.js').Decimal }>();
    const [row] = parseLedger(`${text}c,acme,0.25,2026-02-04T00:00:00Z\nd,acme,98765432109876543210.125,2026-02-05T00:00:00Z\nd,acme,98765432109876543210.125,2026-02-05T00:00:00Z\n`, 'u.csv', { compact: { period }, duplicates, keepFields: [] });
    // 12345678901234567890.5 + 0.25 × 3 + 98765432109876543210.125 × 2
    expect(row!.quantity).toBe('209876543120987654311.5');
    expect(duplicates.get('acme')!.quantity.toString()).toBe('98765432109876543210.375');
  });
});

describe('a send log of a few hundred thousand requests', () => {
  it('is checked', () => {
    const start = Date.parse('2026-01-10T00:00:00Z');
    const lines: string[] = [];
    for (let i = 0; i < 200_000; i++) {
      const at = new Date(start + i * 1000).toISOString();
      lines.push(JSON.stringify({ provider: 'stripe', sentAt: at, status: 200, body: { event_name: 'api', identifier: `e${i}`, timestamp: String((start + i * 1000) / 1000), payload: { stripe_customer_id: `cus_${i % 20}`, value: '1' } } }));
    }
    const r = checkRecording(lines.join('\n'), 'send.jsonl');
    expect(r).toMatchObject({ requests: 200_000, events: 200_000, customers: 20, from: '2026-01-10T00:00:00Z', to: new Date(start + 199_999_000).toISOString().replace('.000Z', 'Z') });
  });
});

describe('one customer with more rows than a call takes arguments', () => {
  it('has its difference in totals placed in time', () => {
    const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
    const file = parseTestFile({ version: 1, meter: { eventName: 'api_calls', profile: 'stripe' }, plans: { std: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, scenarios: [] });
    const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
    const start = Date.parse(period.start);
    const n = 130_000;
    const at = (i: number) => new Date(start + i * 20_000).toISOString().replace('.000Z', 'Z'); // 20 s apart: 30 days
    const ledger = ['customer,quantity,timestamp'];
    const sent: RecordedEvent[] = [];
    for (let i = 0; i < n; i++) {
      ledger.push(`cus_a,1,${at(i)}`);
      // Sent with no identifier, so no event explains the difference; one hour on day 20 is sent twice.
      const times = i >= 86_400 && i < 86_580 ? 2 : 1;
      for (let k = 0; k < times; k++) sent.push({ id: `auto:${i}:${k}`, customer: 'cus_a', eventName: 'api_calls', quantity: '1', timestamp: at(i), receivedAt: at(i), ref: `send.jsonl:${i}` });
    }
    const r = reconcileRevenue({
      period, plan, aggregation: 'sum', usage: parseLedger(ledger.join('\n'), 'ledger.csv'), usageSource: 'ledger.csv', detectedAt: '2026-03-02T00:00:00Z',
      submitted: submittedFromRecording(file, sent, period, 'send.jsonl'), submittedSource: 'send.jsonl', rules: { ...resolveMeter(file), provider: 'stripe' },
    } as AssuranceInput);
    const details = r.discrepancies.flatMap((d) => d.evidence.map((e) => e.detail));
    // The hour sent twice is read from the times, in loops that take any number of rows and sends.
    expect(r.discrepancies.map((d) => [d.cause, d.confidence, d.impact.amountMinor])).toEqual([['sent_ahead_of_usage', 'investigate', -1800]]);
    expect(details.filter((d) => d.startsWith('cus_a: by '))).toEqual(['cus_a: by 2026-01-21T00:59:40Z, 86760 units had been sent, dated up to then, and your records hold 86580 up to then; at every later send of the period at least 180 more had been sent than recorded. It went above them at 2026-01-21T00:00:00Z and has not come back. Before that, the two agreed at 86400 of 86579 sends']);
  }, 120_000);
});
