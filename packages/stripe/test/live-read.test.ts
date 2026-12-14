import { describe, expect, it } from 'vitest';
import { StripeClient, StripeSafetyError, type FetchLike } from '../src/index.js';

// Built from two parts so secret scanners (GitHub push protection) do not take this fake for a live key.
const LIVE_RK = 'rk_' + 'live_51LiveRestrictedKeyForTests000000000000';
const recorder = () => {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push(`${init.method} ${new URL(url).pathname}`);
    return { status: 200, text: async () => JSON.stringify({ id: 'in_1', object: 'invoice', livemode: true }) };
  };
  return { calls, fetch };
};

describe('live data: read-only, restricted key, explicit consent', () => {
  it('refuses a restricted live key without --allow-live-read', () => {
    expect(() => new StripeClient(LIVE_RK)).toThrow(/needs explicit consent: pass --allow-live-read/);
  });

  it('always refuses a live secret key, and says to use a restricted one', () => {
    expect(() => new StripeClient('sk_live_abc123')).toThrow(StripeSafetyError);
    expect(() => new StripeClient('sk_live_abc123', { allowLiveRead: true })).toThrow(/Create a restricted key \(rk_live_\.\.\.\) with Read access/);
  });

  it('reads live objects with GET', async () => {
    const { calls, fetch } = recorder();
    const client = new StripeClient(LIVE_RK, { fetch, allowLiveRead: true });
    expect(client.mode).toBe('live-read');
    await expect(client.request('GET', '/v1/invoices/in_1')).resolves.toMatchObject({ livemode: true });
    expect(calls).toEqual(['GET /v1/invoices/in_1']);
  });

  it('refuses every other method before anything is sent', async () => {
    const { calls, fetch } = recorder();
    const client = new StripeClient(LIVE_RK, { fetch, allowLiveRead: true });
    await expect(client.request('POST', '/v1/billing/meter_events', { event_name: 'x' })).rejects.toThrow(/Refusing POST .* only reads live data/);
    await expect(client.request('DELETE', '/v1/customers/cus_1')).rejects.toThrow(StripeSafetyError);
    expect(calls).toEqual([]);
  });

  it('a test key still aborts when Stripe returns a live object', async () => {
    const { fetch } = recorder();
    const client = new StripeClient('sk_test_abc123', { fetch, allowLiveRead: true });
    expect(client.mode).toBe('test');
    await expect(client.request('GET', '/v1/invoices/in_1')).rejects.toThrow(/LIVE-mode object/);
  });

  it('never puts the key in an error', async () => {
    const fetch: FetchLike = async () => { throw new Error(`connect failed for ${LIVE_RK}`); };
    const client = new StripeClient(LIVE_RK, { fetch, allowLiveRead: true });
    const err = await client.request('GET', '/v1/invoices').catch((e: Error) => e);
    expect((err as Error).message).not.toContain(LIVE_RK);
    expect((err as Error).message).toContain('rk_live_[REDACTED]');
  });
});
