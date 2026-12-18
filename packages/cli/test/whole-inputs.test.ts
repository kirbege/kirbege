/**
 * What a run reads is all of what it is about: every monthly file its period touches, the customers of its currency
 * and no others, and nothing claimed about a customer the export leaves out. Worked by hand: 0.01 USD a unit.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport, CostReport } from '@kirbege/core';
import { main } from '../src/cli.js';

const folder = (files: Record<string, string>) => { const dir = mkdtempSync(join(tmpdir(), 'kirbege-whole-')); for (const [n, t] of Object.entries(files)) writeFileSync(join(dir, n), t); return dir; };
async function cli<T = AssuranceReport>(dir: string, args: string[], now = '2026-04-02T09:00:00Z') {
  let out = '', err = '';
  const code = await main([...args, '-c', join(dir, 'kirbege.yml')], { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, now: () => new Date(now), env: {} });
  return { code, err, report: (out.startsWith('{') ? JSON.parse(out) : undefined) as T };
}
const found = (r: AssuranceReport) => r.discrepancies.map((d) => [d.customer, d.confidence, d.cause, d.impact.amountMinor]);
const jsonl = (rows: unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');

// 100 units a day at noon, 15 January to 14 February: 31 days, 3,100 units, 31.00 USD.
const days: string[] = [];
for (let t = Date.parse('2026-01-15T12:00:00Z'); t < Date.parse('2026-02-15T00:00:00Z'); t += 86_400_000) days.push(new Date(t).toISOString().replace('.000Z', 'Z'));
const usage = days.map((timestamp, i) => ({ id: `e${i}`, customer: 'a', quantity: '100', timestamp }));
const send = (u: (typeof usage)[number], sentAt = u.timestamp) => ({ provider: 'stripe', sentAt, body: { event_name: 'api', identifier: u.id, timestamp: String(Date.parse(u.timestamp) / 1000), payload: { stripe_customer_id: u.customer, value: u.quantity } } });
const inMonth = <T>(rows: T[], month: string, at: (r: T) => string) => rows.filter((r) => at(r).startsWith(month));
const MID = { start: '2026-01-15T00:00:00Z', end: '2026-02-15T00:00:00Z' };
const config = (assure: string) => `version: 1
meter: { eventName: api, profile: stripe }
plans:
  p: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" } }
assure: { failOn: never, ${assure} }
`;
const MONTHLY = {
  'ledger-2026-01.jsonl': jsonl(inMonth(usage, '2026-01', (u) => u.timestamp)),
  'ledger-2026-02.jsonl': jsonl(inMonth(usage, '2026-02', (u) => u.timestamp)),
  'totals.csv': 'customer,quantity\na,3100\n',
  'invoices.json': JSON.stringify([{ id: 'in_1', customer: 'a', status: 'paid', currency: 'usd', totalMinor: 3100, source: 'f', period: MID, lines: [{ id: 'l', kind: 'usage', quantity: '3100', amountMinor: 3100 }] }]),
};
const SOURCES = 'ledger: "ledger-{month}.jsonl", usage: { file: totals.csv }, invoices: { file: invoices.json }';
const RANGE = ['--start', MID.start, '--end', MID.end];

describe('monthly files ({month} in the path)', () => {
  it('a period across a month\'s end reads every month it touches: 3,100 recorded, counted and billed', async () => {
    const dir = folder({ ...MONTHLY, 'kirbege.yml': config(SOURCES) });
    const { report } = await cli(dir, ['assure', ...RANGE, '--json']);
    expect(found(report)).toEqual([]);
    expect(report.customers[0]!.ledgerUsage).toBe('3100');
    expect(report.sources.usage).toBe('ledger-2026-01.jsonl and ledger-2026-02.jsonl');
    expect(report.audit!.inputs.filter((i) => i.role === 'usage export').map((i) => i.source)).toEqual(['ledger-2026-01.jsonl', 'ledger-2026-02.jsonl']);
  });

  it('so does each customer\'s own period', async () => {
    const dir = folder({ ...MONTHLY, 'periods.csv': `customer,start,end\na,${MID.start},${MID.end}\n`, 'kirbege.yml': config(SOURCES) });
    const out = join(dir, 'report.json');
    const { code } = await cli(dir, ['assure', '--customer-periods', join(dir, 'periods.csv'), '-o', out]);
    expect(code).toBe(0);
    const report = JSON.parse((await import('node:fs')).readFileSync(out, 'utf8')) as AssuranceReport;
    expect([found(report), report.customers[0]!.ledgerUsage]).toEqual([[], '3100']);
  });

  it('a row that two files hold is counted once, whether rows are added up while reading or matched one by one', async () => {
    // February's file begins with January's last row: two exports that overlap. Matched by its ID, time and quantity.
    const last = inMonth(usage, '2026-01', (u) => u.timestamp).at(-1)!;
    const files = { ...MONTHLY, 'ledger-2026-02.jsonl': jsonl([last]) + MONTHLY['ledger-2026-02.jsonl'], 'sent-2026-01.jsonl': jsonl(inMonth(usage, '2026-01', (u) => u.timestamp).map((u) => send(u))), 'sent-2026-02.jsonl': jsonl(inMonth(usage, '2026-02', (u) => u.timestamp).map((u) => send(u))) };
    const compact = await cli(folder({ ...files, 'kirbege.yml': config(SOURCES) }), ['assure', ...RANGE, '--json']);
    const matched = await cli(folder({ ...files, 'kirbege.yml': config(`${SOURCES}, recording: "sent-{month}.jsonl"`) }), ['assure', ...RANGE, '--json']);
    for (const { report } of [compact, matched]) expect(report.discrepancies.filter((d) => d.confidence === 'confirmed')).toEqual([]);
    expect(compact.report.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual([['potential', 'ledger_duplicate', 100]]);
  });

  it('the send log of the month after is read for sends made after the period\'s end', async () => {
    // January by itself. Its last event, at 23:59:58, was sent two seconds into February.
    const late = { id: 'late', customer: 'a', quantity: '100', timestamp: '2026-01-31T23:59:58Z' };
    const january = [...inMonth(usage, '2026-01', (u) => u.timestamp), late];
    const dir = folder({
      'ledger-2026-01.jsonl': jsonl(january), 'sent-2026-01.jsonl': jsonl(january.filter((u) => u !== late).map((u) => send(u))),
      'sent-2026-02.jsonl': jsonl([send(late, '2026-02-01T00:00:00Z'), ...inMonth(usage, '2026-02', (u) => u.timestamp).map((u) => send(u))]),
      'kirbege.yml': config('ledger: "ledger-{month}.jsonl", recording: "sent-{month}.jsonl"'),
    });
    const { report } = await cli(dir, ['assure', '--period', '2026-01', '--json']);
    expect(found(report)).toEqual([]);
    expect(report.customers[0]!.ledgerUsage).toBe('1800'); // January's only
  });

  it('a month that is missing stops the run by name; one that has not begun is not expected', async () => {
    const { 'ledger-2026-02.jsonl': _gone, ...january } = MONTHLY;
    const dir = folder({ ...january, 'kirbege.yml': config(SOURCES) });
    const { code, err } = await cli(dir, ['assure', ...RANGE, '--json']);
    expect(code).toBe(2);
    expect(err).toContain('ledger-2026-02.jsonl not found. The period 2026-01-15T00:00:00Z to 2026-02-15T00:00:00Z touches 2 months (UTC), each in a file of its own');
    expect(err).toContain('name the file that does exist with --ledger');
    const early = await cli(dir, ['assure', ...RANGE, '--json'], '2026-01-31T09:00:00Z');
    expect(early.report.sources.usage).toBe('ledger-2026-01.jsonl');
  });

  it('ledger check names them, and checks one at a time', async () => {
    const dir = folder({ ...MONTHLY, 'kirbege.yml': config(`${SOURCES}, period: "2026-01-15..2026-02-15"`) });
    const all = await cli(dir, ['ledger', 'check']);
    expect(all.code).toBe(2);
    expect(all.err).toMatch(/The period is in 2 monthly files: .*ledger-2026-01\.jsonl and .*ledger-2026-02\.jsonl\. Check each on its own: kirbege ledger check <file>/);
    expect((await cli(dir, ['ledger', 'check', join(dir, 'ledger-2026-02.jsonl')])).err).toBe('');
    expect((await cli(dir, ['ledger', 'check', '--period', '2026-01'])).err).toBe('');
  });

  it('costs reads them too', async () => {
    const row = (id: string, at: string) => ({ id, timestamp: at, model: 'm', input: 1000000 });
    const dir = folder({
      'ai-2026-01.jsonl': jsonl([row('1', '2026-01-20T00:00:00Z'), row('2', '2026-01-31T23:00:00Z')]), 'ai-2026-02.jsonl': jsonl([row('3', '2026-02-01T01:00:00Z'), row('4', '2026-02-20T00:00:00Z')]),
      'prices.yml': 'version: 1\ncurrency: usd\nprices:\n  - { provider: openai, model: m, rates: { input: "3" } }\n',
      'kirbege.yml': `version: 1\nmeter: { eventName: api }\nplans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }\ncosts: { ledger: "ai-{month}.jsonl", prices: prices.yml, provider: openai, tokens: { input: input } }\n`,
    });
    const { report } = await cli<CostReport>(dir, ['costs', '--period', '2026-01-15..2026-02-15', '--json']);
    expect([report.total.cost, report.total.records, report.ingestion.after, report.sources.usage]).toEqual(['9', 3, 1, 'ai-2026-01.jsonl and ai-2026-02.jsonl']);
    expect(report.audit!.inputs.filter((i) => i.role === 'usage export').map((i) => [i.source, i.records])).toEqual([['ai-2026-01.jsonl', 2], ['ai-2026-02.jsonl', 2]]);
  });
});

describe('one currency a run', () => {
  // cus_eu pays 0.20 EUR a unit. cus_x is on the default plan, 0.10 USD, and has no usage: event e1 was sent for them by mistake.
  const event = { id: 'e1', customer: 'cus_x', quantity: '100', timestamp: '2026-01-05T00:00:00Z' };
  const dir = folder({
    'ledger.csv': 'id,customer,quantity,timestamp\ne1,cus_eu,100,2026-01-05T00:00:00Z\n', 'plans.csv': 'customer,plan\ncus_eu,eu\n', 'totals.csv': 'customer,quantity\ncus_eu,0\ncus_x,100\n', 'sent.jsonl': jsonl([send(event)]),
    'kirbege.yml': `version: 1
meter: { eventName: api, profile: stripe }
plans:
  us: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
  eu: { currency: eur, usage: { type: per_unit, unitPrice: "0.20" } }
assure: { ledger: ledger.csv, period: 2026-01, plan: us, customerPlans: plans.csv, recording: sent.jsonl, usage: { file: totals.csv }, failOn: never }
`,
  });
  it('a customer found only in the send log and the count stays in the run of their own currency', async () => {
    const eur = (await cli(dir, ['assure', '--currency', 'eur', '--json'])).report;
    expect(eur.discrepancies.filter((d) => d.customer === 'cus_x')).toEqual([]);
    expect(eur.customers.map((c) => c.customer)).toEqual(['cus_eu']);
    expect(eur.notChecked.join('\n')).toContain('1 customer on USD plans: run again with --currency usd.');
    const usd = (await cli(dir, ['assure', '--currency', 'usd', '--json'])).report;
    expect(usd.customers.map((c) => c.customer)).toEqual(['cus_x']);
    expect(usd.currency).toBe('usd');
    expect(usd.discrepancies.map((d) => d.impact.amountMinor)).toEqual([-1000]); // 100 × 0.10 USD, never 20.00 EUR
  });
});

describe('an export of some customers only', () => {
  it('claims no over-billing for a customer it leaves out', async () => {
    const a = [{ id: 'a1', customer: 'acme', quantity: '100', timestamp: '2026-01-05T00:00:00Z' }, { id: 'a2', customer: 'acme', quantity: '50', timestamp: '2026-01-06T00:00:00Z' }];
    const b = { id: 'b1', customer: 'bolt', quantity: '100', timestamp: '2026-01-05T00:00:00Z' };
    const files = { 'totals.csv': 'customer,quantity\nacme,100\nbolt,100\n', 'sent.jsonl': jsonl([send(a[0]!), send(b)]), 'kirbege.yml': config('ledger: detail.csv, period: 2026-01, recording: sent.jsonl, usage: { file: totals.csv }') };
    const csv = (rows: typeof a) => `id,customer,quantity,timestamp\n${rows.map((r) => `${r.id},${r.customer},${r.quantity},${r.timestamp}`).join('\n')}\n`;
    const { report } = await cli(folder({ ...files, 'detail.csv': csv(a) }), ['assure', '--json']);
    expect(report.discrepancies.filter((d) => d.customer === 'acme').map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual([['potential', 'never_sent', 50]]);
    expect(report.discrepancies.filter((d) => d.customer === 'bolt').map((d) => d.confidence)).toEqual(['investigate']);
    expect(report.summary.potentialOverBilledMinor).toBe(0);
    // A customer the export does hold, and an event it does not: potential, as before.
    const held = await cli(folder({ ...files, 'detail.csv': csv([...a, { ...b, id: 'b0', quantity: '0' }]) }), ['assure', '--json']);
    expect(held.report.discrepancies.filter((d) => d.customer === 'bolt' && d.cause === 'not_in_ledger').map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual([['potential', 'not_in_ledger', -100]]);
  });
});
