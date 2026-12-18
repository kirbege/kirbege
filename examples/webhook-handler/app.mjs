// A Stripe webhook handler written the way `kirbege stripe webhooks` checks for, with no dependencies.
// Run it: STRIPE_WEBHOOK_SECRET=whsec_test node app.mjs   (add NAIVE=1 to see every mistake the checks catch)
//
//   POST /webhooks             the endpoint Stripe calls
//   GET  /test/state           test only: what the handler did (paid invoices, subscription status)
//   POST /test/reset           test only: back to a clean state
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const SECRET = process.env.STRIPE_WEBHOOK_SECRET;
const NAIVE = process.env.NAIVE === '1';
const TOLERANCE_S = 300;

let state;
const reset = () => { state = { paidInvoices: 0, invoiceIds: [], subscriptions: {} }; };
reset();
const seenEvents = new Set();          // in production: a table with a unique event ID
const subscriptionAsOf = {};           // last applied event time per subscription

function verify(raw, header) {
  const parts = Object.fromEntries(String(header ?? '').split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - t) > TOLERANCE_S) return false;                 // replays
  const expected = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex'); // the raw bytes
  return expected.length === parts.v1.length && timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}

function handle(event) {
  if (!NAIVE && seenEvents.has(event.id)) return;                                     // at-least-once delivery
  seenEvents.add(event.id);
  const o = event.data?.object ?? {};
  if (event.type === 'invoice.paid') {
    state.paidInvoices += 1;
    state.invoiceIds.push(o.id);
  } else if (event.type === 'customer.subscription.updated') {
    if (!NAIVE && (subscriptionAsOf[o.id] ?? 0) > event.created) return;            // an older update, late
    subscriptionAsOf[o.id] = event.created;
    state.subscriptions[o.id] = o.status;
  } else if (NAIVE) {
    throw new Error(`unhandled event type ${event.type}`);                           // the 400 that gets endpoints disabled
  }
}

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/test/state') return send(200, state);
    if (req.method === 'POST' && req.url === '/test/reset') { reset(); seenEvents.clear(); for (const k in subscriptionAsOf) delete subscriptionAsOf[k]; return send(200, {}); }
    if (req.method !== 'POST' || req.url !== '/webhooks') return send(404, {});
    if (!NAIVE && !verify(raw, req.headers['stripe-signature'])) return send(400, { error: 'bad signature' });
    try {
      handle(JSON.parse(raw));
      send(200, { received: true });
    } catch (err) {
      send(400, { error: err.message });
    }
  });
}).listen(Number(process.env.PORT ?? 4242), () => console.log(`listening on ${server.address().port}`)); // PORT=0: any free port
