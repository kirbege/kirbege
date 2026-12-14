#!/usr/bin/env node
// Measures what a Stripe invoice bills from a meter with a time window (event_time_window: day or hour), in Stripe
// TEST mode: docs/stripe-verification.md, "Meter time windows on an invoice". The meter summaries were measured
// before; this run puts a metered price and a subscription on such meters and reads the finalized invoice, then
// sends one more event for a window the invoice already billed. Takes about 10 minutes.
//
//   STRIPE_SECRET_KEY=sk_test_... node scripts/verify/stripe-meter-window-invoice.mjs run [--keep]
//   node scripts/verify/stripe-meter-window-invoice.mjs cleanup        # if a run was stopped part way
//
// Safety: only sk_test_ / rk_test_ keys; every object Stripe returns is checked for livemode=false; the key is
// never printed (errors are redacted) and never written. It creates one test clock (2 customers), two meters, a
// product and two prices; cleanup deletes the clock (and its customers) and deactivates the rest.
// State: .kirbege-env/stripe-meter-window/ (mode 700, git-ignored).
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = process.env.STRIPE_SECRET_KEY ?? '';
if (!/^(sk|rk)_test_/.test(KEY)) { console.error('Refusing: STRIPE_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_).'); process.exit(2); }
const DIR = join(ROOT, '.kirbege-env/stripe-meter-window');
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

const WINDOWS = ['day', 'hour'];
let n = 0;
const meterEvent = (w, value, at) => api('POST', '/v1/billing/meter_events', { event_name: state[w].eventName, timestamp: unix(at), identifier: `bc-${state.tag}-${w}-${++n}`, payload: { stripe_customer_id: state[w].customer, value: String(value) } });
async function meterTotal(w, start, end) {
  const s = await api('GET', `/v1/billing/meters/${state[w].meter}/event_summaries`, { customer: state[w].customer, start_time: unix(start), end_time: unix(end) });
  return s.data.reduce((sum, d) => sum + Number(d.aggregated_value), 0);
}
/** Meter aggregation is asynchronous: wait until the meter shows `want` (up to 5 minutes), and say what it shows. */
async function waitMeter(w, start, end, want) {
  let got = NaN;
  for (let i = 0; i < 60; i++) { got = await meterTotal(w, start, end); if (got === want) return got; await sleep(5000); }
  return got;
}
async function usageOn(w, reason = 'subscription_cycle') {
  const list = await api('GET', '/v1/invoices', { customer: state[w].customer, limit: 20 });
  const out = [];
  for (const inv of list.data.filter((i) => i.billing_reason === reason)) {
    const lines = await api('GET', `/v1/invoices/${inv.id}/lines`, { limit: 100 });
    out.push({ id: inv.id, status: inv.status, total: inv.total, periodEnd: inv.period_end, quantity: lines.data.reduce((q, l) => q + (l.quantity ?? 0), 0) });
  }
  return out.sort((x, y) => x.periodEnd - y.periodEnd);
}

const results = [];
function check(name, ok, detail = '') { results.push({ name, ok }); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); }

async function setup() {
  if (state.clock) throw new Error('A previous run left objects behind: run `cleanup` first.');
  state.tag = Date.now().toString(36);
  state.clock = (await api('POST', '/v1/test_helpers/test_clocks', { frozen_time: unix('2027-01-01T00:00:00Z'), name: `Kirbege meter window ${state.tag}` })).id; save();
  state.product = (await api('POST', '/v1/products', { name: `Kirbege meter window units ${state.tag}` })).id; save();
  for (const w of WINDOWS) {
    state[w] = { eventName: `bc_window_${w}_${state.tag}` }; save();
    state[w].meter = (await api('POST', '/v1/billing/meters', { display_name: `Kirbege ${w} window ${state.tag}`, event_name: state[w].eventName, event_time_window: w, default_aggregation: { formula: 'sum' }, value_settings: { event_payload_key: 'value' }, customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' } })).id; save();
    state[w].price = (await api('POST', '/v1/prices', { product: state.product, currency: 'usd', unit_amount_decimal: '100', nickname: `${w} window, 1 USD`, recurring: { interval: 'month', usage_type: 'metered', meter: state[w].meter } })).id; save();
    const c = await api('POST', '/v1/customers', { name: `Kirbege ${w} window`, email: `window-${w}@example.com`, test_clock: state.clock });
    state[w].customer = c.id; save();
    state[w].sub = (await api('POST', '/v1/subscriptions', { customer: c.id, collection_method: 'send_invoice', days_until_due: 30, items: { 0: { price: state[w].price } } })).id; save();
  }
  console.log(`Set up test clock ${state.clock} with a day-window and an hour-window meter, one customer each, 1 USD a unit.`);
}

async function measure() {
  const JAN = ['2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'];
  const FEB = ['2027-02-01T00:00:00Z', '2027-03-01T00:00:00Z'];
  // Three events on 5 January (two in the 10:00 hour), then two on 7 January in different hours, each sent in the
  // order of its timestamp. Without a window the meter would count 28.
  await advance(state.clock, '2027-01-06T00:00:00Z');
  for (const w of WINDOWS) for (const [v, at] of [[3, '2027-01-05T10:00:00Z'], [4, '2027-01-05T10:20:00Z'], [5, '2027-01-05T14:00:00Z']]) { await meterEvent(w, v, at); await sleep(1500); }
  await advance(state.clock, '2027-01-08T00:00:00Z');
  for (const w of WINDOWS) for (const [v, at] of [[7, '2027-01-07T09:00:00Z'], [9, '2027-01-07T10:00:00Z']]) { await meterEvent(w, v, at); await sleep(1500); }
  // The model: one event kept per window (the last to arrive), windows added up.
  const expected = { day: 5 + 9, hour: 4 + 5 + 7 + 9 };
  const counted = {};
  for (const w of WINDOWS) {
    counted[w] = await waitMeter(w, ...JAN, expected[w]);
    check(`${w} window: the meter counts ${expected[w]} for January (28 without a window)`, counted[w] === expected[w], `meter ${counted[w]}`);
  }

  await advance(state.clock, '2027-02-01T00:00:30Z');
  for (const w of WINDOWS) { const d = (await usageOn(w))[0]; console.log(`  ${w} window: draft invoice quantity ${d?.quantity}, total ${d?.total}, status ${d?.status}`); }
  await advance(state.clock, '2027-02-01T01:30:00Z');
  const billed = {};
  for (const w of WINDOWS) {
    const inv = (await usageOn(w))[0];
    billed[w] = inv;
    check(`${w} window: the finalized January invoice bills what the meter counted`, inv?.status !== 'draft' && inv?.quantity === counted[w] && inv?.total === counted[w] * 100, `invoice quantity ${inv?.quantity}, total ${inv?.total}, status ${inv?.status}`);
  }

  // After the invoice is final: one more event for a window it already billed (5 January, 16:00 for the day meter;
  // the 10:00 hour for the hour meter). The model: the meter replaces that window's value, and no invoice adds it.
  for (const [w, at] of [['day', '2027-01-05T16:00:00Z'], ['hour', '2027-01-05T10:40:00Z']]) await meterEvent(w, 100, at).then(() => console.log(`  ${w} window: an event of 100 dated ${at} was accepted after the invoice was final`), (e) => console.log(`  ${w} window: the late event was refused: ${e.message}`));
  const after = { day: 100 + 9, hour: 100 + 5 + 7 + 9 };
  for (const w of WINDOWS) {
    const got = await waitMeter(w, ...JAN, after[w]);
    check(`${w} window: the late event replaces its window's value in the meter (January now ${after[w]})`, got === after[w], `meter ${got}`);
    const inv = (await usageOn(w))[0];
    check(`${w} window: the finalized January invoice does not change`, inv?.quantity === billed[w]?.quantity && inv?.total === billed[w]?.total, `quantity ${inv?.quantity}, total ${inv?.total}`);
  }
  // February has no usage of its own: does its invoice pick up anything of the late event?
  await advance(state.clock, '2027-03-01T01:30:00Z');
  for (const w of WINDOWS) {
    const invs = await usageOn(w);
    const feb = invs[1];
    console.log(`  ${w} window: invoices ${invs.map((i) => `${i.status} quantity ${i.quantity} total ${i.total}`).join(' | ')}; February meter ${await meterTotal(w, ...FEB)}`);
    check(`${w} window: the February invoice bills nothing of the late event`, feb !== undefined && feb.quantity === 0 && feb.total === 0, feb ? `quantity ${feb.quantity}, total ${feb.total}` : 'no February invoice');
  }
}

async function cleanup() {
  if (state.clock) await api('DELETE', `/v1/test_helpers/test_clocks/${state.clock}`).catch(() => {});
  for (const w of WINDOWS) {
    if (state[w]?.meter) await api('POST', `/v1/billing/meters/${state[w].meter}/deactivate`).catch(() => {});
    if (state[w]?.price) await api('POST', `/v1/prices/${state[w].price}`, { active: false }).catch(() => {});
  }
  if (state.product) await api('POST', `/v1/products/${state.product}`, { active: false }).catch(() => {});
  rmSync(DIR, { recursive: true, force: true });
  console.log('Cleaned up: deleted the test clock (and its customers); deactivated the meters, prices and product.');
}

const cmd = process.argv[2];
try {
  if (cmd === 'run') {
    await setup();
    try { await measure(); }
    finally { if (!process.argv.includes('--keep')) await cleanup(); }
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed} of ${results.length} checks match the model (run ${new Date().toISOString().slice(0, 10)}).`);
    process.exit(failed ? 1 : 0);
  } else if (cmd === 'cleanup') await cleanup();
  else { console.error('usage: run [--keep] | cleanup'); process.exit(2); }
} catch (e) { console.error(redact(e.message)); process.exit(1); }
