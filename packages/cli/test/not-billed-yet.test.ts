/**
 * `kirbege assure` end to end for what the AI financial review of 2026-12-15 (on 15ce8f6) found written to
 * charges.csv as money to bill or credit, and not owed: usage not invoiced yet, an invoice a provider still holds, a
 * customer the usage file does not cover, and customers in another currency behind a customer map.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const row = (id: string, customer: string, quantity: number) => `${id},${customer},${quantity},2026-01-10T00:00:00Z`;
const csv = (...rows: string[]) => `${['id,customer,quantity,timestamp', ...rows].join('\n')}\n`;
const invoice = (customer: string, lines: object[], over: object = {}) => ({ id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', source: 'file', totalMinor: 0, lines, ...over });
const usageLine = (quantity: string, amountMinor: number) => ({ id: 'u', kind: 'usage', quantity, amountMinor, period });
const feeLine = { id: 'f', kind: 'base_fee', amountMinor: 5000, period };

async function assure(files: Record<string, string>, args: string[], at: string, extra: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-not-billed-'));
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date(at), ...extra };
  const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--ledger', join(dir, 'ledger.csv'), ...args.map((a) => (a in files || a === 'fix' ? join(dir, a) : a)), '--json', '--corrections', join(dir, 'fix')], io as never);
  expect(out, err).not.toBe('');
  const report = JSON.parse(out) as AssuranceReport;
  return { code, report, found: report.discrepancies.map((d) => [d.customer, d.confidence, d.cause, d.impact.amountMinor]), charges: readFileSync(join(dir, 'fix', 'charges.csv'), 'utf8').trim().split('\n').slice(1) };
}
const FEE = 'version: 1\nmeter: { eventName: api }\nplans:\n  p: { currency: usd, baseFee: "50.00", usage: { type: per_unit, unitPrice: "0.10" }, chargebee: { itemPrice: api } }\n';
const FLAT = 'version: 1\nmeter: { eventName: api }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }\n';

describe('assure before the invoice for the usage exists', () => {
  const files = { 'kirbege.yml': FEE, 'ledger.csv': csv(row('e1', 'a', 1000)), 'counted.csv': csv(row('e1', 'a', 1000)), 'invoices.json': JSON.stringify([invoice('a', [feeLine])]) };
  const sources = ['--provider-usage', 'counted.csv', '--invoices', 'invoices.json'];

  it('--period closing on 20 January: the fee invoice is not a bill for 0 units, and nothing goes to charges.csv', async () => {
    const r = await assure(files, [...sources, '--period', 'closing'], '2026-01-20T00:00:00Z');
    expect(r.report.period).toEqual(period);
    expect(r.found).toEqual([]);
    expect(r.charges).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.report.notChecked.join('\n')).toContain('the period has not ended, so their usage is not invoiced yet');
  });
  it('the same files in February: 100.00 is on no invoice', async () => {
    const r = await assure(files, [...sources, '--period', '2026-01'], '2026-02-03T00:00:00Z');
    // Whether the usage was theirs to pay (a free trial has no usage line either) is not on a fee's line.
    expect(r.found).toEqual([['a', 'potential', 'invoice_quantity', 10000]]);
    expect(r.report.discrepancies[0]!.notKnown).toEqual(['subscribed', 'discount', 'credit']);
    expect(r.charges).toEqual([]);
    const billed = { ...files, 'invoices.json': JSON.stringify([invoice('a', [feeLine, usageLine('400', 4000)])]) };
    const short = await assure(billed, [...sources, '--period', '2026-01'], '2026-02-03T00:00:00Z');
    expect([short.found, short.charges.length]).toEqual([[['a', 'confirmed', 'invoice_quantity', 6000]], 1]);
  });
});

describe('assure with an invoice Chargebee has not closed', () => {
  const s = (iso: string) => Date.parse(iso) / 1000;
  const run = (status: string, map = false) => {
    const inv = (id: string, st: string, entity_type: string, entity_id: string, amount: number, quantity: number) => ({ invoice: { id, status: st, currency_code: 'USD', line_items: [{ id: `l_${id}`, date_from: s(period.start), date_to: s(period.end) - 1, amount, quantity, entity_type, entity_id }] } });
    const body = (path: string) => (path.endsWith('/subscriptions') ? { list: [{ subscription: { id: 'sub', status: 'active' } }] }
      : path.endsWith('/item_prices/api') ? { item_price: { item_id: 'i' } } : path.endsWith('/items/i') ? { item: { metered: true, usage_calculation: 'sum_of_usages' } }
      : path.endsWith('/usages') ? { list: [{ usage: { quantity: '1000', item_price_id: 'api' } }] }
        : { list: [inv('cb_fee', 'paid', 'plan_item_price', 'pro', 5000, 1), inv('cb_use', status, 'addon_item_price', 'api', 10000, 1000)] });
    const files = { 'kirbege.yml': FEE, 'ledger.csv': csv(row('e1', 'a', 1000)), 'map.csv': 'app_customer,provider_customer\na,cb_a\n' };
    return assure(files, ['--usage-from', 'chargebee', '--invoices-from', 'chargebee', '--period', '2026-01', ...(map ? ['--customer-map', 'map.csv'] : [])], '2026-02-02T00:00:00Z', {
      env: { CHARGEBEE_API_KEY: 'k', CHARGEBEE_SITE: 'acme-test' }, providerFetch: async (url: string) => ({ status: 200, text: async () => JSON.stringify(body(new URL(url).pathname)) }),
    });
  };
  it('pending: nothing is reported as unbilled, by the provider\'s customer ID or through a customer map', async () => {
    for (const map of [false, true]) {
      const r = await run('pending', map);
      expect(r.found, String(map)).toEqual([]);
      expect(r.charges).toEqual([]);
      expect(r.report.notChecked.join('\n')).toContain('(a: invoice cb_use is pending)');
    }
  });
  it('closed: compared, and right', async () => {
    const r = await run('paid');
    expect(r.found).toEqual([]);
    expect(r.report.notChecked.join('\n')).not.toContain('not final');
  });
});

describe('assure with a usage file that covers fewer customers than the invoices', () => {
  it('the customer it lacks is to investigate, and no credit is written', async () => {
    const files = { 'kirbege.yml': FLAT, 'ledger.csv': csv(row('e1', 'a', 100)), 'counted.csv': csv(row('e1', 'a', 100)), 'invoices.json': JSON.stringify([invoice('a', [usageLine('100', 1000)]), invoice('b', [usageLine('50', 500)])]) };
    const r = await assure(files, ['--provider-usage', 'counted.csv', '--invoices', 'invoices.json', '--period', '2026-01'], '2026-02-05T00:00:00Z');
    expect(r.found).toEqual([['b', 'investigate', 'provider_unread', null]]);
    expect(r.charges).toEqual([]);
  });
});

describe('assure --currency with a customer map', () => {
  it('leaves out customers in the other currency by your ID and by the provider\'s', async () => {
    const files = {
      'kirbege.yml': 'version: 1\nmeter: { eventName: api }\nplans:\n  us: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }\n  eu: { currency: eur, usage: { type: per_unit, unitPrice: "0.05" } }\n',
      'ledger.csv': csv(row('e1', 'acct_us', 100), row('e2', 'acct_eu', 1000)),
      'counted.csv': csv(row('e1', 'cus_us', 100), row('e2', 'cus_eu', 1000)),
      'invoices.json': JSON.stringify([invoice('cus_us', [usageLine('100', 1000)]), invoice('cus_eu', [usageLine('1000', 5000)], { currency: 'eur' })]),
      'map.csv': 'app_customer,provider_customer\nacct_us,cus_us\nacct_eu,cus_eu\n',
      'plans.csv': 'customer,plan\nacct_us,us\nacct_eu,eu\n',
    };
    const args = ['--plan', 'us', '--provider-usage', 'counted.csv', '--invoices', 'invoices.json', '--customer-map', 'map.csv', '--customer-plans', 'plans.csv', '--period', '2026-01'];
    for (const [currency, customer, other] of [['usd', 'acct_us', 'eur'], ['eur', 'acct_eu', 'usd']] as const) {
      const r = await assure(files, [...args, '--currency', currency], '2026-02-05T00:00:00Z');
      // Before: "1000 units billed to acct_eu beyond the ledger", 100.00 USD to investigate, and a currency finding.
      expect(r.found, currency).toEqual([]);
      expect(r.report.customers.map((c) => c.customer)).toEqual([customer]);
      expect(r.report.notChecked.join('\n')).toContain(`run again with --currency ${other}`);
    }
  });
});
