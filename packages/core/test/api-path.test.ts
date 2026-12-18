import { describe, expect, it } from 'vitest';
import { apiPath } from '../src/http.js';

const fail = (m: string) => new Error(m);

describe('apiPath', () => {
  it('passes plain API paths, query included', () => {
    for (const p of ['/v1/invoices', '/v1/customers/cus_123/invoices', '/v1/usage?next_page=a.b..c', '/v2/core/events/evt_1', `/v1/customers/${encodeURIComponent('a b/c')}/x`, '/v1/x/a..b', '/v1/orders/']) {
      expect(apiPath('Stripe', p, fail)).toBe(p);
    }
  });

  it('refuses a path an id could move to another route', () => {
    const id = (v: string) => `/v1/customers/${encodeURIComponent(v)}/invoices`;
    for (const p of [id('..'), id('.'), '/v1/customers/%2e%2e/invoices', '/v1/customers/%2E./invoices', '/v1//invoices', 'v1/invoices', '/v1/a\\..\\b', '/v1/a#frag', '/v1/a b', '/v1/a\nb', '/v1/customers/../']) {
      expect(() => apiPath('Stripe', p, fail), p).toThrow(/not a plain API path/);
    }
  });
});
