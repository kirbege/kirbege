/**
 * Customers whose billing periods differ (each renews on the day they subscribed): --customer-periods reconciles
 * each customer inside their own period, one report a period.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

type Report = { period: { start: string; end: string }; customers: { customer: string; ledgerUsage: string }[]; discrepancies: { cause: string; customer: string }[] };
const sent = (identifier: string, customer: string, at: string, value = '10') => ({ provider: 'stripe', sentAt: at, body: { event_name: 'api', identifier, timestamp: String(Date.parse(at) / 1000), payload: { stripe_customer_id: customer, value } } });

function setup(periods: string) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-customer-periods-'));
  // acme renews on the 15th, bolt and cove on the 1st. Each has one event in March that is outside their own period.
  writeFileSync(join(dir, 'ledger.csv'), ['id,customer,quantity,timestamp',
    'a1,acme,10,2026-02-20T00:00:00Z', 'a2,acme,10,2026-03-10T00:00:00Z', 'a3,acme,10,2026-03-20T00:00:00Z',
    'b1,bolt,10,2026-02-20T00:00:00Z', 'b2,bolt,10,2026-03-10T00:00:00Z',
    'c1,cove,10,2026-02-20T00:00:00Z'].join('\n'));
  // a2 was never sent; everything else was.
  writeFileSync(join(dir, 'sent.jsonl'), [sent('a1', 'acme', '2026-02-20T00:00:00Z'), sent('a3', 'acme', '2026-03-20T00:00:00Z'), sent('b1', 'bolt', '2026-02-20T00:00:00Z'), sent('b2', 'bolt', '2026-03-10T00:00:00Z'), sent('c1', 'cove', '2026-02-20T00:00:00Z')].map((l) => JSON.stringify(l)).join('\n'));
  writeFileSync(join(dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: api, profile: stripe }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }\nassure: { ledger: ledger.csv, recording: sent.jsonl, failOn: never }\n');
  writeFileSync(join(dir, 'periods.csv'), periods);
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-04-02T09:00:00Z') };
  const run = async (args: string[] = []) => ({ code: await main(['assure', '-c', join(dir, 'kirbege.yml'), '--customer-periods', join(dir, 'periods.csv'), ...args], io), out, err });
  const report = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as Report;
  return { dir, run, report };
}

describe('kirbege assure --customer-periods', () => {
  it('reconciles each customer in their own period and writes one report a period', async () => {
    const t = setup('customer,start,end\nacme,2026-02-15T00:00:00Z,2026-03-15T00:00:00Z\nbolt,2026-02-01T00:00:00Z,2026-03-01T00:00:00Z\ncove,2026-02-01T00:00:00Z,2026-03-01T00:00:00Z\n');
    const r = await t.run(['-o', join(t.dir, 'report.json')]);
    expect(r.code).toBe(0);
    expect(r.err).toContain('══ Billing period 2026-02-01T00:00:00Z to 2026-03-01T00:00:00Z · 2 customers ══');
    expect(r.err).toContain('══ Billing period 2026-02-15T00:00:00Z to 2026-03-15T00:00:00Z · 1 customer ══');
    expect(r.err).toContain('2 billing periods reconciled, each customer in their own.');

    const first = t.report('report.2026-02-01_2026-03-01.json');
    expect(first.customers.map((c) => [c.customer, c.ledgerUsage])).toEqual([['bolt', '10'], ['cove', '10']]);
    expect(first.discrepancies).toEqual([]);
    // acme's period runs to 15 March: a2 (10 March) is in it and was never sent; a3 (20 March) is not in it.
    const second = t.report('report.2026-02-15_2026-03-15.json');
    expect(second.period).toEqual({ start: '2026-02-15T00:00:00Z', end: '2026-03-15T00:00:00Z' });
    expect(second.customers.map((c) => [c.customer, c.ledgerUsage])).toEqual([['acme', '20']]);
    expect(second.discrepancies.map((d) => [d.customer, d.cause])).toEqual([['acme', 'never_sent']]);
    expect(existsSync(join(t.dir, 'report.json'))).toBe(false);
  });

  it('a row for * covers every customer not listed, and one period keeps the file name it was given', async () => {
    const t = setup('customer,start,end\n*,2026-02-01T00:00:00Z,2026-03-01T00:00:00Z\nacme,2026-02-15T00:00:00Z,2026-03-15T00:00:00Z\n');
    await t.run(['-o', join(t.dir, 'report.json')]);
    expect(t.report('report.2026-02-01_2026-03-01.json').customers.map((c) => c.customer)).toEqual(['bolt', 'cove']);
    expect(t.report('report.2026-02-15_2026-03-15.json').customers.map((c) => c.customer)).toEqual(['acme']);

    const one = setup('customer,start,end\n*,2026-02-01T00:00:00Z,2026-03-01T00:00:00Z\n');
    await one.run(['-o', join(one.dir, 'report.json')]);
    expect(one.report('report.json').customers.map((c) => c.customer)).toEqual(['acme', 'bolt', 'cove']);
  });

  it('invoices: reads each customer\'s period from the usage line of their invoice, of the periods that ended in the window', async () => {
    const t = setup('customer,start,end\n');
    const line = (start: string, end: string, quantity: string) => ({ id: `l-${start}`, kind: 'usage', quantity, amountMinor: Number(quantity) * 100, period: { start, end } });
    const invoice = (id: string, customer: string, start: string, end: string, quantity: string) => ({ id, customer, currency: 'usd', status: 'paid', period: { start, end }, totalMinor: Number(quantity) * 100, lines: [line(start, end, quantity)] });
    writeFileSync(join(t.dir, 'invoices.json'), JSON.stringify([
      // acme renews on the 15th at 10:23:45: moved back to the minute. Its next period ends outside the window.
      invoice('in_a1', 'acme', '2026-02-15T10:23:45Z', '2026-03-15T10:23:45Z', '10'),
      invoice('in_a2', 'acme', '2026-03-15T10:23:45Z', '2026-04-15T10:23:45Z', '10'),
      // bolt is billed by calendar month: the window itself. cove has no invoice.
      invoice('in_b1', 'bolt', '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z', '10'),
    ]));
    let err = '';
    const io = { stdout: () => {}, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-04-02T09:00:00Z') };
    const code = await main(['assure', '-c', join(t.dir, 'kirbege.yml'), '--period', '2026-03', '--invoices', join(t.dir, 'invoices.json'), '--customer-periods', 'invoices', '-o', join(t.dir, 'report.json')], io);
    expect([code, code === 0 ? '' : err]).toEqual([0, '']);
    expect(err).toContain('1 customer\'s period does not start and end on a whole minute');
    expect(err).toContain('══ Billing period 2026-02-15T10:23:00Z to 2026-03-15T10:23:00Z · 1 customer ══');
    expect(err).toContain('2 billing periods reconciled, each customer in their own.');
    const own = t.report('report.2026-02-15_2026-03-15.json');
    // a1 (20 February) and a2 (10 March) are in acme's own period; a3 (20 March) is not.
    expect(own.customers.map((c) => [c.customer, c.ledgerUsage])).toEqual([['acme', '20']]);
    const month = t.report('report.2026-03-01_2026-04-01.json');
    expect(month.customers.map((c) => [c.customer, c.ledgerUsage])).toEqual([['bolt', '10']]);

    // The same from the config file, with no flag; and without invoices it says what it needs.
    writeFileSync(join(t.dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: api, profile: stripe }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }\nassure: { ledger: ledger.csv, recording: sent.jsonl, failOn: never, period: 2026-03, invoices: { file: invoices.json }, customerPeriods: invoices }\n');
    err = '';
    expect([await main(['assure', '-c', join(t.dir, 'kirbege.yml'), '-o', join(t.dir, 'again.json')], io), err.includes('══') ? '' : err]).toEqual([0, '']);
    expect(t.report('again.2026-02-15_2026-03-15.json').customers.map((c) => c.customer)).toEqual(['acme']);
    err = '';
    writeFileSync(join(t.dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: api, profile: stripe }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }\nassure: { ledger: ledger.csv, recording: sent.jsonl, failOn: never, period: 2026-03, customerPeriods: invoices }\n');
    expect(await main(['assure', '-c', join(t.dir, 'kirbege.yml')], io)).toBe(2);
    expect(err).toContain('reads each customer\'s period from their invoice: add --invoices');
  });

  it('invoices: a void one gives nobody a period, and the report says once that it was left out', async () => {
    const t = setup('customer,start,end\n');
    const invoice = (id: string, status: string, start: string, end: string) => ({ id, customer: 'bolt', currency: 'usd', status, period: { start, end }, totalMinor: 1000, lines: [{ id: 'l', kind: 'usage', quantity: '10', amountMinor: 1000, period: { start, end } }] });
    writeFileSync(join(t.dir, 'invoices.json'), JSON.stringify([
      invoice('in_1', 'paid', '2026-02-15T00:00:00Z', '2026-03-15T00:00:00Z'), invoice('in_2', 'void', '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z'),
    ]));
    let err = '';
    const io = { stdout: () => {}, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-04-02T09:00:00Z') };
    await main(['assure', '-c', join(t.dir, 'kirbege.yml'), '--period', '2026-03', '--invoices', join(t.dir, 'invoices.json'), '--customer-periods', 'invoices', '-o', join(t.dir, 'report.json')], io);
    const own = t.report('report.2026-02-15_2026-03-15.json');
    expect(own.customers.map((c) => c.customer)).toEqual(['bolt']);
    expect(own.warnings.filter((w) => w.includes('in_2'))).toEqual(['Invoice in_2 for bolt is left out: void, which bills nobody.']);
    expect(err).not.toContain('more than one billing period');
  });

  // AI financial review, 2026-12-16: the period is moved back to the minute and the invoice before was not, so it reached
  // 45 seconds into the run and its 100 units were added: 60.00 "billed beyond the ledger" in place of 40.00 not billed.
  it('invoices: the one before, which ends seconds after the moved start, is not read as this period\'s', async () => {
    const t = setup('customer,start,end\n');
    writeFileSync(join(t.dir, 'ledger.csv'), 'id,customer,quantity,timestamp\na1,acme,100,2026-02-20T00:00:00Z\n');
    const invoice = (id: string, start: string, end: string, quantity: number, over: object = {}) => ({ id, customer: 'acme', currency: 'usd', status: 'paid', period: { start, end }, totalMinor: quantity * 100, lines: [{ id: 'l', kind: 'usage', quantity: String(quantity), amountMinor: quantity * 100, period: { start, end } }], ...over });
    writeFileSync(join(t.dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: api, profile: stripe }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }\nassure: { ledger: ledger.csv, failOn: never, period: 2026-03, invoices: { file: invoices.json }, customerPeriods: invoices }\n');
    writeFileSync(join(t.dir, 'invoices.json'), JSON.stringify([
      invoice('in_1', '2026-01-15T10:23:45Z', '2026-02-15T10:23:45Z', 100), invoice('in_2', '2026-02-15T10:23:45Z', '2026-03-15T10:23:45Z', 60),
    ]));
    let err = '';
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-04-02T09:00:00Z') };
    const code = await main(['assure', '-c', join(t.dir, 'kirbege.yml'), '--json'], io);
    expect([code, err.includes('moved back to the minute')]).toEqual([0, true]);
    const r = JSON.parse(out) as { period: object; discrepancies: { cause: string; impact: { amountMinor: number } }[]; warnings: string[] };
    expect(r.period).toEqual({ start: '2026-02-15T10:23:00Z', end: '2026-03-15T10:23:00Z' });
    expect(r.discrepancies.map((d) => [d.cause, d.impact.amountMinor])).toEqual([['provider_shortfall', 4000]]);
    expect(r.warnings.join('\n')).not.toContain('in_1');
  });

  // AI financial review, 2026-12-16: these paths were only named per period when the command line gave them.
  it('output paths set only in the config are written once a period too, and the closing line lists them', async () => {
    const t = setup('customer,start,end\nacme,2026-02-15T00:00:00Z,2026-03-15T00:00:00Z\nbolt,2026-03-01T00:00:00Z,2026-04-01T00:00:00Z\n');
    writeFileSync(join(t.dir, 'kirbege.yml'), `${readFileSync(join(t.dir, 'kirbege.yml'), 'utf8').replace(' failOn: never }', ' failOn: never, customerPeriods: periods.csv, output: report.json, markdown: summary.md, corrections: corrections/, evidence: evidence }')}`);
    let err = '';
    const io = { stdout: () => {}, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-04-02T09:00:00Z') };
    expect([await main(['assure', '-c', join(t.dir, 'kirbege.yml')], io), err.includes('══') ? '' : err]).toEqual([0, '']);
    const [acme, bolt] = ['2026-02-15_2026-03-15', '2026-03-01_2026-04-01'];
    expect(t.report(`report.${acme}.json`).discrepancies.map((d) => [d.customer, d.cause])).toEqual([['acme', 'never_sent']]);
    expect(t.report(`report.${bolt}.json`).customers.map((c) => c.customer)).toEqual(['bolt']);
    // acme's lost event is in acme's own pack (to bill by hand, as its period has closed, once it is confirmed: no
    // invoice was read), and bolt's run did not write over it.
    expect(readFileSync(join(t.dir, 'corrections', acme, 'CORRECTIONS.md'), 'utf8')).toMatch(/## Confirm first: 1[\s\S]*10\.00 USD[\s\S]*Event a2 was never sent/);
    expect(readFileSync(join(t.dir, 'corrections', bolt, 'CORRECTIONS.md'), 'utf8')).not.toContain('acme');
    for (const path of ['report.json', 'summary.md', join('corrections', 'charges.csv')]) expect(existsSync(join(t.dir, path)), path).toBe(false);
    for (const path of [`summary.${acme}.md`, `summary.${bolt}.md`, join('evidence', acme), join('evidence', bolt)]) expect(existsSync(join(t.dir, path)), path).toBe(true);
    const last = err.trimEnd().split('\n').at(-1)!;
    expect(last).toBe(`2 billing periods reconciled, each customer in their own. Reports: ${join(t.dir, `report.${acme}.json`)}, ${join(t.dir, `report.${bolt}.json`)}. Summaries: ${join(t.dir, `summary.${acme}.md`)}, ${join(t.dir, `summary.${bolt}.md`)}. Corrections: ${join(t.dir, 'corrections', acme)}, ${join(t.dir, 'corrections', bolt)}. Evidence: ${join(t.dir, 'evidence', acme)}, ${join(t.dir, 'evidence', bolt)}.`);
  });

  it('refuses a file it cannot read as periods, and --period beside it', async () => {
    for (const [csv, words] of [
      ['who,from,to\nacme,a,b\n', 'must name the columns customer, start and end'],
      ['customer,start,end\nacme,2026-02-15,2026-03-15\n', 'ISO-8601 times with a timezone'],
      ['customer,start,end\nacme,2026-03-15T00:00:00Z,2026-02-15T00:00:00Z\n', 'end must be after its start'],
      ['customer,start,end\nacme,2026-02-15T00:00:00Z,2026-03-15T00:00:00Z\nacme,2026-02-01T00:00:00Z,2026-03-01T00:00:00Z\n', 'acme is listed twice'],
      ['customer,start,end\n', 'lists no customer'],
    ] as const) {
      const r = await setup(csv).run();
      expect([r.code, r.err.includes(words)], csv).toEqual([2, true]);
    }
    const both = await setup('customer,start,end\n*,2026-02-01T00:00:00Z,2026-03-01T00:00:00Z\n').run(['--period', '2026-02']);
    expect(both.code).toBe(2);
    expect(both.err).toContain('leave out --period, --start and --end');
  });
});
