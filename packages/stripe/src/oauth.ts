/**
 * Stripe Apps OAuth 2.0 (https://docs.stripe.com/stripe-apps/api-authentication/oauth, read 2026-12-03):
 *   - The user installs the app from an authorize link: https://marketplace.stripe.com/oauth/v2/authorize
 *     ?client_id=…&redirect_uri=…&state=…  and is sent back with a one-time `code` (valid 5 minutes).
 *   - POST /v1/oauth/token exchanges the code (grant_type=authorization_code) or a refresh token
 *     (grant_type=refresh_token), authenticated with the APP DEVELOPER's own key: a secret key, or a restricted key
 *     with Write on "Connect OAuth". Never with a customer's token.
 *   - Access tokens expire in 1 hour. Refresh tokens expire after 1 year and are replaced on every exchange (the old
 *     one stops working), so a refresh must be stored before the next one is attempted.
 *   - What the token may do is set by the app's permissions, which the user approved at install: Kirbege asks
 *     for *_read permissions only, so Stripe itself refuses writes.
 * Not documented (do not rely on it): what happens to tokens on uninstall, and whether a webhook says so.
 */
import { KIRBEGE_VERSION } from '@kirbege/core';
import { redact, type FetchLike } from './client.js';

export const STRIPE_AUTHORIZE_URL = 'https://marketplace.stripe.com/oauth/v2/authorize';

export interface StripeOAuthToken {
  accessToken: string;
  refreshToken: string;
  livemode: boolean;
  /** The connected account (acct_…), when Stripe returns it. */
  account?: string;
  scope?: string;
}

export class StripeOAuthError extends Error {
  /** True when the grant is gone (revoked, uninstalled, expired, or already used): connect again. */
  constructor(message: string, readonly status: number, readonly code: string | undefined) {
    super(message);
    this.name = 'StripeOAuthError';
  }
  get revoked(): boolean {
    return this.code === 'invalid_grant';
  }
}

export function stripeAuthorizeUrl(opts: { clientId: string; redirectUri: string; state: string; authorizeUrl?: string }): string {
  const u = new URL(opts.authorizeUrl ?? STRIPE_AUTHORIZE_URL);
  u.searchParams.set('client_id', opts.clientId);
  u.searchParams.set('redirect_uri', opts.redirectUri);
  u.searchParams.set('state', opts.state);
  return u.toString();
}

/** One exchange at POST /v1/oauth/token. `appKey` is the app developer's key, never a customer's token. */
export async function exchangeStripeOAuth(
  fetch: FetchLike,
  appKey: string,
  grant: { code: string } | { refreshToken: string },
  baseUrl = 'https://api.stripe.com',
  timeoutMs = 20_000,
): Promise<StripeOAuthToken> {
  if (!/^(sk|rk)_(live|test)_[A-Za-z0-9]+$/.test(appKey)) throw new StripeOAuthError('The Stripe app key must be a secret key or a restricted key with Write on Connect OAuth', 0, undefined);
  const body = 'code' in grant
    ? `grant_type=authorization_code&code=${encodeURIComponent(grant.code)}`
    : `grant_type=refresh_token&refresh_token=${encodeURIComponent(grant.refreshToken)}`;
  let res;
  try {
    // A hung exchange must not hold a scan (or a database connection) forever.
    res = await fetch(`${baseUrl}/v1/oauth/token`, {
      method: 'POST', signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${appKey}`, 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': `kirbege-hub/${KIRBEGE_VERSION}` },
      body,
    });
  } catch (err) {
    throw new StripeOAuthError(redact(`Network error reaching Stripe: ${(err as Error).message}`), 0, undefined);
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(await res.text()) as Record<string, unknown>;
  } catch {
    throw new StripeOAuthError(`Stripe returned non-JSON from the token exchange (HTTP ${res.status})`, res.status, undefined);
  }
  // OAuth errors come as { error: "invalid_grant", error_description }, API errors as { error: { message } }.
  if (res.status >= 400 || json.error) {
    const e = json.error;
    const code = typeof e === 'string' ? e : (e as { code?: string; type?: string } | undefined)?.code;
    const text = typeof e === 'string' ? String(json.error_description ?? e) : String((e as { message?: string } | undefined)?.message ?? `HTTP ${res.status}`);
    throw new StripeOAuthError(redact(`Stripe refused the token exchange: ${text}`).slice(0, 300), res.status, code);
  }
  const access = json.access_token, refresh = json.refresh_token;
  if (typeof access !== 'string' || !access || typeof refresh !== 'string' || !refresh || typeof json.livemode !== 'boolean') {
    throw new StripeOAuthError('Stripe\'s token response is missing access_token, refresh_token or livemode', res.status, undefined);
  }
  return {
    accessToken: access, refreshToken: refresh, livemode: json.livemode,
    ...(typeof json.stripe_user_id === 'string' ? { account: json.stripe_user_id } : {}),
    ...(typeof json.scope === 'string' ? { scope: json.scope } : {}),
  };
}
