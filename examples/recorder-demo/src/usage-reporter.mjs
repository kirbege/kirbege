// Demo application code: reports API usage to Stripe Billing Meters, retrying on network errors and 5xx/429.
// This is the code Kirbege tests through the recording (see ../record.mjs and ../billing-tests.yml).

/**
 * @param {object} deps
 * @param {typeof fetch} deps.fetch   HTTP client (real fetch in production, the recorder's in tests)
 * @param {string} deps.apiKey
 * @param {() => Date} [deps.now]
 * @param {number} [deps.maxAttempts]
 */
export function createUsageReporter({ fetch, apiKey, now = () => new Date(), maxAttempts = 3 }) {
  return {
    /** Report `units` API calls made by `customerId` while serving request `requestId`. */
    async recordRequest({ customerId, requestId, units = 1 }) {
      let lastError;
      let unanswered = false; // an earlier attempt got no answer: Stripe may have taken it
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        // The identifier is derived from the request, so a retry after a lost response is deduplicated.
        // It includes the customer because Stripe identifiers are unique across the whole account.
        const identifier = `${customerId}_${requestId}`;
        const body = new URLSearchParams({
          event_name: 'api_requests',
          identifier,
          timestamp: String(Math.floor(now().getTime() / 1000)),
          'payload[stripe_customer_id]': customerId,
          'payload[value]': String(units),
        });
        try {
          const res = await fetch('https://api.stripe.com/v1/billing/meter_events', {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
          });
          if (res.ok) return;
          const message = (await res.json().catch(() => ({})))?.error?.message ?? '';
          // Stripe refuses an identifier it already holds with a 400. After an attempt that got no answer, that
          // means the first copy arrived and counted: the usage is reported, and this is not an error.
          if (res.status === 400 && unanswered && /already exists/i.test(message)) return;
          lastError = new Error(`Stripe answered ${res.status}${message ? `: ${message}` : ''}`);
          if (res.status < 500 && res.status !== 429) throw lastError; // not retryable
        } catch (err) {
          if (err === lastError) throw err; // the non-retryable 4xx above
          lastError = err; //                   network error: retry
          unanswered = true;
        }
      }
      throw lastError;
    },
  };
}
