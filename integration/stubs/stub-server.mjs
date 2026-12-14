/**
 * Stand-ins for every outside service the hub calls, so an integration run never sends a request off this machine.
 *
 * Inside the compose network this container answers, over TLS, to the names the hub dials: api.stripe.com,
 * api.resend.com and hooks.slack.com (network aliases). The certificate is signed by a CA made fresh for each run
 * (run.mjs), which only the hub container trusts (NODE_EXTRA_CA_CERTS). The hub, Postgres and this container sit on
 * an internal network with no route out: if a call slipped past the aliases, it would fail, not leave.
 *
 * Every request is recorded. Tests read them from the control API (plain HTTP, port 9000, published on 127.0.0.1
 * through the gateway):
 *   GET /requests?host=api.resend.com   what arrived, oldest first (filter by host, optional)
 *   GET /healthz
 *
 * Stripe is read-only: any write but the OAuth token exchange is answered 405 and flagged (`write: true`), so a test
 * can assert none ever arrived. Node built-ins only: it runs in the hub image, which has no npm.
 */
import { createServer as createHttps } from 'node:https';
import { createServer as createHttp } from 'node:http';
import { readFileSync } from 'node:fs';

const requests = [];
const record = (r) => { requests.push({ ...r, at: new Date().toISOString(), seq: requests.length + 1 }); };

/** The previous calendar month (UTC), as Stripe timestamps: the period a scan made today reconciles. */
function lastMonth() {
  const now = new Date();
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1) / 1000;
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
  return { start, end };
}

// ------------------------------------------------------------------ Stripe
// One customer, one metered invoice line: the meter counted 1,300 units, the invoice billed 1,250 at 0.20 USD. The
// same shapes as apps/hub/test/hosted-scan.test.ts, dated to last month so a scan run now sees them.
const oauth = { generation: 0, valid: new Set() };
function stripe(method, url, auth, body) {
  const { start, end } = lastMonth();
  if (url.pathname === '/v1/oauth/token' && method === 'POST') {
    if (!/^Bearer (sk|rk)_test_/.test(auth)) return [401, { error: 'invalid_client' }];
    const form = new URLSearchParams(body);
    const ok = form.get('grant_type') === 'authorization_code' ? form.get('code') === 'ac_integration' : oauth.valid.has(form.get('refresh_token') ?? '');
    if (!ok) return [400, { error: 'invalid_grant', error_description: 'This grant is no longer valid' }];
    oauth.generation++;
    oauth.valid.clear();
    oauth.valid.add(`rt_it_${oauth.generation}`);
    return [200, { access_token: `at_it_${oauth.generation}`, refresh_token: `rt_it_${oauth.generation}`, livemode: false, stripe_user_id: 'acct_integration', scope: 'read_only', token_type: 'bearer' }];
  }
  if (method !== 'GET') return [405, { error: { message: 'The integration stub refuses writes to Stripe' } }];
  if (!/^Bearer (rk_test_|at_it_)/.test(auth)) return [401, { error: { message: 'Invalid API key' } }];
  switch (url.pathname) {
    case '/v1/invoices':
      return [200, { data: [{ id: 'in_it', customer: 'cus_it', currency: 'usd', status: 'paid', created: end + 3600, livemode: false, status_transitions: { finalized_at: end + 3600 },
        lines: { data: [{ id: 'il_it', amount: 25000, quantity: 1250, period: { start, end }, pricing: { price_details: { price: 'price_metered' } }, parent: { subscription_item_details: { proration: false } } }], has_more: false } }], has_more: false }];
    case '/v1/prices/price_metered':
      return [200, { id: 'price_metered', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '20', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_it' } }];
    case '/v1/billing/meters/mtr_it':
      return [200, { id: 'mtr_it', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } }];
    case '/v1/billing/meters/mtr_it/event_summaries':
      return [200, { data: [{ id: 's', aggregated_value: 1300 }], has_more: false }];
    default:
      return [404, { error: { message: `No such resource: ${url.pathname}` } }];
  }
}

// ------------------------------------------------------------------ Resend
function resend(method, url, auth) {
  if (method !== 'POST' || url.pathname !== '/emails') return [404, { message: 'not found' }];
  if (!/^Bearer re_/.test(auth)) return [401, { message: 'API key is invalid' }];
  return [200, { id: `email_${requests.length}` }];
}

// ------------------------------------------------------------------ Slack
// A webhook whose last path part starts with "fail" answers 500, as Slack does when a webhook is broken.
function slack(method, url) {
  if (method !== 'POST' || !url.pathname.startsWith('/services/')) return [404, 'no_service'];
  if (url.pathname.split('/').at(-1).startsWith('fail')) return [500, 'internal_error'];
  return [200, 'ok'];
}

const tls = { key: readFileSync('/certs/stub.key'), cert: readFileSync('/certs/stub.crt') };
createHttps(tls, (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    const url = new URL(req.url, `https://${host}`);
    const auth = req.headers.authorization ?? '';
    const handler = host === 'api.stripe.com' ? stripe : host === 'api.resend.com' ? resend : host === 'hooks.slack.com' ? slack : null;
    const [status, out] = handler ? handler(req.method, url, auth, body) : [421, { error: `the stub does not serve ${host}` }];
    const write = host === 'api.stripe.com' && req.method !== 'GET' && url.pathname !== '/v1/oauth/token';
    let parsed = body;
    try { parsed = body ? JSON.parse(body) : null; } catch { /* form or text: kept as sent */ }
    record({ host, method: req.method, path: url.pathname, query: url.search, auth, contentType: req.headers['content-type'] ?? null, body: parsed, status, write });
    res.writeHead(status, { 'Content-Type': typeof out === 'string' ? 'text/plain' : 'application/json' });
    res.end(typeof out === 'string' ? out : JSON.stringify(out));
  });
}).listen(443, '0.0.0.0');

createHttp((req, res) => {
  const url = new URL(req.url, 'http://control');
  if (url.pathname === '/healthz') { res.end('ok'); return; }
  if (url.pathname === '/requests') {
    const host = url.searchParams.get('host');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(host ? requests.filter((r) => r.host === host) : requests));
    return;
  }
  res.writeHead(404).end();
}).listen(9000, '0.0.0.0');

process.stdout.write('stubs ready\n');
process.on('SIGTERM', () => process.exit(0));
