# Find usage Stripe counted and did not bill: `kirbege scan`

One command, no config and no usage export. `scan` reads a Stripe account with GET requests only, and compares each
metered line on your finalized invoices with what the meter counted over that line's period.

## Run it

```bash
STRIPE_SECRET_KEY=<key> npx kirbege scan
```

- **Test mode:** any test key works as it is.
- **A live account:** create a restricted key with **Read** on Billing Meters, Invoices, Prices, Customers
  and Subscriptions, and nothing else, and add `--allow-live-read`. A live secret key is always refused, and anything but a GET is refused
  before it is sent. Nothing is sent to Kirbege.

A first scan covers invoices finalized in the past year. `--days 35` covers the last month, for a daily or monthly
run.

## What it reports

An example of the output (made-up figures):

```
Stripe scan · invoices finalized 2025-12-12 to 2026-12-12 · LIVE, read-only
214 invoices, 388 metered lines compared with what the meter counted (931 read requests).

Counted by Stripe but not billed, confirmed: 1240.00 USD
Counted by Stripe but not billed, potential: 80.00 USD (not added to the confirmed amount)
Billed more than the meter now counts, potential: 15.00 USD (check before crediting)
```

- **Confirmed:** the meter counted more for a line's period than the invoice billed. Both figures are Stripe's own.
  The usual cause is usage that reached Stripe after the invoice was finalized: Stripe counts it and bills it on no
  invoice.
- **Potential:** the same where the line's period does not fall on whole minutes (meter totals are read by whole
  minutes, so the first and last minute may hold a neighbouring period's events), and an invoice that billed more
  than the meter now counts. Check that one before crediting: the scan reads the credit notes on an invoice, and no
  refund made without one, balance credit or dispute. So is any difference at a volume price, where more units can cost less. So is any difference on a line the invoice takes a discount off:
  amounts are at the price on the line, before discounts, billing credit and tax, and the discount may cover this usage
  too. So is one on a line that charges nothing: a discount or credit that would have covered the usage does not show on
  it. And so is one on an invoice the customer's billing credit paid part of: had the usage arrived on time, the credit
  may have paid for it, so check what was left of it before billing (credit does not pay for an invoice item). A
  potential amount is never added to the confirmed one. Where credit notes on the invoice have given money back, an
  over-billing says how much: check that it was not for this before crediting again.
- **Not billed and billed too much are never added together or netted**, nor is confirmed with potential. Each has its
  own line, for each currency. Under volume pricing more units can cost less, so a customer billed for too few units
  can have been charged too much: the line then says what was charged, not what was counted.
- **A price sold in several currencies** is read in the invoice line's own. Where the price has no amount in that
  currency, the difference is reported without one.
- **To investigate:** a meter that went silent, where a customer is still invoiced for a price whose meter stopped
  counting. It carries no amount, because nothing was counted to price. Also usage on a meter no invoice line bills:
  after a customer's price moved to a price on another meter, events still sent to the old meter are counted and
  billed nowhere. Not priced either: the customer has no price on that meter for the window. It is reported only where
  every subscription that bills the meter was invoiced for that time without a line for it. For a customer whose
  subscriptions are billed on different days, the rest of the time is named as not looked at: its invoice may be one
  still to come. Both are told from earlier invoices, which leave the 95 days while the problem goes on. On the hub
  they stay open until a scan sees the meter count again, or the usage billed or taken back.
- **Not compared:** lines the scan cannot check (a price or meter the key may not read, a meter that keeps the last
  value) are listed, never guessed. A line whose price cannot be read may bill the same meter as the line beside it, so
  a shortfall on that one is not reported either. Where one subscription's usage for the same time is on several
  invoices, as with a billing threshold, the meter's count belongs to no one of them, and those lines are not compared.
  That includes an invoice finalized before the window, a draft, and one past `--max-invoices`: for a customer with a
  difference they are looked for, which takes a few more read requests. The month before and the month after are compared as
  ever. On the hub, an earlier finding on such a line stays
  open: the scan did not look at it again. Usage in a free trial is listed here too: the meter counts it and Stripe does
  not bill it. Only a line that charges nothing is looked up, on its subscription; with a key that may not read
  subscriptions, the difference is potential.

The invoices are final, so a shortfall is billed by hand, if your terms allow. Kirbege changes nothing.

Billing a shortfall by hand changes neither the meter's count nor the invoice line, so the next scan finds the same
difference. The scan names the one-off charges (invoice items, prorations left out) the customer was sent on a later
invoice in the same currency, a draft included. An invoice item waiting for its first invoice is on none yet, and is not
seen. Where one is exactly the shortfall, or exactly what all of that customer's shortfalls come
to, the finding is potential, not confirmed: check whether that charge was for this usage. Otherwise the finding keeps
its class and the charges are listed beside it. A charge made outside Stripe, or for another amount together with other
things, is not recognized: close such a finding on the hub yourself.

## Options

| Option | What it does |
|---|---|
| `--days <n>` | Scan invoices finalized in the last n days (default 365) |
| `--drafts` | Instead of scanning, list Stripe's draft invoices and the time left before Stripe finalizes each. Until then, usage for the period can still be billed the normal way |
| `--json` | Print the result as JSON. `totals` holds, for each currency, `confirmedUnderMinor`, `potentialUnderMinor`, `confirmedOverMinor` and `potentialOverMinor` |
| `--upload` | Send the findings to the hub, one report per currency. Never the key |
| `--test-clock <id>` | Test mode: scan the customers on this test clock, at the clock's time |
| `--max-invoices <n>` | Stop after this many invoices |

The exit code is 1 when a confirmed finding is open, so a scheduled scan can fail a job.

On the hub, a scan is not a billing period: it reads a moving window, and each finding keeps the period of its invoice
line. The newest scan whose window has that line decides it, in whatever order scans arrive. So **Month-end close** and the chart by billing period leave scans out. What a scan found is on the overview and
in the list of issues, and counts at the close only where its line covers exactly the period you reconcile with
[`kirbege assure`](assure.md).

## What it cannot see

`scan` checks one link of the chain: what Stripe counted against what it invoiced. It compares quantities and does not
check the price on a line: it has no plan to compare it with. Usage your application never sent, or that Stripe
refused, is invisible to it. Only your own records show that. To check the whole chain and the prices, export your
usage and run [`kirbege assure`](assure.md) with your plan.
