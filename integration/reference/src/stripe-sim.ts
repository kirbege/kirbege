/**
 * A simulated Stripe account in test mode: what the provider makes of the pipeline's meter events. It builds the
 * test-mode objects Kirbege reads (customers, prices, meters, subscriptions, invoices with their lines, meter
 * event summaries), all with `livemode: false` and synthetic IDs.
 *
 * Why simulated: Kirbege's development safety rules forbid code that creates invoices or sends writes to a billing
 * provider, test mode included, without the owner's written approval (docs/legal/DEVELOPMENT_SAFETY_RULES.md, rules
 * 1-3; enforced by packages/core/test/safety-rules.test.ts). So nothing here talks to Stripe; the objects follow the
 * shapes of Stripe's API (2025+ invoice line fields, with the fallbacks Kirbege also reads).
 *
 * Provider rules applied (Stripe's documented meter behaviour, as modelled in packages/core/src/meter.ts):
 *   identifiers are unique account-wide (the first event wins), events older than 35 days or more than 5 minutes in
 *   the future are rejected, invoices finalize one hour after the period ends, and usage that arrives later is in the
 *   meter summaries but on no invoice.
 */
import { CONTRACT, CREDIT_APP, CURRENCY, SUBSCRIPTION_METERS, type PriceSpec } from './contract.js';
import type { Fault } from './faults.js';
import { CUSTOMERS, FINALIZED_AT, METERS, ms, PERIOD, type MeterId, type SourceApp } from './model.js';
import { creditAppliedMinor, priceMinor } from './oracle/pricing.js';
import { Q, sumQ } from './oracle/rational.js';
import type { Submission } from './pipeline.js';

export interface AcceptedEvent { identifier: string; usageKey: string; customer: string; meter: string; value: string; timestamp: number; receivedAt: number }

export interface StripeFixtures {
  customers: Record<string, unknown>[];
  prices: Record<string, unknown>[];
  meters: Record<string, unknown>[];
  subscriptions: Record<string, unknown>[];
  invoices: StripeInvoiceFixture[];
  meterEvents: AcceptedEvent[];
}

export interface StripeLineFixture {
  id: string; object: 'line_item'; amount: number; currency: string; description: string;
  quantity: number | null; quantity_decimal: string;
  period: { start: number; end: number };
  pricing: { price_details: { price: string } };
  parent: Record<string, unknown>;
}

export interface StripeInvoiceFixture {
  id: string; object: 'invoice'; livemode: false; customer: string; currency: string; status: string;
  subscription: string | null;
  period_start: number; period_end: number; created: number;
  total: number; subtotal: number;
  total_pretax_credit_amounts: { amount: number; type: string; credit_balance_transaction: string }[];
  total_discount_amounts: never[]; total_taxes: never[];
  lines: { object: 'list'; data: StripeLineFixture[]; has_more: false };
}

export interface ProviderStats {
  received: number;
  accepted: number;
  /** Retries of the same usage dropped for an identifier already used (correct handling). */
  deduplicated: number;
  /** Other usage dropped because its identifier was already used (a shared identifier: usage lost). */
  droppedSharedIdentifier: number;
  /** Rejected for the age or future limits. */
  rejected: number;
  /** Accepted after the invoice closed: counted by the meter, billed on no invoice. */
  afterClose: number;
}

const unix = (isoTime: string) => Math.floor(ms(isoTime) / 1000);
/** Stripe prices carry amounts in cents: unit_amount_decimal "0.04" is $0.0004. */
const cents = (major: string) => Q.parse(major).mul(Q.of(100n)).toDecimal();

function stripePrice(meter: MeterId): Record<string, unknown> {
  const c = CONTRACT[meter];
  const base = { id: c.stripePrice, object: 'price', livemode: false, active: true, currency: CURRENCY, type: 'recurring', product: `prod_ref_${c.source}`, recurring: { interval: 'month', interval_count: 1, usage_type: 'metered', meter: c.stripeMeter } };
  if (c.price.model === 'per_unit') return { ...base, billing_scheme: 'per_unit', unit_amount_decimal: cents(c.price.unitPrice), tiers_mode: null };
  return { ...base, billing_scheme: 'tiered', unit_amount_decimal: null, tiers_mode: c.price.model, tiers: c.price.tiers.map((t) => ({ up_to: t.upTo, unit_amount_decimal: cents(t.unitPrice), flat_amount: null, flat_amount_decimal: null })) };
}

/**
 * Stripe's answer to each submission, in the order given: 200 when the event is accepted, 400 when it is refused (an
 * identifier already used, older than 35 days, more than 5 minutes ahead), as docs/stripe-verification.md recorded.
 */
export type Answers = number[];

export function simulateStripe(subs: readonly Submission[], faults: readonly Fault[]): { fixtures: StripeFixtures; stats: ProviderStats; answers: Answers } {
  const meterOfEvent = new Map(METERS.map((m) => [CONTRACT[m].eventName, CONTRACT[m].stripeMeter]));
  const accepted: AcceptedEvent[] = [];
  const seen = new Map<string, string>();
  const stats: ProviderStats = { received: subs.length, accepted: 0, deduplicated: 0, droppedSharedIdentifier: 0, rejected: 0, afterClose: 0 };
  const answers: Answers = subs.map(() => 200);
  const order = subs.map((s, i) => ({ s, i })).sort((a, b) => ms(a.s.sentAt) - ms(b.s.sentAt));
  for (const { s, i } of order) {
    const received = ms(s.sentAt);
    const age = received - s.timestamp * 1000;
    if (age > 35 * 86_400_000 || age < -5 * 60_000) { stats.rejected++; answers[i] = 400; continue; }
    const holder = seen.get(s.identifier);
    if (holder !== undefined) { if (holder === s.usageKey) stats.deduplicated++; else stats.droppedSharedIdentifier++; answers[i] = 400; continue; }
    seen.set(s.identifier, s.usageKey);
    accepted.push({ identifier: s.identifier, usageKey: s.usageKey, customer: s.stripeCustomer, meter: meterOfEvent.get(s.eventName)!, value: s.value, timestamp: s.timestamp, receivedAt: received });
    if (received > ms(FINALIZED_AT)) stats.afterClose++;
  }
  stats.accepted = accepted.length;

  const pStart = unix(PERIOD.start);
  const pEnd = unix(PERIOD.end);
  const close = ms(FINALIZED_AT);
  const invoices: StripeInvoiceFixture[] = [];
  const subscriptions: Record<string, unknown>[] = [];
  for (const c of CUSTOMERS) {
    for (const [app, meters] of Object.entries(SUBSCRIPTION_METERS) as [SourceApp, MeterId[]][]) {
      const subId = `sub_ref_${c.account.slice(5)}_${app}`;
      subscriptions.push({
        id: subId, object: 'subscription', livemode: false, customer: c.stripe, status: 'active', currency: CURRENCY,
        items: { object: 'list', data: meters.map((m) => ({ id: `si_ref_${c.account.slice(5)}_${m}`, price: { id: CONTRACT[m].stripePrice }, subscription: subId })) },
        metadata: { account_id: c.account },
      });
      const lines: StripeLineFixture[] = meters.map((m) => {
        const contract = CONTRACT[m];
        const qty = sumQ(accepted.filter((e) => e.customer === c.stripe && e.meter === contract.stripeMeter && e.timestamp >= pStart && e.timestamp < pEnd && e.receivedAt <= close).map((e) => Q.parse(e.value)));
        const stale = faults.find((f): f is Extract<Fault, { kind: 'wrong_price' }> => f.kind === 'wrong_price' && f.customer === c.account && f.meter === m);
        const mode = faults.find((f): f is Extract<Fault, { kind: 'wrong_tier_mode' }> => f.kind === 'wrong_tier_mode' && f.customer === c.account && f.meter === m);
        if (mode && contract.price.model === 'per_unit') throw new Error(`wrong_tier_mode needs a tiered price; ${m} is per unit`);
        const spec: PriceSpec = stale ? { model: 'per_unit', unitPrice: stale.unitPrice } : mode && contract.price.model !== 'per_unit' ? { model: mode.mode, tiers: contract.price.tiers } : contract.price;
        const quantity = qty.toDecimal();
        return {
          id: `il_ref_${c.account.slice(5)}_${m}`, object: 'line_item', amount: Number(priceMinor(spec, qty)), currency: CURRENCY,
          description: `${quantity} ${contract.unit}`, quantity: /^\d+$/.test(quantity) ? Number(quantity) : null, quantity_decimal: quantity,
          period: { start: pStart, end: pEnd }, pricing: { price_details: { price: contract.stripePrice } },
          parent: { type: 'subscription_item_details', subscription_item_details: { subscription: subId, subscription_item: `si_ref_${c.account.slice(5)}_${m}`, proration: false } },
        };
      });
      for (const f of faults) {
        if (f.kind !== 'unexpected_charge' || f.customer !== c.account || f.app !== app) continue;
        lines.push({
          id: `il_ref_${c.account.slice(5)}_extra`, object: 'line_item', amount: f.amountMinor, currency: CURRENCY, description: f.description,
          quantity: 1, quantity_decimal: '1', period: { start: pStart, end: pEnd }, pricing: { price_details: { price: 'price_ref_one_off_support' } },
          parent: { type: 'invoice_item_details', invoice_item_details: { invoice_item: `ii_ref_${c.account.slice(5)}`, proration: false } },
        });
      }
      const subtotal = lines.reduce((s, l) => s + l.amount, 0);
      const creditDropped = faults.some((f) => f.kind === 'missing_credit' && f.customer === c.account);
      const credit = app === CREDIT_APP && !creditDropped ? Number(creditAppliedMinor(c.credit, BigInt(subtotal))) : 0;
      invoices.push({
        id: `in_ref_${c.account.slice(5)}_${app}`, object: 'invoice', livemode: false, customer: c.stripe, currency: CURRENCY, status: 'paid',
        subscription: subId, period_start: pStart, period_end: pEnd, created: unix(FINALIZED_AT),
        subtotal, total: subtotal - credit,
        total_pretax_credit_amounts: credit ? [{ amount: credit, type: 'credit_balance_transaction', credit_balance_transaction: `cbtxn_ref_${c.account.slice(5)}` }] : [],
        total_discount_amounts: [], total_taxes: [],
        lines: { object: 'list', data: lines, has_more: false },
      });
    }
  }
  return {
    fixtures: {
      customers: CUSTOMERS.map((c) => ({ id: c.stripe, object: 'customer', livemode: false, name: c.name, metadata: { account_id: c.account }, balance: c.credit ? -Number(Q.parse(c.credit).mul(Q.of(100n)).roundHalfUp()) : 0 })),
      prices: METERS.map(stripePrice),
      meters: METERS.map((m) => ({ id: CONTRACT[m].stripeMeter, object: 'billing.meter', livemode: false, status: 'active', event_name: CONTRACT[m].eventName, default_aggregation: { formula: 'sum' }, customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' }, value_settings: { event_payload_key: 'value' } })),
      subscriptions,
      invoices,
      meterEvents: accepted,
    },
    stats,
    answers,
  };
}
