/**
 * scripts/verify/dedupe-window.mjs measures how long Stripe and Metronome remember an identifier. It runs once a day
 * for five weeks and keeps nothing between runs, so a mistake in how it names, places or reads its events would cost
 * weeks before anyone saw it. Here it runs for 45 made-up days against stand-ins whose memory has a known length,
 * and has to read that length back: with a day that was not run, a day run twice, a key that must not be printed,
 * and a live-mode object that must stop it.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

type Row = { channel: string; age: number; variant: string; firstSent: string; verdict: string; between: string; betweenMinutes: number | null; counted: number[]; searchSays?: string[] };
type Sent = { channel: string; age: number; variant: string; firstSent: string; answer: string };
type Report = { date: string; sent: Sent[]; read: Row[]; cross: { first: string; second: string; firstAnswer: string; secondAnswer: string }[]; notes: string[]; skipped: string[]; stream?: string; unmet: string[] };
type Probe = (o: Record<string, unknown>) => Promise<{ exit: number; report: Report }>;
const script = (await import(pathToFileURL(join(__dirname, '../../../scripts/verify/dedupe-window.mjs')).href)) as {
  probe: Probe; AGES: number[]; unmet: (e: unknown, read: Row[], sent: Sent[]) => string[]; verdict: (c: unknown, n: { first: number; again: number }, old: boolean | null) => string;
};

const KEY = 'sk_test_51FakeProbeCanary0000000000';
const TOKEN = 'metronome-canary-token-0000';
const DAY = 86_400_000;
const MIN = 60_000;
const START = Date.parse('2027-01-10T00:00:00Z');

/** Stripe and Metronome as far as the probe uses them, each forgetting an identifier after a set time. */
function standIns(o: { stripeMemoryMs: number; metronomeMemoryMs: number; streamCounts?: boolean; live?: boolean }) {
  let now = 0;
  const seen: string[] = [];
  const stripe = { meters: [] as { id: string; event_name: string }[], customers: [] as { id: string; email: string }[], ids: new Map<string, number>(), events: [] as { customer: string; at: number; value: number }[] };
  const metronome = { metrics: [] as { id: string; name: string }[], ids: new Map<string, number>(), events: [] as { transaction_id: string; day: string; cell: string; value: number; is_duplicate: boolean }[] };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  function stripeEvent(identifier: string, customer: string, at: number, value: number): Response | null {
    if (now - at * 1000 > 35 * DAY) return json(400, { error: { code: 'timestamp_too_far_in_past', message: 'The timestamp must be within the past 35 calendar days.' } });
    const last = stripe.ids.get(identifier);
    if (last !== undefined && now - last < o.stripeMemoryMs) return json(400, { error: { code: 'duplicate_meter_event', message: `An event already exists with identifier ${identifier}.` } });
    stripe.ids.set(identifier, now);
    stripe.events.push({ customer, at, value });
    return null;
  }

  const fetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const auth = new Headers(init.headers).get('authorization') ?? '';
    seen.push(`${method} ${url.host}${url.pathname}`);
    expect(init.redirect).toBe('error');
    if (url.host === 'api.stripe.com') {
      expect(auth).toBe(`Bearer ${KEY}`);
      const form = new URLSearchParams(typeof init.body === 'string' ? init.body : String(init.body ?? ''));
      if (url.pathname === '/v1/billing/meters' && method === 'GET') return json(200, { data: stripe.meters.map((m) => ({ ...m, livemode: o.live === true })), has_more: false });
      if (url.pathname === '/v1/billing/meters' && method === 'POST') { const m = { id: `mtr_${stripe.meters.length + 1}`, event_name: form.get('event_name')! }; stripe.meters.push(m); return json(200, { ...m, livemode: o.live === true }); }
      if (url.pathname === '/v1/customers' && method === 'GET') return json(200, { data: stripe.customers.filter((c) => c.email === url.searchParams.get('email')) });
      if (url.pathname === '/v1/customers' && method === 'POST') { const c = { id: `cus_${stripe.customers.length + 1}`, email: form.get('email')! }; stripe.customers.push(c); return json(200, c); }
      if (url.pathname === '/v1/billing/meter_events') return stripeEvent(form.get('identifier')!, form.get('payload[stripe_customer_id]')!, Number(form.get('timestamp')), Number(form.get('payload[value]'))) ?? json(200, { object: 'billing.meter_event', livemode: false });
      if (url.pathname === '/v2/billing/meter_events') { const e = JSON.parse(String(init.body)); return stripeEvent(e.identifier, e.payload.stripe_customer_id, Date.parse(e.timestamp) / 1000, Number(e.payload.value)) ?? json(200, { object: 'v2.billing.meter_event', livemode: false }); }
      if (url.pathname === '/v2/billing/meter_event_session') return json(200, { authentication_token: 'session-token-canary', livemode: false });
      const summary = /^\/v1\/billing\/meters\/(\w+)\/event_summaries$/.exec(url.pathname);
      if (summary) {
        const [from, to, customer] = [Number(url.searchParams.get('start_time')), Number(url.searchParams.get('end_time')), url.searchParams.get('customer')];
        expect(from % 60).toBe(0);
        const rows = stripe.events.filter((e) => e.customer === customer && e.at >= from && e.at < to);
        return json(200, { data: rows.length ? [{ aggregated_value: rows.reduce((n, e) => n + e.value, 0), livemode: false }] : [] });
      }
    }
    if (url.host === 'meter-events.stripe.com' && url.pathname === '/v2/billing/meter_event_stream') {
      expect(auth).toBe('Bearer session-token-canary');
      // Answers before it checks: a repeat or a too-old event is dropped without a word.
      if (o.streamCounts !== false) for (const e of JSON.parse(String(init.body)).events) stripeEvent(e.identifier, e.payload.stripe_customer_id, Date.parse(e.timestamp) / 1000, Number(e.payload.value));
      return json(200, {});
    }
    if (url.host === 'api.metronome.com') {
      expect(auth).toBe(`Bearer ${TOKEN}`);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      if (url.pathname === '/v1/customers') return json(200, { data: url.searchParams.get('ingest_alias') === 'mt-acme' ? [{ id: 'cust-1' }] : [] });
      if (url.pathname === '/v1/billable-metrics') return json(200, { data: metronome.metrics, next_page: null });
      if (url.pathname === '/v1/billable-metrics/create') { const m = { id: `metric-${metronome.metrics.length + 1}`, name: body.name }; metronome.metrics.push(m); return json(200, { data: { id: m.id } }); }
      if (url.pathname === '/v1/ingest') {
        for (const e of body) if (now - Date.parse(e.timestamp) > 34 * DAY) return json(400, { message: `Timestamp ${e.timestamp} is more than 34 days in the past` });
        for (const e of body) {
          const last = metronome.ids.get(e.transaction_id);
          const repeat = last !== undefined && now - last < o.metronomeMemoryMs;
          if (!repeat) metronome.ids.set(e.transaction_id, now);
          metronome.events.push({ transaction_id: e.transaction_id, day: e.timestamp.slice(0, 10), cell: e.properties.cell, value: e.properties.value, is_duplicate: repeat });
        }
        return new Response('', { status: 200 });
      }
      if (url.pathname === '/v1/usage') {
        expect(body.window_size).toBe('day');
        // Measured in the sandbox, 2026-12-20; the documentation page says 200.
        if (body.billable_metrics[0].group_by.values.length > 20) return json(400, { message: 'Bad user input: Please supply between 1 and 20 group_by.values' });
        const days = new Map<string, Record<string, number>>();
        for (const e of metronome.events) if (!e.is_duplicate && body.billable_metrics[0].group_by.values.includes(e.cell) && e.day >= body.starting_on.slice(0, 10) && e.day < body.ending_before.slice(0, 10)) (days.get(e.day) ?? days.set(e.day, {}).get(e.day)!)[e.cell] = (days.get(e.day)?.[e.cell] ?? 0) + e.value;
        return json(200, { data: [...days].map(([day, groups]) => ({ customer_id: 'cust-1', billable_metric_id: body.billable_metrics[0].id, start_timestamp: `${day}T00:00:00+00:00`, groups })), next_page: null });
      }
      if (url.pathname === '/v1/events/search') return json(200, metronome.events.filter((e) => body.transactionIds.includes(e.transaction_id)).map((e) => ({ transaction_id: e.transaction_id, is_duplicate: e.is_duplicate })));
    }
    return json(404, { error: { message: `the stand-in has no ${method} ${url.host}${url.pathname}` } });
  };
  return { fetch, seen, stripe, metronome, at: (ms: number) => { now = ms; } };
}

/** The probe run once on each of these days; the minute of the day differs from day to day, as a queued job's does. */
async function runDays(world: ReturnType<typeof standIns>, days: number[], extra: Record<string, unknown> = {}) {
  const lines: string[] = [];
  let last!: { exit: number; report: Report };
  for (const d of days) {
    const now = START + d * DAY + (6 * 60 + 30 + ((d * 7) % 11)) * MIN;
    world.at(now);
    last = await script.probe({ now, env: { STRIPE_SECRET_KEY: KEY, METRONOME_API_TOKEN: TOKEN, METRONOME_SANDBOX: '1' }, fetch: world.fetch, sleep: async () => {}, log: (s: string) => lines.push(s), ...extra });
  }
  return { ...last, lines };
}
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const said = (rows: Row[], channel: string, variant: string) => Object.fromEntries(rows.filter((r) => r.channel === channel && r.variant === variant).map((r) => [r.age, r.verdict]));

describe('the dedupe-window probe, against stand-ins with a known memory', () => {
  it('reads back a memory of 36 hours at Stripe and 34 days at Metronome', async () => {
    const world = standIns({ stripeMemoryMs: 36 * 3600_000, metronomeMemoryMs: 34 * DAY });
    const { exit, report, lines } = await runDays(world, range(45));
    expect(exit).toBe(0);
    expect(report.notes).toEqual([]);
    const old = 'not measured: the timestamp was older than the provider takes';
    for (const channel of ['stripe-v1', 'stripe-v2', 'stripe-stream']) {
      expect(said(report.read, channel, 'new'), channel).toEqual({ 1: 'remembered', 2: 'forgotten', 3: 'forgotten', 7: 'forgotten', 30: 'forgotten', 34: 'forgotten', 35: 'forgotten', 36: 'forgotten' });
      // A retry carries the timestamp it had: past 35 days Stripe refuses it for its age, which says nothing of the identifier.
      expect(said(report.read, channel, 'same'), channel).toEqual({ 1: 'remembered', 2: 'forgotten', 3: 'forgotten', 7: 'forgotten', 30: 'forgotten', 34: 'forgotten', 35: old, 36: old });
    }
    // Metronome's memory is exactly 34 days here, and the two runs are 34 days and a few minutes apart, either way.
    const at34 = report.read.find((r) => r.channel === 'metronome' && r.age === 34 && r.variant === 'new')!;
    expect(at34.betweenMinutes).not.toBeNull();
    expect(at34.verdict).toBe(at34.betweenMinutes! >= 34 * 1440 ? 'forgotten' : 'remembered');
    expect({ ...said(report.read, 'metronome', 'new'), 34: 'x' }).toEqual({ 1: 'remembered', 2: 'remembered', 3: 'remembered', 7: 'remembered', 30: 'remembered', 34: 'x', 35: 'forgotten', 36: 'forgotten' });
    expect(said(report.read, 'metronome', 'same')).toEqual({ 1: 'remembered', 2: 'remembered', 3: 'remembered', 7: 'remembered', 30: 'remembered', 34: old, 35: old, 36: old });
    // The search's own mark agrees with the count.
    for (const r of report.read.filter((x) => x.channel === 'metronome' && x.variant === 'new')) expect(r.searchSays, `${r.age}`).toEqual(r.verdict === 'remembered' ? ['counted', 'repeat'] : ['counted', 'counted']);

    // The time between the two sends is the real one, to the minute, from the clock events.
    const day = (d: number) => 6 * 60 + 30 + ((d * 7) % 11);
    const seven = report.read.find((r) => r.channel === 'stripe-v1' && r.age === 7 && r.variant === 'new')!;
    expect(seven.betweenMinutes).toBe(7 * 1440 + day(43) - day(36));
    expect(seven.firstSent).toBe('2027-02-15');

    // What Stripe answered today says the same of the two endpoints that answer at once.
    for (const s of report.sent.filter((x) => x.channel !== 'metronome')) {
      const expected = s.age === 1 ? 'refused as a repeat: remembered' : s.variant === 'same' && s.age >= 35 ? 'too old' : 'accepted: forgotten, or never sent';
      expect(s.answer, `${s.channel} ${s.age} ${s.variant}`).toBe(expected);
    }
    expect(report.cross.map((c) => c.secondAnswer)).toEqual(['repeat', 'repeat']);
    expect(lines.join('\n')).toContain('stripe-v1: remembered at 1 d; forgotten at 2, 3, 7, 30, 34, 35, 36 d; no first send for none d.');

    // One meter, three customers and one metric were made, on the first day only.
    expect(world.stripe.meters).toHaveLength(1);
    expect(world.stripe.customers).toHaveLength(3);
    expect(world.metronome.metrics).toHaveLength(1);
    expect(world.seen.filter((s) => s === 'POST api.stripe.com/v1/billing/meters')).toHaveLength(1);
    // Nothing but the probe's own routes was called, and no key is in anything it said.
    expect([...new Set(world.seen.map((s) => s.replace(/mtr_\d+/, ':id')))].sort()).toEqual([
      'GET api.metronome.com/v1/billable-metrics', 'GET api.metronome.com/v1/customers', 'GET api.stripe.com/v1/billing/meters', 'GET api.stripe.com/v1/billing/meters/:id/event_summaries', 'GET api.stripe.com/v1/customers',
      'POST api.metronome.com/v1/billable-metrics/create', 'POST api.metronome.com/v1/events/search', 'POST api.metronome.com/v1/ingest', 'POST api.metronome.com/v1/usage',
      'POST api.stripe.com/v1/billing/meter_events', 'POST api.stripe.com/v1/billing/meters', 'POST api.stripe.com/v1/customers', 'POST api.stripe.com/v2/billing/meter_event_session', 'POST api.stripe.com/v2/billing/meter_events',
      'POST meter-events.stripe.com/v2/billing/meter_event_stream',
    ]);
    const everything = `${lines.join('\n')}\n${JSON.stringify(report)}`;
    for (const secret of [KEY, TOKEN, 'session-token-canary']) expect(everything).not.toContain(secret);
  });

  it('a memory of 20 hours reads as forgotten after one day, and one of 40 days as remembered at every age', async () => {
    const short = await runDays(standIns({ stripeMemoryMs: 20 * 3600_000, metronomeMemoryMs: 20 * 3600_000 }), range(40));
    for (const channel of ['stripe-v1', 'stripe-v2', 'stripe-stream', 'metronome']) expect(new Set(Object.values(said(short.report.read, channel, 'new'))), channel).toEqual(new Set(['forgotten']));
    const long = await runDays(standIns({ stripeMemoryMs: 40 * DAY, metronomeMemoryMs: 40 * DAY }), range(40));
    for (const channel of ['stripe-v1', 'stripe-v2', 'stripe-stream', 'metronome']) expect(new Set(Object.values(said(long.report.read, channel, 'new'))), channel).toEqual(new Set(['remembered']));
  });

  it('a day that was not run is read as no first send, never as forgotten', async () => {
    // Day 30 is skipped. On day 38 the reading is of day 37's second sends: the 7-day one first went out on day 30.
    const world = standIns({ stripeMemoryMs: 36 * 3600_000, metronomeMemoryMs: 34 * DAY });
    const { report, exit } = await runDays(world, range(39).filter((d) => d !== 30));
    for (const channel of ['stripe-v1', 'stripe-v2', 'stripe-stream', 'metronome']) {
      expect(said(report.read, channel, 'new')[7], channel).toBe('no first send');
      expect(said(report.read, channel, 'same')[7], channel).toBe('no first send');
      expect(said(report.read, channel, 'new')[3], channel).toBe(channel === 'metronome' ? 'remembered' : 'forgotten');
    }
    expect(report.read.find((r) => r.age === 7)!.between).toBe('about 7 d (a run\'s clock is missing)');
    expect(exit).toBe(0);
    // And before any earlier day exists, the first run reads nothing as forgotten either.
    const first = await runDays(standIns({ stripeMemoryMs: 36 * 3600_000, metronomeMemoryMs: 34 * DAY }), [0]);
    expect(new Set(first.report.read.map((r) => r.verdict))).toEqual(new Set(['no first send']));
    expect(first.exit).toBe(0);
  });

  it('a day run twice changes no reading', async () => {
    const days = range(45);
    const once = await runDays(standIns({ stripeMemoryMs: 36 * 3600_000, metronomeMemoryMs: 34 * DAY }), days);
    const twice = await runDays(standIns({ stripeMemoryMs: 36 * 3600_000, metronomeMemoryMs: 34 * DAY }), days.flatMap((d) => (d % 5 === 0 ? [d, d] : [d])));
    const plain = (rows: Row[]) => rows.map((r) => ({ ...r, searchSays: undefined }));
    expect(plain(twice.report.read)).toEqual(plain(once.report.read));
    expect(twice.exit).toBe(0);
    expect(twice.lines.join('\n')).toContain('(this day was already run)');
  });

  it('a stream that counts nothing in test mode shows as no first send, and the other ways in are unchanged', async () => {
    const { report } = await runDays(standIns({ stripeMemoryMs: 36 * 3600_000, metronomeMemoryMs: 34 * DAY, streamCounts: false }), range(10));
    expect(new Set(report.read.filter((r) => r.channel === 'stripe-stream').map((r) => r.verdict))).toEqual(new Set(['no first send']));
    expect(said(report.read, 'stripe-v1', 'new')[1]).toBe('remembered');
  });

  it('expectations: a reading that differs fails the run, and a day that was not run proves nothing', async () => {
    const world = standIns({ stripeMemoryMs: 36 * 3600_000, metronomeMemoryMs: 34 * DAY });
    const expectTrue = { 'stripe-v1': { remembered: [1], forgotten: [2, 3, 7, 30] }, metronome: { remembered: [1, 2, 3, 7, 30], forgotten: [35, 36] } };
    expect((await runDays(world, range(45), { expect: expectTrue })).exit).toBe(0);
    const wrong = await runDays(world, [45], { expect: { 'stripe-v1': { remembered: [1, 2] }, metronome: { forgotten: [30] } } });
    expect(wrong.exit).toBe(1);
    expect(wrong.report.unmet).toContain('stripe-v1, 2 d (new), first sent 2027-02-21: forgotten, expected remembered');
    expect(wrong.report.unmet).toContain('metronome, 30 d (same), first sent 2027-01-24: remembered, expected forgotten');
    expect(wrong.report.unmet.some((l) => l.includes('sent again today'))).toBe(false);
    // What was answered today counts too, where the answer is the provider's own refusal.
    expect(script.unmet({ 'stripe-v2': { forgotten: [1] } }, [], [{ channel: 'stripe-v2', age: 1, variant: 'new', firstSent: 'x', answer: 'refused as a repeat: remembered' }])).toHaveLength(1);
    expect(script.unmet({ 'stripe-v2': { remembered: [2] } }, [{ channel: 'stripe-v2', age: 2, variant: 'new', firstSent: 'x', verdict: 'no first send', between: '', betweenMinutes: null, counted: [0, 10] }], [])).toEqual([]);
  });

  it('stops on a live-mode object, refuses a live key, and fails on a missing key only when the job requires it', async () => {
    const live = await runDays(standIns({ stripeMemoryMs: DAY, metronomeMemoryMs: DAY, live: true }), [0]);
    expect(live.exit).toBe(1);
    expect(live.report.notes.join(' ')).toContain('live-mode object');
    expect(live.report.sent.filter((s) => s.channel !== 'metronome')).toEqual([]);

    const world = standIns({ stripeMemoryMs: DAY, metronomeMemoryMs: DAY });
    world.at(START);
    const args = { now: START, fetch: world.fetch, sleep: async () => {}, log: () => {} };
    const refused = await script.probe({ ...args, env: { STRIPE_SECRET_KEY: 'sk_live_canary' } });
    expect(refused.exit).toBe(2);
    expect(refused.report.notes.join(' ')).toContain('must be a test-mode key');
    const unstated = await script.probe({ ...args, env: { METRONOME_API_TOKEN: TOKEN } });
    expect(unstated.exit).toBe(2);
    expect(unstated.report.notes.join(' ')).toContain('METRONOME_SANDBOX=1');
    expect(world.seen).toEqual([]);

    // Metronome's token does not say which account it is for. A scheduled run must be told the sandbox's customer,
    // and an account where the alias is another customer gets nothing: only the read that found it out.
    // The statement alone does not do for a scheduled run: a pipeline file could make it for any token.
    const untold = await script.probe({ ...args, only: 'metronome', env: { METRONOME_API_TOKEN: TOKEN, METRONOME_SANDBOX: '1', REQUIRE_PROBE_KEYS: '1' } });
    expect(untold.exit).toBe(2);
    expect(untold.report.notes.join(' ')).toContain('Set METRONOME_PROBE_CUSTOMER_ID');
    expect(world.seen).toEqual([]);
    const elsewhere = await script.probe({ ...args, only: 'metronome', env: { METRONOME_API_TOKEN: TOKEN, METRONOME_SANDBOX: '1', METRONOME_PROBE_CUSTOMER_ID: 'cust-of-the-sandbox' } });
    expect(elsewhere.exit).toBe(2);
    expect(elsewhere.report.notes.join(' ')).toContain('it is not the probe\'s sandbox');
    expect(world.seen).toEqual(['GET api.metronome.com/v1/customers']);
    // Told the customer, the run needs no statement beside it.
    const told = await script.probe({ ...args, only: 'metronome', env: { METRONOME_API_TOKEN: TOKEN, REQUIRE_PROBE_KEYS: '1', METRONOME_PROBE_CUSTOMER_ID: 'cust-1' } });
    expect(told.exit).toBe(0);
    expect(world.seen.some((s) => s.startsWith('POST api.metronome.com/v1/ingest'))).toBe(true);

    expect((await script.probe({ ...args, env: {} })).exit).toBe(0);
    const required = await script.probe({ ...args, env: { REQUIRE_PROBE_KEYS: '1' } });
    expect(required.exit).toBe(2);
    expect(required.report.skipped).toEqual(['stripe', 'metronome']);
  });

  it('the readings of the counts, one by one', () => {
    const same = { variant: 'same', age: 7, slot: 6, k: 3, origin: 'x' };
    const fresh = { ...same, variant: 'new' };
    expect(script.verdict(same, { first: 1, again: 0 }, false)).toBe('remembered');
    expect(script.verdict(same, { first: 11, again: 0 }, false)).toBe('forgotten');
    expect(script.verdict(same, { first: 10, again: 0 }, false)).toBe('no first send');
    expect(script.verdict(same, { first: 0, again: 0 }, false)).toBe('no first send');
    expect(script.verdict(same, { first: 1, again: 0 }, null)).toBe('unclear: at the age limit');
    expect(script.verdict(same, { first: 21, again: 0 }, false)).toBe('unclear: 21 counted');
    expect(script.verdict(fresh, { first: 1, again: 0 }, false)).toBe('remembered');
    expect(script.verdict(fresh, { first: 1, again: 10 }, false)).toBe('forgotten');
    expect(script.verdict(fresh, { first: 0, again: 10 }, false)).toBe('no first send');
    expect(script.verdict(fresh, { first: 2, again: 10 }, false)).toBe('unclear: 2 and 10 counted');
  });
});
