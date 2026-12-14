import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { testFileSchema, type AssuranceReport } from '../../core/src/index.js';
import { ASSURE_OPTIONS, assureCommanderOptions, CONFIG_KEYS_OF_KINDS, directConfigKeys } from '../src/assure-options.js';
import { main } from '../src/cli.js';

const EX = join(__dirname, '../../../examples/revenue-assurance');

async function cli(args: string[]) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-02T09:00:00Z') };
  return { code: await main(args, io), out, err };
}

// One table drives the flags, the config's assure: section and the merge. These checks keep them in step.
describe('the assure options table', () => {
  it('lists every less common option in assure --help', async () => {
    const { out } = await cli(['assure', '--help']);
    const listed = out.slice(out.indexOf('Less common options'));
    const missing = Object.values(ASSURE_OPTIONS).filter((o: { hidden?: boolean }) => o.hidden)
      .map((o) => o.flag.split(',').at(-1)!.trim().split(' ')[0]!).filter((f) => !listed.includes(f));
    expect(missing, 'a hidden option must still appear under "Less common options"').toEqual([]);
  });
  it('covers every key of the config\'s assure: section, and nothing the schema lacks', () => {
    const schemaKeys = Object.keys(testFileSchema.shape.assure.unwrap().shape).sort();
    const tableKeys = [...directConfigKeys(), ...CONFIG_KEYS_OF_KINDS.source, ...CONFIG_KEYS_OF_KINDS.customers].sort();
    expect(tableKeys).toEqual(schemaKeys);
  });

  it('gives every option a flag whose name is its table key', () => {
    const command = new Command();
    for (const o of assureCommanderOptions('kirbege.yml')) command.addOption(o);
    expect(command.options.map((o) => o.attributeName())).toEqual(Object.keys(ASSURE_OPTIONS));
  });

  it('reaches the run from the config alone: every direct key set in assure: has an effect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-options-'));
    for (const f of ['ledger.csv', 'recording.jsonl', 'provider-usage.csv', 'invoices.json']) copyFileSync(join(EX, f), join(dir, f));
    const base = readFileSync(join(EX, 'kirbege.yml'), 'utf8').replace(/\nassure:[\s\S]*$/, '\n');
    const config = join(dir, 'kirbege.yml');
    const write = (extra: string) => writeFileSync(config, `${base}assure:
  ledger: ledger.csv
  period: 2026-01
  recording: recording.jsonl
  usage: { file: provider-usage.csv }
  invoices: { file: invoices.json }
  output: out/first.json
${extra}`);
    write('  failOn: never\n');
    mkdirSync(join(dir, 'out'));
    expect((await cli(['assure', '-c', config])).code).toBe(0);
    const first = JSON.parse(readFileSync(join(dir, 'out/first.json'), 'utf8')) as AssuranceReport;
    for (const d of first.discrepancies) d.status = 'resolved';
    writeFileSync(join(dir, 'out/first.json'), JSON.stringify(first));
    // previous (new in the config), markdown, criticalAmount and plan, from the config only.
    write('  previous: out/first.json\n  markdown: out/summary.md\n  criticalAmount: 1000\n  plan: growth\n  failOn: potential\n');
    const r = await cli(['assure', '-c', config, '--json']);
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out) as AssuranceReport;
    expect(report.discrepancies.every((d) => d.status === 'resolved')).toBe(true);
    expect(report.discrepancies.some((d) => d.severity === 'critical')).toBe(false);
    expect(readFileSync(join(dir, 'out/summary.md'), 'utf8')).toContain('Revenue assurance');
  });

  it('lets a flag replace the config\'s customer mapping as a whole', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-options-'));
    copyFileSync(join(EX, 'ledger.csv'), join(dir, 'ledger.csv'));
    writeFileSync(join(dir, 'map.csv'), 'account_id,stripe_customer_id\ncus_acme,cus_acme\n');
    const base = readFileSync(join(EX, 'kirbege.yml'), 'utf8').replace(/\nassure:[\s\S]*$/, '\n');
    writeFileSync(join(dir, 'kirbege.yml'), `${base}assure: { ledger: ledger.csv, period: 2026-01, customers: { stripeMetadata: app_id }, failOn: never }\n`);
    // Before the table, the flag and the config's mapping were both kept and the run refused them as "both".
    const r = await cli(['assure', '-c', join(dir, 'kirbege.yml'), '--customer-map', join(dir, 'map.csv')]);
    expect(r.err).not.toMatch(/not both/);
    expect(r.code).toBe(0);
  });
});
