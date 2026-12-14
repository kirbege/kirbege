#!/usr/bin/env node
// Re-runs the Metronome ingest checks recorded in docs/metronome-verification.md against a Metronome SANDBOX, and
// asserts each result. Sends a handful of events (value 1-9) for one customer and measures what the usage query counts.
//
//   METRONOME_API_TOKEN=... node scripts/verify/metronome-probe.mjs [--alias mt-acme] [--metric <billable metric id>] [--event api_requests]
//                                                                    [--metric2 <id>] [--event2 api_tokens] [--property2 tokens]
//
// Four more since 9 December 2026: one transaction_id on two billable metrics (needs the fixture's second metric,
// --metric2), the 128-character limit, the 24-hour limit on timestamps ahead, and a negative value.
//
// Defaults are the sandbox fixture of 3 December 2026 (.kirbege-env/metronome/metertest.yml). The token must be a
// sandbox token: Metronome tokens do not say which they are, so this refuses to run unless the customer alias exists
// and METRONOME_SANDBOX=1 is set as your statement that it is a sandbox. The token is never printed.
// Not re-run here: late usage after an invoice finalizes (needs a billing cycle to pass; see the doc).
const TOKEN = process.env.METRONOME_API_TOKEN ?? '';
if (!TOKEN) { console.error('Set METRONOME_API_TOKEN (a sandbox token).'); process.exit(2); }
if (process.env.METRONOME_SANDBOX !== '1') { console.error('Set METRONOME_SANDBOX=1 to confirm the token is for a Metronome sandbox: this sends events.'); process.exit(2); }
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const ALIAS = arg('alias', 'mt-acme');
const METRIC = arg('metric', 'b79dbd80-8e12-44cb-a9bd-88337c523090');
const EVENT = arg('event', 'api_requests');
const METRIC2 = arg('metric2', 'cde97f98-6d14-4b04-9f43-2e1d7890980e');
const EVENT2 = arg('event2', 'api_tokens');
const PROPERTY2 = arg('property2', 'tokens');
const redact = (s) => String(s).split(TOKEN).join('[REDACTED]');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, body, query = {}) {
  const q = new URLSearchParams(query).toString();
  const res = await fetch(`https://api.metronome.com${path}${q ? `?${q}` : ''}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  return { status: res.status, text: redact(text), json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

const day = 86_400_000;
const midnight = (t) => new Date(Math.floor(t / day) * day).toISOString();
const now = Date.now();
const WINDOW = { starting_on: midnight(now - 2 * day), ending_before: midnight(now + day) };

const found = await api('GET', '/v1/customers', null, { ingest_alias: ALIAS, limit: '2' });
const customer = found.json?.data?.[0]?.id;
if (found.status !== 200 || !customer) { console.error(`No customer with ingest alias ${ALIAS} (HTTP ${found.status}).`); process.exit(1); }

async function usage(metric = METRIC) {
  const r = await api('POST', '/v1/usage', { ...WINDOW, window_size: 'none', customer_ids: [customer], billable_metrics: [{ id: metric }] });
  if (r.status !== 200) throw new Error(`usage query HTTP ${r.status}: ${r.text}`);
  return r.json.data.reduce((n, row) => n + (row.value ?? 0), 0);
}
/** Both metrics' counts once they have stopped changing for 30 seconds (at least a minute in, at most 4 minutes). */
async function stable() {
  let last = '', since = Date.now(), v = [0, 0];
  for (const start = Date.now(); Date.now() - start < 240_000; await sleep(5000)) {
    v = [await usage(METRIC), await usage(METRIC2)];
    if (v.join() !== last) { last = v.join(); since = Date.now(); }
    if (Date.now() - start >= 60_000 && Date.now() - since >= 30_000) break;
  }
  return v;
}
/** Waits for the count to settle (Metronome ingests asynchronously), up to 3 minutes. */
async function settled(want) {
  let v;
  for (let i = 0; i < 36; i++) { v = await usage(); if (v === want) return v; await sleep(5000); }
  return v;
}

const tag = now.toString(36);
const ev = (id, value, ts, cust = ALIAS) => ({ transaction_id: `bc-probe-${tag}-${id}`, customer_id: cust, event_type: EVENT, timestamp: new Date(ts).toISOString(), properties: { value } });
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); };

const base = await usage();
console.log(`Metronome sandbox, customer ${ALIAS}: ${base} counted in the window before the probe.`);

const old = await api('POST', '/v1/ingest', [ev('old', 1, now - 35 * day)]);
check('An event more than 34 days old is refused (400 "more than 34 days in the past")', old.status === 400 && /34 days/.test(old.text), `HTTP ${old.status}`);

const batch = await api('POST', '/v1/ingest', [ev('batch-ok', 7, now - 3_600_000), ev('batch-old', 1, now - 35 * day)]);
check('One too-old event refuses the whole request', batch.status === 400, `HTTP ${batch.status}`);

const first = await api('POST', '/v1/ingest', [ev('dup', 5, now - 3_600_000)]);
const again = await api('POST', '/v1/ingest', [ev('dup', 9, now - 3_600_000)]);
check('The same transaction_id sent again is accepted (200)', first.status === 200 && again.status === 200, `HTTP ${first.status}, ${again.status}`);

const unknown = await api('POST', '/v1/ingest', [ev('unknown', 3, now - 3_600_000, `bc-nobody-${tag}`)]);
check('An event for an unknown customer is accepted (200), not refused', unknown.status === 200, `HTTP ${unknown.status}`);

const after = await settled(base + 5);
check('Counted: only the first value of the duplicate (5); nothing from the refused batch (its valid event included)', after === base + 5, `counted +${after - base}`);

const ev2 = (id, value) => ({ ...ev(id, value, now - 3_600_000), event_type: EVENT2, properties: { [PROPERTY2]: value, value } });
const base2 = await usage(METRIC2);
// One transaction_id on two billable metrics: 5 on the first, then 7 on the second; a new id on the second (3) is the control.
const xm1 = await api('POST', '/v1/ingest', [ev('xm', 5, now - 3_600_000)]);
await sleep(10_000);
const xm2 = await api('POST', '/v1/ingest', [ev2('xm', 7)]);
const control = await api('POST', '/v1/ingest', [ev2('xm-control', 3)]);
const pad = (id, length) => ({ ...ev(id, 1, now - 3_600_000), transaction_id: `bc-probe-${tag}-${id}-`.padEnd(length, 'x') });
const len128 = await api('POST', '/v1/ingest', [pad('len128', 128)]);
const len129 = await api('POST', '/v1/ingest', [pad('len129', 129)]);
const ahead23 = await api('POST', '/v1/ingest', [ev('ahead23', 0, now + 23 * 3_600_000)]);
const ahead25 = await api('POST', '/v1/ingest', [ev('ahead25', 0, now + 25 * 3_600_000)]);
const negative = await api('POST', '/v1/ingest', [ev('negative', -2, now - 3_600_000)]);
const [v1, v2] = await stable();
const d1 = v1 - after, d2 = v2 - base2;
check('A transaction_id used for one billable metric is accepted (200) and dropped for another', xm1.status === 200 && xm2.status === 200 && control.status === 200 && d2 === 3,
  `HTTP ${xm1.status}, ${xm2.status}, control ${control.status}; the second metric counted +${d2}: 3 = the shared id was dropped there, 10 = it was counted`);
check('A 128-character transaction_id is accepted and a 129-character one refused', len128.status === 200 && len129.status === 400, `HTTP ${len128.status}, ${len129.status}`);
check('A timestamp 23 hours ahead is accepted and one 25 hours ahead refused', ahead23.status === 200 && ahead25.status === 400, `HTTP ${ahead23.status}, ${ahead25.status}`);
check('A negative value is accepted (200) and subtracted by a sum metric', negative.status === 200 && d1 === 4,
  `HTTP ${negative.status}; the first metric counted +${d1}: 4 = the -2 was subtracted, 6 = it was not counted (5 and 1 are the other two events sent to it)`);

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks match docs/metronome-verification.md (run ${new Date().toISOString().slice(0, 10)}).`);
process.exit(failed ? 1 : 0);
