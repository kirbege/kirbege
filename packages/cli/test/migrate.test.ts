/**
 * `kirbege migrate compare`: Stripe (old) against Metronome (new) through faked APIs, and two saved files. GET
 * only on both; the report is in your customer IDs; exit 1 when the gate fails, 0 when it passes.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const JAN = 1767225600, FEB = 1769904000;
const M_ACME = '6410b767-5e62-43ff-b8aa-e5d2ca386f0e', M_BOLT = '7520c878-6f73-44ff-b8aa-e5d2ca386f0f';
const USD = { id: '2714e483-4ff1-48e4-9e25-ac732e8f24f2', name: 'USD (cents)' };

function stripe() {
  const calls: string[] = [];
  const invoice = (id: string, customer: string, usageCents: number, qty: number) => ({
    id, customer, currency: 'usd', status: 'paid', created: FEB + 3600, livemode: false, total: 4900 + usageCents, period_start: JAN, period_end: FEB,
    lines: { data: [
      { id: `${id}_base`, amount: 4900, quantity: 1, period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_base' } }, parent: { subscription_item_details: { proration: false } } },
      { id: `${id}_use`, amount: usageCents, quantity: qty, period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_metered' } }, parent: { subscription_item_details: { proration: false } } },
    ], has_more: false },
  });
  const fetch = async (url: string, init: { method: string }) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}`);
    const reply = (b: unknown) => ({ status: 200, text: async () => JSON.stringify(b) });
    if (u.pathname === '/v1/invoices') {
      const c = u.searchParams.get('customer');
      return reply({ data: c === 'cus_acme' ? [invoice('in_a', c, 6000, 1300)] : c === 'cus_bolt' ? [invoice('in_b', c, 36000, 2200)] : [], has_more: false });
    }
    if (u.pathname === '/v1/prices/price_metered') return reply({ id: 'price_metered', recurring: { usage_type: 'metered' } });
    if (u.pathname === '/v1/prices/price_base') return reply({ id: 'price_base', recurring: { usage_type: 'licensed' } });
    return { status: 404, text: async () => JSON.stringify({ error: { message: 'no' } }) };
  };
  return { calls, fetch };
}

function metronome(boltUsageCents: number) {
  const calls: string[] = [];
  const inv = (id: string, cust: string, usage: number, qty: number) => ({
    id, customer_id: cust, status: 'FINALIZED', type: 'USAGE', total: 4900 + usage, credit_type: USD, start_timestamp: '2026-01-01T00:00:00+00:00', end_timestamp: '2026-02-01T00:00:00+00:00',
    line_items: [
      { name: 'Platform fee', type: 'scheduled', quantity: 1, total: 4900, credit_type: USD },
      { name: 'API requests', type: 'usage', quantity: qty, total: usage, credit_type: USD },
    ],
  });
  const fetch = async (url: string, init: { method: string }) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}`);
    const reply = (b: unknown) => ({ status: 200, text: async () => JSON.stringify(b) });
    if (u.pathname === '/v1/customers') return reply({ data: [], next_page: null });
    if (u.pathname === `/v1/customers/${M_ACME}/invoices`) return reply({ data: [inv('m_a', M_ACME, 6000, 1300)], next_page: null });
    if (u.pathname === `/v1/customers/${M_BOLT}/invoices`) return reply({ data: [inv('m_b', M_BOLT, boltUsageCents, boltUsageCents / 20 * 1.2)], next_page: null });
    return { status: 404, text: async () => '{"message":"not found"}' };
  };
  return { calls, fetch };
}

async function run(args: string[], extraIo: Record<string, unknown> = {}) {
  let out = '', err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-03T00:00:00Z'), env: { STRIPE_SECRET_KEY: 'sk_test_fake', METRONOME_API_TOKEN: 'tok' }, ...extraIo };
  const code = await main((args[0] === 'migrate' || args[0] === 'customers') && args.includes('metronome') ? [...args, '--allow-live-read'] : args, io as never);
  return { code, out, err };
}

describe('customers --from --to', () => {
  it('pairs Stripe and Metronome customers through matching fields, GET only, and writes the map compare reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-map-'));
    const calls: string[] = [];
    const stripeFetch = async (url: string, init: { method: string }) => {
      calls.push(`${init.method} ${new URL(url).pathname}`);
      return { status: 200, text: async () => JSON.stringify({ data: [
        { id: 'cus_acme', email: 'billing@acme.test', name: 'Acme', metadata: { account_id: 'acme' } },
        { id: 'cus_bolt', metadata: { account_id: 'bolt' } },
        { id: 'cus_gone', metadata: { account_id: 'gone' } },
      ], has_more: false }) };
    };
    const metronomeFetch = async (url: string, init: { method: string }) => {
      calls.push(`${init.method} ${new URL(url).pathname}`);
      return { status: 200, text: async () => JSON.stringify({ data: [
        { id: M_ACME, ingest_aliases: ['acme'], name: 'Acme' }, { id: M_BOLT, ingest_aliases: ['bolt'] }, { id: 'm-new', ingest_aliases: ['newco'] },
      ], next_page: null }) };
    };
    const out = join(dir, 'map.csv');
    const r = await run(['customers', '--from', 'stripe', '--to', 'metronome', '-o', out, '--include-unpaired'], { fetch: stripeFetch, metronomeFetch });
    expect(r.code).toBe(0);
    expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
    expect(r.out).toContain('→ Stripe metadata.account_id = Metronome ingest_alias: 2 matched');
    expect(r.out).not.toMatch(/billing@acme|Acme/);
    expect(readFileSync(out, 'utf8')).toBe(`customer,from,to\nacme,cus_acme,${M_ACME}\nbolt,cus_bolt,${M_BOLT}\ncus_gone,cus_gone,\nm-new,,m-new\n`);
    expect((await run(['customers', '--from', 'stripe', '--to', 'lago'])).err).toMatch(/keep your own customer IDs/);
    expect((await run(['customers', '--from', 'stripe', '--to', 'metronome', '--by', 'oops'], { fetch: stripeFetch, metronomeFetch })).err).toMatch(/<from field>=<to field>/);
  });
});

describe('migrate compare', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-migrate-'));
  writeFileSync(join(dir, 'map.csv'), `customer,from,to,name\nacme,cus_acme,${M_ACME},Acme\nbolt,cus_bolt,${M_BOLT},Bolt\n`);

  it('reads Stripe and Metronome read-only, compares per customer in your IDs, and fails the gate on a difference', async () => {
    const s = stripe(), m = metronome(35000);
    const r = await run(['migrate', 'compare', '--from', 'stripe', '--to', 'metronome', '--map', join(dir, 'map.csv'), '--period', '2026-01', '-c', join(dir, 'none.yml'), '-f', 'markdown', '-o', join(dir, 'parity.md'), '--save-invoices', join(dir, 'inv')], { fetch: s.fetch, metronomeFetch: m.fetch });
    expect(r.code).toBe(1);
    expect([...s.calls, ...m.calls].every((c) => c.startsWith('GET '))).toBe(true);
    expect(r.out).toContain('✗ FAIL: 1 match, 0 within tolerance, 1 mismatch');
    expect(r.out).toContain('✗ bolt (Bolt): MISMATCH, 409.00 USD → 399.00 USD (-10.00 USD, -2.44%)');
    expect(r.out).toContain('usage charges 360.00 → 350.00 (-10.00)');
    // Metronome's fixed charge is compared as the base fee, like Stripe's licensed price: no note on acme or bolt's base.
    expect(r.out).not.toMatch(/base fee|other lines/);
    const md = readFileSync(join(dir, 'parity.md'), 'utf8');
    expect(md).toContain('# Billing migration parity: Stripe to Metronome');
    expect(md).toContain('**Result: FAIL.**');
    expect(md).toContain('| Prepared by | | |');
    // Saved inputs reproduce the same result from files.
    const again = await run(['migrate', 'compare', '--from', join(dir, 'inv', 'from-invoices.json'), '--to', join(dir, 'inv', 'to-invoices.json'), '--map', join(dir, 'map.csv'), '--period', '2026-01', '-c', join(dir, 'none.yml'), '-f', 'json']);
    const json = JSON.parse(again.out);
    expect(json.summary).toMatchObject({ match: 1, mismatch: 1, pass: false });
    expect(json.customers.map((c: { customer: string }) => c.customer)).toEqual(['acme', 'bolt']);
  });

  it('passes with matching invoices, and within a tolerance', async () => {
    expect((await run(['migrate', 'compare', '--from', 'stripe', '--to', 'metronome', '--map', join(dir, 'map.csv'), '--period', '2026-01', '-c', join(dir, 'none.yml')], { fetch: stripe().fetch, metronomeFetch: metronome(36000).fetch })).code).toBe(0);
    const tol = await run(['migrate', 'compare', '--from', 'stripe', '--to', 'metronome', '--map', join(dir, 'map.csv'), '--period', '2026-01', '-c', join(dir, 'none.yml'), '--tolerance', '3%'], { fetch: stripe().fetch, metronomeFetch: metronome(35000).fetch });
    expect(tol.code).toBe(0);
    expect(tol.out).toContain('✓ PASS: 1 match, 1 within tolerance');
  });

  it('refuses unclear input', async () => {
    const bad = async (args: string[]) => (await run(['migrate', 'compare', ...args])).err;
    expect(await bad(['--from', 'stripe', '--to', 'stripe', '--map', join(dir, 'map.csv')])).toMatch(/both stripe/);
    expect(await bad(['--from', 'stripe', '--to', 'metronome'])).toMatch(/needs --map/);
    expect(await bad(['--from', 'nope.json', '--to', 'metronome', '--map', join(dir, 'map.csv')])).toMatch(/neither a provider/);
    expect(await bad(['--from', 'stripe', '--to', 'metronome', '--map', join(dir, 'map.csv'), '--tolerance', 'lots'])).toMatch(/percentage/);
    expect(await bad(['--from', 'stripe', '--to', 'metronome', '--map', join(dir, 'map.csv'), '--start', '2026-01-01T00:00:00Z'])).toMatch(/go together/);
  });
});
