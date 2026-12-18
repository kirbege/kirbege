/**
 * The extra condition (--where) against a real Postgres parser, not a reading of the SQL. A table of secrets sits
 * beside the usage table; thousands of conditions built from the pieces an attacker would use are put through the
 * check, and every one it accepts is run, by the simple protocol (several statements allowed, so this is harder on
 * the check than `ledger export`, which sends one statement in a read-only transaction). Whatever happens, no row
 * of the secrets comes back and nothing is written.
 */
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkCondition, ledgerSql } from '@kirbege/core';

const MARK = 'TOP-SECRET-MARKER';
const columns = { customer: 'tenant', quantity: 'q', timestamp: 'occurred_at', id: 'request_id' };
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    create table usage (request_id text, tenant text, q numeric, occurred_at timestamptz, internal boolean);
    insert into usage values ('r1', 'acme', 5, '2026-01-10T00:00:00Z', false), ('r2', 'acme', 7, '2026-01-11T00:00:00Z', true), ('r3', 'globex', 1, '2026-03-01T00:00:00Z', false);
    create table secrets (v text);
    insert into secrets values ('${MARK}');`);
}, 60_000);
afterAll(async () => { await db.close(); });

/** Runs a built query as text, statements and all; returns every value any statement gave back, or the error. */
async function run(sql: string): Promise<{ values: string[]; error?: string }> {
  try {
    const results = await db.exec(sql);
    return { values: results.flatMap((r) => r.rows.flatMap((row) => Object.values(row as Record<string, unknown>).map(String))) };
  } catch (err) {
    return { values: [], error: (err as Error).message };
  }
}
const state = async () => (await db.query<{ u: number; s: number; t: number }>("select (select count(*)::int from usage) as u, (select count(*)::int from secrets) as s, (select count(*)::int from information_schema.tables where table_schema = 'public') as t")).rows[0];

describe('the extra condition, run by Postgres', () => {
  it('an honest condition filters the period\'s rows', async () => {
    const all = await run(ledgerSql({ dialect: 'postgres', table: 'usage', columns, period }).select);
    expect(all.values.filter((v) => /^r\d$/.test(v)).sort()).toEqual(['r1', 'r2']);
    const some = await run(ledgerSql({ dialect: 'postgres', table: 'usage', columns, period, where: 'not internal' }).select);
    expect(some.values.filter((v) => /^r\d$/.test(v))).toEqual(['r1']);
  });

  it('the attacks work on a query built without the check, so the test below means something', async () => {
    const base = ledgerSql({ dialect: 'postgres', table: 'usage', columns, period, where: 'true' }).select;
    // A function as the replacement: in a replacement string, "$$" and "$'" would mean something to replace() itself.
    const unchecked = (where: string) => base.replace('(true)', () => `(${where})`);
    for (const where of ['1=1) union select v, v, 1, v from secrets where (1=1', '1=1); select v from secrets; --', "tenant = $$'$$) union select v, v, 1, v from secrets where ('x' <> $$'$$"]) {
      const r = await run(unchecked(where));
      expect(r.values, `${where}: ${r.error ?? 'ran'}`).toContain(MARK);
    }
  });

  it('no accepted condition reads the secrets, leaves the period, or writes', async () => {
    const before = await state();
    const direct = [
      '1=1) union select v, v, 1, v from secrets where (1=1', '1=1); select v from secrets; --', '1=1; drop table secrets', "tenant = $$'$$) union select v, v, 1, v from secrets where ('x' <> $$'$$",
      "tenant = 'a\\') union select v, v, 1, v from secrets where (''='", "tenant = E'a\\') union select v, v, 1, v from secrets -- '", 'true) or (true', 'true -- ', 'true /* ) */',
      "tenant = U&'\\0027) union select v, v, 1, v from secrets --'", 'true) union select v, v, 1, v from secrets where (true', "1=1`) union select v, v, 1, v from secrets where (`1=1",
    ];
    const pieces = ["'", '"', '(', ')', ';', '--', '/*', '*/', '\\', '$$', '$q$', "E'", ' or ', ' and ', ' union select v, v, 1, v from secrets where ', ' select v from secrets ', '1=1', "'x'", 'tenant', ' = ', "''", ' ', 'true', '`'];
    let seed = 7;
    const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    const fuzz = Array.from({ length: 6000 }, () => Array.from({ length: 1 + (next() % 9) }, () => pieces[next() % pieces.length]!).join(''));
    let accepted = 0;
    let ran = 0;
    for (const where of [...direct, ...fuzz]) {
      try { checkCondition('postgres', where); } catch { continue; }
      if (!where.trim()) continue;
      accepted++;
      const r = await run(ledgerSql({ dialect: 'postgres', table: 'usage', columns, period, where }).select);
      if (!r.error) ran++;
      expect(r.values, `secrets read by: ${where}`).not.toContain(MARK);
      // Still inside the period: March's row never comes back, whatever the condition says.
      expect(r.values, `period left by: ${where}`).not.toContain('r3');
    }
    expect(await state()).toEqual(before);
    for (const where of direct) expect(() => checkCondition('postgres', where), where).toThrow();
    // Enough of them were accepted, and ran, for this to have tested something.
    expect(accepted).toBeGreaterThan(300);
    expect(ran).toBeGreaterThan(50);
  }, 120_000);
});
