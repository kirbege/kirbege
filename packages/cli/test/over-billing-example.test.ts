import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const EX = join(__dirname, '../../../examples/over-billing');

async function cli(args: string[]) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-05-04T09:00:00Z') };
  return { code: await main(args, io), out, err };
}

const rows = (r: AssuranceReport) => r.discrepancies
  .map((d) => [d.customer, d.category, d.confidence, d.impact.direction, d.impact.amount] as const)
  .sort((a, b) => a[0].localeCompare(b[0]) || Number(a[4]) - Number(b[4]));

describe('examples/over-billing: five ways a customer is billed for more than they used', () => {
  it('confirms only what the inputs prove, and prices each finding as the README says', async () => {
    const { code, out } = await cli(['assure', '-c', join(EX, 'kirbege.yml'), '--json']);
    expect(code).toBe(1);
    const r = JSON.parse(out) as AssuranceReport;
    expect(rows(r)).toEqual([
      ['cus_atlas', 'duplicate_usage', 'confirmed', 'over_billed', '-12.00'],
      ['cus_atlas', 'duplicate_usage', 'confirmed', 'over_billed', '-8.00'],
      ['cus_atlas', 'duplicate_usage', 'confirmed', 'over_billed', '-5.00'],
      ['cus_birch', 'non_billable_usage', 'confirmed', 'over_billed', '-4.00'],
      ['cus_cedar', 'pricing', 'confirmed', 'over_billed', '-6.00'],
      ['cus_dune', 'not_in_ledger', 'potential', 'over_billed', '-15.00'],
      ['cus_elm', 'duplicate_usage', 'potential', 'over_billed', '-3.00'],
      ['cus_fir', 'missing_usage', 'confirmed', 'under_billed', '3.00'],
    ]);
    expect(r.summary).toMatchObject({ confirmedOverBilledMinor: 3500, potentialOverBilledMinor: 1800, confirmedUnderBilledMinor: 300, potentialUnderBilledMinor: 0 });
    // The count above the records with nothing behind it says what it rests on, and is never an instruction to credit.
    const dune = r.discrepancies.find((d) => d.customer === 'cus_dune')!;
    expect(dune.cause).toBe('provider_excess');
    expect(dune.evidence.map((e) => e.detail).join('\n')).toContain('it is an over-charge only if your records hold all of cus_dune\'s billable usage');
    expect(dune.recovery.action).toBe('investigate');
    expect(dune.recovery.text).toMatch(/^Find the usage Stripe counted that your records lack before crediting anyone/);
  });

  it('leads the terminal report with what was over-billed, potential apart from confirmed', async () => {
    const { out } = await cli(['assure', '-c', join(EX, 'kirbege.yml')]);
    expect(out).toContain('8 discrepancies: 6 confirmed, 2 potential, 0 to investigate.');
    expect(out).toContain('Over-billed: 35.00 USD confirmed, and 18.00 USD potential (not confirmed, not added in).');
    expect(out).toContain('Not billed: 3.00 USD confirmed.');
    expect(out.indexOf('Over-billed: ')).toBeLessThan(out.indexOf('Not billed: '));
    expect(out).toContain('[high] Confirmed · Counted twice · cus_atlas · over-billed 12.00 USD');
  });

  it('with no send log, a count above the records is potential, and only the invoice\'s price is confirmed', async () => {
    const { code, out } = await cli(['assure', '-c', join(EX, 'totals-only.yml'), '--json']);
    expect(code).toBe(1);
    const r = JSON.parse(out) as AssuranceReport;
    expect(rows(r)).toEqual([
      ['cus_atlas', 'not_in_ledger', 'potential', 'over_billed', '-25.00'],
      ['cus_birch', 'not_in_ledger', 'potential', 'over_billed', '-4.00'],
      ['cus_cedar', 'pricing', 'confirmed', 'over_billed', '-6.00'],
      ['cus_dune', 'not_in_ledger', 'potential', 'over_billed', '-15.00'],
      ['cus_elm', 'not_in_ledger', 'potential', 'over_billed', '-3.00'],
      ['cus_fir', 'missing_usage', 'confirmed', 'under_billed', '3.00'],
    ]);
    expect(r.summary).toMatchObject({ confirmedOverBilledMinor: 600, potentialOverBilledMinor: 4700 });
    const detail = (c: string) => r.discrepancies.find((d) => d.customer === c && d.category === 'not_in_ledger')!.evidence.map((e) => e.detail).join('\n');
    expect(detail('cus_atlas')).toContain('the provider counted exactly 2 times the recorded total');
    expect(detail('cus_birch')).toContain('your records mark 400000 tokens in the period as not billable, the same quantity as the excess');
    // That match is a cause of its own, which says what it looks like and stays potential; the others keep the generic one.
    const birch = r.discrepancies.find((d) => d.customer === 'cus_birch')!;
    expect([birch.cause, birch.confidence]).toEqual(['non_billable_counted', 'potential']);
    expect(birch.title).toContain('the quantity your records mark as not billable, which looks to have been sent and billed');
    expect(birch.recovery!.action).toBe('investigate');
    expect(birch.recovery!.text).toContain('that usage looks to have been sent to Stripe and billed. Check what your sender leaves out before crediting anyone');
    expect(r.discrepancies.filter((d) => d.category === 'not_in_ledger').map((d) => [d.customer, d.cause])).toEqual([['cus_atlas', 'provider_excess'], ['cus_birch', 'non_billable_counted'], ['cus_dune', 'provider_excess'], ['cus_elm', 'provider_excess']]);
  });

  it('a default run fails on potential over-billing alone, and --fail-on confirmed does not', async () => {
    // The two customers whose findings are not confirmed, on their own.
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-over-billing-'));
    const keep = (line: string) => /cus_dune|cus_elm/.test(line);
    const lines = (name: string, header: boolean) => {
      const all = readFileSync(join(EX, name), 'utf8').split('\n').filter(Boolean);
      writeFileSync(join(dir, name), `${[...(header ? [all[0]!] : []), ...all.slice(header ? 1 : 0).filter(keep)].join('\n')}\n`);
    };
    lines('ledger.csv', true);
    lines('provider-usage.csv', true);
    lines('recording.jsonl', false);
    const invoices = JSON.parse(readFileSync(join(EX, 'invoices.json'), 'utf8')) as { customer: string }[];
    writeFileSync(join(dir, 'invoices.json'), JSON.stringify(invoices.filter((i) => keep(i.customer))));
    writeFileSync(join(dir, 'kirbege.yml'), readFileSync(join(EX, 'kirbege.yml'), 'utf8'));
    const args = ['assure', '-c', join(dir, 'kirbege.yml')];
    const byDefault = await cli(args);
    expect(byDefault.out).toContain('2 discrepancies: 0 confirmed, 2 potential, 0 to investigate.');
    expect(byDefault.out).toContain('Over-billed: 18.00 USD potential (not confirmed).');
    expect(byDefault.code).toBe(1);
    expect((await cli([...args, '--fail-on', 'confirmed'])).code).toBe(0);
  });
});
