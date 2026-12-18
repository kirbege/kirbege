// January 2026 at Quillmark, simulated. The real reporter (src/usage-reporter.mjs) serves four customers through
// @kirbege/recorder, which stands in for Stripe. Two things go wrong, as they do in production:
//   - Jan 20: Stripe accepts one of cus_birch's events, but the response is lost. The reporter retries.
//   - Jan 31, 21:00-23:59 UTC: Stripe is unreachable (HTTP 503) for Quillmark. Two events give up after 3 tries.
// And one thing goes wrong in Billing: cus_delta's subscription still has last year's 30¢ price.
//
// Writes data/: ledger.csv (what the app recorded), recording.jsonl (what it sent), provider-usage.csv (what the
// stand-in Stripe counted) and invoices.json (what was invoiced). Deterministic: same files every run.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRecorder } from '@kirbege/recorder';
import { METER_PROFILES, parseRecording, processEvents } from '@kirbege/core';
import { calculateInvoice } from '@kirbege/pricing-engine';
import { createUsageReporter as defaultReporter } from './src/usage-reporter.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
export const PERIOD = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };

/** What Quillmark's customers did in January. */
export const TRAFFIC = [
  ['cus_atlas', 'req_a1', 400, '2026-01-05T10:00:00Z'],
  ['cus_birch', 'req_b1', 700, '2026-01-06T14:00:00Z'],
  ['cus_cedar', 'req_c1', 800, '2026-01-08T09:00:00Z'],
  ['cus_delta', 'req_d1', 1500, '2026-01-09T16:00:00Z'],
  ['cus_atlas', 'req_a2', 600, '2026-01-14T11:00:00Z'],
  ['cus_birch', 'req_b2', 900, '2026-01-20T08:00:00Z'], // the response is lost
  ['cus_cedar', 'req_c2', 900, '2026-01-22T13:00:00Z'],
  ['cus_delta', 'req_d2', 1500, '2026-01-24T18:00:00Z'],
  ['cus_atlas', 'req_a3', 300, '2026-01-28T15:00:00Z'],
  ['cus_birch', 'req_b3', 600, '2026-01-29T12:00:00Z'],
  ['cus_atlas', 'req_a4', 500, '2026-01-31T21:30:00Z'], // Stripe unreachable
  ['cus_cedar', 'req_c3', 300, '2026-01-31T22:10:00Z'], // Stripe unreachable
];
const OUTAGE = { from: '2026-01-31T21:00:00Z', to: '2026-02-01T00:00:00Z' };

const GROWTH = { currency: 'usd', baseFee: '49', includedUnits: '1000', usage: { type: 'graduated', tiers: [{ upTo: '10000', unitPrice: '0.20' }, { upTo: 'inf', unitPrice: '0.10' }] } };
const STALE = { ...GROWTH, usage: { type: 'graduated', tiers: [{ upTo: '10000', unitPrice: '0.30' }, { upTo: 'inf', unitPrice: '0.15' }] } };

export async function simulate({ dir = here('./data/'), createUsageReporter = defaultReporter } = {}) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  let t = 0;
  const now = () => new Date(t);
  // The network between Quillmark and Stripe, using the recorder's own faults: an outage window at the end of
  // January, and a lost response on req_b2 (the 6th usage request).
  const recorder = createRecorder({ file: `${dir}/recording.jsonl`, now, outages: [OUTAGE], loseResponses: [6] });
  const network = (input, init) => { t += 1000; return recorder.fetch(input, init); }; // each request takes a second
  const ledger = [];
  const app = createUsageReporter({ fetch: network, apiKey: 'sk_test_not_a_real_key', ledger: (r) => ledger.push(r), now });
  const gaveUp = [];
  for (const [customerId, requestId, units, at] of TRAFFIC) {
    t = Date.parse(at);
    if (!(await app.recordRequest({ customerId, requestId, units }))) gaveUp.push(requestId);
  }
  writeFileSync(`${dir}/ledger.csv`, `id,customer,quantity,timestamp,billable\n${ledger.map((r) => [r.id, r.customer, r.quantity, r.timestamp, r.billable].join(',')).join('\n')}\n`);

  // The stand-in for Stripe's meter: the same ingest rules as Kirbege's stripe profile (see /providers/).
  const sent = parseRecording(readFileSync(`${dir}/recording.jsonl`, 'utf8'), 'recording.jsonl');
  const meter = { ...METER_PROFILES.stripe, eventName: 'api_requests' };
  const counted = processEvents(meter, sent.map((e) => ({ id: e.id, eventName: e.eventName, customerId: e.customer, quantity: e.quantity, timestamp: e.timestamp, receivedAt: e.receivedAt, idempotencyKey: e.idempotencyKey })), PERIOD).usageByCustomer;
  const customers = [...new Set(TRAFFIC.map(([c]) => c))].sort();
  writeFileSync(`${dir}/provider-usage.csv`, `customer,quantity\n${customers.map((c) => `${c},${counted[c] ?? '0'}`).join('\n')}\n`);

  // Stripe's invoices, finalized at 01:00 UTC on Feb 1 (the default one-hour grace period).
  writeInvoices(dir, counted, customers, 'draft');
  return { gaveUp, requests: recorder.requests, recorded: recorder.recorded, counted };
}

/**
 * Stripe's invoices for January: drafts until 01:00 UTC on Feb 1 (the default one-hour grace period), then
 * finalized and paid. cus_delta's carries the stale 30¢ price.
 */
export function writeInvoices(dir, counted, customers, status) {
  const invoices = customers.map((c) => {
    const usage = counted[c] ?? '0';
    const inv = calculateInvoice(c === 'cus_delta' ? STALE : GROWTH, { usage });
    const base = inv.lines.filter((l) => l.kind === 'base_fee').reduce((n, l) => n + l.amountMinor, 0);
    return {
      id: `in_${c}`, customer: c, period: PERIOD, currency: 'usd', status,
      lines: [
        { id: 'il_base', kind: 'base_fee', description: 'Growth plan', amountMinor: base },
        { id: 'il_usage', kind: 'usage', description: 'API requests', quantity: usage, amountMinor: inv.totalMinor - base },
      ],
      totalMinor: inv.totalMinor,
      creditNotesMinor: 0,
    };
  });
  writeFileSync(`${dir}/invoices.json`, `${JSON.stringify(invoices, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const r = await simulate();
  console.log(`January simulated: ${r.recorded} usage requests reached Stripe; the app gave up on ${r.gaveUp.join(', ')}.`);
}
