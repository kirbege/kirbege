# Find over-billing before the invoice closes

One month of token usage for six customers at 10 USD per million tokens. Five of them are billed for more than
they used, each in a different way, and one was never billed for part of its usage. `kirbege assure` finds all six
and says of each what it rests on.

| File | Layer |
|---|---|
| `ledger.csv` | What the app recorded. `b3` is a failed job (`billable=false`) |
| `recording.jsonl` | What the app sent to Stripe (`kirbege record` format) |
| `provider-usage.csv` | What the Stripe meter counted per customer |
| `invoices.json` | The invoices, normalized (amounts in cents). `creditNotesMinor: 0` says that nothing was credited on them since |
| `kirbege.yml` | The meter, the plan and the files above |

```bash
npx kirbege assure          # from this folder; reads kirbege.yml
```

| Customer | What was planted | Finding | Impact |
|---|---|---|---|
| cus_atlas | A batch job ran again two days later and sent `a1`, `a2` and `a3` under the same identifiers. Stripe enforces an identifier as unique within a rolling 24 hours, so it counted all three again | 3 × confirmed `duplicate_usage` | −25.00 USD |
| cus_birch | `b3`, a failed job your records mark as not billable, was sent and counted | confirmed `non_billable_usage` | −4.00 USD |
| cus_cedar | The invoice charges 12 USD per million tokens; the plan says 10 | confirmed `pricing` | −6.00 USD |
| cus_dune | Stripe counted 5,500,000 tokens; your records and your send log hold 4,000,000 | potential `not_in_ledger` | −15.00 USD |
| cus_elm | A retry of `e2` went out under a new identifier, `e2-retry` | potential `duplicate_usage` | −3.00 USD |
| cus_fir | `f2` (300,000 tokens) was never sent | confirmed `missing_usage` | +3.00 USD |

Totals: **35.00 USD confirmed over-billed, 18.00 USD potentially over-billed, 3.00 USD confirmed not billed.** CI
runs this example and fails if any number changes.

## Why three are confirmed and two are not

A row in your records is evidence that usage happened. A row your records lack is weak evidence that it did not: an
export can be filtered, cut at the edges of the period, or fed by a second sender. So Kirbege confirms an
over-charge only when your own data proves it without assuming the export is complete.

- **cus_atlas, confirmed.** Your records hold `a1` once; the send log shows it sent twice; and Stripe's own count
  is above your records by exactly those tokens. The same identifier counted twice cannot be two different events.
- **cus_birch, confirmed.** Your records say `b3` is not billable, the send log shows it was sent, and Stripe's
  count holds it.
- **cus_cedar, confirmed.** The quantity is right and the price is not the plan's. Nothing about usage is assumed.
- **cus_dune, potential.** Stripe counted more than your records and nothing in the send log explains it. That is an
  over-charge if your records are complete, and a gap in your export if they are not. The finding says so, and its
  advice is to find the usage before crediting anyone.
- **cus_elm, potential.** Two sends with the same customer, quantity and time under two identifiers are most likely
  one event retried. They can also be two real requests, so the match alone does not confirm it.

Acting on a wrong over-billing finding means crediting a customer money they owed. That is why the bar for
"confirmed" is where it is. It includes the invoices: the three are confirmed because `invoices.json` says that nothing
was credited on them since. Read from Stripe instead (`invoices: stripe`), the same findings are potential, since money
can go back in ways the reader does not see (a balance credit, a credit on a later invoice, a dispute).

## With no send log

`totals-only.yml` is the same month without `recording.jsonl`: your export against Stripe's count and the invoices.

```bash
npx kirbege assure -c totals-only.yml
```

Everything Stripe counted above your records is now **potential** (47.00 USD across four customers), because
nothing shows which event it was. Only the price on cus_cedar's invoice is still confirmed. The findings carry
leads where the totals hold one:

- cus_atlas: "the provider counted exactly 2 times the recorded total: every event may have been counted 2 times".
- cus_birch: "your records mark 400000 tokens in the period as not billable, the size of the excess".

A send log is what turns "counted above your records" into "this event, sent twice". Record one with
`kirbege record`, or write it from production ([The production send log](../../docs/revenue-assurance.md#the-production-send-log)).

## When to run it

This example reads a month that has closed, so every fix is a credit. Run before the invoice closes and the report
names the cheaper fix and its deadline:

- **Within 24 hours of the send**, Stripe can cancel a meter event. The advice names the identifier and the time
  the window ends. A run once a day misses that window for most events, so run more often where it matters.
- **After that and before the invoice is finalized**, a meter that adds events up can be corrected with an event of
  the same quantity and the sign reversed. This does not work on a meter that keeps the last or the largest value,
  and Stripe bills a period whose total is below zero as zero.
- **After the invoice**, a credit note or a balance adjustment.

Kirbege writes nothing to Stripe. `--corrections corrections/` writes the files for you to review and send.
