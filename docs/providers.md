# Providers

What Kirbege reads from each billing provider, how each reader was built, and how far each provider's rules have been verified. `kirbege providers [name]` prints the full verification matrix (what counts as a duplicate, time limits, batches, cancellation, invoice close), each fact marked verified, from source, from docs, per account or unknown.

The same facts, one rule per row, are in **[provider-rules.yaml](provider-rules.yaml)**, the machine-readable
provenance table. Each rule gives the value Kirbege models (`stripe.future_skew: 5m`), the meter field to override
it with, how far it is verified (`experiment`, `provider-source`, `provider-doc`, `account` or `none`), its sources (the
recorded run, the documentation URL, or the provider's repository at a commit) and when it was last checked. Rules the
model knowingly departs from carry a `model_gap`. The file is generated from `packages/core/src/providers-matrix.ts`
by `npm run provenance`, and a test fails when the two disagree; `providerRules()` in `@kirbege/core` returns the
same list. Scheduled jobs that re-check these rules against the providers' documentation are in
[provider-checks/](provider-checks/README.md).

| | Stripe | Metronome | Lago | Orb | OpenMeter | Polar | Chargebee | 3scale |
|---|---|---|---|---|---|---|---|---|
| `assure`: usage totals read from the API | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `assure`: invoices read from the API | ✓ | ✓ | ✓ | ✓ | ✓ (OpenMeter Billing) | ✓ (orders; no quantities) | ✓ | ✓ |
| Test data recognised without consent | test keys | — | — | — | — | sandbox | `-test` sites | — |
| Recorder and send log | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | — |
| Event rules (`meter.profile`) | ✓, confirmed in test mode | ✓, from docs | ✓, measured on a real Lago | ✓, from docs | ✓, from source | ✓, from source | — | — |
| Verified against a real account | ✓ test mode | — | ✓ self-hosted | — | — | — | — | — |

Set the source in the config (`assure: { usage: lago, invoices: lago }`) or with `--usage-from <provider>` and
`--invoices-from <provider>`, and link each plan to where its usage is counted:

```yaml
plans:
  pro:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.002" }
    lago: { billableMetric: api_calls }            # or: orb: { billableMetric: <id> }
                                                   #     openmeter: { meter: tokens }
                                                   #     polar: { meter: <meter id>, price: <metered price id> }
                                                   #     chargebee: { itemPrice: tokens-USD-monthly }
                                                   #     threescale: { metric: hits }
```

Keys come from the environment: `LAGO_API_KEY` (+ `LAGO_API_URL` self-hosted), `ORB_API_KEY`,
`OPENMETER_API_KEY` (+ `OPENMETER_URL` self-hosted), `POLAR_ACCESS_TOKEN` (`POLAR_API_URL=https://sandbox-api.polar.sh`
for the sandbox), `CHARGEBEE_API_KEY` and `CHARGEBEE_SITE`, `THREESCALE_ACCESS_TOKEN` and `THREESCALE_ADMIN_URL`. All six readers send GET requests only, need
`allowLiveRead` unless the address proves test data, retry rate limits, and never print the key.
`STRIPE_API_URL` and `METRONOME_API_URL` (and `ORB_API_URL`) send a provider's requests to another address, such as a
proxy or a local stand-in; the CLI says so when one is set. Every provider address must use https (plain http only for
localhost), so a key is never sent unencrypted.

These six readers are built from each provider's published OpenAPI specification, official SDK or (3scale) source code and tested
against fakes of those shapes; each file states what it inferred. Verify one against your own sandbox before
relying on it. Polar orders show usage charges without quantities, so they are priced at what Polar's meter
counted. Lago, OpenMeter, Polar and Chargebee key customers by your own IDs; Orb by `external_customer_id`.

## Verification against the real providers

- Stripe: [stripe-verification.md](stripe-verification.md) (`kirbege stripe probe`, test mode)
- Metronome: [metronome-verification.md](metronome-verification.md) (sandbox)
- How every provider claim is checked and re-run: [verification.md](verification.md)
