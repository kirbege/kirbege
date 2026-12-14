import { describe, expect, it } from 'vitest';
import { fetchStripeInvoices, fetchStripeMeterUsage, StripeClient, unknownStripeCustomer, type FetchLike } from '../src/index.js';

const KEY = 'sk_test_unknowncustomer123';
// Stripe answers a customer it does not know with 400 resource_missing "No such customer" (seen in a sandbox, 2026-12-03).
const fetch: FetchLike = async (url) => {
  const u = new URL(url);
  const c = u.searchParams.get('customer');
  if (c === 'cus_gone') return { status: 400, text: async () => JSON.stringify({ error: { code: 'resource_missing', type: 'invalid_request_error', message: "No such customer: 'cus_gone'" } }) } as never;
  if (c === 'cus_boom') return { status: 403, text: async () => JSON.stringify({ error: { type: 'invalid_request_error', message: 'This key does not have access' } }) } as never;
  if (u.pathname.endsWith('/event_summaries')) return { status: 200, text: async () => JSON.stringify({ data: [{ id: 's1', aggregated_value: 0.1 }, { id: 's2', aggregated_value: 0.2 }], has_more: false }) } as never;
  if (u.pathname === '/v1/invoices') return { status: 200, text: async () => JSON.stringify({ data: [], has_more: false }) } as never;
  return { status: 500, text: async () => JSON.stringify({ error: { message: 'boom' } }) } as never;
};

describe('a customer Stripe does not know (a wrong ID in the send log)', () => {
  it('has no total (unknown, not zero) and is listed, instead of failing the read; values are summed exactly', async () => {
    const notFound: string[] = [];
    const totals = await fetchStripeMeterUsage(new StripeClient(KEY, { fetch }), 'mtr_1', ['cus_a', 'cus_gone'], '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', notFound);
    expect(totals).toEqual({ cus_a: '0.3' });
    expect(notFound).toEqual(['cus_gone']);
  });

  it('has no invoices, with a warning; other errors still fail', async () => {
    const r = await fetchStripeInvoices(new StripeClient(KEY, { fetch }), ['cus_a', 'cus_gone'], { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, []);
    expect(r.warnings).toEqual([unknownStripeCustomer(['cus_gone'])]);
    await expect(fetchStripeMeterUsage(new StripeClient(KEY, { fetch }), 'mtr_1', ['cus_boom'], '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z')).rejects.toThrow(/does not have access/);
  });
});
