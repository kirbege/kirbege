/**
 * Stripe test mode: the shapes the scan, invoice, meter and error-report readers depend on, and the scale of amounts.
 * Reads only, except the amount-scale check, which sends amounts Stripe refuses (nothing is created).
 */
import { describe, expect, it } from 'vitest';
import { STRIPE_V2_VERSION, StripeApiError, StripeClient, stripeMinorDigits } from '../../src/index.js';

const key = process.env.STRIPE_SECRET_KEY;
const live = key && /^(sk|rk)_test_/.test(key) ? describe : describe.skip;

live('Stripe (test mode) still answers as Kirbege reads it', () => {
  const client = () => new StripeClient(key);
  it('invoices list: data[], has_more, and the line fields the scan reads', async () => {
    const r = await client().request<{ data: Record<string, unknown>[]; has_more: boolean }>('GET', '/v1/invoices', { limit: 3 });
    expect(Array.isArray(r.data)).toBe(true);
    expect(typeof r.has_more).toBe('boolean');
    for (const inv of r.data) {
      expect(inv).toHaveProperty('status');
      expect(inv).toHaveProperty('customer');
      const lines = (inv.lines as { data: Record<string, unknown>[] }).data;
      for (const l of lines) { expect(l).toHaveProperty('period.start'); expect(l).toHaveProperty('quantity'); }
    }
  });
  it('meters: event_name, status, default_aggregation.formula; summaries take minute-aligned windows', async () => {
    const r = await client().request<{ data: { id: string; event_name: string; status: string; default_aggregation: { formula: string } }[] }>('GET', '/v1/billing/meters', { limit: 3 });
    for (const m of r.data) {
      expect(typeof m.event_name).toBe('string');
      expect(['active', 'inactive']).toContain(m.status);
      expect(['sum', 'count', 'last']).toContain(m.default_aggregation.formula);
    }
    const m = r.data[0];
    if (!m) return;
    const end = Math.floor(Date.now() / 60_000) * 60;
    const customers = await client().request<{ data: { id: string }[] }>('GET', '/v1/customers', { limit: 1 });
    if (!customers.data[0]) return;
    const s = await client().request<{ data: { aggregated_value: number }[] }>('GET', `/v1/billing/meters/${m.id}/event_summaries`, { customer: customers.data[0].id, start_time: end - 86_400, end_time: end });
    expect(Array.isArray(s.data)).toBe(true);
  });
  // docs/stripe-verification.md, "Amount scale". A PaymentIntent too small to charge, or not a whole unit, is refused,
  // and the refusal's own text shows how Stripe read the amount. An accepted one would be a changed rule: it is
  // cancelled and the test fails.
  it('amount scale: JPY is whole units; UGX and ISK carry two decimals and must divide by 100', async ({ skip }) => {
    const refusal = async (currency: string, amount: number): Promise<StripeApiError> => {
      let made: { id: string };
      try {
        made = await client().request<{ id: string }>('POST', '/v1/payment_intents', { amount, currency });
      } catch (err) {
        if (err instanceof StripeApiError) return err;
        throw err;
      }
      await client().request('POST', `/v1/payment_intents/${made.id}/cancel`);
      throw new Error(`Stripe accepted ${amount} ${currency}: expected a refusal`);
    };
    const yen = await refusal('jpy', 10);
    if (yen.status === 401 || yen.status === 403) skip(); // a restricted key that may not create PaymentIntents
    expect(yen.message).toMatch(/[^\d.]10 converts/); // "¥10 converts to approximately …": no decimals
    expect(stripeMinorDigits('jpy')).toBe(0);
    for (const currency of ['ugx', 'isk']) {
      expect((await refusal(currency, 100)).message).toMatch(/1\.00/); // 100 is "1.00 USh", "kr1.00"
      expect((await refusal(currency, 150)).message).toMatch(/evenly divisible by 100/);
      expect(stripeMinorDigits(currency)).toBe(2);
    }
  });

  it('v2 events by meter, with the Stripe-Version Kirbege sends', async () => {
    const meters = await client().request<{ data: { id: string }[] }>('GET', '/v1/billing/meters', { limit: 1 });
    if (!meters.data[0]) return;
    const r = await client().request<{ data: { id: string; type: string }[] }>('GET', '/v2/core/events', { object_id: meters.data[0].id }, { 'Stripe-Version': STRIPE_V2_VERSION });
    expect(Array.isArray(r.data)).toBe(true);
  });
});
