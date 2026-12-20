/**
 * The part shared by the in-process recorder (a fetch) and the recording server (HTTP): numbering usage
 * requests, applying fault injection, writing the JSON Lines file and choosing the provider's reply.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { arrivalError, checkRecordedEvents, RECORDER_MARK, meterNames, METER_PROFILES, parseRecording, parseTimestamp, resolveMeter, type CheckResult, type MeterConfig, type RecordedEvent, type MeterProfile, type RecordingOptions, type TestFile } from '@kirbege/core';

/** The providers whose ingest rules are modelled: core's meter profiles. */
export type Provider = MeterProfile;

export interface UsageLogOptions {
  /** JSON Lines file to write. Truncated when created unless `append` is set. */
  file: string;
  append?: boolean;
  /** Clock for sentAt. */
  now?: () => Date;
  /** Usage-request numbers (1 = first) the provider accepts but whose response never arrives. Recorded. */
  loseResponses?: number[];
  /** Usage-request numbers that never reach the provider; answered with HTTP 503. Not recorded. */
  failRequests?: number[];
  /**
   * Usage-request number -> seconds: the request is accepted but reaches the provider that much later, as if
   * held in a queue. Its arrival (sentAt) is shifted, so later requests can overtake it: out-of-order
   * delivery, and backfills that arrive after a period closed or after the age limit.
   */
  delayRequests?: Record<number, number>;
  /** Usage-request numbers that time out: they never reach the provider and get no answer. Not recorded. */
  timeoutRequests?: number[];
  /** Usage-request numbers refused with HTTP 429 (rate limited, Retry-After: 1). Not recorded. */
  rateLimitRequests?: number[];
  /**
   * Windows (by the recorder's clock) in which the provider is down: every usage request in [from, to) gets
   * `status` (default 503) and is not recorded. Use with a test clock to put an outage at the end of a period.
   */
  outages?: Outage[];
  /**
   * Windows (by the recorder's clock) in which the provider accepts and records every usage request and its answer
   * never arrives: the application sees a dropped connection on each attempt, retries included. Unlike loseResponses
   * this needs no request numbers, and it outlasts the SDK's retries: what the application does on its NEXT run,
   * believing nothing was sent, is what is tested.
   */
  unanswered?: Window[];
  /** Customer IDs the provider does not know: Stripe refuses a v1 meter event for one with 404 and keeps nothing. */
  unknownCustomers?: string[];
  /** A named set of faults (FAULT_PRESETS); explicit faults are added to it. */
  preset?: FaultPreset;
  /**
   * Also write the requests a fault kept from the provider (failRequests, outages, rate limits, timeouts) to the file,
   * as a send log writes a failed send: `"outcome":"failed"` with the fault's name. Default false: the file holds
   * what reached the provider. With it the file holds everything the application tried, which `kirbege check`
   * needs to tell a failed send that was sent again from one that was dropped.
   */
  keepFailed?: boolean;
  /**
   * A reset adds its faults to the ones given here instead of replacing them. For a run whose faults are set from
   * outside the application's tests (`kirbege drill`): a test that resets the recorder to start clean keeps them.
   */
  keepFaultsOnReset?: boolean;
  /**
   * Inside an outage window, answer with `Stripe-Should-Retry: false`, the header Stripe's API uses to tell its SDKs
   * not to send a request again by themselves. Every such retry would get the same answer while the window lasts,
   * and the SDK waits between them in real time, so a simulated outage of hours costs minutes of waiting for
   * nothing. The application's own retries are untouched. Default false: answers are as a real outage gives them.
   * Inside an `unanswered` window the recording server then lets the answer to a Stripe SDK's request begin and
   * breaks the connection before the body is complete, where it otherwise drops the connection with no answer at
   * all: the application has no answer either way, and Stripe's SDKs retry only the second (measured,
   * docs/drill.md). stripe-node gets a complete answer with an unreadable body instead: older versions never return
   * from the first. A client that is not a Stripe SDK has its connection dropped with no answer, as without this.
   */
  noSdkRetryInOutage?: boolean;
  /**
   * The scenario file whose meter and plans price what is recorded (bill and expect). Its meter settings also
   * replace the provider profile's when the simulated provider judges a request, and for Stripe its meters' event
   * names and value key are known, so an event for no meter or without a numeric value is refused as Stripe refuses it.
   */
  billing?: { file: TestFile; recording?: RecordingOptions };
}

/** What a check of a session takes: a scenario's `expect`, and what else a scenario may set. */
export interface CheckRequest {
  expect?: unknown;
  plan?: string;
  period?: { start: string; end: string };
  name?: string;
  /** Credit balance per customer, as a scenario's `credits`. */
  credits?: unknown;
  /** Meter settings for this check only, as a scenario's `meter`. */
  meter?: unknown;
  /** Which of the file's meters to check, by event name (default `meter.eventName`). */
  eventName?: string;
}

/** A check's result; `meters` holds the file's other meters when it lists several and none was asked for. */
export type SessionCheck = CheckResult & { meters?: Record<string, CheckResult> };

/** Which session a request belongs to, and the header Stripe replays a request by. */
export interface RequestContext {
  /** A session name (parallel tests each use their own); without one, the current session. */
  session?: string;
  /** Stripe's Idempotency-Key header: the same key and body again gets the first answer and is not ingested twice. */
  idempotencyKey?: string;
  /** A Stripe v2 usage request: the meter event stream (`stream`, { events }) or one v2 meter event (`event`). */
  v2?: 'stream' | 'event';
}

export interface Outage { from: string; to: string; status?: number }
export interface Window { from: string; to: string }

export interface Faults {
  loseResponses?: number[];
  failRequests?: number[];
  delayRequests?: Record<number, number>;
  timeoutRequests?: number[];
  rateLimitRequests?: number[];
  outages?: Outage[];
  unanswered?: Window[];
  /**
   * Customer IDs the provider does not know. Stripe refuses a v1 meter event for one at once with 404 (measured in
   * test mode, docs/stripe-verification.md), and the event does not take its identifier. Other providers accept the
   * event and never bill it, so for them this changes no answer.
   */
  unknownCustomers?: string[];
  preset?: FaultPreset;
}

/**
 * Named fault sets for the failures usage reporting meets in production. Numbers are usage requests in the
 * session (1 = first), so each preset leaves the first request alone and hits the ones after it.
 */
export const FAULT_PRESETS = {
  /** The provider accepts request 2 but the answer is lost: a retry must not bill it twice. */
  'lost-response': { loseResponses: [2] },
  /** Request 2 fails with 503 and never arrives: it must be retried. */
  'server-error': { failRequests: [2] },
  /** Request 2 hangs and times out without arriving: it must be retried, with the same identifier. */
  timeout: { timeoutRequests: [2] },
  /** Requests 2 and 3 are rate limited (429): the reporter must back off and retry, not drop them. */
  'rate-limited': { rateLimitRequests: [2, 3] },
  /** Request 2 arrives two hours late, as from a stuck queue: after the invoice closes if sent near the end. */
  'late-delivery': { delayRequests: { 2: 7200 } },
  /** All of the above at once, on requests 2 to 8. */
  'flaky-network': { loseResponses: [2], failRequests: [3], timeoutRequests: [4], rateLimitRequests: [5, 6], delayRequests: { 8: 7200 } },
} as const satisfies Record<string, Omit<Faults, 'preset' | 'outages' | 'unanswered' | 'unknownCustomers'>>;
export type FaultPreset = keyof typeof FAULT_PRESETS;
export const FAULT_PRESET_NAMES = Object.keys(FAULT_PRESETS) as FaultPreset[];

/** A preset merged with explicit faults (explicit lists are added; delays override per request). */
export function resolveFaults(f: Faults): Required<Omit<Faults, 'preset'>> {
  if (f.preset !== undefined && !(f.preset in FAULT_PRESETS)) throw new Error(`Unknown fault preset "${String(f.preset)}". One of: ${FAULT_PRESET_NAMES.join(', ')}`);
  const p: Faults = f.preset ? FAULT_PRESETS[f.preset] : {};
  const both = (a?: readonly number[], b?: readonly number[]) => [...(a ?? []), ...(b ?? [])];
  for (const o of f.outages ?? []) {
    if (Number.isNaN(Date.parse(o.from)) || Number.isNaN(Date.parse(o.to)) || Date.parse(o.to) <= Date.parse(o.from)) throw new Error('An outage needs ISO-8601 from and to, with to after from');
  }
  for (const o of f.unanswered ?? []) {
    if (Number.isNaN(Date.parse(o.from)) || Number.isNaN(Date.parse(o.to)) || Date.parse(o.to) <= Date.parse(o.from)) throw new Error('An unanswered window needs ISO-8601 from and to, with to after from');
  }
  return {
    loseResponses: both(p.loseResponses, f.loseResponses),
    failRequests: both(p.failRequests, f.failRequests),
    timeoutRequests: both(p.timeoutRequests, f.timeoutRequests),
    rateLimitRequests: both(p.rateLimitRequests, f.rateLimitRequests),
    delayRequests: { ...(p.delayRequests ?? {}), ...(f.delayRequests ?? {}) },
    outages: [...(f.outages ?? [])],
    unanswered: [...(f.unanswered ?? [])],
    unknownCustomers: [...(f.unknownCustomers ?? [])],
  };
}

export type Outcome =
  | { kind: 'reply'; status: number; body: unknown; headers?: Record<string, string> }
  /** Never reached the provider; the caller must make the request hang until the client gives up. */
  | { kind: 'timeout'; request: number }
  /**
   * Recorded, but the caller must make the response disappear (reject the fetch, drop the connection). With
   * `cutOff` the server lets the answer begin and breaks it off: see UsageLogOptions.noSdkRetryInOutage.
   */
  | { kind: 'lose'; request: number; cutOff?: boolean };

/**
 * Decodes Stripe's form encoding (payload[stripe_customer_id]=x) into nested objects. Keys are read and written as
 * own properties only: a key such as __proto__[x] or constructor[prototype][x] becomes data in the result and never
 * reaches Object.prototype, which every object of the process shares.
 */
export function decodeStripeForm(body: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const set = (node: Record<string, unknown>, key: string, value: unknown) => { Object.defineProperty(node, key, { value, enumerable: true, writable: true, configurable: true }); };
  for (const [key, value] of new URLSearchParams(body)) {
    const path = key.split('[').map((p) => p.replace(/\]$/, ''));
    let node = out;
    path.forEach((p, i) => {
      if (i === path.length - 1) return set(node, p, value);
      let next = Object.hasOwn(node, p) ? node[p] : undefined;
      // A key used first as a value and then as a parent (a=1&a[b]=2) keeps the later, nested form.
      if (typeof next !== 'object' || next === null) set(node, p, (next = {}));
      node = next as Record<string, unknown>;
    });
  }
  return out;
}

/** Which provider a request is a usage request for, or null. Only the path matters, so any base URL works. */
export function classify(method: string, pathname: string): Provider | null {
  if (method.toUpperCase() !== 'POST') return null;
  if (pathname === '/v1/billing/meter_events' || pathname === '/v1/billing/meter_event_adjustments') return 'stripe';
  // Metronome and Orb share the path; the body tells them apart (Metronome: a bare array, Orb: { events }).
  if (pathname === '/v1/ingest') return 'metronome';
  // Lago and OpenMeter share /api/v1/events; the body tells them apart (OpenMeter: CloudEvents, see providerOf).
  if (pathname === '/api/v1/events' || pathname === '/api/v1/events/batch') return 'lago';
  if (pathname === '/v1/events/ingest') return 'polar';
  return null;
}

/**
 * A Stripe v2 usage request: the meter event stream, or one v2 meter event. Both carry JSON, not a form. Stripe
 * answers them before it has checked the events (measured: an unknown customer, a missing value and an unknown event
 * name are all accepted with 200 {}), so the recorder accepts and records every one that is readable, and the bill
 * judges the events afterwards by the meter's rules, as Stripe does. See stripeV2Kind and the handler's `v2`.
 */
export function isStripeV2(method: string, pathname: string): boolean {
  return classify(method, pathname) === null && method.toUpperCase() === 'POST' && (pathname === '/v2/billing/meter_event_stream' || pathname === '/v2/billing/meter_events');
}

/**
 * The three requests of Stripe's v2 usage API: the session that hands out a token for the stream, the stream, and
 * one v2 meter event. The stream's host differs from the API's (meter-events.stripe.com): only the path is read.
 */
export function stripeV2Kind(method: string, pathname: string): 'session' | 'stream' | 'event' | null {
  if (method.toUpperCase() !== 'POST') return null;
  if (pathname === '/v2/billing/meter_event_session') return 'session';
  if (pathname === '/v2/billing/meter_event_stream') return 'stream';
  if (pathname === '/v2/billing/meter_events') return 'event';
  return null;
}

/** Settles the providers that share a path, from the parsed body: Orb sends { events }, OpenMeter CloudEvents. */
export function providerOf(byPath: Provider, body: unknown): Provider {
  if (byPath === 'metronome' && body && typeof body === 'object' && !Array.isArray(body) && Array.isArray((body as { events?: unknown }).events)) return 'orb';
  if (byPath === 'lago') {
    const first = Array.isArray(body) ? body[0] : body;
    if (Array.isArray(body) || (first && typeof first === 'object' && 'specversion' in first)) return 'openmeter';
  }
  return byPath;
}

type Reply = { status: number; body: unknown };

/** The usage requests the recorder stands in for, for the hint on a request that is not one. */
export const USAGE_ROUTES = ['/v1/billing/meter_events', '/v1/billing/meter_event_adjustments', '/v2/billing/meter_event_stream', '/v2/billing/meter_events', '/v1/ingest', '/api/v1/events', '/api/v1/events/batch', '/v1/events/ingest'] as const;

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j]!;
      row[j] = Math.min(up + 1, row[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return row[b.length]!;
}

/**
 * The usage request a request that is not one most likely meant, as "POST /path", or null: the same path with
 * another method, or a path a few characters away (a typo, a missing "s", a base URL that drops or adds a prefix).
 */
export function closestUsageRoute(method: string, pathname: string): string | null {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (USAGE_ROUTES.includes(path as (typeof USAGE_ROUTES)[number])) return method.toUpperCase() === 'POST' && path === pathname ? null : `POST ${path}`;
  const suffix = USAGE_ROUTES.find((r) => path.endsWith(r) || r.endsWith(path) && path.length > 8);
  if (suffix) return `POST ${suffix}`;
  let best: { route: string; d: number } | null = null;
  for (const r of USAGE_ROUTES) {
    const d = editDistance(path, r);
    if (!best || d < best.d) best = { route: r, d };
  }
  return best && best.d <= 3 ? `POST ${best.route}` : null;
}

/** What happened to a usage request, as the request log reports it. */
export type JournalOutcome = 'recorded' | 'refused' | 'lost' | 'replayed' | 'failed' | 'outage' | 'rate_limited' | 'timeout';

/** One usage request as the recorder saw it (GET /__kirbege/requests, recorder.journal()). */
export interface JournalEntry {
  /** The request's number in its session (1 = first): the number fault injection uses. */
  request: number;
  session: string;
  provider: Provider;
  /** recorded (reached the provider and accepted), refused (reached it, answered 4xx), lost (accepted, response lost), replayed (an idempotent repeat), or a fault that kept it from the provider. */
  outcome: JournalOutcome;
  /** The HTTP status the app got (absent when it got none: lost or timed out). */
  status?: number;
  /** When it reached the provider (the recorder's clock, delays included); absent when it never did. */
  sentAt?: string;
  /** Customers its events are for, as Kirbege reads them. */
  customers: string[];
  /** Number of events in it. */
  events: number;
  /** What the app sent, parsed (Stripe's form decoded). */
  body: unknown;
  /** The provider's answer, when there was one. */
  reply?: unknown;
}

/** Filters for the request log. */
export interface JournalFilter {
  customer?: string;
  outcome?: JournalOutcome;
  /** Only the last n. */
  limit?: number;
}

export function filterJournal(entries: readonly JournalEntry[], f: JournalFilter = {}): JournalEntry[] {
  const out = entries.filter((e) => (f.customer === undefined || e.customers.includes(f.customer)) && (f.outcome === undefined || e.outcome === f.outcome));
  return f.limit !== undefined && f.limit >= 0 ? out.slice(Math.max(0, out.length - f.limit)) : out;
}

interface Session {
  /** Written on each of its lines, and unique in the file. */
  label: string;
  /** Usage requests so far: fault numbers count from the first. */
  requests: number;
  lines: string[];
  lose: Set<number>;
  fail: Set<number>;
  timeouts: Set<number>;
  limited: Set<number>;
  outages: { from: number; to: number; status: number }[];
  unanswered: { from: number; to: number }[];
  delay: Map<number, number>;
  /** Customers the simulated provider does not know (Faults.unknownCustomers). */
  unknown: Set<string>;
  /** Identifiers the simulated provider holds, with when each arrived (Stripe, Metronome, Orb). */
  seen: Map<string, number>;
  /** Lago refuses what it already holds: transaction_id per subscription. */
  lagoSeen: Set<string>;
  /** Polar skips an external_id it already holds (per organization, forever) and counts it as a duplicate. */
  polarSeen: Set<string>;
  /** Every usage request of the session, whatever happened to it. */
  journal: JournalEntry[];
  /** Stripe Idempotency-Key -> the request body it came with, its answer and when. */
  replays: Map<string, { text: string; reply: Reply; at: number }>;
  /** This session's clock, when a test set one for it alone (milliseconds added to the base clock). */
  offsetMs: number | null;
}

const HOUR = 3_600_000;
/** Stripe keeps an idempotency key for at least 24 hours (documented). */
const IDEMPOTENCY_HOURS = 24;

export function createUsageLog(opts: UsageLogOptions) {
  mkdirSync(dirname(opts.file), { recursive: true });
  if (!opts.append) writeFileSync(opts.file, '');
  const base = opts.now ?? (() => new Date());
  let offsetMs = 0;
  const clock = (s: Session) => base().getTime() + (s.offsetMs ?? offsetMs);

  let requests = 0;
  let recorded = 0;
  const labels = new Set<string>();
  let ordinal = 0;
  if (opts.append) {
    // The file's earlier sessions keep their labels. A session started now must not take one of them: its lines would
    // be read back with theirs as one account, and its first event judged a duplicate of an earlier run's.
    let earlier = '';
    try { earlier = readFileSync(opts.file, 'utf8'); } catch { /* no file yet: nothing to continue from */ }
    for (const line of earlier.split('\n')) {
      if (!line.trim()) continue;
      let session: unknown;
      try { session = (JSON.parse(line) as { session?: unknown }).session; } catch { continue; /* not a recorded line */ }
      if (typeof session !== 'string' && typeof session !== 'number') continue;
      labels.add(String(session));
      if (/^\d+$/.test(String(session))) ordinal = Math.max(ordinal, Number(session));
    }
  }
  const newSession = (faults: Faults, name?: string): Session => {
    const r = resolveFaults(faults);
    let label = name ?? String(++ordinal);
    // A name used again is a new session (a fresh account): its lines must not join the earlier one's in the file.
    for (let k = 2; labels.has(label); k++) label = name === undefined ? String(++ordinal) : `${name}#${k}`;
    labels.add(label);
    return {
      label, requests: 0, lines: [],
      lose: new Set(r.loseResponses), fail: new Set(r.failRequests), timeouts: new Set(r.timeoutRequests), limited: new Set(r.rateLimitRequests),
      outages: r.outages.map((o) => ({ from: Date.parse(o.from), to: Date.parse(o.to), status: o.status ?? 503 })),
      unanswered: r.unanswered.map((o) => ({ from: Date.parse(o.from), to: Date.parse(o.to) })),
      delay: new Map(Object.entries(r.delayRequests).map(([k, v]) => [Number(k), v])), unknown: new Set(r.unknownCustomers),
      seen: new Map(), lagoSeen: new Set(), polarSeen: new Set(), replays: new Map(), offsetMs: null, journal: [],
    };
  };
  /** The faults the log was created with, and these after them. */
  const withOwnFaults = (faults: Faults): Faults => {
    const own = resolveFaults(opts);
    const more = resolveFaults(faults);
    return {
      loseResponses: [...own.loseResponses, ...more.loseResponses], failRequests: [...own.failRequests, ...more.failRequests],
      timeoutRequests: [...own.timeoutRequests, ...more.timeoutRequests], rateLimitRequests: [...own.rateLimitRequests, ...more.rateLimitRequests],
      delayRequests: { ...own.delayRequests, ...more.delayRequests }, outages: [...own.outages, ...more.outages], unanswered: [...own.unanswered, ...more.unanswered],
      unknownCustomers: [...own.unknownCustomers, ...more.unknownCustomers],
    };
  };
  // The session of requests that name none: created with the log, replaced by reset().
  let current = newSession(opts);
  // Sessions requests name themselves (parallel tests): created on first use or by reset(faults, name).
  const named = new Map<string, Session>();
  const sessionOf = (name?: string): Session => {
    if (name === undefined) return current;
    let s = named.get(name);
    if (!s) { s = newSession(opts.keepFaultsOnReset ? withOwnFaults({}) : {}, name); named.set(name, s); }
    return s;
  };

  /** The rules the simulated provider applies: its profile, with the scenario file's meter settings when they are for it. */
  const meterFor = (provider: Provider): MeterConfig => {
    const file = opts.billing?.file;
    if (file && (file.meter.profile ?? provider) === provider) return resolveMeter({ ...file, meter: { ...file.meter, profile: provider } });
    return { ...METER_PROFILES[provider], eventName: file?.meter.eventName ?? '' };
  };

  /**
   * Polar's answer, from its source (polarsource/polar @ 4dcc4ee): a timestamp more than 5 seconds ahead of its
   * clock fails validation and refuses the whole request (422, FastAPI's detail list); otherwise 200 with how many
   * events were inserted and how many were skipped as duplicates of an earlier external_id.
   */
  const polarReply = (s: Session, body: unknown, at: Date): Reply => {
    const events = ((body ?? {}) as { events?: Record<string, unknown>[] }).events;
    if (!Array.isArray(events)) return { status: 422, body: { detail: [{ type: 'missing', loc: ['body', 'events'], msg: 'Field required' }] } };
    const detail: unknown[] = [];
    events.forEach((e, i) => {
      const ts = e?.timestamp === undefined || e?.timestamp === null ? null : Date.parse(String(e.timestamp));
      const unix = /^\d+(\.\d+)?$/.test(String(e?.timestamp));
      if (unix) { if (Number(e.timestamp) * 1000 > at.getTime() + 5000) detail.push({ type: 'value_error', loc: ['body', 'events', i, 'timestamp'], msg: 'Value error, Timestamp must be in the past.' }); }
      else if (ts !== null && (Number.isNaN(ts) || !/(Z|[+-]\d\d:?\d\d)$/.test(String(e.timestamp)))) detail.push({ type: 'timezone_aware', loc: ['body', 'events', i, 'timestamp'], msg: 'Input should have timezone info' });
      else if (ts !== null && ts > at.getTime() + 5000) detail.push({ type: 'value_error', loc: ['body', 'events', i, 'timestamp'], msg: 'Value error, Timestamp must be in the past.' });
    });
    if (detail.length) return { status: 422, body: { detail } };
    let inserted = 0;
    let duplicates = 0;
    for (const e of events) {
      const id = e?.external_id === undefined || e?.external_id === null ? null : String(e.external_id);
      if (id !== null && s.polarSeen.has(id)) { duplicates++; continue; }
      if (id !== null) s.polarSeen.add(id);
      inserted++;
    }
    return { status: 200, body: { inserted, duplicates } };
  };

  /**
   * Lago's answer to an ingest request, as a real Lago (v1.57.0) gave it on 2026-12-01: a transaction_id the
   * subscription already has, or a timestamp that is not unix seconds, is refused with 422; one refused event
   * refuses the whole batch. Everything else is 200, including events Lago will never bill (an unknown
   * subscription or metric, a non-numeric value): that is what Kirbege's reconciliation is for.
   */
  const lagoReply = (s: Session, body: unknown): Reply => {
    const b = (body ?? {}) as { event?: Record<string, unknown>; events?: Record<string, unknown>[] };
    const events = b.event ? [b.event] : Array.isArray(b.events) ? b.events : [];
    const errors: Record<string, Record<string, string[]>> = {};
    events.forEach((e, i) => {
      const err: Record<string, string[]> = {};
      const ts = e?.timestamp;
      if (ts !== undefined && ts !== null && !/^\d+(\.\d+)?$/.test(String(ts))) err.timestamp = ['invalid_format'];
      if (s.lagoSeen.has(`${String(e?.transaction_id)}|${String(e?.external_subscription_id)}`)) err.transaction_id = ['value_already_exist'];
      if (Object.keys(err).length) errors[String(i)] = err;
    });
    if (Object.keys(errors).length) {
      return { status: 422, body: { status: 422, error: 'Unprocessable Entity', code: 'validation_errors', error_details: b.event ? errors['0'] : errors } };
    }
    for (const e of events) s.lagoSeen.add(`${String(e?.transaction_id)}|${String(e?.external_subscription_id)}`);
    return { status: 200, body: b.event ? { event: b.event } : { events: b.events ?? [] } };
  };

  /**
   * What Stripe, Metronome or Orb answers when the request arrives, from the same rules the bill is computed with
   * (the provider's meter profile), so a reply and a bill agree:
   *   Stripe    refuses at once (400): an identifier it already holds, a timestamp older than 35 days or more than
   *             5 minutes ahead, an identifier over 100 characters (all measured in test mode,
   *             docs/stripe-verification.md), and with a scenario file an event for no meter or without a numeric
   *             value (measured too). Not simulated: an unknown customer (404) or a payload without the customer
   *             key (400), because the recorder does not know your customers.
   *   Metronome refuses the whole request (400) when one event is out of range or its transaction_id is too long
   *             (measured in a sandbox, docs/metronome-verification.md); also when a transaction_id is missing or
   *             the body is not a bare array (required by its API reference, not measured); a repeated
   *             transaction_id is accepted (200) and dropped.
   *   Orb       a failing event gets a 400 that lists it (from Orb's documentation, not measured); a repeated
   *             idempotency_key is accepted.
   * Accepted identifiers are remembered for the profile's window; a refused event does not take its identifier.
   */
  const ruleReply = (s: Session, provider: 'stripe' | 'metronome' | 'orb', line: string, total: number, at: number): Reply => {
    const meter = meterFor(provider);
    let events: RecordedEvent[];
    try {
      events = parseRecording(line, `request-${total}`, opts.billing?.recording ?? {});
    } catch (err) {
      const message = (err as Error).message.replace(/^request-\d+:1: /, '');
      return provider === 'orb' ? { status: 400, body: { status: 400, title: 'Bad Request', detail: message } } : { status: 400, body: { message } };
    }
    const known = opts.billing ? meterNames(opts.billing.file) : null;
    const holds = (key: string) => { const prior = s.seen.get(key); return prior !== undefined && (meter.dedupeWindowHours === null || (meter.dedupeWindowHours > 0 && at - prior <= meter.dedupeWindowHours * HOUR)); };
    const keyOf = (e: RecordedEvent) => `${meter.identifiersAcrossMeters ? '' : `${e.eventName}|`}${e.idempotencyKey ?? e.id}`;
    const checks = events.map((e) => {
      const error = arrivalError(meter, e, parseTimestamp(e.timestamp), at);
      return { e, key: keyOf(e), error, repeat: e.cancels === undefined && holds(keyOf(e)) };
    });
    const take = (list: typeof checks) => { for (const c of list) if (c.e.cancels === undefined && !c.repeat) s.seen.set(c.key, at); };

    if (provider === 'stripe') {
      const refuse = (message: string, param?: string): Reply => ({ status: 400, body: { error: { type: 'invalid_request_error', message, ...(param ? { param } : {}) } } });
      const c = checks[0];
      const b = (JSON.parse(line) as { body: Record<string, unknown> }).body;
      if (!c || c.e.cancels !== undefined) {
        // A cancellation (meter event adjustment): Stripe takes it and applies it later; the bill says what it did.
        return { status: 200, body: { object: 'billing.meter_event_adjustment', event_name: b.event_name, type: 'cancel', cancel: b.cancel, status: 'pending', livemode: false } };
      }
      if (c.error?.[0] === 'invalid_id') return refuse(`Invalid string: ${c.e.id.slice(0, 20)}...; must be at most ${meter.maxIdLength} characters`, 'identifier');
      if (c.error) return refuse(`Invalid timestamp: ${c.error[1]} (Stripe accepts timestamps from ${meter.maxEventAgeDays} days in the past to ${meter.maxFutureSkewMinutes} minutes in the future, in unix seconds)`, 'timestamp');
      if (known && !known.includes(c.e.eventName)) return refuse(`No active meter found for event name ${c.e.eventName} (Kirbege: the scenario file's meters are ${known.join(', ')}; list another under dimension: { key: event_name, plans: { ${c.e.eventName}: <plan> } })`, 'event_name');
      // A count meter counts events: whether Stripe wants a value on them was not measured, so none is demanded.
      if (known && meter.aggregation !== 'count' && !/^-?\d+(\.\d+)?$/.test(c.e.quantity.trim())) return refuse(`The payload must contain a numeric value under the key "${opts.billing?.recording?.valueKey ?? 'value'}" (got "${c.e.quantity}")`, 'payload');
      // A customer Stripe does not know: 404 at once (the status is measured; the body is Stripe's usual one for a
      // missing object). Nothing is stored, so the same identifier is accepted once the customer exists.
      if (s.unknown.has(c.e.customer)) return { status: 404, body: { error: { type: 'invalid_request_error', code: 'resource_missing', message: `No such customer: '${c.e.customer}'`, param: `payload[${opts.billing?.recording?.customerKey ?? 'stripe_customer_id'}]` } } };
      if (c.repeat) return refuse(`An event already exists with identifier ${c.e.id}.`, 'identifier');
      take(checks);
      return { status: 200, body: { object: 'billing.meter_event', event_name: b.event_name, identifier: b.identifier, livemode: false } };
    }
    const failing = checks.filter((c) => c.error || /^missing-(transaction-id|idempotency-key):/.test(c.e.id));
    const why = (c: (typeof checks)[number]) => c.error?.[1] ?? (provider === 'orb' ? 'idempotency_key is required' : 'transaction_id is required (1-128 characters)');
    if (provider === 'metronome') {
      if (failing.length) return { status: 400, body: { message: `Kirbege: Metronome refuses the whole request: event ${failing[0]!.e.id}: ${why(failing[0]!)}` } };
      take(checks);
      return { status: 200, body: {} };
    }
    // Orb: the failing events are listed; whether the others of that request are kept is not documented, and the
    // model keeps them, so they take their identifiers here too.
    take(checks.filter((c) => !failing.includes(c)));
    if (failing.length) return { status: 400, body: { status: 400, title: 'Ingestion failed', validation_failed: failing.map((c) => ({ idempotency_key: c.e.id, validation_errors: [why(c)] })) } };
    return { status: 200, body: { validation_failed: [] } };
  };

  /** A v2 request as a recording holds it: its events under "events" (one v2 meter event is a list of one). */
  const v2Body = (kind: 'stream' | 'event', parsed: unknown): unknown => (kind === 'event' ? { events: [parsed] } : parsed);
  /**
   * Stripe's answer to a v2 usage request: the stream answers 200 {} whatever the events hold (measured), one v2
   * meter event is echoed back with when it was created (from Stripe's API reference, not measured). Only a body
   * with no list of events is refused.
   */
  const v2Reply = (kind: 'stream' | 'event', body: unknown, at: Date): Reply => {
    const events = (body as { events?: unknown } | null)?.events;
    if (!Array.isArray(events) || events.length === 0 || !events.every((e) => e && typeof e === 'object')) {
      return { status: 400, body: { error: { type: 'invalid_request_error', message: 'Kirbege: a v2 meter event stream request needs {"events": [ ... ]} with at least one event' } } };
    }
    if (events.length > 100) return { status: 400, body: { error: { type: 'invalid_request_error', message: 'Kirbege: the v2 meter event stream takes at most 100 events a request' } } };
    return kind === 'stream' ? { status: 200, body: {} } : { status: 200, body: { object: 'v2.billing.meter_event', ...(events[0] as object), created: at.toISOString(), livemode: false } };
  };

  /** Handles a usage request and writes it to the session's request log. */
  const handle = (byPath: Provider, text: string, ctx: RequestContext = {}): Outcome => {
    const s = sessionOf(ctx.session);
    noted = null;
    const outcome = answer(byPath, text, ctx);
    const info = noted as { outcome?: JournalOutcome; sentAt?: string } | null;
    let body: unknown;
    try { body = ctx.v2 ? v2Body(ctx.v2, JSON.parse(text)) : byPath === 'stripe' ? decodeStripeForm(text) : JSON.parse(text); } catch { body = text; }
    const provider = ctx.v2 ? 'stripe' : providerOf(byPath, body);
    let events: RecordedEvent[] = [];
    try { events = parseRecording(JSON.stringify({ provider, sentAt: new Date(0).toISOString(), body }), 'journal', opts.billing?.recording ?? {}); } catch { /* malformed: no events read */ }
    const status = outcome.kind === 'reply' ? outcome.status : undefined;
    const kind: JournalOutcome = outcome.kind === 'lose' ? 'lost' : outcome.kind === 'timeout' ? 'timeout'
      : info?.outcome ?? (status !== undefined && status >= 400 ? 'refused' : 'recorded');
    s.journal.push({
      request: s.requests, session: s.label, provider, outcome: kind,
      ...(status !== undefined ? { status } : {}),
      ...(info?.sentAt ? { sentAt: info.sentAt } : {}),
      customers: [...new Set(events.map((e) => e.customer))], events: events.length, body,
      ...(outcome.kind === 'reply' && outcome.body !== undefined ? { reply: outcome.body } : {}),
    });
    // A request a fault kept from the provider is written too, as a send log writes a failed send (outcome "failed"):
    // the file then holds everything the application tried, so a check of the file alone can tell a send that failed
    // and was sent again from one that was dropped. It is never counted, and is not one of `recorded`.
    if (opts.keepFailed && (kind === 'failed' || kind === 'outage' || kind === 'rate_limited' || kind === 'timeout')) {
      const line = JSON.stringify({ provider, sentAt: new Date(clock(s)).toISOString(), request: requests, session: s.label, by: RECORDER_MARK, outcome: 'failed', fault: kind, ...(status !== undefined ? { status } : {}), body });
      appendFileSync(opts.file, `${line}\n`);
    }
    return outcome;
  };

  /** What the journal entry cannot tell from the answer alone: a fault, a replay, and when it arrived. */
  let noted: { outcome?: JournalOutcome; sentAt?: string } | null = null;
  const note = (n: { outcome?: JournalOutcome; sentAt?: string }) => { noted = { ...(noted ?? {}), ...n }; };

  const answer = (provider: Provider, text: string, ctx: RequestContext = {}): Outcome => {
    const s = sessionOf(ctx.session);
    const total = ++requests;
    const n = ++s.requests;
    if (s.fail.has(n)) {
      note({ outcome: 'failed' });
      return { kind: 'reply', status: 503, body: { error: { type: 'api_error', message: `Kirbege: simulated failure of usage request ${n} (never reached the provider)` } } };
    }
    const t = clock(s);
    const down = s.outages.find((o) => t >= o.from && t < o.to);
    if (down) {
      note({ outcome: 'outage' });
      return { kind: 'reply', status: down.status, ...(opts.noSdkRetryInOutage ? { headers: { 'stripe-should-retry': 'false' } } : {}), body: { error: { type: 'api_error', message: `Kirbege: simulated provider outage (usage request ${n} never reached the provider)` } } };
    }
    // Inside an unanswered window the provider does everything it would, and the answer is dropped.
    const silent = s.unanswered.some((o) => t >= o.from && t < o.to);
    if (s.limited.has(n)) {
      note({ outcome: 'rate_limited' });
      return { kind: 'reply', status: 429, headers: { 'retry-after': '1' }, body: { error: { type: 'rate_limit_error', message: `Kirbege: simulated rate limit on usage request ${n} (not ingested; retry after 1 second)` } } };
    }
    if (s.timeouts.has(n)) return { kind: 'timeout', request: n };
    let body: unknown;
    try {
      body = ctx.v2 ? v2Body(ctx.v2, JSON.parse(text)) : provider === 'stripe' ? decodeStripeForm(text) : JSON.parse(text);
    } catch {
      // A v2 request is JSON or it is refused: Stripe cannot accept what it cannot read.
      if (ctx.v2) return { kind: 'reply', status: 400, body: { error: { type: 'invalid_request_error', code: 'invalid_json', message: 'Kirbege: the body of a v2 meter event request must be JSON' } } };
      body = text; // recorded as sent; Kirbege reports the malformed request
    }
    if (!ctx.v2) provider = providerOf(provider, body);
    const at = t + (s.delay.get(n) ?? 0) * 1000;

    // Stripe replays a request that repeats an Idempotency-Key: the first successful answer again, and nothing
    // ingested twice (from Stripe's documentation of idempotent requests; not measured for meter events). The same
    // key with another body is an error.
    const replayKey = provider === 'stripe' && !ctx.v2 && ctx.idempotencyKey ? ctx.idempotencyKey : null;
    const first = replayKey === null ? undefined : s.replays.get(replayKey);
    if (first && at - first.at <= IDEMPOTENCY_HOURS * HOUR) {
      if (first.text !== text) {
        return { kind: 'reply', status: 400, body: { error: { type: 'idempotency_error', message: `Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than '${replayKey}' if you meant to execute a different request.` } } };
      }
      note({ outcome: 'replayed' });
      if (s.lose.has(n) || silent) return { kind: 'lose', request: n };
      return { kind: 'reply', status: first.reply.status, body: first.reply.body, headers: { 'idempotent-replayed': 'true' } };
    }

    const sentAt = new Date(at);
    note({ sentAt: sentAt.toISOString() });
    // "by" marks a line this recorder answered as the provider: in a test, what it counted is the provider's count.
    const record = { provider, sentAt: sentAt.toISOString(), request: total, session: s.label, by: RECORDER_MARK, ...(ctx.v2 ? { api: 'v2' as const } : {}) };
    // A body that cannot be read as this provider's events holds nothing to bill. Its line says so, so that the bill,
    // and a scenario that reads the file, list the request as not counted with the reason instead of stopping on it.
    let unreadable: string | undefined;
    try {
      parseRecording(JSON.stringify({ ...record, body }), 'request', opts.billing?.recording ?? {});
    } catch (err) {
      unreadable = (err as Error).message.replace(/^request:1: /, '');
    }
    // The provider's verdict is reached when the request arrives, whether or not its response then gets lost.
    const reply: Reply = ctx.v2 ? v2Reply(ctx.v2, body, sentAt)
      : provider === 'lago' ? lagoReply(s, body)
      : provider === 'polar' ? polarReply(s, body, sentAt)
      // OpenMeter answers 204 with no body, duplicates included: it drops them silently after accepting.
      : provider === 'openmeter' ? { status: 204, body: undefined }
      : ruleReply(s, provider, JSON.stringify({ ...record, body }), total, at);
    // Every request that reached the provider is written, refused ones too, with the answer it got: the bill
    // judges each event by the same rules and explains it.
    const line = JSON.stringify({ ...record, status: reply.status, ...(unreadable !== undefined ? { unreadable } : {}), body });
    appendFileSync(opts.file, `${line}\n`);
    s.lines.push(line);
    recorded++;
    // Stripe saves a result only once the request has started executing: a request that failed validation (every
    // refusal here, a 400) saves none, so a retry under the same key is judged afresh (idempotent requests, Stripe's
    // API reference).
    if (replayKey !== null && reply.status < 400) s.replays.set(replayKey, { text, reply, at });
    // Inside an unanswered window every retry meets the same silence, and a Stripe SDK waits between retries in real
    // time. With noSdkRetryInOutage the answer starts and breaks off, which the SDKs do not retry (measured).
    if (silent && !s.lose.has(n) && opts.noSdkRetryInOutage && provider === 'stripe') return { kind: 'lose', request: n, cutOff: true };
    if (s.lose.has(n) || silent) return { kind: 'lose', request: n };
    return { kind: 'reply', ...reply };
  };

  /** Prices a session's requests with the scenario file, exactly like a scenario with eventsFile. */
  const check = (req: CheckRequest = {}, session?: string): SessionCheck => {
    if (!opts.billing) throw new Error('Billing checks need the scenario file: start the recorder with --config billing-tests.yml (createRecorder: billing: { file })');
    const { file, recording } = opts.billing;
    const events = parseRecording(sessionOf(session).lines.join('\n'), 'recording', recording);
    const one = (eventName?: string): CheckResult => checkRecordedEvents(file, events, {
      ...(req.plan && eventName === req.eventName ? { plan: req.plan } : {}),
      ...(req.period ? { period: req.period } : {}),
      ...(req.expect !== undefined && eventName === req.eventName ? { expect: req.expect } : {}),
      ...(typeof req.name === 'string' ? { name: req.name } : {}),
      ...(req.credits !== undefined ? { credits: req.credits } : {}),
      ...(req.meter !== undefined ? { meter: req.meter } : {}),
      ...(eventName !== undefined ? { eventName } : {}),
    });
    const result: SessionCheck = one(req.eventName);
    // With several meters and none asked for, the others are priced too, each with its own plan.
    const others = req.eventName === undefined && req.expect === undefined ? meterNames(file).filter((m) => m !== file.meter.eventName) : [];
    if (others.length) result.meters = Object.fromEntries(others.map((m) => [m, one(m)]));
    return result;
  };

  /**
   * The token Stripe's v2 stream is called with: a session lasts 15 minutes and the application asks for another
   * when it runs out. Not a usage request: it is not numbered for faults and not written to the recording.
   */
  let sessions = 0;
  const v2Session = (ctx: RequestContext = {}) => {
    const at = clock(sessionOf(ctx.session));
    return {
      object: 'v2.billing.meter_event_session', id: `mes_kirbege_${++sessions}`, authentication_token: `kirbege_recorder_token_${sessions}`,
      created: new Date(at).toISOString(), expires_at: new Date(at + 15 * 60_000).toISOString(), livemode: false,
    };
  };

  return {
    handle,
    v2Session,
    check,
    /**
     * Starts a new session, as if against a fresh account: its own fault numbering, identifiers and lines. Without a
     * name it replaces the current session; with one it (re)starts that named session and leaves the others alone.
     */
    reset(faults: Faults = {}, name?: string) {
      const s = newSession(opts.keepFaultsOnReset ? withOwnFaults(faults) : faults, name);
      if (name === undefined) current = s; else named.set(name, s);
      return s.label;
    },
    /** Sets the clock to `instant` (epoch ms): for one named session, or for every session without its own. */
    setClock(instant: number, session?: string) {
      if (session === undefined) offsetMs = instant - base().getTime();
      else sessionOf(session).offsetMs = instant - base().getTime();
    },
    /** A session's recorded lines (JSON Lines text). */
    sessionText: (session?: string) => sessionOf(session).lines.join('\n'),
    /** A session's request log: every usage request and what happened to it. */
    journal: (session?: string, filter: JournalFilter = {}) => filterJournal(sessionOf(session).journal, filter),
    /** The label written on a session's lines (`eventsFile: { path, session }` reads them back). */
    sessionLabel: (session?: string) => sessionOf(session).label,
    get requests() { return requests; },
    get recorded() { return recorded; },
  };
}
