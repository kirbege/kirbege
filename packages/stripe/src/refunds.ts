/**
 * Refunds. A payment can be refunded with a credit note on its invoice, or without one, and then the invoice does not say
 * so: crediting what it bills too much would give that back twice. One that is found is named. That there is none proves
 * nothing: money goes back in other ways too (a balance credit, a credit on a later invoice, a dispute the customer won),
 * so over-billing on a Stripe invoice is never confirmed (packages/cli/src/providers.ts), and a key need not read these.
 * Stripe lists every refund among the account's balance
 * transactions (types "refund" and "payment_refund"), each with the payment it is of, and lists which payments paid an
 * invoice (docs.stripe.com/api/balance_transactions, /api/invoice-payment, read 2026-12-17). The requests were run in test
 * mode, on an account with no refund: what a refund looks like there is from the documentation.
 *
 * Both are lists, read with GET: nothing here names an endpoint that could make a refund (docs/legal/
 * DEVELOPMENT_SAFETY_RULES.md, rules 1 and 2). A restricted key needs Read on Balance transaction sources for it.
 */
import { addMinor, exactMinor, HttpAbortError } from '@kirbege/core';
import { StripeSafetyError, type StripeClient } from './client.js';

interface Refund { id: string; amount: number; status?: string | null; charge?: string | { id: string } | null; payment_intent?: string | { id: string } | null }
interface InvoicePayment { id: string; invoice: string | { id: string }; status?: string; payment?: { type?: string; payment_intent?: string | { id: string } | null; charge?: string | { id: string } | null } | null }

/** Whether anything was paid on an invoice, which could have been refunded. */
export const wasPaid = (inv: { amount_paid?: number | null; status: string | null }) => (inv.amount_paid ?? (inv.status === 'paid' ? 1 : 0)) > 0;

const ref = (v: string | { id: string } | null | undefined) => (v == null ? undefined : typeof v === 'string' ? v : v.id);

/**
 * Says what was refunded on one paid invoice, in minor units; null where that could not be read. `since`: when the oldest invoice asked about was made, in Unix seconds.
 * Most of the account's recent invoices will be asked about, so their payments are read as one list, and not invoice by
 * invoice. Nothing is read before the first question.
 */
export function refundReader(client: Pick<StripeClient, 'request' | 'mode'>, since: () => number): (invoice: string) => Promise<number | null> {
  // On a test clock an invoice is made at the clock's time, and its refund at the real one, which may be earlier.
  const from = () => (client.mode === 'live-read' ? since() : 0);
  const list = async <T extends { id: string }>(path: string, query: Record<string, unknown>): Promise<T[]> => {
    const out: T[] = [];
    for (let after: string | undefined; ;) {
      const page = await client.request<{ data: T[]; has_more?: boolean }>('GET', path, { ...query, limit: 100, ...(after ? { starting_after: after } : {}) });
      out.push(...page.data);
      if (!page.has_more || page.data.length === 0) return out;
      after = page.data.at(-1)!.id;
    }
  };
  /** A refused write or a cancelled run stops everything; a key without the permission leaves this unknown. */
  const orUnread = async <T>(read: Promise<T>): Promise<T | null> => {
    try { return await read; } catch (err) {
      if (err instanceof StripeSafetyError || err instanceof HttpAbortError) throw err;
      return null;
    }
  };
  /** What was refunded, by the payment it is of: under its payment intent and its charge. Null where that could not be read. */
  const readRefunds = async (): Promise<Map<string, number> | null> => {
    const of = new Map<string, number>();
    for (const type of ['refund', 'payment_refund']) {
      const all = await orUnread(list<{ id: string; source?: string | Refund | null }>('/v1/balance_transactions', { type, created: { gte: from() }, expand: { 0: 'data.source' } }));
      if (all === null) return null;
      for (const { source: r } of all) {
        // Its ID alone: the key may list balance transactions, and not see what they are of.
        if (!r || typeof r === 'string') return null;
        if (r.status === 'failed' || r.status === 'canceled') continue;
        const payment = ref(r.payment_intent) ?? ref(r.charge);
        if (payment === undefined) return null;
        of.set(payment, addMinor(of.get(payment) ?? 0, exactMinor(r.amount, `Stripe refund ${r.id}`)));
      }
    }
    return of;
  };
  let refunds: Promise<Map<string, number> | null> | undefined;
  let listed: Promise<Map<string, InvoicePayment[]> | null> | undefined;
  const paymentsOf = async (invoice: string): Promise<InvoicePayment[] | null> => {
    listed ??= orUnread(list<InvoicePayment>('/v1/invoice_payments', { status: 'paid', created: { gte: from() } })).then((all) => {
      if (all === null) return null;
      const by = new Map<string, InvoicePayment[]>();
      for (const p of all) by.set(ref(p.invoice)!, [...(by.get(ref(p.invoice)!) ?? []), p]);
      return by;
    });
    const by = await listed;
    return by && (by.get(invoice) ?? []);
  };
  return async (invoice) => {
    const given = await (refunds ??= readRefunds());
    if (given === null) return null;
    const payments = (await paymentsOf(invoice))?.filter((p) => p.status === undefined || p.status === 'paid');
    if (!payments?.length) return null;
    // (One paid outside Stripe has neither, and Stripe does not show a refund of it.)
    const ids = payments.flatMap((p) => ref(p.payment?.payment_intent) ?? ref(p.payment?.charge) ?? []);
    return [...new Set(ids)].reduce((s, id) => addMinor(s, given.get(id) ?? 0), 0);
  };
}
