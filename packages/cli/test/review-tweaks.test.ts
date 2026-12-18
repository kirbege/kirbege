/** The 2026-12-10 review: what the terminal shows of a report, the next steps it suggests, and `kirbege explain`. */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';
import { nextSteps } from '../src/assure.js';

const EX = join(__dirname, '../../../examples/revenue-assurance');
const CONFIG = join(EX, 'kirbege.yml');
const NOW = () => new Date('2026-02-03T09:00:00Z');
const dir = mkdtempSync(join(tmpdir(), 'kirbege-review-'));

async function cli(args: string[]) {
  let out = '';
  let err = '';
  const code = await main(args, { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, now: NOW });
  return { code, out, err };
}

describe('the terminal report', () => {
  it('says the provider\'s invoice-revision note once, not under every finding', async () => {
    const r = await cli(['assure', '-c', CONFIG]);
    const note = 'Stripe can instead replace it with a revised invoice';
    expect(r.out.split(note).length - 1).toBe(1);
    expect(r.out).toMatch(/For the \d findings above whose invoice is finalized: If the period's invoice is still open/);
  });

  it('--customer shows only those customers\' findings, and keeps the totals and exit code of the whole run', async () => {
    const r = await cli(['assure', '-c', CONFIG, '--customer', 'cus_cove']);
    expect(r.out).toContain('Showing the findings for cus_cove only (1 of 4)');
    expect(r.out).toContain('Confirmed, not billed     300.00 USD');
    expect(r.out).toContain('disc_1cab9c955736fd16');
    expect(r.out).not.toContain('disc_f68e95c45b3a3a29'); // cus_acme's
    expect(r.code).toBe(1);
  });

  it('--summary prints the totals and causes only; --limit caps each cause', async () => {
    const s = await cli(['assure', '-c', CONFIG, '--summary']);
    expect(s.out).toContain('Causes, largest first:');
    expect(s.out).not.toContain('disc_1cab9c955736fd16');
    expect(s.out).toContain('4 open findings not listed (--summary)');
    const capped = await cli(['assure', '-c', CONFIG, '--limit', '0']);
    expect(capped.out).toContain('disc_1cab9c955736fd16');
    expect((await cli(['assure', '-c', CONFIG, '--limit', 'some'])).code).toBe(2);
    // Refused before the run starts: nothing is written (or uploaded) first, with --json too.
    const kept = join(dir, 'not-written.json');
    const bad = await cli(['assure', '-c', CONFIG, '--limit', 'all', '-o', kept, '--json']);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--limit must be a whole number');
    expect(bad.out).toBe('');
    expect(existsSync(kept)).toBe(false);
  });

  it('ends with the flags worth running next, and stops suggesting the ones used', async () => {
    const r = await cli(['assure', '-c', CONFIG]);
    expect(r.out).toContain('Next:\n  --corrections corrections/');
    const out = join(dir, 'r.json');
    const all = await cli(['assure', '-c', CONFIG, '-o', out, '--corrections', join(dir, 'c'), '--evidence', join(dir, 'e')]);
    expect(all.out).toContain(`kirbege explain <id> -r ${out}`);
    expect(all.out).not.toContain('--corrections corrections/');
  });

  it('suggests nothing when nothing is open', () => {
    const report = { discrepancies: [] } as unknown as AssuranceReport;
    expect(nextSteps(report, {}, false)).toEqual([]);
  });
});

describe('kirbege explain', () => {
  const reportPath = join(dir, 'report.json');

  it('lists the findings, then explains one from a short ID', async () => {
    await cli(['assure', '-c', CONFIG, '-o', reportPath]);
    const list = await cli(['explain', '-r', reportPath]);
    expect(list.code).toBe(0);
    expect(list.out).toContain('4 findings in');
    expect(list.out).toContain('disc_1cab9c955736fd16');
    const one = await cli(['explain', '1cab9c', '-r', reportPath]);
    expect(one.code).toBe(0);
    expect(one.out).toContain('Late usage for cus_cove');
    expect(one.out).toContain('Confirmed: your own data proves this difference.');
    // With no invoices read, the same finding says what is not known.
    const open = join(dir, 'no-invoices.json');
    const bare = join(dir, 'no-invoices.yml');
    writeFileSync(bare, readFileSync(CONFIG, 'utf8').replace(/^ {2}invoices: .*\n/m, '').replace('ledger: ', `ledger: ${EX}/`).replace('recording: ', `recording: ${EX}/`).replace('file: provider', `file: ${EX}/provider`));
    await cli(['assure', '-c', bare, '-o', open]);
    const unsure = (await cli(['explain', '1cab9c', '-r', open])).out;
    expect(unsure).toContain('Potential: the records disagree, but not everything a confirmed loss needs is known');
    expect(unsure).toContain('Not known (credit): potential, not confirmed: whether prepaid credit paid for it is not known (no invoices were read)');
    expect(one.out).toContain('Should have been 1000 API requests, was 0 API requests.');
    expect(one.out).toContain('Calculation:');
    expect(one.out).toContain('Kirbege only reads billing data.');
  });

  it('keeps a potential finding potential, and prints JSON', async () => {
    const one = await cli(['explain', 'disc_76ddcd829b81dd55', '-r', reportPath, '--json']);
    const e = JSON.parse(one.out) as { certainty: string; money: string; calculation: string };
    expect(e.certainty).toMatch(/^Potential/);
    expect(e.money).toMatch(/^Possibly/);
    expect(e.calculation).toBeTruthy();
  });

  it('refuses an unknown or ambiguous ID and a file that is not a report', async () => {
    expect((await cli(['explain', 'ffff', '-r', reportPath])).err).toContain('No finding ffff');
    expect((await cli(['explain', 'disc_', '-r', reportPath])).err).toContain('matches 4 findings');
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"x":1}');
    expect((await cli(['explain', '-r', bad])).code).toBe(2);
    expect((await cli(['explain', '-r', join(dir, 'missing.json')])).err).toContain('kirbege assure -o');
    expect(readFileSync(reportPath, 'utf8')).toContain('disc_1cab9c955736fd16');
  });
});
