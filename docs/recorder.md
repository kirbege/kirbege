# Recorder: test what your app actually sends

The recorder stands in for a billing provider while your test suite runs, so billing assertions can live next to the code that produces usage, in any language. In production, the same package writes a send log and a usage ledger that `assure` matches event by event ([Revenue assurance](revenue-assurance.md#getting-the-data-in)).

Hand-written events test your billing rules. Recorded events test your **code**. The recommended setup puts the
billing assertions in your app's own tests, next to the code that produced the usage, in any language.

`kirbege record` starts a local server that stands in for your billing provider. Run your tests under it, with
the SDK's base URL pointed at it, and give it the file holding your meter and plans:

```bash
npx kirbege record --config billing-tests.yml -- pytest
```

The requests are written to `recordings/usage.jsonl` (`-o` names another file). The command gets
`KIRBEGE_RECORDER_URL` (default `http://127.0.0.1:12111`). Set the SDK's base URL from it:

| SDK | Setting |
|---|---|
| Node | `const u = new URL(url); new Stripe(key, { host: u.hostname, port: u.port, protocol: 'http' })` · `new Metronome({ baseURL: url })` |
| Python | `stripe.api_base = url`, or with a client object `StripeClient(key, base_addresses={"api": url})` · `Metronome(base_url=url)` |
| Ruby | `Stripe.api_base = url` |
| Go | `stripe.GetBackendWithConfig(stripe.APIBackend, &stripe.BackendConfig{URL: stripe.String(url)})` |
| Java | `Stripe.overrideApiBase(url)` |
| PHP | `new \Stripe\StripeClient(['api_key' => $key, 'api_base' => $url])` |

It records these requests, and tells the providers apart by path and body:

| Provider | Request | `meter.profile` |
|---|---|---|
| Stripe | `POST /v1/billing/meter_events`, `POST /v1/billing/meter_event_adjustments` | `stripe` |
| Metronome | `POST /v1/ingest` (a bare array) | `metronome` |
| Orb | `POST /v1/ingest` (`{ "events": [...] }`) | `orb` |
| Lago | `POST /api/v1/events`, `POST /api/v1/events/batch` | `lago` |
| OpenMeter | `POST /api/v1/events` (CloudEvents) | `openmeter` |
| Polar | `POST /v1/events/ingest` | `polar` |

Stripe's v2 meter event stream is recorded too. The exact requests, replies and limits for each provider are in the
[recorder reference](recorder-reference.md).

Then a test injects the failure it is about, drives your code, and asks what the provider would bill:

```python
def test_retry_after_a_lost_response_is_billed_once(self):
    post("/__kirbege/reset", {"loseResponses": [2]})        # Stripe accepts request 2; the response is lost
    reporter.record_request("cus_a", "r1", units=1)
    reporter.record_request("cus_a", "r2", units=2)
    result = post("/__kirbege/expect", {"expect": {"customers": {"cus_a": {"usage": 3, "total": "0.15"}}}})
    assert result["passed"], result["report"]
```

A failure appears in your normal test output with Kirbege's explanation:

```
✗ test_retry_after_a_lost_response_is_billed_once (api)
    customers.cus_a.usage: expected 3, got 5 (+2)
    → cus_a's excess of 2 equals one event that repeats an earlier quantity seconds later under a new
      identifier: ... If these are retries, the identifier must stay the same across attempts.
```

The control endpoints a test uses most:

| Endpoint | Purpose |
|---|---|
| `POST /__kirbege/reset` | Start a fresh session, as if against a new account, with the failures this test is about |
| `POST /__kirbege/expect` | Compare what the provider would bill with what the test expects |
| `GET /__kirbege/bill` | What each customer would be billed so far, and why any event was not counted |

Every endpoint and its options, the failures you can inject, sessions for tests that run in parallel, several meters,
and requests that are not usage: [recorder reference](recorder-reference.md).

## What the recorder answers

A request the provider would refuse gets the provider's refusal, so your error handling runs in the test too. The
reply and the bill come from the same rules, so they agree. The recorder is a model of the provider, not the
provider: what each provider refuses, on what evidence, and what a passing test does not prove are in the
[reference](recorder-reference.md#what-the-recorder-answers).

## In your test framework

Like a mock server's test extension, these give each test a fresh session, faults per test, and assertions that fail
with Kirbege's explanation.

**pytest.** The `kirbege-recorder` package ([clients/python](../clients/python/README.md); standard library only;
not on PyPI yet, so `pip install ./clients/python` from a checkout). The plugin starts a recording server for the run, on a free port, from the scenario file in your
pytest ini, or uses the one the run is under (`npx kirbege record -- pytest`):

```ini
[pytest]
kirbege_config = billing-tests.yml
```

```python
import pytest

def test_billed_once(kirbege):
    reporter = UsageReporter(api_base=kirbege.url)   # this test's session; or stripe.api_base = kirbege.url
    reporter.record_request("cus_a", "r1", units=3)
    kirbege.assert_billed({"customers": {"cus_a": {"usage": 3, "total": "0.15"}}})

@pytest.mark.kirbege(lose_responses=[2])              # the faults this test is about
def test_retry_after_a_lost_response(kirbege):
    ...
    assert [r["outcome"] for r in kirbege.requests()] == ["recorded", "lost", "refused"]
```

`kirbege.assert_sent(1, customer="cus_a")` checks how many usage requests the test sent (optionally with an
`outcome`), like a mock server's `verify(exactly(1), ...)`; when the count is wrong it lists every request the test
sent. Sessions are named after the test, so tests can run in parallel (pytest-xdist). A test whose code sent a request that
is not a usage request fails, naming it and the route it likely meant; `@pytest.mark.kirbege(allow_unexpected=True)`
allows it. `kirbege.headers` names the session in a header, for SDKs that take default headers. The plugin runs
the CLI with `npx --no-install kirbege`; `kirbege_command` changes that.

**Go.** The `github.com/Kirbege/kirbege/clients/go` package ([clients/go](../clients/go/README.md); standard
library only; `go get github.com/Kirbege/kirbege/clients/go@v0.2.0`). `Main` starts a recording server for the run from the
scenario file, or uses the one the run is under (`npx kirbege record -- go test ./...`):

```go
func TestMain(m *testing.M) {
	os.Exit(kirbege.Main(m, kirbege.ServerOptions{Config: "testdata/billing-tests.yml"}))
}

func TestRetryAfterALostResponse(t *testing.T) {
	s := kirbege.Start(t, kirbege.WithFaults(kirbege.Faults{LoseResponses: []int{1}}))
	reportUsage(s.URL(), "cus_a", "r1", 3)                     // this test's session
	s.AssertBilled(t, kirbege.Expect{"customers": kirbege.Expect{"cus_a": kirbege.Expect{"usage": 3}}})
	s.AssertSent(t, 2, kirbege.Filter{Customer: "cus_a"})
}
```

Sessions are named after the test, so `t.Parallel()` is fine. A test whose code sent a request that is not a usage
request fails at cleanup, naming the route it likely meant; `kirbege.AllowUnexpected()` allows it.

**Node (Vitest, Jest, Mocha, node:test).** In process, no server. Pass your framework's `beforeEach`:

```ts
import { beforeEach } from 'vitest';
import { useRecorder } from '@kirbege/recorder';

const billing = useRecorder({ file: 'recordings/usage.jsonl', config: 'billing-tests.yml' }, { beforeEach });

it('bills a retried request once', async () => {
  billing.reset({ loseResponses: [2] });
  const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient(billing.fetch) });
  await reportUsage(stripe);
  billing.assertBilled({ customers: { cus_a: { usage: 3 } } });   // throws BillingAssertionError with the report
  billing.assertSent(3, { customer: 'cus_a' });                    // how many usage requests were sent for cus_a
});
```

A request that is not a usage request makes the SDK call reject, naming the route it likely meant (or pass
`fallback` to answer it).

Underneath, `createRecorder` is the same without the hooks: give its `fetch` to the SDK and assert in the same test:

```js
import { createRecorder } from '@kirbege/recorder';
import { loadTestFile } from '@kirbege/core';

const recorder = createRecorder({ file: 'recordings/usage.jsonl', billing: { file: loadTestFile('billing-tests.yml') } });
const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient(recorder.fetch) });

recorder.reset({ loseResponses: [2] });
await reportUsage(stripe);
const result = recorder.expect({ customers: { cus_a: { usage: 3 } } });
assert.ok(result.passed, result.report);
```

`recorder.bill()` returns what each customer would be billed; `reset(faults, session)`, `bill(options, session)` and
`expect(expectation, options, session)` take a session name for parallel tests, and requests name theirs with the
`X-Kirbege-Session` header.

**Any other language.** The endpoints are the whole interface: reset in your test setup, assert on `passed` from
`/__kirbege/expect` and print `report`, and check `/__kirbege/requests/unmatched` in teardown.

## In a container

For suites that should not need Node, the recording server runs as a container. Build it from the repository root:

```bash
docker build -f packages/recorder/Dockerfile -t kirbege-recorder .
docker run --rm -p 127.0.0.1:12111:12111 -e KIRBEGE_RECORDER_TOKEN=<16 or more characters> \
  -v "$PWD/billing-tests.yml:/config/billing-tests.yml:ro" -v "$PWD/recordings:/recordings" kirbege-recorder
```

Inside the container it listens on 0.0.0.0, so the control endpoints need the token (`Authorization: Bearer
<token>`); without one it does not start, unless you pass `--allow-remote-control` for a network that is itself
private. Arguments after the image name go to `kirbege record` (`--faults flaky-network`). The scenario file is
read from `/config/billing-tests.yml` when mounted (`KIRBEGE_CONFIG` changes the path); the recording goes to
`/recordings/usage.jsonl`, which must be writable by the image's user (uid 1000). The health check calls
`/__kirbege/health` with the token (with Podman, build with `--format docker`, or the health check is dropped).
`scripts/verify.sh recorder-image` builds the image and checks all of this. The pytest plugin uses it with
`KIRBEGE_RECORDER_URL` and
`KIRBEGE_RECORDER_TOKEN` set.

With [Testcontainers](https://testcontainers.com/) in Python, override the plugin's server fixture in `conftest.py`
(checked with testcontainers 4.15):

```python
import os, secrets
import pytest
from kirbege_recorder import Recorder
from testcontainers.core.container import DockerContainer
from testcontainers.core.wait_strategies import HttpWaitStrategy

@pytest.fixture(scope="session")
def kirbege_recorder():
    token = secrets.token_hex(16)
    container = (
        DockerContainer("kirbege-recorder")
        .with_env("KIRBEGE_RECORDER_TOKEN", token)
        .with_volume_mapping(os.path.abspath("billing-tests.yml"), "/config/billing-tests.yml", "ro")
        .with_exposed_ports(12111)
        .waiting_for(HttpWaitStrategy(12111, "/__kirbege/health").with_header("Authorization", f"Bearer {token}"))
    )
    with container:
        yield Recorder(f"http://{container.get_container_host_ip()}:{container.get_exposed_port(12111)}", token)
```

In other languages, Testcontainers' generic container does the same: expose 12111, set the token, mount the scenario
file, and wait for `/__kirbege/health` with the `Authorization` header.

## Check a recording on its own

`kirbege check <recording>` reads the file with no ledger and no provider, and lists what in the way the usage
was sent loses, doubles or moves usage:

| Level | What it finds |
|---|---|
| problem | A send repeated under an identifier the provider already held, with more units than the first (the growth is not counted). A send that was refused, or that a fault of the recorder kept out, and never arrived afterwards. In a production send log, a send the provider failed (a 5xx) or left unanswered, with no later send of it accepted: counted only if the provider took it before failing, which the log does not say. An event dated in a billing period that arrived after its invoice closed. On a meter that keeps the last value: a running total that fell |
| risk | Events with no identifier, or no time of their own. An identifier reused for other usage. An identifier sent again three times or more after the provider held it (the application takes "already exists" for a failure). On a meter that keeps one event per hour or day: events replaced by another value |
| note | Events that arrived after their period ended and inside the grace period, with the margin. Failed sends with no identifier |

```sh
kirbege record --keep-failed -o recordings/usage.jsonl -- npm test
kirbege check recordings/usage.jsonl -c billing.yml --period-end 2026-02-01T00:00:00Z
```

- `--keep-failed` makes `record` also write the requests a fault kept from the provider, marked
  `"outcome":"failed"`. Without them a send that failed and was dropped cannot be told from one that was never made.
- `-c` gives the meter's settings (aggregation, a time window, the grace period) and the payload keys.
- `--period-end` (repeatable) gives your billing periods. Without it, calendar months in UTC are taken, and the
  result says so.
- Exit code 1 when a problem is found; `--fail-on risk` or `--fail-on never` changes that. `-o` writes JSON.

It reads the provider's answer where the file holds one, and otherwise the provider's rules as Kirbege models
them: a problem is a test finding, never a measured loss. It says how usage was sent, not whether all of it was;
for that, compare with your own records (`kirbege assure`). A production send log in the same format can be
checked the same way.

## Which tool for which question

| Question | Use | What it reads | What it cannot tell you |
|---|---|---|---|
| Are my billing rules and prices what I think they are? | A scenario with hand-written `events` (`kirbege run`) | The events you wrote | Whether your code sends those events |
| Does my code send the right usage, and survive retries, outages and lost responses? | The recorder (`kirbege record`, or `createRecorder`) | What your app really sent in its tests | Whether the real provider agrees with the model, and what happens in production |
| Did production usage reach the provider and the invoice? | `kirbege assure` with the usage ledger, the send log and the provider's own count | Production records and read-only provider data | Why your code sent what it sent |

Scenarios and recordings are judged by one engine, so a rule learned from one holds in the other. Hand-written
scenarios stay the right place for pricing rules and for provider behaviour your tests cannot produce on demand (a
late event at a period boundary, a price change mid-period).

Examples with three bugs each catches: [examples/recorder-demo-python](../examples/recorder-demo-python/README.md)
(assertions in the app's own tests) and [examples/recorder-demo](../examples/recorder-demo/README.md) (Node, scenario
file). With the official Stripe SDK: [examples/stripe-guide](../examples/stripe-guide/README.md) runs Stripe's
pay-as-you-go guide against the recorder, with every other call of the guide forwarded to stripe-mock.
