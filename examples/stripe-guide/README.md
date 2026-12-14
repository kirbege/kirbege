# Stripe's pay-as-you-go guide, with billing assertions

Stripe's guide [Set up a pay-as-you-go pricing model](https://docs.stripe.com/billing/subscriptions/usage-based/implementation-guide)
creates a meter, a price of 0.04 USD per 100 tokens, a customer and a subscription, then sends a meter event.
`src/billing.mjs` is those steps with the official Stripe SDK for Node. `test/billing.test.mjs` is the app's own test
suite (`node:test`), run under `kirbege record`:

- **Meter events** go to the recorder, which answers as Stripe answers them and prices what was sent with
  `billing-tests.yml`.
- **Every other call of the guide** (meter, price, customer, subscription, invoice preview) is forwarded to
  [stripe-mock](https://github.com/stripe/stripe-mock), Stripe's own mock server, with `--forward`.

Nothing reaches Stripe, and no Stripe account or key is needed.

```bash
npm run build                           # once, at the repository root: builds the CLI
node examples/stripe-guide/run.mjs      # needs Docker, for stripe-mock
```

`run.mjs` installs the Stripe SDK into this folder, starts stripe-mock on 127.0.0.1, and runs:

```bash
kirbege record --config billing-tests.yml --forward http://127.0.0.1:<stripe-mock port> -- node --test
```

```
✔ the guide, end to end: 3,000 tokens are billed 1.20 USD
✔ a lost response is retried and billed once
✔ a retry after the SDK gave up is billed once
✔ usage that was rate limited is sent again, not dropped
✔ a 503 and a timeout are retried
✔ two customers with the same request ID are both billed
```

Each test starts a fresh session, injects the failure it is about (`POST /__kirbege/reset`), drives the app
code, and asks what Stripe would bill (`POST /__kirbege/expect`).

## What the guide leaves to you

The guide's meter event has an event name and a payload. `reportTokens()` adds an identifier derived from the
request, and retries beyond the SDK's own. Take either away and a test fails, with the reason in the test output:

| Change in `src/billing.mjs` | Failing test |
|---|---|
| Remove `identifier,` from the meter event (the guide's snippet has none) | `a retry after the SDK gave up is billed once`: usage 550, not 300 |
| `const identifier = requestId;` | `two customers with the same request ID are both billed`: cus_demo_b billed 0, because identifiers are unique across the account |
| Remove `'StripeRateLimitError'` from `retryable` | `usage that was rate limited is sent again, not dropped`: usage 0, because the SDK does not retry a 429 |

`node examples/stripe-guide/run.mjs --bugs` plants each of the three in a copy of the app and checks that the tests
catch it. The first one fails like this:

```
✖ a retry after the SDK gave up is billed once
  ✗ recorded usage (tokens)
      customers.cus_demo_a.usage: expected 300, got 550 (+250)
      customers.cus_demo_a.total: expected 0.12, got 0.24 (+0.12)
      → cus_demo_a's excess of 250 equals one event that repeats an earlier quantity seconds later under a new
        identifier: ... If these are retries, the identifier must stay the same across attempts.
```

## What the SDK did, as the tests saw it

Checked with stripe 23.3.0 (Node):

- A lost response, a 503 and a timeout are retried by the SDK itself, with the same `Idempotency-Key`. The recorder
  answers the repeat with the first answer and counts the usage once.
- A 429 is not retried by the SDK. `reportTokens()` retries it.
- When the SDK runs out of attempts, the next attempt carries a new `Idempotency-Key`. Only the event's `identifier`
  then keeps the usage from being counted twice: Stripe refuses it with 400 "An event already exists with
  identifier …", which `reportTokens()` treats as delivered.
- The SDK waits 80 seconds for an answer by default. The tests set `timeout: 1000`, so a request the recorder leaves
  unanswered costs a second.

## What this does not show

- **What Stripe itself would bill.** The recorder is a model of Stripe's meter rules; which of them were measured
  against Stripe is in [docs/recorder-reference.md](../../docs/recorder-reference.md#what-the-recorder-answers).
- **That the meter, price, customer and subscription are right.** stripe-mock checks each request against Stripe's
  API description and answers with a fixture. It keeps no state: the invoice preview is a fixture too, which is why
  the amount is asserted through Kirbege and not read from the preview.
- **Stripe's v2 meter events.** This demo uses the v1 call the guide shows. The recorder records the v2 stream too
  ([docs/recorder-reference.md](../../docs/recorder-reference.md)), and cannot send Stripe's later notice of a v2 event it rejected.

Stripe's guide now tells new integrations to use Metronome rather than Billing Meters. For Metronome's own tutorial
run against the recorder, see [examples/reference-runs](../reference-runs/README.md).

## In your own project

Install the CLI next to your tests (`npm install --save-dev kirbege`), point the Stripe SDK at
`KIRBEGE_RECORDER_URL` as `test/billing.test.mjs` does, and run your test command under `npx kirbege record`.
Without stripe-mock, leave out `--forward`: a call that is not a usage request then gets a 404 that names it.
