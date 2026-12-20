#!/usr/bin/env node
// Measures how long Stripe and Metronome remember an event's identifier: docs/verification.md, "How long an
// identifier is remembered". Both document a length (Stripe "at least 24 hours", Metronome 34 days) that one run
// cannot show, so this runs once a day and keeps nothing between runs: every identifier is made from a date.
//
//   STRIPE_SECRET_KEY=sk_test_... METRONOME_API_TOKEN=... METRONOME_SANDBOX=1 node scripts/verify/dedupe-window.mjs
//       [--only stripe|metronome] [--alias mt-acme] [--out reports/dedupe-window] [--expect <file>]
//
// Each day it sends, for each age in AGES and in two ways, one new event, and sends again the events first sent that
// many days before: once with the timestamp it had ("same", what a retry does) and once with another ("new"). So
// each identifier is sent exactly twice, and no measurement renews another's identifier. The first send has value 1
// and the second 10, each in a place of its own (a minute at Stripe, a group and a day at Metronome), so what the
// provider counted there tells the four cases apart: 1 remembered, 11 forgotten, 10 or 0 no first send (the run of
// that day did not happen). A run prints what it was answered today, and what was counted for yesterday's sends,
// which have settled by then. The time between the two sends comes from a "clock" event that holds each run's
// minute of the day. After 37 days of runs, one day's output holds every age.
//
// At Stripe three ways in: the v1 endpoint and the v2 endpoint (both answer a repeat at once with a 400) and the v2
// stream (answers 200 before it checks, so only the count shows). At Metronome: /v1/ingest, read back through the
// usage of a metric no product uses and through the event search, which marks repeats.
//
// Safety: Stripe test mode only (sk_test_ or rk_test_; every object returned is checked for livemode=false);
// Metronome needs METRONOME_SANDBOX=1 as your statement that the token is a sandbox's, since its tokens do not say,
// or METRONOME_PROBE_CUSTOMER_ID, which is checked against the account (a scheduled run needs the second).
// It makes, once, objects of its own and touches no others: at Stripe a meter (event name kirbege_dedupe_probe) and
// three customers; at Metronome a billable metric on an event type nothing else sends (no product, so nothing is
// billed). Keys are never printed (answers are redacted) and never written. No redirect is followed.
// REQUIRE_PROBE_KEYS=1 (the scheduled job sets it): a missing key fails the run instead of skipping that provider,
// and Metronome's account must be shown to be the sandbox: METRONOME_PROBE_CUSTOMER_ID holds the ID its customer with
// the alias has, and an account where that alias is another customer (or none) is refused before anything is sent.
// Set by hand, the same variable is checked the same way.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const AGES = [1, 2, 3, 7, 30, 34, 35, 36];
export const VARIANTS = ['same', 'new'];
export const FIRST = 1;
export const AGAIN = 10;
/** The oldest timestamp each provider takes, in minutes (both measured: docs/stripe-verification.md, docs/metronome-verification.md). */
export const MAX_AGE_MINUTES = { stripe: 35 * 1440, metronome: 34 * 1440 };

const DAY = 86_400_000;
const STRIPE = 'https://api.stripe.com';
const STRIPE_STREAM = 'https://meter-events.stripe.com';
const STRIPE_V2_VERSION = '2025-09-30.clover';
const METRONOME = 'https://api.metronome.com';
const EVENT = 'kirbege_dedupe_probe';
const METRIC_NAME = 'Kirbege dedupe probe';
export const STRIPE_CHANNELS = ['stripe-v1', 'stripe-v2', 'stripe-stream'];

export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const startOf = (day) => Date.parse(`${day}T00:00:00Z`);
export const addDays = (day, n) => dayOf(startOf(day) + n * DAY);
const minuteOfDay = (ms) => Math.floor((ms - startOf(dayOf(ms))) / 60_000);

/** Every measurement that starts on one day: an age and a way, with its place among that day's minutes. */
export function cells(origin) {
  return AGES.flatMap((age, k) => VARIANTS.map((variant, j) => ({ origin, age, variant, k, slot: 2 * k + j })));
}

// ---- Where each event sits -----------------------------------------------------------------------------------
// Stripe: a minute of its own in the hour before the day starts, so a timestamp is never ahead of the run, and a
// summary of that one minute holds that one identifier's events. Minutes 0-15 first sends, 16-23 the "new" second
// sends of the day, 59 the clock.
const stripeBase = (day) => startOf(day) / 1000 - 3600;
export const stripeTimes = {
  first: (c) => stripeBase(c.origin) + c.slot * 60,
  again: (c, today) => (c.variant === 'same' ? stripeBase(c.origin) + c.slot * 60 : stripeBase(today) + (16 + c.k) * 60),
  clock: (day) => stripeBase(day) + 59 * 60,
};
const stripeId = (channel, c) => `kdw-${channel.slice(7)}-${c.origin}-a${c.age}-${c.variant}`;
// Metronome: half an hour before the day starts, told apart by a group, so the day before holds the first sends.
const metronomeTime = (day) => new Date(startOf(day) - 1_800_000).toISOString();
const metronomeId = (c) => `kdw-${c.origin}-a${c.age}-${c.variant}`;
const group = { first: (c) => `a${c.age}-${c.variant}`, again: (c) => (c.variant === 'same' ? `a${c.age}-same` : `a${c.age}-new-again`), clock: 'clock' };
export const METRONOME_GROUPS = [...cells('x').map(group.first), ...AGES.map((age) => `a${age}-new-again`), group.clock];

/** Minutes between a first send and its second, from the two runs' clocks; without both, whole days only. */
function elapsed(age, clockThen, clockNow) {
  if (!(clockThen >= 1) || !(clockNow >= 1)) return { minutes: null, text: `about ${age} d (a run's clock is missing)` };
  const minutes = age * 1440 + (clockNow - clockThen);
  return { minutes, text: `${Math.floor(minutes / 1440)} d ${Math.floor((minutes % 1440) / 60)} h ${minutes % 60} min` };
}

/**
 * What the counts say of one measurement. `first` and `again` are what was counted where the first and the second
 * send sit; for "same" both sit in one place and `first` holds their sum.
 */
export function verdict(c, counted, tooOld) {
  if (c.variant === 'same') {
    if (counted.first === FIRST + AGAIN) return 'forgotten';
    if (counted.first === FIRST) return tooOld === true ? 'not measured: the timestamp was older than the provider takes' : tooOld === null ? 'unclear: at the age limit' : 'remembered';
    if (counted.first === AGAIN || counted.first === 0) return 'no first send';
    return `unclear: ${counted.first} counted`;
  }
  if (counted.first === 0) return 'no first send';
  if (counted.first === FIRST && counted.again === 0) return 'remembered';
  if (counted.first === FIRST && counted.again === AGAIN) return 'forgotten';
  return `unclear: ${counted.first} and ${counted.again} counted`;
}

/** Whether a "same" second send's timestamp was past the provider's age limit: true, false, or null when too near to say. */
function pastAgeLimit(provider, c, clockNow) {
  const lead = provider === 'stripe' ? 60 - c.slot : 30; // minutes the timestamp sits before its day starts
  if (!(clockNow >= 1)) return c.age * 1440 + lead + 1440 <= MAX_AGE_MINUTES[provider] - 5 ? false : c.age * 1440 + lead >= MAX_AGE_MINUTES[provider] ? true : null;
  const age = c.age * 1440 + lead + (clockNow - 1);
  return Math.abs(age - MAX_AGE_MINUTES[provider]) < 5 ? null : age > MAX_AGE_MINUTES[provider];
}

// ---- HTTP ----------------------------------------------------------------------------------------------------
/** One request, tried again on a network error, a 429 or a 5xx. `retried` says the answer is not the first try's. */
function caller(fetch, sleep, secrets) {
  const redact = (s) => secrets.reduce((t, k) => (k ? t.split(k).join('[REDACTED]') : t), String(s));
  const call = async (url, init = {}) => {
    let retried = false;
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) });
      } catch (e) {
        if (attempt >= 4) throw new Error(redact(`${init.method ?? 'GET'} ${new URL(url).pathname}: ${e instanceof Error ? e.message : e}`));
        retried = true; await sleep(1000 * attempt); continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        const wait = Number(res.headers.get('retry-after'));
        retried = true; await sleep(Number.isFinite(wait) && wait > 0 ? Math.min(wait, 30) * 1000 : 1000 * attempt); continue;
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON: the status and text are the answer */ }
      return { status: res.status, json, text: redact(text).slice(0, 300), retried };
    }
  };
  return { call, redact };
}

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

/** A provider's answer to one send, in one word; the text is kept for anything unexpected. */
export function stripeAnswer(res) {
  if (res.status >= 200 && res.status < 300) return { answer: 'accepted' };
  const err = res.json?.error ?? {};
  const said = `${err.code ?? ''} ${err.message ?? ''}`;
  if (res.status === 400 && /duplicate_meter_event|already exists with identifier/i.test(said)) return { answer: res.retried ? 'unclear: a repeat, but of this run\'s own first try' : 'repeat' };
  if (res.status === 400 && /in the past|35 (calendar )?days|too old|backdat/i.test(said) && !/future/i.test(said)) return { answer: 'too old', said: said.trim().slice(0, 160) };
  return { answer: 'other', said: `HTTP ${res.status} ${said.trim() || res.text}`.slice(0, 200) };
}

// ---- Stripe --------------------------------------------------------------------------------------------------
async function stripe({ now, env, fetch, sleep, log }) {
  const KEY = env.STRIPE_SECRET_KEY ?? '';
  if (!/^(sk|rk)_test_/.test(KEY)) throw Object.assign(new Error('Refusing: STRIPE_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_).'), { exit: 2 });
  const { call, redact } = caller(fetch, sleep, [KEY]);
  const today = dayOf(now);
  const yesterday = addDays(today, -1);
  const auth = { Authorization: `Bearer ${KEY}` };
  const api = async (method, path, params = {}) => {
    const body = new URLSearchParams(form(params));
    const res = await call(`${STRIPE}${path}${method === 'GET' && body.size ? `?${body}` : ''}`, { method, headers: { ...auth, ...(method !== 'GET' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, ...(method !== 'GET' ? { body } : {}) });
    assertTest(res.json);
    return res;
  };
  const must = (res, what) => {
    if (res.status >= 300) throw new Error(redact(`${what}: HTTP ${res.status} ${res.json?.error?.message ?? res.text}. A restricted key needs to write meters, meter events and customers, and to read meter event summaries.`));
    return res.json;
  };

  // The probe's own meter and customers, made on the first run and found by name afterwards.
  let meter;
  for (let after; !meter; ) {
    const page = must(await api('GET', '/v1/billing/meters', { limit: 100, status: 'active', ...(after ? { starting_after: after } : {}) }), 'Listing meters');
    meter = page.data.find((m) => m.event_name === EVENT);
    if (meter || !page.has_more || page.data.length === 0) break;
    after = page.data.at(-1).id;
  }
  meter ??= must(await api('POST', '/v1/billing/meters', { display_name: METRIC_NAME, event_name: EVENT, default_aggregation: { formula: 'sum' } }), 'Creating the probe\'s meter');
  const customers = {};
  for (const channel of STRIPE_CHANNELS) {
    const email = `dedupe-probe-${channel.slice(7)}@example.com`;
    const found = must(await api('GET', '/v1/customers', { email, limit: 1 }), 'Finding the probe\'s customer');
    customers[channel] = (found.data[0] ?? must(await api('POST', '/v1/customers', { email, name: `Kirbege dedupe probe (${channel.slice(7)}): leave in place`, metadata: { kirbege_probe: 'dedupe-window' } }), 'Creating the probe\'s customer')).id;
  }

  const v1 = (channel, identifier, timestamp, value) => api('POST', '/v1/billing/meter_events', { event_name: EVENT, identifier, timestamp, payload: { stripe_customer_id: customers[channel], value } });
  const v2Event = (channel, identifier, timestamp, value) => ({ event_name: EVENT, identifier, timestamp: new Date(timestamp * 1000).toISOString(), payload: { stripe_customer_id: customers[channel], value: String(value) } });
  const v2 = async (channel, identifier, timestamp, value) => {
    const res = await call(`${STRIPE}/v2/billing/meter_events`, { method: 'POST', headers: { ...auth, 'Stripe-Version': STRIPE_V2_VERSION, 'Content-Type': 'application/json' }, body: JSON.stringify(v2Event(channel, identifier, timestamp, value)) });
    assertTest(res.json);
    return res;
  };
  const send = { 'stripe-v1': v1, 'stripe-v2': v2 };

  const sent = [];
  const notes = [];
  // The clock first: it holds the minute this run started. A second run the same day is a repeat and changes nothing.
  const clock = stripeAnswer(await v1('stripe-v1', `kdw-clock-${today}`, stripeTimes.clock(today), minuteOfDay(now) + 1));
  if (clock.answer !== 'accepted' && clock.answer !== 'repeat') notes.push(`stripe: the clock event was not taken (${clock.said ?? clock.answer}); tomorrow's times between sends will be in whole days`);

  const firsts = cells(today);
  const agains = AGES.flatMap((age) => cells(addDays(today, -age)).filter((c) => c.age === age));
  for (const channel of ['stripe-v1', 'stripe-v2']) {
    let fresh = 0;
    for (const c of firsts) {
      const a = stripeAnswer(await send[channel](channel, stripeId(channel, c), stripeTimes.first(c), FIRST));
      if (a.answer === 'accepted') fresh++;
      else if (a.answer !== 'repeat' && !a.answer.startsWith('unclear')) notes.push(`${channel}: today's first send for ${c.age} d (${c.variant}) was not taken: ${a.said ?? a.answer}`);
    }
    for (const c of agains) {
      const a = stripeAnswer(await send[channel](channel, stripeId(channel, c), stripeTimes.again(c, today), AGAIN));
      sent.push({ channel, age: c.age, variant: c.variant, firstSent: c.origin, answer: a.answer === 'accepted' ? 'accepted: forgotten, or never sent' : a.answer === 'repeat' ? 'refused as a repeat: remembered' : a.answer, ...(a.said ? { said: a.said } : {}) });
    }
    log(`${channel}: ${fresh} of ${firsts.length} first sends new today${fresh === 0 ? ' (this day was already run)' : ''}.`);
  }

  // The stream: one request holds today's first sends and the second sends. It answers before it checks.
  let stream = 'not tried';
  const session = await call(`${STRIPE}/v2/billing/meter_event_session`, { method: 'POST', headers: { ...auth, 'Stripe-Version': STRIPE_V2_VERSION } });
  assertTest(session.json);
  if (session.status >= 300 || typeof session.json?.authentication_token !== 'string') {
    stream = `no session: HTTP ${session.status} ${session.json?.error?.message ?? session.text}`.slice(0, 200);
  } else {
    const token = session.json.authentication_token;
    const streamCall = caller(fetch, sleep, [KEY, token]).call;
    const events = [...firsts.map((c) => v2Event('stripe-stream', stripeId('stripe-stream', c), stripeTimes.first(c), FIRST)), ...agains.map((c) => v2Event('stripe-stream', stripeId('stripe-stream', c), stripeTimes.again(c, today), AGAIN))];
    const res = await streamCall(`${STRIPE_STREAM}/v2/billing/meter_event_stream`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Stripe-Version': STRIPE_V2_VERSION, 'Content-Type': 'application/json' }, body: JSON.stringify({ events }) });
    stream = res.status >= 200 && res.status < 300 ? `${events.length} events sent (HTTP ${res.status}); the count shows tomorrow` : `refused: HTTP ${res.status} ${res.json?.error?.message ?? res.text}`.slice(0, 200);
  }
  log(`stripe-stream: ${stream}.`);

  // One identifier through v1 and then v2, and the other way round: are the two ways in one list of identifiers?
  const cross = [];
  for (const [first, second] of [['stripe-v1', 'stripe-v2'], ['stripe-v2', 'stripe-v1']]) {
    const id = `kdw-x-${today}-${first.slice(7)}-first`;
    const at = stripeBase(today) + (first === 'stripe-v1' ? 40 : 41) * 60;
    const a = stripeAnswer(await send[first](first, id, at, FIRST));
    const b = stripeAnswer(await send[second](first, id, at, AGAIN));
    cross.push({ first: first.slice(7), second: second.slice(7), firstAnswer: a.answer, secondAnswer: b.answer, ...(b.said ? { said: b.said } : {}) });
  }

  // What was counted for yesterday's second sends: settled by now.
  const counted = async (channel, at) => {
    const res = must(await api('GET', `/v1/billing/meters/${meter.id}/event_summaries`, { customer: customers[channel], start_time: at, end_time: at + 60 }), 'Reading a meter summary');
    return res.data.reduce((n, row) => n + Number(row.aggregated_value ?? 0), 0);
  };
  const clockNow = await counted('stripe-v1', stripeTimes.clock(yesterday));
  const clocks = new Map();
  const read = [];
  for (const age of AGES) {
    const origin = addDays(yesterday, -age);
    if (!clocks.has(origin)) clocks.set(origin, await counted('stripe-v1', stripeTimes.clock(origin)));
    const between = elapsed(age, clocks.get(origin), clockNow);
    for (const c of cells(origin).filter((x) => x.age === age)) {
      for (const channel of STRIPE_CHANNELS) {
        const first = await counted(channel, stripeTimes.first(c));
        const again = c.variant === 'new' ? await counted(channel, stripeTimes.again(c, yesterday)) : 0;
        read.push({ channel, age, variant: c.variant, firstSent: origin, sentAgain: yesterday, between: between.text, betweenMinutes: between.minutes, counted: c.variant === 'same' ? [first] : [first, again], verdict: verdict(c, { first, again }, c.variant === 'same' ? pastAgeLimit('stripe', c, clockNow) : false) });
      }
    }
  }
  return { sent, read, cross, notes, stream, objects: { meter: meter.id } };
}

// ---- Metronome -----------------------------------------------------------------------------------------------
async function metronome({ now, env, fetch, sleep, log, alias }) {
  const TOKEN = env.METRONOME_API_TOKEN ?? '';
  if (!TOKEN) throw Object.assign(new Error('Set METRONOME_API_TOKEN (a sandbox token).'), { exit: 2 });
  // Metronome's tokens do not say which account they are for. Run by hand, METRONOME_SANDBOX=1 is your statement that
  // this one is a sandbox's. A scheduled run has nobody to state it, and a pipeline file could state it for any
  // token: it must be given something only the sandbox has, the ID of its customer with the alias, which is read
  // back below before anything is sent or made.
  const pinned = env.METRONOME_PROBE_CUSTOMER_ID ?? '';
  if (!pinned && env.REQUIRE_PROBE_KEYS === '1') throw Object.assign(new Error(`Set METRONOME_PROBE_CUSTOMER_ID to the ID of the sandbox's customer with the ingest alias ${alias}: a scheduled run writes only to the account that has that customer.`), { exit: 2 });
  if (!pinned && env.METRONOME_SANDBOX !== '1') throw Object.assign(new Error('Set METRONOME_SANDBOX=1 to state that the token is for a Metronome sandbox (or METRONOME_PROBE_CUSTOMER_ID, to have it checked): this sends events and makes a billable metric.'), { exit: 2 });
  const { call, redact } = caller(fetch, sleep, [TOKEN]);
  const today = dayOf(now);
  const yesterday = addDays(today, -1);
  const api = (method, path, body, query = {}) => {
    const q = new URLSearchParams(query).toString();
    return call(`${METRONOME}${path}${q ? `?${q}` : ''}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  };
  const must = (res, what) => {
    if (res.status >= 300) throw new Error(redact(`${what}: HTTP ${res.status} ${res.json?.message ?? res.text}`));
    return res.json;
  };

  const customer = must(await api('GET', '/v1/customers', undefined, { ingest_alias: alias, limit: '2' }), 'Finding the customer')?.data?.[0]?.id;
  if (!customer) throw new Error(`No Metronome customer with the ingest alias ${alias}: this is not the sandbox the probe expects.`);
  // Nothing is sent or made before this point: one read, of the customer.
  if (pinned && customer !== pinned) throw Object.assign(new Error(`Refusing: in this token's account the customer with the ingest alias ${alias} is not the one METRONOME_PROBE_CUSTOMER_ID names, so it is not the probe's sandbox. Nothing was sent.`), { exit: 2 });
  let metric = env.METRONOME_PROBE_METRIC;
  for (let next; !metric; ) {
    const page = must(await api('GET', '/v1/billable-metrics', undefined, { limit: '100', ...(next ? { next_page: next } : {}) }), 'Listing billable metrics');
    metric = page.data.find((m) => m.name === METRIC_NAME && !m.archived_at)?.id;
    next = page.next_page;
    if (!next) break;
  }
  metric ??= must(await api('POST', '/v1/billable-metrics/create', { name: METRIC_NAME, event_type_filter: { in_values: [EVENT] }, property_filters: [{ name: 'value', exists: true }, { name: 'cell', exists: true }], aggregation_type: 'SUM', aggregation_key: 'value', group_keys: [['cell']] }), 'Creating the probe\'s billable metric').data.id;

  const ev = (id, day, cell, value) => ({ transaction_id: id, customer_id: alias, event_type: EVENT, timestamp: metronomeTime(day), properties: { value, cell } });
  const notes = [];
  const firsts = cells(today);
  const first = await api('POST', '/v1/ingest', [ev(`kdw-clock-${today}`, today, group.clock, minuteOfDay(now) + 1), ...firsts.map((c) => ev(metronomeId(c), today, group.first(c), FIRST))]);
  if (first.status !== 200) notes.push(`metronome: today's first sends were not taken: HTTP ${first.status} ${first.json?.message ?? first.text}`);

  // One request each: Metronome refuses a whole request for one event that is too old.
  const sent = [];
  const agains = AGES.flatMap((age) => cells(addDays(today, -age)).filter((c) => c.age === age));
  for (const c of agains) {
    const res = await api('POST', '/v1/ingest', [ev(metronomeId(c), c.variant === 'same' ? c.origin : today, group.again(c), AGAIN)]);
    const said = `${res.json?.message ?? res.text}`.slice(0, 160);
    sent.push({ channel: 'metronome', age: c.age, variant: c.variant, firstSent: c.origin, ...(res.status === 200 ? { answer: 'accepted (Metronome answers a repeat with 200 too): the count shows tomorrow' } : res.status === 400 && /34 days/.test(said) ? { answer: 'too old', said } : { answer: 'other', said: `HTTP ${res.status} ${said}` }) });
  }
  log(`metronome: ${firsts.length} first sends and ${agains.length} second sends${first.status === 200 ? '' : ' (the first sends were refused)'}.`);

  // Yesterday's second sends, settled: the usage of each group on each day, and the search's own mark.
  // Twenty groups a query: the sandbox refuses more ("Please supply between 1 and 20 group_by.values", 2026-12-20).
  const usage = new Map();
  for (let i = 0; i < METRONOME_GROUPS.length; i += 20) {
    for (let next; ; ) {
      const page = must(await api('POST', '/v1/usage', { starting_on: `${addDays(today, -39)}T00:00:00Z`, ending_before: `${today}T00:00:00Z`, window_size: 'day', customer_ids: [customer], billable_metrics: [{ id: metric, group_by: { key: 'cell', values: METRONOME_GROUPS.slice(i, i + 20) } }] }, next ? { next_page: next } : {}), 'Reading usage');
      for (const row of page.data) for (const [g, n] of Object.entries(row.groups ?? {})) usage.set(`${String(row.start_timestamp).slice(0, 10)} ${g}`, (usage.get(`${String(row.start_timestamp).slice(0, 10)} ${g}`) ?? 0) + Number(n ?? 0));
      next = page.next_page;
      if (!next) break;
    }
  }
  const counted = (day, g) => usage.get(`${addDays(day, -1)} ${g}`) ?? 0;
  const marks = new Map();
  const again = AGES.flatMap((age) => cells(addDays(yesterday, -age)).filter((c) => c.age === age));
  const search = await api('POST', '/v1/events/search', { transactionIds: again.map(metronomeId) });
  const found = Array.isArray(search.json) ? search.json : search.json?.data;
  if (search.status === 200 && Array.isArray(found)) {
    for (const e of found) marks.set(e.transaction_id, [...(marks.get(e.transaction_id) ?? []), e.is_duplicate === true ? 'repeat' : 'counted']);
  } else notes.push(`metronome: the event search gave no answer (HTTP ${search.status}); the counts stand alone`);
  const clockNow = counted(yesterday, group.clock);
  const read = again.map((c) => {
    const between = elapsed(c.age, counted(c.origin, group.clock), clockNow);
    const first = counted(c.origin, group.first(c));
    const second = c.variant === 'new' ? counted(yesterday, group.again(c)) : 0;
    return { channel: 'metronome', age: c.age, variant: c.variant, firstSent: c.origin, sentAgain: yesterday, between: between.text, betweenMinutes: between.minutes, counted: c.variant === 'same' ? [first] : [first, second], searchSays: marks.get(metronomeId(c)) ?? [], verdict: verdict(c, { first, again: second }, c.variant === 'same' ? pastAgeLimit('metronome', c, clockNow) : false) };
  });
  return { sent, read, notes, objects: { metric } };
}

// ---- The run -------------------------------------------------------------------------------------------------
/**
 * What a file of expectations says against what was read: `{ "<channel>": { "remembered": [ages], "forgotten": [ages] } }`.
 * Only a reading that says remembered or forgotten is held against it; a day that was not run proves nothing.
 */
export function unmet(expect, read, sent) {
  const out = [];
  for (const [channel, want] of Object.entries(expect)) {
    for (const [word, ages] of Object.entries(want)) {
      for (const row of read) if (row.channel === channel && ages.includes(row.age) && (row.verdict === 'remembered' || row.verdict === 'forgotten') && row.verdict !== word) out.push(`${channel}, ${row.age} d (${row.variant}), first sent ${row.firstSent}: ${row.verdict}, expected ${word}`);
      for (const row of sent) {
        const says = row.answer.startsWith('refused as a repeat') ? 'remembered' : undefined;
        if (row.channel === channel && ages.includes(row.age) && says !== undefined && says !== word) out.push(`${channel}, ${row.age} d (${row.variant}), sent again today: ${says}, expected ${word}`);
      }
    }
  }
  return out;
}

const pad = (s, n) => String(s).padEnd(n);
function table(rows, columns) {
  const width = columns.map(([title, get]) => Math.max(title.length, ...rows.map((r) => String(get(r)).length)));
  return [columns.map(([title], i) => pad(title, width[i])).join('  '), ...rows.map((r) => columns.map(([, get], i) => pad(get(r), width[i])).join('  '))].join('\n');
}

export async function probe({ now = Date.now(), env = process.env, fetch = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, only, alias = 'mt-acme', expect = {} } = {}) {
  const required = env.REQUIRE_PROBE_KEYS === '1';
  const report = { date: dayOf(now), ages: AGES, sent: [], read: [], cross: [], notes: [], skipped: [], objects: {} };
  const parts = [['stripe', stripe, Boolean(env.STRIPE_SECRET_KEY)], ['metronome', metronome, Boolean(env.METRONOME_API_TOKEN)]].filter(([name]) => !only || only === name);
  let exit = 0;
  for (const [name, run, hasKey] of parts) {
    if (!hasKey) {
      report.skipped.push(name);
      log(`${name}: skipped, no key.`);
      if (required) exit = 2;
      continue;
    }
    try {
      const got = await run({ now, env, fetch, sleep, log, alias });
      report.sent.push(...got.sent); report.read.push(...got.read); report.notes.push(...got.notes);
      if (got.cross) report.cross.push(...got.cross);
      if (got.stream) report.stream = got.stream;
      Object.assign(report.objects, got.objects);
    } catch (e) {
      report.notes.push(`${name}: stopped: ${e instanceof Error ? e.message : e}`);
      exit = Math.max(exit, e?.exit ?? 1);
    }
  }

  if (report.sent.length) log(`\nSent again today, ${report.date}, and what was answered:\n${table(report.sent, [['way in', (r) => r.channel], ['age', (r) => `${r.age} d`], ['timestamp', (r) => r.variant], ['first sent', (r) => r.firstSent], ['answer', (r) => `${r.answer}${r.said ? ` (${r.said})` : ''}`]])}`);
  if (report.cross.length) log(`\nOne identifier through both of Stripe's endpoints, minutes apart:\n${table(report.cross, [['first', (r) => r.first], ['then', (r) => r.second], ['first answer', (r) => r.firstAnswer], ['second answer', (r) => `${r.secondAnswer}${r.said ? ` (${r.said})` : ''}`]])}`);
  if (report.read.length) log(`\nCounted for what was sent again yesterday:\n${table(report.read, [['way in', (r) => r.channel], ['age', (r) => `${r.age} d`], ['timestamp', (r) => r.variant], ['between the sends', (r) => r.between], ['counted', (r) => r.counted.join(' + ')], ['reading', (r) => `${r.verdict}${r.searchSays?.length ? ` (search: ${r.searchSays.join(', ')})` : ''}`]])}`);
  for (const channel of [...STRIPE_CHANNELS, 'metronome']) {
    const rows = report.read.filter((r) => r.channel === channel);
    if (rows.length === 0) continue;
    const ages = (word) => [...new Set(rows.filter((r) => r.verdict === word).map((r) => r.age))].join(', ') || 'none';
    log(`${channel}: remembered at ${ages('remembered')} d; forgotten at ${ages('forgotten')} d; no first send for ${ages('no first send')} d.`);
  }
  for (const note of report.notes) log(`! ${note}`);

  const failed = unmet(expect, report.read, report.sent);
  for (const line of failed) log(`✗ ${line}`);
  const odd = [...report.sent.filter((r) => r.answer === 'other'), ...report.read.filter((r) => r.verdict.startsWith('unclear: ') && r.verdict.includes('counted'))];
  if (odd.length) log(`✗ ${odd.length} answer(s) or count(s) that fit no case: see the tables.`);
  if (failed.length || odd.length || report.notes.some((n) => n.includes('stopped') || n.includes('not taken'))) exit = Math.max(exit, 1);
  report.unmet = failed;
  return { exit, report };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
  const expectFile = arg('expect', join(fileURLToPath(new URL('.', import.meta.url)), 'dedupe-window.expect.json'));
  const expect = existsSync(expectFile) ? JSON.parse(readFileSync(expectFile, 'utf8')) : {};
  const { exit, report } = await probe({ only: arg('only'), alias: arg('alias', 'mt-acme'), expect });
  const out = arg('out', 'reports/dedupe-window');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${report.date}.json`), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\n${exit === 0 ? '✓' : '✗'} ${join(out, `${report.date}.json`)} written.`);
  process.exit(exit);
}
