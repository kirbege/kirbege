import { describe, expect, it } from 'vitest';
import { reconcileRevenue } from '../../core/test/known.js';
import {
  currencyOf, fetchMetronomeInvoices, fetchMetronomeUsage, fetchMetronomeUsageGrouped, MetronomeClient, normalizeMetronomeInvoice, READ_ONLY_POSTS, resolveMetronomeCustomers,
  type FetchLike, type MetronomeInvoice,
} from '../src/index.js';
import { ProviderSafetyError, ReadOnlyClient } from '../../providers/src/index.js';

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

  it('sends GETs and the listed read-only queries, and refuses any other POST before sending it', async () => {
    const { calls, client } = fake(() => ({ data: [], next_page: null }));
    await client.get('/v1/customers');
    await client.postQuery('/v1/usage', {});
    await expect(client.postQuery('/v1/ingest', [])).rejects.toThrow(ProviderSafetyError);
    await expect(client.postQuery('/v1/contracts/create', {})).rejects.toThrow(/Refusing POST \/v1\/contracts\/create: Kirbege only reads from Metronome/);
    // A listed route is matched whole: nothing can be appended to reach another one, with or without a query string.
    for (const path of ['/v1/usage/../ingest', '/v1/usage/', '/v1/usage/x', '/v1/ingest?x=/v1/usage', '//v1/usage', ' /v1/usage']) {
      await expect(client.postQuery(path, {})).rejects.toThrow(ProviderSafetyError);
    }
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/customers', 'POST /v1/usage']);
    expect(calls[0]!.auth).toBe(`Bearer ${TOKEN}`);
  });

  it('is the shared read-only client with nothing but GET and that one checked POST', async () => {
    const { client } = fake(() => ({}));
    expect(client).toBeInstanceOf(ReadOnlyClient);
    expect(client.mode).toBe('live');
    const own = (o: object) => Object.getOwnPropertyNames(o).filter((n) => n !== 'constructor');
    expect(own(MetronomeClient.prototype)).toEqual([]);
    expect(own(ReadOnlyClient.prototype).sort()).toEqual(['get', 'postQuery', 'redact']);
    // The consent cannot be skipped by an option the Metronome client does not take.
    expect(() => new MetronomeClient(TOKEN, { testData: true } as never)).toThrow(/treats every one as live.*only sends read requests to Metronome/);
    // The list a client was built with is a copy: adding a route later changes nothing for it.
    READ_ONLY_POSTS.add('/v1/ingest');
    try {
      await expect(client.postQuery('/v1/ingest', [])).rejects.toThrow(ProviderSafetyError);
    } finally {
      READ_ONLY_POSTS.delete('/v1/ingest');
    }
  });

  it('never puts the token in an error', async () => {
    const fetch: FetchLike = async () => { throw new Error(`refused with ${TOKEN}`); };
    const err = await new MetronomeClient(TOKEN, { fetch, allowLiveRead: true }).get('/v1/customers').catch((e: Error) => e);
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
    expect(r.unresolved).toEqual({ dup: 'their ingest alias matches several Metronome customers', ghost: 'no Metronome customer was found for this ID' });
  });

  it('two of your IDs on one Metronome customer: neither is mapped, since its total is neither\'s', async () => {
    const { client } = fake((c) => ({ data: ['acme', 'acme-legacy', UUID_A].includes(c.query.get('ingest_alias')!) ? [{ id: UUID_A }] : [], next_page: null }));
    const r = await resolveMetronomeCustomers(client, ['acme', 'acme-legacy', UUID_B]);
    expect(r.map).toEqual({ [UUID_B]: UUID_B });
    expect(r.unresolved).toEqual({ acme: 'acme-legacy is the same Metronome customer, which is counted and invoiced as one', 'acme-legacy': 'acme is the same Metronome customer, which is counted and invoiced as one' });
    expect(r.warnings).toEqual([`acme, acme-legacy are one Metronome customer (${UUID_A}): Metronome counts and invoices their usage together, so none of them is compared. Record their usage under one ID, or export it under one.`]);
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
    // Metronome answers with a row for each customer asked about, null when they used nothing.
    const { calls, client } = fake((c) => ({ data: (c.body as { customer_ids: string[] }).customer_ids.map((customer_id) => ({ customer_id, billable_metric_id: METRIC, value: null, groups: { gpt: null } })), next_page: null }));
    const totals = await fetchMetronomeUsageGrouped(client, METRIC, customers, JAN, 'model', ['gpt']);
    expect(calls.map((c) => (c.body as { customer_ids: string[] }).customer_ids.length)).toEqual([100, 100, 50]);
    expect(Object.keys(totals.gpt!)).toHaveLength(250);
    expect(new Set(Object.values(totals.gpt!))).toEqual(new Set(['0']));
    const many = Array.from({ length: 201 }, (_, i) => `v${i}`);
    await expect(fetchMetronomeUsageGrouped(client, METRIC, customers, JAN, 'model', many)).rejects.toThrow(/At most 200 values/);
    expect(calls).toHaveLength(3);
  });

  it('grouped: asks for values 20 at a time, as Metronome requires, and adds the answers up', async () => {
    // Measured in the sandbox, 2026-12-20: 21 values in one query get a 400 "Please supply between 1 and 20
    // group_by.values". The reader asked for up to 200 at once, so a run split by more than 20 values failed.
    const values = Array.from({ length: 45 }, (_, i) => `m${i}`);
    const { calls, client } = fake((c) => {
      const asked = (c.body as { billable_metrics: { group_by: { values: string[] } }[] }).billable_metrics[0]!.group_by.values;
      if (asked.length < 1 || asked.length > 20) throw new Error('Bad user input: Please supply between 1 and 20 group_by.values');
      // Customer A used each value by its number; B has a row and used none of them; a value not asked for is in no answer.
      const page = c.query.get('next_page');
      if (!page && asked.includes('m0')) return { data: [{ customer_id: UUID_A, billable_metric_id: METRIC, value: null, groups: { m0: 0.5 } }], next_page: 'more' };
      return { data: [
        { customer_id: UUID_A, billable_metric_id: METRIC, value: null, groups: Object.fromEntries(asked.map((v) => [v, Number(v.slice(1))])) },
        { customer_id: UUID_B, billable_metric_id: METRIC, value: null, groups: Object.fromEntries(asked.map((v) => [v, null])) },
      ], next_page: null };
    });
    const totals = await fetchMetronomeUsageGrouped(client, METRIC, { cus_a: UUID_A, cus_b: UUID_B }, JAN, 'model', values);
    expect(calls.map((c) => (c.body as { billable_metrics: { group_by: { values: string[] } }[] }).billable_metrics[0]!.group_by.values.length)).toEqual([20, 20, 20, 5]);
    expect(calls.map((c) => c.query.get('next_page'))).toEqual([null, 'more', null, null]);
    expect(Object.keys(totals)).toEqual(values);
    expect(totals.m0).toEqual({ cus_a: '0.5', cus_b: '0' });
    expect(totals.m19).toEqual({ cus_a: '19', cus_b: '0' });
    expect(totals.m20).toEqual({ cus_a: '20', cus_b: '0' });
    expect(totals.m44).toEqual({ cus_a: '44', cus_b: '0' });
    // No values, no query: Metronome would refuse an empty list too.
    const none = fake(() => { throw new Error('not asked'); });
    expect(await fetchMetronomeUsageGrouped(none.client, METRIC, { cus_a: UUID_A }, JAN, 'model', [])).toEqual({});
    expect(none.calls).toHaveLength(0);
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

  // Metronome's guide (read 2026-12-14): usage priced in a custom pricing unit is paid from commits in that unit, and
  // what is left is converted to money on a conversion line. Each line carries its own credit_type.
  it('keeps the quantity of usage charged in a custom pricing unit, and never reads its amount as money', () => {
    const TOKENS = { id: 'fa2f1b3d-9d52-4951-a099-25991fd394d6', name: 'cloud consumption units' };
    const n = normalizeMetronomeInvoice(inv({ total: 3500, line_items: [
      { name: 'API calls', type: 'usage', product_id: PRODUCT, product_type: 'UsageProductListItem', quantity: 1700, total: 850.5, starting_at: JAN.start, ending_before: JAN.end, credit_type: TOKENS },
      { name: 'Commit applied', type: 'applied_commit_or_credit', total: -500, credit_type: TOKENS },
      { name: 'Conversion', type: 'cpu_conversion', total: 3500, credit_type: USD },
    ] }), 'cus_a', links);
    expect(n.plans).toEqual(['api']);
    expect(n.invoice!.lines.map((l) => [l.kind, l.quantity, l.amountMinor, l.amountUnit])).toEqual([
      ['usage', '1700', 0, 'cloud consumption units'],
      ['other', undefined, 0, 'cloud consumption units'], // a draw-down in the unit: not a money credit
      ['other', undefined, 3500, undefined],              // the money charged for what the commit did not cover
    ]);
    // The lines read as money add up to the invoice's total, and a fractional amount in the unit does not stop the read.
    expect(n.invoice!.lines.reduce((t, l) => t + l.amountMinor, 0)).toBe(n.invoice!.totalMinor);
    expect(n.warnings).toEqual(['Invoice inv_1 has lines charged in "cloud consumption units", not in USD: their quantities are compared, their amounts are not.']);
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
    // Metronome lists the invoices that start on or after this time: asked for from the period's start, one that began before it was never seen.
    expect(calls[0]!.query.get('starting_on')).toBe('2024-11-27T00:00:00Z');
  });

  // AI financial review, 2026-12-16: a customer billed from the 15th had no invoice for January, and 150.00 of usage was reported as on none.
  it('reads an invoice that began before the period, and holds back a customer whose usage crosses the edge', async () => {
    const list = [
      inv({ id: 'inv_old', start_timestamp: '2025-11-15T00:00:00Z', end_timestamp: '2025-12-15T00:00:00Z', line_items: [], total: 0 }),
      inv({ id: 'inv_dec', start_timestamp: '2025-12-15T00:00:00Z', end_timestamp: '2026-01-15T00:00:00Z', total: 5000, line_items: [{ name: 'API calls', type: 'usage', product_id: PRODUCT, product_type: 'UsageProductListItem', quantity: 500, total: 5000, credit_type: USD }] }),
      inv({ id: 'inv_jan', status: 'DRAFT', start_timestamp: '2026-01-15T00:00:00Z', end_timestamp: '2026-02-15T00:00:00Z', total: 10000, line_items: [{ name: 'API calls', type: 'usage', product_id: PRODUCT, product_type: 'UsageProductListItem', quantity: 1000, total: 10000, credit_type: USD }] }),
    ];
    const { client } = fake((c) => ({ data: list.filter((i) => i.start_timestamp >= c.query.get('starting_on')!), next_page: null }));
    const read = await fetchMetronomeInvoices(client, { cus_a: UUID_A }, JAN, links);
    expect(read.invoices.map((i) => i.id)).toEqual(['inv_dec', 'inv_jan']);
    expect(read.heldBack.cus_a).toBe("invoice inv_dec bills usage from 2025-12-15T00:00:00Z to 2026-01-15T00:00:00Z, across the period's edge, invoice inv_jan bills usage from 2026-01-15T00:00:00Z to 2026-02-15T00:00:00Z, across the period's edge");
    for (const invoices of [read.invoices, read.invoices.slice(0, 1)]) {
      const r = reconcileRevenue({
        period: JAN, aggregation: 'sum', detectedAt: '2026-02-02T00:00:00Z', plan: { name: 'api', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } },
        usage: [{ id: 'e1', customer: 'cus_a', quantity: '1500', timestamp: '2026-01-10T00:00:00Z' }], providerTotals: { cus_a: '1500' }, invoices, invoicesHeldBack: read.heldBack,
      });
      expect(r.discrepancies).toEqual([]);
    }
    // A migration check compares every line that reaches into the period on both sides: nothing is said to be left out.
    const migration = await fetchMetronomeInvoices(client, { cus_a: UUID_A }, JAN, links, { fixedAsBaseFee: true });
    expect([migration.invoices.length, migration.heldBack]).toEqual([2, {}]);
  });

  it('keeps the charges scheduled on later invoices, which may be for usage this period\'s invoice lacks (2026-12-17)', async () => {
    const charge = (over: object = {}) => ({ name: 'January usage', type: 'scheduled', total: 1000, credit_type: USD, ...over });
    const later = async (line_items: object[], over: object = {}, opts = {}) => {
      const { client } = fake(() => ({ data: [inv({ id: 'inv_jan' }), inv({ id: 'inv_s', type: 'SCHEDULED', start_timestamp: undefined, end_timestamp: undefined, issued_at: '2026-02-12T00:00:00Z', total: 1000, line_items, ...over })], next_page: null }));
      const read = await fetchMetronomeInvoices(client, { cus_a: UUID_A }, JAN, links, opts);
      expect([read.invoices[0]!.id, read.heldBack]).toEqual(['inv_jan', {}]);
      return read.invoices.slice(1).map((i) => [i.id, i.period.start, i.totalMinor, i.lines.map((l) => [l.id, l.kind, l.amountMinor])]);
    };
    const one = [['inv_s', '2026-02-12T00:00:00Z', 1000, [['1', 'other', 1000]]]];
    expect(await later([charge()])).toEqual(one);
    // Beside next month's usage it is kept alone, under its own number.
    expect(await later([{ name: 'Usage', type: 'usage', product_id: PRODUCT, quantity: 5, total: 50, credit_type: USD }, charge()], { start_timestamp: '2026-02-01T00:00:00Z', end_timestamp: '2026-03-01T00:00:00Z' })).toEqual([['inv_s', '2026-02-01T00:00:00Z', 1000, [['2', 'other', 1000]]]]);
    // Nothing charged by hand, or nothing in money; void; or a migration check, which compares the two providers' own.
    expect(await later([charge({ total: 0 })])).toEqual([]);
    expect(await later([charge({ credit_type: { id: 'x', name: 'credits' } })])).toEqual([]);
    expect(await later([charge()], { status: 'VOID' })).toEqual([]);
    expect(await later([charge()], {}, { fixedAsBaseFee: true })).toEqual([]);
  });

  it('a charge scheduled in the period for exactly what its usage invoice lacks makes the shortfall potential; a subscription\'s does not', async () => {
    const found = async (line: object) => {
      const { client } = fake(() => ({ data: [inv({ id: 'inv_jan', total: 10_000, line_items: [{ name: 'API calls', type: 'usage', product_id: PRODUCT, product_type: 'UsageProductListItem', quantity: 1000, total: 10_000, starting_at: JAN.start, ending_before: JAN.end, credit_type: USD }] }), inv({ id: 'inv_s', type: 'SCHEDULED', start_timestamp: undefined, end_timestamp: undefined, issued_at: '2026-01-25T00:00:00Z', total: 1000, line_items: [{ name: 'Lost usage', type: 'scheduled', total: 1000, credit_type: USD, ...line }] })], next_page: null }));
      const read = await fetchMetronomeInvoices(client, { cus_a: UUID_A }, JAN, links);
      return reconcileRevenue({ period: JAN, aggregation: 'sum', plan: { name: 'api', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, detectedAt: '2026-03-10T00:00:00Z', unitShown: true,
        usage: [{ id: 'e1', customer: 'cus_a', quantity: '1100', timestamp: '2026-01-10T00:00:00Z' }], providerTotals: { cus_a: '1100' }, invoices: read.invoices,
      }).discrepancies.filter((d) => d.cause === 'invoice_quantity').map((d) => [d.confidence, d.impact.amountMinor]);
    };
    expect(await found({})).toEqual([['potential', 1000]]);
    expect(await found({ total: 999 })).toEqual([['confirmed', 1000]]);
    expect(await found({ type: 'subscription' })).toEqual([['confirmed', 1000]]);
  });

  it('places an invoice with no billing period by its lines, or by when it was issued', async () => {
    const none = { start_timestamp: undefined, end_timestamp: undefined, type: 'SCHEDULED', total: 10.5 }; // not whole cents: held back when it is January's
    const fee = (over: object) => [{ name: 'Fee', type: 'scheduled', total: 10.5, credit_type: USD, ...over }];
    const held = async (over: object) => {
      const { client } = fake(() => ({ data: [inv({ id: 'inv_s', ...none, ...over })], next_page: null }));
      return Object.keys((await fetchMetronomeInvoices(client, { cus_a: UUID_A }, JAN, links)).heldBack);
    };
    expect(await held({ issued_at: '2025-06-01T00:00:00Z', line_items: fee({}) })).toEqual([]);
    expect(await held({ issued_at: '2026-01-01T00:00:00Z', line_items: fee({}) })).toEqual(['cus_a']);
    expect(await held({ issued_at: '2026-01-05T00:00:00Z', line_items: fee({ starting_at: '2025-12-01T00:00:00Z', ending_before: JAN.start }) })).toEqual([]);
    expect(await held({ line_items: fee({}) })).toEqual(['cus_a']);
  });
});

describe('the Metronome address (baseUrl, METRONOME_API_URL)', () => {
  it('takes https, or plain http to this machine only', () => {
    expect(() => new MetronomeClient('tok', { allowLiveRead: true, baseUrl: 'http://metronome.example.com' })).toThrow(ProviderSafetyError);
    expect(() => new MetronomeClient('tok', { allowLiveRead: true, baseUrl: 'http://metronome.example.com' })).toThrow(/must use https/);
    expect(() => new MetronomeClient('tok', { allowLiveRead: true, baseUrl: 'http://127.0.0.1:9000/' })).not.toThrow();
    expect(() => new MetronomeClient('tok', { allowLiveRead: true, baseUrl: 'https://metronome-proxy.example.com' })).not.toThrow();
  });
});
