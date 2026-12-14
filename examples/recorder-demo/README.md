# Recorder demo: test what your app actually sends

`src/usage-reporter.mjs` is ordinary application code: it reports API usage to Stripe Billing Meters and
retries on network errors and 5xx. `record.mjs` is the app's own test. It drives that code through
`@kirbege/recorder`, with two faults injected (a lost response after Stripe accepted the request, and a
503), and records every meter event the app sent. `billing-tests.yml` asserts what Stripe would bill for them.

```bash
node examples/recorder-demo/record.mjs
npx kirbege run examples/recorder-demo/billing-tests.yml
```

The recorder answers as Stripe does. The retry after the lost response gets HTTP 400, "An event already exists with
identifier …", because Stripe took the first copy; the app treats that 400 after an unanswered attempt as delivered.
Any other refusal is logged and the request is served anyway, as a request handler would: that is how usage is lost
without anyone noticing, and what the billing assertions catch.

Introduce one of these common bugs in `src/usage-reporter.mjs` and the run fails, explaining why:

| Change | Result |
|---|---|
| `const identifier = crypto.randomUUID();` | The retry after the lost response is billed twice (usage 8, not 6) |
| `const identifier = requestId;` | Identifiers are account-wide, so cus_demo_b's event is refused (400) and its usage is dropped |
| `timestamp: String(now().getTime())` | Every event is refused (400): Stripe expects unix seconds |

`examples/recorder-demo/test/demo.test.ts` runs exactly these mutations in CI.

For apps in other languages, see [the Python version](../recorder-demo-python/README.md), which uses `kirbege record`.
