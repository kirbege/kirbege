// End to end against a Metronome SANDBOX: usage priced in a custom pricing unit, from the rate card to the invoice
// Metronome drafts to what `kirbege assure` reports (roadmap V4, for B11). Kirbege compares the quantity of such
// usage and never reads its amount as money; this checks the fields that rests on, and records the lines Metronome's
// documentation does not show (printed as "observed", not pass or fail). Takes about 2 minutes.
//
// Run once, 2026-12-15: 15 of 16. The miss was this script's own expectation of one usage line a customer: Metronome
// splits the line where a credit pays for part of the usage, so the lines are now added up. Not run since that
// correction, and not in scripts/verify.sh until it has passed (docs/metronome-verification.md).
//
//   METRONOME_API_TOKEN=... METRONOME_SANDBOX=1 node scripts/verify/metronome-pricing-units.mjs run [--keep]
//
// Its own fixture, made once and reused: a custom pricing unit "Kirbege e2e units", and a rate card "Kirbege e2e
// units" that prices the usage product of metronome-contracts.mjs ("Kirbege e2e tagged usage") at 5 units and
// converts a unit to 2¢. A pricing unit cannot be removed through the API: it stays in the sandbox.
// Three customers this month (a trial account allows 5 active customers, mt-acme being one), 1,000 units of usage
// each, so 5,000 pricing units, worth 100.00:
//   units    no credit                                   → all 5,000 converted: 100.00 due
//   credit   a credit of 3,000 pricing units             → 3,000 drawn, 2,000 converted: 40.00 due
//   commit   a prepaid commit of 6,000 pricing units     → 5,000 drawn, nothing converted: 0.00 due
//
// Safety: the token must be a sandbox token. Metronome tokens do not say which they are, so this refuses unless
// METRONOME_SANDBOX=1 states it and the fixture customer (ingest alias mt-acme) exists. The token is never printed.
// Kirbege itself only reads; this script writes to set the sandbox up and, unless --keep, archives the customers
// it made (which archives their contracts and voids their invoices). Needs `npm run build` first. Run it after the
// first two hours of a month.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const TOKEN = process.env.METRONOME_API_TOKEN ?? '';
if (!TOKEN) { console.error('Set METRONOME_API_TOKEN (a sandbox token).'); process.exit(2); }
if (process.env.METRONOME_SANDBOX !== '1') { console.error('Set METRONOME_SANDBOX=1 to confirm the token is for a Metronome sandbox: this creates a pricing unit, a rate card, customers and contracts.'); process.exit(2); }
if (process.argv[2] !== 'run') { console.error('usage: run [--keep]'); process.exit(2); }
const METRIC = 'b79dbd80-8e12-44cb-a9bd-88337c523090';
const EVENT = 'api_requests';
const TAG = 'bc-e2e-ai';
const UNIT_NAME = 'Kirbege e2e units';
const redact = (s) => String(s).split(TOKEN).join('[REDACTED]');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, body, query = {}) {
  const q = new URLSearchParams(query).toString();
  const res = await fetch(`https://api.metronome.com${path}${q ? `?${q}` : ''}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  if (res.status >= 300) throw new Error(redact(`${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 500)}`));
  return text ? JSON.parse(text) : {};
}

const results = [];
const check = (name, ok, detail = '') => { results.push(Boolean(ok)); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); };
const observe = (name, value) => console.log(`• observed: ${name}\n    ${JSON.stringify(value)}`);

const now = Date.now();
const d = new Date(now);
const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
if (now - monthStart < 2 * 3_600_000) { console.error('Run this after the first two hours of the month: the events must fall inside this month.'); process.exit(2); }
const iso = (t) => new Date(t).toISOString().replace('.000Z', 'Z');
const ym = (t) => new Date(t).toISOString().slice(0, 7);
const START = iso(monthStart);
const YEAR_ON = iso(Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), 1));
const EVENT_AT = iso(Math.max(monthStart + 60_000, now - 3_600_000));
const tag = now.toString(36);

// ---- The sandbox and the fixture ----
const fixture = await api('GET', '/v1/customers', null, { ingest_alias: 'mt-acme', limit: '2' });
if (!fixture.data?.[0]?.id) { console.error('No customer with ingest alias mt-acme: this is not the Kirbege sandbox fixture. Stopping.'); process.exit(1); }
async function findProduct(pred) {
  for (let next = null, first = true; first || next; first = false) {
    const page = await api('POST', '/v1/contract-pricing/products/list', {}, { limit: '100', ...(next ? { next_page: next } : {}) });
    const p = page.data?.find((x) => !x.archived_at && pred(x));
    if (p) return p.id;
    next = page.next_page;
  }
  return undefined;
}
const PRODUCT = (await findProduct((p) => p.type === 'USAGE' && p.current?.name === 'Kirbege e2e tagged usage'))
  ?? (await api('POST', '/v1/contract-pricing/products/create', { name: 'Kirbege e2e tagged usage', type: 'USAGE', billable_metric_id: METRIC, tags: [TAG] })).data.id;
// A credit or commit is "for" a FIXED product (Metronome refuses a usage product there).
const FIXED = (await findProduct((p) => p.type === 'FIXED' && p.current?.name === 'Kirbege e2e credit'))
  ?? (await api('POST', '/v1/contract-pricing/products/create', { name: 'Kirbege e2e credit', type: 'FIXED' })).data.id;
async function creditTypes() {
  const out = [];
  for (let next = null, first = true; first || next; first = false) {
    const page = await api('GET', '/v1/credit-types/list', null, { limit: '100', ...(next ? { next_page: next } : {}) });
    out.push(...(page.data ?? []));
    next = page.next_page;
  }
  return out;
}
const types = await creditTypes();
const USD = types.find((t) => t.name === 'USD (cents)')?.id;
let UNIT = types.find((t) => t.name === UNIT_NAME && t.is_currency === false)?.id;
if (!UNIT) UNIT = (await api('POST', '/v1/credit-types/create', { name: UNIT_NAME })).data.id;
let RATE_CARD = (await api('POST', '/v1/contract-pricing/rate-cards/list', {}, { limit: '100' })).data?.find((c) => c.name === UNIT_NAME)?.id;
if (!RATE_CARD) {
  RATE_CARD = (await api('POST', '/v1/contract-pricing/rate-cards/create', { name: UNIT_NAME, description: 'kirbege verify: metronome-pricing-units', credit_type_conversions: [{ custom_credit_type_id: UNIT, fiat_per_custom_credit: 2 }] })).data.id;
  await api('POST', '/v1/contract-pricing/rate-cards/addRate', { rate_card_id: RATE_CARD, product_id: PRODUCT, starting_at: '2026-01-01T00:00:00Z', entitled: true, rate_type: 'FLAT', price: 5, credit_type_id: UNIT });
}

const made = [];
async function archiveAll() {
  for (const c of made.splice(0)) await api('POST', '/v1/customers/archive', { id: c.id }).catch((e) => console.error(`could not archive ${c.alias}: ${redact(e.message)}`));
}
const keep = process.argv.includes('--keep');
async function customer(name) {
  const alias = `bc-e2e-${tag}-${name}`;
  const c = await api('POST', '/v1/customers', { name: `Kirbege e2e ${tag} ${name}`, ingest_aliases: [alias] });
  const out = { name, alias, id: c.data.id };
  made.push(out);
  return out;
}
const contractOf = async (c) => (await api('POST', '/v2/contracts/list', { customer_id: c.id, include_ledgers: true })).data ?? [];
const usageLines = (inv) => inv?.line_items?.filter((l) => l.product_id === PRODUCT && l.type === 'usage') ?? [];
/** This month's draft, once it shows the 1,000 units and (where one is expected) the drawn credit. */
async function draftFor(c, wantApplied) {
  let found = null;
  for (let i = 0; i < 48; i++) {
    found = (await api('GET', `/v1/customers/${c.id}/invoices`, null, { limit: '20' })).data?.find((x) => x.type === 'USAGE' && Date.parse(x.start_timestamp) === monthStart && x.status === 'DRAFT') ?? null;
    const applied = (found?.line_items ?? []).some((l) => l.type === 'applied_commit_or_credit');
    if (usageLines(found).reduce((s, l) => s + (l.quantity ?? 0), 0) === 1000 && applied === wantApplied) return found;
    await sleep(5000);
  }
  return found;
}
// One line, with the fields Kirbege reads and the ones the documentation leaves out for these lines.
const line = (l) => ({ type: l.type, name: l.name, credit_type: l.credit_type?.name, ...(l.quantity != null ? { quantity: l.quantity } : {}), ...(l.unit_price != null ? { unit_price: l.unit_price } : {}), total: l.total, ...(l.product_id ? { product: l.product_id === PRODUCT ? 'usage product' : l.product_id === FIXED ? 'fixed product' : l.product_id } : {}), ...(l.applied_commit_or_credit ? { applied: l.applied_commit_or_credit.type } : {}), ...(l.is_prorated ? { is_prorated: true } : {}) });
const keysOf = (inv) => [...new Set((inv?.line_items ?? []).flatMap((l) => Object.keys(l).map((k) => `${l.type}.${k}`)))].sort();
const inUnit = (l) => l.credit_type?.id === UNIT;
const sum = (ls) => ls.reduce((s, l) => s + l.total, 0);

const { main } = await import(join(ROOT, 'packages/cli/dist/cli.js'));
async function assure(period, ledgerRows) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-metronome-units-'));
  writeFileSync(join(dir, 'ledger.csv'), `id,customer,quantity,timestamp\n${ledgerRows.join('\n')}\n`);
  writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: ${EVENT}, profile: metronome }
plans:
  growth:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.10" }
    metronome: { billableMetric: ${METRIC}, product: ${PRODUCT} }
assure: { ledger: ledger.csv, period: ${period}, usage: metronome, invoices: metronome, allowLiveRead: true, failOn: never }
`);
  let out = ''; let err = '';
  const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json'], { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, now: () => new Date(), env: process.env });
  if (code > 1) throw new Error(redact(`assure exited ${code}: ${err}`));
  return JSON.parse(out);
}
const short = (s) => s.split(`bc-e2e-${tag}-`).join('');

try {
  console.log(`Sandbox fixture: pricing unit ${UNIT} ("${UNIT_NAME}"), rate card ${RATE_CARD} (5 units a unit of usage, 2¢ a unit), usage product ${PRODUCT}, fixed product ${FIXED}.`);
  const card = (await api('POST', '/v1/contract-pricing/rate-cards/get', { id: RATE_CARD })).data;
  observe('the rate card: its fiat credit type and conversions', { fiat_credit_type: card?.fiat_credit_type, credit_type_conversions: card?.credit_type_conversions });
  const rates = (await api('POST', '/v1/contract-pricing/rate-cards/getRates', { rate_card_id: RATE_CARD, at: START })).data ?? [];
  const rate = rates.find((r) => r.product_id === PRODUCT)?.rate;
  check('The rate reads with credit_type { id, name } of the pricing unit, and its price in that unit (5)', rate?.credit_type?.id === UNIT && rate?.credit_type?.name === UNIT_NAME && rate?.price === 5, JSON.stringify(rate));

  const C = { units: await customer('units'), credit: await customer('credit'), commit: await customer('commit') };
  const access = (amount) => ({ credit_type_id: UNIT, schedule_items: [{ amount, starting_at: START, ending_before: YEAR_ON }] });
  await api('POST', '/v1/contracts/create', { customer_id: C.units.id, starting_at: START, rate_card_id: RATE_CARD });
  await api('POST', '/v1/contracts/create', { customer_id: C.credit.id, starting_at: START, rate_card_id: RATE_CARD, credits: [{ product_id: FIXED, name: 'bc-e2e unit credit', access_schedule: access(3000), applicable_product_ids: [PRODUCT], priority: 1 }] });
  await api('POST', '/v1/contracts/create', { customer_id: C.commit.id, starting_at: START, rate_card_id: RATE_CARD, commits: [{ type: 'PREPAID', product_id: FIXED, name: 'bc-e2e unit commit', access_schedule: access(6000), applicable_product_ids: [PRODUCT], priority: 1 }] });
  await api('POST', '/v1/ingest', Object.values(C).map((c) => ({ transaction_id: `${c.alias}-now`, customer_id: c.alias, event_type: EVENT, timestamp: EVENT_AT, properties: { value: 1000 } })));
  console.log(`3 customers, contracts from ${START}, 1,000 units each at ${EVENT_AT}.`);

  const credit = (await contractOf(C.credit))[0]?.credits?.[0];
  check('A credit in the pricing unit reads with access_schedule.credit_type { id, name } of the unit', credit?.access_schedule?.credit_type?.id === UNIT && credit?.access_schedule?.credit_type?.name === UNIT_NAME, JSON.stringify(credit?.access_schedule?.credit_type));
  const commit = (await contractOf(C.commit))[0]?.commits?.[0];
  check('A prepaid commit in the pricing unit reads the same way', commit?.access_schedule?.credit_type?.id === UNIT, JSON.stringify(commit?.access_schedule?.credit_type));

  const inv = { units: await draftFor(C.units, false), credit: await draftFor(C.credit, true), commit: await draftFor(C.commit, true) };
  for (const n of Object.keys(inv)) observe(`${n}: the draft (credit type "${inv[n]?.credit_type?.name}", total ${inv[n]?.total})`, (inv[n]?.line_items ?? []).map(line));
  observe('the fields on each kind of line', keysOf(inv.credit).concat(keysOf(inv.units).filter((k) => !keysOf(inv.credit).includes(k))));

  // ---- What Kirbege's reader rests on ----
  for (const n of Object.keys(inv)) {
    const i = inv[n];
    const u = usageLines(i);
    // Metronome splits the usage line where a credit or commit pays for part of it: the lines together are the usage.
    check(`${n}: the invoice itself is in USD (cents), and its usage lines in the pricing unit, together the usage (1,000) and 5,000 units`,
      i?.credit_type?.id === USD && u.length > 0 && u.every(inUnit) && u.reduce((a, l) => a + l.quantity, 0) === 1000 && sum(u) === 5000, JSON.stringify({ invoice: i?.credit_type?.name, usage: u.map(line) }));
    // Every line in the invoice's own credit type is money; the reader adds those up and expects the invoice's total.
    const money = (i?.line_items ?? []).filter((l) => !l.credit_type || l.credit_type.id === i?.credit_type?.id);
    check(`${n}: the lines in USD (cents) add up to the invoice's total`, sum(money) === i?.total, `lines ${sum(money)}, total ${i?.total}`);
  }
  check('units: 5,000 units at 2¢ are due (100.00)', inv.units?.total === 10000, `total ${inv.units?.total}`);
  check('credit: 3,000 units drawn from the credit, the other 2,000 due (40.00)', inv.credit?.total === 4000 && (inv.credit?.line_items ?? []).some((l) => l.type === 'applied_commit_or_credit' && inUnit(l) && l.total === -3000), `total ${inv.credit?.total}`);
  check('commit: all 5,000 units drawn from the commit, nothing due', inv.commit?.total === 0 && (inv.commit?.line_items ?? []).some((l) => l.type === 'applied_commit_or_credit' && inUnit(l) && l.total === -5000), `total ${inv.commit?.total}`);
  const conv = (inv.units?.line_items ?? []).filter((l) => l.type === 'cpu_conversion');
  observe('units: the conversion line or lines, whole', conv);

  // ---- Kirbege on the same sandbox ----
  const r = await assure(ym(monthStart), Object.values(C).map((c) => `${c.alias}-now,${c.alias},1000,${EVENT_AT}`));
  const said = [...r.compared, ...r.notChecked, ...r.warnings].filter((s) => /pricing unit|credit type|Kirbege e2e units|not in USD|add up|commit|credit/i.test(s)).map(short);
  observe('assure: findings', r.discrepancies.map((x) => `${short(x.customer)} ${x.cause} ${x.confidence} ${x.impact?.amount ?? 'not priced'}: ${short(x.title)}`));
  observe('assure: what it says about units, credits and totals', said);
  check('assure finds nothing: the quantities agree, and no amount in pricing units is compared as money', r.discrepancies.length === 0, r.discrepancies.map((x) => `${short(x.customer)} ${x.cause} ${x.confidence}`).join('; ') || 'no findings');
  check('assure says the usage is charged in the pricing unit and that its amounts are not compared', said.some((s) => s.includes(`"${UNIT_NAME}"`)), said.find((s) => s.includes(UNIT_NAME)) ?? 'not said');
  check('assure reports no invoice whose lines do not add up to its total', !said.some((s) => /add up to/.test(s)), said.filter((s) => /add up to/.test(s)).join(' | '));
  // Short by the ledger: the quantity on a line in pricing units is still compared.
  const more = await assure(ym(monthStart), Object.values(C).map((c) => `${c.alias}-now,${c.alias},${c.name === 'units' ? 1200 : 1000},${EVENT_AT}`));
  observe('assure with 1,200 units in the ledger for "units": findings', more.discrepancies.map((x) => `${short(x.customer)} ${x.cause} ${x.confidence} ${x.impact?.amount ?? 'not priced'}: ${short(x.title)}`));
  check('Control: with 1,200 units in the ledger for one customer, assure reports that customer\'s 200 units and no other', more.discrepancies.length > 0 && more.discrepancies.every((x) => x.customer === C.units.alias), more.discrepancies.map((x) => `${short(x.customer)} ${x.cause}`).join('; ') || 'no findings');
} catch (e) {
  console.error(redact(e.message));
  results.push(false);
} finally {
  if (!keep) { const n = made.length; await archiveAll(); if (n) console.log(`Archived ${n} customers (their contracts too; their invoices voided).`); }
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks passed (Metronome pricing units end to end, ${new Date().toISOString().slice(0, 10)}).`);
process.exit(failed ? 1 : 0);
