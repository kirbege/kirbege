// A small usage reporter, for trying `kirbege drill` (see README.md) and for Kirbege's own tests of it.
// Two customers use one unit a minute. A job runs at minute 5 of every hour, over two simulated days before the
// end of the billing period and one after, keeping the stand-in provider's clock in step with its own.
//
// It reports in one of four ways, each a pattern found in real reporting code:
//   growing        "units since the last report", under an identifier made from where the last report ended, with no
//                  timestamp; "already exists" is taken as delivered.
//   hourly         each finished hour as its own event, dated at the hour, under an identifier made from the hour;
//                  a failed send is sent again, unchanged, until the provider has it.
//   hourly-drop    the same, but an hour whose send fails is given up: the job moves on to the next.
//   hourly-new-id  the same as hourly, but every attempt gets a new identifier.
// The second argument (or PROVIDER) is the provider: stripe (default) sends Stripe meter events; metronome sends
// the same usage to Metronome's ingest endpoint, with Metronome's customer IDs (m_cus_a) and event type (usage).
//
//   node reporter.mjs <growing|hourly|hourly-drop|hourly-new-id> [stripe|metronome]
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const APP = process.argv[2] ?? process.env.APP ?? 'hourly';
const PROVIDER = process.argv[3] ?? process.env.PROVIDER ?? 'stripe';
const url = process.env.KIRBEGE_RECORDER_URL;
if (!url) { console.error('Run this under kirbege drill: it sets KIRBEGE_RECORDER_URL (see README.md).'); process.exit(2); }
const end = Date.parse(process.env.KIRBEGE_DRILL_PERIOD_END);
const down = process.env.KIRBEGE_DRILL_DOWN_FROM ? [Date.parse(process.env.KIRBEGE_DRILL_DOWN_FROM), Date.parse(process.env.KIRBEGE_DRILL_DOWN_TO)] : null;
const HOUR = 3_600_000;
const from = end - 48 * HOUR;
const to = end + 24 * HOUR;
const customers = ['cus_a', 'cus_b'];
const used = (t) => Math.floor((t - from) / 60_000);                 // units a customer has used by time t

const post = async (path, body, json) => {
  try {
    const res = await fetch(url + path, { method: json ? 'PUT' : 'POST', body: json ? JSON.stringify(body) : new URLSearchParams(body), headers: json ? { 'content-type': 'application/json' } : {}, signal: AbortSignal.timeout(1500) });
    return { status: res.status, text: await res.text() };
  } catch {
    return { status: 0, text: '' };                                   // the connection dropped: no answer
  }
};
const metronome = PROVIDER === 'metronome';
const send = async (customer, identifier, value, timestamp, now) => {
  if (!metronome) {
    return post('/v1/billing/meter_events', {
      event_name: 'units', identifier, 'payload[stripe_customer_id]': customer, 'payload[value]': String(value), ...(timestamp ? { timestamp: String(timestamp / 1000) } : {}),
    });
  }
  try {
    const res = await fetch(`${url}/v1/ingest`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test' }, signal: AbortSignal.timeout(1500),
      body: JSON.stringify([{ transaction_id: identifier, customer_id: `m_${customer}`, event_type: 'usage', timestamp: new Date(timestamp ?? now).toISOString(), properties: { units: value } }]),
    });
    return { status: res.status, text: await res.text() };
  } catch {
    return { status: 0, text: '' };
  }
};

const synced = Object.fromEntries(customers.map((c) => [c, 0]));     // growing: units reported so far
const nextHour = Object.fromEntries(customers.map((c) => [c, from])); // hourly: the first hour not yet accepted
let attempts = 0;                                                    // hourly-new-id: every send has its own identifier

for (let t = from + 5 * 60_000; t <= to; t += HOUR) {
  if (down && t >= down[0] && t < down[1]) continue;
  await post('/__kirbege/clock', { now: new Date(t).toISOString() }, true);
  for (const c of customers) {
    if (APP === 'growing') {
      const value = used(t);
      if (value === synced[c]) continue;
      // No time of its own: Stripe dates the event when it arrives, and Metronome, which needs one, is given now.
      const r = await send(c, `${c}:${synced[c]}`, value - synced[c], undefined, t);
      if (r.status === 200 || /already exists/.test(r.text)) synced[c] = value;
    } else {
      while (nextHour[c] + HOUR <= t) {
        const r = await send(c, APP === 'hourly-new-id' ? `${c}:${nextHour[c]}:${++attempts}` : `${c}:${nextHour[c]}`, 60, nextHour[c]);
        if (r.status !== 200 && !/already exists/.test(r.text) && APP !== 'hourly-drop') break;
        nextHour[c] += HOUR;
      }
    }
  }
}
// The application's own record of usage: one row a minute for each customer, up to what its last run could report.
const rows = ['customer,quantity,timestamp'];
const reported = APP === 'growing' ? to - 55 * 60_000 : to - HOUR;
// In the customer IDs the provider knows, which is what the drill compares it with.
for (let t = from; t < reported; t += 60_000) for (const c of customers) rows.push(`${metronome ? `m_${c}` : c},1,${new Date(t).toISOString()}`);
if (process.env.KIRBEGE_DRILL_DIR) writeFileSync(join(process.env.KIRBEGE_DRILL_DIR, 'ledger.csv'), rows.join('\n'));
