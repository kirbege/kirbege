# Python demo: billing assertions inside the app's own tests

`usage_reporter.py` is ordinary application code: it reports API usage to Stripe Billing Meters and retries on
network errors and 5xx. `test/test_usage.py` is the app's own test suite (stdlib `unittest`). It runs under
`kirbege record`, a local server that stands in for Stripe, and each test:

1. starts a fresh session and injects the failure it is about (`POST /__kirbege/reset`),
2. drives the app code,
3. asks Kirbege what Stripe would bill (`POST /__kirbege/expect`) and asserts on it.

The recorder answers as Stripe does: the retry after a lost response gets HTTP 400, "An event already exists with
identifier …", because Stripe took the first copy, and `usage_reporter.py` treats that 400 after an unanswered
attempt as delivered. Each `reset` starts a new session, and each line of the recording carries its session's label.

`billing-tests.yml` holds only the meter and the plan. In a real project `kirbege import --from stripe` writes it.

```bash
npx kirbege record -o examples/recorder-demo-python/recordings/api-usage.jsonl \
  --config examples/recorder-demo-python/billing-tests.yml -- python3 examples/recorder-demo-python/test/test_usage.py
```

The demo uses only the standard library. With the official SDK, set `stripe.api_base =
os.environ["KIRBEGE_RECORDER_URL"]` instead of passing `api_base`; that works the same (checked with
stripe-python 17.1, including its automatic retry of a lost response).

Introduce one of these common bugs in `usage_reporter.py` and the app's own test run fails, with Kirbege's
explanation in the test output:

| Change | Failing test |
|---|---|
| `identifier = uuid.uuid4().hex` | `test_retry_after_a_lost_response_is_billed_once`: usage 5, not 3 |
| `identifier = request_id` | `test_two_customers_with_the_same_request_id_are_both_billed`: cus_demo_b billed 0 |
| `"timestamp": str(int(self.now() * 1000))` | every test: each event is refused (400), Stripe expects unix seconds |

`test/demo.test.ts` runs exactly these mutations in CI (skipped where python3 is missing).
