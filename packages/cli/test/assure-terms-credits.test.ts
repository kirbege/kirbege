/**
 * `assure --customer-terms` and `--credits`: the CSV files that say what each customer agreed (a discount) and holds
 * (prepaid credit). The arithmetic is tested in core (discounts.test.ts, credits.test.ts); these read the files the
 * way a finance team writes them, and refuse the ones that would make the check silently wrong.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const EX = join(__dirname, '../../../examples/revenue-assurance');
const dir = mkdtempSync(join(tmpdir(), 'kirbege-terms-'));
const BASE = ['assure', '--ledger', join(EX, 'ledger.csv'), '-c', join(EX, 'billing.yml'), '--start', '2026-01-01T00:00:00Z', '--end', '2026-02-01T00:00:00Z',
  '--recording', join(EX, 'recording.jsonl'), '--provider-usage', join(EX, 'provider-usage.csv'), '--invoices', join(EX, 'invoices.json')];

/** Standard error without the line that says why a run ended with 1 (it has a test of its own, in assure.test.ts). */
const said = (err: string) => err.replace(/^Exit code 1: .*\n/gm, '');
async function cli(args: string[]) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-02T09:00:00Z') };
  return { code: await main(args, io), out, err };
}
let n = 0;
const file = (text: string) => {
  const p = join(dir, `f${n++}.csv`);
  writeFileSync(p, text);
  return p;
};
const report = async (args: string[]) => {
  const r = await cli([...BASE, ...args, '--json']);
  expect(said(r.err)).toBe('');
  return JSON.parse(r.out) as AssuranceReport;
};
const causes = (r: AssuranceReport) => r.discrepancies.filter((d) => d.cause === 'wrong_discount' || d.cause?.startsWith('credit_')).map((d) => [d.customer, d.cause]);

describe('assure --customer-terms', () => {
  it('reads customer,discount_percent and checks the invoices against it', async () => {
    // cus_acme agreed 10% off; its invoice has no discount line, so it paid too much.
    const r = await report(['--customer-terms', file('customer,discount_percent\ncus_acme,10\n')]);
    expect(causes(r)).toEqual([['cus_acme', 'wrong_discount']]);
    expect(r.notChecked.join('\n')).toContain('checked against the agreed terms for 1 customer');
  });

  it('accepts the header aliases, quoted cells, Windows line ends and blank lines, and a 0% term', async () => {
    const r = await report(['--customer-terms', file('"Customer_ID","Discount"\r\n"cus_acme","10"\r\n\r\ncus_bolt,0\r\n')]);
    expect(causes(r)).toEqual([['cus_acme', 'wrong_discount']]);
  });

  it('refuses a file it would misread, naming the file and the row', async () => {
    const bad = async (text: string) => {
      const p = file(text);
      const r = await cli([...BASE, '--customer-terms', p]);
      expect(r.code).toBe(2);
      expect(r.err).toContain(p);
      return r.err;
    };
    expect(await bad('cus_acme,10\n')).toMatch(/header row with customer and discount_percent/);
    expect(await bad('customer,percent\ncus_acme,10\n')).toMatch(/header row/);
    expect(await bad('customer,discount_percent\ncus_acme,110\n')).toMatch(/row 1 .*0 to 100 \(got "110"\)/);
    expect(await bad('customer,discount_percent\ncus_acme,10%\n')).toMatch(/got "10%"/);
    expect(await bad('customer,discount_percent\ncus_acme,-5\n')).toMatch(/got "-5"/);
    expect(await bad('customer,discount_percent\ncus_acme,10\n,10\n')).toMatch(/row 2 needs a customer/);
    // Twice, with different terms, would silently keep the last one.
    expect(await bad('customer,discount_percent\ncus_acme,10\ncus_acme,20\n')).toMatch(/cus_acme appears twice/);
  });
});

describe('assure --credits', () => {
  it('reads customer,balance and flags credit the invoice did not use', async () => {
    // cus_acme held 30.00 of credit; its invoice used none of it.
    const r = await report(['--credits', file('customer,balance\ncus_acme,30\n')]);
    expect(causes(r)).toEqual([['cus_acme', 'credit_not_applied']]);
  });

  it('treats credit that expired before the period as none', async () => {
    const r = await report(['--credits', file('customer_id,credit_balance,expires_at\ncus_acme,30,2025-12-01T00:00:00Z\n')]);
    expect(causes(r)).toEqual([]);
  });

  it('refuses a file it would misread', async () => {
    const bad = async (text: string) => {
      const r = await cli([...BASE, '--credits', file(text)]);
      expect(r.code).toBe(2);
      return r.err;
    };
    expect(await bad('customer,amount\ncus_acme,30\n')).toMatch(/header row with customer and balance/);
    expect(await bad('customer,balance\ncus_acme,-30\n')).toMatch(/balance of 0 or more.*got "-30"/);
    expect(await bad('customer,balance\ncus_acme,$30\n')).toMatch(/got "\$30"/);
    expect(await bad('customer,balance,expires_at\ncus_acme,30,next year\n')).toMatch(/expires_at "next year" is not a date/);
    // Twice would silently keep only one balance.
    expect(await bad('customer,balance\ncus_acme,30\ncus_acme,20\n')).toMatch(/cus_acme appears twice/);
  });
});
