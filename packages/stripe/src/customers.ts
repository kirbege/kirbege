/**
 * Customer mapping from Stripe itself: most integrations store their own account ID in a metadata key on the
 * Stripe customer. Lists customers (GET, every page) and keeps only the Stripe ID and that one metadata value:
 * names, emails and addresses in the response are dropped at once. `listStripeCustomersForMapping` (customers
 * suggest) keeps email, name and metadata in memory to compare with your IDs; none of them is printed or written:
 * the output is field names, counts, your own IDs and Stripe customer IDs.
 */
import { customerMapFrom, type CustomerMap, type ProviderCustomer } from '@kirbege/core';
import type { StripeClient } from './client.js';

export async function customerMapFromStripeMetadata(client: StripeClient, key: string): Promise<{ map: CustomerMap; skipped: number }> {
  const pairs: [string, string][] = [];
  let skipped = 0;
  let after: string | undefined;
  for (;;) {
    const page = await client.request<{ data: { id: string; metadata?: Record<string, string> | null; deleted?: boolean }[]; has_more?: boolean }>(
      'GET', '/v1/customers', { limit: 100, ...(after ? { starting_after: after } : {}) },
    );
    for (const c of page.data) {
      const app = c.metadata?.[key];
      if (c.deleted || !app) { skipped++; continue; }
      pairs.push([app, c.id]);
    }
    if (!page.has_more || page.data.length === 0) break;
    after = page.data.at(-1)!.id;
  }
  return { map: customerMapFrom(pairs, `Stripe customer metadata "${key}"`), skipped };
}

/** Every customer with the fields a mapping could use (id, email, name, metadata.*), for `kirbege customers`. */
export async function listStripeCustomersForMapping(client: StripeClient): Promise<ProviderCustomer[]> {
  const out: ProviderCustomer[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await client.request<{ data: { id: string; email?: string | null; name?: string | null; metadata?: Record<string, string> | null; deleted?: boolean }[]; has_more?: boolean }>(
      'GET', '/v1/customers', { limit: 100, ...(after ? { starting_after: after } : {}) },
    );
    for (const c of page.data) {
      if (c.deleted) continue;
      const fields: Record<string, string[]> = {};
      if (c.email) fields.email = [c.email];
      if (c.name) fields.name = [c.name];
      for (const [k, v] of Object.entries(c.metadata ?? {})) if (v) fields[`metadata.${k}`] = [v];
      out.push({ id: c.id, fields });
    }
    if (!page.has_more || page.data.length === 0) break;
    after = page.data.at(-1)!.id;
  }
  return out;
}
