import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

/**
 * `assure` with invoices read from Stripe also reads the customers' credit grants (GET only), and compares what the
 * grants held when the invoice was finalized with the credit on the invoice.
 */
const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const FEB = unix('2027-02-01T00:00:00Z');
const FINAL = unix('2027-02-01T01:00:00Z');

function setup(extra = '') {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-stripe-credits-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\ne1,cus_a,1000,2027-01-05T12:00:00Z\ne2,cus_b,500,2027-01-12T12:00:00Z\n');
  writeFileSync(join(dir, 'credits.csv'), 'customer,balance\ncus_a,40\n');
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: units, profile: stripe }
plans:
  a: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, stripe: { price: price_a } }
assure: { ledger: ledger.csv, period: 2027-01, plan: a, usage: stripe, invoices: stripe, failOn: never${extra} }
`);
  return join(dir, 'kirbege.yml');
}

interface Fake {
  creditOnInvoice: number; grants: Record<string, unknown[]>; ledger: Record<string, unknown[]>; refuseCredits?: boolean;
  /** Stripe lists invoices by when they were made: a customer billed before comes with December's (made as January starts) and February's. */
  otherPeriods?: boolean;
}
function fake(f: Fake) {
  const calls: string[] = [];
  const usage: Record<string, number> = { cus_a: 1000, cus_b: 500 };
  const fetch = async (url: string, init: { method: string }) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}`);
    const customer = u.searchParams.get('customer') ?? '';
    const body = (() => {
      if (u.pathname === '/v1/prices/price_a') return { id: 'price_a', currency: 'usd', recurring: { usage_type: 'metered', meter: 'mtr_1', interval: 'month' } };
      if (u.pathname === '/v1/billing/meters/mtr_1/event_summaries') return { data: [{ id: 's1', aggregated_value: usage[customer] ?? 0 }], has_more: false };
      if (u.pathname === '/v1/invoices') {
        const charge = (usage[customer] ?? 0) * 10;
        const credit = customer === 'cus_a' ? f.creditOnInvoice : 0;
        const other = (id: string, from: string, to: string) => ({
          id: `${id}_${customer}`, customer, currency: 'usd', status: 'paid', total: 3000, period_start: unix(from), period_end: unix(to),
          status_transitions: { finalized_at: unix(to) + 3600 },
          lines: { data: [{ id: 'il_1', amount: 3000, quantity: 300, period: { start: unix(from), end: unix(to) }, pricing: { price_details: { price: 'price_a' } }, parent: { type: 'subscription_item_details', subscription_item_details: { subscription: `sub_${customer}` } } }], has_more: false },
        });
        return { data: [...(f.otherPeriods ? [other('in_dec', '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z'), other('in_feb', '2027-02-01T00:00:00Z', '2027-03-01T00:00:00Z')] : []), {
          id: `in_${customer}`, customer, currency: 'usd', status: 'paid', total: charge - credit, period_start: unix('2027-01-01T00:00:00Z'), period_end: FEB,
          status_transitions: { finalized_at: FINAL },
          lines: { data: [{ id: 'il_1', amount: charge, quantity: usage[customer], period: { start: unix('2027-01-01T00:00:00Z'), end: FEB }, pricing: { price_details: { price: 'price_a' } }, parent: { type: 'subscription_item_details', subscription_item_details: { subscription: `sub_${customer}` } } }], has_more: false },
          ...(credit ? { total_pretax_credit_amounts: [{ amount: credit, type: 'credit_balance_transaction' }] } : {}),
        }], has_more: false };
      }
      if (u.pathname === '/v1/billing/credit_grants' || u.pathname === '/v1/billing/credit_balance_transactions') {
        if (f.refuseCredits) return 403;
        return { data: (u.pathname.endsWith('credit_grants') ? f.grants : f.ledger)[customer] ?? [], has_more: false };
      }
      return undefined;
    })();
    if (body === 403) return { status: 403, text: async () => JSON.stringify({ error: { message: 'The provided key does not have the required permissions for this endpoint.', type: 'invalid_request_error' } }) };
    return body === undefined ? { status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) } : { status: 200, text: async () => JSON.stringify(body) };
  };
  return { calls, fetch };
}

const grant = (id: string, value: number, over: Record<string, unknown> = {}) => ({
  id, amount: { type: 'monetary', monetary: { currency: 'usd', value } }, applicability_config: { scope: { price_type: 'metered' } }, category: 'paid',
  created: unix('2027-01-02T00:00:00Z'), customer: 'cus_a', effective_at: unix('2027-01-02T00:00:00Z'), expires_at: null, name: 'Prepaid', voided_at: null, ...over,
});
const granted = (g: string, value: number) => ({ id: `cbtxn_g_${g}`, created: unix('2027-01-02T00:00:00Z'), effective_at: unix('2027-01-02T00:00:00Z'), type: 'credit', credit_grant: g, credit: { amount: { type: 'monetary', monetary: { currency: 'usd', value } }, type: 'credits_granted' }, debit: null });
const applied = (g: string, value: number) => ({ id: `cbtxn_a_${g}`, created: FINAL, effective_at: FINAL, type: 'debit', credit_grant: g, credit: null, debit: { amount: { type: 'monetary', monetary: { currency: 'usd', value } }, type: 'credits_applied', credits_applied: { invoice: 'in_cus_a', invoice_line_item: 'il_1' } } });

async function run(f: ReturnType<typeof fake>, config = setup(), args: string[] = []) {
  let out = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: () => {}, color: false, now: () => new Date('2027-02-02T09:00:00Z'), env: { STRIPE_SECRET_KEY: 'sk_test_fake' }, fetch: f.fetch };
  const code = await main(['assure', '-c', config, '--json', ...args], io);
  return { code, report: JSON.parse(out) as AssuranceReport };
}
const credit = (r: AssuranceReport) => r.discrepancies.filter((d) => d.cause.startsWith('credit_'));

describe('assure reads Stripe credit grants with the invoices', () => {
  it('a clean month: the invoice used what the grant held, and the report says what was compared', async () => {
    const f = fake({ creditOnInvoice: 4000, grants: { cus_a: [grant('cg_1', 4000)] }, ledger: { cus_a: [granted('cg_1', 4000), applied('cg_1', 4000)] } });
    const { report } = await run(f);
    expect(report.discrepancies).toEqual([]);
    expect(report.compared.join('\n')).toContain('Stripe credit grants for 1 customer: what their grants held when the invoices were finalized, against the credit on the invoices.');
    expect(report.notChecked.join('\n')).toContain('Prepaid credit is checked for 1 customer against Stripe credit grants');
    // Read-only: every request is a GET, and the ledger is read only for the customer who has a grant.
    expect(f.calls.every((c) => c.startsWith('GET '))).toBe(true);
    expect(f.calls.filter((c) => c === 'GET /v1/billing/credit_grants')).toHaveLength(2);
    expect(f.calls.filter((c) => c === 'GET /v1/billing/credit_balance_transactions')).toHaveLength(1);
  });

  it('usage billed while a grant had credit to use is potential over-billing, never confirmed', async () => {
    const f = fake({ creditOnInvoice: 1000, grants: { cus_a: [grant('cg_1', 4000)] }, ledger: { cus_a: [granted('cg_1', 4000), applied('cg_1', 1000)] } });
    const { report } = await run(f);
    const [d, ...rest] = credit(report);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ customer: 'cus_a', cause: 'credit_not_applied', confidence: 'potential', impact: { direction: 'over_billed', amount: '-30.00' } });
    expect(d!.evidence.map((e) => e.detail).join('\n')).toContain('credit grant "Prepaid" of 40.00 USD: 40.00 left when the invoice was finalized, before it used any');
  });

  it('a customer billed before and after: only the period\'s own invoice is compared with the grants', async () => {
    // The grant is older than the period, and December's invoice used 30.00 of its 100.00: 70.00 was there for January's.
    const older = { created: unix('2026-12-01T00:00:00Z'), effective_at: unix('2026-12-01T00:00:00Z') };
    const december = { ...applied('cg_1', 3000), id: 'cbtxn_dec', created: unix('2027-01-01T01:00:00Z'), effective_at: unix('2027-01-01T01:00:00Z') };
    december.debit.credits_applied.invoice = 'in_dec_cus_a';
    const f = fake({ otherPeriods: true, creditOnInvoice: 1000, grants: { cus_a: [grant('cg_1', 10000, older)] }, ledger: { cus_a: [{ ...granted('cg_1', 10000), ...older }, december, applied('cg_1', 1000)] } });
    const { report } = await run(f);
    expect(report.notChecked.join('\n')).not.toContain('cover different periods');
    const [d, ...rest] = credit(report);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ customer: 'cus_a', cause: 'credit_not_applied', confidence: 'potential', impact: { direction: 'over_billed', amount: '-60.00' } });
    expect(d!.evidence.map((e) => e.detail).join('\n')).toContain('credit grant "Prepaid" of 100.00 USD: 70.00 left when the invoice was finalized, before it used any');
    expect(d!.evidence.filter((e) => e.kind === 'invoice').map((e) => e.ref)).toEqual(['in_cus_a']);
  });

  it('a grant Stripe\'s rules keep from the invoice is to investigate, with the rule', async () => {
    const late = grant('cg_late', 5000, { effective_at: unix('2027-02-10T00:00:00Z') });
    const f = fake({ creditOnInvoice: 0, grants: { cus_a: [late] }, ledger: { cus_a: [granted('cg_late', 5000)] } });
    const { report } = await run(f);
    const [d] = credit(report);
    expect(d).toMatchObject({ cause: 'credit_held_back', confidence: 'investigate' });
    expect(d!.evidence.map((e) => e.detail).join('\n')).toContain('Not usable on this invoice: it takes effect on 2027-02-10, after the invoice\'s period ends (2027-02-01)');
  });

  it('a grant in another currency is written in its own currency and added to no amount', async () => {
    const yen = grant('cg_jpy', 5000, { amount: { type: 'monetary', monetary: { currency: 'jpy', value: 5000 } } });
    const f = fake({ creditOnInvoice: 0, grants: { cus_a: [yen] }, ledger: { cus_a: [{ ...granted('cg_jpy', 5000), credit: { amount: { type: 'monetary', monetary: { currency: 'jpy', value: 5000 } }, type: 'credits_granted' } }] } });
    const { report } = await run(f);
    const [d, ...rest] = credit(report);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ cause: 'credit_held_back', confidence: 'investigate', impact: { amountMinor: null, amount: null } });
    expect(d!.title).toBe('cus_a paid 100.00 for usage while holding prepaid credit in JPY, which the provider\'s rules kept from this invoice in USD');
    // 5000 yen, not 50.00 of anything.
    expect(d!.evidence.map((e) => e.detail).join('\n')).toContain('credit grant "Prepaid" of 5000 JPY: 5000 left when the invoice was finalized, before it used any. Not usable on this invoice: it is in JPY and the invoice in USD');
    expect(JSON.stringify(report)).not.toContain('50.00');
  });

  it('a key without access to billing credits: nothing is compared, and the report says so without failing', async () => {
    const f = fake({ creditOnInvoice: 0, grants: {}, ledger: {}, refuseCredits: true });
    const { code, report } = await run(f);
    expect(code).toBe(0);
    expect(credit(report)).toEqual([]);
    expect(report.notChecked.join('\n')).toMatch(/Stripe credit grants could not be read \(.*\): credit on invoices is not compared with the grants\. A restricted key needs read access to billing credits\./);
  });

  it('--credits gives the balances instead: the grants are not read', async () => {
    const f = fake({ creditOnInvoice: 0, grants: { cus_a: [grant('cg_1', 4000)] }, ledger: { cus_a: [granted('cg_1', 4000)] } });
    const config = setup();
    const { report } = await run(f, config, ['--credits', join(config, '..', 'credits.csv')]);
    expect(f.calls.some((c) => c.includes('/v1/billing/credit_'))).toBe(false);
    expect(credit(report)[0]).toMatchObject({ cause: 'credit_not_applied', confidence: 'potential' });
  });
});
