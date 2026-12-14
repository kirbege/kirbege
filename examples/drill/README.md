# Drill example: four ways of reporting usage

`kirbege drill` runs your usage reporting through eight scenarios around the end of a billing period, against a
stand-in for your billing provider on your own machine, and compares what each would bill with a run where nothing
failed ([docs/drill.md](../../docs/drill.md)). This example is a small reporter you can drill in a few seconds, with
no account anywhere.

Two customers use one unit a minute. A job runs once an hour and reports their usage in one of four ways, each a
pattern found in real reporting code:

| Pattern | How it reports |
|---|---|
| `growing` | "Units since the last report", under an identifier made from where the last report ended, with no timestamp. "Already exists" is taken as delivered |
| `hourly` | Each finished hour as its own event, dated at the hour, under an identifier made from the hour. A failed send is sent again, unchanged, until the provider has it |
| `hourly-drop` | The same, but an hour whose send fails is given up |
| `hourly-new-id` | The same as `hourly`, but every attempt gets a new identifier |

## Run it

```bash
cd examples/drill
npx kirbege drill --period-start 2026-01-01T00:00:00Z --period-end 2026-02-01T00:00:00Z \
  --out out/growing -- node reporter.mjs growing
```

```
✓ baseline: Nothing fails
  144 requests; 8530 units billed across the period and the next, for 2 customers.
  ✗ Against your own record of usage (out/growing/baseline/ledger.csv): 110 units billed in the next period instead, for 2 customers. With nothing failing, this is how the application sends at the end of a period.

✗ unanswered-run: The provider accepts every request from 2026-01-31T00:00:00Z to 2026-01-31T01:00:00Z and no answer arrives
  120 units not billed, for 2 customers.
  To pass: The next run sends the same events under the same identifiers, so the provider drops them as repeats: nothing twice, nothing lost.
  · check: 2 sends repeated an identifier Stripe already held, carrying more units than the first: 120 units were not counted
```

Try the others (`hourly`, `hourly-drop`, `hourly-new-id`), and the same reporter written for Metronome:

```bash
npx kirbege drill --period-start 2026-01-01T00:00:00Z --period-end 2026-02-01T00:00:00Z \
  --quantity-property units --out out/hourly-metronome -- node reporter.mjs hourly metronome
```

## What each pattern costs

Units out of 8,520 that a scenario bills differently from the run where nothing failed. ✓ is the same bill.
**lost**: on no invoice. **late**: reached the provider after the invoice closed, so on no invoice either.
**twice**: billed twice. **next period**: billed, a period late. "Nothing fails" is the baseline against the
reporter's own record of usage. These are the provider's rules as Kirbege models them, applied to what the
reporter sent: test results, not measured losses.

### On Stripe

| Pattern | Nothing fails | Single requests fail | Outage across the period's end | Long outage | No answer arrives | No answer, last run of the period | Rate limited before the end | The job is down across the end |
|---|---|---|---|---|---|---|---|---|
| `growing` | 110 next period | 180 lost | 120 next period | 360 next period | 120 lost | 120 lost | 120 next period | 600 next period |
| `hourly` | ✓ | ✓ | 240 late | 480 late | ✓ | ✓ | ✓ | 720 late |
| `hourly-drop` | ✓ | 240 lost | 240 lost | 720 lost | ✓ | ✓ | 120 lost | 720 late |
| `hourly-new-id` | ✓ | 60 twice | 240 late | 480 late | 120 twice | 120 twice | ✓ | 720 late |

### On Metronome

| Pattern | Nothing fails | Single requests fail | Outage across the period's end | Long outage | No answer arrives | No answer, last run of the period | Rate limited before the end | The job is down across the end |
|---|---|---|---|---|---|---|---|---|
| `growing` | 110 next period | 180 lost | 120 next period | 360 next period | 120 lost | 120 lost | 120 next period | 600 next period |
| `hourly` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `hourly-drop` | ✓ | 240 lost | 240 lost | 720 lost | ✓ | ✓ | 120 lost | ✓ |
| `hourly-new-id` | ✓ | 60 twice | ✓ | ✓ | 120 twice | 120 twice | ✓ | ✓ |

What the grid says:

- **An identifier must name the usage, not the attempt and not the starting point.** `hourly-new-id` bills an hour
  twice whenever an answer is lost. `growing` loses the growth whenever a report is repeated after more usage has
  arrived: the provider keeps the first event under an identifier and drops the rest, whatever they carry.
- **Date each event when the usage happened.** `growing` sends no time of its own, so anything sent after the period
  ends is billed a period late, with nothing failing at all.
- **A failed send has to be sent again.** `hourly-drop` loses every hour whose send failed.
- **Even the careful pattern can arrive too late.** `hourly` loses nothing, yet after an outage across the end of a
  period its usage reaches Stripe after the invoice has closed: Stripe closes it an hour after the period ends by
  default (measured in test mode), Metronome 24 hours after (from its documentation). A longer grace period at
  Stripe (up to 72 hours, in Billing settings, with `meter.lateArrivalGraceSeconds` set to match in your config)
  turns those cells to ✓. `kirbege assure` finds the same events in production, by name, before the invoice
  closes.

## Before a switch of provider

```bash
npx kirbege migrate drill --from out/hourly --to out/hourly-metronome --map map.csv
```

compares two drills scenario by scenario, in your own customer IDs ([map.csv](map.csv) pairs `cus_a` with
`m_cus_a`). See [docs/drill.md](../../docs/drill.md#before-you-switch-billing-providers).

`packages/cli/test/drill-patterns.test.ts` runs this example and checks both tables.
