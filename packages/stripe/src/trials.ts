/**
 * Free trials. "Stripe doesn't bill for usage recorded during the trial period", though the meter counts it, and the
 * subscription's items are invoiced "with an amount of 0" (docs.stripe.com/billing/subscriptions/trials/free-trials, read
 * 2026-12-16; not run in test mode). Counted and not billed, that usage reads as a loss, and is none. The invoice does not
 * say that it is a trial's: its subscription does (`trial_start`, `trial_end`, which it keeps once the trial is over), and
 * Stripe shows that with the invoice when asked to (`expand`). Only invoices are requested: nothing here names an endpoint
 * that could change a subscription (docs/legal/DEVELOPMENT_SAFETY_RULES.md, rules 1 and 2).
 *
 * Kirbege reads on the account's own API version. Before 2025-03-31.basil an invoice has its subscription as
 * `subscription`, and `parent` is empty: asked for second, where the first has nothing. Both are accepted from
 * 2023-10-16 to 2025-09-30.clover (measured in test mode, 2026-12-16, on an invoice with no subscription).
 */
import { HttpAbortError } from '@kirbege/core';
import { StripeApiError, StripeSafetyError, type StripeClient } from './client.js';

interface Expanded { id: string; trial_start?: number | null; trial_end?: number | null }
/** In Unix seconds, as Stripe gives them. */
export interface Seconds { start: number; end: number }

/** Reads the trial of the subscription an invoice is for, once each: null when it has had none, 'unread' when Stripe does not say (the key may not read subscriptions). */
export function trialReader(client: Pick<StripeClient, 'request'>): (invoice: string, subscription: string) => Promise<Seconds | null | 'unread'> {
  const read = new Map<string, Promise<Seconds | null | 'unread'>>();
  type Shown = { subscription?: Expanded | string | null };
  /** The subscription an invoice shows when asked for it there; undefined where it has none there. */
  const ask = async (invoice: string, where: string): Promise<Expanded | string | undefined> => {
    const inv = await client.request<Shown & { parent?: { subscription_details?: Shown | null } | null }>('GET', `/v1/invoices/${encodeURIComponent(invoice)}`, { expand: { 0: where } });
    return (where === 'subscription' ? inv.subscription : inv.parent?.subscription_details?.subscription) ?? undefined;
  };
  const get = async (invoice: string, id: string): Promise<Seconds | null | 'unread'> => {
    for (const where of ['parent.subscription_details.subscription', 'subscription']) {
      try {
        const s = await ask(invoice, where);
        if (s === undefined) continue;
        if (typeof s === 'string' || s.id !== id) return 'unread';
        return s.trial_start && s.trial_end && s.trial_end > s.trial_start ? { start: s.trial_start, end: s.trial_end } : null;
      } catch (err) {
        // A refused write or a cancelled run stops everything; a key without the permission leaves this unknown. A 400 is
        // a version that does not have the field asked for.
        if (err instanceof StripeSafetyError || err instanceof HttpAbortError) throw err;
        if (!(err instanceof StripeApiError && err.status === 400)) return 'unread';
      }
    }
    return 'unread';
  };
  return (invoice, id) => read.get(id) ?? read.set(id, get(invoice, id)).get(id)!;
}

export const overlap = (a: Seconds, b: Seconds) => a.start < b.end && b.start < a.end;
