/**
 * Offline tests for the Stripe test-mode probe. A small in-memory fake of the Stripe endpoints the probe
 * uses stands in for the network; it can be told to behave unlike Kirbege's model so the comparison is
 * shown to catch differences, not just agree.
 */
import { describe, expect, it } from 'vitest';
import { assertTestKey, formEncode, redact, runStripeProbe, StripeClient, StripeSafetyError, type FetchLike } from '../src/index.js';
import { main } from '../../cli/src/cli.js';

const KEY = 'sk_test_51FakeKeyForUnitTestsOnly000000000000000000000000000000';

interface FakeOpts {
  dedupe?: boolean; livemode?: boolean; failSummaries?: boolean; dropNegatives?: boolean;
  /** Identifiers unique within each meter only, unlike the model. */
  identifiersPerMeter?: boolean;
  /** The longest identifier taken (the model: 100). */
  maxIdentifier?: number;
  /** Adjustments are accepted and then change nothing. */
  ignoreCancels?: boolean;
}

function fakeStripe(opts: FakeOpts = {}) {
  const calls: { method: string; path: string; params: URLSearchParams; auth: string }[] = [];
  const customers = new Set<string>();
  const deleted: string[] = [];
  const deactivated: string[] = [];
  const seen = new Set<string>();
  const recorded = new Map<string, number>(); // meter's event name and customer -> sum
  const events = new Map<string, { key: string; value: number }>(); // identifier (as `seen` holds it) -> what it added
  const meters = new Map<string, string>(); // mtr_... -> event name
  let n = 0;
  const now = () => clock.t;
  const clock = { t: 1_800_000_000 };
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const params = new URLSearchParams(init.method === 'GET' ? u.search : init.body ?? '');
    calls.push({ method: init.method, path: u.pathname, params, auth: init.headers.Authorization ?? '' });
    const ok = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });
    const err = (status: number, code: string, message: string) => ({ status, text: async () => JSON.stringify({ error: { code, message, type: 'invalid_request_error' } }) });
    const p = u.pathname;
    if (p === '/v1/billing/meters') { const id = `mtr_${meters.size + 1}`; meters.set(id, params.get('event_name')!); return ok({ id, livemode: opts.livemode ?? false }); }
    if (p === '/v1/customers') { const id = `cus_${++n}`; customers.add(id); return ok({ id, livemode: false }); }
    if (p.startsWith('/v1/customers/') && init.method === 'DELETE') { deleted.push(p.split('/').pop()!); return ok({ deleted: true }); }
    if (p.endsWith('/deactivate')) { deactivated.push(p.split('/')[4]!); return ok({ status: 'inactive' }); }
    if (p === '/v1/billing/meter_events') {
      const ts = Number(params.get('timestamp'));
      if (now() - ts > 35 * 86400) return err(400, 'timestamp_too_far_in_past', 'too old');
      if (ts - now() > 300) return err(400, 'timestamp_in_future', 'too far ahead');
      const raw = params.get('identifier');
      if (raw && raw.length > (opts.maxIdentifier ?? 100)) return err(400, 'parameter_invalid_string', 'identifier is too long');
      const id = raw && (opts.identifiersPerMeter ? `${params.get('event_name')}/${raw}` : raw);
      if (id && opts.dedupe !== false && seen.has(id)) return err(400, 'duplicate_meter_event', 'duplicate');
      if (id) seen.add(id);
      const v = Number(params.get('payload[value]'));
      if (v < 0 && opts.dropNegatives) return ok({ livemode: false }); // accepted, then dropped asynchronously
      const key = `${params.get('event_name')}/${params.get('payload[stripe_customer_id]')}`;
      recorded.set(key, (recorded.get(key) ?? 0) + v);
      if (id) events.set(id, { key, value: v });
      return ok({ livemode: false });
    }
    if (p === '/v1/billing/meter_event_adjustments') {
      if (params.get('type') !== 'cancel') return err(400, 'parameter_invalid', 'type');
      const raw = params.get('cancel[identifier]')!;
      const e = events.get(opts.identifiersPerMeter ? `${params.get('event_name')}/${raw}` : raw);
      if (e && !opts.ignoreCancels) { recorded.set(e.key, recorded.get(e.key)! - e.value); events.delete(raw); }
      return ok({ status: 'pending', livemode: false });
    }
    if (p.endsWith('/event_summaries')) {
      if (opts.failSummaries) return err(500, 'api_error', 'boom');
      const key = `${meters.get(p.split('/')[4]!)}/${params.get('customer')}`;
      return ok({ data: recorded.has(key) ? [{ aggregated_value: recorded.get(key) }] : [] });
    }
    return err(404, 'resource_missing', `no fake for ${p}`);
  };
  const tick = async (ms: number) => { clock.t += ms / 1000; };
  return { fetch, calls, deleted, deactivated, customers, now, tick, clock };
}

describe('key safety', () => {
  it.each([
    ['sk_live_abc123', /LIVE/],
    ['rk_live_abc123', /LIVE/],
    ['pk_test_abc123', /publishable/],
    ['', /No Stripe key/],
    ['sk_test_has space', /Unrecognized/],
  ])('refuses %j before any request', (key, msg) => {
    expect(() => assertTestKey(key)).toThrow(msg);
    expect(() => new StripeClient(key, { fetch: async () => { throw new Error('must not be called'); } })).toThrow(StripeSafetyError);
  });

  it('accepts sk_test_ and rk_test_ keys', () => {
    expect(() => assertTestKey(KEY)).not.toThrow();
    expect(() => assertTestKey('rk_test_abc123')).not.toThrow();
  });

  it('error messages never contain the key', () => {
    expect(redact(`bad key ${KEY} and rk_live_zzz`)).toBe('bad key sk_test_[REDACTED] and rk_live_[REDACTED]');
    // Connect Stripe's refresh token and a webhook signing secret are credentials too.
    expect(redact('refresh rt_' + 'AbCdEf1234567890xyz failed; whsec_' + '0123456789abcdef')).toBe('refresh rt_[REDACTED] failed; whsec_[REDACTED]');
  });

  it('aborts if Stripe ever returns a live-mode object', async () => {
    const f = fakeStripe({ livemode: true });
    await expect(runStripeProbe(new StripeClient(KEY, { fetch: f.fetch }), { now: f.now, sleep: f.tick })).rejects.toThrow(/LIVE-mode/);
  });
});

describe('form encoding', () => {
  it('nests objects the way Stripe expects and skips undefined', () => {
    expect(formEncode({ a: 1, b: { c: 'x y', d: undefined }, e: { f: { g: true } } })).toBe('a=1&b%5Bc%5D=x%20y&e%5Bf%5D%5Bg%5D=true');
  });
});

describe('probe', () => {
  const run = (f: ReturnType<typeof fakeStripe>, extra = {}) =>
    runStripeProbe(new StripeClient(KEY, { fetch: f.fetch }), { now: f.now, sleep: f.tick, timeoutSeconds: 120, minWaitSeconds: 30, pollSeconds: 15, ...extra });

  it('a Stripe that behaves like the model matches on every case, and everything is cleaned up', async () => {
    const f = fakeStripe();
    const r = await run(f);
    expect(r.cases.filter((c) => !c.match).map((c) => c.name)).toEqual([]);
    expect(f.deleted.sort()).toEqual([...f.customers].sort());
    expect(f.deactivated).toEqual(['mtr_1', 'mtr_2']);
    expect(f.calls.every((c) => c.auth === `Bearer ${KEY}`)).toBe(true);
    // Identifiers are prefixed per run, so two runs never collide.
    const ids = f.calls.map((c) => c.params.get('identifier')).filter(Boolean);
    expect(ids.every((id) => id!.startsWith(r.runId))).toBe(true);
  });

  it('catches a provider that does not deduplicate', async () => {
    const r = await run(fakeStripe({ dedupe: false }));
    const bad = r.cases.filter((c) => !c.match).map((c) => c.name);
    expect(bad).toEqual(['duplicate_identifier', 'same_identifier_new_payload', 'cross_customer_identifier', 'cross_meter_identifier']);
    const dup = r.cases.find((c) => c.name === 'duplicate_identifier')!;
    expect(dup.customers[0]).toMatchObject({ predicted: '10', recorded: '20' });
  });

  it('one identifier on two meters: the second meter\'s event is predicted dropped, and a provider that counts it is caught', async () => {
    const same = (await run(fakeStripe())).cases.find((c) => c.name === 'cross_meter_identifier')!;
    expect(same.sends.map((s) => [s.secondMeter ?? false, s.response.slice(0, 8), s.predicted])).toEqual([[false, 'accepted', 'counted'], [true, 'HTTP 400', 'duplicate']]);
    expect(same.customers).toEqual([{ slot: 'a', predicted: '10', recorded: '10', match: true }, { slot: 'a (second meter)', predicted: '0', recorded: '0', match: true }]);
    const perMeter = await run(fakeStripe({ identifiersPerMeter: true }));
    expect(perMeter.cases.filter((c) => !c.match).map((c) => c.name)).toEqual(['cross_meter_identifier']);
    expect(perMeter.cases.find((c) => c.name === 'cross_meter_identifier')!.customers[1]).toMatchObject({ slot: 'a (second meter)', predicted: '0', recorded: '7' });
  });

  it('identifier length: exactly 100 and 101 characters are sent, and a provider with another limit is caught', async () => {
    const f = fakeStripe();
    const r = await run(f);
    const lengths = f.calls.filter((c) => c.path === '/v1/billing/meter_events' && /identifier_10[01]_characters/.test(c.params.get('identifier') ?? '')).map((c) => c.params.get('identifier')!.length);
    expect(lengths).toEqual([100, 101]);
    expect(r.cases.find((c) => c.name === 'identifier_101_characters')!.sends[0]).toMatchObject({ response: expect.stringMatching(/^HTTP 400/), predicted: 'rejected (invalid_id)' });
    const longer = await run(fakeStripe({ maxIdentifier: 255 }));
    expect(longer.cases.filter((c) => !c.match).map((c) => c.name)).toEqual(['identifier_101_characters']);
    const shorter = await run(fakeStripe({ maxIdentifier: 64 }));
    expect(shorter.cases.filter((c) => !c.match).map((c) => c.name)).toEqual(['identifier_100_characters']);
  });

  it('cancelling: one adjustment names the first event, after a wait; a provider that ignores it is caught', async () => {
    const f = fakeStripe();
    const r = await run(f);
    const adjustments = f.calls.filter((c) => c.path === '/v1/billing/meter_event_adjustments');
    expect(adjustments.map((c) => [c.method, c.params.get('type'), c.params.get('cancel[identifier]')])).toEqual([['POST', 'cancel', `${r.runId}_cancel_event_c1`]]);
    const c = r.cases.find((x) => x.name === 'cancel_event')!;
    expect(c.sends.map((s) => s.predicted)).toEqual(['cancelled', 'counted', 'adjustment']);
    expect(Date.parse(c.sends[2]!.sentAt) - Date.parse(c.sends[1]!.sentAt)).toBe(75_000);
    expect(c.customers).toEqual([{ slot: 'a', predicted: '4', recorded: '4', match: true }]);
    const ignored = await run(fakeStripe({ ignoreCancels: true }));
    expect(ignored.cases.filter((x) => !x.match).map((x) => x.name)).toEqual(['cancel_event']);
    expect(ignored.cases.find((x) => x.name === 'cancel_event')!.customers[0]).toMatchObject({ predicted: '4', recorded: '14' });
  });

  it('without a case for it, no second meter is made', async () => {
    const f = fakeStripe();
    const r = await run(f, { cases: [{ name: 'one', question: '?', sends: [{ customer: 'a', value: '1', identifier: 'x' }] }] });
    expect(r.secondMeterId).toBeUndefined();
    expect(f.deactivated).toEqual(['mtr_1']);
  });

  it('catches a provider that drops negative values instead of subtracting them', async () => {
    const r = await run(fakeStripe({ dropNegatives: true }));
    expect(r.cases.filter((c) => !c.match).map((c) => c.name)).toEqual(['negative_value']);
  });

  it('records the synchronous response and the model prediction for every send', async () => {
    const r = await run(fakeStripe());
    const old = r.cases.find((c) => c.name === 'age_35_days_plus_1h')!.sends[0]!;
    expect(old.response).toMatch(/^HTTP 400 timestamp_too_far_in_past/);
    expect(old.predicted).toBe('rejected (too_old)');
    const r2 = await run(fakeStripe({ dropNegatives: true }));
    const neg = r2.cases.find((c) => c.name === 'negative_value')!;
    expect(neg.sends[0]!.response).toBe('accepted'); // 200, yet nothing is recorded: the response is not the evidence
    expect(neg.match).toBe(false);
  });

  it('cleans up even when reading summaries fails', async () => {
    const f = fakeStripe({ failSummaries: true });
    await expect(run(f)).rejects.toThrow(/boom/);
    expect(f.deleted.length).toBe(f.customers.size);
    expect(f.deactivated).toEqual(['mtr_1', 'mtr_2']);
  });

  it('--keep leaves the objects in place', async () => {
    const f = fakeStripe();
    await run(f, { keep: true });
    expect(f.deleted).toEqual([]);
    expect(f.deactivated).toEqual([]);
  });
});

describe('kirbege stripe probe (CLI)', () => {
  const io = (env: Record<string, string | undefined>, f?: ReturnType<typeof fakeStripe>) => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out, err,
      io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), color: false, env, ...(f ? { fetch: f.fetch, probe: { now: f.now, sleep: f.tick } } : {}) },
    };
  };

  it('refuses a live key with exit code 2 and makes no request', async () => {
    const t = io({ STRIPE_SECRET_KEY: 'sk_live_abc' });
    expect(await main(['stripe', 'probe'], t.io)).toBe(2);
    expect(t.err.join('')).toMatch(/Refusing a LIVE Stripe key/);
  });

  it('runs against the fake, exits 0, and never prints the key', async () => {
    const f = fakeStripe();
    const t = io({ STRIPE_SECRET_KEY: KEY }, f);
    expect(await main(['stripe', 'probe', '--timeout', '120', '--min-wait', '30'], t.io)).toBe(0);
    const all = t.out.join('') + t.err.join('');
    expect(all).toContain('All 15 cases match');
    expect(all).not.toContain(KEY.slice(8));
  });

  it('exits 1 when Stripe differs from the model', async () => {
    const f = fakeStripe({ dedupe: false });
    const t = io({ STRIPE_SECRET_KEY: KEY }, f);
    expect(await main(['stripe', 'probe', '--timeout', '60', '--min-wait', '0'], t.io)).toBe(1);
    expect(t.out.join('')).toMatch(/✗ duplicate_identifier[\s\S]*predicted 10, Stripe recorded 20/);
  });
});

describe('the Stripe address (baseUrl, STRIPE_API_URL)', () => {
  const KEY = 'sk_test_51FakeAddressRuleKey0000000000000000000000000000000000';
  const seen: string[] = [];
  const fetch: FetchLike = async (url) => { seen.push(url); return { status: 200, text: async () => '{"object":"list","data":[],"has_more":false,"livemode":false}' }; };

  it('takes https, or plain http to this machine only, before any request', () => {
    for (const bad of ['http://stripe.example.com', 'http://10.0.0.5:12111', 'ftp://localhost', 'not a url']) {
      expect(() => new StripeClient(KEY, { baseUrl: bad, fetch })).toThrow(StripeSafetyError);
    }
    expect(() => new StripeClient(KEY, { baseUrl: 'http://stripe.example.com', fetch })).toThrow(/must use https/);
    expect(seen).toEqual([]);
  });

  it('sends requests to the address given, without a trailing slash', async () => {
    for (const ok of ['https://stripe-proxy.example.com/', 'http://127.0.0.1:12111', 'http://localhost:12111', 'http://[::1]:12111']) {
      await new StripeClient(KEY, { baseUrl: ok, fetch }).request('GET', '/v1/prices');
    }
    expect(seen).toEqual(['https://stripe-proxy.example.com/v1/prices', 'http://127.0.0.1:12111/v1/prices', 'http://localhost:12111/v1/prices', 'http://[::1]:12111/v1/prices']);
  });

  it('the CLI reads STRIPE_API_URL, says so, and refuses a plain-http address elsewhere', async () => {
    const ex = (f: string) => new URL(`../../../examples/revenue-assurance/${f}`, import.meta.url).pathname;
    const args = ['assure', '-c', ex('billing.yml'), '--ledger', ex('ledger.csv'), '--start', '2026-01-01T00:00:00Z', '--end', '2026-02-01T00:00:00Z', '--usage-from', 'stripe', '--meter', 'mtr_1'];
    const run = async (address: string) => {
      let err = '';
      const code = await main(args, { stdout: () => {}, stderr: (s) => { err += s; }, color: false, env: { STRIPE_SECRET_KEY: KEY, STRIPE_API_URL: address }, fetch });
      return { code, err };
    };
    const bad = await run('http://stripe.example.com');
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/must use https/);
    seen.length = 0;
    const local = await run('http://127.0.0.1:12111');
    expect(local.err).toContain('Using Stripe at http://127.0.0.1:12111 (STRIPE_API_URL).');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((u) => u.startsWith('http://127.0.0.1:12111/v1/'))).toBe(true);
  });
});
