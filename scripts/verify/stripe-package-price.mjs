#!/usr/bin/env node
// Measures which quantity a Stripe invoice line carries for a metered price sold in packages (transform_quantity), in
// Stripe TEST mode: docs/stripe-verification.md, "Package prices on an invoice". The invoice reader takes a usage line's
// quantity as units of usage; a line that carried the number of packages would be read as almost nothing billed.
// Takes about 3 minutes.
//
//   npm run build && STRIPE_SECRET_KEY=sk_test_... node scripts/verify/stripe-package-price.mjs run [--keep]
//   node scripts/verify/stripe-package-price.mjs cleanup        # if a run was stopped part way
//
// Safety: only sk_test_ / rk_test_ keys; every object Stripe returns is checked for livemode=false; the key is
// never printed (errors are redacted) and never written. It creates one test clock (3 customers), one meter, a
// product and two prices; cleanup deletes the clock (and its customers) and deactivates the rest.
// State: .kirbege-env/stripe-package-price/ (mode 700, git-ignored).
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = process.env.STRIPE_SECRET_KEY ?? '';
if (!/^(sk|rk)_test_/.test(KEY)) { console.error('Refusing: STRIPE_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_).'); process.exit(2); }
const DIR = join(ROOT, '.kirbege-env/stripe-package-price');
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

// 5.00 USD per started (up) or finished (down) package of 1,000 units.
const CASES = {
  up: { round: 'up', units: 2500, packages: 3 },
  down: { round: 'down', units: 2500, packages: 2 },
  under: { round: 'down', units: 400, packages: 0 },
};
const names = Object.keys(CASES);
const results = [];
function check(name, ok, detail = '') { results.push({ name, ok }); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); }

async function setup() {
  if (state.clock) throw new Error('A previous run left objects behind: run `cleanup` first.');
  state.tag = Date.now().toString(36);
  state.clock = (await api('POST', '/v1/test_helpers/test_clocks', { frozen_time: unix('2027-01-01T00:00:00Z'), name: `Kirbege package price ${state.tag}` })).id; save();
  state.product = (await api('POST', '/v1/products', { name: `Kirbege package units ${state.tag}` })).id; save();
  state.eventName = `bc_package_${state.tag}`; save();
  state.meter = (await api('POST', '/v1/billing/meters', { display_name: `Kirbege packages ${state.tag}`, event_name: state.eventName, default_aggregation: { formula: 'sum' }, value_settings: { event_payload_key: 'value' }, customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' } })).id; save();
  state.prices = {};
  for (const round of ['up', 'down']) {
    state.prices[round] = (await api('POST', '/v1/prices', { product: state.product, currency: 'usd', unit_amount: 500, nickname: `5 USD per 1,000, rounded ${round}`, transform_quantity: { divide_by: 1000, round }, recurring: { interval: 'month', usage_type: 'metered', meter: state.meter } })).id; save();
  }
  state.customers = {};
  for (const k of names) {
    state.customers[k] = (await api('POST', '/v1/customers', { name: `Kirbege package ${k}`, email: `package-${k}@example.com`, test_clock: state.clock })).id; save();
    await api('POST', '/v1/subscriptions', { customer: state.customers[k], collection_method: 'send_invoice', days_until_due: 30, items: { 0: { price: state.prices[CASES[k].round] } } });
  }
  console.log(`Set up test clock ${state.clock}: a meter, two package prices, ${names.length} customers.`);
}

async function measure() {
  const JAN = ['2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'];
  await advance(state.clock, '2027-01-06T00:00:00Z');
  for (const k of names) await api('POST', '/v1/billing/meter_events', { event_name: state.eventName, timestamp: unix('2027-01-05T10:00:00Z'), identifier: `bc-${state.tag}-${k}`, payload: { stripe_customer_id: state.customers[k], value: String(CASES[k].units) } });
  for (const k of names) {
    let got = 0;
    for (let i = 0; i < 60 && got !== CASES[k].units; i++) {
      const s = await api('GET', `/v1/billing/meters/${state.meter}/event_summaries`, { customer: state.customers[k], start_time: unix(JAN[0]), end_time: unix(JAN[1]) });
      got = s.data.reduce((t, d) => t + Number(d.aggregated_value), 0);
      if (got !== CASES[k].units) await sleep(5000);
    }
    check(`${k}: the meter counts ${CASES[k].units}`, got === CASES[k].units, `meter ${got}`);
  }
  await advance(state.clock, '2027-02-01T01:30:00Z');
  for (const k of names) {
    const c = CASES[k];
    const inv = (await api('GET', '/v1/invoices', { customer: state.customers[k], limit: 20 })).data.find((i) => i.billing_reason === 'subscription_cycle');
    const lines = (await api('GET', `/v1/invoices/${inv.id}/lines`, { limit: 100 })).data;
    const l = lines[0];
    console.log(`  ${k}: ${inv.status}, total ${inv.total}; ${lines.length} line(s): quantity ${l?.quantity}, quantity_decimal ${l?.quantity_decimal}, amount ${l?.amount}, "${l?.description}", unit_amount_decimal ${l?.pricing?.unit_amount_decimal}`);
    check(`${k}: the invoice charges ${c.packages} packages`, inv.status !== 'draft' && inv.total === c.packages * 500, `total ${inv.total}`);
    check(`${k}: the line's quantity is the units, not the packages`, lines.length === 1 && Number(l.quantity_decimal ?? l.quantity) === c.units, `quantity ${l?.quantity}`);
  }

  // `kirbege scan` on these invoices: nothing to report. Then 600 more units for January reach the meter of the
  // customer billed 2,500 rounded up: 3,100 is 4 packages, so 5.00 USD was not billed. For the one rounded down, 300
  // more stay inside the package: the units differ, the money does not.
  const clean = await scan();
  check('scan: every line is compared, and agrees', clean.findings.length === 0 && clean.notCompared === 0 && clean.compared === names.length, `compared ${clean.compared}, not compared ${clean.notCompared}, findings ${clean.findings.length}`);
  for (const [k, more] of [['up', 600], ['down', 300]]) {
    await api('POST', '/v1/billing/meter_events', { event_name: state.eventName, timestamp: unix('2027-01-20T10:00:00Z'), identifier: `bc-${state.tag}-${k}-late`, payload: { stripe_customer_id: state.customers[k], value: String(more) } });
  }
  let late = clean;
  for (let i = 0; i < 60 && late.findings.length < 2; i++) { await sleep(5000); late = await scan(); }
  const of = (k) => late.findings.find((f) => f.customer === state.customers[k]);
  check('scan: usage that starts another package is not billed, 5.00 USD', of('up')?.confidence === 'confirmed' && of('up')?.amountMinor === 500, JSON.stringify(of('up') ?? null).slice(0, 200));
  check('scan: usage inside the same package is reported with no amount', of('down')?.counted === '2800' && of('down')?.amountMinor === 0, JSON.stringify(of('down') ?? null).slice(0, 200));
}

/** The scan as the command line runs it, on this test clock's customers. */
async function scan() {
  let out = '';
  let err = '';
  const { main } = await import('../../packages/cli/dist/cli.js');
  const code = await main(['scan', '--test-clock', state.clock, '--json'], { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, env: process.env });
  if (!out.trim()) throw new Error(`kirbege scan exited ${code}: ${err}`);
  return JSON.parse(out);
}

async function cleanup() {
  if (state.clock) await api('DELETE', `/v1/test_helpers/test_clocks/${state.clock}`).catch(() => {});
  if (state.meter) await api('POST', `/v1/billing/meters/${state.meter}/deactivate`).catch(() => {});
  for (const p of Object.values(state.prices ?? {})) await api('POST', `/v1/prices/${p}`, { active: false }).catch(() => {});
  if (state.product) await api('POST', `/v1/products/${state.product}`, { active: false }).catch(() => {});
  rmSync(DIR, { recursive: true, force: true });
  console.log('Cleaned up: deleted the test clock (and its customers); deactivated the meter, the prices and the product.');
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
