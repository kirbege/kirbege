/**
 * Stripe Billing Meters probe: sends a fixed set of edge-case meter events to Stripe TEST mode, reads back
 * what Stripe actually recorded (meter event summaries), and compares it with what Kirbege's `stripe`
 * profile predicts for the same events at the same arrival times.
 *
 * A 200 from POST /v1/billing/meter_events only means "received"; Stripe processes events asynchronously
 * and reports some errors later. The recorded summary is the evidence, never the API response.
 *
 * Every case gets its own customer, so each case's recorded total is isolated. Identifiers carry a
 * per-run prefix, so runs never collide with each other (identifiers are account-wide).
 *
 * Test mode only: the client refuses a live key before any request. What it writes: its own meters (two when a case
 * needs a second one), its own customers, meter events for them, and one meter event adjustment that cancels one of
 * those events. No subscription, price or invoice is created, so nothing it sends is ever billed.
 */
import { Decimal } from '@kirbege/core';
import { METER_PROFILES, maxOf, minOf, processEvents, type MeterConfig, type UsageEvent } from '@kirbege/core';
import { StripeApiError, type StripeClient } from './client.js';
import { isoFromUnix } from '@kirbege/core';

const DAY = 86_400;

interface SendSpec {
  /** Customer slot within the case. */
  customer: string;
  value: string;
  /** Identifier suffix shared by sends that should collide; omitted = no identifier (Stripe generates one). */
  identifier?: string;
  /** Event timestamp relative to the moment it is sent, in seconds. */
  offsetSeconds?: number;
  /** Send to the probe's second meter instead of its first: the slot's usage is then read from that meter. */
  secondMeter?: boolean;
  /** Lengthen the identifier with "x" to exactly this many characters. */
  identifierLength?: number;
  /** Not usage: a meter event adjustment that cancels the event sent with this identifier suffix. `value` is unused. */
  cancels?: string;
  /** Wait this long before sending, so that Stripe has processed what was sent before. */
  waitSeconds?: number;
}

export interface ProbeCase {
  name: string;
  question: string;
  sends: SendSpec[];
}

export const PROBE_CASES: ProbeCase[] = [
  {
    name: 'duplicate_identifier',
    question: 'Is a repeated identifier dropped (counted once)?',
    sends: [{ customer: 'a', value: '10', identifier: 'dup' }, { customer: 'a', value: '10', identifier: 'dup' }],
  },
  {
    name: 'same_identifier_new_payload',
    question: 'With the same identifier and a different value, which one is kept?',
    sends: [{ customer: 'a', value: '10', identifier: 'chg' }, { customer: 'a', value: '99', identifier: 'chg' }],
  },
  {
    name: 'cross_customer_identifier',
    question: 'Are identifiers account-wide, so a second customer reusing one loses that usage?',
    sends: [{ customer: 'a', value: '10', identifier: 'shared' }, { customer: 'b', value: '7', identifier: 'shared' }],
  },
  {
    name: 'no_identifier',
    question: 'Without an identifier, are two identical events both counted?',
    sends: [{ customer: 'a', value: '5' }, { customer: 'a', value: '5' }],
  },
  { name: 'decimal_value', question: 'Is a fractional value (1.5) accepted and summed exactly?', sends: [{ customer: 'a', value: '1.5', identifier: 'dec' }] },
  { name: 'zero_value', question: 'Is a zero value accepted?', sends: [{ customer: 'a', value: '0', identifier: 'zero' }] },
  { name: 'negative_value', question: 'Is a negative value subtracted (verified 2026-11-30)?', sends: [{ customer: 'a', value: '-5', identifier: 'neg' }] },
  { name: 'age_34_days', question: 'Is a 34-day-old timestamp accepted?', sends: [{ customer: 'a', value: '3', identifier: 'age34', offsetSeconds: -34 * DAY }] },
  {
    name: 'age_35_days_plus_1h',
    question: 'Is a timestamp older than 35 days rejected?',
    sends: [{ customer: 'a', value: '3', identifier: 'age35', offsetSeconds: -35 * DAY - 3600 }],
  },
  { name: 'future_4_minutes', question: 'Is a timestamp 4 minutes ahead accepted?', sends: [{ customer: 'a', value: '2', identifier: 'fut4', offsetSeconds: 240 }] },
  { name: 'future_6_minutes', question: 'Is a timestamp 6 minutes ahead rejected (5-minute limit)?', sends: [{ customer: 'a', value: '2', identifier: 'fut6', offsetSeconds: 360 }] },
  {
    name: 'cross_meter_identifier',
    question: 'Is an identifier used on one meter taken on another meter too (same customer)?',
    sends: [{ customer: 'a', value: '10', identifier: 'xm' }, { customer: 'a', value: '7', identifier: 'xm', secondMeter: true }],
  },
  { name: 'identifier_100_characters', question: 'Is a 100-character identifier accepted?', sends: [{ customer: 'a', value: '4', identifier: 'len', identifierLength: 100 }] },
  { name: 'identifier_101_characters', question: 'Is a 101-character identifier rejected (documented limit: 100)?', sends: [{ customer: 'a', value: '4', identifier: 'len', identifierLength: 101 }] },
  {
    name: 'cancel_event',
    question: 'Does a meter event adjustment (cancel) remove one event and leave the other?',
    sends: [{ customer: 'a', value: '10', identifier: 'c1' }, { customer: 'a', value: '4', identifier: 'c2' }, { customer: 'a', value: '0', cancels: 'c1', waitSeconds: 75 }],
  },
];

export interface SendResult {
  customer: string;
  value: string;
  identifier?: string;
  timestamp: string;
  sentAt: string;
  /** "accepted" (HTTP 200) or the synchronous error. */
  response: string;
  predicted: string;
  /** Sent to the second meter. */
  secondMeter?: boolean;
  /** A cancellation (meter event adjustment) of the event with this identifier, not an event. */
  cancels?: string;
}

export interface CaseResult {
  name: string;
  question: string;
  sends: SendResult[];
  /** Per customer slot: Kirbege's predicted usage and Stripe's recorded usage. */
  customers: { slot: string; predicted: string; recorded: string | null; match: boolean }[];
  match: boolean;
}

export interface ProbeResult {
  runId: string;
  meterId: string;
  eventName: string;
  /** The second meter, when a case sent to one. */
  secondMeterId?: string;
  cases: CaseResult[];
  waitedSeconds: number;
  cleanedUp: boolean;
  cleanupErrors: string[];
}

export interface ProbeOptions {
  cases?: ProbeCase[];
  /** Give up waiting for Stripe to process events after this long. */
  timeoutSeconds?: number;
  /** Keep polling at least this long even once everything matches, to catch late double counts. */
  minWaitSeconds?: number;
  pollSeconds?: number;
  keep?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

const iso = isoFromUnix;
const floorMin = (sec: number) => Math.floor(sec / 60) * 60;
const ceilMin = (sec: number) => Math.ceil(sec / 60) * 60;
const sameDecimal = (a: string, b: string) => /^-?\d+(\.\d+)?$/.test(a) && /^-?\d+(\.\d+)?$/.test(b) && new Decimal(a).eq(b);

export async function runStripeProbe(client: StripeClient, opts: ProbeOptions = {}): Promise<ProbeResult> {
  const cases = opts.cases ?? PROBE_CASES;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const log = opts.log ?? (() => {});
  const runId = `${now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const eventName = `kirbege_probe_${runId}`;

  const createMeter = (name: string, label: string) => client.request<{ id: string }>('POST', '/v1/billing/meters', {
    display_name: `Kirbege probe ${runId}${label}`,
    event_name: name,
    default_aggregation: { formula: 'sum' },
    customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
    value_settings: { event_payload_key: 'value' },
  });
  log(`Creating test-mode meter ${eventName}`);
  const meter = await createMeter(eventName, '');
  // A second meter only when a case asks whether identifiers are shared between meters.
  const secondName = `${eventName}_b`;
  let second: { id: string } | undefined;

  const customerIds = new Map<string, string>(); // `${case}/${customer}` -> cus_...
  const cleanupErrors: string[] = [];
  // Summaries report what the meter recorded, with no invoice cutoff, so lateness never applies here.
  const meterCfg = (name: string): MeterConfig => ({ ...METER_PROFILES.stripe, eventName: name, lateArrivalGraceSeconds: 40 * DAY });
  const slotOf = (s: SendSpec) => (s.secondMeter ? `${s.customer} (second meter)` : s.customer);
  const results: CaseResult[] = [];
  const windows = new Map<string, { start: number; end: number }>();
  /** Which Stripe customer and meter a result's slot is read from. */
  const reads = new Map<string, { customer: string; meterId: string }>();
  const start = now();

  try {
    if (cases.some((c) => c.sends.some((s) => s.secondMeter))) second = await createMeter(secondName, ' (second meter)');
    for (const c of cases) {
      for (const slot of new Set(c.sends.map((s) => s.customer))) {
        const cus = await client.request<{ id: string }>('POST', '/v1/customers', {
          name: `Kirbege probe ${runId} ${c.name}/${slot}`,
          metadata: { kirbege_probe: runId },
        });
        customerIds.set(`${c.name}/${slot}`, cus.id);
      }
    }

    log(`Sending ${cases.reduce((n, c) => n + c.sends.length, 0)} meter events across ${cases.length} cases`);
    for (const c of cases) {
      const sends: SendResult[] = [];
      const events: UsageEvent[] = [];
      for (const [i, s] of c.sends.entries()) {
        if (s.waitSeconds) await sleep(s.waitSeconds * 1000);
        const sentAt = now();
        const ts = sentAt + (s.offsetSeconds ?? 0);
        const full = (suffix: string) => `${runId}_${c.name}_${suffix}`;
        const identifier = s.identifier === undefined ? undefined : full(s.identifier).padEnd(s.identifierLength ?? 0, 'x');
        const name = s.secondMeter ? secondName : eventName;
        let response = 'accepted';
        try {
          if (s.cancels !== undefined) {
            await client.request('POST', '/v1/billing/meter_event_adjustments', { event_name: name, type: 'cancel', cancel: { identifier: full(s.cancels) } });
          } else {
            await client.request('POST', '/v1/billing/meter_events', {
              event_name: name,
              timestamp: ts,
              identifier,
              payload: { stripe_customer_id: customerIds.get(`${c.name}/${s.customer}`)!, value: s.value },
            });
          }
        } catch (err) {
          if (!(err instanceof StripeApiError)) throw err;
          response = `HTTP ${err.status}${err.code ? ` ${err.code}` : ''}: ${err.message}`;
        }
        sends.push({
          customer: s.customer, value: s.value, ...(identifier ? { identifier } : {}), timestamp: iso(ts), sentAt: iso(sentAt), response, predicted: '',
          ...(s.secondMeter ? { secondMeter: true } : {}), ...(s.cancels !== undefined ? { cancels: full(s.cancels) } : {}),
        });
        events.push({
          // Without an identifier Stripe generates a unique one, so each send gets its own key.
          id: identifier ?? `${runId}_${c.name}_auto_${i}`,
          eventName: name,
          customerId: s.customer,
          quantity: s.value,
          timestamp: iso(ts),
          receivedAt: iso(sentAt),
          ...(s.cancels !== undefined ? { cancels: full(s.cancels) } : {}),
        });
      }
      const window = {
        start: floorMin(minOf(events.map((e) => Date.parse(e.timestamp) / 1000))),
        end: ceilMin(maxOf(events.map((e) => Date.parse(e.timestamp) / 1000)) + 60),
      };
      windows.set(c.name, window);
      // Each meter is predicted by itself, with the other meter's events in view: they take identifiers too.
      const period = { start: iso(window.start), end: iso(window.end) };
      const predicted = new Map([...new Set(events.map((e) => e.eventName))].map((name) => [name, processEvents(meterCfg(name), events, period)]));
      events.forEach((e, i) => {
        const o = predicted.get(e.eventName)!.outcomes[i]!;
        sends[i]!.predicted = o.status + (o.reason ? ` (${o.reason})` : '');
      });
      const slots = new Map(c.sends.map((s) => [slotOf(s), s]));
      for (const [slot, s] of slots) reads.set(`${c.name}/${slot}`, { customer: customerIds.get(`${c.name}/${s.customer}`)!, meterId: s.secondMeter ? second!.id : meter.id });
      results.push({
        name: c.name,
        question: c.question,
        sends,
        customers: [...slots].map(([slot, s]) => ({ slot, predicted: predicted.get(s.secondMeter ? secondName : eventName)?.usageByCustomer[s.customer] ?? '0', recorded: null, match: false })),
        match: false,
      });
    }

    // Poll recorded usage until it matches the prediction (and minWait has passed) or we time out.
    const timeout = opts.timeoutSeconds ?? 300;
    const minWait = opts.minWaitSeconds ?? 60;
    const poll = opts.pollSeconds ?? 15;
    log(`Waiting for Stripe to process events (up to ${timeout}s)`);
    for (;;) {
      for (const r of results) {
        const w = windows.get(r.name)!;
        for (const cu of r.customers) {
          const from = reads.get(`${r.name}/${cu.slot}`)!;
          const summary = await client.request<{ data: { aggregated_value: number | string }[] }>(
            'GET',
            `/v1/billing/meters/${from.meterId}/event_summaries`,
            { customer: from.customer, start_time: w.start, end_time: w.end },
          );
          // Added as exact decimals: floating point would turn 0.1 + 0.2 into 0.30000000000000004 and call it a mismatch.
          cu.recorded = summary.data.reduce((acc, d) => acc.plus(d.aggregated_value), new Decimal(0)).toFixed();
          cu.match = sameDecimal(cu.recorded, cu.predicted);
        }
        r.match = r.customers.every((cu) => cu.match);
      }
      const elapsed = now() - start;
      const matched = results.filter((r) => r.match).length;
      log(`  ${elapsed}s: ${matched}/${results.length} cases match the prediction`);
      if ((matched === results.length && elapsed >= minWait) || elapsed >= timeout) break;
      await sleep(poll * 1000);
    }

    return { runId, meterId: meter.id, eventName, ...(second ? { secondMeterId: second.id } : {}), cases: results, waitedSeconds: now() - start, cleanedUp: !opts.keep, cleanupErrors };
  } finally {
    if (!opts.keep) {
      for (const id of customerIds.values()) {
        await client.request('DELETE', `/v1/customers/${id}`).catch((e: Error) => cleanupErrors.push(`customer ${id}: ${e.message}`));
      }
      // Stripe meters cannot be deleted; deactivating stops them accepting events.
      for (const m of [meter, ...(second ? [second] : [])]) {
        await client.request('POST', `/v1/billing/meters/${m.id}/deactivate`).catch((e: Error) => cleanupErrors.push(`meter ${m.id}: ${e.message}`));
      }
    }
  }
}

export function formatProbe(r: ProbeResult): string {
  const lines = [`Stripe test-mode probe ${r.runId} (meter ${r.meterId}${r.secondMeterId ? ` and ${r.secondMeterId}` : ''}, waited ${r.waitedSeconds}s)`, ''];
  for (const c of r.cases) {
    lines.push(`${c.match ? '✓' : '✗'} ${c.name}: ${c.question}`);
    for (const s of c.sends) {
      const id = (v: string) => (v.length > 80 ? `${v.slice(0, 24)}… (${v.length} characters)` : `…${v.slice(-12)}`);
      const what = s.cancels !== undefined
        ? `cancel id=${id(s.cancels)}`
        : `send customer=${s.customer} value=${s.value} ts=${s.timestamp}${s.identifier ? ` id=${id(s.identifier)}` : ''}${s.secondMeter ? ' (second meter)' : ''}`;
      lines.push(`    ${what} -> Stripe: ${s.response}; Kirbege: ${s.predicted}`);
    }
    for (const cu of c.customers) lines.push(`    customer ${cu.slot}: Kirbege predicted ${cu.predicted}, Stripe recorded ${cu.recorded ?? '?'}`);
  }
  const bad = r.cases.filter((c) => !c.match).length;
  lines.push('', bad ? `${bad} of ${r.cases.length} cases differ from Kirbege's stripe profile.` : `All ${r.cases.length} cases match Kirbege's stripe profile.`);
  lines.push(r.cleanedUp ? `Cleaned up: customers deleted, ${r.secondMeterId ? 'meters' : 'meter'} deactivated${r.cleanupErrors.length ? ` (errors: ${r.cleanupErrors.join('; ')})` : ''}.` : 'Kept the test objects (--keep).');
  return `${lines.join('\n')}\n`;
}
