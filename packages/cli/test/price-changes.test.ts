/**
 * A rate change inside the period (priceChanges), shaped like the Metronome sandbox check of 3 December 2026: output
 * tokens at 0.2¢ until 3 December and 0.3¢ from then; Metronome's draft splits the line at the change (1,000 at 0.2¢,
 * 5,000 at 0.3¢). 400 tokens from before the change never arrived.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { priceSegments, type AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const CUST = '6410b767-5e62-43ff-b8aa-e5d2ca386f0e';
const TOK = 'cde97f98-6d14-4b04-9f43-2e1d7890980e';
/** A metric of its own for the second plan, where a test gives it one: it takes the largest value. */
const LATER = '0b1f4a52-53a2-4c1e-9b55-2f6f3f0f7a11';
const P_TOK = 'f0a300c2-35b9-4a95-863a-9fb1e06bcc75';
const USD = { id: 'c', name: 'USD (cents)' };

function setup(extra = '') {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-price-changes-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\nmt-tok-early,mt-acme,1000,2026-12-02T10:00:00Z\nmt-tok-1,mt-acme,5000,2026-12-03T04:16:51Z\nmt-tok-lost-early,mt-acme,400,2026-12-02T11:00:00Z\n');
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: api_tokens, profile: metronome }
plans:
  v1: { currency: usd, usage: { type: per_unit, unitPrice: "0.002" }, metronome: { billableMetric: ${TOK}, product: ${P_TOK} } }
  v2: { currency: usd, usage: { type: per_unit, unitPrice: "0.003" }, metronome: { billableMetric: ${TOK}, product: ${P_TOK} } }
priceChanges: [{ from: "2026-12-03T00:00:00Z", plan: v2 }]
assure: { ledger: ledger.csv, period: 2026-12, plan: v1, usage: metronome, invoices: metronome, allowLiveRead: true, failOn: never }
${extra}`);
  return join(dir, 'kirbege.yml');
}

function fake(aggregation = 'sum', status = 'DRAFT') {
  const windows: string[] = [];
  const fetch = async (url: string, init: { method: string; body?: string }) => {
    const u = new URL(url);
    const body = (() => {
      if (u.pathname === '/v1/customers') return { data: [{ id: CUST }], next_page: null };
      if (u.pathname === `/v1/billable-metrics/${TOK}`) return { data: { id: TOK, aggregation_type: aggregation, aggregation_key: 'tokens' } };
      if (u.pathname === `/v1/billable-metrics/${LATER}`) return { data: { id: LATER, aggregation_type: 'max', aggregation_key: 'tokens' } };
      if (u.pathname === '/v2/contracts/list') return { data: [] }; // none that override the price
      if (u.pathname === '/v1/usage') {
        const b = JSON.parse(init.body ?? '{}') as { starting_on: string };
        windows.push(b.starting_on);
        return { data: [{ customer_id: CUST, billable_metric_id: TOK, value: b.starting_on.startsWith('2026-12-01') ? 1000 : 5000 }], next_page: null };
      }
      if (u.pathname === `/v1/customers/${CUST}/invoices`) return { data: [{ id: 'inv-dec', customer_id: CUST, status, type: 'USAGE', total: 1700, credit_type: USD, start_timestamp: '2026-12-01T00:00:00+00:00', end_timestamp: '2027-01-01T00:00:00+00:00', line_items: [
        { name: 'mt-output-tokens', type: 'usage', product_id: P_TOK, quantity: 1000, total: 200, credit_type: USD, starting_at: '2026-12-01T00:00:00+00:00', ending_before: '2026-12-03T00:00:00+00:00' },
        { name: 'mt-output-tokens', type: 'usage', product_id: P_TOK, quantity: 5000, total: 1500, credit_type: USD, starting_at: '2026-12-03T00:00:00+00:00', ending_before: '2027-01-01T00:00:00+00:00' },
      ] }], next_page: null };
      return undefined;
    })();
    return body === undefined ? { status: 404, text: async () => '{}' } : { status: 200, text: async () => JSON.stringify(body) };
  };
  return { windows, fetch };
}

async function run(cfg: string, f = fake(), now = '2026-12-03T05:00:00Z') {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date(now), env: { METRONOME_API_TOKEN: 'tok' }, metronomeFetch: f.fetch };
  return { code: await main(['assure', '-c', cfg, '--json'], io), out, err, windows: f.windows };
}

describe('priceChanges', () => {
  it('splits the period at the change and prices each part with its plan: the lost event at the old rate, the new line matches', async () => {
    const r = await run(setup());
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out) as { discrepancies: { confidence: string; impact: { amountMinor: number }; dimension?: { value: string } }[] };
    expect(report.discrepancies).toEqual([expect.objectContaining({ confidence: 'potential', notKnown: ['pricing'], impact: expect.objectContaining({ amountMinor: 80 }), dimension: { key: 'price from', value: '2026-12-01T00:00:00Z' } })]);
    expect(r.windows).toEqual(['2026-12-01T00:00:00Z', '2026-12-03T00:00:00Z']);
  });

  it('with the invoices alone, a metric that takes the largest value confirms nothing in any part', async () => {
    const cfg = setup();
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('usage: metronome, ', ''));
    const of = async (aggregation: string) => (JSON.parse((await run(cfg, fake(aggregation, 'FINALIZED'), '2027-01-10T05:00:00Z')).out) as AssuranceReport).discrepancies.map((d) => [d.confidence, d.impact.amountMinor, d.evidence.find((e) => e.ref === 'unit')!.detail.includes('takes the largest value')]);
    // (One customer alone shows no unit, whatever the metric.)
    expect(await of('sum')).toEqual([['potential', 80, false]]);
    expect(await of('max')).toEqual([['potential', 80, true]]);
    // Counted elsewhere from the change on: that metric is asked too.
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace(/(v2: .*billableMetric: )[\w-]+/, `$1${LATER}`));
    expect(await of('sum')).toEqual([['potential', 80, true]]);
  });

  it('ledger rows of other periods are left out, as without a price change; a row with no time is refused with the reason', async () => {
    const cfg = setup();
    const ledger = join(dirname(cfg), 'ledger.csv');
    const rows = readFileSync(ledger, 'utf8');
    // November's and January's usage in the same export.
    writeFileSync(ledger, `${rows}mt-tok-nov,mt-acme,900,2026-11-28T10:00:00Z\nmt-tok-jan,mt-acme,700,2027-01-02T10:00:00Z\n`);
    const r = await run(cfg);
    expect(r.err).not.toMatch(/No plan|error/i);
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out) as AssuranceReport;
    expect(report.discrepancies.map((d) => [d.category, d.confidence, d.dimension?.value, d.impact.amountMinor])).toEqual([['missing_usage', 'potential', '2026-12-01T00:00:00Z', 80]]);
    expect(report.summary.ledgerUnits).toBe('6400');

    writeFileSync(ledger, `${rows}mt-tok-undated,mt-acme,900,\n`);
    const undated = await run(cfg);
    expect(undated.code).not.toBe(0);
    expect(undated.err).toContain('1 row has no timestamp, and priceChanges prices each row with the price in force at its time');
  });

  it('places a ledger time written as unix seconds in its part, as the engine reads it: the same report as with ISO times', async () => {
    const iso = setup();
    const expected = JSON.parse((await run(iso)).out) as AssuranceReport;
    const cfg = setup();
    const ledger = join(dirname(cfg), 'ledger.csv');
    const [header, ...rows] = readFileSync(ledger, 'utf8').trimEnd().split('\n');
    const col = header!.split(',').indexOf('timestamp');
    // The same instants, as whole seconds since 1970: what many usage tables hold.
    writeFileSync(ledger, `${[header, ...rows.map((r) => r.split(',').map((c, i) => (i === col ? String(Date.parse(c) / 1000) : c)).join(','))].join('\n')}\n`);
    expect(readFileSync(ledger, 'utf8')).toMatch(/,\d{10}\n/);
    const r = await run(cfg);
    expect(r.err).not.toMatch(/error/i);
    const report = JSON.parse(r.out) as AssuranceReport;
    const shape = (x: AssuranceReport) => x.discrepancies.map((d) => [d.category, d.confidence, d.dimension?.value, d.impact.amountMinor]);
    expect(shape(report)).toEqual(shape(expected));
    expect(shape(report).some(([category]) => category === 'unpriced_usage')).toBe(false);
    expect(report.summary).toMatchObject({ ledgerUnits: expected.summary.ledgerUnits, ledgerRecords: expected.summary.ledgerRecords });
    expect(JSON.stringify(report)).not.toContain('(outside)');
  });

  it('a single plan for a period the change does not cut; a change off midnight UTC is refused', async () => {
    expect(priceSegments({ start: '2027-01-01T00:00:00Z', end: '2027-02-01T00:00:00Z' }, 'v1', [{ from: '2026-12-03T00:00:00Z', plan: 'v2' }])).toEqual([{ label: '2027-01-01T00:00:00Z', plan: 'v2', start: '2027-01-01T00:00:00Z', end: '2027-02-01T00:00:00Z' }]);
    const bad = setup();
    writeFileSync(bad, readFileSync(bad, 'utf8').replace('2026-12-03T00:00:00Z', '2026-12-03T05:00:00Z'));
    const notMidnight = await run(bad);
    expect(notMidnight.err).toContain('must be at midnight UTC');
  });
});

/**
 * Stripe, shaped like the test-mode check of 5 December 2026 (docs/stripe-verification.md): price A (10¢) until
 * 10 March, price B (20¢) from then, prorations on. Stripe billed the 100 units sent before the change on a proration
 * line at A (1–10 March) and the 200 after at B; 40 units timestamped 8 March reached the meter after the change and
 * were counted but never billed. April's invoice (read within the grace window) belongs to another period.
 */
function stripeSetup(ledgerExtra = '') {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-price-changes-stripe-'));
  writeFileSync(join(dir, 'ledger.csv'), `id,customer,quantity,timestamp\ne1,cus_late,100,2027-03-05T12:00:00Z\ne2,cus_late,40,2027-03-08T12:00:00Z\ne3,cus_late,200,2027-03-15T12:00:00Z\n${ledgerExtra}`);
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: units, profile: stripe }
plans:
  a: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, stripe: { price: price_a } }
  b: { currency: usd, usage: { type: per_unit, unitPrice: "0.20" }, stripe: { price: price_b } }
priceChanges: [{ from: "2027-03-10T00:00:00Z", plan: b }]
assure: { ledger: ledger.csv, period: 2027-03, plan: a, usage: stripe, invoices: stripe, failOn: never }
`);
  return join(dir, 'kirbege.yml');
}

const unix = (iso: string) => Date.parse(iso) / 1000;
function stripeFake(lines: { price: string; quantity: number; amount: number; from: string; to: string; proration: boolean }[]) {
  const windows: string[] = [];
  const counted = (from: number) => (from < unix('2027-03-10T00:00:00Z') ? 140 : 200);
  const line = (id: string, l: (typeof lines)[number]) => ({ id, amount: l.amount, quantity: l.quantity, period: { start: unix(l.from), end: unix(l.to) },
    pricing: { price_details: { price: l.price } }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: l.proration } } });
  const fetch = async (url: string) => {
    const u = new URL(url);
    const body = (() => {
      if (u.pathname.startsWith('/v1/prices/')) return { id: u.pathname.split('/').pop(), currency: 'usd', recurring: { usage_type: 'metered', meter: 'mtr_1', interval: 'month' } };
      if (u.pathname === '/v1/billing/meters/mtr_1/event_summaries') {
        windows.push(new Date(Number(u.searchParams.get('start_time')) * 1000).toISOString());
        return { data: [{ id: 's1', aggregated_value: counted(Number(u.searchParams.get('start_time'))) }], has_more: false };
      }
      if (u.pathname === '/v1/invoices') {
        const total = lines.reduce((t, l) => t + l.amount, 0);
        return { data: [
          { id: 'in_apr', customer: 'cus_late', currency: 'usd', status: 'draft', total: 0, period_start: unix('2027-04-01T00:00:00Z'), period_end: unix('2027-05-01T00:00:00Z'),
            lines: { data: [line('il_apr', { price: 'price_b', quantity: 0, amount: 0, from: '2027-04-01T00:00:00Z', to: '2027-05-01T00:00:00Z', proration: false })], has_more: false } },
          { id: 'in_mar', customer: 'cus_late', currency: 'usd', status: 'open', total, period_start: unix('2027-03-01T00:00:00Z'), period_end: unix('2027-04-01T00:00:00Z'),
            lines: { data: lines.map((l, i) => line(`il_${i}`, l)), has_more: false } },
        ], has_more: false };
      }
      return undefined;
    })();
    return body === undefined ? { status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) } : { status: 200, text: async () => JSON.stringify(body) };
  };
  return { windows, fetch };
}
const PRORATED = [
  { price: 'price_a', quantity: 100, amount: 1000, from: '2027-03-01T00:00:00Z', to: '2027-03-10T00:00:00Z', proration: true },
  { price: 'price_b', quantity: 200, amount: 4000, from: '2027-03-10T00:00:00Z', to: '2027-04-01T00:00:00Z', proration: false },
];

async function runStripe(cfg: string, f: ReturnType<typeof stripeFake>, now: string) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date(now), env: { STRIPE_SECRET_KEY: 'sk_test_fake' }, fetch: f.fetch };
  const code = await main(['assure', '-c', cfg, '--json'], io);
  return { code, err, report: code < 2 ? JSON.parse(out) as AssuranceReport : null };
}

describe('priceChanges with Stripe', () => {
  it('reads the meter per part, counts the proration line as usage at the old price, and finds the usage that arrived after the change', async () => {
    const f = stripeFake(PRORATED);
    const r = await runStripe(stripeSetup(), f, '2027-04-01T01:30:00Z');
    expect(r.code).toBe(0);
    expect(f.windows).toEqual(['2027-03-01T00:00:00.000Z', '2027-03-10T00:00:00.000Z']);
    const rows = r.report!.customers.map((c) => [c.dimension?.value, c.ledgerUsage, c.billedUsage, c.invoicedUsage]);
    expect(rows).toEqual([['2027-03-01T00:00:00Z', '140', '140', '100'], ['2027-03-10T00:00:00Z', '200', '200', '200']]);
    expect(r.report!.discrepancies).toEqual([expect.objectContaining({
      confidence: 'potential', notKnown: ['pricing'], category: 'invoice_quantity', customer: 'cus_late', impact: expect.objectContaining({ amountMinor: 400 }),
      dimension: { key: 'price from', value: '2027-03-01T00:00:00Z' },
      recovery: expect.objectContaining({ action: 'invoice_item', text: expect.stringContaining('Stripe billed the usage before the price change when the change was made (2027-03-10 00:00 UTC)') }),
    })]);
    expect(r.report!.compared.join(' ')).toContain('each part before a price change against what Stripe billed when the change was made');
    expect(r.report!.warnings.join(' ')).not.toMatch(/several plans|proration/);
  });

  it('proration_behavior "none": the part before the change is not billed at all, which a customer who started that day looks like too: potential', async () => {
    const r = await runStripe(stripeSetup(), stripeFake([PRORATED[1]!]), '2027-04-01T01:30:00Z');
    const before = r.report!.discrepancies.filter((d) => d.dimension?.value === '2027-03-01T00:00:00Z');
    expect(before.map((d) => [d.confidence, d.impact.amountMinor, d.recovery?.action])).toEqual([['potential', 1400, 'invoice_item']]);
    expect(before[0]!.evidence.find((e) => e.ref === 'subscribed')!.detail).toContain('whether they were billed for that time is not known (they were billed for 2027-03-10T00:00:00Z to 2027-04-01T00:00:00Z)');
  });

  it('before the change, usage for the part before it can be sent until the change, not the period end', async () => {
    // A run on 9 March: the 8 March event is in the ledger but Stripe has not counted it.
    const f = stripeFake([]);
    const r = await runStripe(stripeSetup(), { ...f, fetch: async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/v1/invoices') return { status: 200, text: async () => JSON.stringify({ data: [], has_more: false }) };
      if (u.pathname.endsWith('/event_summaries')) return { status: 200, text: async () => JSON.stringify({ data: [{ id: 's', aggregated_value: Number(u.searchParams.get('start_time')) < unix('2027-03-10T00:00:00Z') ? 100 : 0 }], has_more: false }) };
      return f.fetch(url);
    } }, '2027-03-09T00:00:00Z');
    const before = r.report!.discrepancies.find((d) => d.dimension?.value === '2027-03-01T00:00:00Z' && d.recovery?.action === 'resend');
    expect(before?.recovery).toMatchObject({ deadline: '2027-03-10T00:00:00Z', text: expect.stringContaining('by 2027-03-10 00:00 UTC: Stripe bills the usage before a price change when the change is made') });
  });
});
