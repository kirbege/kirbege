/**
 * The script that writes the two files from what Stripe's API returned (docs/reconcile, "The two files from Stripe's
 * own API answers"). The website serves it as /stripe-to-files.mjs; a reader downloads it and runs it on their own
 * billing data, so the served file is run here as it is, and what it writes is held against Kirbege's own Stripe
 * reader: the page says the two follow the same rules.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseInvoices } from '../../../packages/core/src/index.js';
import { normalizeStripeInvoice, type StripeInvoice } from '../../../packages/stripe/src/index.js';

const PAGE = readFileSync(join(__dirname, '..', 'docs', 'reconcile', 'index.html'), 'utf8');
const fromHtml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
const SCRIPT = readFileSync(join(__dirname, '..', 'public', 'stripe-to-files.mjs'), 'utf8');
const GUIDE = readFileSync(join(__dirname, '..', 'guides', 'quick-start-files', 'index.html'), 'utf8');

const MAR = 1772323200; // 2026-03-01T00:00:00Z
const APR = 1775001600; // 2026-04-01T00:00:00Z
const MAY = 1777593600; // 2026-05-01T00:00:00Z

const line = (id: string, price: string, amount: number, period: [number, number], extra: Record<string, unknown> = {}) => ({
  id, object: 'line_item', amount, currency: 'usd', description: `${id} description`, period: { start: period[0], end: period[1] },
  pricing: { type: 'price_details', price_details: { price, product: 'prod_1' } },
  parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_a' } },
  ...extra,
});
const invoice = (id: string, customer: string, lines: unknown[], total: number, extra: Record<string, unknown> = {}) => ({
  id, object: 'invoice', customer, currency: 'usd', status: 'paid', total, period_start: MAR, period_end: APR, created: APR,
  pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0,
  total_discount_amounts: [], total_pretax_credit_amounts: [], total_taxes: [],
  lines: { object: 'list', data: lines, has_more: false },
  ...extra,
});
/** One of each thing the page's table has a row for. */
const INVOICES = [
  // March's usage in arrears beside April's fee in advance, with a discount and tax outside the prices.
  invoice('in_a', 'cus_a', [
    line('il_a_usage', 'price_usage', 6000, [MAR, APR], { quantity: 6000000, quantity_decimal: '6000000' }),
    line('il_a_fee', 'price_fee', 4900, [APR, MAY], { quantity: 1 }),
  ], 6000 + 4900 - 500 + 832, { total_discount_amounts: [{ amount: 500, discount: 'di_1' }], total_pretax_credit_amounts: [{ amount: 500, type: 'discount' }], total_taxes: [{ amount: 832, tax_behavior: 'exclusive' }] }),
  // A credit grant, tax inside the prices, a line under a price that was not named, and the customer as an object.
  invoice('in_b', { id: 'cus_b' } as never, [
    line('il_b_usage', 'price_usage', 2500, [MAR, APR], { quantity: 2500000, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false, subscription: 'sub_b' } } }),
    line('il_b_setup', 'price_setup', 1000, [MAR, APR], { quantity: 1, parent: { type: 'invoice_item_details', invoice_item_details: { proration: false } } }),
  ], 2500 + 1000 - 700, { status: 'open', total_pretax_credit_amounts: [{ amount: 700, type: 'credit_balance_transaction' }], total_taxes: [{ amount: 300, tax_behavior: 'inclusive' }] }),
  // A plan change in the month: the fee's proration is not a base fee, and a line with no description has none.
  invoice('in_c', 'cus_c', [
    line('il_c_usage', 'price_usage', 100, [MAR, APR], { quantity: 100000 }),
    line('il_c_pro', 'price_fee', -1200, [MAR, APR], { quantity: 1, parent: { type: 'invoice_item_details', invoice_item_details: { proration: true, subscription: 'sub_c' } } }),
    line('il_c_plain', 'price_fee', 4900, [APR, MAY], { quantity: 1, description: null }),
  ], 100 - 1200 + 4900, { status: 'draft' }),
  // Voided: left out.
  invoice('in_void', 'cus_a', [line('il_void', 'price_usage', 6000, [MAR, APR], { quantity: 6000000 })], 6000, { status: 'void' }),
];
const SUMMARIES: Record<string, number[]> = { cus_a: [2000000, 4000000], cus_b: [2500000], cus_c: [] };
const summaries = (values: number[], hasMore = false) => ({ object: 'list', has_more: hasMore, data: values.map((v, i) => ({ id: `mtrusg_${i}`, object: 'billing.meter_event_summary', aggregated_value: v, start_time: MAR + i * 86_400, end_time: MAR + (i + 1) * 86_400 })) });

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** A folder with the script as the page has it and Stripe's answers as a colleague would save them. */
function folder(over: { invoices?: unknown; summaries?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-stripe-to-files-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'stripe', 'meter-summaries'), { recursive: true });
  writeFileSync(join(dir, 'stripe-to-files.mjs'), SCRIPT);
  writeFileSync(join(dir, 'stripe', 'invoices.json'), JSON.stringify(over.invoices ?? { object: 'list', has_more: false, data: INVOICES }));
  for (const [customer, answer] of Object.entries(over.summaries ?? Object.fromEntries(Object.entries(SUMMARIES).map(([c, v]) => [c, summaries(v)])))) {
    writeFileSync(join(dir, 'stripe', 'meter-summaries', `${customer}.json`), JSON.stringify(answer));
  }
  return dir;
}
const run = (dir: string, args = ['stripe/invoices.json', 'stripe/meter-summaries', 'price_usage', 'price_fee']) =>
  spawnSync(process.execPath, ['stripe-to-files.mjs', ...args], { cwd: dir, encoding: 'utf8' });

describe('the script that writes the two files from Stripe\'s API answers', () => {
  it('is on the page, whole', () => {
    expect(SCRIPT).toContain("import { readFileSync, readdirSync, writeFileSync } from 'node:fs';");
    expect(SCRIPT.trim().endsWith('invoices.`);')).toBe(true);
    // It reads and writes files, and nothing else: no network, no process started, no key read.
    expect(SCRIPT).not.toMatch(/fetch\(|https?:|node:(http|https|net|child_process)|process\.env/);
  });

  it('writes what Stripe counted for each customer, and invoices that Kirbege reads', () => {
    const dir = folder();
    const r = run(dir);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('provider-usage.csv: 3 customers. invoices.json: 3 invoices.\n');
    expect(readFileSync(join(dir, 'provider-usage.csv'), 'utf8')).toBe('customer,quantity\ncus_a,6000000\ncus_b,2500000\ncus_c,0\n');
    // The file is one `assure` accepts: every field is one the format has, with the type it has.
    const read = parseInvoices(readFileSync(join(dir, 'invoices.json'), 'utf8'), 'invoices.json');
    expect(read.map((i) => i.id)).toEqual(['in_a', 'in_b', 'in_c']);
    for (const i of read) expect(i.lines.reduce((s, l) => s + l.amountMinor, 0), i.id).toBe(i.totalMinor);
  });

  it('follows the rules of Kirbege\'s own Stripe reader', () => {
    const dir = folder();
    run(dir);
    const written = JSON.parse(readFileSync(join(dir, 'invoices.json'), 'utf8')) as Record<string, unknown>[];
    const links = [{ plan: 'payg', usagePrice: 'price_usage', basePrice: 'price_fee' }];
    const reader = INVOICES.filter((i) => i.status !== 'void').map((i) => {
      const { invoice: n } = normalizeStripeInvoice(i as unknown as StripeInvoice, i.lines.data as never, links);
      // What the reader knows beyond the file's documented fields (where a line comes from, what a discount is on,
      // that it was Stripe) is left out of both; everything else must be the same, value for value.
      const { source: _source, ...rest } = n;
      return { ...rest, lines: n.lines.map(({ origin: _origin, discountOn: _discountOn, ...l }) => l) };
    });
    expect(written).toEqual(reader);
    // Spelled out for one invoice, so that the comparison above cannot pass on two empty answers.
    expect(written[0]).toEqual({
      id: 'in_a', customer: 'cus_a', period: { start: '2026-03-01T00:00:00Z', end: '2026-04-01T00:00:00Z' }, currency: 'usd', status: 'paid', subscription: 'sub_a',
      lines: [
        { id: 'il_a_usage', kind: 'usage', description: 'il_a_usage description', quantity: '6000000', amountMinor: 6000, period: { start: '2026-03-01T00:00:00Z', end: '2026-04-01T00:00:00Z' }, priceRef: 'price_usage' },
        { id: 'il_a_fee', kind: 'base_fee', description: 'il_a_fee description', quantity: '1', amountMinor: 4900, period: { start: '2026-04-01T00:00:00Z', end: '2026-05-01T00:00:00Z' }, priceRef: 'price_fee' },
        { id: 'total_discount_amounts', kind: 'discount', description: 'invoice discounts', amountMinor: -500 },
        { id: 'total_taxes', kind: 'tax', description: 'tax', amountMinor: 832 },
      ],
      totalMinor: 10432 + 800,
    });
    // Never a statement that nothing was given back: Stripe's credit note amounts do not show every way it is.
    for (const i of written) expect(i).not.toHaveProperty('creditNotesMinor');
  });

  it('reads an answer saved in pages, and stops at one that is not all there', () => {
    const paged = folder({ invoices: [{ object: 'list', has_more: true, data: INVOICES.slice(0, 2) }, { object: 'list', has_more: false, data: INVOICES.slice(2) }] });
    expect(run(paged).stdout).toBe('provider-usage.csv: 3 customers. invoices.json: 3 invoices.\n');

    const firstPage = run(folder({ invoices: { object: 'list', has_more: true, data: INVOICES.slice(0, 2) } }));
    expect(firstPage.status).not.toBe(0);
    expect(firstPage.stderr).toContain('stripe/invoices.json: Stripe had more pages (has_more): save every page, as an array of them');

    const cut = run(folder({ summaries: { cus_a: summaries([1, 2], true) } }));
    expect(cut.status).not.toBe(0);
    expect(cut.stderr).toContain('Stripe had more pages (has_more)');

    const longInvoice = { ...INVOICES[0]!, lines: { ...INVOICES[0]!.lines, has_more: true } };
    const lines = run(folder({ invoices: { object: 'list', has_more: false, data: [longInvoice] } }));
    expect(lines.status).not.toBe(0);
    expect(lines.stderr).toContain('in_a: the list holds only its first lines (lines.has_more): save GET /v1/invoices/in_a/lines too');
  });

  it('refuses to add up what it cannot add exactly, and says how it is run', () => {
    const decimals = run(folder({ summaries: { cus_a: summaries([0.1, 0.2]) } }));
    expect(decimals.status).not.toBe(0);
    expect(decimals.stderr).toContain('cus_a.json: the values are not whole numbers a script adds up exactly: add them up by hand');

    const bare = run(folder(), []);
    expect(bare.status).toBe(2);
    expect(bare.stderr).toBe('node stripe-to-files.mjs <invoices.json> <meter summaries folder> <metered price ID> [flat price ID]\n');
  });

  it('says when an invoice\'s lines do not add up to its total', () => {
    const off = { ...INVOICES[0]!, total: 1 };
    const r = run(folder({ invoices: { object: 'list', has_more: false, data: [off] } }));
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('in_a: its lines do not add up to its total: check it by hand\n');
  });

  it('lists the prices on the invoices when none is named, and writes nothing', () => {
    const dir = folder();
    const r = run(dir, ['stripe/invoices.json', 'stripe/meter-summaries']);
    // A listing is what was asked for: it ends with 0, on standard output.
    expect([r.status, r.stderr]).toEqual([0, '']);
    const out = r.stdout.split('\n').filter(Boolean);
    expect(out[0]).toBe("Nothing written yet: this first run only lists the prices on the lines of stripe/invoices.json. Run again with the metered one (and the plan's flat one, when it has one):");
    expect(out.at(-1)).toBe('  node stripe-to-files.mjs <invoices.json> <meter summaries folder> <metered price ID> [flat price ID]');
    // Every price the lines name, with how many lines carry it and one of them: enough to tell the metered one.
    const listed = out.slice(1, -1);
    const prices = [...new Set(INVOICES.flatMap((i) => i.lines.data.map((l) => (l as { pricing: { price_details: { price: string } } }).pricing.price_details.price)))];
    expect(listed.map((l) => l.trim().split('  ')[0])).toEqual(prices);
    expect(listed[0]).toMatch(/^ {2}\S+ {2}\d+ lines?, such as ".+"$/);
    expect(existsSync(join(dir, 'invoices.json'))).toBe(false);
    expect(existsSync(join(dir, 'provider-usage.csv'))).toBe(false);
  });

  it('is the file the pages link and the command they show', () => {
    for (const page of [PAGE, GUIDE]) {
      expect(fromHtml(page)).toContain('$ curl -fsSLO https://kirbege.com/stripe-to-files.mjs');
      expect(fromHtml(page)).toContain('$ node stripe-to-files.mjs stripe/invoices.json stripe/meter-summaries price_1Qx...');
      expect(page).toContain('href="/stripe-to-files.mjs"');
    }
    expect(execFileSync(process.execPath, ['--check', join(folder(), 'stripe-to-files.mjs')], { encoding: 'utf8' })).toBe('');
  });
});
