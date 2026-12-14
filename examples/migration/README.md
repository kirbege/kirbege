# Migration example: Stripe to Metronome

Five customers billed for November 2026 by both providers during a parallel run, saved as invoice files:

- acme, cove: match.
- bolt: Metronome counted 35,000 API requests where Stripe counted 36,000, so it bills 20 USD less.
- dune: matches, but Metronome's invoice is still a draft (flagged).
- edge: Metronome bills 600 requests that Stripe billed at 0.

Stripe's invoices carry sales tax and Metronome's don't yet: tax is shown, not compared.

```
npx kirbege migrate compare --from stripe-invoices.json --to metronome-invoices.json --map map.csv --period 2026-11 \
  --from-name Stripe --to-name Metronome -f markdown -o parity.md
```

It exits 1: two customers differ.
