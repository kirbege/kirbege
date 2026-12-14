# Provider migration validation

Before switching billing providers (Stripe to Metronome, for example), run both in parallel for a period and compare
what each would bill every customer. `kirbege migrate` reads both sides (GET only), pairs the customers and
writes a sign-off report. It exits 1 until every customer matches, so it can gate the cutover.

## Before the parallel run: drill the new reporting

The parallel run needs both providers receiving real usage. Before that, the reporting you have written for the new
provider can be put through the same failures as the one you run today, with no account at either:

```bash
npx kirbege migrate drill --from drill-stripe --to drill-metronome --map migration-map.csv
```

It compares two [`kirbege drill`](drill.md#before-you-switch-billing-providers) results scenario by scenario
and says where the new reporting would bill a customer differently: with nothing failing, in an outage across the
end of a period, when an answer is lost. It exits 1 unless every scenario bills the same or better. It is a test of
the reporting code against each provider's rules as Kirbege models them; the comparison of real invoices below
is still the sign-off.

Keep the two drill folders. `migrate compare` takes them (`--drill-from`, `--drill-to`) and adds a "Reporting under
failure" section to the sign-off report: one document that says whether the invoices match and whether the new
reporting holds up when something fails. It then exits 1 unless both pass. A drill's customers are test customers;
when they are not in the migration map, give theirs with `--drill-map`.

```bash
npx kirbege migrate compare --from stripe --to metronome --map migration-map.csv --period 2026-11 \
  --drill-from drill-stripe --drill-to drill-metronome --drill-map drill-map.csv -f markdown -o parity.md
```

## 1. Pair the customers

```bash
npx kirbege customers --from stripe --to metronome -o migration-map.csv
```

Customers are paired through the fields with the most exact one-to-one matches. A value found on two customers on
either side is never paired, and names are used only if you ask (`--by name=name`), because two customers can share
one. The output shows field names and counts, never emails or names. With other providers, or to choose the fields
yourself, write the CSV by hand, in your own IDs:

```csv
customer,from,to,name
acme,cus_PmX81…,6410b767-5e62-…,Acme
newco,,9a1c0f2e-…,New Co
```

A side left empty means the customer is not on that provider yet; the report lists them as billed by one side only.
`kirbege customers` finds which field on a provider's customers holds your own customer IDs.

## 2. Compare one period

```bash
npx kirbege migrate compare --from stripe --to metronome --map migration-map.csv \
  --period 2026-11 --allow-live-read -f markdown -o parity.md
```

`--from` and `--to` take a provider name or a saved invoice file. Each customer's invoices are compared and
reported as a match, within tolerance, a mismatch, or billed by one side only. Tax is shown, not compared. Live data
is read only with `--allow-live-read` and a read-only key.

## Try it

[examples/migration](../examples/migration/README.md) has five customers billed by Stripe and Metronome for one
month: two match, one is counted 1,000 requests lower by Metronome, one matches but is still a draft on Metronome, and
one is billed for 600 requests by Metronome that Stripe billed at 0. It exits 1: two customers differ.

```bash
cd examples/migration
npx kirbege migrate compare --from stripe-invoices.json --to metronome-invoices.json --map map.csv --period 2026-11 \
  --from-name Stripe --to-name Metronome -f markdown -o parity.md
```

Step by step, with real output from a Stripe test account and the Metronome sandbox:
[Switch billing providers](https://kirbege.com/guides/switch-billing-providers/).
