/**
 * Lets the Kirbege scan read Stripe from inside the Stripe Dashboard. A UI extension cannot call api.stripe.com with
 * fetch(); Stripe's own HTTP client sends the request through the Dashboard session, with the permissions the app was
 * granted (all read-only, see stripe-app.json). This adapter turns the scan's fetch calls into that client's calls.
 *
 * GET only. The StripeClient refuses any other method first (an OAuth-style connection is GET-only), and this adapter
 * refuses again, so nothing here can write to a Stripe account even if a caller tried.
 */
import type { FetchLike } from '@kirbege/stripe';

/** The part of the SDK's StripeAppsHttpClient this adapter uses (tests pass a fake). */
export interface DashboardHttpClient {
  makeRequest(host: string, port: string | number, path: string, method: 'GET', headers: Record<string, string>, requestData: null, protocol: 'https'): Promise<{
    getStatusCode(): number;
    getHeaders(): Record<string, string>;
    toJSON(): Promise<unknown>;
  }>;
}

export class DashboardWriteRefused extends Error {}

export function dashboardFetch(http: DashboardHttpClient, authorization: string): FetchLike {
  return async (url, init) => {
    if (init.method !== 'GET') throw new DashboardWriteRefused(`Refusing ${init.method}: the Kirbege app only reads.`);
    if (init.signal?.aborted) throw new Error('The request was cancelled before it was sent');
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== 'api.stripe.com') throw new DashboardWriteRefused(`Refusing ${u.origin}: the Kirbege app only reads api.stripe.com.`);
    // A browser decides User-Agent itself, and the Dashboard authenticates the request: only the SDK's placeholder
    // authorization and Stripe's own headers go along.
    const headers: Record<string, string> = { Authorization: authorization };
    for (const [k, v] of Object.entries(init.headers)) if (/^stripe-/i.test(k)) headers[k] = v;
    const res = await http.makeRequest(u.hostname, 443, `${u.pathname}${u.search}`, 'GET', headers, null, 'https');
    const status = res.getStatusCode();
    const raw = res.getHeaders();
    let body: string;
    try { body = JSON.stringify(await res.toJSON()); } catch { body = ''; }
    return {
      status,
      headers: { get: (name: string) => raw[name] ?? raw[name.toLowerCase()] ?? null },
      text: async () => body,
    };
  };
}
