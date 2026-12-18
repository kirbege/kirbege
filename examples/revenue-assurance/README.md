# Revenue assurance example

One month of usage for three customers on a $49/month plan: 1,000 requests included, then 20¢ each (10¢ above
10,000). Four faults are planted. `kirbege assure` must find all four, with these amounts.

| File | Layer |
|---|---|
| `ledger.csv` | What the app recorded. `evt_4` is internal usage (`billable=false`) |
| `recording.jsonl` | What the app sent to Stripe (`kirbege record` format) |
| `provider-usage.csv` | What the Stripe meter counted per customer |
| `invoices.json` | The invoices, normalized (amounts in cents). `creditNotesMinor: 0` says that nothing was credited on them since |
| `billing.yml` | The meter and the plan |

```bash
npx kirbege assure -c billing.yml --ledger ledger.csv --recording recording.jsonl \
  --provider-usage provider-usage.csv --invoices invoices.json \
  --start 2026-01-01T00:00:00Z --end 2026-02-01T00:00:00Z
```

| Fault | Finding | Impact |
|---|---|---|
| `evt_3` (500) was never sent | confirmed `missing_usage`, cus_acme | +$100.00: 1,300 → 1,800 units at 20¢ |
| `evt_6` was retried under a new identifier, `retry-9f2c` | potential `duplicate_usage`, cus_bolt | −$180.00: 2,200 → 1,300 units. Potential because the match is on customer, quantity and time |
| cus_bolt's invoice used a stale 30¢ price | confirmed `pricing` | −$120.00: 1,200 billable units at 30¢ instead of 20¢ |
| `evt_7` (1,000) was sent 41 days late and Stripe rejects events older than 35 days | confirmed `delayed_usage`, cus_cove | +$200.00: 1,200 → 2,200 units at 20¢. Confirmed because Stripe's own total (1,200, `evt_8` alone) shows the drop |

Totals: **$300.00 confirmed under-billed, $120.00 confirmed over-billed, $180.00 potentially over-billed.** CI runs
this example and fails if any number changes.

Without `--provider-usage`, the late event stays `potential`: only Kirbege's model of Stripe says it was dropped.
Without `--invoices`, nothing is confirmed: no invoice shows that these customers are charged for usage, with no
discount or prepaid credit that would have covered it. Each finding then says what is not known
([what a confirmed finding needs](../../docs/revenue-assurance.md#what-a-confirmed-finding-needs)). The $120.00
over-billing is confirmed because `invoices.json` says nothing was credited since; with the invoices read from Stripe,
it is potential.
Add `-o report.json`, mark findings `resolved` or `ignored` in it, and pass it back with `--previous report.json` to
track them across runs.

## On a schedule

[scheduled-reconciliation.yml](scheduled-reconciliation.yml) is a GitHub Actions workflow to copy into your own
repository. Every day it reconciles last month against your live Stripe account, read-only (`--usage-from stripe --invoices-from stripe
--allow-live-read` with a restricted `rk_live_` key), and
writes the Markdown report to the job summary. It keeps the previous report so statuses carry over, and opens an
issue when new confirmed discrepancies appear. Read from Stripe, over-billing is never confirmed: it is in the job
summary, and does not open an issue on its own. Replace the export step with your own usage export. Use it only in a
**private** repository: the job summary, issue and cached report contain customer IDs, usage and amounts.
