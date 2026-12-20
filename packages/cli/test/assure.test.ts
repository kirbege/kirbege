import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';
import { fakeCatalog, KEY, metered } from '../../stripe/test/fake-catalog.js';
import type { FetchLike } from '../../stripe/src/index.js';

const EX = join(__dirname, '../../../examples/revenue-assurance');
const dir = mkdtempSync(join(tmpdir(), 'kirbege-assure-'));
const PERIOD = ['--start', '2026-01-01T00:00:00Z', '--end', '2026-02-01T00:00:00Z'];
const FULL = ['assure', '--ledger', join(EX, 'ledger.csv'), '-c', join(EX, 'billing.yml'), ...PERIOD,
  '--recording', join(EX, 'recording.jsonl'), '--provider-usage', join(EX, 'provider-usage.csv'), '--invoices', join(EX, 'invoices.json')];
const NOW = () => new Date('2026-02-02T09:00:00Z');

/** Standard error without the line that says why a run ended with 1 (it has a test of its own, in assure.test.ts). */
const said = (err: string) => err.replace(/^Exit code 1: .*\n/gm, '');
async function cli(args: string[], extra: Record<string, unknown> = {}) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: NOW, ...extra };
  return { code: await main(args, io), out, err };
}

describe('kirbege assure on examples/revenue-assurance', () => {
  it('finds the four planted faults with hand-checked amounts', async () => {
    const { code, out } = await cli([...FULL, '--json']);
    expect(code).toBe(1);
    const r = JSON.parse(out) as AssuranceReport;
    expect(r.discrepancies.map((d) => [d.customer, d.category, d.confidence, d.severity, d.impact.amount])).toEqual([
      ['cus_acme', 'missing_usage', 'confirmed', 'critical', '100.00'], // evt_3 never sent: 500 units at 20¢
      ['cus_bolt', 'duplicate_usage', 'potential', 'medium', '-180.00'], // retry-9f2c: 900 units, 2200 → 1300
      ['cus_bolt', 'pricing', 'confirmed', 'critical', '-120.00'], // invoiced at 30¢ instead of 20¢ for 1200 billable units
      ['cus_cove', 'delayed_usage', 'confirmed', 'critical', '200.00'], // 41 days late, and the provider's total shows the drop
    ]);
    expect(r.summary).toMatchObject({ ledgerRecords: 7, ledgerUnits: '5300', billedUnits: '4700', confirmedUnderBilledMinor: 30000, confirmedOverBilledMinor: 12000, potentialOverBilledMinor: 18000 });
    expect(r.generatedAt).toBe('2026-02-02T09:00:00.000Z');
  });

  it('the same files read twice give the same report, to the byte; a run an hour later differs only in its times', async () => {
    const [first, second] = [await cli([...FULL, '--json']), await cli([...FULL, '--json'])];
    expect(second.out).toBe(first.out);
    const later = await cli([...FULL, '--json'], { now: () => new Date('2026-02-02T10:00:00Z') });
    expect(later.out).not.toBe(first.out);
    // Every finding's ID, amount, wording and order are the same. What differs is when it was read: the report's
    // time, each finding's, and the time the exposure is as of.
    const timeless = (text: string) => JSON.stringify(JSON.parse(text), (k, v: unknown) => (['generatedAt', 'detectedAt', 'asOf'].includes(k) ? undefined : v));
    expect(timeless(later.out)).toBe(timeless(first.out));
  });

  it('prints money first, with evidence and IDs', async () => {
    const { out } = await cli(FULL);
    expect(out).toContain('Confirmed, not billed     300.00 USD');
    expect(out).toContain('[critical] Confirmed · Missing usage · cus_acme · not billed 100.00 USD');
    expect(out).toContain('Event evt_3 was never sent to the provider');
    expect(out).toMatch(/disc_[0-9a-f]{16}/);
  });

  it('carries status forward and stops failing once everything is triaged', async () => {
    const first = join(dir, 'first.json');
    await cli([...FULL, '-o', first]);
    const r = JSON.parse(readFileSync(first, 'utf8')) as AssuranceReport;
    for (const d of r.discrepancies) d.status = d.category === 'duplicate_usage' ? 'ignored' : 'resolved';
    writeFileSync(first, JSON.stringify(r));
    const { code, out } = await cli([...FULL, '--previous', first]);
    expect(code).toBe(0);
    expect(out).toContain('4 discrepancies marked resolved or ignored');
  });

  it('--fail-on controls the exit code', async () => {
    expect((await cli([...FULL, '--fail-on', 'never'])).code).toBe(0);
    const onlyDup = ['assure', '--ledger', join(EX, 'ledger.csv'), '-c', join(EX, 'billing.yml'), ...PERIOD, '--recording', join(EX, 'recording.jsonl')];
    // The send log alone proves no loss: whether they were billed for that time, or paid with credit, is on the invoices.
    expect((await cli([...onlyDup, '--fail-on', 'confirmed'])).code).toBe(0);
    expect((await cli([...onlyDup, '--fail-on', 'potential'])).code).toBe(1);
    expect((await cli([...onlyDup, '--invoices', join(EX, 'invoices.json'), '--fail-on', 'confirmed'])).code).toBe(1);
  });

  it('reports usage errors with exit code 2', async () => {
    const r = await cli(['assure', '--ledger', join(EX, 'ledger.csv'), '-c', join(EX, 'billing.yml'), ...PERIOD, '--invoices', join(EX, 'ledger.csv')]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/not valid JSON/);
    const both = await cli(['assure', '--ledger', join(EX, 'ledger.csv'), '-c', join(EX, 'billing.yml'), ...PERIOD, '--provider-usage', 'x', '--usage-from', 'stripe']);
    expect(both.code).toBe(2);
  });
});

describe('kirbege assure --usage-from stripe (test mode, read-only)', () => {
  it('reads the meter totals from Stripe and finds the drops in them; with no invoices read, they are potential and say so', async () => {
    const config = join(dir, 'billing.yml');
    writeFileSync(config, readFileSync(join(EX, 'billing.yml'), 'utf8').replace('usage:\n      type: graduated', 'stripe: { price: price_usage }\n    usage:\n      type: graduated'));
    const methods: string[] = [];
    const catalog = fakeCatalog([metered()]).fetch;
    const fetch: FetchLike = async (url, init) => {
      methods.push(init.method);
      const u = new URL(url);
      if (u.pathname.endsWith('/event_summaries')) {
        const totals: Record<string, number> = { cus_acme: 1300, cus_bolt: 2200, cus_cove: 1200 };
        const c = u.searchParams.get('customer')!;
        return { status: 200, text: async () => JSON.stringify({ data: totals[c] === undefined ? [] : [{ id: `s_${c}`, aggregated_value: totals[c] }], has_more: false }) };
      }
      return catalog(url, init);
    };
    const { code, out } = await cli(['assure', '--ledger', join(EX, 'ledger.csv'), '-c', config, ...PERIOD, '--recording', join(EX, 'recording.jsonl'), '--usage-from', 'stripe', '--json'], { env: { STRIPE_SECRET_KEY: KEY }, fetch });
    expect(code).toBe(1);
    const r = JSON.parse(out) as AssuranceReport;
    expect(r.sources.billed).toMatch(/^Stripe meter mtr_\w+ \(test mode\)$/);
    const cove = r.discrepancies.find((d) => d.customer === 'cus_cove')!;
    expect(cove).toMatchObject({ category: 'delayed_usage', confidence: 'potential', notKnown: ['subscribed', 'discount', 'credit'] });
    expect(cove.evidence.map((e) => e.detail)).toEqual(expect.arrayContaining([
      'potential, not confirmed: whether they were billed for that time is not known (a Stripe meter counts whether or not a subscription is billed)',
      'potential, not confirmed: whether prepaid credit paid for it is not known (no invoices were read)',
    ]));
    expect(new Set(methods)).toEqual(new Set(['GET']));
  });

  it('refuses a live key', async () => {
    const r = await cli(['assure', '--ledger', join(EX, 'ledger.csv'), '-c', join(EX, 'billing.yml'), ...PERIOD, '--usage-from', 'stripe', '--meter', 'mtr_1'], { env: { STRIPE_SECRET_KEY: 'rk_live_abc' } });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/LIVE/);
  });
});

describe('kirbege assure --invoices-from stripe and --customer-plans', () => {
  const config = join(dir, 'linked.yml');
  writeFileSync(config, readFileSync(join(EX, 'billing.yml'), 'utf8').replace('usage:\n      type: graduated', 'stripe: { price: price_usage, basePrice: price_base }\n    usage:\n      type: graduated'));
  const JAN = 1767225600;
  const FEB = 1769904000;
  const stripeInvoice = (customer: string, qty: number, usageMinor: number) => ({
    id: `in_${customer}`, object: 'invoice', livemode: false, customer, currency: 'usd', status: 'paid', total: 4900 + usageMinor,
    period_start: JAN, period_end: FEB, created: FEB,
    lines: { object: 'list', has_more: false, data: [
      { id: 'il_base', amount: 4900, quantity: 1, period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_base' } } },
      { id: 'il_usage', amount: usageMinor, quantity: qty, quantity_decimal: String(qty), period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_usage' } } },
    ] },
    total_discount_amounts: [], total_pretax_credit_amounts: [], total_taxes: [],
  });
  const catalog = fakeCatalog([metered()]).fetch;
  const methods: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    methods.push(init.method);
    const u = new URL(url);
    if (u.pathname === '/v1/invoices') {
      const c = u.searchParams.get('customer')!;
      const data = { cus_acme: [stripeInvoice('cus_acme', 1300, 6000)], cus_bolt: [stripeInvoice('cus_bolt', 2200, 36000)], cus_cove: [stripeInvoice('cus_cove', 1200, 4000)] }[c] ?? [];
      return { status: 200, text: async () => JSON.stringify({ object: 'list', data, has_more: false }) };
    }
    return catalog(url, init);
  };
  const args = ['assure', '--ledger', join(EX, 'ledger.csv'), '-c', config, ...PERIOD, '--recording', join(EX, 'recording.jsonl'), '--provider-usage', join(EX, 'provider-usage.csv'), '--invoices-from', 'stripe', '--json'];

  it('reads invoices from Stripe and finds the same faults as the JSON invoices', async () => {
    const { code, out, err } = await cli(args, { env: { STRIPE_SECRET_KEY: KEY }, fetch });
    expect(said(err)).toBe('');
    expect(code).toBe(1);
    const r = JSON.parse(out) as AssuranceReport;
    expect(r.sources.invoices).toBe('Stripe invoices (test mode)');
    expect(r.discrepancies.map((d) => [d.customer, d.category, d.impact.amount])).toEqual([
      ['cus_acme', 'missing_usage', '100.00'], ['cus_bolt', 'duplicate_usage', '-180.00'], ['cus_bolt', 'pricing', '-120.00'], ['cus_cove', 'delayed_usage', '200.00'],
    ]);
    expect(r.customers.every((c) => c.plan === 'growth')).toBe(true);
    expect(r.notChecked.join(' ')).not.toMatch(/Plans per customer/); // every customer's plan came from its invoice
    expect(new Set(methods)).toEqual(new Set(['GET']));
  });

  it('a free trial: Stripe bills none of its usage, so none of it is a confirmed loss', async () => {
    // cus_cove used 1,000 units that the provider does not show. In a trial all month, they cost nothing.
    const trialled = (trial: object): FetchLike => async (url, init) => {
      const u = new URL(url);
      const inv = stripeInvoice('cus_cove', 0, 0);
      const lines = inv.lines.data.map((l) => ({ ...l, amount: 0, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_1' } } }));
      const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as never;
      if (u.pathname === '/v1/invoices/in_cus_cove') return reply({ id: 'in_cus_cove', parent: { subscription_details: { subscription: { id: 'sub_1', ...trial } } } });
      if (u.pathname === '/v1/invoices' && u.searchParams.get('customer') === 'cus_cove') return reply({ data: [{ ...inv, total: 0, lines: { data: lines, has_more: false } }], has_more: false });
      return fetch(url, init);
    };
    const cove = async (trial: object) => {
      const { out } = await cli(args, { env: { STRIPE_SECRET_KEY: KEY }, fetch: trialled(trial) });
      const r = JSON.parse(out) as AssuranceReport;
      return { found: r.discrepancies.filter((d) => d.customer === 'cus_cove').map((d) => [d.confidence, d.category]), r };
    };
    const trial = await cove({ trial_start: JAN, trial_end: FEB });
    expect(trial.found).toEqual([['investigate', 'delayed_usage']]);
    expect(trial.r.discrepancies.find((d) => d.customer === 'cus_cove')!.evidence.map((e) => e.detail).join()).toContain("cus_cove's subscription is billed for none of the period");
    expect(trial.r.warnings.join('\n')).toContain('cus_cove: they were in a free trial from 2026-01-01T00:00:00Z to 2026-02-01T00:00:00Z');
    // Not in a trial, it is a loss; with nothing charged for usage, no invoice shows whether a coupon would have covered it.
    const ran = await cove({ trial_start: null, trial_end: null });
    expect(ran.found).toContainEqual(['potential', 'delayed_usage']);
    expect(ran.r.discrepancies.find((d) => d.category === 'delayed_usage' && d.customer === 'cus_cove')!.notKnown).toEqual(['discount', 'credit']);
  });

  it('a customer-plans file overrides what invoices say, and must name real plans', async () => {
    const two = join(dir, 'two.yml');
    writeFileSync(two, `${readFileSync(config, 'utf8')}  legacy:\n    currency: usd\n    baseFee: "49"\n    includedUnits: 1000\n    usage: { type: per_unit, unitPrice: "0.30" }\n`);
    const plansFile = join(dir, 'plans.csv');
    writeFileSync(plansFile, 'customer,plan\ncus_bolt,legacy\n');
    const twoArgs = [...args.map((a) => (a === config ? two : a)), '--plan', 'growth'];
    const { out, err } = await cli([...twoArgs, '--customer-plans', plansFile], { env: { STRIPE_SECRET_KEY: KEY }, fetch });
    expect(said(err)).toBe('');
    const r = JSON.parse(out) as AssuranceReport;
    // On its legacy 30¢ plan, cus_bolt's invoice is priced correctly: only the duplicate remains.
    expect(r.discrepancies.filter((d) => d.customer === 'cus_bolt').map((d) => [d.category, d.impact.amount])).toEqual([['duplicate_usage', '-270.00']]);
    writeFileSync(plansFile, 'customer,plan\ncus_bolt,nope\n');
    const bad = await cli([...twoArgs, '--customer-plans', plansFile], { env: { STRIPE_SECRET_KEY: KEY }, fetch });
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/plan "nope"/);
  });
});

describe('kirbege assure with usage and invoices from Stripe, and plans no Stripe meter counts', () => {
  const linked = readFileSync(join(EX, 'billing.yml'), 'utf8').replace('usage:\n      type: graduated', 'stripe: { price: price_usage, basePrice: price_base }\n    usage:\n      type: graduated');
  const other = (name: string, link = '') => `  ${name}:\n    currency: usd\n    baseFee: "49"\n${link}    usage: { type: per_unit, unitPrice: "0.30" }\n`;
  const JAN = 1767225600;
  const FEB = 1769904000;
  const counted: Record<string, number> = { cus_acme: 1300, cus_bolt: 2200, cus_cove: 1200 };
  const catalog = fakeCatalog([metered(), metered({ id: 'price_flat', lookup_key: 'flat', recurring: { interval: 'month', usage_type: 'licensed', meter: null } })]).fetch;
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const c = u.searchParams.get('customer') ?? '';
    if (u.pathname.endsWith('/event_summaries')) return { status: 200, text: async () => JSON.stringify({ data: [{ id: `s_${c}`, aggregated_value: counted[c] ?? 0 }], has_more: false }) };
    if (u.pathname === '/v1/invoices') {
      const line = (id: string, price: string, amount: number, quantity: number) => ({ id, amount, quantity, quantity_decimal: String(quantity), period: { start: JAN, end: FEB }, pricing: { price_details: { price } } });
      const usage = Math.max(0, (counted[c] ?? 0) - 1000) * 20;
      const data = c in counted ? [{ id: `in_${c}`, object: 'invoice', livemode: false, customer: c, currency: 'usd', status: 'paid', total: 4900 + usage, period_start: JAN, period_end: FEB, created: FEB,
        lines: { object: 'list', has_more: false, data: [line('il_base', 'price_base', 4900, 1), line('il_usage', 'price_usage', usage, counted[c]!)] }, total_discount_amounts: [], total_pretax_credit_amounts: [], total_taxes: [] }] : [];
      return { status: 200, text: async () => JSON.stringify({ object: 'list', data, has_more: false }) };
    }
    return catalog(url, init);
  };
  const run = async (name: string, plans: string) => {
    const config = join(dir, name);
    writeFileSync(config, linked + plans);
    return cli(['assure', '--ledger', join(EX, 'ledger.csv'), '-c', config, ...PERIOD, '--plan', 'growth', '--usage-from', 'stripe', '--invoices-from', 'stripe', '--json'], { env: { STRIPE_SECRET_KEY: KEY }, fetch });
  };

  it('a plan billed by hand, and one on a flat price, are counted nowhere in Stripe: the run goes on as without them', async () => {
    // Before: every plan in the file was asked for its meter once an invoice named a customer's plan, and the run ended
    // with `plan "enterprise" has no stripe link` and no report (2026-12-16 code review).
    const alone = await run('one-plan.yml', '');
    const beside = await run('three-plans.yml', other('enterprise') + other('flat', '    stripe: { price: price_flat }\n'));
    expect([alone.err, beside.err].map(said)).toEqual(['', '']);
    const found = (out: string) => (JSON.parse(out) as AssuranceReport).discrepancies.map((d) => [d.customer, d.category, d.confidence, d.impact.amount]);
    expect(found(beside.out)).toEqual(found(alone.out));
    expect(found(beside.out).length).toBeGreaterThan(0);
    expect((JSON.parse(beside.out) as AssuranceReport).sources.billed).toBe('Stripe meter mtr_1 (test mode)');
  });

  it('a price Stripe does not have is still an error: where that plan is counted is not known', async () => {
    const r = await run('missing-price.yml', other('gone', '    stripe: { price: price_gone }\n'));
    expect(r.code).toBe(2);
    expect(r.err).toContain('price price_gone does not exist in this Stripe account');
  });
});

describe('kirbege assure on live data (read-only)', () => {
  const LIVE_RK = 'rk_' + 'live_51LiveRestrictedKeyForTests000000000000'; // two parts: not a key to secret scanners
  const config = join(dir, 'live.yml');
  writeFileSync(config, readFileSync(join(EX, 'billing.yml'), 'utf8').replace('usage:\n      type: graduated', 'stripe: { price: price_usage }\n    usage:\n      type: graduated'));
  const base = ['assure', '--ledger', join(EX, 'ledger.csv'), '-c', config, ...PERIOD, '--usage-from', 'stripe', '--invoices-from', 'stripe', '--json'];

  it('needs --allow-live-read', async () => {
    const r = await cli(base, { env: { STRIPE_SECRET_KEY: LIVE_RK } });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--allow-live-read/);
  });

  it('reads live meters and invoices with GET only and says so', async () => {
    const methods: string[] = [];
    const live = (b: Record<string, unknown>) => ({ status: 200, text: async () => JSON.stringify({ ...b, livemode: true }) });
    const catalog = fakeCatalog([metered({ livemode: true })]).fetch;
    const fetch: FetchLike = async (url, init) => {
      methods.push(init.method);
      const u = new URL(url);
      if (u.pathname.endsWith('/event_summaries')) return live({ object: 'list', data: [], has_more: false });
      if (u.pathname === '/v1/invoices') return live({ object: 'list', data: [], has_more: false });
      return catalog(url, init);
    };
    const r = await cli([...base, '--allow-live-read'], { env: { STRIPE_SECRET_KEY: LIVE_RK }, fetch });
    expect(said(r.err)).toBe('Reading LIVE Stripe data, read-only: only GET requests are sent.\n');
    const report = JSON.parse(r.out) as AssuranceReport;
    expect(report.sources.billed).toMatch(/\(LIVE, read-only\)$/);
    expect(report.sources.invoices).toBe('Stripe invoices (LIVE, read-only)');
    expect(new Set(methods)).toEqual(new Set(['GET']));
  });

  it('probe, which writes, has no live option', async () => {
    const r = await cli(['stripe', 'probe', '--allow-live-read'], { env: { STRIPE_SECRET_KEY: LIVE_RK } });
    expect(r.code).toBe(2);
  });
});

describe('kirbege assure with Metronome (read-only)', () => {
  const TOKEN = 'mtr_tok_secret_value_for_tests_only_123';
  const METRIC = '33333333-3333-4333-8333-333333333333';
  const PRODUCT = '44444444-4444-4444-8444-444444444444';
  const ids: Record<string, string> = { cus_acme: 'aaaaaaaa-0000-4000-8000-000000000001', cus_bolt: 'aaaaaaaa-0000-4000-8000-000000000002', cus_cove: 'aaaaaaaa-0000-4000-8000-000000000003' };
  const counted: Record<string, number> = { cus_acme: 1300, cus_bolt: 2200, cus_cove: 1200 };
  const charged: Record<string, number> = { cus_acme: 6000, cus_bolt: 36000, cus_cove: 4000 };
  const config = join(dir, 'metronome.yml');
  writeFileSync(config, readFileSync(join(EX, 'billing.yml'), 'utf8').replace('usage:\n      type: graduated', `metronome: { billableMetric: ${METRIC}, product: ${PRODUCT} }\n    usage:\n      type: graduated`));
  const requests: string[] = [];
  const metronomeFetch = async (url: string, init: { method: string; body?: string }) => {
    const u = new URL(url);
    requests.push(`${init.method} ${u.pathname}`);
    const ok = (b: unknown) => ({ status: 200, text: async () => JSON.stringify(b) });
    if (u.pathname === '/v1/customers') {
      const id = ids[u.searchParams.get('ingest_alias')!];
      return ok({ data: id ? [{ id }] : [], next_page: null });
    }
    if (u.pathname === `/v1/billable-metrics/${METRIC}`) return ok({ data: { id: METRIC, aggregation_type: 'sum', aggregation_key: 'value' } });
    if (u.pathname === '/v1/usage') {
      return ok({ data: Object.entries(ids).map(([alias, id]) => ({ customer_id: id, billable_metric_id: METRIC, value: counted[alias] })), next_page: null });
    }
    const alias = Object.keys(ids).find((a) => u.pathname === `/v1/customers/${ids[a]}/invoices`)!;
    return ok({ data: [{
      id: `inv_${alias}`, customer_id: ids[alias], status: 'FINALIZED', type: 'USAGE', total: charged[alias], credit_type: { id: 'usd', name: 'USD (cents)' },
      start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-02-01T00:00:00Z',
      line_items: [{ name: 'API requests', type: 'usage', product_id: PRODUCT, quantity: counted[alias], total: charged[alias], credit_type: { id: 'usd', name: 'USD (cents)' } }],
    }], next_page: null });
  };
  const args = ['assure', '--ledger', join(EX, 'ledger.csv'), '-c', config, ...PERIOD, '--recording', join(EX, 'recording.jsonl'), '--usage-from', 'metronome', '--invoices-from', 'metronome', '--json'];

  it('needs --allow-live-read for any Metronome token', async () => {
    const r = await cli(args, { env: { METRONOME_API_TOKEN: TOKEN }, metronomeFetch });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/treats every one as live/);
  });

  it('finds the same faults from Metronome usage and invoices, with read requests only', async () => {
    const r = await cli([...args, '--allow-live-read'], { env: { METRONOME_API_TOKEN: TOKEN }, metronomeFetch });
    expect(r.err).toMatch(/^Reading Metronome data, read-only/);
    expect(r.code).toBe(1);
    const report = JSON.parse(r.out) as AssuranceReport;
    expect(report.sources).toMatchObject({ billed: `Metronome billable metric ${METRIC}`, invoices: 'Metronome invoices' });
    expect(report.discrepancies.map((d) => [d.customer, d.category, d.confidence, d.impact.amount])).toEqual([
      ['cus_acme', 'missing_usage', 'confirmed', '100.00'], ['cus_bolt', 'duplicate_usage', 'potential', '-180.00'],
      ['cus_bolt', 'pricing', 'potential', '-120.00'], ['cus_cove', 'delayed_usage', 'confirmed', '200.00'], // a Metronome credit note may have given it back
    ]);
    expect(report.customers.every((c) => c.plan === 'growth')).toBe(true);
    expect(requests.every((q) => q.startsWith('GET ') || q === 'POST /v1/usage' || q === 'POST /v2/contracts/list')).toBe(true);
    expect(r.out).not.toContain(TOKEN);
  });
});

describe('kirbege assure with customers in two currencies', () => {
  const d = mkdtempSync(join(tmpdir(), 'kirbege-currency-'));
  writeFileSync(join(d, 'kirbege.yml'), `version: 1
meter: { eventName: calls }
plans:
  us: { currency: usd, usage: { type: per_unit, unitPrice: "1" } }
  eu: { currency: eur, usage: { type: per_unit, unitPrice: "2" } }
assure: { ledger: ledger.csv, period: 2026-01, plan: us, customerPlans: plans.csv, usage: { file: totals.csv }, failOn: never }
`);
  writeFileSync(join(d, 'ledger.csv'), 'customer,quantity,timestamp\nacme,10,2026-01-05T00:00:00Z\nberlin,10,2026-01-05T00:00:00Z\n');
  writeFileSync(join(d, 'plans.csv'), 'customer,plan\nacme,us\nberlin,eu\n');
  writeFileSync(join(d, 'totals.csv'), 'customer,quantity\nacme,8\nberlin,7\n');
  const cfg = join(d, 'kirbege.yml');

  it('asks for one currency per run, naming them', async () => {
    const { code, err } = await cli(['assure', '-c', cfg]);
    expect(code).toBe(2);
    expect(err).toContain('Customers are on plans in USD and EUR. Reconcile one currency per run: --currency usd, then --currency eur');
  });

  it('reconciles each currency on its own and says who was left out', async () => {
    const usd = JSON.parse((await cli(['assure', '-c', cfg, '--currency', 'usd', '--json'])).out) as AssuranceReport;
    expect(usd.discrepancies.map((x) => [x.customer, x.impact.amount, x.impact.currency])).toEqual([['acme', '2.00', 'usd']]);
    expect(usd.notChecked.join(' ')).toContain('1 customer on EUR plans: run again with --currency eur');
    const eur = JSON.parse((await cli(['assure', '-c', cfg, '--currency', 'eur', '--json'])).out) as AssuranceReport;
    expect(eur.discrepancies.map((x) => [x.customer, x.impact.amount, x.impact.currency])).toEqual([['berlin', '6.00', 'eur']]);
  });
});

describe('kirbege assure with Lago', async () => {
  const { fakeApi } = await import('../../providers/test/fake.js');
  const d = mkdtempSync(join(tmpdir(), 'kirbege-lago-'));
  writeFileSync(join(d, 'kirbege.yml'), `version: 1
meter: { eventName: api_calls, profile: lago, unit: API calls }
plans:
  startup:
    currency: usd
    minimumCharge: "30"
    usage: { type: per_unit, unitPrice: "0.02" }
    lago: { billableMetric: api_calls }
assure: { ledger: ledger.csv, period: 2026-01, usage: lago, invoices: lago, allowLiveRead: true, failOn: confirmed }
`);
  writeFileSync(join(d, 'ledger.csv'), 'transaction_id,customer,quantity,timestamp\nt1,acme,1000,2026-01-05T00:00:00Z\nt2,acme,300,2026-01-06T00:00:00Z\n');
  const meta = { current_page: 1, next_page: null };
  const api = fakeApi({
    '/subscriptions': () => ({ subscriptions: [{ external_id: 'sub_acme', status: 'terminated', plan_code: 'startup' }], meta }),
    '/customers/acme/past_usage': () => ({ usage_periods: [{ from_datetime: '2026-01-01T00:00:00Z', to_datetime: '2026-01-31T23:59:59Z', currency: 'USD', lago_invoice_id: 'i1', charges_usage: [{ units: '1000', amount_cents: 2000, billable_metric: { code: 'api_calls' } }] }], meta }),
    '/invoices': () => ({ invoices: [{ lago_id: 'i1', status: 'finalized', invoice_type: 'subscription' }], meta }),
    '/invoices/i1': () => ({ invoice: { lago_id: 'i1', number: 'LAG-1', currency: 'USD', status: 'finalized', invoice_type: 'subscription', coupons_amount_cents: 0, credit_notes_amount_cents: 0, taxes_amount_cents: 0, total_amount_cents: 3000,
      fees: [
        { lago_id: 'f1', amount_cents: 2000, units: '1000', from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z', item: { type: 'charge', code: 'api_calls', name: 'API calls' } },
        { lago_id: 'f2', amount_cents: 1000, units: '1', from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z', item: { type: 'commitment', code: 'min', name: 'Minimum commitment' } },
      ] } }),
  }, 'lago_test_key');

  it('reads usage and invoices from Lago with consent, and prices what Lago never counted', async () => {
    const { code, out, err } = await cli(['assure', '-c', join(d, 'kirbege.yml'), '--json'], { env: { LAGO_API_KEY: 'lago_test_key', LAGO_API_URL: 'http://localhost:3000/api/v1' }, providerFetch: api.fetch });
    expect(err).toContain('Reading Lago data, read-only.');
    expect(code).toBe(0); // potential: one customer, whose totals do not agree, does not show that both sides count in one unit
    const r = JSON.parse(out) as AssuranceReport;
    // 300 API calls Lago never counted. They cost nothing: at 1,300 calls (26.00) the customer is still under the
    // 30.00 minimum, which the invoice's 10.00 top-up already reaches. The minimum top-up itself is right.
    expect(r.discrepancies.map((x) => [x.customer, x.category, x.confidence, x.impact.amount])).toEqual([['acme', 'missing_usage', 'potential', '0.00']]);
    expect(r.discrepancies[0]!.notKnown).toEqual(['unit']);
    expect(r.discrepancies[0]!.recovery?.text).toContain('No money to recover');
    expect(r.compared.join(' ')).toContain('Lago');
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('a customer Lago cannot report (anniversary billing) is to investigate, never confirmed lost', async () => {
    const shifted = fakeApi({
      '/subscriptions': () => ({ subscriptions: [{ external_id: 'sub_acme', status: 'terminated', plan_code: 'startup' }], meta }),
      // Billed 15th to 15th: no period lines up with January, so Lago's count for January is unknown.
      '/customers/acme/past_usage': () => ({ usage_periods: [{ from_datetime: '2026-01-15T00:00:00Z', to_datetime: '2026-02-14T23:59:59Z', currency: 'USD', charges_usage: [{ units: '1000', amount_cents: 2000, billable_metric: { code: 'api_calls' } }] }], meta }),
      '/invoices': () => ({ invoices: [], meta }),
    }, 'lago_test_key');
    writeFileSync(join(d, 'usage-only.yml'), readFileSync(join(d, 'kirbege.yml'), 'utf8').replace('invoices: lago, ', ''));
    const { out } = await cli(['assure', '-c', join(d, 'usage-only.yml'), '--json'], { env: { LAGO_API_KEY: 'lago_test_key', LAGO_API_URL: 'http://localhost:3000/api/v1' }, providerFetch: shifted.fetch });
    const r = JSON.parse(out) as AssuranceReport;
    expect(r.discrepancies.map((x) => [x.customer, x.cause, x.confidence])).toEqual([['acme', 'provider_unread', 'investigate']]);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
    expect(r.warnings.join(' ')).toContain('only partly overlaps the period');
  });

  it('refuses to read Lago without consent', async () => {
    writeFileSync(join(d, 'no-consent.yml'), readFileSync(join(d, 'kirbege.yml'), 'utf8').replace('allowLiveRead: true, ', ''));
    const { code, err } = await cli(['assure', '-c', join(d, 'no-consent.yml')], { env: { LAGO_API_KEY: 'lago_test_key' }, providerFetch: api.fetch });
    expect(code).toBe(2);
    expect(err).toContain('needs explicit consent');
  });
});
