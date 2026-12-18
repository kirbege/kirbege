/**
 * Local HTTP servers for the reference stack, each on 127.0.0.1 and an ephemeral port:
 *
 *   stripe    a read-only Stripe test-mode API over the simulated account (stripe-sim.ts). It answers GET only;
 *             any other method is refused with 405 and recorded, and the tests assert that none arrived.
 *   posthog   an emulator of the HogQL query API, holding the PostHog workload. It answers only the query the
 *             adapter sends, so a change to that query fails loudly instead of being half-understood.
 *   trigger   an emulator of Trigger.dev's GET /api/v1/runs, holding the Trigger.dev workload.
 *   questdb   an in-memory stand-in for QuestDB's ILP /write, /exp and /exec, for runs without Docker. The Docker
 *             suite uses the real QuestDB container instead (compose.yaml).
 *
 * The emulators answer in the applications' documented response shapes; they are not the applications. Reports say
 * which source was an emulator and which was the real container.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EXPORT_RANGE, POSTHOG_PAGE, posthogQuery, QUESTDB_QUERIES } from './adapters.js';
import { ms } from './model.js';
import { Q, sumQ } from './oracle/rational.js';
import type { StripeFixtures } from './stripe-sim.js';
import type { PostHogEvent, TriggerRun } from './workloads.js';

export interface Recorded { method: string; path: string }
export interface LocalServer { url: string; requests: Recorded[]; close(): Promise<void> }

type Handler = (req: IncomingMessage, url: URL, body: string) => { status: number; body: unknown; type?: string };

async function serve(handler: Handler): Promise<LocalServer> {
  const requests: Recorded[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      requests.push({ method: req.method ?? 'GET', path: url.pathname });
      let out: ReturnType<Handler>;
      try { out = handler(req, url, body); } catch (err) { out = { status: 500, body: { error: { message: String(err) } } }; }
      res.writeHead(out.status, { 'content-type': out.type ?? 'application/json' });
      res.end(out.type ? String(out.body) : JSON.stringify(out.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const bearer = (req: IncomingMessage) => /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];

// ------------------------------------------------------------------ Stripe (read-only, test mode)

export interface StripeStub extends LocalServer {
  load(f: StripeFixtures): void;
  /** Non-GET requests received: must stay empty. */
  writes(): Recorded[];
}

export async function startStripeStub(): Promise<StripeStub> {
  let fx: StripeFixtures | undefined;
  const err = (status: number, code: string, message: string) => ({ status, body: { error: { type: 'invalid_request_error', code, message } } });
  const list = (data: unknown[]) => ({ status: 200, body: { object: 'list', data, has_more: false } });
  const server = await serve((req, url) => {
    if (req.method !== 'GET') return err(405, 'method_not_allowed', 'This stub is read-only: Kirbege must never write to a billing provider.');
    const key = bearer(req) ?? '';
    if (!/^(sk|rk)_test_/.test(key)) return err(401, 'api_key_invalid', 'Test-mode keys only.');
    if (!fx) return err(503, 'not_loaded', 'no fixtures loaded');
    const p = url.pathname;
    const q = url.searchParams;
    const customerKnown = (id: string | null) => fx!.customers.some((c) => c.id === id);
    let m: RegExpExecArray | null;
    if ((m = /^\/v1\/prices\/([^/]+)$/.exec(p))) {
      const price = fx.prices.find((x) => x.id === m![1]);
      return price ? { status: 200, body: price } : err(404, 'resource_missing', `No such price: '${m[1]}'`);
    }
    if ((m = /^\/v1\/billing\/meters\/([^/]+)\/event_summaries$/.exec(p))) {
      const customer = q.get('customer');
      if (!customerKnown(customer)) return err(400, 'resource_missing', `No such customer: '${customer}'`);
      const from = Number(q.get('start_time'));
      const to = Number(q.get('end_time'));
      const total = sumQ(fx.meterEvents.filter((e) => e.meter === m![1] && e.customer === customer && e.timestamp >= from && e.timestamp < to).map((e) => Q.parse(e.value)));
      // Stripe returns the aggregate as a JSON number; it is summed exactly first.
      return list([{ id: `mtrusg_${m[1]}_${customer}_${from}`, object: 'billing.meter_event_summary', aggregated_value: Number(total.toDecimal()), start_time: from, end_time: to, meter: m[1], livemode: false }]);
    }
    if (p === '/v1/invoices') {
      const customer = q.get('customer');
      if (customer && !customerKnown(customer)) return err(400, 'resource_missing', `No such customer: '${customer}'`);
      const gte = Number(q.get('created[gte]') ?? 0);
      const lt = Number(q.get('created[lt]') ?? Number.MAX_SAFE_INTEGER);
      return list(fx.invoices.filter((i) => (!customer || i.customer === customer) && i.created >= gte && i.created < lt));
    }
    if ((m = /^\/v1\/invoices\/([^/]+)\/lines$/.exec(p))) {
      const inv = fx.invoices.find((i) => i.id === m![1]);
      return inv ? list(inv.lines.data) : err(404, 'resource_missing', `No such invoice: '${m[1]}'`);
    }
    if ((m = /^\/v1\/billing\/meters\/([^/]+)$/.exec(p))) {
      const meter = fx.meters.find((x) => x.id === m![1]);
      return meter ? { status: 200, body: meter } : err(404, 'resource_missing', `No such meter: '${m[1]}'`);
    }
    // Every paid invoice was paid by one payment, and none was refunded.
    if (p === '/v1/balance_transactions') return list([]);
    if (p === '/v1/invoice_payments') return list(fx.invoices.filter((i) => i.status === 'paid').map((i) => ({ id: `inpay_${i.id}`, object: 'invoice_payment', invoice: i.id, status: 'paid', payment: { type: 'payment_intent', payment_intent: `pi_${i.id}` } })));
    if (p === '/v1/customers') return list(fx.customers);
    if ((m = /^\/v1\/customers\/([^/]+)$/.exec(p))) {
      const c = fx.customers.find((x) => x.id === m![1]);
      return c ? { status: 200, body: c } : err(404, 'resource_missing', `No such customer: '${m[1]}'`);
    }
    if (p === '/v1/subscriptions') return list(fx.subscriptions.filter((s) => !q.get('customer') || s.customer === q.get('customer')));
    if (p === '/v1/billing/meters') return list(fx.meters);
    return err(404, 'resource_missing', `Unrecognized request URL (GET: ${p})`);
  });
  return {
    ...server,
    load: (f) => { fx = f; },
    writes: () => server.requests.filter((r) => r.method !== 'GET'),
  };
}

// ------------------------------------------------------------------ PostHog query API emulator

export async function startPostHogEmulator(events: readonly PostHogEvent[], projectId: string, apiKey: string): Promise<LocalServer> {
  const from = ms(EXPORT_RANGE.from);
  const to = ms(EXPORT_RANGE.to);
  // ORDER BY uuid; a twice-stored capture keeps its storage order.
  const rows = events.filter((e) => ms(e.timestamp) >= from && ms(e.timestamp) < to)
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (a.e.uuid < b.e.uuid ? -1 : a.e.uuid > b.e.uuid ? 1 : a.i - b.i))
    .map(({ e }) => [e.uuid, e.event, e.timestamp, e.properties.account, e.properties.internal ?? null]);
  return serve((req, url, body) => {
    if (bearer(req) !== apiKey) return { status: 401, body: { detail: 'Invalid personal API key.' } };
    if (req.method !== 'POST' || url.pathname !== `/api/projects/${projectId}/query`) return { status: 404, body: { detail: 'Not found.' } };
    const query = (JSON.parse(body) as { query?: { kind?: string; query?: string } }).query;
    const offset = Number(/OFFSET (\d+)$/.exec(query?.query ?? '')?.[1] ?? -1);
    if (query?.kind !== 'HogQLQuery' || offset < 0 || query.query !== posthogQuery(offset)) {
      return { status: 400, body: { type: 'validation_error', detail: 'The emulator answers only the query exportPostHog sends (adapters.ts).' } };
    }
    const results = rows.slice(offset, offset + POSTHOG_PAGE);
    return { status: 200, body: { columns: ['uuid', 'event', 'timestamp', 'properties.account', 'properties.internal'], results, hasMore: offset + POSTHOG_PAGE < rows.length } };
  });
}

// ------------------------------------------------------------------ Trigger.dev runs API emulator

export async function startTriggerEmulator(runs: readonly TriggerRun[], apiKey: string): Promise<LocalServer> {
  // Newest first, as the API lists them.
  const sorted = [...runs].sort((a, b) => ms(b.createdAt) - ms(a.createdAt) || b.id.localeCompare(a.id));
  return serve((req, url) => {
    if (bearer(req) !== apiKey) return { status: 401, body: { error: 'Invalid API key' } };
    if (req.method !== 'GET' || url.pathname !== '/api/v1/runs') return { status: 404, body: { error: 'Not found' } };
    const q = url.searchParams;
    const size = Math.min(100, Number(q.get('page[size]') ?? 25));
    const from = q.get('filter[createdAt][from]');
    const to = q.get('filter[createdAt][to]');
    const matching = sorted.filter((r) => (!from || ms(r.createdAt) >= ms(from)) && (!to || ms(r.createdAt) < ms(to)));
    const after = q.get('page[after]');
    const start = after ? matching.findIndex((r) => r.id === after) + 1 : 0;
    const data = matching.slice(start, start + size);
    const more = start + size < matching.length;
    return { status: 200, body: { data, pagination: more ? { next: data.at(-1)!.id } : {} } };
  });
}

// ------------------------------------------------------------------ QuestDB stand-in (no Docker)

type Value = string | number;
interface Row { [col: string]: Value }

/** Parses the subset of the InfluxDB line protocol the loader writes: tags, string/integer/float/timestamp fields, ns time. */
function parseIlp(text: string, tables: Map<string, Row[]>): void {
  for (const line of text.split('\n')) {
    if (!line) continue;
    const m = /^([^, ]+)((?:,[^, =]+=[^, ]+)*) (.+) (\d+)$/.exec(line);
    if (!m) throw new Error(`bad ILP line: ${line.slice(0, 80)}`);
    const row: Row = { timestamp: Number(BigInt(m[4]!) / 1_000_000n) };
    for (const t of m[2]!.split(',').slice(1)) { const [k, v] = t.split('='); row[k!] = v!; }
    for (const f of m[3]!.match(/[^,=]+=("[^"]*"|[^,]+)/g) ?? []) {
      const i = f.indexOf('=');
      const v = f.slice(i + 1);
      row[f.slice(0, i)] = v.startsWith('"') ? v.slice(1, -1) : /[it]$/.test(v) ? Number(v.slice(0, -1)) : Number(v);
    }
    const name = m[1]!;
    if (!tables.has(name)) tables.set(name, []);
    tables.get(name)!.push(row);
  }
}

const qdbTime = (t: number) => new Date(t).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const csv = (cols: string[], rows: Value[][]) => [cols.map((c) => `"${c}"`).join(','), ...rows.map((r) => r.map((v) => (typeof v === 'string' ? `"${v}"` : String(v))).join(','))].join('\n') + '\n';

export async function startQuestDbStandIn(): Promise<LocalServer> {
  const tables = new Map<string, Row[]>();
  const inRange = (r: Row) => (r.timestamp as number) >= ms(EXPORT_RANGE.from) && (r.timestamp as number) < ms(EXPORT_RANGE.to);
  const byKey = (k: string) => (a: Row, b: Row) => String(a[k]).localeCompare(String(b[k]));
  return serve((req, url, body) => {
    if (req.method === 'POST' && url.pathname === '/write') { parseIlp(body, tables); return { status: 204, body: '', type: 'text/plain' }; }
    const sql = url.searchParams.get('query') ?? '';
    const t = (name: string) => tables.get(name) ?? [];
    if (url.pathname === '/exec') {
      const m = /^select count\(\) from (\w+)$/i.exec(sql);
      if (!m) return { status: 400, body: { error: 'the stand-in answers only count() queries on /exec' } };
      return { status: 200, body: { dataset: [[t(m[1]!).length]], count: 1 } };
    }
    if (url.pathname !== '/exp') return { status: 404, body: { error: 'not found' } };
    if (sql === QUESTDB_QUERIES.batches) {
      return { status: 200, type: 'text/csv', body: csv(['batch_id', 'tenant', 'row_count', 'timestamp'], t('ingest_log').filter(inRange).sort(byKey('batch_id')).map((r) => [r.batch_id!, r.tenant!, r.row_count!, qdbTime(r.timestamp as number)])) };
    }
    if (sql === QUESTDB_QUERIES.stored) {
      const n = new Map<string, number>();
      for (const r of t('tenant_metrics')) n.set(String(r.tenant), (n.get(String(r.tenant)) ?? 0) + 1);
      return { status: 200, type: 'text/csv', body: csv(['tenant', 'n'], [...n].sort(([a], [b]) => a.localeCompare(b))) };
    }
    if (sql === QUESTDB_QUERIES.storage) {
      return { status: 200, type: 'text/csv', body: csv(['snapshot_id', 'tenant', 'gb_hundredths', 'hours', 'timestamp'], t('storage_snapshots').filter(inRange).sort(byKey('snapshot_id')).map((r) => [r.snapshot_id!, r.tenant!, r.gb_hundredths!, r.hours!, qdbTime(r.timestamp as number)])) };
    }
    return { status: 400, body: { error: 'the stand-in answers only the queries exportQuestDb sends (adapters.ts)' } };
  });
}
