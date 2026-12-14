# GitLab CI

[`.gitlab-ci.yml`](.gitlab-ci.yml) has two jobs:

- **`billing-tests`**, on every merge request. Your test suite runs under `kirbege record`, which stands in for
  the billing provider and injects the failures usage reporting meets in production (`--faults flaky-network`: a
  lost response, a 503, a timeout, two 429s and a two-hour delay). `kirbege run billing-tests.yml` then checks
  what the provider would bill for what your code actually sent, and GitLab shows the result as a JUnit test
  report on the merge request. No keys are needed: nothing reaches a provider.
- **`revenue-assurance`**, on a pipeline schedule. It reconciles the closing period against the live provider,
  read-only, writes the corrections pack and a Markdown summary as artifacts (nothing is sent), and uploads the
  report to the hub for history and alerts.

Other presets: `lost-response`, `server-error`, `timeout`, `rate-limited`, `late-delivery`. For a fault at a given
time, such as an outage over the end of a period, use `--outage 2026-01-31T21:00:00Z/2026-02-01T00:00:00Z` with the
recorder's clock (`PUT /__kirbege/clock`). See `examples/demo-company` for the same failures end to end.
