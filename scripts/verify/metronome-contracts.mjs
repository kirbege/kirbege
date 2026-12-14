#!/usr/bin/env node
// End to end against a Metronome SANDBOX: contract overrides, credits and commits, from the contract Metronome holds
// to the invoices it issues to what `kirbege assure` reports. Takes about 12 minutes (ingestion and invoicing are
// asynchronous).
//
//   METRONOME_API_TOKEN=... METRONOME_SANDBOX=1 node scripts/verify/metronome-contracts.mjs run [--keep]
//
// Its own fixture, made once and reused: a usage product "Kirbege e2e tagged usage" (tag bc-e2e-ai, on the sandbox
// fixture's billable metric), a rate card "Kirbege e2e" pricing it at 10¢, and a FIXED product "Kirbege e2e
// credit" that credits and commits are for. Then two phases, each with at most 4 customers (a trial account allows 5
// active customers, mt-acme being one), every customer sending 1,000 units a month:
//
//   Phase 1, this month (drafts). assure must find nothing, and price all four with their override:
//     multiplier   MULTIPLIER 0.5 on the product              → 50.00
//     overwrite    OVERWRITE FLAT 7¢                          → 70.00
//     tag          MULTIPLIER 0.5 on tag bc-e2e-ai            → 50.00
//     tiered       TIERED: 400 units × 1, then × 0.5          → 40.00 + 30.00
//   Phase 2, contracts backdated to last month (Metronome finalizes past invoices at once):
//     credit       a 50.00 credit from this month             → this month 100.00, 50.00 drawn
//     commit       a 150.00 prepaid commit from last month    → last month 100.00 drawn; this month 50.00 drawn
//     postpaid     a 150.00 commitment for last month         → last month 100.00 billed, a 50.00 true-up
//     unbilled     the same, with do_not_invoice              → no true-up: assure must report the 50.00
//   assure must find nothing on credit, commit and postpaid in either month, and exactly the shortfall on unbilled.
//
// Safety: the token must be a sandbox token. Metronome tokens do not say which they are, so this refuses unless
// METRONOME_SANDBOX=1 states it and the fixture customer (ingest alias mt-acme) exists. The token is never printed.
// Kirbege itself only reads; this script writes to set the sandbox up and, unless --keep, archives the customers
// it made (which archives their contracts and voids their invoices; --keep keeps phase 2 only). Needs `npm run build` first. Run it after the
// first two hours of a month.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const TOKEN = process.env.METRONOME_API_TOKEN ?? '';
if (!TOKEN) { console.error('Set METRONOME_API_TOKEN (a sandbox token).'); process.exit(2); }
if (process.env.METRONOME_SANDBOX !== '1') { console.error('Set METRONOME_SANDBOX=1 to confirm the token is for a Metronome sandbox: this creates customers and contracts.'); process.exit(2); }
if (process.argv[2] !== 'run') { console.error('usage: run [--keep]'); process.exit(2); }
const METRIC = 'b79dbd80-8e12-44cb-a9bd-88337c523090';
const EVENT = 'api_requests';
const TAG = 'bc-e2e-ai';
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
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); };

const now = Date.now();
const d = new Date(now);
const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
const prevStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1);
if (now - monthStart < 2 * 3_600_000) { console.error('Run this after the first two hours of the month: the events must fall inside this month.'); process.exit(2); }
const iso = (t) => new Date(t).toISOString().replace('.000Z', 'Z');
const ym = (t) => new Date(t).toISOString().slice(0, 7);
const START = iso(monthStart);
const PREV = iso(prevStart);
const YEAR_ON = iso(Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), 1));
const EVENT_AT = iso(Math.max(monthStart + 60_000, now - 3_600_000));
const PREV_EVENT = iso(monthStart - 12 * 3_600_000);
const tag = now.toString(36);

// ---- The sandbox and the e2e fixture ----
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
let RATE_CARD = (await api('POST', '/v1/contract-pricing/rate-cards/list', {}, { limit: '100' })).data?.find((c) => c.name === 'Kirbege e2e')?.id;
if (!RATE_CARD) {
  RATE_CARD = (await api('POST', '/v1/contract-pricing/rate-cards/create', { name: 'Kirbege e2e', description: 'kirbege verify: metronome-contracts' })).data.id;
  await api('POST', '/v1/contract-pricing/rate-cards/addRate', { rate_card_id: RATE_CARD, product_id: PRODUCT, starting_at: '2026-01-01T00:00:00Z', entitled: true, rate_type: 'FLAT', price: 10 });
}

const made = [];
async function archiveAll() {
  for (const c of made.splice(0)) await api('POST', '/v1/customers/archive', { id: c.id }).catch((e) => console.error(`could not archive ${c.alias}: ${redact(e.message)}`));
}
const keep = process.argv.includes('--keep');
const ev = (c, at, suffix) => ({ transaction_id: `${c.alias}-${suffix}`, customer_id: c.alias, event_type: EVENT, timestamp: at, properties: { value: 1000 } });
async function customer(name) {
  const alias = `bc-e2e-${tag}-${name}`;
  const c = await api('POST', '/v1/customers', { name: `Kirbege e2e ${tag} ${name}`, ingest_aliases: [alias] });
  const out = { name, alias, id: c.data.id };
  made.push(out);
  return out;
}
const contractOf = async (c) => (await api('POST', '/v2/contracts/list', { customer_id: c.id, include_ledgers: true })).data ?? [];
const usageQty = (inv) => inv?.line_items?.filter((l) => l.product_id === PRODUCT && l.type === 'usage').reduce((s, l) => s + (l.quantity ?? 0), 0);
const usageTotal = (inv) => inv?.line_items?.filter((l) => l.product_id === PRODUCT && l.type === 'usage').reduce((s, l) => s + l.total, 0);
const applied = (inv) => inv?.line_items?.filter((l) => l.type === 'applied_commit_or_credit').reduce((s, l) => s + l.total, 0);
async function invoiceFor(c, start, status, qty = 1000) {
  for (let i = 0; i < 48; i++) {
    const found = (await api('GET', `/v1/customers/${c.id}/invoices`, null, { limit: '20' })).data?.find((x) => x.type === 'USAGE' && Date.parse(x.start_timestamp) === start && x.status === status);
    if (usageQty(found) === qty) return found;
    await sleep(5000);
  }
  return null;
}
async function counted(cs, want) {
  const q = async () => (await api('POST', '/v1/usage', { starting_on: PREV, ending_before: iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)), window_size: 'none', customer_ids: cs.map((c) => c.id), billable_metrics: [{ id: METRIC }] })).data ?? [];
  let rows = [];
  for (let i = 0; i < 36; i++) { rows = await q(); if (cs.every((c) => rows.filter((r) => r.customer_id === c.id).reduce((s, r) => s + (r.value ?? 0), 0) === want[c.name])) return true; await sleep(5000); }
  return false;
}

const { main } = await import(join(ROOT, 'packages/cli/dist/cli.js'));
async function assure(period, ledgerRows, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-metronome-e2e-'));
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
  for (const [i, a] of extra.entries()) if (typeof a === 'object') { writeFileSync(join(dir, a.file), a.text); extra[i] = join(dir, a.file); }
  let out = ''; let err = '';
  const code = await main(['assure', '-c', join(dir, 'kirbege.yml'), '--json', ...extra], { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, now: () => new Date(), env: process.env });
  if (code > 1) throw new Error(redact(`assure exited ${code}: ${err}`));
  return JSON.parse(out);
}
const findings = (r) => r.discrepancies.map((x) => `${x.customer.replace(`bc-e2e-${tag}-`, '')} ${x.cause} ${x.confidence} ${x.impact.amount}`);
const contractsLine = (r) => r.compared.find((x) => /Metronome contracts/.test(x)) ?? 'no contracts line';

try {
  console.log(`Sandbox fixture: product ${PRODUCT} (tag ${TAG}), rate card ${RATE_CARD}, fixed product ${FIXED}.`);

  // ================= Phase 1: overrides, this month =================
  const p1 = { multiplier: await customer('multiplier'), overwrite: await customer('overwrite'), tag: await customer('tag'), tiered: await customer('tiered') };
  const terms = {
    multiplier: { overrides: [{ starting_at: START, type: 'MULTIPLIER', multiplier: 0.5, product_id: PRODUCT }] },
    overwrite: { overrides: [{ starting_at: START, type: 'OVERWRITE', product_id: PRODUCT, overwrite_rate: { rate_type: 'FLAT', price: 7 } }] },
    tag: { overrides: [{ starting_at: START, type: 'MULTIPLIER', multiplier: 0.5, applicable_product_tags: [TAG] }] },
    tiered: { multiplier_override_prioritization: 'EXPLICIT', overrides: [{ starting_at: START, type: 'TIERED', product_id: PRODUCT, priority: 1, tiers: [{ size: 400, multiplier: 1 }, { multiplier: 0.5 }] }] },
  };
  for (const [n, c] of Object.entries(p1)) await api('POST', '/v1/contracts/create', { customer_id: c.id, starting_at: START, rate_card_id: RATE_CARD, ...terms[n] });
  await api('POST', '/v1/ingest', Object.values(p1).map((c) => ev(c, EVENT_AT, 'now')));
  console.log(`Phase 1: 4 customers, contracts from ${START}, 1,000 units each at ${EVENT_AT}.`);

  const [mul] = await contractOf(p1.multiplier);
  const o1 = mul?.overrides?.[0];
  check('A multiplier override reads as type MULTIPLIER, its multiplier, and product.id', o1?.type === 'MULTIPLIER' && o1?.multiplier === 0.5 && o1?.product?.id === PRODUCT, JSON.stringify({ type: o1?.type, multiplier: o1?.multiplier, product: o1?.product?.id }));
  const o2 = (await contractOf(p1.overwrite))[0]?.overrides?.[0];
  check('An overwrite override reads with overwrite_rate { rate_type FLAT, price, credit_type "USD (cents)" }', o2?.type === 'OVERWRITE' && o2?.overwrite_rate?.rate_type === 'FLAT' && o2?.overwrite_rate?.price === 7 && o2?.overwrite_rate?.credit_type?.name === 'USD (cents)', JSON.stringify(o2?.overwrite_rate));
  const o3 = (await contractOf(p1.tag))[0]?.overrides?.[0];
  check('A tag override reads with its tags mirrored into override_specifiers, one per tag', JSON.stringify(o3?.override_specifiers) === JSON.stringify([{ product_tags: [TAG] }]), JSON.stringify(o3?.override_specifiers));
  const o4 = (await contractOf(p1.tiered))[0]?.overrides?.[0];
  check('A tiered override reads as type TIERED with override_tiers and its priority', o4?.type === 'TIERED' && o4?.override_tiers?.length === 2 && o4?.priority === 1, JSON.stringify({ tiers: o4?.override_tiers, priority: o4?.priority }));

  const d1 = Object.fromEntries(await Promise.all(Object.entries(p1).map(async ([n, c]) => [n, await invoiceFor(c, monthStart, 'DRAFT')])));
  check('Metronome bills the multiplier customer 50.00', usageTotal(d1.multiplier) === 5000, `usage ${usageTotal(d1.multiplier)}`);
  check('Metronome bills the overwrite customer 70.00', usageTotal(d1.overwrite) === 7000, `usage ${usageTotal(d1.overwrite)}`);
  check('Metronome bills the tag customer 50.00 (the product has the tag)', usageTotal(d1.tag) === 5000, `usage ${usageTotal(d1.tag)}`);
  check('Metronome bills the tiered customer 70.00 (400 × 10¢ + 600 × 5¢)', usageTotal(d1.tiered) === 7000, `usage ${usageTotal(d1.tiered)}`);

  const r1 = await assure('this-month', Object.values(p1).map((c) => `${c.alias}-now,${c.alias},1000,${EVENT_AT}`));
  check('assure finds nothing on the four overrides', r1.discrepancies.length === 0, findings(r1).join('; ') || 'no findings');
  check('assure prices all four with their contract override', /4 customers: 4 priced with a contract override/.test(r1.compared.join('\n')), contractsLine(r1));
  await archiveAll(); // always: the trial allows 4 at once, so phase 2 needs the slots

  // ================= Phase 2: credits and commits, backdated =================
  const p2 = { credit: await customer('credit'), commit: await customer('commit'), postpaid: await customer('postpaid'), unbilled: await customer('unbilled') };
  const back = [p2.commit, p2.postpaid, p2.unbilled];
  // Usage first, counted, then the contracts: a backdated contract's past invoice is finalized when it is created.
  await api('POST', '/v1/ingest', [...back.map((c) => ev(c, PREV_EVENT, 'prev')), ...[p2.credit, p2.commit].map((c) => ev(c, EVENT_AT, 'now'))]);
  check('Metronome counted the usage before the contracts existed', await counted(Object.values(p2), { credit: 1000, commit: 2000, postpaid: 1000, unbilled: 1000 }));
  const minimum = (extra = {}) => ({ type: 'POSTPAID', product_id: FIXED, name: 'bc-e2e minimum', access_schedule: { schedule_items: [{ amount: 15000, starting_at: PREV, ending_before: START }] }, invoice_schedule: { schedule_items: [{ timestamp: START, amount: 15000 }], ...extra }, applicable_product_ids: [PRODUCT], priority: 1 });
  await api('POST', '/v1/contracts/create', { customer_id: p2.credit.id, starting_at: START, rate_card_id: RATE_CARD, credits: [{ product_id: FIXED, name: 'bc-e2e credit', access_schedule: { schedule_items: [{ amount: 5000, starting_at: START, ending_before: YEAR_ON }] }, applicable_product_ids: [PRODUCT], priority: 1 }] });
  await api('POST', '/v1/contracts/create', { customer_id: p2.commit.id, starting_at: PREV, rate_card_id: RATE_CARD, commits: [{ type: 'PREPAID', product_id: FIXED, name: 'bc-e2e commit', access_schedule: { schedule_items: [{ amount: 15000, starting_at: PREV, ending_before: YEAR_ON }] }, applicable_product_ids: [PRODUCT], priority: 1 }] });
  await api('POST', '/v1/contracts/create', { customer_id: p2.postpaid.id, starting_at: PREV, rate_card_id: RATE_CARD, commits: [minimum()] });
  await api('POST', '/v1/contracts/create', { customer_id: p2.unbilled.id, starting_at: PREV, rate_card_id: RATE_CARD, commits: [minimum({ do_not_invoice: true })] });
  console.log(`Phase 2: 4 customers; credit from ${START}; commit, postpaid and unbilled backdated to ${PREV}.`);

  const credit = (await contractOf(p2.credit))[0]?.credits?.[0];
  const item = credit?.access_schedule?.schedule_items?.[0];
  check('A credit reads with access_schedule { credit_type "USD (cents)", schedule_items [{ id, amount, … }] } and a *_SEGMENT_START ledger entry',
    credit?.access_schedule?.credit_type?.name === 'USD (cents)' && item?.amount === 5000 && (credit?.ledger ?? []).some((e) => /_SEGMENT_START$/.test(e.type) && e.segment_id === item?.id), JSON.stringify({ schedule: credit?.access_schedule?.schedule_items, ledger: (credit?.ledger ?? []).map((e) => e.type) }));
  const creditDraft = await invoiceFor(p2.credit, monthStart, 'DRAFT');
  check('The credit customer\'s draft bills 100.00 and draws 50.00 from the credit', usageTotal(creditDraft) === 10000 && applied(creditDraft) === -5000, `usage ${usageTotal(creditDraft)}, applied ${applied(creditDraft)}`);

  const commitPrev = await invoiceFor(p2.commit, prevStart, 'FINALIZED');
  const commitNow = await invoiceFor(p2.commit, monthStart, 'DRAFT');
  check('Prepaid commit: last month\'s invoice is FINALIZED at once, 100.00 all drawn from the commit', usageTotal(commitPrev) === 10000 && applied(commitPrev) === -10000, `usage ${usageTotal(commitPrev)}, applied ${applied(commitPrev)}`);
  check('Prepaid commit: this month\'s draft draws the 50.00 left', usageTotal(commitNow) === 10000 && applied(commitNow) === -5000, `usage ${usageTotal(commitNow)}, applied ${applied(commitNow)}`);
  const commit = (await contractOf(p2.commit))[0]?.commits?.[0];
  const ded = (commit?.ledger ?? []).find((e) => /_AUTOMATED_INVOICE_DEDUCTION$/.test(e.type) && e.invoice_id === commitPrev?.id);
  check('Prepaid commit: last month\'s draw-down is dated at the end of last month\'s period, with its invoice_id', Boolean(ded) && Date.parse(ded.timestamp) === monthStart, JSON.stringify((commit?.ledger ?? []).map((e) => ({ type: e.type, at: e.timestamp, amount: e.amount }))));

  const pp = await invoiceFor(p2.postpaid, prevStart, 'FINALIZED');
  check('Postpaid: last month bills the usage (100.00); the commitment\'s applied line is not in the invoice total', usageTotal(pp) === 10000 && pp?.total === 10000, `usage ${usageTotal(pp)}, applied ${applied(pp)}, total ${pp?.total}`);
  const ppCommit = (await contractOf(p2.postpaid))[0]?.commits?.[0];
  const trueUp = (ppCommit?.ledger ?? []).find((e) => /_TRUEUP$/.test(e.type));
  check('Postpaid: Metronome records a 50.00 true-up (POSTPAID_COMMIT_TRUEUP) with its invoice', Math.abs(trueUp?.amount ?? 0) === 5000 && Boolean(trueUp?.invoice_id), JSON.stringify((ppCommit?.ledger ?? []).map((e) => ({ type: e.type, at: e.timestamp, amount: e.amount }))));
  const unCommit = (await contractOf(p2.unbilled))[0]?.commits?.[0];
  console.log(`  unbilled ledger: ${JSON.stringify((unCommit?.ledger ?? []).map((e) => ({ type: e.type, amount: e.amount, invoice: Boolean(e.invoice_id) })))}`);

  const rows = [
    ...back.map((c) => `${c.alias}-prev,${c.alias},1000,${PREV_EVENT}`),
    ...[p2.credit, p2.commit].map((c) => `${c.alias}-now,${c.alias},1000,${EVENT_AT}`),
  ];
  const last = await assure(ym(prevStart), rows);
  const lastFound = findings(last);
  check(`assure ${ym(prevStart)}: exactly one finding, the unbilled commitment's 50.00 shortfall (potential)`,
    last.discrepancies.length === 1 && last.discrepancies[0].customer === p2.unbilled.alias && last.discrepancies[0].cause === 'commitment_shortfall' && last.discrepancies[0].confidence === 'potential' && last.discrepancies[0].impact.amountMinor === 5000,
    lastFound.join('; ') || 'no findings');
  check(`assure ${ym(prevStart)}: the prepaid commit and both commitments checked`, /\d+ customers: 0 priced with a contract override, 1 with prepaid commits and credits checked from the contract ledgers, 2 with a postpaid commitment ending in the period/.test(last.compared.join('\n')), contractsLine(last));
  const cur = await assure(ym(monthStart), rows);
  check(`assure ${ym(monthStart)}: nothing found (last month's draw-down counted by its invoice)`, cur.discrepancies.length === 0, findings(cur).join('; ') || 'no findings');
  const ctl = await assure(ym(monthStart), rows, ['--credits', { file: 'credits.csv', text: `customer,balance\n${p2.credit.alias},80.00\n` }]);
  const miss = ctl.discrepancies.find((x) => x.customer === p2.credit.alias && x.cause === 'credit_not_applied');
  check('Control: with --credits 80.00, assure reports the 30.00 the credit customer\'s invoice did not draw, as potential', miss?.confidence === 'potential' && Math.abs(miss?.impact.amountMinor ?? 0) === 3000, miss ? `${miss.confidence} ${miss.impact.amount}` : findings(ctl).join('; ') || 'no finding');
} catch (e) {
  console.error(redact(e.message));
  results.push(false);
} finally {
  if (!keep) { const n = made.length; await archiveAll(); if (n) console.log(`Archived ${n} customers (their contracts too; their invoices voided).`); }
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks passed (Metronome contracts end to end, ${new Date().toISOString().slice(0, 10)}).`);
process.exit(failed ? 1 : 0);
