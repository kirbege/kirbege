/**
 * `ledger sql --totals` and `--customers-from`, run for real: the queries are executed by an embedded Postgres
 * (PGlite) through the same read-only export path as production, and the totals they give are compared with what
 * Kirbege computes from the rows themselves. The other dialects share the query's shape and differ only in the
 * pieces `ledgerSql` already varied (names, time literals, time formatting); those are checked as text.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { Decimal } from 'decimal.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { ledgerSql, parseLedger, providerExportSql, type LedgerColumns, type LedgerRow } from '../../core/src/index.js';
import { main } from '../src/cli.js';
import { exportLedger, type PgClient } from '../src/ledger-export.js';

const period = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
const columns: LedgerColumns = { customer: 'account_id', quantity: 'tokens / 1000', timestamp: 'created_at', id: 'request_id', billable: 'not(internal)', name: 'account_name' };

let db: PGlite;
/** node-postgres as `ledger export` uses it, over the embedded database. */
const pg = async (): Promise<PgClient> => ({
  connect: async () => {},
  query: async (q) => {
    const r = await db.query(typeof q === 'string' ? q : q.text, [], typeof q !== 'string' && q.rowMode === 'array' ? { rowMode: 'array' } : {});
    return { rows: r.rows as unknown[], fields: r.fields };
  },
  end: async () => {},
});
const run = async (sql: string) => {
  let csv = '';
  await exportLedger({ dialect: 'postgres', sql, connectionString: 'postgres://embedded', write: (s) => { csv += s; }, pg });
  return csv;
};

/** A compact read, as `assure` does it, in a form that can be compared: sorted lines and the repeats per customer. */
function read(csv: string) {
  const duplicates = new Map<string, { rows: number; quantity: Decimal }>();
  const totals = { found: false };
  const rows = parseLedger(csv, 'usage.csv', { columns, keepFields: ['model'], compact: { period }, duplicates, totals });
  const line = (r: LedgerRow) => ({ customer: r.customer, quantity: new Decimal(r.quantity).toString(), billable: r.billable !== false, model: r.fields?.model ?? '', name: r.fields?.name ?? '', count: r.count, timestamp: r.timestamp });
  return {
    totals: totals.found,
    lines: rows.map(line).sort((a, b) => `${a.customer}|${a.model}|${a.billable}`.localeCompare(`${b.customer}|${b.model}|${b.billable}`)),
    repeats: Object.fromEntries([...duplicates].sort().map(([c, d]) => [c, { rows: d.rows, quantity: d.quantity.toString() }])),
  };
}

beforeAll(async () => {
  db = new PGlite({ extensions: { citext } });
  await db.exec(`
    create table usage (request_id text, account_id text, tokens numeric, created_at timestamptz, internal boolean, model text, account_name text);
    insert into usage values
      ('r1', 'acme', 100,   '2026-02-03T10:00:00Z', false, 'large', 'Acme Inc'),
      ('r1', 'acme', 100,   '2026-02-03T10:00:00Z', false, 'large', 'Acme Inc'),   -- exported twice
      ('r1', 'acme', 100,   '2026-02-03T10:00:00Z', false, 'large', 'Acme Inc'),   -- and a third time
      ('r2', 'acme', 50.5,  '2026-02-05T08:00:00Z', false, 'large', 'Acme Inc'),
      ('r3', 'acme', 7,     '2026-02-06T08:00:00.250Z', false, 'small', 'Acme Inc'),
      (null, 'acme', 3,     '2026-02-07T08:00:00Z', false, 'small', 'Acme Inc'),   -- no ID: two such rows may be
      (null, 'acme', 3,     '2026-02-07T08:00:00Z', false, 'small', 'Acme Inc'),   -- two events, or one exported twice
      ('',   'acme', 4,     '2026-02-07T09:00:00Z', false, 'small', 'Acme Inc'),   -- an empty ID is no ID either
      ('',   'acme', 4,     '2026-02-07T09:00:00Z', false, 'small', 'Acme Inc'),
      ('r4', 'bolt', 10,    '2026-02-08T08:00:00Z', true,  'large', 'Bolt'),       -- internal: not billable
      ('r4', 'bolt', 10,    '2026-02-08T08:00:00Z', true,  'large', 'Bolt'),       -- its repeat is not counted
      ('r5', 'bolt', 20,    '2026-02-09T08:00:00Z', false, 'large', 'Bolt'),
      ('r6', 'bolt', 5,     '2026-01-31T23:59:59Z', false, 'large', 'Bolt'),       -- the month before
      ('r7', 'cora', 1,     '2026-03-01T00:00:00Z', false, 'large', 'Cora'),       -- the period's end is exclusive
      ('r8', 'O''Neil & co', -2, '2026-02-10T08:00:00Z', false, 'large', 'O''Neil'), -- a quote in an ID, a negative quantity
      ('r9', 'dana', 12345678901234567890.123456, '2026-02-11T08:00:00Z', false, 'large', 'Dana'); -- past a float
  `);
});

describe('ledger sql --totals, run by Postgres', () => {
  it('gives the totals, row counts, latest times and exact repeats that Kirbege computes from the rows', async () => {
    const rows = read(await run(ledgerSql({ dialect: 'postgres', table: 'usage', columns, period, extra: ['model'] }).select));
    const totalsCsv = await run(ledgerSql({ dialect: 'postgres', table: 'usage', columns, period, extra: ['model'], totals: true }).select);
    const totals = read(totalsCsv);
    expect(rows.totals).toBe(false);
    expect(totals.totals).toBe(true);
    expect(totals).toEqual({ ...rows, totals: true });
    // And the figures themselves, so the two cannot be wrong together.
    expect(totals.lines).toEqual([
      { customer: 'acme', quantity: '0.3505', billable: true, model: 'large', name: 'Acme Inc', count: 4, timestamp: '2026-02-05T08:00:00.000Z' },
      { customer: 'acme', quantity: '0.021', billable: true, model: 'small', name: 'Acme Inc', count: 5, timestamp: '2026-02-07T09:00:00.000Z' },
      { customer: 'bolt', quantity: '0.02', billable: false, model: 'large', name: 'Bolt', count: 2, timestamp: '2026-02-08T08:00:00.000Z' },
      { customer: 'bolt', quantity: '0.02', billable: true, model: 'large', name: 'Bolt', count: 1, timestamp: '2026-02-09T08:00:00.000Z' },
      { customer: 'dana', quantity: '12345678901234567.890123456', billable: true, model: 'large', name: 'Dana', count: 1, timestamp: '2026-02-11T08:00:00.000Z' },
      { customer: "O'Neil & co", quantity: '-0.002', billable: true, model: 'large', name: "O'Neil", count: 1, timestamp: '2026-02-10T08:00:00.000Z' },
    ]);
    // r1 came three times: two repeats, 200 tokens. Two pairs of rows without an ID: 3 and 4 tokens. The internal ones are not counted.
    expect(totals.repeats).toEqual({ acme: { rows: 4, quantity: '0.207' } });
    // One line per customer, model and billable flag left the database: 6 lines for 14 rows in the period, no IDs.
    expect(totalsCsv.trim().split('\n')).toHaveLength(7);
    expect(totalsCsv).not.toMatch(/r[1-9]/);
  });

  it('customers and IDs that differ only in case are told apart, whatever the column compares them as', async () => {
    await db.exec(`create extension if not exists citext; create table mixed (request_id citext, account_id citext, tokens numeric, created_at timestamptz);
      insert into mixed values ('r1', 'Acme', 5, '2026-02-03T10:00:00Z'), ('r1', 'acme', 7, '2026-02-04T10:00:00Z'), ('x', 'acme', 1, '2026-02-05T10:00:00Z'), ('X', 'acme', 1, '2026-02-05T10:00:00Z')`);
    const cols = { customer: 'account_id', quantity: 'tokens', timestamp: 'created_at', id: 'request_id' };
    const duplicates = new Map<string, { rows: number; quantity: Decimal }>();
    const lines = parseLedger(await run(ledgerSql({ dialect: 'postgres', table: 'mixed', columns: cols, period, totals: true }).select), 'usage.csv', { columns: cols, compact: { period }, duplicates });
    expect(lines.map((r) => [r.customer, r.quantity, r.count]).sort()).toEqual([['Acme', '5', 1], ['acme', '9', 3]]);
    expect(duplicates.size).toBe(0);
    // MySQL compares text that way by default. Run on MySQL 8.4, 2026-12-16: `Acme`, `acme`, `acme ` and `acmé` came out
    // as one customer with one total before, and as four since.
    const mysql = ledgerSql({ dialect: 'mysql', table: 'usage', columns: cols, period, extra: ['model'], totals: true, customers: ['acme'] }).select;
    for (const [col, as] of [['account_id', 'c_customer'], ['request_id', 'c_id'], ['model', 'x0']]) expect(mysql).toContain(`cast(convert(u.${col} using utf8mb4) as binary) as ${as}`);
    expect(mysql).toContain('convert(r.c_customer using utf8mb4) as account_id');
    expect(mysql).toContain("convert(u.account_id using utf8mb4) collate utf8mb4_bin in ('acme')");
  });

  it('without IDs in the mapping, sums the rows as they are and counts those alike in customer, quantity and time', async () => {
    const { id: _id, ...noId } = columns;
    const csv = await run(ledgerSql({ dialect: 'postgres', table: 'usage', columns: noId, period, totals: true }).select);
    expect(csv.split('\n')[0]).toBe('account_id,internal,tokens,created_at,account_name,kirbege_rows,kirbege_first_time,kirbege_repeat_rows,kirbege_repeat_quantity');
    const duplicates = new Map<string, { rows: number; quantity: Decimal }>();
    const lines = parseLedger(csv, 'usage.csv', { columns: noId, compact: { period }, duplicates });
    expect(lines.find((r) => r.customer === 'acme')).toMatchObject({ quantity: '0.3715', count: 9 });
    expect(Object.fromEntries([...duplicates].map(([c, d]) => [c, [d.rows, d.quantity.toString()]]))).toEqual({ acme: [4, '0.207'] });
  });

  it('a customer with a row that has no quantity comes out without a total, and is refused as the row would be', async () => {
    await db.exec(`create table gaps (account_id text, tokens numeric, created_at timestamptz); insert into gaps values ('acme', 5, '2026-02-03T10:00:00Z'), ('acme', null, '2026-02-04T10:00:00Z'), ('bolt', 1, '2026-02-04T10:00:00Z')`);
    const cols = { customer: 'account_id', quantity: 'tokens', timestamp: 'created_at' };
    const csv = await run(ledgerSql({ dialect: 'postgres', table: 'gaps', columns: cols, period, totals: true }).select);
    expect(csv).toContain('acme,,');
    expect(() => parseLedger(csv, 'usage.csv', { columns: cols })).toThrow(/quantity "" is not a decimal number/);
    // Exactly what reading the rows does.
    const rowsCsv = await run(ledgerSql({ dialect: 'postgres', table: 'gaps', columns: cols, period }).select);
    expect(() => parseLedger(rowsCsv, 'usage.csv', { columns: cols })).toThrow(/quantity "" is not a decimal number/);
  });

  it('--customers reads those customers only, by text, quotes and all', async () => {
    const csv = await run(ledgerSql({ dialect: 'postgres', table: 'usage', columns, period, customers: ['bolt', "O'Neil & co", "x') or true --"] }).select);
    const rows = parseLedger(csv, 'usage.csv', { columns });
    expect([...new Set(rows.map((r) => r.customer))].sort()).toEqual(["O'Neil & co", 'bolt']);
    expect(rows).toHaveLength(4);
    // With totals as well: the named customers' totals.
    const totals = parseLedger(await run(ledgerSql({ dialect: 'postgres', table: 'usage', columns, period, customers: ['dana'], totals: true }).select), 'usage.csv', { columns });
    expect(totals.map((r) => r.customer)).toEqual(['dana']);
  });

  it('--customers: an ID holding a backslash names that customer, and cannot end the literal', async () => {
    await db.exec(String.raw`insert into usage values ('b1', 'ACME\jsmith', 1000, '2026-02-09T10:00:00Z', false, 'small', 'J Smith')`);
    try {
      // Run for real: the backslash is written as chr(92), read the same by Postgres and by Redshift.
      const one = ledgerSql({ dialect: 'postgres', table: 'usage', columns, period, customers: [String.raw`ACME\jsmith`] }).select;
      expect(one).toContain("in (('ACME' || chr(92) || 'jsmith'))");
      expect(parseLedger(await run(one), 'usage.csv', { columns }).map((r) => r.customer)).toEqual([String.raw`ACME\jsmith`]);
      // A value written to break out of the literal where a backslash escapes: it names nobody, and widens nothing.
      const hostile = String.raw`x\') or true -- `;
      const none = parseLedger(await run(ledgerSql({ dialect: 'postgres', table: 'usage', columns, period, customers: [hostile] }).select), 'usage.csv', { columns });
      expect(none).toEqual([]);
    } finally {
      await db.exec("delete from usage where request_id = 'b1'");
    }
    // Where a backslash starts an escape inside a literal, it is doubled, so the quote after it is still doubled data.
    for (const dialect of ['bigquery', 'snowflake', 'mysql'] as const) {
      const sql = ledgerSql({ dialect, table: 'analytics.usage', columns, period, customers: [String.raw`ACME\jsmith`, String.raw`x\') or true -- `] }).select;
      expect(sql, dialect).toContain(String.raw`in ('ACME\\jsmith', 'x\\'') or true -- ')`);
    }
    // The same helper writes --meter in provider-sql.
    expect(providerExportSql({ provider: 'metronome', dialect: 'snowflake', schema: 'metronome', meter: String.raw`api\'x`, period }).select).toContain(String.raw`= 'api\\''x'`);
    // A control character has no spelling every database agrees on: refused.
    expect(() => ledgerSql({ dialect: 'mysql', table: 'usage', columns, period, customers: ['a\nb'] })).toThrow(/control character/);
  });
});

describe('ledger sql --totals: what it refuses, and the other dialects', () => {
  const base = { table: 'analytics.usage', period } as const;

  it('refuses a mapping whose sum is not the mapping of the sum, saying what to do', () => {
    const q = (quantity: string) => () => ledgerSql({ ...base, dialect: 'postgres', columns: { ...columns, quantity }, totals: true });
    for (const ok of ['tokens', 'tokens / 1000', 'tokens * 2', '0.5 * tokens', '(tokens / 1000) * 4']) expect(q(ok)).not.toThrow();
    // Two columns, an added constant, a division that does not terminate, a field inside JSON.
    for (const bad of ['input_tokens + output_tokens', 'tokens + 1', 'tokens / 3', 'meta.tokens', 'tokens * rate']) expect(q(bad), bad).toThrow(/must be one column, or one column times or divided by a number.*without --totals/);
    expect(() => ledgerSql({ ...base, dialect: 'postgres', columns: { ...columns, customer: '"c_" + account_id' }, totals: true })).toThrow(/ledgerColumns\.customer .* must be one column for totals/);
    expect(() => ledgerSql({ ...base, dialect: 'postgres', columns: { ...columns, id: 'meta.request' }, totals: true })).toThrow(/ledgerColumns\.id .* must be read from one column/);
    expect(() => ledgerSql({ ...base, dialect: 'postgres', columns: { ...columns, id: 'account_id' }, totals: true })).toThrow(/reads one column as two things/);
    expect(() => ledgerSql({ ...base, dialect: 'postgres', columns, customers: [] })).toThrow(/the list is empty/);
    expect(() => ledgerSql({ ...base, dialect: 'postgres', columns: { ...columns, customer: '"c_" + account_id' }, customers: ['a'] })).toThrow(/must be one column for the query to choose customers/);
  });

  it('writes the same query for BigQuery, Snowflake and MySQL, with each one\'s names, times and text type', () => {
    const of = (dialect: 'bigquery' | 'snowflake' | 'mysql') => ledgerSql({ ...base, dialect, columns, extra: ['model'], totals: true, customers: ['acme'] }).sql;
    const bq = of('bigquery');
    expect(bq).toContain('from `analytics.usage` as u');
    expect(bq).toContain("format_timestamp('%Y-%m-%dT%H:%M:%E3SZ', u.created_at) as c_time");
    expect(bq).toContain("cast(u.account_id as string) in ('acme')");
    expect(bq).toContain('cast(null as string) as request_id');
    const sf = of('snowflake');
    expect(sf).toContain("u.created_at >= '2026-02-01T00:00:00Z'::timestamp_tz");
    expect(sf).toContain('cast(null as varchar) as request_id');
    const my = of('mysql');
    expect(my).toContain("set time_zone = '+00:00';");
    expect(my).toContain('cast(null as char) as request_id');
    for (const sql of [bq, sf, my]) {
      expect(sql).toContain('case when count(r.c_quantity) = count(*) then sum(r.c_quantity * r.n) end as tokens');
      expect(sql).toContain('sum(r.n) as kirbege_rows');
      expect(sql).toContain('group by r.c_customer, r.c_billable, r.x0');
      expect(sql).toContain('group by e.c_customer, e.c_quantity, e.c_time, e.c_id, e.c_billable, e.x0');
    }
  });
});

describe('kirbege ledger export --totals, then assure', () => {
  async function cli(args: string[], extra: Record<string, unknown> = {}) {
    let out = '';
    let err = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-03-05T00:00:00Z'), pg, env: { KIRBEGE_DATABASE_URL: 'postgres://embedded' }, ...extra };
    return { code: await main(args, io as never), out, err };
  }
  function project(meter = '') {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-totals-'));
    writeFileSync(join(dir, 'provider-usage.csv'), 'customer,quantity\nacme,0.3\nbolt,0.02\ndana,12345678901234567.890123456\n');
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: tokens${meter} }
plans:
  growth: { currency: usd, usage: { type: per_unit, unitPrice: "0.0001" } }
ledgerColumns: { customer: account_id, quantity: tokens / 1000, timestamp: created_at, id: request_id, billable: not(internal), name: account_name }
assure: { period: 2026-02, usage: { file: provider-usage.csv }, failOn: never }
`);
    return dir;
  }

  it('reconciles from totals as it does from the rows, then exports only the rows behind the findings', async () => {
    const dir = project();
    const cfg = join(dir, 'kirbege.yml');
    const rowsRun = await cli(['ledger', 'export', '--table', 'usage', '-c', cfg, '-o', join(dir, 'rows.csv')]);
    expect(rowsRun.err).toContain('Exported 14 rows');
    const totalsRun = await cli(['ledger', 'export', '--table', 'usage', '-c', cfg, '-o', join(dir, 'totals.csv'), '--totals']);
    expect(totalsRun.err).toMatch(/Exported 5 lines of totals \(one per customer, with billable and not billable apart\) .*\nThen: kirbege assure --ledger .*totals\.csv --period 2026-02 -o report\.json\nThe usage rows stayed in the database\. For the rows behind the findings: kirbege ledger export --table usage --customers-from report\.json -o detail\.csv/);
    expect(readFileSync(join(dir, 'totals.csv'), 'utf8').trim().split('\n')).toHaveLength(6);
    // ledger check says what the file is, and does not promise matching event by event.
    const check = await cli(['ledger', 'check', join(dir, 'totals.csv'), '-c', cfg]);
    expect(check.out).toContain('totals.csv: 5 totals for 14 usage rows, summed in the database (CSV)');
    expect(check.out).toContain('✓ Ready, as totals per customer. Events cannot be matched one by one from this file');
    expect(check.out).not.toMatch(/ignored: .*kirbege_/);

    const fromRows = await cli(['assure', '-c', cfg, '--ledger', join(dir, 'rows.csv'), '-o', join(dir, 'rows.json')]);
    const fromTotals = await cli(['assure', '-c', cfg, '--ledger', join(dir, 'totals.csv'), '-o', join(dir, 'totals.json')]);
    expect([fromRows.err, fromTotals.err].filter((e) => e.startsWith('kirbege:'))).toEqual([]);
    const strip = (path: string) => {
      const r = JSON.parse(readFileSync(path, 'utf8')) as { summary: unknown; warnings: string[]; discrepancies: { customer: string; category: string; confidence: string; expected: string; actual: string; impact: unknown }[] };
      return { summary: r.summary, warnings: r.warnings, discrepancies: r.discrepancies.map((d) => ({ customer: d.customer, category: d.category, confidence: d.confidence, expected: d.expected, actual: d.actual, impact: d.impact })) };
    };
    const a = strip(join(dir, 'rows.json'));
    expect(strip(join(dir, 'totals.json'))).toEqual(a);
    expect(fromTotals.code).toBe(fromRows.code);
    // The run found something to compare: acme and the customer the provider never counted.
    expect(a.discrepancies.map((d) => d.customer).sort()).toEqual(["O'Neil & co", 'acme']);
    expect(a.warnings.join('\n')).toContain('4 ledger rows repeat another row exactly');

    // Only those two customers' rows leave the database for the detail.
    const detail = await cli(['ledger', 'export', '--table', 'usage', '-c', cfg, '-o', join(dir, 'detail.csv'), '--customers-from', join(dir, 'totals.json')]);
    expect(detail.err).toContain('Exported 10 rows of 2 customers');
    const customers = new Set(readFileSync(join(dir, 'detail.csv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split(',')[1]));
    expect([...customers].sort()).toEqual(["O'Neil & co", 'acme']);
  });

  it('refuses totals where the run needs rows, and says how to get them', async () => {
    const dir = project();
    const cfg = join(dir, 'kirbege.yml');
    await cli(['ledger', 'export', '--table', 'usage', '-c', cfg, '-o', join(dir, 'totals.csv'), '--totals']);
    writeFileSync(join(dir, 'sent.jsonl'), `${JSON.stringify({ id: 'r2', customer: 'acme', eventName: 'tokens', quantity: '0.0505', timestamp: '2026-02-05T08:00:00Z' })}\n`);
    const r = await cli(['assure', '-c', cfg, '--ledger', join(dir, 'totals.csv'), '--recording', join(dir, 'sent.jsonl'), '--evidence', join(dir, 'ev')]);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/totals\.csv holds totals per customer \(ledger export --totals\), and this run needs the usage rows: a send log \(--recording\), evidence packs \(--evidence\)\..*--customers-from <report\.json>/);
    // A meter that takes the last value cannot be summed.
    const last = project(', aggregation: last');
    const refused = await cli(['ledger', 'export', '--table', 'usage', '-c', join(last, 'kirbege.yml'), '--totals']);
    expect(refused.err).toContain('--totals sums usage in the database, and this meter takes the last value');
    // A report with nothing open names no customer.
    writeFileSync(join(dir, 'clean.json'), JSON.stringify({ discrepancies: [{ customer: 'acme', status: 'resolved' }, { customer: '(unmapped)', status: 'open' }] }));
    expect((await cli(['ledger', 'sql', '--dialect', 'postgres', '--table', 'usage', '-c', cfg, '--customers-from', join(dir, 'clean.json')])).err).toContain('the report has no open finding');
    expect((await cli(['ledger', 'sql', '--dialect', 'postgres', '--table', 'usage', '-c', cfg, '--customers-from', join(dir, 'kirbege.yml')])).err).toContain('--customers-from');
  });
});

/**
 * The providers' own exports. The tables below are built from each provider's documented columns, so these tests
 * show the queries are valid SQL that adds up the right rows; they do not show the documentation matches what a
 * provider delivers, which only a real export can.
 */
describe('ledger provider-sql: the provider\'s count from its warehouse export', () => {
  const usageOf = async (sql: string) => Object.fromEntries(parseLedger(await run(sql), 'provider-usage.csv').map((r) => [r.customer, new Decimal(r.quantity).toString()]));

  it('Stripe Data Pipeline: hourly meter summaries of one meter, inside the period', async () => {
    await db.exec(`
      create schema stripe;
      create table stripe.billing_meter_event_summaries (id text, meter_id text, customer_id text, aggregated_value numeric, start_time timestamp, end_time timestamp, value_grouping_window text, merchant_id text);
      insert into stripe.billing_meter_event_summaries values
        ('s1', 'mtr_1', 'cus_a', 10,   '2026-02-01 00:00:00', '2026-02-01 01:00:00', 'hourly', 'acct_1'),
        ('s2', 'mtr_1', 'cus_a', 2.5,  '2026-02-28 23:00:00', '2026-03-01 00:00:00', 'hourly', 'acct_1'),
        ('s3', 'mtr_1', 'cus_a', 99,   '2026-03-01 00:00:00', '2026-03-01 01:00:00', 'hourly', 'acct_1'),  -- next month
        ('s4', 'mtr_1', 'cus_a', 99,   '2026-01-31 23:00:00', '2026-02-01 00:00:00', 'hourly', 'acct_1'),  -- last month
        ('s5', 'mtr_1', 'cus_a', 12.5, '2026-02-01 00:00:00', '2026-02-02 00:00:00', 'daily',  'acct_1'),  -- another window: not added on top
        ('s6', 'mtr_2', 'cus_a', 7,    '2026-02-02 00:00:00', '2026-02-02 01:00:00', 'hourly', 'acct_1'),  -- another meter
        ('s7', 'mtr_1', 'cus_b', 4,    '2026-02-10 05:00:00', '2026-02-10 06:00:00', 'HOURLY', 'acct_1');
    `);
    const q = providerExportSql({ provider: 'stripe', dialect: 'postgres', schema: 'stripe', meter: 'mtr_1', period });
    expect(await usageOf(q.select)).toEqual({ cus_a: '12.5', cus_b: '4' });
    expect(q.sql).toMatch(/^-- Stripe: what the meter counted, from its hourly summaries, per customer, for 2026-02-01T00:00:00Z to 2026-03-01T00:00:00Z \(UTC\)\.\n-- Table and column names are from the provider's documentation \(https:\/\/docs\.stripe\.com\/data\/query-billing-data, read 2026-12-10\)\.\n-- Kirbege has not run this query against the provider's export/);
    // Stripe's own schema names, per warehouse.
    expect(providerExportSql({ provider: 'stripe', dialect: 'snowflake', meter: 'mtr_1', period }).select).toContain('from STRIPE.billing_meter_event_summaries as s');
    expect(providerExportSql({ provider: 'stripe', dialect: 'bigquery', meter: 'mtr_1', period }).select).toContain('from `stripe.billing_meter_event_summaries` as s');
    expect(() => providerExportSql({ provider: 'stripe', dialect: 'postgres', meter: 'mtr_1', period: { start: '2026-02-01T00:30:00Z', end: period.end } })).toThrow(/must start and end on the hour/);
    expect(() => providerExportSql({ provider: 'stripe', dialect: 'postgres', meter: 'mtr_1', period, aggregation: 'last' })).toThrow(/takes the last value/);
    expect(() => providerExportSql({ provider: 'stripe', dialect: 'mysql', meter: 'mtr_1', period })).toThrow(/--dialect must be one of bigquery, snowflake, postgres/);
  });

  it('Metronome data export: events of one type, counted or summed by a property', async () => {
    await db.exec(`
      create schema metronome;
      create table metronome.events (transaction_id text, environment_type text, customer_id text, "timestamp" timestamptz, event_type text, properties text, updated_at timestamptz);
      insert into metronome.events values
        ('t1', 'PRODUCTION', 'acme', '2026-02-01T00:00:00Z', 'tokens', '{"tokens": "1200.5", "model": "large"}', now()),
        ('t2', 'PRODUCTION', 'acme', '2026-02-20T00:00:00Z', 'tokens', '{"tokens": 300}', now()),
        ('t3', 'PRODUCTION', 'acme', '2026-03-01T00:00:00Z', 'tokens', '{"tokens": 999}', now()),   -- the end is exclusive
        ('t4', 'PRODUCTION', 'acme', '2026-02-20T00:00:00Z', 'images', '{"tokens": 999}', now()),   -- another type
        ('t5', 'PRODUCTION', 'bolt', '2026-02-11T00:00:00Z', 'tokens', '{"tokens": 12345678901234567890.25}', now());
    `);
    const sum = providerExportSql({ provider: 'metronome', dialect: 'postgres', schema: 'metronome', meter: 'tokens', property: 'tokens', period });
    expect(await usageOf(sum.select)).toEqual({ acme: '1500.5', bolt: '12345678901234567890.25' });
    const count = providerExportSql({ provider: 'metronome', dialect: 'postgres', schema: 'metronome', meter: 'tokens', period });
    expect(await usageOf(count.select)).toEqual({ acme: '2', bolt: '1' });
    expect(sum.notes.join('\n')).toMatch(/billable metric that filters on properties counts fewer/);
    // The property is read from JSON or text alike in each warehouse.
    expect(providerExportSql({ provider: 'metronome', dialect: 'bigquery', schema: 'billing', meter: 'tokens', property: 'tokens', period }).select).toContain(`sum(cast(json_value(e.properties, '$."tokens"') as bignumeric)) as quantity`);
    expect(providerExportSql({ provider: 'metronome', dialect: 'snowflake', schema: 'billing', meter: 'tokens', property: 'tokens', period }).select).toContain(`sum(cast(json_extract_path_text(to_varchar(e.properties), '"tokens"') as number(38, 12))) as quantity`);
    expect(() => providerExportSql({ provider: 'metronome', dialect: 'postgres', meter: 'tokens', period })).toThrow(/--schema is not set/);
    expect(() => providerExportSql({ provider: 'metronome', dialect: 'postgres', schema: 'm', meter: 'tokens', property: `x') or true --`, period })).toThrow(/cannot quote safely/);
    // An event type is data, not SQL.
    expect(providerExportSql({ provider: 'metronome', dialect: 'postgres', schema: 'm', meter: `o'hare`, period }).select).toContain(`e.event_type = 'o''hare'`);
  });

  it('Orb data export: the quantity on invoice lines of one billable metric, by your own customer IDs', async () => {
    await db.exec(`
      create schema orb;
      create table orb.invoice_line_item_billing (customer_id text, invoice_id text, billable_metric_id text, timeframe_start timestamptz, timeframe_end timestamptz, quantity numeric, voided_at timestamptz);
      create table orb.customer (id text, external_customer_id text);
      insert into orb.customer values ('orb_1', 'acme'), ('orb_2', 'bolt'), ('orb_3', 'cord'), ('orb_4', 'dune');
      insert into orb.invoice_line_item_billing values
        ('orb_1', 'in_1', 'bm_tokens', '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z', 40, null),
        ('orb_1', 'in_1', 'bm_tokens', '2026-02-01T00:00:00Z', '2026-02-15T00:00:00Z', 1.5, null),
        ('orb_1', 'in_0', 'bm_tokens', '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z', 40, '2026-03-02T00:00:00Z'), -- voided
        ('orb_1', 'in_1', 'bm_seats',  '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z', 3, null),                    -- another metric
        ('orb_2', 'in_2', 'bm_tokens', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', 8, null),                    -- last month
        ('orb_2', 'in_3', 'bm_tokens', '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z', 9, null),
        ('orb_3', 'in_4', 'bm_tokens', '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z', 600, null),                  -- two subscriptions,
        ('orb_3', 'in_5', 'bm_tokens', '2026-02-10T00:00:00Z', '2026-03-10T00:00:00Z', 430, null),                  -- one across the edge
        ('orb_4', 'in_6', 'bm_tokens', '2026-01-10T00:00:00Z', '2026-02-10T00:00:00Z', 50, null),                   -- and across the other
        ('orb_4', 'in_7', 'bm_tokens', '2026-02-10T00:00:00Z', '2026-02-20T00:00:00Z', 5, null);
    `);
    const q = providerExportSql({ provider: 'orb', dialect: 'postgres', table: 'orb.invoice_line_item_billing', customerTable: 'orb.customer', meter: 'bm_tokens', period });
    expect(await usageOf(q.select)).toEqual({ acme: '41.5', bolt: '9' });
    expect(q.notes.join('\n')).toMatch(/not a count of events/);
    // cord and dune have a line across the edge: no row, where their other lines alone would read as the whole count.
    expect(q.notes.join('\n')).toMatch(/crosses the edge of the period is left out/);
    expect(await usageOf(providerExportSql({ provider: 'orb', dialect: 'postgres', table: 'orb.invoice_line_item_billing', meter: 'bm_tokens', period }).select)).toEqual({ orb_1: '41.5', orb_2: '9' });
    expect(() => providerExportSql({ provider: 'orb', dialect: 'postgres', meter: 'bm_tokens', period })).toThrow(/--table is not set.*does not give its name/);
  });

  it('the command prints the query, says what it measures, and what to do with the result', async () => {
    let out = '';
    let err = '';
    const code = await main(['ledger', 'provider-sql', '--provider', 'stripe', '--dialect', 'snowflake', '--meter', 'mtr_1', '--period', '2026-02', '-c', '/nonexistent/kirbege.yml'], { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-03-05T00:00:00Z') } as never);
    expect(code).toBe(0);
    expect(out).toContain("where s.meter_id = 'mtr_1'");
    expect(out).toContain("s.start_time >= timestamp '2026-02-01 00:00:00'");
    expect(out).toContain("s.end_time <= timestamp '2026-03-01 00:00:00'");
    expect(err).toMatch(/^This reads what the meter counted, from its hourly summaries\. Save the result as CSV \(customer, quantity\)\./);
    expect(err).toContain('Then: kirbege assure --provider-usage provider-usage.csv --period 2026-02');
  });
});
