import { describe, expect, it } from 'vitest';
import { checkLedger, ConfigError, evalColumnExpr, ledgerSql, objectGetter, parseColumnExpr, parseLedger, parseTestFileText, suggestLedgerColumns, suggestionYaml } from '../src/index.js';

const ev = (src: string, row: Record<string, unknown>) => evalColumnExpr(parseColumnExpr(src), objectGetter(row));

describe('ledgerColumns expressions', () => {
  it('adds, scales and joins exactly, never in floating point', () => {
    expect(ev('input_tokens + output_tokens', { input_tokens: '0.1', output_tokens: '0.2' })).toBe('0.3');
    expect(ev('duration_ms / 3600000', { duration_ms: '5400000' })).toBe('1.5');
    // A division that never ends is rounded half-even to 12 places, the same every time.
    expect(ev('duration_ms / 3600000', { duration_ms: '1000' })).toBe('0.000277777778');
    expect(ev('(a - b) * 2', { a: '10', b: '2.5' })).toBe('15');
    expect(ev('"req_" + request_id', { request_id: '42' })).toBe('req_42');
    expect(ev("'cus_' + account + '_' + region", { account: 'acme', region: 'eu' })).toBe('cus_acme_eu');
  });

  it('reads times from Unix milliseconds or seconds, fields inside JSON, and the opposite of a flag', () => {
    expect(ev('ms(event_ts)', { event_ts: '1768478400000' })).toBe('2026-01-15T12:00:00Z');
    expect(ev('ms(event_ts)', { event_ts: '1768478400123' })).toBe('2026-01-15T12:00:00.123Z');
    expect(ev('seconds(t)', { t: '1768478400' })).toBe('2026-01-15T12:00:00Z');
    expect(ev('payload.account.id', { payload: { account: { id: 'acme' } } })).toBe('acme');
    expect(ev('payload.account', { payload: '{"account":"acme"}' })).toBe('acme'); // a CSV cell holding JSON
    expect(ev('not(internal)', { internal: 't' })).toBe('false');
    expect(ev('`Account ID`', { 'Account ID': 'acme' })).toBe('acme');
    // Headers in another case still match (Snowflake upper-cases them).
    expect(ev('tenant_uuid', { TENANT_UUID: 't1' })).toBe('t1');
  });

  it('leaves the field empty when a column it needs is empty, rather than counting it as zero', () => {
    expect(ev('a + b', { a: '5', b: '' })).toBeUndefined();
    expect(ev('"req_" + id', { id: null })).toBeUndefined();
  });

  it('refuses what it cannot read, saying where', () => {
    expect(() => parseColumnExpr('a + ', 'ledgerColumns.quantity')).toThrow(/ledgerColumns\.quantity: expected a column/);
    expect(() => parseColumnExpr('sum(a)')).toThrow(/unknown function sum\(\)/);
    expect(() => parseColumnExpr('"x" * 2')).toThrow(/text can only be joined with \+/);
    expect(() => parseColumnExpr('a; drop table x')).toThrow(/unexpected ";"/);
    expect(() => ev('a / b', { a: '1', b: '0' })).toThrow(/cannot be divided by/);
    expect(() => ev('a + 1', { a: 'many' })).toThrow(/a is "many", not a number/);
  });

  it('is checked when the config loads', () => {
    const base = 'version: 1\nmeter: { eventName: e }\nplans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } } }\n';
    expect(parseTestFileText(`${base}ledgerColumns: { quantity: a + b }\n`).ledgerColumns).toEqual({ quantity: 'a + b' });
    expect(() => parseTestFileText(`${base}ledgerColumns: { quantity: "a +" }\n`)).toThrow(ConfigError);
    expect(() => parseTestFileText(`${base}ledgerColumns: { amount: a }\n`)).toThrow(/amount/);
  });
});

describe('parseLedger with ledgerColumns', () => {
  const csv = 'REQUEST_UUID,TENANT_UUID,INPUT_TOKENS,OUTPUT_TOKENS,EVENT_TS_MS,IS_INTERNAL,MODEL\nr1,t_acme,1200,300,1768478400000,f,small\nr2,t_bolt,500,500,1768478520000,t,large\n';
  const columns = { customer: 'TENANT_UUID', quantity: 'INPUT_TOKENS + OUTPUT_TOKENS', timestamp: 'ms(EVENT_TS_MS)', id: '"req_" + request_uuid', billable: 'not(IS_INTERNAL)' };

  it('reads any schema through the mapping, and keeps the other columns', () => {
    expect(parseLedger(csv, 'usage.csv', { columns })).toEqual([
      { customer: 't_acme', quantity: '1500', timestamp: '2026-01-15T12:00:00Z', id: 'req_r1', billable: true, fields: expect.objectContaining({ MODEL: 'small' }) },
      { customer: 't_bolt', quantity: '1000', timestamp: '2026-01-15T12:02:00Z', id: 'req_r2', billable: false, fields: expect.objectContaining({ MODEL: 'large' }) },
    ]);
    // JSON Lines with nested objects.
    expect(parseLedger('{"rid":"a","meta":{"acct":"acme"},"n":2}\n', 'u.jsonl', { columns: { customer: 'meta.acct', quantity: 'n * 3', id: 'rid' } }))
      .toEqual([expect.objectContaining({ customer: 'acme', quantity: '6', id: 'a' })]);
  });

  it('maps only what it is told to: the rest is found by its usual name', () => {
    expect(parseLedger('id,account,quantity\ne1,acme,5\n', 'u.csv', { columns: { customer: 'account' } })[0]).toMatchObject({ customer: 'acme', quantity: '5', id: 'e1' });
  });

  it('names a mapped column the export lacks before reading any row, and a value it cannot use', () => {
    expect(() => parseLedger(csv, 'usage.csv', { columns: { ...columns, quantity: 'TOKENS' } })).toThrow(/ledgerColumns\.quantity reads "TOKENS", which usage\.csv does not have\. Its columns: REQUEST_UUID, TENANT_UUID/);
    expect(() => parseLedger('a,c,q\n1,x,lots\n', 'u.csv', { columns: { customer: 'c', quantity: 'q * 2' } })).toThrow(/row 1: ledgerColumns\.quantity \(q \* 2\): q is "lots", not a number/);
  });

  it('reads tab-separated exports as database clients write them (mysql --batch): escapes, and NULL as empty', () => {
    // mysql --batch doubles each backslash: the JSON escape \" arrives as \\" (written \\\\" in this string).
    const tsv = 'request_id\tpayload\tunits\toccurred_at\tbillable\nr1\t{"account": "acme", "note": "a, \\\\"b\\\\"\\\\tc"}\t5\t2026-01-15T12:00:00.000000Z\tNULL\n';
    const [row] = parseLedger(tsv, 'usage.tsv', { columns: { customer: 'payload.account' } });
    expect(row).toMatchObject({ id: 'r1', customer: 'acme', quantity: '5', timestamp: '2026-01-15T12:00:00.000000Z' });
    expect(row!.billable).toBeUndefined();
    expect(JSON.parse(row!.fields!.payload!).note).toBe('a, "b"\tc');
    expect(checkLedger(tsv, 'usage.tsv', { columns: { customer: 'payload.account' } })).toMatchObject({ format: 'tsv', ok: true, customers: 1 });
  });

  it('accepts Postgres booleans (t and f) with or without a mapping', () => {
    expect(parseLedger('customer,quantity,billable\na,1,t\nb,1,f\n', 'u.csv').map((r) => r.billable)).toEqual([true, false]);
  });
});

describe('ledger check: the mapping, and a suggestion when columns are not found', () => {
  const csv = 'REQUEST_UUID,TENANT_UUID,INPUT_TOKENS,OUTPUT_TOKENS,EVENT_TS_MS,IS_INTERNAL,UPDATED_AT\n'
    + Array.from({ length: 30 }, (_, i) => `r${i},t_${i % 4},${100 + i},${10 + i},${1768478400000 + i * 60000},${i % 7 === 0},2026-01-20 10:00:00`).join('\n');

  it('suggests a mapping from names and values, for a person to check', () => {
    const r = checkLedger(csv, 'usage.csv', { period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' } });
    expect(r.ok).toBe(false);
    expect(r.suggestion?.columns).toEqual({ timestamp: 'ms(EVENT_TS_MS)', id: 'REQUEST_UUID', customer: 'TENANT_UUID', quantity: 'INPUT_TOKENS + OUTPUT_TOKENS', billable: 'not(IS_INTERNAL)' });
    // UPDATED_AT is when the row changed, not when the usage happened: never offered.
    expect(JSON.stringify(r.suggestion)).not.toContain('UPDATED_AT');
    expect(r.suggestion!.yaml).toBe(`ledgerColumns:
  customer: TENANT_UUID                     # 4 distinct in 30 rows
  quantity: "INPUT_TOKENS + OUTPUT_TOKENS"  # every token column, added up
  timestamp: "ms(EVENT_TS_MS)"              # Unix milliseconds
  id: REQUEST_UUID                          # unique on every row
  billable: "not(IS_INTERNAL)"              # true marks usage you do not bill
`);
    // The suggestion, once pasted, reads the file cleanly.
    const mapped = checkLedger(csv, 'usage.csv', { period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, columns: r.suggestion!.columns });
    expect(mapped).toMatchObject({ ok: true, customers: 4, mapped: ['customer', 'quantity', 'timestamp', 'id', 'billable'], period: { inside: 25 } });
    expect(mapped.problems.filter((p) => p.level !== 'info')).toEqual([]);
    expect(mapped.suggestion).toBeUndefined();
  });

  it('works from a header alone, on names', () => {
    const s = suggestLedgerColumns(['event_uuid', 'workspace_id', 'api_calls', 'occurred_at', 'created_at'], []);
    expect(s.columns).toEqual({ customer: 'workspace_id', quantity: 'api_calls', timestamp: 'occurred_at', id: 'event_uuid' });
    expect(s.alternatives.timestamp).toEqual(['created_at']);
  });

  it('warns about a time without a zone and a duration in milliseconds', () => {
    const rows = [{ ts: '2026-01-15 10:00:00', acct: 'a', gpu_ms: '7200000', rid: 'x1' }, { ts: '2026-01-15 11:00:00', acct: 'a', gpu_ms: '3600000', rid: 'x2' }];
    const s = suggestLedgerColumns(['ts', 'acct', 'gpu_ms', 'rid'], rows);
    expect(s.columns).toMatchObject({ quantity: 'gpu_ms', timestamp: 'ts' });
    expect(s.notes.join('\n')).toMatch(/ts has no timezone/);
    expect(s.notes.join('\n')).toMatch(/gpu_ms looks like milliseconds\. To bill another unit, divide: for example gpu_ms \/ 3600000/);
    expect(suggestionYaml({ columns: {}, reasons: {}, alternatives: {}, notes: [] })).toBe('');
  });

  it('reports a mapped column the export lacks as an error, not a crash', () => {
    const r = checkLedger('a,b\n1,2\n', 'u.csv', { columns: { customer: 'tenant', quantity: 'b' } });
    expect(r.problems[0]!.message).toBe('ledgerColumns.customer reads "tenant", which this export does not have. Its columns: a, b');
  });
});

describe('ledger sql', () => {
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const columns = { customer: 'payload.account', quantity: 'duration_ms / 3600000', timestamp: 'occurred_at', id: 'request_id', billable: 'not(internal)' };

  it('selects the raw columns the mapping reads, with the period in UTC, for each dialect', () => {
    expect(ledgerSql({ dialect: 'postgres', table: 'billing.events', columns, period, where: "region <> 'test'", extra: ['region'] }).sql).toBe(`-- Usage for 2026-01-01T00:00:00Z to 2026-02-01T00:00:00Z (UTC), for kirbege. Written by \`kirbege ledger sql\`.
copy (
select
  u.request_id,
  u.payload,
  u.duration_ms,
  to_char(u.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as occurred_at,
  u.internal,
  u.region
from billing.events as u
where u.occurred_at >= timestamptz '2026-01-01T00:00:00Z'
  and u.occurred_at < timestamptz '2026-02-01T00:00:00Z'
  and (region <> 'test')
) to stdout with csv header;
`);
    const bq = ledgerSql({ dialect: 'bigquery', table: 'proj.ds.events', columns, period }).sql;
    expect(bq).toContain('to_json_string(u.payload) as payload');
    expect(bq).toContain("format_timestamp('%Y-%m-%dT%H:%M:%E3SZ', u.occurred_at) as occurred_at");
    expect(bq).toContain('from `proj.ds.events` as u');
    expect(ledgerSql({ dialect: 'snowflake', table: 'db.s.events', columns, period }).sql).toContain("u.occurred_at >= '2026-01-01T00:00:00Z'::timestamp_tz");
    const my = ledgerSql({ dialect: 'mysql', table: 'events', columns, period }).sql;
    expect(my).toContain("set time_zone = '+00:00';");
    expect(my).toContain("u.occurred_at >= '2026-01-01 00:00:00'");
  });

  it('filters a Unix time in its own unit, and quotes only names that need it', () => {
    const r = ledgerSql({ dialect: 'postgres', table: 't', period, columns: { customer: 'user', quantity: '`API Calls`', timestamp: 'ms(TS)' } });
    expect(r.sql).toContain('u."user"');
    expect(r.sql).toContain('u."API Calls"');
    expect(r.sql).toContain('u."TS" >= 1767225600000\n  and u."TS" < 1769904000000');
    expect(ledgerSql({ dialect: 'mysql', table: 't', period, columns: { customer: 'c', quantity: 'q', timestamp: 'seconds(ts)' } }).sql).toContain('u.ts >= 1767225600');
  });

  it('on Postgres, quotes a column or table written with a capital letter: the exact name an ORM created', () => {
    // LiteLLM's spend log, as Prisma creates it: a mixed-case table with a "startTime" column. Unquoted, Postgres
    // reads both in lower case and finds neither.
    const columns = { id: 'request_id', customer: 'end_user', quantity: 'prompt_tokens + completion_tokens', timestamp: 'startTime' };
    const pg = ledgerSql({ dialect: 'postgres', table: 'public.LiteLLM_SpendLogs', period, columns, extra: ['model'] });
    expect(pg.select).toBe([
      'select',
      '  u.request_id,',
      '  u.end_user,',
      '  u.prompt_tokens,',
      '  u.completion_tokens,',
      `  to_char(u."startTime" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "startTime",`,
      '  u.model',
      'from public."LiteLLM_SpendLogs" as u',
      `where u."startTime" >= timestamptz '2026-01-01T00:00:00Z'`,
      `  and u."startTime" < timestamptz '2026-02-01T00:00:00Z'`,
    ].join('\n'));
    // Summed in the database, the quantity must be one column: LiteLLM keeps the sum in total_tokens.
    const totals = ledgerSql({ dialect: 'postgres', table: 'LiteLLM_SpendLogs', period, columns: { ...columns, quantity: 'total_tokens' }, extra: ['model'], totals: true });
    expect(totals.select).toContain('from "LiteLLM_SpendLogs" as u');
    expect(totals.select).toContain('max(r.c_time) as "startTime"');
    // A lower-case name is left to the database, as before; so is every name in the other dialects.
    expect(ledgerSql({ dialect: 'postgres', table: 'billing.usage_events', period, columns: { customer: 'tenant', quantity: 'q', timestamp: 'occurred_at' } }).select).toContain('from billing.usage_events as u\nwhere u.occurred_at >=');
    expect(ledgerSql({ dialect: 'snowflake', table: 'DB.PUBLIC.USAGE', period, columns: { customer: 'TENANT', quantity: 'Q', timestamp: 'startTime' } }).select).toContain('from DB.PUBLIC.USAGE as u\nwhere u.startTime >=');
  });

  it('needs the customer, quantity and a time column it can filter on', () => {
    expect(() => ledgerSql({ dialect: 'postgres', table: 't', period, columns: { customer: 'c', quantity: 'q' } })).toThrow(/ledgerColumns\.timestamp is not set/);
    expect(() => ledgerSql({ dialect: 'postgres', table: 't', period, columns: { customer: 'c', quantity: 'q', timestamp: 'meta.ts' } })).toThrow(/must be one column, or ms\(column\)/);
    expect(() => ledgerSql({ dialect: 'postgres', table: 'x; drop table y', period, columns: { customer: 'c', quantity: 'q', timestamp: 't' } })).toThrow(/characters a table name cannot have/);
  });
});
