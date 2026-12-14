import { describe, expect, it } from 'vitest';
import {
  currencyOf, fetchMetronomeInvoices, fetchMetronomeUsage, fetchMetronomeUsageGrouped, MetronomeClient, MetronomeSafetyError, normalizeMetronomeInvoice, resolveMetronomeCustomers,
  type FetchLike, type MetronomeInvoice,
} from '../src/index.js';

export const TOKEN = 'mtr_tok_secret_value_for_tests_only_123';
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const METRIC = '33333333-3333-4333-8333-333333333333';
const PRODUCT = '44444444-4444-4444-8444-444444444444';
const OTHER_PRODUCT = '55555555-5555-4555-8555-555555555555';
const USD = { id: 'ct_usd', name: 'USD (cents)' };
const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };

type Call = { method: string; path: string; query: URLSearchParams; body?: unknown; auth?: string };
function fake(routes: (c: Call) => unknown) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, ...(init.body ? { body: JSON.parse(init.body) } : {}), auth: init.headers.Authorization };
    calls.push(call);
    const out = routes(call);
    return out === undefined ? { status: 404, text: async () => '{"message":"not found"}' } : { status: 200, text: async () => JSON.stringify(out) };
  };
  return { calls, client: new MetronomeClient(TOKEN, { fetch, allowLiveRead: true }) };
}

describe('MetronomeClient: read-only, explicit consent', () => {
  it('needs a token and --allow-live-read, since a sandbox token looks like a production one', () => {
    expect(() => new MetronomeClient(undefined, { allowLiveRead: true })).toThrow(/No Metronome token/);
    expect(() => new MetronomeClient(TOKEN)).toThrow(/treats every one as live.*--allow-live-read/);
  });

  it('sends GETs and the two usage queries, and refuses any other write before sending it', async () => {
    const { calls, client } = fake(() => ({ data: [], next_page: null }));
    await client.request('GET', '/v1/customers');
    await client.request('POST', '/v1/usage', { body: {} });
    await expect(client.request('POST', '/v1/ingest', { body: [] })).rejects.toThrow(MetronomeSafetyError);
    await expect(client.request('POST', '/v1/contracts/create', { body: {} })).rejects.toThrow(/only reads from Metronome/);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/customers', 'POST /v1/usage']);
    expect(calls[0]!.auth).toBe(`Bearer ${TOKEN}`);
  });

  it('never puts the token in an error', async () => {
    const fetch: FetchLike = async () => { throw new Error(`refused with ${TOKEN}`); };
    const err = await new MetronomeClient(TOKEN, { fetch, allowLiveRead: true }).request('GET', '/v1/customers').catch((e: Error) => e);
    expect((err as Error).message).not.toContain(TOKEN);
    expect((err as Error).message).toContain('[REDACTED]');
  });
});

describe('customers and usage', () => {
  it('maps ingest aliases to Metronome customer IDs', async () => {
    const { client } = fake((c) => {
      const alias = c.query.get('ingest_alias');
      if (alias === 'cus_a') return { data: [{ id: UUID_A }], next_page: null };
      if (alias === 'dup') return { data: [{ id: UUID_A }, { id: UUID_B }], next_page: null };
      return { data: [], next_page: null };
    });
    const r = await resolveMetronomeCustomers(client, ['cus_a', UUID_B, 'dup', 'ghost']);
    expect(r.map).toEqual({ cus_a: UUID_A, [UUID_B]: UUID_B });
    expect(r.warnings).toEqual([expect.stringMatching(/"dup" matches several/), expect.stringMatching(/"ghost" is not a Metronome customer/)]);
  });

  it('sums the metric per customer over every page, in decimals', async () => {
    const { calls, client } = fake((c) => {
      if (!c.query.get('next_page')) return { data: [{ customer_id: UUID_A, billable_metric_id: METRIC, value: 0.1 }, { customer_id: UUID_B, billable_metric_id: METRIC, value: null }], next_page: 'p2' };
      return { data: [{ customer_id: UUID_A, billable_metric_id: METRIC, value: 0.2 }], next_page: null };
    });
    const totals = await fetchMetronomeUsage(client, METRIC, { cus_a: UUID_A, cus_b: UUID_B }, JAN);
    expect(totals).toEqual({ cus_a: '0.3', cus_b: '0' });
    expect(calls[0]!.body).toEqual({ starting_on: '2026-01-01T00:00:00Z', ending_before: '2026-02-01T00:00:00Z', window_size: 'none', customer_ids: [UUID_A, UUID_B], billable_metrics: [{ id: METRIC }] });
  });

  it('grouped by a key: sums each value per customer over every page, zero for a value never counted, skipping nulls', async () => {
    const { calls, client } = fake((c) => {
      if (!c.query.get('next_page')) return { data: [
        { customer_id: UUID_A, billable_metric_id: METRIC, value: null, groups: { gpt: 0.1, claude: null } },
        { customer_id: UUID_B, billable_metric_id: METRIC, value: null, groups: { gpt: 5 } },
        { customer_id: UUID_A, billable_metric_id: 'another-metric', value: null, groups: { gpt: 1000 } }, // not ours
        { customer_id: 'stranger', billable_metric_id: METRIC, value: null, groups: { gpt: 1000 } }, // not asked for
      ], next_page: 'p2' };
      return { data: [{ customer_id: UUID_A, billable_metric_id: METRIC, value: null, groups: { gpt: 0.2, claude: 7 } }], next_page: null };
    });
    const totals = await fetchMetronomeUsageGrouped(client, METRIC, { cus_a: UUID_A, cus_b: UUID_B }, JAN, 'model', ['gpt', 'claude', 'llama']);
    expect(totals).toEqual({ gpt: { cus_a: '0.3', cus_b: '5' }, claude: { cus_a: '7', cus_b: '0' }, llama: { cus_a: '0', cus_b: '0' } });
    expect(calls[0]!.body).toEqual({ starting_on: JAN.start, ending_before: JAN.end, window_size: 'none', customer_ids: [UUID_A, UUID_B], billable_metrics: [{ id: METRIC, group_by: { key: 'model', values: ['gpt', 'claude', 'llama'] } }] });
    expect(calls[1]!.query.get('next_page')).toBe('p2');
  });

  it('grouped: asks for customers 100 at a time, and refuses more than 200 values before asking', async () => {
    const customers = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`c${i}`, `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`]));
    const { calls, client } = fake(() => ({ data: [], next_page: null }));
    const totals = await fetchMetronomeUsageGrouped(client, METRIC, customers, JAN, 'model', ['gpt']);
    expect(calls.map((c) => (c.body as { customer_ids: string[] }).customer_ids.length)).toEqual([100, 100, 50]);
    expect(Object.keys(totals.gpt!)).toHaveLength(250);
    const many = Array.from({ length: 201 }, (_, i) => `v${i}`);
    await expect(fetchMetronomeUsageGrouped(client, METRIC, customers, JAN, 'model', many)).rejects.toThrow(/at most 200 values/);
    expect(calls).toHaveLength(3);
  });

  it('requires a midnight-aligned period, as Metronome does', async () => {
    const { client } = fake(() => ({ data: [], next_page: null }));
    await expect(fetchMetronomeUsage(client, METRIC, {}, { start: '2026-01-01T06:00:00Z', end: JAN.end })).rejects.toThrow(/UTC midnight/);
  });
});

describe('invoices', () => {
  const inv = (over: Partial<MetronomeInvoice> = {}): MetronomeInvoice => ({
    id: 'inv_1', customer_id: UUID_A, status: 'FINALIZED', type: 'USAGE', total: 1450, credit_type: USD,
    start_timestamp: JAN.start, end_timestamp: JAN.end,
    line_items: [
      // Tiered usage comes as one line per tier.
      { name: 'API calls tier 1', type: 'usage', product_id: PRODUCT, product_type: 'UsageProductListItem', quantity: 1000, total: 1000, starting_at: JAN.start, ending_before: JAN.end, credit_type: USD },
      { name: 'API calls tier 2', type: 'usage', product_id: PRODUCT, product_type: 'UsageProductListItem', quantity: 500, total: 250, starting_at: JAN.start, ending_before: JAN.end, credit_type: USD },
      { name: 'Storage', type: 'usage', product_id: OTHER_PRODUCT, product_type: 'UsageProductListItem', quantity: 3, total: 300, credit_type: USD },
      { name: 'Prepaid credit', type: 'applied_commit_or_credit', total: -100, credit_type: USD },
    ],
    ...over,
  });
  const links = [{ plan: 'api', product: PRODUCT }];

  it('reads fiat credit types in cents and keeps only the linked product as usage', () => {
    expect(currencyOf(USD)).toBe('usd');
    expect(currencyOf({ name: 'Compute credits' })).toBeNull();
    const n = normalizeMetronomeInvoice(inv(), 'cus_a', links);
    expect(n.plans).toEqual(['api']);
    expect(n.invoice!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([
      ['usage', '1000', 1000], ['usage', '500', 250], ['other', undefined, 300], ['credit', undefined, -100],
    ]);
    expect(n.invoice).toMatchObject({ customer: 'cus_a', currency: 'usd', totalMinor: 1450 });
  });

  it('does not compare custom credit types, fractional cents or prorations', () => {
    expect(normalizeMetronomeInvoice(inv({ credit_type: { id: 'c', name: 'Compute credits' } }), 'cus_a', links).invoice).toBeNull();
    expect(normalizeMetronomeInvoice(inv({ total: 1450.5 }), 'cus_a', links).warnings[0]).toMatch(/not whole cents/);
    const pro = normalizeMetronomeInvoice(inv({ line_items: [{ name: 'p', type: 'usage', product_id: PRODUCT, quantity: 1, total: 1, is_prorated: true }] }), 'cus_a', links);
    expect(pro.invoice!.lines[0]!.kind).toBe('other');
    expect(pro.warnings[0]).toMatch(/prorated/);
  });

  it('reads every page, skips void invoices and derives the plan', async () => {
    const { calls, client } = fake((c) => {
      if (c.path !== `/v1/customers/${UUID_A}/invoices`) return undefined;
      return c.query.get('next_page') ? { data: [inv({ id: 'inv_void', status: 'VOID' })], next_page: null } : { data: [inv()], next_page: 'p2' };
    });
    const r = await fetchMetronomeInvoices(client, { cus_a: UUID_A }, JAN, links);
    expect(r.invoices.map((i) => i.id)).toEqual(['inv_1']);
    expect(r.customerPlans).toEqual({ cus_a: 'api' });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect(calls[0]!.query.get('starting_on')).toBe(JAN.start);
  });
});

describe('the Metronome address (baseUrl, METRONOME_API_URL)', () => {
  it('takes https, or plain http to this machine only', () => {
    expect(() => new MetronomeClient('tok', { allowLiveRead: true, baseUrl: 'http://metronome.example.com' })).toThrow(MetronomeSafetyError);
    expect(() => new MetronomeClient('tok', { allowLiveRead: true, baseUrl: 'http://metronome.example.com' })).toThrow(/must use https/);
    expect(() => new MetronomeClient('tok', { allowLiveRead: true, baseUrl: 'http://127.0.0.1:9000/' })).not.toThrow();
    expect(() => new MetronomeClient('tok', { allowLiveRead: true, baseUrl: 'https://metronome-proxy.example.com' })).not.toThrow();
  });
});
