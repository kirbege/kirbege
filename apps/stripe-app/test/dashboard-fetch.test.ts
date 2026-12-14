import { describe, expect, it } from 'vitest';
import { StripeClient, StripeSafetyError } from '@kirbege/stripe';
import { dashboardFetch, DashboardWriteRefused, type DashboardHttpClient } from '../src/scan/dashboardFetch.js';

const PLACEHOLDER = 'DO_NOT_PASS_A_REAL_API_KEY';

function fakeHttp(json: unknown, status = 200) {
  const calls: { host: string; path: string; method: string; headers: Record<string, string> }[] = [];
  const http: DashboardHttpClient = {
    async makeRequest(host, _port, path, method, headers) {
      calls.push({ host, path, method, headers });
      return { getStatusCode: () => status, getHeaders: () => ({ 'request-id': 'req_1' }), toJSON: async () => json };
    },
  };
  return { http, calls };
}

describe('dashboardFetch', () => {
  it('sends a scan read through the Dashboard client, with the placeholder key and without User-Agent', async () => {
    const { http, calls } = fakeHttp({ object: 'list', data: [], has_more: false, livemode: false });
    const client = new StripeClient(PLACEHOLDER, { fetch: dashboardFetch(http, `Bearer ${PLACEHOLDER}`), oauth: { livemode: false } });
    const page = await client.request<{ data: unknown[] }>('GET', '/v1/invoices', { limit: 100, status: 'paid' });
    expect(page.data).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ host: 'api.stripe.com', method: 'GET', path: '/v1/invoices?limit=100&status=paid' });
    expect(calls[0]!.headers).toEqual({ Authorization: `Bearer ${PLACEHOLDER}` });
  });

  it('passes a Stripe API error through as the client\'s error', async () => {
    const { http } = fakeHttp({ error: { message: 'The app lacks permission invoice_read', type: 'invalid_request_error' } }, 403);
    const client = new StripeClient(PLACEHOLDER, { fetch: dashboardFetch(http, `Bearer ${PLACEHOLDER}`), oauth: { livemode: false }, retry: { retries: 0 } });
    await expect(client.request('GET', '/v1/invoices')).rejects.toThrow('lacks permission invoice_read');
  });

  it('never writes: the client refuses first, the adapter refuses again', async () => {
    const { http, calls } = fakeHttp({});
    const client = new StripeClient(PLACEHOLDER, { fetch: dashboardFetch(http, `Bearer ${PLACEHOLDER}`), oauth: { livemode: true }, allowLiveRead: true });
    await expect(client.request('POST', '/v1/invoices/in_1/void')).rejects.toBeInstanceOf(StripeSafetyError);
    await expect(dashboardFetch(http, 'x')('https://api.stripe.com/v1/invoices', { method: 'POST', headers: {} })).rejects.toBeInstanceOf(DashboardWriteRefused);
    expect(calls).toHaveLength(0);
  });

  it('reads only api.stripe.com', async () => {
    const { http, calls } = fakeHttp({});
    await expect(dashboardFetch(http, 'x')('https://example.com/v1/invoices', { method: 'GET', headers: {} })).rejects.toBeInstanceOf(DashboardWriteRefused);
    expect(calls).toHaveLength(0);
  });

  it('refuses a live object in a test-mode page', async () => {
    const { http } = fakeHttp({ object: 'list', data: [], livemode: true });
    const client = new StripeClient(PLACEHOLDER, { fetch: dashboardFetch(http, `Bearer ${PLACEHOLDER}`), oauth: { livemode: false } });
    await expect(client.request('GET', '/v1/invoices')).rejects.toBeInstanceOf(StripeSafetyError);
  });
});
