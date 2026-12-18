import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '@kirbege/core';
import { main } from '../../../packages/cli/src/cli.js';
import { reportOf, type TryInputs } from '../src/try-report';

const read = (f: string) => readFileSync(join(__dirname, '../../../examples/revenue-assurance', f), 'utf8');
const sample: TryInputs = { ledger: read('ledger.csv'), provider: read('provider-usage.csv'), invoices: read('invoices.json'), recording: read('recording.jsonl'), config: read('kirbege.yml'), period: '2026-01' };
const money = (x: TryInputs) => { const s = reportOf(x, new Date('2026-02-05T00:00:00Z')).summary; return [s.confirmedOverBilledMinor, s.confirmedUnderBilledMinor, s.potentialOverBilledMinor, s.potentialUnderBilledMinor]; };

describe('the Try it page', () => {
  it('finds in the sample what the command line finds', () => {
    expect(money(sample)).toEqual([12000, 30000, 18000, 0]);
  });
  it('without the invoices, confirms nothing, and says what is not known', () => {
    expect(money({ ...sample, invoices: '' })).toEqual([0, 0, 18000, 30000]);
    const r = reportOf({ ...sample, invoices: '' });
    expect(r.discrepancies.find((d) => d.impact.direction === 'under_billed')!.evidence.some((e) => e.kind === 'not_known')).toBe(true);
  });

  it('finds for a late Stripe event what kirbege assure finds', async () => {
    // evt_b is dated 23:30 on the last day and reached Stripe on 2 February, after the invoice closed: counted, never billed.
    const late: TryInputs = {
      config: 'version: 1\nmeter: { eventName: api_requests, profile: stripe, unit: API requests }\nplans:\n  basic:\n    currency: usd\n    usage: { type: per_unit, unitPrice: "0.10" }\n',
      ledger: 'id,customer,quantity,timestamp\nevt_a,cus_x,600,2026-01-10T12:00:00Z\nevt_b,cus_x,400,2026-01-31T23:30:00Z\nevt_c,cus_y,500,2026-01-12T12:00:00Z\n',
      provider: 'customer,quantity\ncus_x,1000\ncus_y,500\n',
      invoices: JSON.stringify(['cus_x', 'cus_y'].map((c, i) => ({ id: `in_${c}`, customer: c, period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, currency: 'usd', status: 'paid', lines: [{ id: 'l1', kind: 'usage', description: 'API requests', quantity: String(600 - i * 100), amountMinor: 6000 - i * 1000 }], totalMinor: 6000 - i * 1000, creditNotesMinor: 0 }))),
      recording: [
        ['2026-01-10T12:00:01Z', 'evt_a', '1768046400', 'cus_x', '600'],
        ['2026-02-02T10:00:00Z', 'evt_b', '1769902200', 'cus_x', '400'],
        ['2026-01-12T12:00:01Z', 'evt_c', '1768219200', 'cus_y', '500'],
      ].map(([sentAt, identifier, timestamp, customer, value]) => JSON.stringify({ provider: 'stripe', sentAt, body: { event_name: 'api_requests', identifier, timestamp, payload: { stripe_customer_id: customer, value } } })).join('\n'),
      period: '2026-01',
    };
    const now = new Date('2026-02-05T00:00:00Z');
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-try-'));
    try {
      const files = { 'ledger.csv': late.ledger, 'provider-usage.csv': late.provider, 'invoices.json': late.invoices, 'recording.jsonl': late.recording };
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      writeFileSync(join(dir, 'kirbege.yml'), `${late.config}assure:\n  ledger: ledger.csv\n  period: 2026-01\n  recording: recording.jsonl\n  usage: { file: provider-usage.csv }\n  invoices: { file: invoices.json }\n`);
      let out = '';
      const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json', '--fail-on', 'never'], { stdout: (s: string) => { out += s; }, stderr: () => {}, color: false, now: () => now });
      expect(code).toBe(0);
      const findings = (r: AssuranceReport) => r.discrepancies.map((d) => [d.confidence, d.category, d.cause, d.customer, d.impact.amountMinor]).sort();
      const cli = findings(JSON.parse(out) as AssuranceReport);
      expect(cli).toEqual([['confirmed', 'delayed_usage', 'late_not_invoiced', 'cus_x', 4000]]);
      expect(findings(reportOf(late, now))).toEqual(cli);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
