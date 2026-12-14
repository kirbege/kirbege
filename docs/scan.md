# Find usage Stripe counted and did not bill: `kirbege scan`

One command, no config and no usage export. `scan` reads a Stripe account with GET requests only, and compares each
metered line on your finalized invoices with what the meter counted over that line's period.

## Run it

```bash
STRIPE_SECRET_KEY=<key> npx kirbege scan
```

- **Test mode:** any test key works as it is.
- **A live account:** create a restricted key with **Read** on Billing Meters, Invoices, Prices and Customers, and
  nothing else, and add `--allow-live-read`. A live secret key is always refused, and anything but a GET is refused
  before it is sent. Nothing is sent to Kirbege.

A first scan covers invoices finalized in the past year. `--days 35` covers the last month, for a daily or monthly
run.

## What it reports

An example of the output (made-up figures):

```
Stripe scan · invoices finalized 2025-12-12 to 2026-12-12 · LIVE, read-only
214 invoices, 388 metered lines compared with what the meter counted (931 read requests).

Counted by Stripe but not billed, confirmed: $1,240.00
Counted but not billed, potential: $80.00 (not added to the confirmed amount)
```

- **Confirmed:** the meter counted more for a line's period than the invoice billed. Both figures are Stripe's own.
  The usual cause is usage that reached Stripe after the invoice was finalized: Stripe counts it and bills it on no
  invoice.
- **Potential:** the same where the line's period does not fall on whole minutes (meter totals are read by whole
  minutes, so the first and last minute may hold a neighbouring period's events), and an invoice that billed more
  than the meter now counts (check before crediting). It is never added to the confirmed amount.
- **To investigate:** a meter that went silent, where a customer is still invoiced for a price whose meter stopped
  counting. It carries no amount, because nothing was counted to price.
- **Not compared:** lines the scan cannot check (a price that transforms the quantity, a meter that keeps the last
  value) are listed, never guessed.

The invoices are final, so a shortfall is billed by hand, if your terms allow. Kirbege changes nothing.

## Options

| Option | What it does |
|---|---|
| `--days <n>` | Scan invoices finalized in the last n days (default 365) |
| `--drafts` | Instead of scanning, list Stripe's draft invoices and the time left before Stripe finalizes each. Until then, usage for the period can still be billed the normal way |
| `--json` | Print the result as JSON |
| `--upload` | Send the findings to the hub, one report per currency. Never the key |
| `--test-clock <id>` | Test mode: scan the customers on this test clock, at the clock's time |
| `--max-invoices <n>` | Stop after this many invoices |

The exit code is 1 when a confirmed finding is open, so a scheduled scan can fail a job.

## What it cannot see

`scan` checks one link of the chain: what Stripe counted against what it invoiced. Usage your application never
sent, or that Stripe refused, is invisible to it. Only your own records show that. To check the whole chain, export
your usage and run [`kirbege assure`](assure.md).
