/**
 * The CLI as people run it: the built binary in its own process, against the example files, a provider API over
 * real HTTP (an Orb stand-in on 127.0.0.1), and the hub over real HTTP. Every report format, uploads with and without
 * evidence, a failed run reported to the hub, and the token never printed.
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env, ROOT, uid } from '../../lib/env.js';
import { api, assureUpload, cli, EXAMPLE, findings, HubBrowser, sql, type Org } from '../../lib/hub.js';

const id = uid();
const out = mkdtempSync(join(tmpdir(), 'bc-it-cli-'));
const CONFIG = join(EXAMPLE, 'kirbege.yml');
let org: Org;
const owner = new HubBrowser();

beforeAll(async () => {
  await owner.signIn(`owner-${id}@cli.it.test`);
  org = await owner.setUp(`CLI ${id}`);
});

describe('kirbege assure: report formats', () => {
  it('text, the default: findings kept apart by confidence, with the diagnostic notice', async () => {
    const r = await cli(['assure', '-c', CONFIG, '--fail-on', 'never']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/confirmed/i);
    expect(r.stdout).toMatch(/potential|investigate/i);
    expect(r.stdout.toLowerCase()).not.toContain('guarantee');
  });

  it('--json on stdout, -o JSON file, --markdown file: the same findings in each', async () => {
    const json = join(out, 'report.json');
    const md = join(out, 'report.md');
    const r = await cli(['assure', '-c', CONFIG, '--json', '-o', json, '--markdown', md, '--fail-on', 'never']);
    expect(r.code, r.stderr).toBe(0);
    const stdout = JSON.parse(r.stdout) as { discrepancies: { id: string; confidence: string }[]; notice?: string };
    const file = JSON.parse(readFileSync(json, 'utf8')) as typeof stdout;
    expect(file.discrepancies.map((d) => d.id)).toEqual(stdout.discrepancies.map((d) => d.id));
    expect(stdout.discrepancies.length).toBeGreaterThan(0);
    const markdown = readFileSync(md, 'utf8');
    expect(markdown).toMatch(/^#/m);
    expect(markdown).toMatch(/confirmed/i);
  });

  it('--fail-on decides the exit code: 1 on a confirmed finding, 0 with never', async () => {
    expect((await cli(['assure', '-c', CONFIG, '--fail-on', 'confirmed'])).code).toBe(1);
    expect((await cli(['assure', '-c', CONFIG, '--fail-on', 'never'])).code).toBe(0);
  });

  it('--corrections and --evidence write files for a person to review; nothing is sent', async () => {
    const corr = join(out, 'corrections');
    const ev = join(out, 'evidence');
    const r = await cli(['assure', '-c', CONFIG, '--corrections', corr, '--evidence', ev, '--fail-on', 'never']);
    expect(r.code, r.stderr).toBe(0);
    expect(readdirSync(corr).length).toBeGreaterThan(0);
    const packs = readdirSync(ev);
    expect(packs.some((f) => f.endsWith('.md'))).toBe(true);
    expect(packs.some((f) => f.endsWith('.csv'))).toBe(true);
  });
});

describe('kirbege run: scenario report formats', () => {
  const scenarios = join(ROOT, 'examples/basic-usage/billing-tests.yml');
  it.each(['text', 'json', 'junit', 'markdown'])('-f %s', async (format) => {
    const file = join(out, `run.${format}`);
    const r = await cli(['run', scenarios, '-f', format, '-o', file]);
    expect([0, 1]).toContain(r.code);
    const body = readFileSync(file, 'utf8');
    if (format === 'json') expect(() => JSON.parse(body)).not.toThrow();
    if (format === 'junit') expect(body).toContain('<testsuite');
    if (format === 'markdown') expect(body).toMatch(/^#|\|/m);
    expect(body.length).toBeGreaterThan(50);
  });
});

describe('--upload to the hub', () => {
  it('uploads, says where, never prints the token; uploading the same data again finds nothing new', async () => {
    const first = await assureUpload(org.token);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stderr).toMatch(/Uploaded: http:\/\/localhost:\d+\/o\/[0-9a-f-]+\/p\/[^/]+\/runs\//);
    expect(first.stdout + first.stderr).not.toContain(org.token);
    const before = await findings(org.token);
    const again = await assureUpload(org.token);
    expect(again.stderr).toContain('(0 new, 0 new confirmed)');
    expect(((await api(org.token, '/api/v1/runs')).json.data as unknown[]).length).toBe(2);
    expect((await findings(org.token)).map((f) => f.id).sort()).toEqual(before.map((f) => f.id).sort());
  });

  it('--upload-evidence stores the evidence packs; the dashboard serves them', async () => {
    const ev = mkdtempSync(join(tmpdir(), 'bc-it-ev-'));
    const r = await assureUpload(org.token, ['--evidence', ev, '--upload-evidence']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/Evidence packs stored in the hub: \d+/);
    const [pack] = await sql<{ id: string; customer: string }>('hub_main', 'select id, customer from evidence_packs where org_id = $1', [org.orgId]);
    expect(pack).toBeDefined();
    const page = await owner.get(`${org.projectPath}/evidence/${pack!.id}`);
    expect(page.status).toBe(200);
    const csv = await owner.get(`${org.projectPath}/evidence/${pack!.id}/events.csv`);
    expect(csv.status).toBe(200);
    expect(csv.text.split('\n')[0]).toMatch(/customer|timestamp|quantity/);
  });

  it('a read-only token cannot upload (403), a wrong one is refused (401), and neither is printed', async () => {
    const made = await owner.post(`${org.settings}/tokens`, { project: (await sql<{ id: string }>('hub_main', 'select id from projects where org_id = $1', [org.orgId]))[0]!.id, name: 'dashboards', scope: 'read' });
    const readToken = /(kbk_[0-9A-Za-z]{43})/.exec(made.text)![1]!;
    const ro = await assureUpload(readToken);
    expect(ro.code).not.toBe(0);
    expect(ro.stderr).toContain('HTTP 403');
    expect(ro.stderr).not.toContain(readToken);
    const wrong = `kbk_${'A'.repeat(43)}`;
    const bad = await assureUpload(wrong);
    expect(bad.stderr).toContain('HTTP 401');
    expect(bad.stderr).not.toContain(wrong);
  });

  it('a run that fails after reading its config is reported to the hub, redacted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-it-fail-'));
    writeFileSync(join(dir, 'kirbege.yml'), readFileSync(CONFIG, 'utf8').replace('ledger: ledger.csv', 'ledger: missing-ledger.csv'));
    for (const f of ['provider-usage.csv', 'invoices.json', 'recording.jsonl']) writeFileSync(join(dir, f), readFileSync(join(EXAMPLE, f)));
    const r = await cli(['assure', '-c', join(dir, 'kirbege.yml'), '--upload', '--hub-url', env.main], { KIRBEGE_HUB_TOKEN: org.token });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('Reported the failure to the hub.');
    const [failure] = await sql<{ message: string }>('hub_main', 'select message from run_failures where org_id = $1', [org.orgId]);
    expect(failure!.message).toContain('missing-ledger.csv');
    expect(failure!.message).not.toContain(dir);
  });

  it('the hub address must be https unless it is this machine', async () => {
    const r = await cli(['assure', '-c', CONFIG, '--upload', '--hub-url', 'http://hub.example.com'], { KIRBEGE_HUB_TOKEN: org.token });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('https');
  });
});

describe('a provider API over HTTP (Orb stand-in, GET only)', () => {
  // The four customers of packages/cli/test/generic-providers-assure.test.ts, served over a real socket.
  const COUNTED: Record<string, number> = { acme: 1000, bolt: 400, dune: 300, echo: 200 };
  const INVOICED: Record<string, number | null> = { acme: 800, bolt: 400, dune: null, echo: 200 };
  const calls: string[] = [];
  let server: Server;
  let base = '';
  beforeAll(async () => {
    server = createServer((req, res) => {
      const u = new URL(req.url!, 'http://x');
      calls.push(`${req.method} ${u.pathname}`);
      const reply = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method !== 'GET') return reply(405, { error: 'read-only stand-in' });
      if (req.headers.authorization !== 'Bearer orb_it_key') return reply(401, { error: 'bad key' });
      let m: RegExpExecArray | null;
      if (u.pathname === '/v1/subscriptions') return reply(200, { data: [{ id: `sub_${u.searchParams.get('external_customer_id[]')}`, status: 'active' }], pagination_metadata: { has_more: false, next_cursor: null } });
      if ((m = /^\/v1\/subscriptions\/sub_([a-z]+)\/usage$/.exec(u.pathname))) {
        return reply(200, { data: [{ billable_metric: { id: 'bm_tokens', name: 'Tokens' }, view_mode: 'periodic', usage: [
          { quantity: COUNTED[m[1]!]! - 1, timeframe_start: '2026-01-10T00:00:00+00:00', timeframe_end: '2026-01-11T00:00:00+00:00' }, { quantity: 1, timeframe_start: '2026-01-11T00:00:00+00:00', timeframe_end: '2026-01-12T00:00:00+00:00' }] }] });
      }
      if (u.pathname === '/v1/invoices') {
        const c = u.searchParams.get('external_customer_id')!;
        const line = (lid: string, type: string, qty: number) => ({ id: lid, name: lid, quantity: qty, subtotal: (qty / 100).toFixed(2), amount: (qty / 100).toFixed(2), adjusted_subtotal: '0', grouping: null, adjustments: [],
          start_date: '2026-01-01T00:00:00+00:00', end_date: '2026-02-01T00:00:00+00:00', price: { id: `p_${lid}`, price_type: type, billable_metric: type === 'usage_price' ? { id: 'bm_tokens' } : null } });
        const lines = [line(`${c}_base`, 'fixed_price', 1), ...(INVOICED[c] === null ? [] : [line(`${c}_usage`, 'usage_price', INVOICED[c]!)])];
        return reply(200, { data: [{ id: `inv_${c}`, invoice_number: `ORB-${c}`, currency: 'USD', status: 'issued', invoice_source: 'subscription', line_items: lines }], pagination_metadata: { has_more: false, next_cursor: null } });
      }
      return reply(404, { error: 'not found' });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('finds the planted faults, leaves the control alone, and uploads them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-it-orb-'));
    writeFileSync(join(dir, 'ledger.csv'), ['id,customer,quantity,timestamp', 'a1,acme,1000,2026-01-10T00:00:00Z', 'b1,bolt,500,2026-01-11T00:00:00Z', 'd1,dune,300,2026-01-12T00:00:00Z', 'e1,echo,200,2026-01-13T00:00:00Z'].join('\n') + '\n');
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: tokens, unit: tokens }
plans:
  pro:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.01" }
    orb: { billableMetric: bm_tokens }
assure: { ledger: ledger.csv, period: 2026-01, usage: orb, invoices: orb, allowLiveRead: true }
`);
    const second = await owner.setUp(`CLI Orb ${id}`);
    const r = await cli(['assure', '-c', join(dir, 'kirbege.yml'), '--json', '--upload', '--hub-url', env.main], { ORB_API_KEY: 'orb_it_key', ORB_API_URL: base, KIRBEGE_HUB_TOKEN: second.token });
    expect(r.stderr).toContain('Reading Orb data, read-only.');
    expect(r.code).toBe(1);
    const report = JSON.parse(r.stdout) as { discrepancies: { customer: string; category: string; confidence: string; impact: { amount: string } }[] };
    expect(report.discrepancies.map((d) => [d.customer, d.category, d.confidence, d.impact.amount])).toEqual([
      // Nobody has run the Orb reader against a real account: nothing it reads is confirmed.
      ['acme', 'invoice_quantity', 'potential', '2.00'],
      ['bolt', 'missing_usage', 'potential', '1.00'],
      // Their invoice has a fee and no usage line: a discount or credit that covers usage would not show on it.
      ['dune', 'invoice_quantity', 'potential', '3.00'],
    ]);
    expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
    expect((await findings(second.token)).map((f) => f.customer).sort()).toEqual(['acme', 'bolt', 'dune']);
  });
});

/**
 * A stand-in provider API on 127.0.0.1 that answers reads only and records every request. The built CLI reaches it
 * through STRIPE_API_URL or METRONOME_API_URL, over a real socket, like any other address.
 */
async function standIn(handler: (u: URL, method: string) => unknown | undefined) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    calls.push(`${req.method} ${u.pathname}`);
    req.resume();
    req.on('end', () => {
      const body = handler(u, req.method!);
      res.writeHead(body === undefined ? 404 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body ?? { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such object' } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { calls, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

// The revenue-assurance example's three customers, with the provider data of packages/cli/test/assure.test.ts.
const EX_ARGS = ['--ledger', join(EXAMPLE, 'ledger.csv'), '--start', '2026-01-01T00:00:00Z', '--end', '2026-02-01T00:00:00Z', '--recording', join(EXAMPLE, 'recording.jsonl'), '--json'];
const COUNTED: Record<string, number> = { cus_acme: 1300, cus_bolt: 2200, cus_cove: 1200 };
const CHARGED: Record<string, number> = { cus_acme: 6000, cus_bolt: 36000, cus_cove: 4000 };
// Read from either provider, too much on an invoice is potential: neither shows every way money goes back.
const EXPECTED = [
  ['cus_acme', 'missing_usage', 'confirmed', '100.00'], ['cus_bolt', 'duplicate_usage', 'potential', '-180.00'],
  ['cus_bolt', 'pricing', 'potential', '-120.00'], ['cus_cove', 'delayed_usage', 'confirmed', '200.00'],
];
type Report = { sources: Record<string, string>; compared: string[]; discrepancies: { id: string; customer: string; category: string; confidence: string; impact: { amount: string } }[] };
const rows = (r: Report) => r.discrepancies.map((d) => [d.customer, d.category, d.confidence, d.impact.amount]);

describe('Stripe over HTTP (STRIPE_API_URL, test mode, GET only)', () => {
  const KEY = 'sk_test_51FakeIntegrationStandInKey000000000000000000000000000';
  const JAN = 1767225600;
  const FEB = 1769904000;
  const price = (id: string, lookup: string, metered: boolean) => ({
    id, object: 'price', active: true, currency: 'usd', type: 'recurring', livemode: false, lookup_key: lookup, billing_scheme: 'per_unit',
    tiers_mode: null, tiers: null, unit_amount_decimal: metered ? '1' : '4900', transform_quantity: null,
    recurring: { interval: 'month', usage_type: metered ? 'metered' : 'licensed', ...(metered ? { meter: 'mtr_1' } : {}) },
  });
  const PRICES = [price('price_usage', 'api_usage', true), price('price_base', 'base', false)];
  const METER = { id: 'mtr_1', object: 'billing.meter', event_name: 'api_requests', status: 'active', livemode: false, default_aggregation: { formula: 'sum' },
    customer_mapping: { event_payload_key: 'stripe_customer_id', type: 'by_id' }, value_settings: { event_payload_key: 'value' } };
  const invoice = (customer: string) => ({
    id: `in_${customer}`, object: 'invoice', livemode: false, customer, currency: 'usd', status: 'paid', total: 4900 + CHARGED[customer]!,
    period_start: JAN, period_end: FEB, created: FEB, total_discount_amounts: [], total_pretax_credit_amounts: [], total_taxes: [],
    lines: { object: 'list', has_more: false, data: [
      { id: 'il_base', amount: 4900, quantity: 1, period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_base' } } },
      { id: 'il_usage', amount: CHARGED[customer], quantity: COUNTED[customer], quantity_decimal: String(COUNTED[customer]), period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_usage' } } },
    ] },
  });
  let stripe: Awaited<ReturnType<typeof standIn>>;
  let config = '';
  beforeAll(async () => {
    stripe = await standIn((u, method) => {
      if (method !== 'GET') return undefined;
      const parts = u.pathname.split('/');
      if (u.pathname === '/v1/prices') return { object: 'list', data: PRICES.filter((p) => p.lookup_key === u.searchParams.get('lookup_keys[0]')), has_more: false };
      if (u.pathname.startsWith('/v1/prices/')) return PRICES.find((p) => p.id === parts[3]);
      if (u.pathname === '/v1/billing/meters/mtr_1') return METER;
      if (u.pathname === '/v1/billing/meters/mtr_1/event_summaries') {
        const c = u.searchParams.get('customer')!;
        return { object: 'list', data: c in COUNTED ? [{ id: `s_${c}`, aggregated_value: COUNTED[c] }] : [], has_more: false };
      }
      if (u.pathname === '/v1/invoices') {
        const c = u.searchParams.get('customer')!;
        return { object: 'list', data: c in COUNTED ? [invoice(c)] : [], has_more: false };
      }
      // Each invoice was paid by one payment, and none was refunded.
      if (u.pathname === '/v1/balance_transactions') return { object: 'list', data: [], has_more: false };
      if (u.pathname === '/v1/invoice_payments') return { object: 'list', has_more: false, data: Object.keys(COUNTED).map((c) => ({ id: `inpay_${c}`, object: 'invoice_payment', invoice: `in_${c}`, status: 'paid', payment: { type: 'payment_intent', payment_intent: `pi_${c}` } })) };
      return undefined;
    });
    const dir = mkdtempSync(join(tmpdir(), 'bc-it-stripe-'));
    config = join(dir, 'billing.yml');
    writeFileSync(config, readFileSync(join(EXAMPLE, 'billing.yml'), 'utf8').replace('usage:\n      type: graduated', 'stripe: { price: price_usage, basePrice: price_base }\n    usage:\n      type: graduated'));
  });
  afterAll(() => stripe.close());

  it('reads the meter totals and invoices from Stripe, finds the planted faults, sends only GET, and uploads them', async () => {
    const second = await owner.setUp(`CLI Stripe ${id}`);
    const r = await cli(['assure', '-c', config, ...EX_ARGS, '--usage-from', 'stripe', '--invoices-from', 'stripe', '--upload', '--hub-url', env.main], { STRIPE_SECRET_KEY: KEY, STRIPE_API_URL: stripe.base, KIRBEGE_HUB_TOKEN: second.token });
    expect(r.stderr).toContain(`Using Stripe at ${stripe.base} (STRIPE_API_URL).`);
    expect(r.code).toBe(1);
    const report = JSON.parse(r.stdout) as Report;
    expect(report.sources).toMatchObject({ billed: 'Stripe meter mtr_1 (test mode)', invoices: 'Stripe invoices (test mode)' });
    expect(rows(report)).toEqual(EXPECTED);
    expect(stripe.calls.length).toBeGreaterThan(0);
    expect(stripe.calls.filter((c) => !c.startsWith('GET '))).toEqual([]);
    expect(r.stdout + r.stderr).not.toContain(KEY);
    expect((await findings(second.token)).map((f) => f.id).sort()).toEqual(report.discrepancies.map((d) => d.id).sort());
  });

  it('refuses a plain-http address that is not this machine, before sending the key', async () => {
    const before = stripe.calls.length;
    const r = await cli(['assure', '-c', config, ...EX_ARGS, '--usage-from', 'stripe'], { STRIPE_SECRET_KEY: KEY, STRIPE_API_URL: 'http://stripe.example.com' });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('must use https');
    expect(stripe.calls.length).toBe(before);
  });
});

describe('Metronome over HTTP (METRONOME_API_URL, read requests only)', () => {
  const TOKEN = 'mtr_tok_integration_stand_in_value_123';
  const METRIC = '33333333-3333-4333-8333-333333333333';
  const PRODUCT = '44444444-4444-4444-8444-444444444444';
  const IDS: Record<string, string> = { cus_acme: 'aaaaaaaa-0000-4000-8000-000000000001', cus_bolt: 'aaaaaaaa-0000-4000-8000-000000000002', cus_cove: 'aaaaaaaa-0000-4000-8000-000000000003' };
  // Metronome's usage query and its contract list are POSTs that read; nothing else may be a POST.
  const READ_POSTS = ['POST /v1/usage', 'POST /v2/contracts/list'];
  let metronome: Awaited<ReturnType<typeof standIn>>;
  let config = '';
  beforeAll(async () => {
    metronome = await standIn((u, method) => {
      if (method !== 'GET' && !READ_POSTS.includes(`${method} ${u.pathname}`)) return undefined;
      // No customer has a contract: the price is the plan's, with no commits or credits to check.
      if (u.pathname === '/v2/contracts/list') return { data: [], next_page: null };
      if (u.pathname === '/v1/customers') {
        const cid = IDS[u.searchParams.get('ingest_alias')!];
        return { data: cid ? [{ id: cid }] : [], next_page: null };
      }
      if (u.pathname === `/v1/billable-metrics/${METRIC}`) return { data: { id: METRIC, aggregation_type: 'sum', aggregation_key: 'value' } };
      if (u.pathname === '/v1/usage') return { data: Object.entries(IDS).map(([alias, cid]) => ({ customer_id: cid, billable_metric_id: METRIC, value: COUNTED[alias] })), next_page: null };
      const alias = Object.keys(IDS).find((a) => u.pathname === `/v1/customers/${IDS[a]}/invoices`);
      if (!alias) return undefined;
      return { data: [{
        id: `inv_${alias}`, customer_id: IDS[alias], status: 'FINALIZED', type: 'USAGE', total: CHARGED[alias], credit_type: { id: 'usd', name: 'USD (cents)' },
        start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-02-01T00:00:00Z',
        line_items: [{ name: 'API requests', type: 'usage', product_id: PRODUCT, quantity: COUNTED[alias], total: CHARGED[alias], credit_type: { id: 'usd', name: 'USD (cents)' } }],
      }], next_page: null };
    });
    const dir = mkdtempSync(join(tmpdir(), 'bc-it-metronome-'));
    config = join(dir, 'billing.yml');
    writeFileSync(config, readFileSync(join(EXAMPLE, 'billing.yml'), 'utf8').replace('usage:\n      type: graduated', `metronome: { billableMetric: ${METRIC}, product: ${PRODUCT} }\n    usage:\n      type: graduated`));
  });
  afterAll(() => metronome.close());

  it('reads usage and invoices from Metronome, finds the planted faults, and uploads them', async () => {
    const second = await owner.setUp(`CLI Metronome ${id}`);
    const r = await cli(['assure', '-c', config, ...EX_ARGS, '--usage-from', 'metronome', '--invoices-from', 'metronome', '--allow-live-read', '--upload', '--hub-url', env.main], { METRONOME_API_TOKEN: TOKEN, METRONOME_API_URL: metronome.base, KIRBEGE_HUB_TOKEN: second.token });
    expect(r.stderr).toContain(`Using Metronome at ${metronome.base} (METRONOME_API_URL).`);
    expect(r.stderr).toContain('Reading Metronome data, read-only');
    expect(r.code).toBe(1);
    const report = JSON.parse(r.stdout) as Report;
    expect(report.sources).toMatchObject({ billed: `Metronome billable metric ${METRIC}`, invoices: 'Metronome invoices' });
    // Credit notes on Metronome invoices are not read, so an over-charge there is never confirmed.
    expect(rows(report)).toEqual(EXPECTED);
    expect(metronome.calls.filter((c) => !c.startsWith('GET ') && !READ_POSTS.includes(c))).toEqual([]);
    // With the invoices, each customer's contracts are read.
    expect(metronome.calls.filter((c) => c === 'POST /v2/contracts/list')).toHaveLength(Object.keys(IDS).length);
    expect(report.compared.join('\n')).toContain(`Metronome contracts for ${Object.keys(IDS).length} customers: 0 priced with a contract override`);
    expect(r.stdout + r.stderr).not.toContain(TOKEN);
    expect((await findings(second.token)).map((f) => f.id).sort()).toEqual(report.discrepancies.map((d) => d.id).sort());
  });
});
