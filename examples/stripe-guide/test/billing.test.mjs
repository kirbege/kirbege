// The app's own tests (node:test), with billing assertions. Run them under the recording server:
//
//   npx kirbege record --config billing-tests.yml --forward http://127.0.0.1:12112 -- node --test
//
// The official Stripe SDK is pointed at the recorder. Meter events are recorded and answered as Stripe answers
// them; every other call of the guide (meter, price, customer, subscription, invoice preview) is forwarded to
// stripe-mock. Each test starts a fresh session, injects the failure it is about, drives the app code, and asks
// Kirbege what Stripe would bill. Nothing reaches Stripe.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import Stripe from 'stripe';
import { previewInvoice, reportTokens, setUpBilling } from '../src/billing.mjs';

const recorder = new URL(process.env.KIRBEGE_RECORDER_URL ?? '');
// The key is a placeholder that stripe-mock accepts; no real key is needed. A short timeout, so a request the recorder leaves unanswered is given up on in a second, not the SDK's 80.
const stripe = new Stripe('sk_test_123', { host: recorder.hostname, port: Number(recorder.port), protocol: 'http', timeout: 1000 });

/** Calls a recorder control endpoint. This is the whole client. */
async function kirbege(method, path, body) {
  const res = await fetch(new URL(path, recorder), { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return res.json();
}
const faults = (f) => kirbege('POST', '/__kirbege/reset', f);
const outcomes = async () => (await kirbege('GET', '/__kirbege/requests')).requests.map((r) => r.outcome);

async function assertBilled(expect) {
  const result = await kirbege('POST', '/__kirbege/expect', { expect });
  assert.ok(result.passed, `\n${result.report}`);
}

/** Like a request handler: a usage report that fails is logged and the request is served anyway. That is how usage
 *  is lost without anyone noticing, and what the billing assertions are for. */
async function serve(usage) {
  try {
    await reportTokens(stripe, usage, { backoffMs: 10 });
  } catch (err) {
    console.error(`usage report failed (logged, request served): ${usage.customerId} ${usage.requestId}: ${err.message}`);
  }
}

beforeEach(() => faults({}));

test('the guide, end to end: 3,000 tokens are billed 1.20 USD', async () => {
  const { customer, subscription } = await setUpBilling(stripe, { name: 'Jenny Rosen', email: 'jenny.rosen@example.com' });
  await serve({ customerId: customer.id, requestId: 'req_1', tokens: 3000 });
  const invoice = await previewInvoice(stripe, subscription.id);
  assert.equal(invoice.object, 'invoice'); // stripe-mock's fixture: the amount is asserted below, by Kirbege
  await assertBilled({ customers: { [customer.id]: { usage: 3000, total: '1.20' } }, events: { counted: 1 } });
});

test('a lost response is retried and billed once', async () => {
  await faults({ loseResponses: [1] }); // Stripe takes request 1; the response never arrives
  await serve({ customerId: 'cus_demo_a', requestId: 'req_1', tokens: 250 });
  await assertBilled({ customers: { cus_demo_a: { usage: 250, total: '0.12' } } });
  assert.deepEqual(await outcomes(), ['lost', 'replayed']); // the SDK retried with the same Idempotency-Key
});

test('a retry after the SDK gave up is billed once', async () => {
  await faults({ loseResponses: [1, 2, 3] }); // Stripe takes request 1, and no attempt of the SDK gets an answer
  await serve({ customerId: 'cus_demo_a', requestId: 'req_1', tokens: 250 });
  await serve({ customerId: 'cus_demo_a', requestId: 'req_2', tokens: 50 });
  await assertBilled({ customers: { cus_demo_a: { usage: 300, total: '0.12' } }, events: { counted: 2 } });
});

test('usage that was rate limited is sent again, not dropped', async () => {
  await faults({ rateLimitRequests: [1, 2] }); // 429 twice: the SDK does not retry these
  await serve({ customerId: 'cus_demo_a', requestId: 'req_1', tokens: 100 });
  await assertBilled({ customers: { cus_demo_a: { usage: 100, total: '0.04' } } });
  assert.deepEqual(await outcomes(), ['rate_limited', 'rate_limited', 'recorded']);
});

test('a 503 and a timeout are retried', async () => {
  await faults({ failRequests: [1], timeoutRequests: [3] });
  await serve({ customerId: 'cus_demo_a', requestId: 'req_1', tokens: 100 });
  await serve({ customerId: 'cus_demo_a', requestId: 'req_2', tokens: 100 });
  await assertBilled({ customers: { cus_demo_a: { usage: 200, total: '0.08' } }, events: { counted: 2, rejected: 0 } });
});

test('two customers with the same request ID are both billed', async () => {
  await serve({ customerId: 'cus_demo_a', requestId: 'req_1', tokens: 100 });
  await serve({ customerId: 'cus_demo_b', requestId: 'req_1', tokens: 500 });
  await assertBilled({ customers: { cus_demo_a: { usage: 100, total: '0.04' }, cus_demo_b: { usage: 500, total: '0.20' } } });
});
