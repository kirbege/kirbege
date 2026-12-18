/**
 * `assure` with a dimension (one price per model here: gpt at 1¢, claude at 2¢ a token) and each way of reading what
 * the provider counted per value: a usage file, one Stripe meter per value, and one Metronome billable metric grouped
 * by the key. The same ledger every time: cus_a used 100 gpt tokens and 50 claude tokens in March; the provider
 * counted all 100 gpt tokens but only 30 claude tokens, so 20 claude tokens (0.40 USD) were never counted.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const METRIC = '33333333-3333-4333-8333-333333333333';
const CUST = '11111111-1111-4111-8111-111111111111';
const COUNTED: Record<string, number> = { gpt: 100, claude: 30 };

function setUp(plans: { gpt: string; claude: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-dimensions-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,model,quantity,timestamp\ne1,cus_a,gpt,100,2026-03-02T10:00:00Z\ne2,cus_a,claude,30,2026-03-03T10:00:00Z\ne3,cus_a,claude,20,2026-03-04T10:00:00Z\n');
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: tokens }
dimension: { key: model, plans: { gpt: gpt, claude: claude } }
plans:
  gpt: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" }, ${plans.gpt} }
  claude: { currency: usd, usage: { type: per_unit, unitPrice: "0.02" }, ${plans.claude} }
`);
  return { dir, args: ['assure', '--ledger', join(dir, 'ledger.csv'), '-c', join(dir, 'kirbege.yml'), '--start', '2026-03-01T00:00:00Z', '--end', '2026-04-01T00:00:00Z', '--json', '--fail-on', 'never'] };
}

async function run(args: string[], extra: Record<string, unknown> = {}) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-04-02T09:00:00Z'), ...extra };
  const code = await main(args, io);
  expect(err).not.toMatch(/error|refused/i);
  expect(code, err).toBe(0);
  return JSON.parse(out) as AssuranceReport;
}

/** What every source must lead to: per model, the ledger's and the provider's counts, and one finding for claude. */
function expectClaudeShort(r: AssuranceReport) {
  const rows = r.customers.map((c) => [c.customer, c.dimension?.value, c.ledgerUsage, c.billedUsage]).sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  expect(rows).toEqual([['cus_a', 'claude', '50', '30'], ['cus_a', 'gpt', '100', '100']]);
  expect(r.discrepancies.map((d) => [d.customer, d.dimension?.value, d.impact.amountMinor])).toEqual([['cus_a', 'claude', 40]]);
}

describe('assure with a dimension: what the provider counted, per value', () => {
  it('from a usage file with the dimension\'s column', async () => {
    const { dir, args } = setUp({ gpt: 'stripe: { price: price_gpt }', claude: 'stripe: { price: price_claude }' });
    writeFileSync(join(dir, 'provider.csv'), 'id,customer,model,quantity,timestamp\np1,cus_a,gpt,100,2026-03-02T10:00:00Z\np2,cus_a,claude,30,2026-03-03T10:00:00Z\n');
    const r = await run([...args, '--provider-usage', join(dir, 'provider.csv')]);
    expectClaudeShort(r);
  });

  it('from one Stripe meter per value, found through each value\'s plan and its price', async () => {
    const { args } = setUp({ gpt: 'stripe: { price: price_gpt }', claude: 'stripe: { price: price_claude }' });
    const calls: string[] = [];
    const fetch = async (url: string, init: { method: string }) => {
      const u = new URL(url);
      calls.push(`${init.method} ${u.pathname}`);
      const ok = (b: unknown) => ({ status: 200, text: async () => JSON.stringify(b) });
      if (u.pathname.startsWith('/v1/prices/price_')) {
        const model = u.pathname.slice('/v1/prices/price_'.length);
        return ok({ id: `price_${model}`, currency: 'usd', livemode: false, recurring: { usage_type: 'metered', meter: `mtr_${model}`, interval: 'month' } });
      }
      const m = /^\/v1\/billing\/meters\/mtr_(\w+)\/event_summaries$/.exec(u.pathname);
      if (m) {
        expect(u.searchParams.get('customer')).toBe('cus_a');
        return ok({ data: [{ id: 's', aggregated_value: COUNTED[m[1]!] }], has_more: false });
      }
      return { status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) };
    };
    const r = await run([...args, '--usage-from', 'stripe'], { env: { STRIPE_SECRET_KEY: 'sk_test_fake' }, fetch });
    expectClaudeShort(r);
    expect(r.sources.billed).toBe('Stripe meters mtr_gpt, mtr_claude, one per model (test mode)');
    expect(calls.filter((c) => c.includes('event_summaries')).sort()).toEqual(['GET /v1/billing/meters/mtr_claude/event_summaries', 'GET /v1/billing/meters/mtr_gpt/event_summaries']);
    expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
  });

  it('from one Metronome billable metric grouped by the key, asking for every value', async () => {
    const { args } = setUp({ gpt: `metronome: { billableMetric: ${METRIC} }`, claude: `metronome: { billableMetric: ${METRIC} }` });
    const bodies: unknown[] = [];
    const metronomeFetch = async (url: string, init: { method: string; body?: string }) => {
      const u = new URL(url);
      const ok = (b: unknown) => ({ status: 200, text: async () => JSON.stringify(b) });
      if (u.pathname === '/v1/customers') return ok({ data: u.searchParams.get('ingest_alias') === 'cus_a' ? [{ id: CUST }] : [], next_page: null });
      if (u.pathname === '/v1/usage') {
        bodies.push(JSON.parse(init.body ?? '{}'));
        return ok({ data: [{ customer_id: CUST, billable_metric_id: METRIC, value: null, groups: COUNTED }], next_page: null });
      }
      return { status: 404, text: async () => '{"message":"not found"}' };
    };
    const r = await run([...args, '--usage-from', 'metronome', '--allow-live-read'], { env: { METRONOME_API_TOKEN: 'tok' }, metronomeFetch });
    expectClaudeShort(r);
    expect(r.sources.billed).toBe(`Metronome billable metric ${METRIC}, grouped by model`);
    expect(bodies).toEqual([expect.objectContaining({ customer_ids: [CUST], billable_metrics: [{ id: METRIC, group_by: { key: 'model', values: ['gpt', 'claude'] } }] })]);
  });

  // One rule for every provider (packages/cli/src/providers.ts): each value's own link when the plans name distinct
  // ones, one link grouped by the key otherwise, and a clear refusal when the provider cannot group.
  describe('which link is read, by the same rule for every provider', () => {
    const OTHER = '44444444-4444-4444-8444-444444444444';
    const metronome = (counted: (metric: string, grouped: boolean) => unknown) => {
      const bodies: { billable_metrics?: { id: string; group_by?: unknown }[]; billable_metric_id?: string }[] = [];
      const metronomeFetch = async (url: string, init: { method: string; body?: string }) => {
        const u = new URL(url);
        const ok = (b: unknown) => ({ status: 200, text: async () => JSON.stringify(b) });
        if (u.pathname === '/v1/customers') return ok({ data: u.searchParams.get('ingest_alias') === 'cus_a' ? [{ id: CUST }] : [], next_page: null });
        if (u.pathname === '/v1/usage') {
          const b = JSON.parse(init.body ?? '{}') as (typeof bodies)[number];
          bodies.push(b);
          const m = b.billable_metrics![0]!;
          return ok({ data: [{ customer_id: CUST, billable_metric_id: m.id, ...(counted(m.id, Boolean(m.group_by)) as object) }], next_page: null });
        }
        return { status: 404, text: async () => '{"message":"not found"}' };
      };
      return { bodies, io: { env: { METRONOME_API_TOKEN: 'tok' }, metronomeFetch } };
    };

    it('Metronome: a billable metric of its own per value is read one at a time, as Stripe meters are', async () => {
      const { args } = setUp({ gpt: `metronome: { billableMetric: ${METRIC} }`, claude: `metronome: { billableMetric: ${OTHER} }` });
      const m = metronome((metric) => ({ value: metric === METRIC ? COUNTED.gpt : COUNTED.claude }));
      const r = await run([...args, '--usage-from', 'metronome', '--allow-live-read'], m.io);
      expectClaudeShort(r);
      expect(r.sources.billed).toBe(`Metronome billable metrics ${METRIC}, ${OTHER}, one per model`);
      expect(m.bodies.map((b) => b.billable_metrics)).toEqual([[{ id: METRIC }], [{ id: OTHER }]]);
    });

    it('Metronome: --metronome-metric names one metric for the run, so it is grouped even when the plans name their own', async () => {
      const { args } = setUp({ gpt: `metronome: { billableMetric: ${METRIC} }`, claude: `metronome: { billableMetric: ${OTHER} }` });
      const m = metronome(() => ({ value: null, groups: COUNTED }));
      const r = await run([...args, '--usage-from', 'metronome', '--metronome-metric', OTHER, '--allow-live-read'], m.io);
      expectClaudeShort(r);
      expect(r.sources.billed).toBe(`Metronome billable metric ${OTHER}, grouped by model`);
    });

    const failing = async (args: string[], extra: Record<string, unknown>) => {
      let err = '';
      const code = await main(args, { stdout: () => {}, stderr: (t: string) => { err += t; }, color: false, now: () => new Date('2026-04-02T09:00:00Z'), ...extra });
      return { code, err };
    };

    it('Stripe: two values on one meter are refused, since a meter cannot be split by the key', async () => {
      const { args } = setUp({ gpt: 'stripe: { price: price_shared }', claude: 'stripe: { price: price_shared }' });
      const fetch = async (url: string) => {
        const u = new URL(url);
        if (u.pathname === '/v1/prices/price_shared') return { status: 200, text: async () => JSON.stringify({ id: 'price_shared', currency: 'usd', livemode: false, recurring: { usage_type: 'metered', meter: 'mtr_shared', interval: 'month' } }) };
        return { status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) };
      };
      const r = await failing([...args, '--usage-from', 'stripe'], { env: { STRIPE_SECRET_KEY: 'sk_test_fake' }, fetch });
      expect(r.code).toBe(2);
      expect(r.err).toContain('Stripe usage cannot be grouped by model: give each plan in dimension.plans its own stripe: { price: <id> }, or pass what Stripe counted per model with --provider-usage <file> (a model column)');
    });

    it('a plan that does not say where its usage is counted gets the same message from every provider', async () => {
      const { args } = setUp({ gpt: '', claude: '' });
      const m = await failing([...args, '--usage-from', 'metronome', '--allow-live-read'], { env: { METRONOME_API_TOKEN: 'tok' }, metronomeFetch: async () => ({ status: 404, text: async () => '{}' }) });
      expect(m.err).toContain('Reading usage from Metronome needs the plan to say where it is counted: metronome: { billableMetric: <id> }, or --metronome-metric <id>');
      const l = await failing([...args, '--usage-from', 'lago'], { env: { LAGO_API_KEY: 'k' }, providerFetch: async () => ({ status: 404, text: async () => '{}' }) });
      expect(l.err).toContain('Reading usage from Lago needs the plan to say where it is counted: lago: { billableMetric: <code> }');
      expect([m.code, l.code]).toEqual([2, 2]);
    });
  });

  it('a model with no plan does not stop the run: its usage is a finding to investigate, and the other models are reconciled', async () => {
    const { dir, args } = setUp({ gpt: 'stripe: { price: price_gpt }', claude: 'stripe: { price: price_claude }' });
    // A model added to the product since the config was written, used by two customers.
    writeFileSync(join(dir, 'ledger.csv'), `${readFileSync(join(dir, 'ledger.csv'), 'utf8')}e4,cus_a,mistral,70,2026-03-05T10:00:00Z\ne5,cus_b,mistral,5,2026-03-05T11:00:00Z\n`);
    writeFileSync(join(dir, 'provider.csv'), 'id,customer,model,quantity,timestamp\np1,cus_a,gpt,100,2026-03-02T10:00:00Z\np2,cus_a,claude,30,2026-03-03T10:00:00Z\n');
    const r = await run([...args, '--provider-usage', join(dir, 'provider.csv')]);
    // The priced models read exactly as without it.
    expect(r.customers.map((c) => [c.customer, c.dimension?.value, c.ledgerUsage, c.billedUsage]).sort((a, b) => String(a[1]).localeCompare(String(b[1])))).toEqual([['cus_a', 'claude', '50', '30'], ['cus_a', 'gpt', '100', '100']]);
    expect(r.discrepancies.map((d) => [d.category, d.confidence, d.customer, d.dimension?.value, d.units, d.impact.amountMinor])).toEqual([
      ['missing_usage', 'potential', 'cus_a', 'claude', '20', 40], // a file of counts and no invoice
      ['unpriced_usage', 'investigate', 'cus_a', 'mistral', '70', null],
      ['unpriced_usage', 'investigate', 'cus_b', 'mistral', '5', null],
    ]);
    expect(r.summary).toMatchObject({ potentialUnderBilledMinor: 40, investigateMinor: 0 });
    expect(r.notChecked.join('\n')).toContain('Usage with no plan: model "mistral" has no plan in dimension.plans. 75 units of usage are not priced or compared');

    // In words, and with the default --fail-on (potential): findings to investigate alone do not fail a run.
    let out = '';
    const onlyNew = setUp({ gpt: 'stripe: { price: price_gpt }', claude: 'stripe: { price: price_claude }' });
    writeFileSync(join(onlyNew.dir, 'ledger.csv'), 'id,customer,model,quantity,timestamp\ne1,cus_a,gpt,100,2026-03-02T10:00:00Z\ne4,cus_a,mistral,70,2026-03-05T10:00:00Z\n');
    writeFileSync(join(onlyNew.dir, 'provider.csv'), 'id,customer,model,quantity,timestamp\np1,cus_a,gpt,100,2026-03-02T10:00:00Z\n');
    const code = await main([...onlyNew.args.filter((a) => !['--json', '--fail-on', 'never'].includes(a)), '--provider-usage', join(onlyNew.dir, 'provider.csv')], { stdout: (t: string) => { out += t; }, stderr: () => {}, color: false, now: () => new Date('2026-04-02T09:00:00Z') });
    expect(code).toBe(0);
    expect(out).toContain('Investigate · No price · cus_a · model=mistral');
    expect(out).toContain('cus_a has 70 units of model "mistral", which has no plan in dimension.plans');
    expect(out).not.toMatch(/mistral[^\n]*not billed/);
  });
});
