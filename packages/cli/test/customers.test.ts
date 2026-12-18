import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCustomerMap } from '../../core/src/index.js';
import { main } from '../src/cli.js';

describe('kirbege customers', () => {
  it('reads Stripe customers (GET only), suggests the metadata key, prints no emails, and writes a map on request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-customers-'));
    writeFileSync(join(dir, 'usage.csv'), 'id,customer,quantity,timestamp\n1,acct_1,5,2026-02-01T00:00:00Z\n2,acct_2,5,2026-02-01T00:00:00Z\n');
    writeFileSync(join(dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: api_requests, profile: stripe }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }\nassure: { ledger: usage.csv, period: 2026-02 }\n');
    const calls: string[] = [];
    const fetch = async (url: string, init: { method: string }) => {
      calls.push(`${init.method} ${new URL(url).pathname}${new URL(url).searchParams.get('starting_after') ?? ''}`);
      const after = new URL(url).searchParams.get('starting_after');
      const body = after
        ? { data: [{ id: 'cus_B', email: 'b@private.test', metadata: { account_id: 'acct_2' } }], has_more: false }
        : { data: [{ id: 'cus_A', email: 'a@private.test', metadata: { account_id: 'acct_1' } }, { id: 'cus_X', deleted: true }], has_more: true };
      return { status: 200, text: async () => JSON.stringify(body) };
    };
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: () => {}, color: false, env: { STRIPE_SECRET_KEY: 'rk_test_abc' }, fetch, now: () => new Date('2026-03-02T00:00:00Z') };
    const code = await main(['customers', '-c', join(dir, 'kirbege.yml'), '-o', join(dir, 'map.csv')], io);
    expect(code).toBe(0);
    expect(out).toContain('Best: metadata.account_id, 2 of 2 mapped.');
    expect(out).toContain('customers: { stripeMetadata: account_id }');
    expect(out).not.toContain('private.test');
    expect(readFileSync(join(dir, 'map.csv'), 'utf8')).toBe('customer,stripe_customer_id\nacct_1,cus_A\nacct_2,cus_B\n');
    expect(calls).toEqual(['GET /v1/customers', 'GET /v1/customerscus_X']);
  });

  it('a monthly ledger is read for every month the period touches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-customers-'));
    for (const [month, customer] of [['2026-01', 'acct_1'], ['2026-02', 'acct_2']]) writeFileSync(join(dir, `ledger-${month}.csv`), `id,customer,quantity,timestamp\n${month},${customer},5,${month}-20T00:00:00Z\n`);
    writeFileSync(join(dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: api_requests, profile: stripe }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }\nassure: { ledger: "ledger-{month}.csv", period: 2026-01-15..2026-02-15 }\n');
    const fetch = async () => ({ status: 200, text: async () => JSON.stringify({ data: ['1', '2'].map((n) => ({ id: `cus_${n}`, metadata: { account: `acct_${n}` } })), has_more: false }) });
    let out = '';
    const io = { stdout: (x: string) => { out += x; }, stderr: () => {}, color: false, env: { STRIPE_SECRET_KEY: 'rk_test_abc' }, fetch, now: () => new Date('2026-03-02T00:00:00Z') };
    expect(await main(['customers', '-c', join(dir, 'kirbege.yml')], io)).toBe(0);
    expect(out).toContain('Best: metadata.account, 2 of 2 mapped.');
  });

  it('a customer ID with a comma is written so that assure reads it back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-customers-'));
    writeFileSync(join(dir, 'usage.csv'), 'id,customer,quantity,timestamp\n1,"Acme, Inc",5,2026-02-01T00:00:00Z\n');
    writeFileSync(join(dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: api_requests, profile: stripe }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }\nassure: { ledger: usage.csv, period: 2026-02 }\n');
    const fetch = async () => ({ status: 200, text: async () => JSON.stringify({ data: [{ id: 'cus_A', metadata: { account: 'Acme, Inc' } }], has_more: false }) });
    const io = { stdout: () => {}, stderr: () => {}, color: false, env: { STRIPE_SECRET_KEY: 'rk_test_abc' }, fetch, now: () => new Date('2026-03-02T00:00:00Z') };
    expect(await main(['customers', '-c', join(dir, 'kirbege.yml'), '-o', join(dir, 'map.csv')], io)).toBe(0);
    const written = readFileSync(join(dir, 'map.csv'), 'utf8');
    expect(written).toBe('customer,stripe_customer_id\n"Acme, Inc",cus_A\n');
    expect([...parseCustomerMap(written, 'map.csv').toProvider]).toEqual([['Acme, Inc', 'cus_A']]);
  });
});
