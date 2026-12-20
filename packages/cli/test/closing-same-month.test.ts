/**
 * `period: closing` is one month for every command that reads it: last month until the meter's grace after its end has
 * passed, then this month. ledger check resolved it with no grace, so half an hour after March ended (Stripe closes
 * an hour after) it checked April while ledger export and assure read March (found by the onboarding test of 0.2.3).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

async function cli(args: string[], at: string) {
  let out = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { out += s; }, color: false, now: () => new Date(at) };
  return { code: await main(args, io as never), out };
}

describe('period: closing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-closing-'));
  const config = join(dir, 'kirbege.yml');
  writeFileSync(join(dir, 'usage.csv'), 'customer,quantity,timestamp,id\ncus_a,5,2026-03-10T00:00:00Z,e1\n');
  writeFileSync(config, `version: 1
meter: { eventName: tokens, profile: stripe }
plans:
  p: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" } }
assure: { ledger: usage.csv, period: closing }
`);

  it('is March for ledger check within Stripe\'s hour after March, and April after it', async () => {
    const within = await cli(['ledger', 'check', '-c', config], '2026-04-01T00:30:00Z');
    expect(within.out).toContain('Period 2026-03-01T00:00:00Z – 2026-04-01T00:00:00Z: 1 rows inside');
    const after = await cli(['ledger', 'check', '-c', config], '2026-04-01T02:00:00Z');
    expect(after.out).toContain('Period 2026-04-01T00:00:00Z – 2026-05-01T00:00:00Z');
  });
});
