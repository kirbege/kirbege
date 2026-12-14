import { describe, expect, it } from 'vitest';
import { exchangeStripeOAuth, StripeClient, StripeOAuthError, stripeAuthorizeUrl, StripeSafetyError, type FetchLike } from '../src/index.js';

const APP = 'rk_test_51AppKeyForOAuthExchange00000000';
const respond = (status: number, body: string): FetchLike => async () => ({ status, text: async () => body });

describe('Stripe Apps OAuth', () => {
  it('builds the authorize link with client id, redirect and state', () => {
    const u = new URL(stripeAuthorizeUrl({ clientId: 'ca_1', redirectUri: 'https://hub.example/stripe/connected', state: 's t' }));
    expect(u.origin + u.pathname).toBe('https://marketplace.stripe.com/oauth/v2/authorize');
    expect(Object.fromEntries(u.searchParams)).toEqual({ client_id: 'ca_1', redirect_uri: 'https://hub.example/stripe/connected', state: 's t' });
  });

  it('exchanges a code with the app key and reads the token response', async () => {
    let seen: { url: string; auth?: string; body?: string } | undefined;
    const fetch: FetchLike = async (url, init) => {
      seen = { url, auth: init.headers.Authorization, ...(init.body ? { body: init.body } : {}) };
      return { status: 200, text: async () => JSON.stringify({ access_token: 'a', refresh_token: 'r', livemode: false, stripe_user_id: 'acct_1', scope: 'x' }) };
    };
    expect(await exchangeStripeOAuth(fetch, APP, { code: 'ac_1&x' })).toEqual({ accessToken: 'a', refreshToken: 'r', livemode: false, account: 'acct_1', scope: 'x' });
    expect(seen).toEqual({ url: 'https://api.stripe.com/v1/oauth/token', auth: `Bearer ${APP}`, body: 'grant_type=authorization_code&code=ac_1%26x' });
    await exchangeStripeOAuth(fetch, APP, { refreshToken: 'rt' });
    expect(seen!.body).toBe('grant_type=refresh_token&refresh_token=rt');
  });

  it('says when the grant is gone, and redacts keys from errors', async () => {
    const gone = await exchangeStripeOAuth(respond(400, JSON.stringify({ error: 'invalid_grant', error_description: 'expired' })), APP, { refreshToken: 'r' }).catch((e) => e);
    expect(gone).toBeInstanceOf(StripeOAuthError);
    expect(gone.revoked).toBe(true);
    expect(gone.message).toContain('expired');
    const api = await exchangeStripeOAuth(respond(401, JSON.stringify({ error: { message: `Invalid API Key provided: ${APP}`, code: 'api_key_invalid' } })), APP, { code: 'c' }).catch((e) => e);
    expect(api.revoked).toBe(false);
    expect(api.message).not.toContain(APP);
    await expect(exchangeStripeOAuth(respond(200, '<html>'), APP, { code: 'c' })).rejects.toThrow(/non-JSON/);
    await expect(exchangeStripeOAuth(respond(200, JSON.stringify({ access_token: 'a' })), APP, { code: 'c' })).rejects.toThrow(/missing/);
    await expect(exchangeStripeOAuth(async () => { throw new Error(`down ${APP}`); }, APP, { code: 'c' })).rejects.toThrow(/Network error reaching Stripe: down rk_test_\[REDACTED\]/);
    await expect(exchangeStripeOAuth(respond(200, '{}'), 'pk_test_x', { code: 'c' })).rejects.toThrow(/secret key or a restricted key/);
  });

  it('a client on an OAuth token reads only, takes its mode from the token response, and needs consent for live', async () => {
    const calls: string[] = [];
    const fetch: FetchLike = async (_url, init) => { calls.push(init.method); return { status: 200, text: async () => JSON.stringify({ livemode: true, data: [] }) }; };
    expect(() => new StripeClient('tok', { oauth: { livemode: true }, fetch })).toThrow(StripeSafetyError);
    expect(() => new StripeClient('', { oauth: { livemode: false }, fetch })).toThrow(/No OAuth access token/);
    const live = new StripeClient('tok', { oauth: { livemode: true }, allowLiveRead: true, fetch });
    expect(live.mode).toBe('live-read');
    await live.request('GET', '/v1/invoices');
    const test = new StripeClient('tok', { oauth: { livemode: false }, fetch });
    expect(test.mode).toBe('test');
    await expect(test.request('POST', '/v1/customers')).rejects.toThrow(/only reads through a Stripe connection/);
    // A test connection that returns live data is stopped.
    await expect(test.request('GET', '/v1/invoices')).rejects.toThrow(/LIVE-mode object/);
    expect(calls).toEqual(['GET', 'GET']);
  });
});
