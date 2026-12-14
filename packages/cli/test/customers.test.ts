import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
});
