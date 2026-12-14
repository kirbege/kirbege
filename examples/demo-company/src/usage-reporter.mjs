// Quillmark's usage reporter (Quillmark is a made-up AI writing API). It records each request in Quillmark's
// own database (the ledger), then reports it to Stripe Billing Meters, retrying network errors and 5xx.
//
// It has a bug that looks like a fix. Someone saw Stripe answer a retry with HTTP 400 "An event already exists
// with identifier ..." and made retries "unique". When a response is lost after Stripe accepted the event, the
// retry is a second event, and the customer is billed twice. The demo finds the money this costs and then shows
// the test that would have stopped it.

/**
 * @param {object} deps
 * @param {typeof fetch} deps.fetch     real fetch in production; the recorder's in tests
 * @param {string} deps.apiKey
 * @param {(row: object) => void} deps.ledger  writes the app's own usage record
 * @param {() => Date} [deps.now]
 * @param {number} [deps.maxAttempts]
 */
export function createUsageReporter({ fetch, apiKey, ledger, now = () => new Date(), maxAttempts = 3 }) {
  return {
    /** Report `units` requests served for `customerId`. Resolves to true once Stripe has it, false if it gave up. */
    async recordRequest({ customerId, requestId, units }) {
      const at = now();
      ledger({ id: requestId, customer: customerId, quantity: units, timestamp: at.toISOString().replace(/\.\d{3}Z$/, 'Z'), billable: true });
      let identifier = requestId;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const body = new URLSearchParams({
          event_name: 'api_requests',
          identifier,
          timestamp: String(Math.floor(at.getTime() / 1000)),
          'payload[stripe_customer_id]': customerId,
          'payload[value]': String(units),
        });
        try {
          const res = await fetch('https://api.stripe.com/v1/billing/meter_events', {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
          });
          if (res.ok) return true;
          if (res.status < 500 && res.status !== 429) return false;
        } catch {
          // A lost response. Retry with a "unique" identifier so Stripe doesn't refuse it as a duplicate.
          identifier = `${requestId}:retry${attempt}`; // BUG: Stripe already has the first one, so this bills twice
        }
      }
      return false; // gave up: the usage is in the ledger, never in Stripe
    },
  };
}
