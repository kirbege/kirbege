#!/usr/bin/env node
// Re-runs the Stripe checks behind docs/stripe-verification.md, "Draft invoices and price changes" (roadmap V8, V2),
// in Stripe TEST mode, and asserts every result recorded there. Then runs `kirbege assure` on the same account
// and checks the amounts it reports. Takes about 10 minutes (test clocks and meter aggregation are slow).
//
//   STRIPE_SECRET_KEY=sk_test_... node scripts/verify/stripe-drafts-price-change.mjs run [--keep]
//   node scripts/verify/stripe-drafts-price-change.mjs cleanup        # if a run was stopped part way
//
// Safety: only sk_test_ / rk_test_ keys; every object Stripe returns is checked for livemode=false; the key is
// never printed (errors are redacted) and never written. It creates two test clocks (4 customers), a meter, a
// product and two prices; cleanup deletes the clocks (and their customers) and deactivates the rest.
// State: .kirbege-env/stripe-v2-v8/ (mode 700, git-ignored). Needs `npm run build` first.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = process.env.STRIPE_SECRET_KEY ?? '';
if (!/^(sk|rk)_test_/.test(KEY)) { console.error('Refusing: STRIPE_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_).'); process.exit(2); }
const DIR = join(ROOT, '.kirbege-env/stripe-v2-v8');
mkdirSync(DIR, { recursive: true }); chmodSync(DIR, 0o700);
const STATE = join(DIR, 'state.json');
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {};
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });
const redact = (s) => String(s).split(KEY).join('[REDACTED]');

// ---- Stripe API (form-encoded), test mode only ------------------------------------------------------------------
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
const unix = (iso) => Math.floor(Date.parse(iso) / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function advance(clock, to) {
  await api('POST', `/v1/test_helpers/test_clocks/${clock}/advance`, { frozen_time: unix(to) });
  for (let i = 0; i < 150; i++) {
    const c = await api('GET', `/v1/test_helpers/test_clocks/${clock}`);
    if (c.status === 'ready') return;
    if (c.status === 'internal_failure') throw new Error('test clock internal_failure');
    await sleep(2000);
  }
  throw new Error('test clock not ready after 5 minutes');
}
const meterEvent = (customer, value, at) => api('POST', '/v1/billing/meter_events', { event_name: state.eventName, timestamp: unix(at), identifier: `bc-${customer}-${at}-${value}`, payload: { stripe_customer_id: customer, value: String(value) } });
async function meterTotal(customer, start, end) {
  const s = await api('GET', `/v1/billing/meters/${state.meter}/event_summaries`, { customer, start_time: unix(start), end_time: unix(end) });
  return s.data.reduce((n, d) => n + Number(d.aggregated_value), 0);
}
/** Meter aggregation is asynchronous: wait until the meter shows `want` (up to 5 minutes). */
async function waitMeter(customer, start, end, want) {
  for (let i = 0; i < 60; i++) { if ((await meterTotal(customer, start, end)) === want) return true; await sleep(5000); }
  return false;
}
async function invoicesOf(customer) {
  const list = await api('GET', '/v1/invoices', { customer, limit: 20 });
  const out = [];
  for (const inv of list.data) {
    const lines = await api('GET', `/v1/invoices/${inv.id}/lines`, { limit: 100 });
    out.push({ ...inv, lines: lines.data.map((l) => ({ amount: l.amount, quantity: l.quantity, price: l.pricing?.price_details?.price ?? l.price?.id ?? null })) });
  }
  return out;
}
const cycle = (invs) => invs.find((i) => i.billing_reason === 'subscription_cycle');
const on = (inv, price) => (inv?.lines ?? []).filter((l) => l.price === price).reduce((a, l) => ({ quantity: a.quantity + (l.quantity ?? 0), amount: a.amount + l.amount }), { quantity: 0, amount: 0 });

// ---- Checks -----------------------------------------------------------------------------------------------------
const results = [];
function check(name, ok, detail = '') { results.push({ name, ok }); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const VARIANTS = ['create_prorations', 'none', 'always_invoice'];

async function setup() {
  if (state.clock) throw new Error('A previous run left objects behind: run `cleanup` first.');
  state.tag = Date.now().toString(36);
  state.eventName = `bc_v2_${state.tag}`;
  state.clock = (await api('POST', '/v1/test_helpers/test_clocks', { frozen_time: unix('2027-01-01T00:00:00Z'), name: `Kirbege V2/V8 ${state.tag}` })).id; save();
  state.meter = (await api('POST', '/v1/billing/meters', { display_name: `Kirbege V2 ${state.tag}`, event_name: state.eventName, default_aggregation: { formula: 'sum' }, value_settings: { event_payload_key: 'value' }, customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' } })).id; save();
  state.product = (await api('POST', '/v1/products', { name: `Kirbege V2 units ${state.tag}` })).id; save();
  const price = (cents, nick) => api('POST', '/v1/prices', { product: state.product, currency: 'usd', unit_amount_decimal: cents, nickname: nick, recurring: { interval: 'month', usage_type: 'metered', meter: state.meter } });
  state.priceA = (await price('10', 'A 10c')).id; state.priceB = (await price('20', 'B 20c')).id; save();
  state.customers = {};
  for (const v of VARIANTS) {
    const c = await api('POST', '/v1/customers', { name: `Kirbege V2 ${v}`, email: `v2-${v.replace(/_/g, '-')}@example.com`, test_clock: state.clock, metadata: { variant: v } });
    const sub = await api('POST', '/v1/subscriptions', { customer: c.id, collection_method: 'send_invoice', days_until_due: 30, items: { 0: { price: state.priceA } } });
    state.customers[v] = { id: c.id, sub: sub.id, item: sub.items.data[0].id }; save();
  }
  console.log(`Set up test clock ${state.clock}, meter ${state.meter}, 3 customers.`);
}

async function january() {
  const C = state.customers;
  const JAN = ['2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'];
  await advance(state.clock, '2027-01-06T00:00:00Z');
  for (const v of VARIANTS) await meterEvent(C[v].id, 100, '2027-01-05T12:00:00Z');
  for (const v of VARIANTS) await waitMeter(C[v].id, ...JAN, 100);
  await advance(state.clock, '2027-01-15T00:00:00Z');
  for (const v of VARIANTS) await api('POST', `/v1/subscriptions/${C[v].sub}`, { proration_behavior: v, items: { 0: { id: C[v].item, price: state.priceB } } });
  await advance(state.clock, '2027-01-21T00:00:00Z');
  for (const v of VARIANTS) await meterEvent(C[v].id, 200, '2027-01-20T12:00:00Z');
  for (const v of VARIANTS) await waitMeter(C[v].id, ...JAN, 300);
  console.log('Sent 100 units on 5 January and 200 on 20 January; the price changed from A to B on 15 January.');

  // V8: the period's invoice is a draft that finalizes one hour after it is created.
  await advance(state.clock, '2027-02-01T00:00:30Z');
  const cp = C.create_prorations.id;
  let draft = cycle(await invoicesOf(cp));
  check('V8: the period invoice is created as a draft', draft?.status === 'draft', draft?.status);
  check('V8: it finalizes automatically one hour after it is created', draft?.auto_advance === true && draft?.automatically_finalizes_at - draft?.created === 3600, `${draft?.automatically_finalizes_at - draft?.created}s`);
  // Usage sent while the invoice is a draft: the meter counts it; the draft's lines wait until finalization.
  await meterEvent(cp, 50, '2027-01-25T12:00:00Z');
  check('V8: usage sent during the draft reaches the meter', await waitMeter(cp, ...JAN, 350));
  draft = cycle(await invoicesOf(cp));
  check('V8: the draft\'s lines do not change before it finalizes', on(draft, state.priceB).quantity === 200, `B quantity ${on(draft, state.priceB).quantity}`);
  await advance(state.clock, '2027-02-01T01:30:00Z');
  const fin = cycle(await invoicesOf(cp));
  check('V8: the invoice finalized at automatically_finalizes_at', fin?.status !== 'draft' && fin?.status_transitions?.finalized_at === draft?.automatically_finalizes_at, fin?.status);
  check('V8: usage sent during the draft is billed on it when it finalizes', on(fin, state.priceB).quantity === 250, `B quantity ${on(fin, state.priceB).quantity}`);

  // V2: the part before the change, per proration behavior.
  check('V2 create_prorations: 100 × A (a proration line) and 250 × B on the period invoice', same(on(fin, state.priceA), { quantity: 100, amount: 1000 }) && on(fin, state.priceB).amount === 5000, `A ${JSON.stringify(on(fin, state.priceA))}`);
  const none = cycle(await invoicesOf(C.none.id));
  check('V2 none: only 200 × B; the 100 units before the change are never billed', on(none, state.priceA).amount === 0 && same(on(none, state.priceB), { quantity: 200, amount: 4000 }), `A ${JSON.stringify(on(none, state.priceA))}`);
  const ai = await invoicesOf(C.always_invoice.id);
  const atChange = ai.find((i) => i.billing_reason === 'subscription_update');
  check('V2 always_invoice: an invoice at the change for 100 × A', same(on(atChange, state.priceA), { quantity: 100, amount: 1000 }));
  check('V2 always_invoice: 200 × B on the period invoice', same(on(cycle(ai), state.priceB), { quantity: 200, amount: 4000 }));

  // Usage sent after finalization: counted by the meter, billed on no invoice.
  await meterEvent(cp, 25, '2027-01-26T12:00:00Z');
  check('Late usage after finalization reaches the meter', await waitMeter(cp, ...JAN, 375));
  check('Late usage after finalization is not added to the finalized invoice', cycle(await invoicesOf(cp))?.total === fin?.total, `total ${fin?.total}`);
}

async function march() {
  // A second clock (Stripe allows 3 customers per clock): usage before a change that reaches the meter after it.
  state.clock2 = (await api('POST', '/v1/test_helpers/test_clocks', { frozen_time: unix('2027-03-01T00:00:00Z'), name: `Kirbege V2 late ${state.tag}` })).id; save();
  const c = await api('POST', '/v1/customers', { name: 'Kirbege V2 late-before-change', email: 'v2-late@example.com', test_clock: state.clock2 });
  const sub = await api('POST', '/v1/subscriptions', { customer: c.id, collection_method: 'send_invoice', days_until_due: 30, items: { 0: { price: state.priceA } } });
  state.customers.late = { id: c.id, sub: sub.id, item: sub.items.data[0].id }; save();
  const MAR = ['2027-03-01T00:00:00Z', '2027-04-01T00:00:00Z'];
  await advance(state.clock2, '2027-03-06T00:00:00Z');
  await meterEvent(c.id, 100, '2027-03-05T12:00:00Z');
  await waitMeter(c.id, ...MAR, 100);
  await advance(state.clock2, '2027-03-10T00:00:00Z');
  await api('POST', `/v1/subscriptions/${sub.id}`, { proration_behavior: 'create_prorations', items: { 0: { id: sub.items.data[0].id, price: state.priceB } } });
  await advance(state.clock2, '2027-03-16T00:00:00Z');
  await meterEvent(c.id, 40, '2027-03-08T12:00:00Z');
  await meterEvent(c.id, 200, '2027-03-15T12:00:00Z');
  check('V2 late: the meter counts all 340 units', await waitMeter(c.id, ...MAR, 340));
  await advance(state.clock2, '2027-04-01T01:30:00Z');
  const inv = cycle(await invoicesOf(c.id));
  check('V2 late: March bills 100 × A and 200 × B; the 40 units before the change, sent after it, are never billed',
    same(on(inv, state.priceA), { quantity: 100, amount: 1000 }) && same(on(inv, state.priceB), { quantity: 200, amount: 4000 }), `A ${JSON.stringify(on(inv, state.priceA))}, B ${JSON.stringify(on(inv, state.priceB))}`);
}

async function assure() {
  const { main } = await import(join(ROOT, 'packages/cli/dist/cli.js'));
  // Test clocks only: Stripe filters a test-clock invoice's `created` by its real creation time, not the clock's.
  const testClockFetch = (url, init) => { const u = new URL(url); if (u.pathname === '/v1/invoices') for (const k of [...u.searchParams.keys()]) if (k.startsWith('created')) u.searchParams.delete(k); return fetch(u.toString(), init); };
  const C = state.customers;
  const run = async (name, period, change, now, ledger) => {
    const dir = join(DIR, name); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: ${state.eventName}, profile: stripe }
plans:
  a: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, stripe: { price: ${state.priceA} } }
  b: { currency: usd, usage: { type: per_unit, unitPrice: "0.20" }, stripe: { price: ${state.priceB} } }
priceChanges: [{ from: "${change}", plan: b }]
assure: { ledger: ledger.csv, period: ${period}, plan: a, usage: stripe, invoices: stripe, failOn: never }
`);
    writeFileSync(join(dir, 'ledger.csv'), `id,customer,quantity,timestamp\n${ledger.map((r, i) => `${name}${i},${r.join(',')}`).join('\n')}\n`);
    let out = ''; let err = '';
    const cwd = process.cwd(); process.chdir(dir);
    try {
      const code = await main(['assure', '-c', 'kirbege.yml', '--json'], { fetch: testClockFetch, stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, now: () => new Date(now), env: process.env });
      if (code > 1) throw new Error(redact(err));
    } finally { process.chdir(cwd); }
    return JSON.parse(out).discrepancies.map((d) => [d.customer, d.confidence, d.impact.amount]).sort();
  };
  const jan = await run('jan', '2027-01', '2027-01-15T00:00:00Z', '2027-02-01T02:00:00Z', [
    [C.create_prorations.id, 100, '2027-01-05T12:00:00Z'], [C.create_prorations.id, 200, '2027-01-20T12:00:00Z'], [C.create_prorations.id, 50, '2027-01-25T12:00:00Z'], [C.create_prorations.id, 25, '2027-01-26T12:00:00Z'],
    [C.none.id, 100, '2027-01-05T12:00:00Z'], [C.none.id, 200, '2027-01-20T12:00:00Z'],
    [C.always_invoice.id, 100, '2027-01-05T12:00:00Z'], [C.always_invoice.id, 200, '2027-01-20T12:00:00Z'],
  ]);
  check('assure, January: confirmed 10.00 for none, 5.00 for create_prorations, nothing for always_invoice',
    same(jan, [[C.create_prorations.id, 'confirmed', '5.00'], [C.none.id, 'confirmed', '10.00']].sort()), JSON.stringify(jan));
  const mar = await run('mar', '2027-03', '2027-03-10T00:00:00Z', '2027-04-01T02:00:00Z', [
    [C.late.id, 100, '2027-03-05T12:00:00Z'], [C.late.id, 40, '2027-03-08T12:00:00Z'], [C.late.id, 200, '2027-03-15T12:00:00Z'],
  ]);
  check('assure, March: confirmed 4.00 (the 40 late units at A)', same(mar, [[C.late.id, 'confirmed', '4.00']]), JSON.stringify(mar));
}

async function cleanup() {
  for (const c of [state.clock, state.clock2]) if (c) await api('DELETE', `/v1/test_helpers/test_clocks/${c}`).catch(() => {});
  if (state.meter) await api('POST', `/v1/billing/meters/${state.meter}/deactivate`).catch(() => {});
  for (const p of [state.priceA, state.priceB]) if (p) await api('POST', `/v1/prices/${p}`, { active: false }).catch(() => {});
  if (state.product) await api('POST', `/v1/products/${state.product}`, { active: false }).catch(() => {});
  rmSync(DIR, { recursive: true, force: true });
  console.log('Cleaned up: deleted the test clocks (and their customers); deactivated the meter, prices and product.');
}

const cmd = process.argv[2];
try {
  if (cmd === 'run') {
    await setup();
    try { await january(); await march(); await assure(); }
    finally { if (!process.argv.includes('--keep')) await cleanup(); }
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed} of ${results.length} checks match docs/stripe-verification.md (run ${new Date().toISOString().slice(0, 10)}).`);
    process.exit(failed ? 1 : 0);
  } else if (cmd === 'cleanup') await cleanup();
  else { console.error('usage: run [--keep] | cleanup'); process.exit(2); }
} catch (e) { console.error(redact(e.message)); process.exit(1); }
