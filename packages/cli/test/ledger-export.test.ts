/**
 * `kirbege ledger export` with a fake Postgres client: what it sends, in what order, and what it writes. Checked
 * against a real Postgres 16 as well (read-only user, a --where that tries to write, a wrong password): see
 * docs/coverage-audit.md.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { exportLedger, redactUrl, type PgClient } from '../src/ledger-export.js';

function fakePg(batches: unknown[][][], fail?: string) {
  const sent: string[] = [];
  let ended = false;
  let i = 0;
  const client: PgClient = {
    connect: async () => {},
    query: async (q) => {
      const text = typeof q === 'string' ? q : q.text;
      sent.push(typeof q === 'string' ? text : `${text} [${q.queryMode ?? q.rowMode ?? ''}]`);
      if (fail && text.startsWith('DECLARE')) throw new Error(fail);
      if (text.startsWith('FETCH')) return { rows: batches[i++] ?? [], fields: [{ name: 'request_id' }, { name: 'account_id' }, { name: 'units' }, { name: 'created_at' }] };
      return { rows: [] };
    },
    end: async () => { ended = true; },
  };
  return { sent, ended: () => ended, factory: async () => client };
}

describe('ledger export', () => {
  it('runs one SELECT through a cursor in a read-only transaction, writes CSV, and always rolls back', async () => {
    const pg = fakePg([[['r1', 'acme', '120', '2026-02-03T10:00:00.000Z'], ['r2', 'acme, "x"', '5', '2026-02-04T00:00:00.000Z']], [['r3', 'bolt', '7', null]]]);
    let csv = '';
    const r = await exportLedger({ dialect: 'postgres', sql: 'select u.a from t as u', connectionString: 'postgres://u:secret@h/db', write: (s) => { csv += s; }, pg: pg.factory, batchSize: 2 });
    expect(r.rows).toBe(3);
    expect(csv).toBe('request_id,account_id,units,created_at\nr1,acme,120,2026-02-03T10:00:00.000Z\nr2,"acme, ""x""",5,2026-02-04T00:00:00.000Z\nr3,bolt,7,\n');
    expect(pg.sent).toEqual([
      'BEGIN TRANSACTION READ ONLY', 'SET LOCAL statement_timeout = 600000', "SET LOCAL TimeZone = 'UTC'",
      'DECLARE kirbege_ledger NO SCROLL CURSOR FOR select u.a from t as u [extended]',
      'FETCH 2 FROM kirbege_ledger [array]', 'FETCH 2 FROM kirbege_ledger [array]', 'ROLLBACK',
    ]);
    expect(pg.ended()).toBe(true);
  });

  it('refuses anything but a SELECT, other databases, and never shows the connection string', async () => {
    const pg = fakePg([], 'connect ECONNREFUSED postgres://u:secret@h/db password=secret');
    await expect(exportLedger({ dialect: 'postgres', sql: 'delete from t', connectionString: 'x', write: () => {}, pg: pg.factory })).rejects.toThrow('single SELECT');
    await expect(exportLedger({ dialect: 'bigquery', sql: 'select 1', connectionString: 'x', write: () => {}, pg: pg.factory })).rejects.toThrow('ledger sql --dialect bigquery');
    const err = await exportLedger({ dialect: 'postgres', sql: 'select 1', connectionString: 'x', write: () => {}, pg: pg.factory }).catch((e: Error) => e);
    expect((err as Error).message).not.toContain('secret');
    expect(pg.sent.at(-1)).toBe('ROLLBACK');
    expect(redactUrl('postgresql://a:b@c/d')).toBe('postgresql://[REDACTED]');
  });

  it('from the CLI: reads the URL from the environment and writes assure.ledger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-ledger-export-'));
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_requests, profile: stripe }
plans:
  growth: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
ledgerColumns: { id: request_id, customer: account_id, quantity: units, timestamp: created_at }
assure: { ledger: usage.csv, period: 2026-02 }
`);
    const pg = fakePg([[['r1', 'acme', '120', '2026-02-03T10:00:00.000Z']]]);
    let err = '';
    const io = { stdout: () => {}, stderr: (s: string) => { err += s; }, color: false, env: {} as Record<string, string>, pg: pg.factory, now: () => new Date('2026-03-02T00:00:00Z') };
    expect(await main(['ledger', 'export', '--table', 'usage_events', '-c', join(dir, 'kirbege.yml')], io)).toBe(2);
    expect(err).toContain('Set KIRBEGE_DATABASE_URL');
    io.env = { KIRBEGE_DATABASE_URL: 'postgres://reader:pw@db/app' };
    expect(await main(['ledger', 'export', '--table', 'usage_events', '-c', join(dir, 'kirbege.yml')], io)).toBe(0);
    expect(readFileSync(join(dir, 'usage.csv'), 'utf8')).toBe('request_id,account_id,units,created_at\nr1,acme,120,2026-02-03T10:00:00.000Z\n');
    expect(pg.sent.find((q) => q.startsWith('DECLARE'))).toContain("u.created_at >= timestamptz '2026-02-01T00:00:00Z'");
    expect(err).toContain('Exported 1 row for 2026-02-01T00:00:00Z – 2026-03-01T00:00:00Z');
  });
});
