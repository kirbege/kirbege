# kirbege-recorder

Billing assertions in your Python tests. A client and pytest plugin for the
[Kirbege](https://kirbege.com/) recording server, which stands in for Stripe, Metronome, Lago, Orb, OpenMeter
or Polar while your tests run, answers as the provider does, and tells you what the provider would bill. Standard
library only; MIT licensed. Not on PyPI yet: `pip install ./clients/python` from a checkout of the repository.

```ini
# pytest.ini: the plugin starts a recording server for the run (needs Node: npx kirbege)
[pytest]
kirbege_config = billing-tests.yml
```

```python
import pytest

def test_billed_once(kirbege):
    stripe.api_base = kirbege.url                  # this test's own session, as if a fresh Stripe account
    report_usage("cus_a", units=3)
    kirbege.assert_billed({"customers": {"cus_a": {"usage": 3, "total": "0.15"}}})

@pytest.mark.kirbege(lose_responses=[2])           # Stripe takes request 2, but its response is lost
def test_retry_is_billed_once(kirbege):
    stripe.api_base = kirbege.url
    report_usage("cus_a", units=3)
    kirbege.assert_billed({"customers": {"cus_a": {"usage": 3}}, "events": {"duplicate": 1}})
```

A failing assertion shows Kirbege's explanation in the pytest output:

```
E   customers.cus_a.usage: expected 3, got 5 (+2)
E   → cus_a's excess of 2 equals one event that repeats an earlier quantity seconds later under a new identifier ...
```

- **Fixtures.** `kirbege` is the test's session: `url` (the SDK's base URL), `headers` (for SDKs with default
  headers), `assert_billed(expect)`, `assert_sent(count, customer=, outcome=)` (how many usage requests were sent;
  the failure lists them), `expect(expect)`, `bill()`, `requests(customer=, outcome=, limit=)`,
  `unmatched()`, `reset(**faults)` and `set_clock(iso)`. `kirbege_recorder` is the server for the run.
- **Faults.** `@pytest.mark.kirbege(...)` takes `lose_responses`, `fail_requests`, `timeout_requests`,
  `rate_limit_requests` (request numbers, 1 = the test's first usage request), `delay_requests={3: 3600}`,
  `outages=[{"from": iso, "to": iso}]`, `unanswered=[{"from": iso, "to": iso}]` (every answer in the window is
  lost, retries included), `unknown_customers=["cus_gone"]` (refused with 404, as Stripe does) and
  `preset="flaky-network"`.
- **Requests that are not usage requests** fail the test, naming the route they likely meant. Allow them with
  `@pytest.mark.kirbege(allow_unexpected=True)`.
- **The server.** Under `npx kirbege record --config billing-tests.yml -- pytest`, the plugin uses that server
  (`KIRBEGE_RECORDER_URL`, and `KIRBEGE_RECORDER_TOKEN` if set). Otherwise it starts one from
  `kirbege_config` (or `--kirbege-config`), with `kirbege_command` (default `npx --no-install
  kirbege`). To use a container instead, override `kirbege_recorder`: see
  [In a container](https://github.com/Kirbege/kirbege/blob/main/docs/recorder.md#in-a-container).
- **Without pytest.** `Recorder.from_env().session("name")` gives the same methods.

Sessions are named after each test, so tests can run in parallel with pytest-xdist.
