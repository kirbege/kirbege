# The drill: your usage reporting through seven failures

`kirbege drill` runs your usage reporting through a fixed set of failures placed around the end of a billing
period, and compares what each one bills with a run where nothing failed. The recorder stands in for the provider:
nothing is sent to it, and nothing needs a provider account.

The rule it checks needs no ledger: **for the same usage, every scenario must bill each customer the same units in
the same period as the baseline.** Units in neither period were not billed, extra units were billed twice, and units
that left the period for the next one moved.

What a scenario "bills" is the provider's rules as Kirbege models them, applied to what your application sent.
A drill result is a test result. It is never a measured loss.

## Why these scenarios

They come from running eight open-source projects' own metering code against the recorder. Failures of single
requests (a lost answer, a 503, a rate limit) found nothing in six of them: SDK retries and idempotency keys handle
those. What found something was a failure that lasts longer than the retries, or one at the end of a period:

| Scenario | What happens | Passes when |
|---|---|---|
| `baseline` | Nothing fails | It is what the others are compared with. With a ledger, it is compared with that |
| `request-faults` | Requests 2 to 8: a lost answer, a 503, a timeout, two rate limits, a two-hour delay | Each failed request is sent again under the same identifier; a lost answer does not bill twice |
| `outage-across-period-end` | The provider is down for one run before the period's end and one after | Usage from before the end is still sent, dated when it happened, before the invoice closes |
| `long-outage-across-period-end` | Down for three hours either side (or two runs, if that is longer) | Nothing is dropped when the outage outlasts the retries |
| `unanswered-run` | For one run, a day before the end, the provider accepts everything and no answer arrives | The next run sends the same events under the same identifiers, and the provider drops them as repeats |
| `unanswered-at-period-end` | The same for the last run of the period | As above, and the usage stays in its period |
| `rate-limited-at-period-end` | Every request in the last run of the period gets 429 | Rate-limited requests are retried later and dated when the usage happened |
| `job-down-across-period-end` | Your own job does not run from five hours before the end to six after | It sends what it missed, dated when it happened |

`--every` says how often your job runs (default `1h`); the windows are sized to hold at least one run.
`kirbege drill --period-start … --period-end … --list` prints the scenarios with their exact times.

## Your command

The drill runs your command once per scenario. The command must:

1. **Send usage to the recorder.** Point the billing SDK's base URL at `KIRBEGE_RECORDER_URL`
   ([recorder.md](recorder.md) shows how for each SDK and language).
2. **Simulate the days around the end of the period**, the same way every time: feed the same usage, run your
   reporting job on its schedule, and keep the recorder's clock in step with yours
   (`PUT $KIRBEGE_RECORDER_URL/__kirbege/clock` with `{"now": "<ISO>"}` before each run of the job). Two days
   before `KIRBEGE_DRILL_PERIOD_END` to one day after is enough for an hourly job.
3. **Leave the job idle** between `KIRBEGE_DRILL_DOWN_FROM` and `KIRBEGE_DRILL_DOWN_TO` when they are set,
   while usage goes on. Only `job-down-across-period-end` sets them; if requests arrive inside the window, the drill
   reports that scenario as not run.
4. **Exit 0.** A failing command is a scenario that was not run.

Optionally, write your own record of the usage you fed to `$KIRBEGE_DRILL_DIR/ledger.csv` (columns `customer`,
`quantity`, `timestamp`). The baseline is then compared with it: this is where usage that is sent after the period
ended, with nothing failing, shows up. If your command sends more than one meter, add an `event_name` column: each
meter the ledger names is compared with it, and one it does not name is compared with the baseline only.

The command does not choose the faults. It may reset the recorder to start clean
(`POST /__kirbege/reset`): under the drill a reset keeps the scenario's faults.

```sh
kirbege drill --period-start 2026-01-01T00:00:00Z --period-end 2026-02-01T00:00:00Z \
  --every 1h -c billing.yml -- npm run test:billing-drill
```

`-c` is optional. With it the meter's own settings apply: its aggregation, a time window, and above all
`lateArrivalGraceSeconds`, the time your account leaves between the end of a period and its invoice (Stripe: one
hour by default, up to 72).

A complete example of a command, in 80 lines of JavaScript, is [examples/drill](../examples/drill/README.md): one
reporter with four ways of reporting usage, each drilled on Stripe and on Metronome, with a table of what every
scenario costs each of them.

## The result

```
✓ baseline: Nothing fails
  144 requests; 8530 units billed across the period and the next, for 2 customers.
  ✗ Against your own record of usage (drill/baseline/ledger.csv): 110 units billed in the next period instead,
    for 2 customers. With nothing failing, this is how the application sends at the end of a period.

✗ unanswered-run: The provider accepts every request from 2026-01-31T00:00:00Z to 2026-01-31T01:00:00Z and no answer arrives
  120 units not billed, for 2 customers.
  To pass: The next run sends the same events under the same identifiers, so the provider drops them as repeats: nothing twice, nothing lost.
  · check: 2 sends repeated an identifier Stripe already held, carrying more units than the first: 120 units were not counted
```

- `--out` (default `drill/`) holds `drill.json`, `drill.txt`, and one recording per scenario
  (`unanswered-run.jsonl`). Each recording holds everything the application tried, failed requests included.
- The `· check:` lines are what [`kirbege check`](recorder.md#check-a-recording-on-its-own) found in that
  scenario's recording: usually the reason for the difference. Run it on the file for the examples.
- Exit code 1 when a scenario differs from the baseline, the baseline differs from your ledger, or a scenario could
  not be run. `--fail-on never` turns that off.
- `--scenario <name>` (repeatable) runs only those beside the baseline.
- `drill.json` and `drill.txt` are rewritten after every scenario, so a drill you stop keeps what it found.
- A scenario takes as long as your command does. A reporter that retries a failing provider in real time (an SDK
  that waits between tries) makes the outage scenarios slow: shorten its waits for the drill, or run those
  scenarios apart with `--scenario`.

## If your application reports a running total

Many reporting jobs do not send each use. Every run they count a customer's usage so far (this hour, this day or
this billing period) and send that figure. A failure then loses or moves usage in ways single events do not, and
which way depends on how the total is sent. Pass `-c` with the meter's settings so the drill bills as your meter
does.

| How the total is sent | What the provider keeps | What the drill shows when it goes wrong |
|---|---|---|
| The total for the period so far, to a meter that keeps the last value (`meter.aggregation: last`) | The last value to arrive in the billing period | `job-down-across-period-end` and the two period-end scenarios: the last total the provider holds is from before the failure, and what was used after it is on no bill for that period. A total sent after the end and dated when it was sent counts in the next period, not in the one it measures |
| The total for the hour or day so far, to a Stripe meter with a time window (`meter.eventTimeWindow: hour` or `day`) | One event per customer in each UTC hour or day, the last to arrive, added up | An outage that outlasts a window leaves that window at its last total before the outage. A total that arrives after the period's invoice is final replaces the value in the meter and reaches no invoice (measured in test mode: [stripe-verification.md](stripe-verification.md)) |
| The total so far under one identifier per customer and window (for example `cus_a-2026-01-31`), to a meter that adds events up | The first event under the identifier; every later one is refused as a repeat | `unanswered-run`: the provider holds the first amount, the application believes nothing was sent, and the next run sends a larger amount under the same identifier. It is refused, and the growth is not billed if the application takes "already exists" as delivered |

To pass:

- **A meter that keeps the last value.** Send the final total of a period before its invoice closes, dated inside
  the period, also after a failed run. Start the count where the provider starts the period (the subscription's
  current period start), not at a date the application works out: where the two differ, the total falls in the
  middle of the provider's period and the usage counted before it is on no bill. `kirbege check` reports that
  as a running total that fell.
- **A meter with a time window.** Send each window's last total again after a failure, dated inside that window,
  before the invoice closes.
- **One identifier per window.** Record the amount before sending it. On a retry send that same amount, and send
  what was used since under a new identifier.

The `· check:` lines name these: a send repeated under an identifier the provider already held with more units, a
running total that fell, events on a windowed meter replaced by another value. An application that works out
billing periods itself should also be drilled on a period that follows a short month, with a subscription anchored
on the 29th to the 31st.

## Before you switch billing providers

A drill needs no account at the provider, so the reporting you have written for a new provider can be drilled before
it sends a real event. Drill both, over the same period and the same usage, then compare the two results:

```bash
npx kirbege drill --period-start 2026-01-01T00:00:00Z --period-end 2026-02-01T00:00:00Z \
  -c stripe.yml --out drill-stripe -- npm run billing-drill:stripe
npx kirbege drill --period-start 2026-01-01T00:00:00Z --period-end 2026-02-01T00:00:00Z \
  -c metronome.yml --out drill-metronome -- npm run billing-drill:metronome
npx kirbege migrate drill --from drill-stripe --to drill-metronome --map migration-map.csv
```

```
Drill parity · Stripe → Metronome · billing period 2026-01-01T00:00:00Z to 2026-02-01T00:00:00Z

✓ baseline: Nothing fails
  With nothing failing, both bill the same.

✗ rate-limited-at-period-end: Every request from 2026-01-31T23:00:00Z to 2026-02-01T00:00:00Z is answered 429
  Against Stripe, Metronome has 120 units not billed, for 2 customers. Stripe billed this scenario the same as its
  baseline: this is new with the switch.

✓ outage-across-period-end: The provider is down from 2026-01-31T23:00:00Z to 2026-02-01T01:00:00Z, across the end of the period
  Metronome bills this scenario the same as its baseline; Stripe did not. Against Stripe, Metronome has 240 units
  billed beyond what Stripe billed, for 2 customers.
```

For each scenario the new reporting must bill each customer the same units in the same period as the old one.

- **Same**: both bill the same. When both also differ from their own baseline, the new reporting has carried the
  old one's weakness over, and the line says so.
- **New with the switch**: the old reporting came through this failure and the new one does not.
- **Better**: the new one comes through a failure the old one did not. That can be the code, or the provider's
  rules: the last example above is the same code on both. By default Stripe closes the invoice an hour after the
  period ends (measured) and Metronome 24 hours after (from its documentation), so usage held back by a two-hour
  outage is on Metronome's invoice and not on Stripe's.
- **Billed differently** and **not compared** (a scenario one side did not run) fail the comparison too.

It exits 1 unless every scenario is the same or better. `--map` is the CSV [`customers --from <old> --to <new>`](migrations.md) writes
(your ID, the old provider's, the new one's); without it customer IDs are compared as they are. When the two sides
name several meters differently, pair them with `--meter <old name>=<new name>`. Works for the providers the
recorder stands in for: Stripe, Metronome, Lago, Orb, OpenMeter and Polar.

This comes before the parallel run, and does not replace it: [`migrate compare`](migrations.md) checks real invoices
from both providers once both are running. Give it both drills (`--drill-from`, `--drill-to`) and its sign-off
report carries this comparison as a section, "Reporting under failure", and passes only when both do.

## In your pipeline

Run the drill where you test the reporting code, and let the pipeline say what it found. `-f markdown -o` writes
the scorecard as a table: one row a scenario, units added up over customers, no customer ID.

**GitHub Actions.** The [Kirbege action](../packages/github-action/README.md) puts the scorecard in the job
summary and in one pull request comment that it keeps up to date, and fails the check when a scenario differs:

```yaml
- run: npx kirbege drill --period-start 2026-01-01T00:00:00Z --period-end 2026-02-01T00:00:00Z
       --out drill --fail-on never -- npm run test:billing-drill
- uses: Kirbege/action@v1
  with:
    drill-result: drill
```

**GitLab CI.** The drill's own exit code gates the job; the Markdown and the recordings are kept as artifacts:

```yaml
billing-drill:
  script:
    - npx kirbege drill --period-start 2026-01-01T00:00:00Z --period-end 2026-02-01T00:00:00Z
      --out drill -f markdown -o drill/scorecard.md -- npm run test:billing-drill
  artifacts:
    when: always
    paths: [drill/]
```

**Slow scenarios.** A billing SDK that retries by itself waits in real time between tries, so an outage of
simulated hours can take minutes of real ones. During the drill's outage windows the recorder therefore answers
with `Stripe-Should-Retry: false`, which Stripe's SDKs obey: each failed call returns at once, and your own job's
retrying, which is what the drill tests, is untouched. Single failed requests (`request-faults`) are answered as
Stripe would, so the SDK's retry still recovers them. In the two "no answer arrives" scenarios a request from a
client that is not a Stripe SDK (`fetch`, curl, an HTTP library) has its connection dropped with no answer at all.
For a Stripe SDK the answer begins
and the connection breaks before it is complete: your application gets the same connection error as from a
connection that was dropped outright, and Stripe's SDKs do not send the request again by themselves (measured on
stripe-python: five events took 5 to 6 seconds before, and under 20 milliseconds now). stripe-node is answered
differently, because before version 23 it never returns from a broken-off answer: it gets a complete answer it
cannot read, and reports its API error ("Invalid JSON received from the Stripe API") in about 15 milliseconds
(measured on 17.7 to 23.3). An application on stripe-node that treats an API error and a connection error
differently should also be drilled with `--sdk-retries`, which turns all of this off.

## Keep each drill in the hub

```bash
npx kirbege drill --period-start … --period-end … --upload -- npm run billing-drill
```

With `--upload` (and `KIRBEGE_HUB_URL` with a project token, or a CI job the project trusts, as for
`assure --upload`) the drill's scorecard is kept under the project's **Reporting drills**: when it ran, the commit
and branch (from GitHub Actions or GitLab CI), and each scenario's verdict. Run it in the pipeline that tests your
usage reporting and the list shows that each release was put through the same failures.

Only the scorecard is sent: scenario names and titles, verdicts, request counts, the units that differed added up
over customers, how many customers, and the titles of what `check` found. No customer ID, event, recording, file
path or ledger leaves your machine, and the hub drops any other field it is sent. `GET /api/v1/drills` reads them
back.

Each drill's page says what got worse since the drill before it on the same branch: a scenario that billed the
same as its baseline and no longer does, or one that no longer runs. When that happens the hub also tells the
organization, through the channels it already uses for alerts (email, Slack, a webhook). The message says it is a
test result.

## What it does not show

- **Whether your usage is counted correctly to begin with.** The baseline is trusted unless you write a ledger.
- **The provider itself.** Its rules are Kirbege's model of them ([providers.md](providers.md) says what is
  measured and what is taken from documentation). After a drill, `kirbege assure` on real data is the check.
- **Periods that are not the one you gave.** An application that works out billing periods itself should be
  drilled on a period that follows a short month, with a subscription anchored on the 29th to the 31st.
- **Failures inside your own system**, such as a database write that fails after the provider accepted the usage.
  `unanswered-run` reaches the same state from outside for most reporters; it cannot fail your database.
