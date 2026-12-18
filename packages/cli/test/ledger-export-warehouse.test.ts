/**
 * `ledger export` for BigQuery and Snowflake, with fake drivers: what is sent, in what order, what is refused, and the
 * CSV written. Not yet run against a real BigQuery project or Snowflake account.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { exportWarehouse, snowflakeSettings, type BigQueryFactory, type SnowflakeFactory } from '../src/ledger-export.js';

function fakeBigQuery(statementType = 'SELECT', pages: Record<string, unknown>[][] = [[{ request_id: 'r1', account_id: 'acme', tokens: { value: '120' }, created_at: '2026-11-03T10:00:00.000Z' }], [{ request_id: 'r2', account_id: 'bolt', tokens: 7, created_at: '2026-11-04T00:00:00.000Z' }]]) {
  const jobs: { query: string; dryRun?: boolean; location?: string }[] = [];
  const factory: BigQueryFactory = async () => ({
    createQueryJob: async (o) => {
      jobs.push(o);
      return [{
        metadata: { statistics: { query: { statementType, totalBytesProcessed: '2500000000' } } },
        getQueryResults: async ({ pageToken }) => {
          const i = pageToken ? Number(pageToken) : 0;
          return [pages[i] ?? [], i + 1 < pages.length ? { pageToken: String(i + 1) } : null, { schema: { fields: [{ name: 'request_id' }, { name: 'account_id' }, { name: 'tokens' }, { name: 'created_at' }] } }];
        },
      }];
    },
  });
  return { jobs, factory };
}

function fakeSnowflake(fail?: string) {
  const sent: string[] = [];
  let destroyed = false;
  let settings: Record<string, string> = {};
  const factory: SnowflakeFactory = async (o) => {
    settings = o;
    return {
      connect: (cb) => cb(undefined),
      execute: ({ sqlText, complete }) => {
        sent.push(sqlText);
        if (fail && sqlText.startsWith('select')) return complete(new Error(fail), undefined as never);
        complete(undefined, {
          getColumns: () => ['REQUEST_ID', 'ACCOUNT_ID', 'TOKENS', 'CREATED_AT'].map((n) => ({ getName: () => n })),
          streamRows: () => (async function* () {
            yield { REQUEST_ID: 'r1', ACCOUNT_ID: 'acme', TOKENS: 120, CREATED_AT: '2026-11-03T10:00:00.000Z' };
            yield { REQUEST_ID: 'r2', ACCOUNT_ID: 'b,c', TOKENS: 7, CREATED_AT: '2026-11-04T00:00:00.000Z' };
          })(),
        });
      },
      destroy: (cb) => { destroyed = true; cb(undefined); },
    };
  };
  return { sent, destroyed: () => destroyed, settings: () => settings, factory };
}

describe('ledger export from BigQuery', () => {
  it('dry-runs first, refuses anything but a single SELECT, then reads page by page into CSV', async () => {
    const bq = fakeBigQuery();
    let csv = '', note = '';
    const r = await exportWarehouse({ dialect: 'bigquery', sql: 'select 1 from `p.d.t`;', env: { GOOGLE_CLOUD_PROJECT: 'proj' }, write: (s) => { csv += s; }, note: (s) => { note += s; }, bigquery: bq.factory, location: 'EU' });
    expect(r.rows).toBe(2);
    expect(bq.jobs.map((j) => [j.dryRun ?? false, j.location])).toEqual([[true, 'EU'], [false, 'EU']]);
    expect(bq.jobs[0]!.query).toBe('select 1 from `p.d.t`');
    expect(note).toBe('BigQuery dry run: a single SELECT reading 2.50 GB.\n');
    expect(csv).toBe('request_id,account_id,tokens,created_at\nr1,acme,120,2026-11-03T10:00:00.000Z\nr2,bolt,7,2026-11-04T00:00:00.000Z\n');
    const script = fakeBigQuery('SCRIPT');
    await expect(exportWarehouse({ dialect: 'bigquery', sql: 'select 1; delete from t', env: {}, write: () => {}, bigquery: script.factory })).rejects.toThrow(/classifies the query as SCRIPT/);
    expect(script.jobs).toHaveLength(1); // only the dry run: nothing executed
    await expect(exportWarehouse({ dialect: 'bigquery', sql: 'delete from t', env: {}, write: () => {}, bigquery: script.factory })).rejects.toThrow(/single SELECT/);
  });
});

describe('ledger export from Snowflake', () => {
  it('sets a timeout and UTC, runs one SELECT, streams rows into CSV, and always closes', async () => {
    const sf = fakeSnowflake();
    let csv = '';
    const r = await exportWarehouse({ dialect: 'snowflake', sql: 'select u.a from t as u', env: { SNOWFLAKE_ACCOUNT: 'xy123', SNOWFLAKE_USER: 'reader', SNOWFLAKE_PRIVATE_KEY_PATH: '/k.p8', SNOWFLAKE_ROLE: 'USAGE_READER' }, write: (s) => { csv += s; }, snowflake: sf.factory, batchSize: 1 });
    expect(r.rows).toBe(2);
    expect(sf.sent).toEqual(["alter session set statement_timeout_in_seconds = 600, query_tag = 'kirbege-ledger-export', timezone = 'UTC'", 'select u.a from t as u']);
    expect(csv).toBe('REQUEST_ID,ACCOUNT_ID,TOKENS,CREATED_AT\nr1,acme,120,2026-11-03T10:00:00.000Z\nr2,"b,c",7,2026-11-04T00:00:00.000Z\n');
    expect(sf.settings()).toMatchObject({ account: 'xy123', username: 'reader', authenticator: 'SNOWFLAKE_JWT', privateKeyPath: '/k.p8', role: 'USAGE_READER' });
    expect(sf.destroyed()).toBe(true);
  });

  it('passes the passphrase of an encrypted key file to the driver, and never prints it', async () => {
    const env = { SNOWFLAKE_ACCOUNT: 'a', SNOWFLAKE_USER: 'reader', SNOWFLAKE_PRIVATE_KEY_PATH: '/k.p8', SNOWFLAKE_PRIVATE_KEY_PASSPHRASE: 'open-sesame-42' };
    expect(snowflakeSettings(env)).toMatchObject({ authenticator: 'SNOWFLAKE_JWT', privateKeyPath: '/k.p8', privateKeyPass: 'open-sesame-42' });
    expect(snowflakeSettings({ ...env, SNOWFLAKE_PRIVATE_KEY_PASSPHRASE: undefined })).not.toHaveProperty('privateKeyPass');
    const sf = fakeSnowflake('could not decrypt the key with open-sesame-42');
    const err = await exportWarehouse({ dialect: 'snowflake', sql: 'select 1', env, write: () => {}, snowflake: sf.factory }).catch((e) => e);
    expect(err.message).toBe('The Snowflake export failed: could not decrypt the key with [REDACTED]');
  });

  it('needs credentials from the environment and never prints the password', async () => {
    expect(() => snowflakeSettings({ SNOWFLAKE_ACCOUNT: 'a' })).toThrow(/SNOWFLAKE_USER, SNOWFLAKE_PRIVATE_KEY_PATH \(or SNOWFLAKE_PASSWORD\)/);
    const sf = fakeSnowflake('login failed for reader with hunter2-secret');
    const err = await exportWarehouse({ dialect: 'snowflake', sql: 'select 1', env: { SNOWFLAKE_ACCOUNT: 'a', SNOWFLAKE_USER: 'reader', SNOWFLAKE_PASSWORD: 'hunter2-secret' }, write: () => {}, snowflake: sf.factory }).catch((e) => e);
    expect(err.message).toBe('The Snowflake export failed: login failed for reader with [REDACTED]');
    expect(sf.destroyed()).toBe(true);
  });
});

describe('ledger export --dialect bigquery from the CLI', () => {
  it('builds the query from the config and writes the usage file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-bq-'));
    writeFileSync(join(dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: tokens }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" } }\nledgerColumns: { customer: account_id, quantity: tokens, timestamp: created_at, id: request_id }\nassure: { ledger: usage.csv, period: 2026-11 }\n');
    const bq = fakeBigQuery();
    let err = '';
    const code = await main(['ledger', 'export', '--table', 'proj.analytics.usage_events', '--dialect', 'bigquery', '-c', join(dir, 'kirbege.yml')], { stdout: () => {}, stderr: (s) => { err += s; }, color: false, env: {}, bigquery: bq.factory } as never);
    expect(code).toBe(0);
    expect(bq.jobs[0]!.query).toMatch(/^select[\s\S]*from `proj\.analytics\.usage_events` as u/);
    expect(readFileSync(join(dir, 'usage.csv'), 'utf8').split('\n')[0]).toBe('request_id,account_id,tokens,created_at');
    expect(err).toContain('Exported 2 rows');
    expect(err).toContain('checked by a dry run to be a single SELECT');
  });
});
