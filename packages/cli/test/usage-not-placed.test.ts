/**
 * `kirbege assure` end to end for the second AI financial review (90f84dc, 2026-12-15): usage an invoice bills and the
 * run cannot place (a price no plan names, a line that names no model or crosses a price change, a customer the
 * provider was not asked about) is said as not compared, and never written to charges.csv as money to bill.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseInvoices, type AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const JAN = '2026-01-01T00:00:00Z';
const FEB = '2026-02-01T00:00:00Z';
const unix = (iso: string) => Date.parse(iso) / 1000;

async function assure(files: Record<string, string>, args: string[], extra: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-not-placed-'));
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-02-05T00:00:00Z'), ...extra };
  await main(['assure', '-c', join(dir, 'kirbege.yml'), '--ledger', join(dir, 'ledger.csv'), '--period', '2026-01', ...args.map((a) => (a in files ? join(dir, a) : a)), '--json', '--corrections', join(dir, 'fix')], io as never);
  expect(out, err).not.toBe('');
  const report = JSON.parse(out) as AssuranceReport;
  return {
    report, found: report.discrepancies.map((d) => [d.dimension?.value, d.confidence, d.cause, d.impact.amountMinor]),
    notChecked: report.notChecked.join('\n'), charges: readFileSync(join(dir, 'fix', 'charges.csv'), 'utf8').trim().split('\n').slice(1),
  };
}

type Line = { price: string; units: number; start?: string; end?: string };
/** Stripe with one customer, one invoice with the given lines, and a meter per price; counts by the time asked for. */
function stripe(events: { at: string; units: number }[], lines: Line[], meters: Record<string, string>) {
  return { env: { STRIPE_SECRET_KEY: 'sk_test_fake' }, fetch: async (url: string) => {
    const u = new URL(url);
    const price = /^\/v1\/prices\/(\w+)$/.exec(u.pathname)?.[1];
    const body = (() => {
      if (price) return { id: price, currency: 'usd', recurring: { usage_type: 'metered', meter: meters[price], interval: 'month' } };
      if (u.pathname.endsWith('/event_summaries')) {
        const [from, to] = [Number(u.searchParams.get('start_time')), Number(u.searchParams.get('end_time'))];
        return { data: [{ id: 's', aggregated_value: events.filter((e) => unix(e.at) >= from && unix(e.at) < to).reduce((n, e) => n + e.units, 0) }], has_more: false };
      }
      if (u.pathname === '/v1/invoices') return { data: [{
        id: 'in_1', customer: 'cus_x', currency: 'usd', status: 'paid', total: lines.reduce((n, l) => n + l.units * 10, 0), period_start: unix(JAN), period_end: unix(FEB),
        lines: { data: lines.map((l, i) => ({ id: `il_${i + 1}`, amount: l.units * 10, quantity: l.units, period: { start: unix(l.start ?? JAN), end: unix(l.end ?? FEB) }, pricing: { price_details: { price: l.price } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } } })), has_more: false },
      }], has_more: false };
      return { data: [], has_more: false };
    })();
    return { status: 200, text: async () => JSON.stringify(body) };
  } };
}
const config = (extra = '') => `version: 1
meter: { eventName: api, profile: stripe }
plans:
  a: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, stripe: { price: price_a } }
  b: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, stripe: { price: price_b } }
${extra}`;
const csv = (events: { at: string; units: number }[]) => `id,customer,quantity,timestamp\n${events.map((e, i) => `e${i},cus_x,${e.units},${e.at}`).join('\n')}\n`;
const FROM_STRIPE = ['--usage-from', 'stripe', '--invoices-from', 'stripe'];

describe('assure with Stripe: a usage line under a price the config does not name', () => {
  const events = [{ at: '2026-01-05T00:00:00Z', units: 400 }, { at: '2026-01-20T00:00:00Z', units: 600 }];
  const run = (lines: Line[], meters: Record<string, string>) => assure({ 'kirbege.yml': config(), 'ledger.csv': csv(events) }, ['--plan', 'a', ...FROM_STRIPE], stripe(events, lines, { price_a: 'mtr_1', price_b: 'mtr_9', ...meters }));

  it('the old price before a change of plan bills the same meter: nothing is claimed, and the line is named', async () => {
    const r = await run([{ price: 'price_old', units: 400, end: '2026-01-10T00:00:00Z' }, { price: 'price_a', units: 600, start: '2026-01-10T00:00:00Z' }], { price_old: 'mtr_1' });
    // Before: 40.00 confirmed, and a line in charges.csv to bill it a second time.
    expect(r.found).toEqual([]);
    expect(r.charges).toEqual([]);
    expect(r.notChecked).toContain('in_1/il_1 (price_old)');
  });
  it('beside a line on another meter, usage that is missing is confirmed', async () => {
    const r = await run([{ price: 'price_a', units: 900 }, { price: 'price_images', units: 50 }], { price_images: 'mtr_2' });
    expect(r.found).toEqual([[undefined, 'confirmed', 'invoice_quantity', 1000]]);
    expect(r.charges).toHaveLength(1);
  });
  it('a subscription that started on the 10th: what the meter counted before it is to investigate', async () => {
    const r = await run([{ price: 'price_a', units: 600, start: '2026-01-10T00:00:00Z' }], {});
    expect(r.found).toEqual([[undefined, 'investigate', 'other_period_invoice', 4000]]);
    expect(r.charges).toEqual([]);
  });
});

describe('assure across a price change', () => {
  const CHANGE = '2026-01-10T00:00:00Z';
  const changes = config(`priceChanges: [{ from: "${CHANGE}", plan: b }]\n`);
  const run = (events: { at: string; units: number }[], lines: Line[]) => assure({ 'kirbege.yml': changes, 'ledger.csv': csv(events) }, ['--plan', 'a', ...FROM_STRIPE], stripe(events, lines, { price_a: 'mtr_1', price_b: 'mtr_1' }));

  it('a line for the whole period belongs to neither part: neither reads as billed nothing or too much', async () => {
    const r = await run([{ at: '2026-01-05T00:00:00Z', units: 400 }, { at: '2026-01-20T00:00:00Z', units: 600 }], [{ price: 'price_b', units: 1000 }]);
    // Before: 60.00 confirmed over-billed on the first part and 60.00 confirmed not billed on the second.
    expect(r.found).toEqual([]);
    expect(r.charges).toEqual([]);
    expect(r.notChecked).toContain('in_1/il_1');
  });
  it('a customer who started after the change was not billed for the part before it, and that is not confirmed', async () => {
    const r = await run([{ at: '2026-01-05T00:00:00Z', units: 400 }, { at: '2026-01-20T00:00:00Z', units: 600 }], [{ price: 'price_b', units: 600, start: '2026-01-15T00:00:00Z' }]);
    expect(r.found).toEqual([[JAN, 'investigate', 'other_period_invoice', 4000]]);
  });
  it('a line that starts at the change: the part before it was never billed (proration_behavior "none"), or they started that day: potential', async () => {
    const r = await run([{ at: '2026-01-05T00:00:00Z', units: 400 }, { at: '2026-01-20T00:00:00Z', units: 600 }], [{ price: 'price_b', units: 600, start: CHANGE }]);
    expect(r.found).toEqual([[JAN, 'potential', 'invoice_quantity', 4000]]);
  });
});

describe('assure by model with an invoice file', () => {
  const files = (dimension: (model: string) => object) => ({
    'kirbege.yml': 'version: 1\nmeter: { eventName: api }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }\ndimension: { key: model, plans: { small: p, large: p } }\n',
    'ledger.csv': `id,customer,quantity,timestamp,model\ne1,a,1000,2026-01-10T00:00:00Z,small\ne2,a,500,2026-01-10T00:00:00Z,large\n`,
    'invoices.json': JSON.stringify([{ id: 'in_1', customer: 'a', period: { start: JAN, end: FEB }, currency: 'usd', status: 'paid', totalMinor: 14000, lines: [{ id: 'l1', kind: 'usage', quantity: '1000', amountMinor: 10000, ...dimension('small') }, { id: 'l2', kind: 'usage', quantity: '400', amountMinor: 4000, ...dimension('large') }] }]),
  });
  it('lines with no dimension: no model reads as billed nothing', async () => {
    const r = await assure(files(() => ({})), ['--invoices', 'invoices.json']);
    // Before: 100.00 and 50.00 confirmed as not billed, on an invoice for 140.00.
    expect(r.found).toEqual([]);
    expect(r.charges).toEqual([]);
    expect(r.notChecked).toContain('Give the line its model');
  });
  it('lines with their dimension: the model that is short is found; that its line counts in the records\' unit, no other customer shows', async () => {
    expect((await assure(files((dimension) => ({ dimension })), ['--invoices', 'invoices.json'])).found).toEqual([['large', 'potential', 'provider_shortfall', 1000]]);
  });
});

describe('assure with Metronome: a customer whose ID it does not know', () => {
  it('has invoices nobody read: no missing invoice is priced', async () => {
    const metric = 'b79dbd80-8e12-44cb-a9bd-88337c523090';
    const r = await assure({
      'kirbege.yml': `version: 1\nmeter: { eventName: api, profile: metronome }\nplans:\n  p: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, metronome: { billableMetric: ${metric}, product: 0ddfb2f4-9c7d-403b-9051-3361ebe6bcf3 } }\n`,
      'ledger.csv': 'id,customer,quantity,timestamp\ne1,ghost,1000,2026-01-10T00:00:00Z\n',
    }, ['--usage-from', 'metronome', '--invoices-from', 'metronome', '--allow-live-read'], { env: { METRONOME_API_TOKEN: 'tok' }, metronomeFetch: async () => ({ status: 200, text: async () => JSON.stringify({ data: [], next_page: null }) }) });
    // Before: 100.00 potential as a missing invoice, beside the usage that could not be compared.
    expect(r.found).toEqual([[undefined, 'investigate', 'provider_unread', 10000]]);
    expect(r.notChecked).toContain('(ghost: no Metronome customer was found for this ID, so no invoice of theirs was read)');
  });
});

describe('invoices saved from a provider and read back', () => {
  it('keep what the reader said about each line', () => {
    const lines = [{ id: 'l1', kind: 'other', amountMinor: 100, origin: 'one_off' }, { id: 'l2', kind: 'other', amountMinor: 0, amountUnit: 'tokens', unmatchedUsage: 'unknown' }];
    const saved = JSON.stringify([{ id: 'in_1', customer: 'a', period: { start: JAN, end: FEB }, currency: 'usd', lines, totalMinor: 100, source: 'stripe' }]);
    expect(parseInvoices(saved, 'from-invoices.json')[0]!.lines).toEqual(lines);
  });
});
