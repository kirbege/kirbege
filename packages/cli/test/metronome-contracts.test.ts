/**
 * Metronome contracts in `assure`: an override changes the customer's price, one Kirbege cannot model makes it
 * unknown (never a confirmed loss), and prepaid commits are checked against the invoice's applied-commit lines.
 * Shapes from Metronome's API reference (POST /v2/contracts/list with include_ledgers).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const CUST = '6410b767-5e62-43ff-b8aa-e5d2ca386f0e';
const METRIC = 'b79dbd80-8e12-44cb-a9bd-88337c523090';
const PRODUCT = '0ddfb2f4-9c7d-403b-9051-3361ebe6bcf3';
const USD = { id: '2714e483-4ff1-48e4-9e25-ac732e8f24f2', name: 'USD (cents)' };
const NOV = { start: '2026-11-01T00:00:00+00:00', end: '2026-12-01T00:00:00+00:00' };

type Line = { name: string; type: string; product_id?: string; quantity?: number; total: number; credit_type: typeof USD; applied_commit_or_credit?: { id: string; type: string }; commit_type?: string };
const usageLine = (qty: number, cents: number): Line => ({ name: 'API requests', type: 'usage', product_id: PRODUCT, quantity: qty, total: qty * cents, credit_type: USD });
const commitLine = (cents: number): Line => ({ name: 'Prepaid commit', type: 'applied_commit_or_credit', total: -cents, credit_type: USD });

function sandbox(lines: Line[], contracts: unknown[] | null, productTags?: string[]) {
  const calls: { method: string; path: string; body?: string }[] = [];
  const fetch = async (url: string, init: { method: string; body?: string }) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, ...(init.body ? { body: init.body } : {}) });
    const body = (() => {
      if (u.pathname === '/v1/customers') return { data: u.searchParams.get('ingest_alias') === 'mt-acme' ? [{ id: CUST }] : [], next_page: null };
      if (u.pathname === '/v1/usage') return { data: [{ customer_id: CUST, billable_metric_id: METRIC, value: 1000 }], next_page: null };
      if (u.pathname === `/v1/customers/${CUST}/invoices`) {
        return { data: [{ id: 'inv-nov', customer_id: CUST, status: 'FINALIZED', type: 'USAGE', total: lines.reduce((s, l) => s + l.total, 0), credit_type: USD, start_timestamp: NOV.start, end_timestamp: NOV.end, line_items: lines }], next_page: null };
      }
      if (u.pathname === '/v2/contracts/list' && contracts) return { data: contracts, next_page: null };
      if (u.pathname === '/v1/contract-pricing/products/get' && productTags) return { data: { id: PRODUCT, type: 'USAGE', current: { name: 'API requests', tags: productTags } } };
      return undefined;
    })();
    return body === undefined ? { status: 404, text: async () => '{"message":"not found"}' } : { status: 200, text: async () => JSON.stringify(body) };
  };
  return { calls, fetch };
}

const contract = (extra: Record<string, unknown>) => ({ id: 'con-1', starting_at: '2026-01-01T00:00:00Z', ending_before: null, overrides: [], commits: [], credits: [], ...extra });

type Report = { discrepancies: { confidence: string; cause: string; title: string; impact: { amountMinor: number | null } }[]; notChecked: string[]; compared: string[]; warnings: string[] };

async function run(lines: Line[], contracts: unknown[] | null, productTags?: string[], custom: { config?: string; ledger?: string; files?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-metronome-contracts-'));
  writeFileSync(join(dir, 'ledger.csv'), custom.ledger ?? 'id,customer,quantity,timestamp\ne1,mt-acme,1000,2026-11-10T12:00:00Z\n');
  for (const [name, text] of Object.entries(custom.files ?? {})) writeFileSync(join(dir, name), text);
  writeFileSync(join(dir, 'kirbege.yml'), custom.config ?? `version: 1
meter: { eventName: api_requests, profile: metronome }
plans:
  growth:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.10" }
    metronome: { billableMetric: ${METRIC}, product: ${PRODUCT} }
assure: { ledger: ledger.csv, period: 2026-11, usage: metronome, invoices: metronome, failOn: never }
`);
  const { calls, fetch } = sandbox(lines, contracts, productTags);
  let out = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: () => {}, color: false, now: () => new Date('2026-12-03T04:00:00Z'), env: { METRONOME_API_TOKEN: 'tok_test_only' }, metronomeFetch: fetch };
  const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--allow-live-read', '--json'], io);
  return { code, calls, report: JSON.parse(out) as Report };
}

describe('Metronome contract overrides', () => {
  it('reads contracts with the one approved read-only POST, with their ledgers', async () => {
    const { calls } = await run([usageLine(1000, 10)], [contract({})]);
    const read = calls.find((c) => c.path === '/v2/contracts/list')!;
    expect(read.method).toBe('POST');
    expect(JSON.parse(read.body!)).toEqual({ customer_id: CUST, include_ledgers: true });
    expect(calls.filter((c) => c.method !== 'GET').map((c) => c.path).every((p) => p === '/v1/usage' || p === '/v2/contracts/list')).toBe(true);
  });

  it('contracts read, and none changes the price: a price that is not the plan\'s is confirmed', async () => {
    const { report } = await run([usageLine(1000, 8)], [contract({})]);
    expect(report.discrepancies.find((d) => d.cause === 'usage_price')).toMatchObject({ confidence: 'confirmed', impact: { amountMinor: 2000 } });
  });

  it('contracts that could not be read: the same difference, either way, is only to investigate', async () => {
    // One may hold an override: 0.08 and 0.12 a unit can each be what the customer agreed to pay.
    for (const [cents, minor] of [[8, 2000], [12, -2000]] as const) {
      const { report } = await run([usageLine(1000, cents)], null);
      const d = report.discrepancies.find((x) => x.cause === 'usage_price')!;
      expect([d.confidence, d.impact.amountMinor]).toEqual(['investigate', minor]);
      expect(d.title).toContain('(to investigate: their Metronome contracts could not be read, and one may override the price)');
      expect(report.warnings.join('\n')).toMatch(/Metronome contracts could not be read for 1 customer \(mt-acme: .*nothing priced with the plan is confirmed for them/);
    }
  });

  // A free allowance of 1,000 units, then 0.10 a unit.
  const ALLOWANCE = `version: 1
meter: { eventName: api_requests, profile: metronome }
plans:
  growth:
    currency: usd
    includedUnits: 1000
    usage: { type: per_unit, unitPrice: "0.10" }
    metronome: { billableMetric: ${METRIC}, product: ${PRODUCT} }
assure: { ledger: ledger.csv, period: 2026-11, invoices: metronome, failOn: never }
`;
  const LEDGER_1500 = 'id,customer,quantity,timestamp\ne1,mt-acme,1500,2026-11-10T12:00:00Z\n';
  it('an overwrite replaces the whole rate: the plan\'s free allowance does not apply to it', async () => {
    // 1,500 × 0.08 = 120.00. With the plan's allowance it would read as (1,500 − 1,000) × 0.08 = 40.00 and 80.00 too much.
    const overwrite = { id: 'ov-1', created_at: '2026-01-02T00:00:00Z', starting_at: '2026-01-01T00:00:00Z', ending_before: null, product: { id: PRODUCT }, type: 'OVERWRITE', overwrite_rate: { rate_type: 'FLAT', price: 8, credit_type: USD } };
    const { report } = await run([usageLine(1500, 8)], [contract({ overrides: [overwrite] })], undefined, { config: ALLOWANCE, ledger: LEDGER_1500 });
    expect(report.discrepancies).toEqual([]);
    // A multiplier scales the rate the plan describes, allowance and all: 500 × 0.05 = 25.00.
    const half = { id: 'ov-2', created_at: '2026-01-02T00:00:00Z', starting_at: '2026-01-01T00:00:00Z', product: { id: PRODUCT }, type: 'MULTIPLIER', multiplier: 0.5 };
    const scaled = await run([{ ...usageLine(1500, 5), total: 2500 }], [contract({ overrides: [half] })], undefined, { config: ALLOWANCE, ledger: LEDGER_1500 });
    expect(scaled.report.discrepancies).toEqual([]);
  });
  it('a tiered override on a price with a free allowance or a cap is not modelled: to investigate', async () => {
    const tiered = { id: 'ov-3', created_at: '2026-01-02T00:00:00Z', starting_at: '2026-01-01T00:00:00Z', product: { id: PRODUCT }, type: 'TIERED', priority: 1, override_tiers: [{ size: 400, multiplier: 1 }, { multiplier: 0.5 }] };
    for (const [limit, words] of [['includedUnits: 1000', 'a free allowance'], ['maxBillableUnits: 1100', 'a cap on billable units']]) {
      const { report } = await run([usageLine(1500, 8)], [contract({ overrides: [tiered] })], undefined, { config: ALLOWANCE.replace('includedUnits: 1000', limit!), ledger: LEDGER_1500 });
      expect(report.discrepancies.map((d) => [d.confidence, d.cause])).toEqual([['investigate', 'usage_price']]);
      expect(report.discrepancies[0]!.title).toContain(`a tiered override on a list price with ${words}`);
    }
  });

  it('only this plan\'s usage in a custom pricing unit makes its price unknown, not another product\'s line', async () => {
    const CREDITS = { id: '5f0a1c1e-7f4e-4a57-9d0b-3f1f0a6f8f11', name: 'Compute credits' };
    const other: Line = { name: 'GPU hours', type: 'usage', product_id: '9d3f3a55-2a0b-4c5e-8a43-0c1b7f1f6a10', quantity: 3, total: 120, credit_type: CREDITS };
    const beside = await run([usageLine(1000, 8), other], [contract({})]);
    expect(beside.report.discrepancies.find((d) => d.cause === 'usage_price')).toMatchObject({ confidence: 'potential', notKnown: ['invoiced'], impact: { amountMinor: 2000 } }); // the other line names no plan: part of the price may be on it
    expect(beside.report.discrepancies.some((d) => d.title.includes('custom pricing unit'))).toBe(false);
    // The plan's own usage in the unit: the quantity is compared, and nothing is priced with the plan.
    const own = await run([{ ...usageLine(900, 8), credit_type: CREDITS }], [contract({})]);
    expect(own.report.discrepancies).toMatchObject([{ cause: 'invoice_quantity', impact: { amountMinor: null } }]);
    expect(own.report.notChecked.join('\n')).toContain('mt-acme: the usage is charged in "Compute credits", a custom pricing unit, not in money');
  });

  it('an overwrite override covering the period is the customer\'s price: nothing to report', async () => {
    const overwrite = { id: 'ov-1', created_at: '2026-01-02T00:00:00Z', starting_at: '2026-01-01T00:00:00Z', ending_before: null, product: { id: PRODUCT }, type: 'OVERWRITE', overwrite_rate: { rate_type: 'FLAT', price: 8, credit_type: USD } };
    const { report } = await run([usageLine(1000, 8)], [contract({ overrides: [overwrite] })]);
    expect(report.discrepancies).toEqual([]);
    expect(report.compared.join('\n')).toMatch(/1 priced with a contract override/);
  });

  it('reads an override as Metronome returns it: its product repeated in override_specifiers (sandbox, 2026-12-09)', async () => {
    const o = { id: 'ov-s', created_at: '2026-01-02T00:00:00Z', product: { id: PRODUCT, name: 'API requests' }, applicable_product_tags: [], override_specifiers: [{ product_id: PRODUCT }], starting_at: '2026-01-01T00:00:00+00:00', type: 'MULTIPLIER', is_commit_specific: false, multiplier: 0.5 };
    const { report } = await run([usageLine(1000, 5)], [contract({ overrides: [o] })]);
    expect(report.discrepancies).toEqual([]);
  });

  it('several multiplier overrides: the lowest, when the contract says LOWEST_MULTIPLIER', async () => {
    const m = (id: string, multiplier: number) => ({ id, starting_at: '2026-01-01T00:00:00Z', product: { id: PRODUCT }, type: 'MULTIPLIER', multiplier });
    const { report } = await run([usageLine(1000, 7)], [contract({ multiplier_override_prioritization: 'LOWEST_MULTIPLIER', overrides: [m('ov-a', 0.9), m('ov-b', 0.7)] })]);
    expect(report.discrepancies).toEqual([]);
  });

  it('an override targeted by product tags makes the price unknown: to investigate, never confirmed', async () => {
    const tagged = { id: 'ov-t', starting_at: '2026-01-01T00:00:00Z', applicable_product_tags: ['api'], type: 'MULTIPLIER', multiplier: 0.8 };
    const { report } = await run([usageLine(1000, 8)], [contract({ overrides: [tagged] })]);
    const d = report.discrepancies.find((x) => x.cause === 'usage_price')!;
    expect(d.confidence).toBe('investigate');
    expect(d.title).toMatch(/targeted by product tags, and the product's tags were not read/);
    expect(report.notChecked.join('\n')).toMatch(/Prices for 1 customer/);
  });

  // Tag matching as measured in a sandbox (2026-12-09): Metronome mirrors applicable_product_tags into one specifier per
  // tag (any tag matches); within one specifier every tag must be on the product.
  const tagOverride = (extra: Record<string, unknown>) => ({ id: 'ov-tag', created_at: '2026-01-02T00:00:00Z', starting_at: '2026-01-01T00:00:00+00:00', type: 'MULTIPLIER', multiplier: 0.5, is_commit_specific: false, ...extra });

  it('applies an override targeted by any of its tags when the product has one', async () => {
    const o = tagOverride({ applicable_product_tags: ['ai', 'other'], override_specifiers: [{ product_tags: ['ai'] }, { product_tags: ['other'] }] });
    const { report, calls } = await run([usageLine(1000, 5)], [contract({ overrides: [o] })], ['ai']);
    expect(report.discrepancies).toEqual([]);
    expect(calls.some((c) => c.path === '/v1/contract-pricing/products/get')).toBe(true);
  });

  it('does not apply a specifier whose tags are not all on the product', async () => {
    const o = tagOverride({ override_specifiers: [{ product_tags: ['ai', 'other'] }] });
    const { report } = await run([usageLine(1000, 10)], [contract({ overrides: [o] })], ['ai']);
    expect(report.discrepancies).toEqual([]);
    expect(report.compared.join('\n')).toMatch(/0 priced with a contract override/);
  });

  it('reads the product\'s tags only when an override targets tags', async () => {
    const { calls } = await run([usageLine(1000, 10)], [contract({})], ['ai']);
    expect(calls.some((c) => c.path === '/v1/contract-pricing/products/get')).toBe(false);
  });

  it('prices a tiered override as graduated tiers on the list price (400 × 10¢ + 600 × 5¢)', async () => {
    const o = { id: 'ov-tier', starting_at: '2026-01-01T00:00:00+00:00', product: { id: PRODUCT }, override_specifiers: [{ product_id: PRODUCT }], type: 'TIERED', priority: 1, override_tiers: [{ size: 400, multiplier: 1 }, { multiplier: 0.5 }] };
    const tierLines: Line[] = [{ ...usageLine(400, 10), name: 'API requests - Tier 1' }, { ...usageLine(600, 5), name: 'API requests - Tier 2' }];
    const { report } = await run(tierLines, [contract({ overrides: [o] })]);
    expect(report.discrepancies).toEqual([]);
  });

  it('two multiplier overrides without priorities: which applies is not returned by the API, so the price is unknown', async () => {
    const m = (id: string, multiplier: number) => ({ id, starting_at: '2026-01-01T00:00:00Z', product: { id: PRODUCT }, type: 'MULTIPLIER', multiplier });
    const { report } = await run([usageLine(1000, 7)], [contract({ overrides: [m('ov-a', 0.9), m('ov-b', 0.7)] })]);
    expect(report.discrepancies.find((d) => d.cause === 'usage_price')!.confidence).toBe('investigate');
  });

  it('an override that starts inside the period makes the price unknown', async () => {
    const late = { id: 'ov-m', starting_at: '2026-11-15T00:00:00Z', product: { id: PRODUCT }, type: 'MULTIPLIER', multiplier: 0.5 };
    const { report } = await run([usageLine(1000, 8)], [contract({ overrides: [late] })]);
    expect(report.discrepancies.find((x) => x.cause === 'usage_price')!.confidence).toBe('investigate');
  });
});

describe('Metronome contracts: what the plan does not say', () => {
  // A plan with no metronome.product: every usage line is read as this meter's, and an override names a product the
  // plan cannot be matched against. It used to be read as "not this product", so the customer was priced at list.
  it('an override on a product, when the plan names none, leaves the price unknown: never a confirmed loss', async () => {
    const config = `version: 1
meter: { eventName: api_requests, profile: metronome }
plans:
  growth:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.10" }
    metronome: { billableMetric: ${METRIC} }
assure: { ledger: ledger.csv, period: 2026-11, usage: metronome, invoices: metronome, failOn: never }
`;
    const o = { id: 'ov-m', created_at: '2026-01-02T00:00:00Z', product: { id: PRODUCT }, override_specifiers: [{ product_id: PRODUCT }], starting_at: '2026-01-01T00:00:00Z', ending_before: null, type: 'MULTIPLIER', multiplier: 0.8 };
    const { report } = await run([usageLine(1000, 8)], [contract({ overrides: [o] })], undefined, { config });
    expect(report.discrepancies.filter((d) => d.confidence === 'confirmed')).toEqual([]);
    expect(report.discrepancies.find((d) => d.cause === 'usage_price')).toMatchObject({ confidence: 'investigate' });
    expect(report.notChecked.join('\n')).toMatch(/override ov-m, and the plan has no metronome\.product to match it against/);
  });

  // The plan Metronome bills a customer on is found from their invoices, under the ID Metronome was asked about.
  // With a customer map that is not your ID, and the customer used to be priced with the default plan.
  it('with a customer map, the plan read from a customer\'s invoices is theirs under your ID', async () => {
    const OTHER = '11111111-2222-4333-8444-555555555555';
    const config = `version: 1
meter: { eventName: api_requests, profile: metronome }
plans:
  growth:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.10" }
    metronome: { billableMetric: ${METRIC}, product: ${OTHER} }
  enterprise:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.08" }
    metronome: { billableMetric: ${METRIC}, product: ${PRODUCT} }
assure: { ledger: ledger.csv, period: 2026-11, plan: growth, usage: metronome, invoices: metronome, customers: { file: map.csv }, failOn: never }
`;
    const { report, code } = await run([usageLine(1000, 8)], [], undefined, {
      config, ledger: 'id,customer,quantity,timestamp\ne1,acme,1000,2026-11-10T12:00:00Z\n', files: { 'map.csv': 'account_id,metronome_customer_id\nacme,mt-acme\n' },
    });
    expect(code).toBe(0);
    expect(report.discrepancies).toEqual([]);
  });
});

describe('Metronome prepaid commits', () => {
  // 50.00 granted for a year from October; 10.00 drawn by October's invoice, dated 1 November (Metronome dates a
  // draw-down at the end of its invoice's period), so 40.00 is left for November's. November's own draw-down is not counted.
  const commit = {
    id: 'cm-1', type: 'PREPAID', name: 'Annual prepay',
    access_schedule: { access_type: 'SPEND', credit_type: USD, schedule_items: [{ id: 'seg-1', amount: 5000, starting_at: '2026-10-01T00:00:00Z', ending_before: '2027-10-01T00:00:00Z' }] },
    applicable_product_ids: [PRODUCT],
    ledger: [
      { type: 'PREPAID_COMMIT_SEGMENT_START', timestamp: '2026-10-01T00:00:00Z', amount: 5000, segment_id: 'seg-1' },
      { type: 'PREPAID_COMMIT_AUTOMATED_INVOICE_DEDUCTION', timestamp: '2026-11-01T00:00:00+00:00', amount: -1000, segment_id: 'seg-1', invoice_id: 'inv-oct' },
      { type: 'PREPAID_COMMIT_AUTOMATED_INVOICE_DEDUCTION', timestamp: '2026-12-01T00:00:00+00:00', amount: -4000, segment_id: 'seg-1', invoice_id: 'inv-nov' },
    ],
  };

  it('an invoice that draws the whole balance is right', async () => {
    const { report } = await run([usageLine(1000, 10), commitLine(4000)], [contract({ commits: [commit] })]);
    expect(report.discrepancies).toEqual([]);
    expect(report.compared.join('\n')).toMatch(/1 with prepaid commits and credits checked/);
  });

  it('an invoice that draws less than the balance covers is a potential finding', async () => {
    const { report } = await run([usageLine(1000, 10), commitLine(2000)], [contract({ commits: [commit] })]);
    expect(report.discrepancies).toHaveLength(1);
    expect(report.discrepancies[0]).toMatchObject({ cause: 'credit_not_applied', confidence: 'potential' });
  });

  it('an entry before the period that Kirbege does not model leaves the commit unchecked', async () => {
    const manual = { ...commit, ledger: [...commit.ledger, { type: 'PREPAID_COMMIT_MANUAL', timestamp: '2026-10-20T00:00:00Z', amount: 500, segment_id: 'seg-1' }] };
    const { report } = await run([usageLine(1000, 10), commitLine(2000)], [contract({ commits: [manual] })]);
    expect(report.discrepancies).toEqual([]);
    expect(report.notChecked.join('\n')).toMatch(/PREPAID_COMMIT_MANUAL/);
  });

  it('a postpaid commit alongside does not stop the prepaid check (prepaid draws first, Metronome documents)', async () => {
    const { report } = await run([usageLine(1000, 10), commitLine(2000)], [contract({ commits: [commit, { ...commit, id: 'cm-2', type: 'POSTPAID' }] })]);
    expect(report.discrepancies.map((d) => d.cause)).toEqual(['credit_not_applied']);
  });
});

describe('Metronome postpaid commitments (minimum spend)', () => {
  // As measured in a sandbox (2026-12-09): a 150.00 commitment for November, 100.00 used. The usage invoice bills
  // 100.00 and carries an "applied" line (−100.00) that is not in its total; the true-up (50.00) is a separate
  // SCHEDULED invoice dated 1 December, recorded in the ledger as POSTPAID_COMMIT_TRUEUP.
  const applied: Line = { name: 'Commitment applied', type: 'applied_commit_or_credit', product_id: PRODUCT, total: -10000, credit_type: USD, applied_commit_or_credit: { id: 'pc-1', type: 'POSTPAID' }, commit_type: 'PostpaidCommit' };
  const postpaid = (trueUp: number | null) => ({
    id: 'pc-1', type: 'POSTPAID', name: 'Annual minimum', applicable_product_ids: [PRODUCT],
    access_schedule: { access_type: 'SPEND', credit_type: USD, schedule_items: [{ id: 'seg-p', amount: 15000, starting_at: '2026-11-01T00:00:00+00:00', ending_before: '2026-12-01T00:00:00+00:00' }] },
    ledger: [
      { type: 'POSTPAID_COMMIT_INITIAL_BALANCE', timestamp: '2026-11-01T00:00:00+00:00', amount: 15000, segment_id: 'seg-p' },
      { type: 'POSTPAID_COMMIT_AUTOMATED_INVOICE_DEDUCTION', timestamp: '2026-12-01T00:00:00+00:00', amount: -10000, segment_id: 'seg-p', invoice_id: 'inv-nov' },
      ...(trueUp === null ? [] : [{ type: 'POSTPAID_COMMIT_TRUEUP', timestamp: '2026-12-01T00:00:00+00:00', amount: -trueUp, segment_id: 'seg-p', invoice_id: 'inv-trueup' }]),
    ],
  });

  it('a true-up of the commitment less what was used is right', async () => {
    const { report } = await run([usageLine(1000, 10), applied], [contract({ commits: [postpaid(5000)] })]);
    expect(report.discrepancies).toEqual([]);
    expect(report.compared.join('\n')).toMatch(/1 with a postpaid commitment ending in the period/);
  });

  it('no true-up for an unused commitment is a potential finding of the shortfall', async () => {
    const { report } = await run([usageLine(1000, 10), applied], [contract({ commits: [postpaid(null)] })]);
    expect(report.discrepancies).toHaveLength(1);
    expect(report.discrepancies[0]).toMatchObject({ cause: 'commitment_shortfall', confidence: 'potential', impact: { amountMinor: 5000 } });
  });

  it('a true-up of the wrong amount is a finding of the difference', async () => {
    const { report } = await run([usageLine(1000, 10), applied], [contract({ commits: [postpaid(2000)] })]);
    expect(report.discrepancies[0]).toMatchObject({ cause: 'commitment_shortfall', impact: { amountMinor: 3000 } });
  });

  it('the commitment\'s applied line is not read as a credit (it is not in the invoice total)', async () => {
    const { report } = await run([usageLine(1000, 10), applied], [contract({ commits: [postpaid(5000)] })]);
    expect(report.discrepancies.some((d) => d.cause.startsWith('credit'))).toBe(false);
    expect(report.warnings.join('\n')).not.toMatch(/add up/);
  });
});
