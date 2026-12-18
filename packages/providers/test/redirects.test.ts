/**
 * A billing provider's answer never moves a request somewhere else. Each client checks the address and the route
 * before it sends (https, GET or a listed read-only query); a redirect followed by the HTTP layer would carry the key,
 * and for a 307 or 308 the method and the body, to an address and route nobody checked. Every request here goes
 * through a transport that records it: what was asked for is exactly what was sent, once.
 */
import { describe, expect, it } from 'vitest';
import { MetronomeClient } from '@kirbege/metronome';
import { StripeClient, StripeSafetyError } from '@kirbege/stripe';
import { lagoClient, ProviderSafetyError, ReadOnlyClient } from '../src/index.js';

const KEY = 'rk_' + 'live_51LiveRestRedirectForTestsNeverSent0000'; // two parts: not a key to secret scanners
const TOKEN = 'provider-token-that-must-not-leak-0123456789';

/** A provider that answers every request with `status` and a Location on another host; every request is kept. */
function redirecting(status: number, location = 'https://billing.evil.example/v1/refunds') {
  const sent: { url: string; method: string; redirect?: string; body?: string; authorization?: string }[] = [];
  const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect?: string }) => {
    sent.push({ url, method: init.method, ...(init.redirect ? { redirect: init.redirect } : {}), ...(init.body ? { body: init.body } : {}), ...(init.headers.Authorization ? { authorization: init.headers.Authorization } : {}) });
    return { status, headers: { get: (h: string) => (h.toLowerCase() === 'location' ? location : null) }, text: async () => `<html>Moved to ${location}</html>` };
  };
  return { fetch, sent };
}
const noWait = { sleep: async () => undefined };

describe('redirects from a billing provider are refused, not followed', () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`Stripe, live read: HTTP ${status}`, async () => {
      const t = redirecting(status);
      const stripe = new StripeClient(KEY, { allowLiveRead: true, fetch: t.fetch, retry: noWait });
      const err = await stripe.request('GET', '/v1/invoices', { limit: 1 }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StripeSafetyError);
      expect(String((err as Error).message)).toContain(`redirect (HTTP ${status})`);
      expect(String((err as Error).message)).not.toContain(KEY);
      // One request, to Stripe, asking the transport not to follow; nothing went to the address the answer named.
      expect(t.sent).toEqual([{ url: 'https://api.stripe.com/v1/invoices?limit=1', method: 'GET', redirect: 'manual', authorization: `Bearer ${KEY}` }]);
    });

    it(`a provider read, and a Metronome read-only query: HTTP ${status}`, async () => {
      const t = redirecting(status);
      const lago = lagoClient(TOKEN, { allowLiveRead: true, fetch: t.fetch, retry: noWait });
      const err = await lago.get('/api/v1/customers', { page: 1 }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderSafetyError);
      expect(String((err as Error).message)).not.toContain(TOKEN);
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]).toMatchObject({ method: 'GET', redirect: 'manual' });
      expect(new URL(t.sent[0]!.url).host).not.toBe('billing.evil.example');

      // The query's route is on the list; the redirect names one that is not. The body and the token stay here.
      const m = redirecting(status, 'https://api.metronome.com/v1/customers/archive');
      const metronome = new MetronomeClient(TOKEN, { allowLiveRead: true, fetch: m.fetch, retry: noWait });
      const refused = await metronome.postQuery('/v1/usage', { starting_on: '2026-01-01T00:00:00Z' }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(ProviderSafetyError);
      expect(String((refused as Error).message)).toContain('does not follow redirects');
      expect(m.sent.map((s) => `${s.method} ${new URL(s.url).pathname}`)).toEqual(['POST /v1/usage']);
      expect(m.sent[0]!.redirect).toBe('manual');
    });
  }

  it('a test-mode Stripe write is not carried elsewhere either, and is still sent once', async () => {
    const t = redirecting(307);
    const stripe = new StripeClient('sk_test_51FakeRedirectTestKey000000000000', { fetch: t.fetch, retry: noWait });
    await expect(stripe.request('POST', '/v1/billing/meter_events', { event_name: 'x' })).rejects.toBeInstanceOf(StripeSafetyError);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ method: 'POST', redirect: 'manual' });
  });
});

describe('every request a read-only client sends is one it was built to send', () => {
  it('GET to the checked address with the key; POST only to a listed route; no other method exists', async () => {
    const sent: { url: string; method: string }[] = [];
    const fetch = async (url: string, init: { method: string }) => { sent.push({ url, method: init.method }); return { status: 200, text: async () => '{"data":[]}' }; };
    const c = new ReadOnlyClient('Example', TOKEN, 'EXAMPLE_API_KEY', 'https://api.example.test', { allowLiveRead: true, fetch, readOnlyPosts: new Set(['/v1/usage/query']) });
    await c.get('/v1/invoices', { status: 'finalized' });
    await c.postQuery('/v1/usage/query', { from: 'a' });
    for (const route of ['/v1/invoices', '/v1/usage/query/../invoices', '/v1/usage/query/', '/v1/usage/Query', '/v1/usage/query%2F..%2Finvoices/void', '//evil.example/v1/usage/query', '/v1/usage/query#x']) {
      await expect(c.postQuery(route, {}), route).rejects.toBeInstanceOf(ProviderSafetyError);
    }
    for (const path of ['/v1/../admin', '/v1/%2e%2e/admin', 'v1/invoices', '/v1//invoices', '/v1/invoices\\x', '/v1/in voices']) {
      await expect(c.get(path), path).rejects.toBeInstanceOf(ProviderSafetyError);
    }
    expect(sent).toEqual([{ url: 'https://api.example.test/v1/invoices?status=finalized', method: 'GET' }, { url: 'https://api.example.test/v1/usage/query', method: 'POST' }]);
    // The object offers no way to send anything else.
    const methods = Object.getOwnPropertyNames(ReadOnlyClient.prototype).filter((n) => n !== 'constructor').sort();
    expect(methods).toEqual(['get', 'postQuery', 'redact']);
    // Never over plain http to another machine, and never without consent.
    expect(() => new ReadOnlyClient('Example', TOKEN, 'EXAMPLE_API_KEY', 'http://api.example.test', { allowLiveRead: true, fetch })).toThrow(ProviderSafetyError);
    expect(() => new ReadOnlyClient('Example', TOKEN, 'EXAMPLE_API_KEY', 'https://api.example.test', { fetch })).toThrow(/explicit consent/);
  });
});
