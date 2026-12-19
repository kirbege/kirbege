import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const EX = join(__dirname, '../../../examples/revenue-assurance');

async function cli(args: string[]) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-02T09:00:00Z') };
  return { code: await main(args, io), out, err };
}

/** The example's ledger, as a database with its own schema would export it. */
function ownSchema(dir: string) {
  const [, ...rows] = readFileSync(join(EX, 'ledger.csv'), 'utf8').trim().split('\n');
  const out = ['REQUEST_UUID,ACCOUNT,CALLS,EVENT_MS,INTERNAL,REGION'];
  for (const r of rows) {
    const [id, customer, quantity, timestamp, billable] = r.split(',');
    out.push([id, customer, quantity, Date.parse(timestamp!), billable === 'true' ? 'f' : 't', 'eu'].join(','));
  }
  writeFileSync(join(dir, 'usage.csv'), `${out.join('\n')}\n`);
  for (const f of ['recording.jsonl', 'provider-usage.csv', 'invoices.json']) copyFileSync(join(EX, f), join(dir, f));
  const base = readFileSync(join(EX, 'kirbege.yml'), 'utf8').replace(/\nassure:[\s\S]*$/, '\n');
  return base;
}

describe('a usage export with its own schema', () => {
  it('ledger check suggests the mapping; once pasted, assure finds exactly what it finds in the standard export', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-columns-'));
    const base = ownSchema(dir);
    const config = join(dir, 'kirbege.yml');
    const assure = `assure:\n  ledger: usage.csv\n  period: 2026-01\n  recording: recording.jsonl\n  usage: { file: provider-usage.csv }\n  invoices: { file: invoices.json }\n  failOn: never\n`;
    writeFileSync(config, base + assure);

    const check = await cli(['ledger', 'check', '-c', config]);
    expect(check.code).toBe(1);
    expect(check.out).toContain('Suggested mapping, from the column names and values.');
    expect(check.out).toContain('    customer: ACCOUNT');
    expect(check.out).toContain('    quantity: CALLS');
    expect(check.out).toContain('    timestamp: "ms(EVENT_MS)"');
    expect(check.out).toContain('    id: REQUEST_UUID');
    expect(check.out).toContain('    billable: "not(INTERNAL)"');

    writeFileSync(config, `${base}ledgerColumns:\n  customer: ACCOUNT\n  quantity: CALLS\n  timestamp: "ms(EVENT_MS)"\n  id: REQUEST_UUID\n  billable: "not(INTERNAL)"\n${assure}`);
    const again = await cli(['ledger', 'check', '-c', config]);
    expect(again.out).toContain('✓ Ready: events can be matched one by one.');
    expect(again.code).toBe(0);

    const mine = JSON.parse((await cli(['assure', '-c', config, '--json'])).out) as AssuranceReport;
    const standard = JSON.parse((await cli(['assure', '-c', join(EX, 'billing.yml'), '--ledger', join(EX, 'ledger.csv'), '--recording', join(EX, 'recording.jsonl'),
      '--provider-usage', join(EX, 'provider-usage.csv'), '--invoices', join(EX, 'invoices.json'), '--period', '2026-01', '--fail-on', 'never', '--json'])).out) as AssuranceReport;
    expect(mine.summary).toEqual(standard.summary);
    expect(mine.discrepancies.map((d) => [d.id, d.impact.amountMinor])).toEqual(standard.discrepancies.map((d) => [d.id, d.impact.amountMinor]));
  });

  it('a true/false column nothing reads, named like a mark for usage that is not billed, is said by the check and by the run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-columns-'));
    const base = ownSchema(dir);
    const config = join(dir, 'kirbege.yml');
    const assure = `assure:\n  ledger: usage.csv\n  period: 2026-01\n  usage: { file: provider-usage.csv }\n  invoices: { file: invoices.json }\n  failOn: never\n`;
    // Every column mapped but the one that says which usage is internal: the export reads cleanly, and wrongly.
    const mapped = 'ledgerColumns:\n  customer: ACCOUNT\n  quantity: CALLS\n  timestamp: "ms(EVENT_MS)"\n  id: REQUEST_UUID\n';
    writeFileSync(config, base + mapped + assure);
    const marked = readFileSync(join(dir, 'usage.csv'), 'utf8').trim().split('\n').slice(1).filter((r) => r.split(',')[4] === 't').length;
    expect(marked).toBeGreaterThan(0);

    const check = await cli(['ledger', 'check', '-c', config]);
    expect(check.code).toBe(0);
    expect(check.out).toContain(`! INTERNAL is not read, so every row counts as billable: it is true on ${marked} of `);
    expect(check.out).toContain('add under ledgerColumns in the config: billable: not(INTERNAL). Without it that usage reads as owed, and a customer billed for it is not found.');
    expect(check.out).toContain('! Usable, with the warnings above.');
    expect((JSON.parse((await cli(['ledger', 'check', '-c', config, '--json'])).out) as { unreadBillableFlag: unknown }).unreadBillableFlag).toEqual({ column: 'INTERNAL', mapping: 'billable: not(INTERNAL)', marked });

    const run = JSON.parse((await cli(['assure', '-c', config, '--json'])).out) as AssuranceReport;
    expect(run.warnings.filter((w) => w.includes('INTERNAL'))).toEqual(['usage.csv has a column "INTERNAL" that nothing reads, so every row counts as billable. If it marks usage you do not bill, add billable: not(INTERNAL) under ledgerColumns in kirbege.yml: without it that usage reads as owed, and a customer billed for it is not found (kirbege ledger check counts the rows)']);

    // Read, it is no longer said; REGION, which is no such mark, never was.
    writeFileSync(config, `${base}${mapped}  billable: "not(INTERNAL)"\n${assure}`);
    const read = await cli(['ledger', 'check', '-c', config]);
    expect(read.out).not.toContain('is not read');
    expect(read.out).toContain('ignored: REGION');
    expect((JSON.parse((await cli(['assure', '-c', config, '--json'])).out) as AssuranceReport).warnings.join('\n')).not.toContain('nothing reads');
  });

  it('ledger sql writes the export query from the mapping; it needs ledgerColumns and a known dialect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-sql-'));
    const base = ownSchema(dir);
    const config = join(dir, 'kirbege.yml');
    writeFileSync(config, base);
    expect((await cli(['ledger', 'sql', '-c', config, '--dialect', 'postgres', '--table', 'usage'])).err).toMatch(/has no ledgerColumns/);
    writeFileSync(config, `${base}ledgerColumns: { customer: ACCOUNT, quantity: CALLS, timestamp: "ms(EVENT_MS)", id: REQUEST_UUID }\nassure: { period: closing }\n`);
    expect((await cli(['ledger', 'sql', '-c', config, '--dialect', 'oracle', '--table', 'usage'])).err).toMatch(/--dialect must be one of postgres, bigquery, snowflake, mysql/);
    const r = await cli(['ledger', 'sql', '-c', config, '--dialect', 'bigquery', '--table', 'app.usage']);
    expect(r.code).toBe(0);
    // "closing" on 2 February, after January's invoice closed: February.
    expect(r.out).toContain('-- Usage for 2026-02-01T00:00:00Z to 2026-03-01T00:00:00Z (UTC)');
    expect(r.out).toContain('where u.EVENT_MS >= 1769904000000\n  and u.EVENT_MS < 1772323200000;');
    expect(r.err).toContain('bq query --format=csv');
  });
});
