/** A Lago instance (LAGO_API_KEY, LAGO_API_URL), read-only: the plan and charge shapes the price reader depends on. */
import { describe, expect, it } from 'vitest';
import { lagoClient } from '../../src/index.js';

const key = process.env.LAGO_API_KEY;
const live = key ? describe : describe.skip;

live('Lago still answers as Kirbege reads it', () => {
  it('plans: amount_cents, amount_currency, charges with billable_metric_code, charge_model and properties', async () => {
    const c = lagoClient(key, { allowLiveRead: true, ...(process.env.LAGO_API_URL ? { baseUrl: process.env.LAGO_API_URL } : {}) });
    const r = await c.get<{ plans: { code: string; amount_cents: number; amount_currency: string; charges: { billable_metric_code: string; charge_model: string; properties: Record<string, unknown> }[] }[] }>('/plans', { per_page: 5 });
    for (const p of r.plans) {
      expect(Number.isInteger(p.amount_cents)).toBe(true);
      expect(p.amount_currency).toMatch(/^[A-Z]{3}$/);
      for (const ch of p.charges) {
        expect(typeof ch.billable_metric_code).toBe('string');
        if (ch.charge_model === 'graduated') expect(Array.isArray(ch.properties.graduated_ranges)).toBe(true);
        if (ch.charge_model === 'standard') expect(typeof ch.properties.amount).toBe('string');
      }
    }
  });
});
