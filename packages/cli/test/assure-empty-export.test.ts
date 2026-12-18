/** `kirbege assure` on an export with a header and no rows: it still compares, and says what the comparison rests on. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const HEAD = 'id,customer,quantity,timestamp\n';
const ROWS = '1,acme,100,2026-11-05T00:00:00Z\n2,bolt,50,2026-11-06T00:00:00Z\n';

async function assure(ledger: string) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-empty-'));
  writeFileSync(join(dir, 'l.csv'), ledger);
  writeFileSync(join(dir, 'p.csv'), 'customer,quantity\nacme,100\nbolt,50\n');
  writeFileSync(join(dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: units }\nplans:\n  a: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }\nassure: { ledger: l.csv, period: 2026-11, plan: a }\n');
  let out = '', err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-12-02T09:00:00Z'), env: {} };
  const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--provider-usage', join(dir, 'p.csv')], io as never);
  return { code, out: out + err };
}

describe('assure on an export that returned nothing', () => {
  it('names the empty export, so its findings are not read as over-billing', async () => {
    const r = await assure(HEAD);
    expect(r.out).toContain('l.csv has a header and no rows: the export returned nothing');
    expect(r.out).toContain('Check the export before acting on a finding');
    expect((await assure(HEAD + ROWS)).out).not.toContain('has a header and no rows');
  });

  it('refuses a damaged row by its number', async () => {
    const r = await assure(`${HEAD}${ROWS}3,Acme, Inc,5,2026-11-07T00:00:00Z\n`);
    expect(r.code).toBe(2);
    expect(r.out).toContain('l.csv: row 3: 5 cells where the header has 4: a value with a comma in it needs quotes');
  });
});
