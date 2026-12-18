# Demo: one month at Quillmark, from lost usage to the test that prevents it

Quillmark is a made-up AI writing API on Stripe: $49 a month, 1,000 requests included, then 20¢ each. Its usage
reporter is ordinary application code with a common bug. This demo runs a month of its usage, finds the money it
lost, shows how to recover it before and after the invoice closes, and ends with the CI test that would have
stopped it.

```bash
npm run build
node examples/demo-company/demo.mjs
```

Nothing touches the network. `@kirbege/recorder` plays Stripe, with Kirbege's model of Stripe's ingest rules
(the site's `/providers/` page, or `kirbege providers stripe`, says which rules are verified).
`test/demo.test.ts` runs the whole demo in CI and fails if any number below changes.

## The story

| Act | When | What happens | Numbers |
|---|---|---|---|
| 1 | January | `simulate.mjs` drives `src/usage-reporter.mjs` for four customers. On Jan 20 Stripe accepts one of cus_birch's events but the response is lost, and the reporter retries under a new identifier. From 21:00 UTC on Jan 31 Stripe is unreachable and the reporter gives up on two events. Separately, cus_delta's Stripe price is a stale 30¢. | 11 events reach Stripe; `req_a4` and `req_c3` never do |
| 2 | Feb 1, 00:20 UTC | `kirbege assure` runs forty minutes before Stripe finalizes January (the default one-hour grace period), on draft invoices. | **160.00 USD** confirmed not billed, fixable before the close; 200.00 USD potential (the stale price, to correct in Stripe while the invoice is a draft); 180.00 USD potential (the retry) |
| | | `--corrections out/corrections` writes `resend.jsonl` with the two events and their original identifiers. Kirbege sends nothing. | |
| 3 | Feb 3 | The same run after the invoices are final. | The same 160.00 USD, now only by hand (invoice items); the stale price is 200.00 USD confirmed, to credit |
| 4 | Any pull request | `record-retry.mjs` drives the reporter through the recorder with one lost response; `billing-tests.yml` asserts Stripe bills it once. | Fails on the shipped reporter (usage 2,500, expected 1,600); passes after the one-line fix |
| 5 | Every day | `assure` on a schedule, read-only against the live account; `--upload` sends the report to the hub. | With `KIRBEGE_HUB_URL` and `KIRBEGE_HUB_TOKEN` set, the demo uploads the Feb 3 report |

Why the retry is only **potential**: the second event has a different identifier, so Kirbege matches it to the
original by customer, quantity and time. That is strong evidence, not proof (two identical requests in the same
second are possible), so it is never added to the confirmed amount. The two unsent events are proven by the data, so
they are confirmed, inside the grace hour too: what is missing from Stripe's count does not wait for the invoice. So is
the stale price, once the invoice is issued: on a draft nobody has been charged yet. It is confirmed here because
`data/invoices.json` says nothing was credited since; read from Stripe, over-billing stays potential.

## Files

| File | What it is |
|---|---|
| `src/usage-reporter.mjs` | Quillmark's reporter, with the bug |
| `simulate.mjs` | January: traffic, the lost response, the outage; writes `data/` |
| `data/ledger.csv` | What the app recorded |
| `data/recording.jsonl` | What it sent (the recorder's log) |
| `data/provider-usage.csv` | What the stand-in Stripe counted |
| `data/invoices.json` | The invoices (`draft` during the grace hour, `paid` after; the demo writes both) |
| `kirbege.yml` | The config a daily job would use |
| `record-retry.mjs`, `billing-tests.yml` | The prevention test |
| `demo.mjs` | Runs all five acts and prints them |
