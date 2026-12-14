// Application code: the steps of Stripe's guide "Set up a pay-as-you-go pricing model"
// (https://docs.stripe.com/billing/subscriptions/usage-based/implementation-guide), with the official SDK.
// The guide's calls are unchanged. reportTokens() adds what the guide leaves to you: an identifier and retries.

const METER_EVENT = 'hypernian_tokens';

/** The guide's setup: a meter, a price of 0.04 USD per 100 tokens on it, a customer and their subscription. */
export async function setUpBilling(stripe, { name, email }) {
  const meter = await stripe.billing.meters.create({
    display_name: 'Hypernian tokens',
    event_name: METER_EVENT,
    default_aggregation: { formula: 'sum' },
    customer_mapping: { event_payload_key: 'stripe_customer_id', type: 'by_id' },
    value_settings: { event_payload_key: 'value' },
  });
  const price = await stripe.prices.create({
    currency: 'usd',
    unit_amount: 4,
    billing_scheme: 'per_unit',
    transform_quantity: { divide_by: 100, round: 'up' },
    recurring: { usage_type: 'metered', interval: 'month', meter: meter.id },
    product_data: { name: 'Hypernian tokens' },
  });
  const customer = await stripe.customers.create({ name, email });
  const subscription = await stripe.subscriptions.create({ customer: customer.id, items: [{ price: price.id }] });
  return { meter, price, customer, subscription };
}

/** An earlier attempt reached Stripe: it refuses an identifier it already holds with this 400. */
const alreadyRecorded = (err) => err?.statusCode === 400 && /already exists with identifier/i.test(err?.message ?? '');

/** Worth another attempt: no answer, a 5xx, or a 429 (the SDK retries the first two itself, never a 429). */
const retryable = (err) => ['StripeConnectionError', 'StripeAPIError', 'StripeRateLimitError'].includes(err?.type);

/**
 * Reports the tokens one request used. The guide sends event_name and payload; this adds:
 * - an identifier derived from the request, so a second copy of the same usage is refused, not billed twice. It
 *   includes the customer because Stripe identifiers are unique across the whole account;
 * - retries beyond the SDK's own, since the SDK gives up after a few attempts and does not retry a 429.
 */
export async function reportTokens(stripe, { customerId, requestId, tokens }, { attempts = 3, backoffMs = 200 } = {}) {
  const identifier = `${customerId}:${requestId}`;
  for (let attempt = 1; ; attempt++) {
    try {
      await stripe.billing.meterEvents.create({
        event_name: METER_EVENT,
        identifier,
        payload: { stripe_customer_id: customerId, value: String(tokens) },
      });
      return;
    } catch (err) {
      // The identifier names this request's usage and nothing else, so Stripe holding it means it was delivered.
      if (alreadyRecorded(err)) return;
      if (attempt >= attempts || !retryable(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, backoffMs * attempt));
    }
  }
}

/** The guide's last step: the invoice Stripe would issue for the subscription so far. */
export function previewInvoice(stripe, subscriptionId) {
  return stripe.invoices.createPreview({ subscription: subscriptionId });
}
