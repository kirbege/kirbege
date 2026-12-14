#!/usr/bin/env node
// End to end in Stripe TEST mode: credit notes, from the credit notes Stripe issues to what Kirbege reads and
// reports. Takes under a minute.
//
//   STRIPE_SECRET_KEY=sk_test_... node scripts/verify/stripe-credit-notes.mjs run [--keep]
//
// Makes one test customer with a 10.00 USD invoice (an invoice item, sent, not charged), credits 3.00 before payment,
// marks it paid out of band, and credits 2.00 after payment. Then checks:
//   - the invoice's pre_payment_credit_notes_amount (300) and post_payment_credit_notes_amount (200), the two fields
//     the reader uses instead of the credit notes API;
//   - Kirbege's Stripe reader (fetchStripeInvoices, GET only) puts 500 in creditNotesMinor and keeps the lines
//     adding up to the invoice total;
//   - the engine reports one credit_note finding of 5.00 USD, to investigate.
//
// Safety: only sk_test_ / rk_test_ keys; every object Stripe returns is checked for livemode=false; the key is never
// printed. Kirbege itself only reads; this script writes to set the test up, and unless --keep deletes the test
// customer and deactivates the product. Needs `npm run build` first.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = process.env.STRIPE_SECRET_KEY ?? '';
if (!/^(sk|rk)_test_/.test(KEY)) { console.error('Refusing: STRIPE_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_).'); process.exit(2); }
if (process.argv[2] !== 'run') { console.error('usage: run [--keep]'); process.exit(2); }
const redact = (s) => String(s).split(KEY).join('[REDACTED]');

function form(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v && typeof v === 'object') form(v, key, out); else out.push([key, String(v)]);
  }
  return out;
}
function assertTest(json) {
  if (json && typeof json === 'object') {
    if (json.livemode === true) throw new Error('Stripe returned a live-mode object: stopping.');
    for (const v of Object.values(json)) if (v && typeof v === 'object') assertTest(v);
  }
}
async function api(method, path, params = {}) {
  const body = new URLSearchParams(form(params));
  const url = `https://api.stripe.com${path}${method === 'GET' && body.size ? `?${body}` : ''}`;
  const res = await fetch(url, { method, headers: { Authorization: `Bearer ${KEY}`, ...(method !== 'GET' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, ...(method !== 'GET' ? { body } : {}) });
  const json = await res.json();
  if (res.status >= 300) throw new Error(redact(`${method} ${path} -> ${res.status}: ${JSON.stringify(json.error ?? json)}`));
  assertTest(json);
  return json;
}

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); };
const made = {};

try {
  const tag = Date.now().toString(36);
  const customer = await api('POST', '/v1/customers', { name: `Kirbege e2e ${tag}`, email: 'e2e@example.com', description: 'kirbege verify: stripe-credit-notes' });
  made.customer = customer.id;
  const product = await api('POST', '/v1/products', { name: `Kirbege e2e ${tag}` });
  made.product = product.id;
  const invoice = await api('POST', '/v1/invoices', { customer: customer.id, collection_method: 'send_invoice', days_until_due: 30, auto_advance: 'false', pending_invoice_items_behavior: 'exclude' });
  await api('POST', '/v1/invoiceitems', { customer: customer.id, invoice: invoice.id, currency: 'usd', price_data: { currency: 'usd', product: product.id, unit_amount: 1000 }, quantity: 1 });
  await api('POST', `/v1/invoices/${invoice.id}/finalize`, { auto_advance: 'false' });
  await api('POST', '/v1/credit_notes', { invoice: invoice.id, lines: [{ type: 'custom_line_item', description: 'e2e: before payment', quantity: 1, unit_amount: 300 }] });
  await api('POST', `/v1/invoices/${invoice.id}/pay`, { paid_out_of_band: 'true' });
  await api('POST', '/v1/credit_notes', { invoice: invoice.id, lines: [{ type: 'custom_line_item', description: 'e2e: after payment', quantity: 1, unit_amount: 200 }], out_of_band_amount: 200 });
  console.log(`Test mode: customer ${customer.id}, invoice ${invoice.id} for 10.00 USD, credited 3.00 before and 2.00 after payment.`);

  // ---- The two fields the reader depends on ----
  const raw = await api('GET', `/v1/invoices/${invoice.id}`);
  check('The invoice has pre_payment_credit_notes_amount 300 and post_payment_credit_notes_amount 200', raw.pre_payment_credit_notes_amount === 300 && raw.post_payment_credit_notes_amount === 200, `pre ${raw.pre_payment_credit_notes_amount}, post ${raw.post_payment_credit_notes_amount}`);
  check('Credit notes leave the invoice total as it was (1000)', raw.total === 1000, `total ${raw.total}`);

  // ---- Kirbege's reader (GET only) and engine ----
  const { StripeClient, fetchStripeInvoices } = await import(join(ROOT, 'packages/stripe/dist/index.js'));
  const { reconcileRevenue } = await import(join(ROOT, 'packages/core/dist/index.js'));
  const created = new Date(raw.created * 1000);
  const period = { start: new Date(Date.UTC(created.getUTCFullYear(), created.getUTCMonth(), 1)).toISOString(), end: new Date(Date.UTC(created.getUTCFullYear(), created.getUTCMonth() + 1, 1)).toISOString() };
  const fetched = await fetchStripeInvoices(new StripeClient(KEY), [customer.id], period, []);
  const n = fetched.invoices.find((i) => i.id === invoice.id);
  check('The reader puts 500 in creditNotesMinor', n?.creditNotesMinor === 500, `creditNotesMinor ${n?.creditNotesMinor}`);
  check('The reader\'s lines still add up to the invoice total', n && n.lines.reduce((s, l) => s + l.amountMinor, 0) === n.totalMinor, n ? `lines ${n.lines.reduce((s, l) => s + l.amountMinor, 0)}, total ${n.totalMinor}` : 'not read');
  const report = reconcileRevenue({
    period, plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum', detectedAt: new Date().toISOString(),
    usage: [{ id: 'e1', customer: customer.id, quantity: '0', timestamp: period.start }], invoices: fetched.invoices, invoicesSource: 'Stripe invoices (test)',
  });
  const cn = report.discrepancies.find((d) => d.cause === 'credit_note');
  check('The engine reports one credit_note finding of 5.00 USD, to investigate', cn?.confidence === 'investigate' && cn?.impact.amount === '5.00', cn ? `${cn.confidence} ${cn.impact.amount}` : report.discrepancies.map((d) => d.cause).join(', ') || 'no findings');
} catch (e) {
  console.error(redact(e.message));
  results.push(false);
} finally {
  if (!process.argv.includes('--keep')) {
    if (made.customer) await api('DELETE', `/v1/customers/${made.customer}`).catch(() => {});
    if (made.product) await api('POST', `/v1/products/${made.product}`, { active: 'false' }).catch(() => {});
    if (made.customer) console.log('Cleaned up: deleted the test customer, deactivated the product.');
  }
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks passed (Stripe credit notes end to end, ${new Date().toISOString().slice(0, 10)}).`);
process.exit(failed ? 1 : 0);
