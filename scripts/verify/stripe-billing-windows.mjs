#!/usr/bin/env node
// Measures where Stripe draws the edges of a billing window, in Stripe TEST mode: docs/stripe-verification.md,
// "Billing window edges". Each case checks one assumption Kirbege's `stripe` profile and `kirbege scan` make, or,
// where Kirbege makes none yet, records what Stripe did (printed as "observed", not pass or fail). Then runs
// `kirbege assure` and `kirbege scan` on the same account. Takes about 15 minutes.
//
//   STRIPE_SECRET_KEY=sk_test_... node scripts/verify/stripe-billing-windows.mjs run [--keep]
//   node scripts/verify/stripe-billing-windows.mjs cleanup        # if a run was stopped part way
//
// Cases (2027 dates on test clocks; prices A = 10¢, B = 20¢ a unit):
//   W1 period end is exclusive     events at 23:59:59 and at 00:00:00 of the period end: which invoice bills each
//   W2 mid-period start            a subscription started at 10:00:30: are events earlier in the same minute billed?
//   W3 several price changes       A → B on the 10th, B → A on the 20th, in one period
//   W4 tiers across a change       graduated price T1 → T2 mid-period: does the second part start at tier one?
//   W5 change to another meter     price A (meter 1) → price C (meter 2): what happens to meter-1 usage after it
//   W6 cancellation                cancelled at once with invoice_now (usage before it, sent after it), and
//                                  cancel_at_period_end
// Not covered: a grace period other than the default hour (an account setting in the Dashboard, not the API).
//
// Safety: only sk_test_ / rk_test_ keys; every object Stripe returns is checked for livemode=false; the key is
// never printed (errors are redacted) and never written. It creates three test clocks (7 customers), two meters, a
// product and five prices; cleanup deletes the clocks (and their customers) and deactivates the rest.
// State: .kirbege-env/stripe-billing-windows/ (mode 700, git-ignored). Needs `npm run build` first.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = process.env.STRIPE_SECRET_KEY ?? '';
if (!/^(sk|rk)_test_/.test(KEY)) { console.error('Refusing: STRIPE_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_).'); process.exit(2); }
const DIR = join(ROOT, '.kirbege-env/stripe-billing-windows');
const RESULT = join(ROOT, '.kirbege-env/stripe-billing-windows.result.json');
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
const isoOf = (s) => (s ? new Date(s * 1000).toISOString().replace('.000Z', 'Z') : null);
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
let sent = 0;
const meterEvent = (eventName, customer, value, at) => api('POST', '/v1/billing/meter_events', { event_name: eventName, timestamp: unix(at), identifier: `bw-${state.tag}-${++sent}`, payload: { stripe_customer_id: customer, value: String(value) } });
async function meterTotal(meter, customer, start, end) {
  const s = await api('GET', `/v1/billing/meters/${meter}/event_summaries`, { customer, start_time: unix(start), end_time: unix(end) });
  return s.data.reduce((n, d) => n + Number(d.aggregated_value), 0);
}
/** Meter aggregation is asynchronous: wait until the meter shows `want` (up to 5 minutes). */
async function waitMeter(meter, customer, start, end, want) {
  let got;
  for (let i = 0; i < 60; i++) { got = await meterTotal(meter, customer, start, end); if (got === want) return true; await sleep(5000); }
  console.log(`  (meter ${meter} shows ${got} for ${customer}, waited for ${want})`);
  return false;
}
async function invoicesOf(customer) {
  const list = await api('GET', '/v1/invoices', { customer, limit: 20 });
  const out = [];
  for (const inv of list.data) {
    const lines = await api('GET', `/v1/invoices/${inv.id}/lines`, { limit: 100 });
    out.push({
      id: inv.id, status: inv.status, billing_reason: inv.billing_reason, total: inv.total,
      period: [isoOf(inv.period_start), isoOf(inv.period_end)],
      lines: lines.data.map((l) => ({ amount: l.amount, quantity: l.quantity, price: l.pricing?.price_details?.price ?? l.price?.id ?? null, period: [isoOf(l.period?.start), isoOf(l.period?.end)], proration: l.parent?.subscription_item_details?.proration ?? l.proration ?? false })),
    });
  }
  return out.reverse(); // oldest first
}
const usageLines = (invs, price) => invs.flatMap((i) => i.lines.filter((l) => l.price === price).map((l) => ({ invoice: i.billing_reason, ...l })));
const on = (inv, price) => (inv?.lines ?? []).filter((l) => l.price === price).reduce((a, l) => ({ quantity: a.quantity + (l.quantity ?? 0), amount: a.amount + l.amount }), { quantity: 0, amount: 0 });
const cycles = (invs) => invs.filter((i) => i.billing_reason === 'subscription_cycle');

// ---- Checks -----------------------------------------------------------------------------------------------------
const results = [];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function check(name, ok, detail = '') { results.push({ name, ok, detail }); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); }
function observe(name, value) { results.push({ name, ok: null, observed: value }); console.log(`• observed: ${name}\n    ${JSON.stringify(value)}`); }

async function setup() {
  if (state.clocks) throw new Error('A previous run left objects behind: run `cleanup` first.');
  state.tag = Date.now().toString(36);
  state.event1 = `bw1_${state.tag}`; state.event2 = `bw2_${state.tag}`;
  state.clocks = {}; save();
  const meter = (n, ev) => api('POST', '/v1/billing/meters', { display_name: `Kirbege windows ${n} ${state.tag}`, event_name: ev, default_aggregation: { formula: 'sum' }, value_settings: { event_payload_key: 'value' }, customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' } });
  state.meter1 = (await meter(1, state.event1)).id; save();
  state.meter2 = (await meter(2, state.event2)).id; save();
  state.product = (await api('POST', '/v1/products', { name: `Kirbege windows ${state.tag}` })).id; save();
  const recurring = (m) => ({ interval: 'month', usage_type: 'metered', meter: m });
  const flat = (cents, nick, m) => api('POST', '/v1/prices', { product: state.product, currency: 'usd', unit_amount_decimal: cents, nickname: nick, recurring: recurring(m) });
  const tiered = (lo, hi, nick) => api('POST', '/v1/prices', { product: state.product, currency: 'usd', nickname: nick, billing_scheme: 'tiered', tiers_mode: 'graduated', tiers: { 0: { up_to: 100, unit_amount_decimal: lo }, 1: { up_to: 'inf', unit_amount_decimal: hi } }, recurring: recurring(state.meter1) });
  state.priceA = (await flat('10', 'A 10c', state.meter1)).id;
  state.priceB = (await flat('20', 'B 20c', state.meter1)).id;
  state.priceC = (await flat('10', 'C 10c meter 2', state.meter2)).id;
  state.priceT1 = (await tiered('10', '5', 'T1 10c then 5c')).id;
  state.priceT2 = (await tiered('20', '10', 'T2 20c then 10c')).id;
  state.customers = {}; save();
}
async function clock(name, at) { state.clocks[name] = (await api('POST', '/v1/test_helpers/test_clocks', { frozen_time: unix(at), name: `Kirbege windows ${name} ${state.tag}` })).id; save(); return state.clocks[name]; }
async function customer(key, clockId, price) {
  const c = await api('POST', '/v1/customers', { name: `Kirbege windows ${key}`, email: `bw-${key}@example.com`, test_clock: clockId });
  const sub = await api('POST', '/v1/subscriptions', { customer: c.id, collection_method: 'send_invoice', days_until_due: 30, items: { 0: { price } } });
  state.customers[key] = { id: c.id, sub: sub.id, item: sub.items.data[0].id, periodStart: isoOf(sub.items.data[0].current_period_start ?? sub.current_period_start) }; save();
  return state.customers[key];
}
const JAN = ['2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'];

// W1 and W6: one clock from 1 January.
async function clockA() {
  const ck = await clock('A', JAN[0]);
  const b1 = await customer('w1', ck, state.priceA);
  const d1 = await customer('w6-now', ck, state.priceA);
  const d2 = await customer('w6-end', ck, state.priceA);
  await advance(ck, '2027-01-06T00:00:00Z');
  for (const c of [d1, d2]) await meterEvent(state.event1, c.id, 100, '2027-01-05T12:00:00Z');
  for (const c of [d1, d2]) await waitMeter(state.meter1, c.id, ...JAN, 100);
  await advance(ck, '2027-01-15T00:00:00Z');
  await api('DELETE', `/v1/subscriptions/${d1.sub}`, { invoice_now: true, prorate: true });
  await api('POST', `/v1/subscriptions/${d2.sub}`, { cancel_at_period_end: true });
  await advance(ck, '2027-01-17T00:00:00Z');
  await meterEvent(state.event1, d1.id, 40, '2027-01-12T12:00:00Z'); // before the cancellation, sent after it
  await meterEvent(state.event1, d1.id, 20, '2027-01-16T12:00:00Z'); // after the cancellation
  await waitMeter(state.meter1, d1.id, ...JAN, 160);
  // W1: the period invoice is a draft from 00:00; both events arrive while it is, one second either side of the end.
  await advance(ck, '2027-02-01T00:00:30Z');
  await meterEvent(state.event1, b1.id, 10, '2027-01-31T23:59:59Z');
  await meterEvent(state.event1, b1.id, 20, '2027-02-01T00:00:00Z');
  await waitMeter(state.meter1, b1.id, JAN[0], '2027-03-01T00:00:00Z', 30);
  await advance(ck, '2027-02-01T01:30:00Z');
  await advance(ck, '2027-03-01T01:30:00Z');

  const w1 = await invoicesOf(b1.id);
  const [jan, feb] = cycles(w1);
  check('W1: an event at 23:59:59 on the last day is billed on that period\'s invoice', on(jan, state.priceA).quantity === 10, `January quantity ${on(jan, state.priceA).quantity}`);
  check('W1: an event at exactly the period end (00:00:00) is billed in the next period: the end is exclusive', on(jan, state.priceA).quantity === 10 && on(feb, state.priceA).quantity === 20, `February quantity ${on(feb, state.priceA).quantity}`);

  const now = await invoicesOf(d1.id);
  observe('W6 invoice_now: invoices after cancelling on 15 January (100 units on the 5th before it; 40 dated the 12th and 20 dated the 16th sent after it)', now.map((i) => ({ reason: i.billing_reason, status: i.status, period: i.period, total: i.total, lines: i.lines })));
  const nowTotal = await meterTotal(state.meter1, d1.id, ...JAN);
  observe('W6 invoice_now: meter total for January', nowTotal);
  const fin = now.find((i) => on(i, state.priceA).quantity > 0);
  const finLine = fin?.lines.find((l) => l.price === state.priceA);
  check('W6 invoice_now: one invoice at the cancellation bills the 100 units before it; its line ends one minute after the cancellation (00:01)',
    now.length === 1 && same(on(fin, state.priceA), { quantity: 100, amount: 1000 }) && finLine?.period[1] === '2027-01-15T00:01:00Z', `${now.length} invoice(s), line ${JSON.stringify(finLine?.period)}`);
  check('W6 invoice_now: the meter counts all 160, so the 40 units dated before the cancellation and sent after it are billed nowhere', nowTotal === 160, `meter ${nowTotal}`);
  const end = await invoicesOf(d2.id);
  observe('W6 cancel_at_period_end: invoices (100 units on the 5th)', end.map((i) => ({ reason: i.billing_reason, status: i.status, period: i.period, total: i.total, lines: i.lines })));
  const sub = await api('GET', `/v1/subscriptions/${d2.sub}`);
  observe('W6 cancel_at_period_end: subscription status after the period', { status: sub.status, ended_at: isoOf(sub.ended_at) });
  const endLine = end[0]?.lines.find((l) => l.price === state.priceA);
  check('W6 cancel_at_period_end: one last period invoice bills the 100 units, its line ending one minute after the period (00:01), and the subscription ends at the period end',
    end.length === 1 && on(end[0], state.priceA).quantity === 100 && endLine?.period[1] === '2027-02-01T00:01:00Z' && sub.status === 'canceled' && isoOf(sub.ended_at) === JAN[1], `${end.length} invoice(s), line ${JSON.stringify(endLine?.period)}, ${sub.status}`);
}

// W2: a subscription that starts at 10:00:30, not on a whole minute.
async function clockB() {
  const ck = await clock('B', '2027-01-10T10:00:30Z');
  const c = await customer('w2', ck, state.priceA);
  observe('W2: the subscription period starts at', c.periodStart);
  await advance(ck, '2027-01-10T10:05:00Z');
  await meterEvent(state.event1, c.id, 5, '2027-01-10T09:00:00Z');   // an hour before the start
  await meterEvent(state.event1, c.id, 3, '2027-01-10T10:00:10Z');   // same minute, 20 s before the start
  await meterEvent(state.event1, c.id, 7, '2027-01-10T10:00:45Z');   // same minute, after the start
  await advance(ck, '2027-01-21T00:00:00Z');
  await meterEvent(state.event1, c.id, 11, '2027-01-20T12:00:00Z');
  await waitMeter(state.meter1, c.id, '2027-01-10T09:00:00Z', '2027-01-21T00:00:00Z', 26);
  // The period ends at 10:00:30 on 10 February: one event 20 s before it, one 20 s after, in the same minute.
  await advance(ck, '2027-02-10T10:01:00Z');
  await meterEvent(state.event1, c.id, 13, '2027-02-10T10:00:10Z');
  await meterEvent(state.event1, c.id, 17, '2027-02-10T10:00:50Z');
  await waitMeter(state.meter1, c.id, '2027-01-10T09:00:00Z', '2027-02-10T10:02:00Z', 56);
  await advance(ck, '2027-02-10T11:30:00Z');
  await advance(ck, '2027-03-10T11:30:00Z');
  const invs = await invoicesOf(c.id);
  observe('W2: usage lines (sent: 5 at 09:00, 3 at 10:00:10, 7 at 10:00:45, 11 on the 20th, 13 at 10:00:10 and 17 at 10:00:50 on 10 February)', usageLines(invs, state.priceA));
  const [first, second] = cycles(invs);
  const lines = usageLines(invs, state.priceA);
  check('W2: Stripe reports the line period floored to the minute (10:00:00, not 10:00:30)', lines[0]?.period[0] === '2027-01-10T10:00:00Z' && lines[0]?.period[1] === '2027-02-10T10:00:00Z', JSON.stringify(lines[0]?.period));
  check('W2: and bills by whole minutes: the first period bills 3 + 7 + 11 = 21 (the event 20 s before the start is in, the one 20 s before the end is not)', on(first, state.priceA).quantity === 21, `billed ${on(first, state.priceA).quantity}`);
  check('W2: the next period bills 13 + 17 = 30', on(second, state.priceA).quantity === 30, `billed ${on(second, state.priceA).quantity}`);
}

// W3, W4, W5: one clock from 1 January.
async function clockC() {
  const ck = await clock('C', JAN[0]);
  const c1 = await customer('w3', ck, state.priceA);
  const c2 = await customer('w4', ck, state.priceT1);
  const c3 = await customer('w5', ck, state.priceA);
  await advance(ck, '2027-01-06T00:00:00Z');
  await meterEvent(state.event1, c1.id, 100, '2027-01-05T12:00:00Z');
  await meterEvent(state.event1, c2.id, 150, '2027-01-05T12:00:00Z');
  await meterEvent(state.event1, c3.id, 100, '2027-01-05T12:00:00Z');
  await waitMeter(state.meter1, c1.id, ...JAN, 100); await waitMeter(state.meter1, c2.id, ...JAN, 150); await waitMeter(state.meter1, c3.id, ...JAN, 100);
  await advance(ck, '2027-01-10T00:00:00Z');
  await api('POST', `/v1/subscriptions/${c1.sub}`, { proration_behavior: 'create_prorations', items: { 0: { id: c1.item, price: state.priceB } } });
  // W5: the item moves to a price on another meter (same item, new price).
  await api('POST', `/v1/subscriptions/${c3.sub}`, { proration_behavior: 'create_prorations', items: { 0: { id: c3.item, price: state.priceC } } });
  await advance(ck, '2027-01-15T00:00:00Z');
  await api('POST', `/v1/subscriptions/${c2.sub}`, { proration_behavior: 'create_prorations', items: { 0: { id: c2.item, price: state.priceT2 } } });
  await meterEvent(state.event1, c1.id, 200, '2027-01-14T12:00:00Z');
  await meterEvent(state.event1, c3.id, 50, '2027-01-14T12:00:00Z');  // meter 1, after the move to meter 2
  await meterEvent(state.event2, c3.id, 30, '2027-01-14T12:00:00Z');  // meter 2
  await advance(ck, '2027-01-20T00:00:00Z');
  await api('POST', `/v1/subscriptions/${c1.sub}`, { proration_behavior: 'create_prorations', items: { 0: { id: c1.item, price: state.priceA } } });
  await advance(ck, '2027-01-26T00:00:00Z');
  await meterEvent(state.event1, c1.id, 300, '2027-01-25T12:00:00Z');
  await meterEvent(state.event1, c2.id, 150, '2027-01-25T12:00:00Z');
  await waitMeter(state.meter1, c1.id, ...JAN, 600); await waitMeter(state.meter1, c2.id, ...JAN, 300);
  await waitMeter(state.meter1, c3.id, ...JAN, 150); await waitMeter(state.meter2, c3.id, ...JAN, 30);
  await advance(ck, '2027-02-01T01:30:00Z');

  const w3 = cycles(await invoicesOf(c1.id))[0];
  observe('W3: usage lines (100 on the 5th at A, 200 on the 14th at B, 300 on the 25th at A again)', w3?.lines);
  check('W3: each part is billed at the price in force at the events\' time: 400 × A and 200 × B (80.00 USD)',
    same(on(w3, state.priceA), { quantity: 400, amount: 4000 }) && same(on(w3, state.priceB), { quantity: 200, amount: 4000 }), `A ${JSON.stringify(on(w3, state.priceA))}, B ${JSON.stringify(on(w3, state.priceB))}`);

  const w4 = cycles(await invoicesOf(c2.id))[0];
  observe('W4: usage lines (150 on the 5th at T1, 150 on the 25th at T2)', w4?.lines);
  check('W4: each part starts at the first tier (T1: 100 × 10¢ + 50 × 5¢; T2: 100 × 20¢ + 50 × 10¢)', on(w4, state.priceT1).amount === 1250 && on(w4, state.priceT2).amount === 2500, `T1 ${on(w4, state.priceT1).amount}, T2 ${on(w4, state.priceT2).amount}`);

  const w5 = cycles(await invoicesOf(c3.id))[0];
  observe('W5: usage lines (meter 1: 100 before the move, 50 after; meter 2: 30 after)', w5?.lines);
  const w5m = { meter1: await meterTotal(state.meter1, c3.id, ...JAN), meter2: await meterTotal(state.meter2, c3.id, ...JAN) };
  observe('W5: meter totals for January', w5m);
  check('W5: after the move, the old meter keeps counting (150) but only the part before the move is billed (100 × A); the new meter bills 30 × C',
    w5m.meter1 === 150 && same(on(w5, state.priceA), { quantity: 100, amount: 1000 }) && same(on(w5, state.priceC), { quantity: 30, amount: 300 }), `${JSON.stringify(w5m)}, A ${JSON.stringify(on(w5, state.priceA))}, C ${JSON.stringify(on(w5, state.priceC))}`);
}

// ---- Kirbege on the same account --------------------------------------------------------------------------------
async function kirbege() {
  const { main } = await import(join(ROOT, 'packages/cli/dist/cli.js'));
  // Test clocks only: Stripe filters a test-clock invoice's `created` by its real creation time, not the clock's.
  const testClockFetch = (url, init) => { const u = new URL(url); if (u.pathname === '/v1/invoices') for (const k of [...u.searchParams.keys()]) if (k.startsWith('created')) u.searchParams.delete(k); return fetch(u.toString(), init); };
  const cli = async (dir, args, now) => {
    let out = ''; let err = '';
    const cwd = process.cwd(); process.chdir(dir);
    try {
      const code = await main(args, { fetch: testClockFetch, stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, now: () => new Date(now), env: process.env });
      if (code > 1) throw new Error(redact(err || out));
    } finally { process.chdir(cwd); }
    return JSON.parse(out);
  };
  const C = state.customers;
  const assure = async (name, plans, base, changes, now, ledger, full = false) => {
    const dir = join(DIR, name); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: ${state.event1}, profile: stripe }
plans:
${plans}
${changes.length ? `priceChanges: [${changes.map(([from, plan]) => `{ from: "${from}", plan: ${plan} }`).join(', ')}]` : ''}
assure: { ledger: ledger.csv, period: 2027-01, plan: ${base}, usage: stripe, invoices: stripe, failOn: never }
`);
    writeFileSync(join(dir, 'ledger.csv'), `id,customer,quantity,timestamp\n${ledger.map((r, i) => `${name}${i},${r.join(',')}`).join('\n')}\n`);
    const r = await cli(dir, ['assure', '-c', 'kirbege.yml', '--json'], now);
    return full ? r : r.discrepancies.map((d) => [d.customer, d.confidence, d.cause, d.impact.amount]);
  };
  const flatPlans = `  a: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, stripe: { price: ${state.priceA} } }
  b: { currency: usd, usage: { type: per_unit, unitPrice: "0.20" }, stripe: { price: ${state.priceB} } }`;
  const tierPlans = `  t1: { currency: usd, usage: { type: graduated, tiers: [{ upTo: 100, unitPrice: "0.10" }, { upTo: inf, unitPrice: "0.05" }] }, stripe: { price: ${state.priceT1} } }
  t2: { currency: usd, usage: { type: graduated, tiers: [{ upTo: 100, unitPrice: "0.20" }, { upTo: inf, unitPrice: "0.10" }] }, stripe: { price: ${state.priceT2} } }`;
  const at = '2027-02-01T02:00:00Z';

  const w1 = await assure('w1', flatPlans, 'a', [], at, [[C.w1.id, 10, '2027-01-31T23:59:59Z'], [C.w1.id, 20, '2027-02-01T00:00:00Z']]);
  check('assure W1: no finding for January (the 00:00:00 event belongs to February)', w1.length === 0, JSON.stringify(w1));
  const w3 = await assure('w3', flatPlans, 'a', [['2027-01-10T00:00:00Z', 'b'], ['2027-01-20T00:00:00Z', 'a']], at, [[C.w3.id, 100, '2027-01-05T12:00:00Z'], [C.w3.id, 200, '2027-01-14T12:00:00Z'], [C.w3.id, 300, '2027-01-25T12:00:00Z']]);
  check('assure W3: two price changes in one period, no finding', w3.length === 0, JSON.stringify(w3));
  const w4 = await assure('w4', tierPlans, 't1', [['2027-01-15T00:00:00Z', 't2']], at, [[C.w4.id, 150, '2027-01-05T12:00:00Z'], [C.w4.id, 150, '2027-01-25T12:00:00Z']]);
  check('assure W4: tiers priced per part, no finding', w4.length === 0, JSON.stringify(w4));
  const w6r = await assure('w6', flatPlans, 'a', [], at, [[C['w6-now'].id, 100, '2027-01-05T12:00:00Z'], [C['w6-now'].id, 40, '2027-01-12T12:00:00Z'], [C['w6-now'].id, 20, '2027-01-16T12:00:00Z'], [C['w6-end'].id, 100, '2027-01-05T12:00:00Z']], true);
  const w6 = w6r.discrepancies.map((d) => [d.customer, d.confidence, d.cause, d.impact.amount]).sort();
  observe('assure W6: findings for the two cancellations', w6);
  check('assure W6: confirmed 4.00 (the 40 units before the cancellation, as scan says); the 20 after it to investigate, not in the confirmed amount',
    same(w6, [[C['w6-now'].id, 'confirmed', 'invoice_quantity', '4.00'], [C['w6-now'].id, 'investigate', 'usage_after_billing_ended', '2.00']].sort()) && w6r.summary.confirmedUnderBilledMinor === 400, JSON.stringify(w6));

  for (const [name, now] of [['A', '2027-03-01T02:00:00Z'], ['B', '2027-03-10T12:00:00Z'], ['C', at]]) {
    const dir = join(DIR, `scan-${name}`); mkdirSync(dir, { recursive: true });
    const r = await cli(dir, ['scan', '--test-clock', state.clocks[name], '--days', '120', '--json'], now);
    const found = (r.findings ?? []).map((f) => [f.customer, f.confidence, f.counted, f.invoiced, ...(f.kind && f.kind !== 'gap' ? [f.kind, f.period.start, f.period.end] : [])]);
    observe(`scan, clock ${name}: findings and lines not compared`, { findings: found, compared: r.compared, notCompared: r.notCompared, skipped: r.skipped });
    if (name === 'A') check('scan, clock A: the cancellation\'s 40 unbilled units are confirmed (counted 140 in the line\'s period, billed 100); usage after the cancellation is not claimed', same(found, [[C['w6-now'].id, 'confirmed', '140', '100']]), JSON.stringify(found));
    if (name === 'B') check('scan, clock B: the minute-floored periods compare clean', found.length === 0 && r.notCompared === 0, JSON.stringify(found));
    if (name === 'C') check('scan, clock C: W5\'s 50 units on the old meter after the move, to investigate (not priced); nothing else', same(found, [[C.w5.id, 'investigate', '50', '0', 'unbilled', '2027-01-10T00:00:00Z', '2027-02-01T00:00:00Z']]), JSON.stringify(found));
  }
}

async function cleanup() {
  for (const c of Object.values(state.clocks ?? {})) await api('DELETE', `/v1/test_helpers/test_clocks/${c}`).catch(() => {});
  for (const m of [state.meter1, state.meter2]) if (m) await api('POST', `/v1/billing/meters/${m}/deactivate`).catch(() => {});
  for (const p of [state.priceA, state.priceB, state.priceC, state.priceT1, state.priceT2]) if (p) await api('POST', `/v1/prices/${p}`, { active: false }).catch(() => {});
  if (state.product) await api('POST', `/v1/products/${state.product}`, { active: false }).catch(() => {});
  rmSync(DIR, { recursive: true, force: true });
  console.log('Cleaned up: deleted the test clocks (and their customers); deactivated the meters, prices and product.');
}

const cmd = process.argv[2];
try {
  if (cmd === 'run') {
    await setup();
    try {
      // The clocks are independent: run them side by side (Stripe's test clocks are the slow part).
      const settled = await Promise.allSettled([clockA(), clockB(), clockC()]);
      for (const s of settled) if (s.status === 'rejected') check('a case ran to the end', false, redact(s.reason?.message ?? s.reason));
      await kirbege().catch((e) => check('kirbege assure and scan ran', false, redact(e.message)));
    } finally { if (!process.argv.includes('--keep')) await cleanup(); }
    writeFileSync(RESULT, JSON.stringify({ run: new Date().toISOString(), results }, null, 2), { mode: 0o600 });
    const checked = results.filter((r) => r.ok !== null);
    const failed = checked.filter((r) => !r.ok).length;
    console.log(`\n${checked.length - failed} of ${checked.length} checks match Kirbege's assumptions; ${results.length - checked.length} observations recorded in ${RESULT}.`);
    process.exit(failed ? 1 : 0);
  } else if (cmd === 'cleanup') await cleanup();
  else { console.error('usage: run [--keep] | cleanup'); process.exit(2); }
} catch (e) { console.error(redact(e.message)); process.exit(1); }
