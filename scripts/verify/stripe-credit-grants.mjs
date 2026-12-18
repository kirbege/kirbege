// End to end in Stripe TEST mode: billing credits (credit grants), from the grants Stripe holds to the credit on the
// invoices it finalizes to what Kirbege reads and reports (roadmap V4, for B11). Each case checks one rule the
// credit reader (packages/stripe/src/credits.ts) takes from Stripe's documentation, or, where the documentation
// leaves it open, records what Stripe did (printed as "observed", not pass or fail). Takes about 10 minutes.
//
//   STRIPE_SECRET_KEY=sk_test_... node scripts/verify/stripe-credit-grants.mjs run [--keep]
//   node scripts/verify/stripe-credit-grants.mjs cleanup        # if a run was stopped part way
//
// Twelve customers on four test clocks, each on price A (10¢ a unit, metered) with 500 units in January 2027 (50.00)
// unless said otherwise:
//   plain             a 30.00 grant                                         → 30.00 of credit, 20.00 billed
//   two               a 20.00 promotional grant (priority 10), and a 20.00 paid grant made on 21 January; 300 units
//                                                                           → 20.00 from the first, 10.00 from the second
//   coupon            20% off, and a 100.00 grant                           → credit after the discount: 40.00
//   scoped-own        a 30.00 grant limited to price A                      → 30.00 of credit
//   scoped-other      a 30.00 grant limited to price B                      → none: held back
//   later             a 30.00 grant effective at 00:30 on 1 February: after the period ends, before the invoice
//                     finalizes                                             → none (Stripe compares with the period end)
//   expired           a 30.00 grant that expires on 20 January              → none: lost, not held back
//   expires-in-draft  a 30.00 grant that expires at 00:30 on 1 February: after the period ends, before the invoice
//                     finalizes                                             → 30.00 (again the period end decides)
//   eur               a 30.00 EUR grant, the subscription in USD            → none: held back, in another currency
//   voided            a 30.00 grant voided on 21 January                    → none: gone, not held back
//   expire-now        a 30.00 grant expired through the API on 21 January   → none: lost, not held back
//   pending           a 30.00 grant effective on 10 February, and another like it voided on 21 January
//                                                                           → none: the first held back, the second gone
// Then February on the first clock (100 units each): the next invoice draws on what January left, and January, read
// again after it, must read as it did.
//
// Safety: only sk_test_ / rk_test_ keys; every object Stripe returns is checked for livemode=false; the key is
// never printed (errors are redacted) and never written. It creates four test clocks (12 customers), a meter, a
// product, two prices, a coupon and the grants; cleanup deletes the clocks (and their customers) and the coupon, and
// deactivates the rest. Kirbege itself only reads: every write here sets the test up.
// State: .kirbege-env/stripe-credit-grants/ (mode 700, git-ignored). Needs `npm run build` first.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = process.env.STRIPE_SECRET_KEY ?? '';
if (!/^(sk|rk)_test_/.test(KEY)) { console.error('Refusing: STRIPE_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_).'); process.exit(2); }
const DIR = join(ROOT, '.kirbege-env/stripe-credit-grants');
const RESULT = join(ROOT, '.kirbege-env/stripe-credit-grants.result.json');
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
const isoOf = (u) => (u == null ? null : new Date(u * 1000).toISOString().replace('.000Z', 'Z'));
const idOf = (v) => (v == null ? null : typeof v === 'string' ? v : v.id);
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
  for (const inv of list.data) out.push({ ...inv, lines: (await api('GET', `/v1/invoices/${inv.id}/lines`, { limit: 100 })).data });
  return out;
}
/** The invoice of the period that ends at `end`. */
const cycle = (invs, end) => invs.find((i) => i.billing_reason === 'subscription_cycle' && i.period_end === unix(end));
// The three amounts the reader takes from an invoice: its lines, its discounts, and its pretax credits that are not discounts.
const usageOn = (inv) => (inv?.lines ?? []).reduce((s, l) => s + l.amount, 0);
const discountOn = (inv) => (inv?.total_discount_amounts ?? []).reduce((s, d) => s + d.amount, 0);
const creditOn = (inv) => (inv?.total_pretax_credit_amounts ?? []).filter((c) => c.type !== 'discount').reduce((s, c) => s + c.amount, 0);
const amounts = (inv) => (inv ? { usage: usageOn(inv), discount: discountOn(inv), credit: creditOn(inv), total: inv.total } : null);
async function creditsOf(customer) {
  const grants = (await api('GET', '/v1/billing/credit_grants', { customer, limit: 100 })).data;
  const ledger = grants.length ? (await api('GET', '/v1/billing/credit_balance_transactions', { customer, limit: 100 })).data : [];
  return { grants, ledger };
}
const entry = (t) => ({ kind: t.credit?.type ?? t.debit?.type ?? null, type: t.type, value: (t.credit ?? t.debit)?.amount?.monetary?.value ?? null, grant: idOf(t.credit_grant), invoice: idOf(t.debit?.credits_applied?.invoice ?? t.credit?.credits_application_invoice_voided?.invoice), created: isoOf(t.created), effective_at: isoOf(t.effective_at) });
const grant = (customer, name, value, more = {}) => api('POST', '/v1/billing/credit_grants', {
  customer, name: `Kirbege ${name}`, category: 'paid',
  amount: { type: 'monetary', monetary: { currency: 'usd', value } },
  applicability_config: { scope: { price_type: 'metered' } },
  ...more,
});

// ---- Checks -----------------------------------------------------------------------------------------------------
const results = [];
function check(name, ok, detail = '') { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); }
function observe(name, value) { results.push({ name, ok: null, observed: value }); console.log(`• observed: ${name}\n    ${JSON.stringify(value)}`); }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const START = '2027-01-01T00:00:00Z';
const JAN = [START, '2027-02-01T00:00:00Z'];
const FEB = ['2027-02-01T00:00:00Z', '2027-03-01T00:00:00Z'];
const IN_DRAFT = '2027-02-01T00:30:00Z'; // after January's period ends, before its invoice finalizes (an hour after it is made)
const PENDING = '2027-02-10T00:00:00Z'; // after January's invoice finalizes
const CLOCKS = { A: ['plain', 'two', 'coupon'], B: ['scoped-own', 'scoped-other', 'later'], C: ['expired', 'expires-in-draft', 'eur'], D: ['voided', 'expire-now', 'pending'] };
const UNITS = { two: 300 };
const units = (name) => UNITS[name] ?? 500;

async function setup() {
  if (state.clocks) throw new Error('A previous run left objects behind: run `cleanup` first.');
  state.tag = Date.now().toString(36);
  state.eventName = `bc_cg_${state.tag}`;
  state.meter = (await api('POST', '/v1/billing/meters', { display_name: `Kirbege credit grants ${state.tag}`, event_name: state.eventName, default_aggregation: { formula: 'sum' }, value_settings: { event_payload_key: 'value' }, customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' } })).id; save();
  state.product = (await api('POST', '/v1/products', { name: `Kirbege credit grants units ${state.tag}` })).id; save();
  const price = (cents, nick) => api('POST', '/v1/prices', { product: state.product, currency: 'usd', unit_amount_decimal: cents, nickname: nick, recurring: { interval: 'month', usage_type: 'metered', meter: state.meter } });
  state.priceA = (await price('10', 'A 10c')).id; state.priceB = (await price('20', 'B 20c')).id; save();
  state.coupon = (await api('POST', '/v1/coupons', { percent_off: 20, duration: 'forever', name: `Kirbege credit grants ${state.tag}` })).id; save();
  state.clocks = {}; state.customers = {}; state.grants = {};
  for (const [clock, names] of Object.entries(CLOCKS)) {
    state.clocks[clock] = (await api('POST', '/v1/test_helpers/test_clocks', { frozen_time: unix(START), name: `Kirbege credit grants ${clock} ${state.tag}` })).id; save();
    for (const name of names) {
      const c = await api('POST', '/v1/customers', { name: `Kirbege credit ${name}`, email: `credit-${name}@example.com`, test_clock: state.clocks[clock] });
      const sub = await api('POST', '/v1/subscriptions', { customer: c.id, collection_method: 'send_invoice', days_until_due: 30, items: { 0: { price: state.priceA } }, ...(name === 'coupon' ? { discounts: { 0: { coupon: state.coupon } } } : {}) });
      state.customers[name] = { id: c.id, sub: sub.id }; save();
    }
  }
  const C = state.customers;
  const made = async (name, key, p) => { state.grants[key] = (await p).id; save(); return name; };
  await made('plain', 'plain', grant(C.plain.id, 'plain', 3000));
  await made('two', 'promo', grant(C.two.id, 'two: promotional', 2000, { category: 'promotional', priority: 10 }));
  await made('coupon', 'coupon', grant(C.coupon.id, 'coupon', 10000));
  await made('scoped-own', 'scoped-own', grant(C['scoped-own'].id, 'scoped to price A', 3000, { applicability_config: { scope: { prices: { 0: { id: state.priceA } } } } }));
  await made('scoped-other', 'scoped-other', grant(C['scoped-other'].id, 'scoped to price B', 3000, { applicability_config: { scope: { prices: { 0: { id: state.priceB } } } } }));
  await made('later', 'later', grant(C.later.id, 'effective in the draft hour', 3000, { effective_at: unix(IN_DRAFT) }));
  await made('expired', 'expired', grant(C.expired.id, 'expires on 20 January', 3000, { expires_at: unix('2027-01-20T00:00:00Z') }));
  await made('expires-in-draft', 'expires-in-draft', grant(C['expires-in-draft'].id, 'expires in the draft hour', 3000, { expires_at: unix(IN_DRAFT) }));
  await made('eur', 'eur', grant(C.eur.id, 'EUR grant', 3000, { amount: { type: 'monetary', monetary: { currency: 'eur', value: 3000 } } }));
  await made('voided', 'voided', grant(C.voided.id, 'voided on 21 January', 3000));
  await made('expire-now', 'expire-now', grant(C['expire-now'].id, 'expired through the API on 21 January', 3000));
  await made('pending', 'pending', grant(C.pending.id, 'effective on 10 February', 3000, { effective_at: unix(PENDING) }));
  await made('pending', 'pending-voided', grant(C.pending.id, 'effective on 10 February, voided on 21 January', 3000, { effective_at: unix(PENDING) }));
  console.log(`Set up ${Object.keys(CLOCKS).length} test clocks, meter ${state.meter}, ${Object.keys(C).length} customers, ${Object.keys(state.grants).length} grants.`);
}

/** January on one clock: usage on the 5th, the invoice made at the period end and finalized an hour later. */
async function january(clock) {
  const C = state.customers; const id = state.clocks[clock]; const names = CLOCKS[clock];
  await advance(id, '2027-01-06T00:00:00Z');
  for (const n of names) await meterEvent(C[n].id, units(n), '2027-01-05T12:00:00Z');
  for (const n of names) if (!(await waitMeter(C[n].id, ...JAN, units(n)))) throw new Error(`the meter did not count ${n}'s usage`);
  await advance(id, '2027-01-21T00:00:00Z');
  // A grant made during the period: what matters is the balance when the invoice finalizes.
  if (clock === 'A') { state.grants.paid = (await grant(C.two.id, 'two: paid, made on 21 January', 2000)).id; save(); }
  if (clock === 'D') {
    await api('POST', `/v1/billing/credit_grants/${state.grants.voided}/void`);
    await api('POST', `/v1/billing/credit_grants/${state.grants['expire-now']}/expire`);
    await api('POST', `/v1/billing/credit_grants/${state.grants['pending-voided']}/void`);
  }
  await advance(id, '2027-02-01T00:00:30Z');
  if (clock === 'A') {
    const draft = cycle(await invoicesOf(C.plain.id), JAN[1]);
    observe('plain: the draft, before it finalizes (Stripe applies credits at finalization)', draft ? { status: draft.status, ...amounts(draft) } : null);
  }
  await advance(id, '2027-02-01T01:30:00Z');
}

/** February on clock A: 100 units each, billed on 1 March from what January left of the grants. */
async function february() {
  const C = state.customers; const id = state.clocks.A;
  await advance(id, '2027-02-06T00:00:00Z');
  for (const n of CLOCKS.A) await meterEvent(C[n].id, 100, '2027-02-05T12:00:00Z');
  for (const n of CLOCKS.A) if (!(await waitMeter(C[n].id, ...FEB, 100))) throw new Error(`the meter did not count ${n}'s February usage`);
  await advance(id, '2027-03-01T01:30:00Z');
}

/** What Stripe did in January, case by case. Returns each customer's January invoice and credits for the reader checks. */
async function stripeJanuary() {
  const C = state.customers; const G = state.grants;
  const got = {};
  for (const n of Object.keys(C)) got[n] = { inv: cycle(await invoicesOf(C[n].id), JAN[1]), ...(await creditsOf(C[n].id)) };
  const a = (n) => amounts(got[n].inv);
  const applied = (n, g) => got[n].ledger.filter((t) => t.debit?.type === 'credits_applied' && idOf(t.credit_grant) === g && idOf(t.debit.credits_applied?.invoice) === got[n].inv?.id).reduce((s, t) => s + t.debit.amount.monetary.value, 0);
  const kinds = (n) => got[n].ledger.map((t) => `${t.credit?.type ?? t.debit?.type} ${(t.credit ?? t.debit)?.amount?.monetary?.value}`).sort();

  observe('plain: the invoice\'s total_pretax_credit_amounts and its line\'s pretax_credit_amounts', { invoice: got.plain.inv?.total_pretax_credit_amounts, line: got.plain.inv?.lines[0]?.pretax_credit_amounts });
  observe('plain: the grant and its ledger (times: the test clock\'s or the wall clock\'s)', { grant: got.plain.grants.map((g) => ({ created: isoOf(g.created), effective_at: isoOf(g.effective_at), expires_at: isoOf(g.expires_at), priority: g.priority, category: g.category, scope: g.applicability_config?.scope })), ledger: got.plain.ledger.map(entry), invoice: { created: isoOf(got.plain.inv?.created), finalized_at: isoOf(got.plain.inv?.status_transitions?.finalized_at), period_end: isoOf(got.plain.inv?.period_end) } });
  check('plain: 50.00 of usage, 30.00 of credit, 20.00 billed', same(a('plain'), { usage: 5000, discount: 0, credit: 3000, total: 2000 }), JSON.stringify(a('plain')));
  check('plain: the ledger has credits_granted 3000 and credits_applied 3000 naming the invoice', same(kinds('plain'), ['credits_applied 3000', 'credits_granted 3000']) && applied('plain', G.plain) === 3000, kinds('plain').join(', '));
  check('plain: the applied entry names the invoice line', got.plain.ledger.some((t) => t.debit?.credits_applied?.invoice_line_item === got.plain.inv?.lines[0]?.id), String(got.plain.ledger.find((t) => t.debit)?.debit?.credits_applied?.invoice_line_item));

  check('two: 30.00 of usage, all paid from credit', same(a('two'), { usage: 3000, discount: 0, credit: 3000, total: 0 }), JSON.stringify(a('two')));
  check('two: the promotional grant with the higher priority is used first (20.00), the grant made during the period after it (10.00)', applied('two', G.promo) === 2000 && applied('two', G.paid) === 1000, `promotional ${applied('two', G.promo)}, paid ${applied('two', G.paid)}`);

  observe('coupon: the invoice\'s total_discount_amounts and total_pretax_credit_amounts', { discounts: got.coupon.inv?.total_discount_amounts, pretax: got.coupon.inv?.total_pretax_credit_amounts });
  check('coupon: credit applies after the discount (50.00 of usage, 10.00 off, 40.00 of credit, nothing billed)', a('coupon')?.usage === 5000 && a('coupon')?.discount === 1000 && a('coupon')?.credit === 4000 && a('coupon')?.total === 0, JSON.stringify(a('coupon')));

  check('scoped-own: a grant limited to the price the usage is billed on applies (30.00)', a('scoped-own')?.credit === 3000 && a('scoped-own')?.total === 2000, JSON.stringify(a('scoped-own')));
  observe('scoped-own: the grant\'s applicability_config and the line\'s price', { scope: got['scoped-own'].grants[0]?.applicability_config, linePrice: got['scoped-own'].inv?.lines[0]?.pricing?.price_details?.price ?? got['scoped-own'].inv?.lines[0]?.price?.id ?? null });
  check('scoped-other: a grant limited to another price does not apply (50.00 billed)', a('scoped-other')?.credit === 0 && a('scoped-other')?.total === 5000, JSON.stringify(a('scoped-other')));

  observe('later: a grant effective after the period ends and before the invoice finalizes', { invoice: a('later'), ledger: got.later.ledger.map(entry) });
  check('later: it does not apply (Stripe compares the grant\'s effective_at with the invoice\'s period end, not with its finalization)', a('later')?.credit === 0 && a('later')?.total === 5000, JSON.stringify(a('later')));

  check('expired: a grant that expired during the period does not apply (50.00 billed)', a('expired')?.credit === 0 && a('expired')?.total === 5000, JSON.stringify(a('expired')));
  // Whether Stripe writes an entry for the expiry is not what the reader goes by (it reads expires_at): recorded.
  observe('expired: its ledger, eleven days after the grant expired', got.expired.ledger.map(entry));

  observe('expires-in-draft: a grant that expires after the period ends and before the invoice finalizes', { invoice: a('expires-in-draft'), ledger: got['expires-in-draft'].ledger.map(entry) });
  check('expires-in-draft: it applies (Stripe compares the grant\'s expires_at with the invoice\'s period end, not with its finalization)', a('expires-in-draft')?.credit === 3000 && a('expires-in-draft')?.total === 2000, JSON.stringify(a('expires-in-draft')));

  observe('eur: a EUR grant on a USD invoice', { invoice: a('eur'), grants: got.eur.grants.map((g) => g.amount?.monetary), ledger: got.eur.ledger.map(entry) });
  check('eur: a grant in another currency does not apply (50.00 billed)', a('eur')?.credit === 0 && a('eur')?.total === 5000, JSON.stringify(a('eur')));

  const gone = (n) => ({ invoice: a(n), grant: got[n].grants.map((g) => ({ voided_at: isoOf(g.voided_at), expires_at: isoOf(g.expires_at) })), ledger: got[n].ledger.map(entry) });
  observe('voided: a grant voided during the period', gone('voided'));
  check('voided: it does not apply (50.00 billed), and the grant carries voided_at', a('voided')?.credit === 0 && a('voided')?.total === 5000 && got.voided.grants[0]?.voided_at != null, JSON.stringify(a('voided')));
  observe('expire-now: a grant expired through the API during the period', gone('expire-now'));
  check('expire-now: it does not apply (50.00 billed), and the grant\'s expires_at is the time it was expired', a('expire-now')?.credit === 0 && a('expire-now')?.total === 5000 && got['expire-now'].grants[0]?.expires_at === unix('2027-01-21T00:00:00Z'), JSON.stringify(gone('expire-now').grant));

  // The reader goes by this: a grant has no ledger entry until it takes effect.
  observe('pending: two grants not yet in effect when the invoice finalized, one of them voided', { invoice: a('pending'), grants: got.pending.grants.map((g) => ({ created: isoOf(g.created), effective_at: isoOf(g.effective_at), voided_at: isoOf(g.voided_at) })), ledger: got.pending.ledger.map(entry) });
  check('pending: neither applies (50.00 billed)', a('pending')?.credit === 0 && a('pending')?.total === 5000, JSON.stringify(a('pending')));
  check('pending: a grant has no credits_granted entry before it takes effect', !got.pending.ledger.some((t) => t.credit?.type === 'credits_granted'), kinds('pending').join(', ') || 'no entries');
  return got;
}

// ---- Kirbege on the same account --------------------------------------------------------------------------------
/** The reader on its own (GET only): each customer's position from their grants, as of January's invoice. */
async function reader(got) {
  const { StripeClient, fetchStripeCredits } = await import(join(ROOT, 'packages/stripe/dist/index.js'));
  const C = state.customers;
  const input = {};
  for (const [n, g] of Object.entries(got)) {
    if (!g.inv) continue;
    input[C[n].id] = [{ id: g.inv.id, currency: g.inv.currency, status: g.inv.status, periodEnd: isoOf(g.inv.period_end), finalizedAt: isoOf(g.inv.status_transitions?.finalized_at), usagePrices: [state.priceA], creditMinor: creditOn(g.inv) }];
  }
  const r = await fetchStripeCredits(new StripeClient(KEY), input);
  const p = (n) => { const x = r.positions[C[n].id]; return x ? { available: x.availableMinor, held: x.heldMinor, ...(x.heldOtherCurrencies ? { other: x.heldOtherCurrencies } : {}) } : null; };
  observe('reader: positions', Object.fromEntries(Object.keys(C).map((n) => [n, p(n)])));
  observe('reader: not checked, warnings', { notChecked: r.notChecked, warnings: r.warnings });
  check('reader: nothing it could not read (its ledger agrees with every invoice)', r.notChecked.length === 0 && r.warnings.length === 0, [...r.notChecked, ...r.warnings].join(' | '));
  check('reader plain: 30.00 available', same(p('plain'), { available: 3000, held: 0 }), JSON.stringify(p('plain')));
  check('reader two: 40.00 available (both grants, before the invoice used any)', same(p('two'), { available: 4000, held: 0 }), JSON.stringify(p('two')));
  check('reader coupon: 100.00 available', same(p('coupon'), { available: 10000, held: 0 }), JSON.stringify(p('coupon')));
  check('reader scoped-own: 30.00 available', same(p('scoped-own'), { available: 3000, held: 0 }), JSON.stringify(p('scoped-own')));
  check('reader scoped-other: 30.00 held back, none available', same(p('scoped-other'), { available: 0, held: 3000 }), JSON.stringify(p('scoped-other')));
  check('reader later: 30.00 held back, none available', same(p('later'), { available: 0, held: 3000 }), JSON.stringify(p('later')));
  check('reader expired: no position (the credit was lost before the invoice, not kept from it)', p('expired') === null, JSON.stringify(p('expired')));
  check('reader expires-in-draft: 30.00 available', same(p('expires-in-draft'), { available: 3000, held: 0 }), JSON.stringify(p('expires-in-draft')));
  check('reader eur: held in EUR, added to no USD amount', same(p('eur'), { available: 0, held: 0, other: ['EUR'] }), JSON.stringify(p('eur')));
  check('reader voided: no position (a voided grant is neither available nor held back)', p('voided') === null, JSON.stringify(p('voided')));
  check('reader expire-now: no position', p('expire-now') === null, JSON.stringify(p('expire-now')));
  check('reader pending: 30.00 held back (the grant not yet in effect), nothing for the voided one', same(p('pending'), { available: 0, held: 3000 }), JSON.stringify(p('pending')));
}

async function assure() {
  const { main } = await import(join(ROOT, 'packages/cli/dist/cli.js'));
  // Test clocks only: Stripe filters a test-clock invoice's `created` by its real creation time, not the clock's.
  const testClockFetch = (url, init) => { const u = new URL(url); if (u.pathname === '/v1/invoices') for (const k of [...u.searchParams.keys()]) if (k.startsWith('created')) u.searchParams.delete(k); return fetch(u.toString(), init); };
  const C = state.customers;
  const run = async (name, period, now, ledger) => {
    const dir = join(DIR, name); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1
meter: { eventName: ${state.eventName}, profile: stripe }
plans:
  a: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, stripe: { price: ${state.priceA} } }
assure: { ledger: ledger.csv, period: ${period}, plan: a, usage: stripe, invoices: stripe, failOn: never }
`);
    writeFileSync(join(dir, 'ledger.csv'), `id,customer,quantity,timestamp\n${ledger.map((r, i) => `${name}${i},${r.join(',')}`).join('\n')}\n`);
    let out = ''; let err = '';
    const cwd = process.cwd(); process.chdir(dir);
    try {
      const code = await main(['assure', '-c', 'kirbege.yml', '--json'], { fetch: testClockFetch, stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, now: () => new Date(now), env: process.env });
      if (code > 1) throw new Error(redact(err || out));
    } finally { process.chdir(cwd); }
    const r = JSON.parse(out);
    const name_ = (id) => Object.keys(C).find((n) => C[n].id === id) ?? id;
    return {
      findings: r.discrepancies.map((d) => [name_(d.customer), d.confidence, d.cause, d.impact?.amount ?? null]).sort(),
      credit: [...r.notChecked, ...r.warnings].filter((s) => /credit|add up to/i.test(s)).map((s) => Object.entries(C).reduce((t, [n, c]) => t.split(c.id).join(n), s)),
    };
  };
  const janLedger = Object.keys(C).map((n) => [C[n].id, units(n), '2027-01-05T12:00:00Z']);
  // What January must show: the credit Stripe's rules kept from an invoice while the customer paid for usage, to
  // investigate. Nothing where the credit applied, expired, or covered the usage.
  const expected = [
    ['eur', 'investigate', 'credit_held_back', null],
    ['later', 'investigate', 'credit_held_back', '-30.00'],
    ['pending', 'investigate', 'credit_held_back', '-30.00'],
    ['scoped-other', 'investigate', 'credit_held_back', '-30.00'],
  ];
  const jan = await run('jan', '2027-01', '2027-02-01T02:00:00Z', janLedger);
  observe('assure, January: findings, and what it says about credit', jan);
  check('assure, January: exactly the credit held back from scoped-other, later and pending (30.00 each, to investigate) and the EUR grant (named, not priced); nothing for a grant that expired or was voided', same(jan.findings, expected), JSON.stringify(jan.findings));
  check('assure, January: no reading it gave up on, and every invoice\'s lines add up to its total', !jan.credit.some((s) => /is off|more than the|could not be read|add up to/.test(s)), jan.credit.filter((s) => /is off|more than the|could not be read|add up to/.test(s)).join(' | '));
  check('assure, January: it says how many customers\' credit it checked against Stripe credit grants', jan.credit.some((s) => /^Prepaid credit is checked for \d+ customers? against Stripe credit grants/.test(s)), jan.credit.find((s) => s.startsWith('Prepaid credit is checked')) ?? 'not said');
  return { run, janLedger, expected, jan };
}

async function afterFebruary({ run, janLedger, expected, jan }) {
  const C = state.customers;
  const feb = {};
  for (const n of CLOCKS.A) feb[n] = amounts(cycle(await invoicesOf(C[n].id), FEB[1]));
  observe('February invoices on the first clock (100 units each)', feb);
  check('plain, February: the grant is used up, 10.00 billed', feb.plain?.credit === 0 && feb.plain?.total === 1000, JSON.stringify(feb.plain));
  check('two, February: the 10.00 January left of the second grant pays the invoice', feb.two?.credit === 1000 && feb.two?.total === 0, JSON.stringify(feb.two));
  check('coupon, February: 8.00 of credit after the discount, from the 60.00 left', feb.coupon?.discount === 200 && feb.coupon?.credit === 800 && feb.coupon?.total === 0, JSON.stringify(feb.coupon));
  observe('two: its ledger after February', (await creditsOf(C.two.id)).ledger.map(entry));
  const late = await run('jan-late', '2027-01', '2027-03-01T02:00:00Z', janLedger);
  check('assure, January read after February\'s invoices: the same findings, and no reading it gave up on', same(late.findings, expected) && same(late.credit, jan.credit), JSON.stringify(late));
  const febRun = await run('feb', '2027-02', '2027-03-01T02:00:00Z', CLOCKS.A.map((n) => [C[n].id, 100, '2027-02-05T12:00:00Z']));
  observe('assure, February: findings, and what it says about credit', febRun);
  check('assure, February: nothing found, and no reading it gave up on', febRun.findings.length === 0 && !febRun.credit.some((s) => /is off|more than the|could not be read|add up to/.test(s)), JSON.stringify(febRun));
}

async function cleanup() {
  for (const c of Object.values(state.clocks ?? {})) await api('DELETE', `/v1/test_helpers/test_clocks/${c}`).catch(() => {});
  if (state.coupon) await api('DELETE', `/v1/coupons/${state.coupon}`).catch(() => {});
  if (state.meter) await api('POST', `/v1/billing/meters/${state.meter}/deactivate`).catch(() => {});
  for (const p of [state.priceA, state.priceB]) if (p) await api('POST', `/v1/prices/${p}`, { active: false }).catch(() => {});
  if (state.product) await api('POST', `/v1/products/${state.product}`, { active: false }).catch(() => {});
  rmSync(DIR, { recursive: true, force: true });
  console.log('Cleaned up: deleted the test clocks (and their customers) and the coupon; deactivated the meter, prices and product.');
}

const cmd = process.argv[2];
try {
  if (cmd === 'run') {
    await setup();
    try {
      // The clocks are independent: run them side by side (Stripe's test clocks are the slow part).
      const settled = await Promise.allSettled(Object.keys(CLOCKS).map((c) => january(c)));
      for (const s of settled) if (s.status === 'rejected') check('a clock ran to the end of January', false, redact(s.reason?.message ?? s.reason));
      const got = await stripeJanuary();
      await reader(got).catch((e) => check('the reader ran', false, redact(e.message)));
      const first = await assure().catch((e) => { check('kirbege assure ran', false, redact(e.message)); return null; });
      await february();
      if (first) await afterFebruary(first).catch((e) => check('February ran', false, redact(e.message)));
    } finally { if (!process.argv.includes('--keep')) await cleanup(); }
    writeFileSync(RESULT, JSON.stringify({ run: new Date().toISOString(), results }, null, 2), { mode: 0o600 });
    const checked = results.filter((r) => r.ok !== null);
    const failed = checked.filter((r) => !r.ok).length;
    console.log(`\n${checked.length - failed} of ${checked.length} checks passed (Stripe credit grants end to end, ${new Date().toISOString().slice(0, 10)}); ${results.length - checked.length} observations recorded in ${RESULT}.`);
    process.exit(failed ? 1 : 0);
  } else if (cmd === 'cleanup') await cleanup();
  else { console.error('usage: run [--keep] | cleanup'); process.exit(2); }
} catch (e) { console.error(redact(e.message)); process.exit(1); }
