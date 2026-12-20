/** Which plan a customer is priced with and counted under, when the config has several (assure.ts). */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatAssurance, type AssuranceReport } from '@kirbege/core';
import { main } from '../src/cli.js';

const at = { date_from: 1767225600, date_to: 1769903999 };
/** Chargebee (whose reader confirms nothing yet): acme is on basic (1,000 used, 900 billed), bolt on pro (500 used and billed). */
const USED: Record<string, { price: string; used: number; billed: number; cents: number }> = { acme: { price: 'basic-USD', used: 1000, billed: 900, cents: 900 }, bolt: { price: 'pro-USD', used: 500, billed: 500, cents: 1000 } };

async function assure(shared: boolean, extra: string[] = [], files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-plan-'));
  const link = (p: string) => (shared ? 'tokens-USD' : p);
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: tokens }
plans:
  pro: { currency: usd, usage: { type: per_unit, unitPrice: "0.02" }, chargebee: { itemPrice: ${link('pro-USD')} } }
  basic: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" }, chargebee: { itemPrice: ${link('basic-USD')} } }
assure: { ledger: ledger.csv, period: 2026-01, plan: pro, usage: chargebee, invoices: chargebee, allowLiveRead: true, failOn: never }
`);
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\ne1,acme,1000,2026-01-10T00:00:00Z\ne2,bolt,500,2026-01-10T00:00:00Z\n');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const asked: string[] = [];
  const providerFetch = async (url: string) => {
    const u = new URL(url);
    const q = u.searchParams;
    const json = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });
    if (u.pathname.includes('/item_prices/')) return json({ item_price: { item_id: 'tokens' } });
    if (u.pathname.endsWith('/items/tokens')) return json({ item: { id: 'tokens', metered: true, usage_calculation: 'sum_of_usages' } });
    const c = q.get('customer_id[is]') ?? q.get('subscription_id[is]')!.replace('sub_', '');
    const x = USED[c]!;
    if (u.pathname.endsWith('/usages')) asked.push(`${c} ${q.get('item_price_id[is]')}`);
    const body = u.pathname.endsWith('/subscriptions') ? { list: [{ subscription: { id: `sub_${c}`, status: 'active' } }] }
      : u.pathname.endsWith('/usages') ? { list: q.get('item_price_id[is]') === link(x.price) ? [{ usage: { quantity: String(x.used), item_price_id: link(x.price) } }] : [] }
      : { list: [{ invoice: { id: `cb_${c}`, status: 'paid', currency_code: 'USD', line_items: [{ id: 'u', ...at, quantity: x.billed, amount: x.cents, metered: true, entity_type: 'addon_item_price', entity_id: link(x.price) }] } }] };
    return json(body);
  };
  let out = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: () => {}, color: false, now: () => new Date('2026-02-20T09:00:00Z'), providerFetch, env: { CHARGEBEE_API_KEY: 'k', CHARGEBEE_SITE: 'acme-test' } };
  expect(await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json', ...extra.map((x) => x.replace('DIR', dir))], io as never)).toBe(0);
  return { report: JSON.parse(out) as AssuranceReport, asked };
}
const says = (r: AssuranceReport) => r.discrepancies.map((d) => [d.customer, d.confidence, d.cause, d.impact.amountMinor]);

describe('a config with several plans', () => {
  it('reads what a customer used under their own plan\'s reference, and finds what is missing there', async () => {
    const { report, asked } = await assure(false);
    expect(says(report)).toEqual([['acme', 'potential', 'invoice_quantity', 100]]);
    expect(report.customers.map((c) => [c.customer, c.plan, c.billedUsage])).toEqual([['acme', 'basic', '1000'], ['bolt', 'pro', '500']]);
    // Asked again only for who is on another plan than the run's.
    expect(asked).toEqual(['acme pro-USD', 'bolt pro-USD', 'acme basic-USD']);
    expect(report.sources.billed).toBe('Chargebee pro-USD, basic-USD, by the customer\'s plan');
    // The report's first line names every plan a customer was priced with: "plan pro", the run's own, read as if it
    // had priced acme too.
    expect(formatAssurance(report).split('\n')[0]).toBe('Revenue assurance · 2026-01-01 to 2026-02-01 · plans by customer: basic (1), pro (1)');
    // With everyone on one plan, the line is as it was.
    expect(formatAssurance({ ...report, customers: report.customers.map((c) => ({ ...c, plan: 'pro' })) }).split('\n')[0]).toBe('Revenue assurance · 2026-01-01 to 2026-02-01 · plan pro');
    // A report over several prices at once (pricing by model) names them itself, as its plan: that is kept. Its rows
    // are one for each customer and model.
    const byModel = report.customers.map((c, i) => ({ ...c, dimension: { key: 'model', value: i ? 'b' : 'a' } }));
    expect(formatAssurance({ ...report, plan: 'by model: a → pro, b → basic', customers: byModel }).split('\n')[0]).toBe('Revenue assurance · 2026-01-01 to 2026-02-01 · plan by model: a → pro, b → basic');
    // The run's own plan is the one for customers no list names. Where every customer is on another, it priced
    // nobody and the line does not name it (found by the financial review of 0.2.3: it read "plan starter").
    expect(formatAssurance({ ...report, plan: 'starter' }).split('\n')[0]).toBe('Revenue assurance · 2026-01-01 to 2026-02-01 · plans by customer: basic (1), pro (1)');
    expect(formatAssurance({ ...report, plan: 'starter', customers: report.customers.map((c) => ({ ...c, plan: 'pro' })) }).split('\n')[0]).toBe('Revenue assurance · 2026-01-01 to 2026-02-01 · plan pro');
    // With no customer at all, the run's plan is all there is to name.
    expect(formatAssurance({ ...report, plan: 'starter', customers: [] }).split('\n')[0]).toBe('Revenue assurance · 2026-01-01 to 2026-02-01 · plan starter');
  });

  it('plans that share a reference are not guessed between: nothing is confirmed at a price, and the report says what to do', async () => {
    const { report } = await assure(true);
    expect(says(report)).toEqual([['acme', 'potential', 'invoice_quantity', null], ['acme', 'investigate', 'usage_price', expect.any(Number)]]);
    expect(report.notChecked.join('\n')).toMatch(/Prices for 2 customers.*acme, bolt: plans pro, basic are billed under the same Chargebee reference \(tokens-USD\).*--customer-plans/);
    expect(report.customers.map((c) => c.priceUnknown)).toEqual([true, true]);
  });

  it('--customer-plans settles it', async () => {
    const { report } = await assure(true, ['--customer-plans', 'DIR/plans.csv'], { 'plans.csv': 'customer,plan\nacme,basic\nbolt,pro\n' });
    expect(says(report)).toEqual([['acme', 'potential', 'invoice_quantity', 100]]);
    expect(report.customers.every((c) => c.priceUnknown === undefined)).toBe(true);
  });
});

describe('several plans and none chosen for the run', () => {
  /** Files only: two plans, a usage export and what the provider counted, and no assure.plan. */
  async function stopped(assure: string, files: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-plan-'));
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: tokens }
plans:
  pro: { currency: usd, usage: { type: per_unit, unitPrice: "0.02" } }
  basic: { currency: usd, usage: { type: per_unit, unitPrice: "0.01" } }
assure: { ledger: ledger.csv, period: 2026-01, usage: { file: counted.csv }, failOn: never${assure} }
`);
    writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\ne1,acme,1000,2026-01-10T00:00:00Z\ne2,bolt,500,2026-01-10T00:00:00Z\n');
    writeFileSync(join(dir, 'counted.csv'), 'customer,quantity\nacme,1000\nbolt,500\n');
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    let err = '';
    const io = { stdout: () => {}, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-20T09:00:00Z'), env: {} };
    const code = await main(['assure', '-c', join(dir, 'kirbege.yml')], io as never);
    return { code, err };
  }

  it('a config with no plan at all says so, and not that there are several', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-plan-'));
    // No `plans`: a file written for drill or record, which price nothing, is a valid config.
    writeFileSync(join(dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: tokens }\nassure: { ledger: ledger.csv, period: 2026-01, usage: { file: counted.csv } }\n');
    writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\ne1,acme,1000,2026-01-10T00:00:00Z\n');
    writeFileSync(join(dir, 'counted.csv'), 'customer,quantity\nacme,1000\n');
    let err = '';
    const io = { stdout: () => {}, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-20T09:00:00Z'), env: {} };
    expect(await main(['assure', '-c', join(dir, 'kirbege.yml')], io as never)).toBe(2);
    expect(err).toContain('kirbege.yml defines no plan, and assure prices usage with one. Add your price under plans (https://kirbege.com/guides/config-reference/)');
    expect(err).not.toContain('Several plans');
    expect(err).not.toContain('import it');
    // Reading Stripe, the price can be imported: the message says how.
    err = '';
    writeFileSync(join(dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: tokens }\nassure: { ledger: ledger.csv, period: 2026-01, usage: stripe }\n');
    expect(await main(['assure', '-c', join(dir, 'kirbege.yml')], io as never)).toBe(2);
    expect(err).toContain(', or import it: kirbege import --from stripe --plan <name>=price_...');
  });

  it('names the setting as well as the flag, and the file for customers on different plans', async () => {
    const { code, err } = await stopped('');
    expect(code).not.toBe(0);
    expect(err).toMatch(/Several plans are defined \(pro, basic\): set assure\.plan in the config, or pass --plan\. If customers are on different plans, also give assure\.customerPlans a CSV of customer,plan/);
  });

  it('beside a customer-plans file that lists everyone, says what the run\'s plan is for', async () => {
    const { code, err } = await stopped(', customerPlans: plans.csv', { 'plans.csv': 'customer,plan\nacme,basic\nbolt,pro\n' });
    expect(code).not.toBe(0);
    expect(err).toMatch(/set assure\.plan in the config, or pass --plan\. It prices any customer that \S*plans\.csv does not list/);
  });

  it('with the run\'s plan set, the file decides for those it lists', async () => {
    const { code, err } = await stopped(', plan: pro, customerPlans: plans.csv', { 'plans.csv': 'customer,plan\nacme,basic\n' });
    expect(err).not.toMatch(/Several plans/);
    expect(code).toBe(0);
  });
});
