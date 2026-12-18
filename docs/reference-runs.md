# Proof against real open-source integrations

_Date: 2026-12-01._ Two open-source billing integrations were run, with their own code unmodified, against
Kirbege's stand-in for Stripe and Metronome. `kirbege assure` then reconciled each one's own usage ledger with
what it actually sent. Reproduce both runs with [examples/reference-runs/run.sh](../examples/reference-runs/run.sh).

| Project | Commit | Language | Provider | What ran |
|---|---|---|---|---|
| [Metronome-Industries/metronome-billing-tutorial](https://github.com/Metronome-Industries/metronome-billing-tutorial) | `c2928a1` | Python, Flask | Metronome | The whole app (`app.py`), served through Flask's test client, with Metronome's official Python SDK |
| [vClusterLabs-Experiments/vbilling](https://github.com/vClusterLabs-Experiments/vbilling) | `6c45d1a` | Go | Stripe and Metronome | vBilling's Stripe and Metronome adapters, event construction and identifiers |

## Results

| Run | Ledger | Sent | Found | Expected (counted independently) |
|---|---|---|---|---|
| Tutorial: normal use, a lost response, a failed state save, a state reset | 57 images | 58 requests | **15 images dropped, $1.50** across 11 shared identifiers. The lost-response retry: nothing | 15 dropped (42 billed) |
| Tutorial, all three tiers mixed and priced per tier (2¢, 5¢, 10¢) | 57 images | 58 requests | **13 dropped: 4 standard, 4 high-res, 5 ultra, $0.78** | The same 13, per tier |
| vBilling → Stripe: lost responses, 503s, a replay, a restart, a 6-hour outage | 72 hourly events | 70 requests | **6 events never sent, 7.5 GPU-hours, $18.75**. Retries, the replay and the restart: nothing | The 6 withheld |
| vBilling → Metronome: the same | 72 events | 5 requests, 264 events | **The same 6, $18.75** | The 6 withheld |
| vBilling, after delivering the rest and replaying the day | 72 | +6 Stripe requests, +2 Metronome | **No discrepancies**, and the 6 findings were reported as no longer detected | Clean |
| vBilling with a planted bug: each retry gets a new identifier | 72 | 70 | **2 double counts ($6.88, potential)** and 1 identifier mismatch, plus the 6 outage events | 2 double counts |

Prices: the tutorial's own (10¢ per ultra image). vBilling's prices are set per operator, so $2.50 per GPU-hour
is illustrative.

### Metronome billing tutorial

The tutorial builds `transaction_id` from a counter in a local JSON file (`_next_tx_id`). Metronome keeps one event
per `transaction_id` for 34 days and drops the rest with a 200 OK. The run exercised the tutorial's own code paths:

- **A lost response.** The SDK retried with the same body and the same `transaction_id`. Billed once and reported
  as nothing, the correct answer.
- **A failed save.** With the state file read-only, the tutorial logged `Failed to save state file` and carried on.
  Six images got `...-0042`, five were dropped, and `assure` reported "6 usage events share identifier ...-0042;
  the provider keeps 1 and drops 5".
- **A state reset.** The README says to "delete to reset demo state". The counter restarted at `0001` and all 10
  images reused identifiers from earlier that day. Each was reported dropped.

The findings are **potential**, not confirmed: no real Metronome account was involved, so which events were
dropped comes from Kirbege's model of Metronome's rules.

### vBilling

vBilling has strong safeguards, and the run confirmed they work. Its Stripe adapter keeps a sent cache and durable
delivery receipts, so the replay and the restart sent nothing. Its identifiers are derived from the event, so
retries after lost responses and 503s were deduplicated. Its Metronome adapter has no sent cache: it resent
all 66 events on each replay, which is safe only because Metronome deduplicates `transaction_id`, as vBilling's
design notes say.

The outage is the one finding. It is **confirmed** because the recording proves those 6 events were never sent.
After the job came back, the restarted Stripe adapter sent exactly those 6 events, and the reconciliation came
back clean on both providers.

**The planted bug.** A small change to vBilling's Stripe adapter, reverted afterwards, gives each retry a new
identifier. `assure` caught it:
- Two lost responses became two double counts, $6.88 over-billed.
- A request that failed before reaching Stripe and was retried under a new identifier was reported as an
  **identifier mismatch** with no money impact, not as lost usage.

### What the runs fixed in Kirbege

- **Shared identifiers were only a warning.** Several ledger events with one identifier, as in the tutorial,
  produced a warning and an unexplained total. They are now a priced `missing_usage` finding that names the
  identifier and how many events were dropped.
- **A false confirmed loss.** A ledger event sent under a different identifier was reported as "never sent" and
  counted as a **confirmed** loss. The usage had in fact been billed. It is now an `identifier_mismatch` finding
  with no money impact. The planted-bug run found this: a confirmed loss that is not real is the worst error the
  product can make.

## What this does and does not prove

- **Proven:**
  - Real integration code, unmodified, produced the traffic.
  - `assure` matched the app's own ledger to what the app sent, event by event, and reported the right events with
    the right amounts. No false positives came from correct retry handling.
  - Recovery cleared the findings, and a planted regression was caught.
- **Not proven:** what Stripe and Metronome themselves would bill.
  - **The provider:** it is Kirbege's stand-in, and its counting is Kirbege's model of each provider's rules.
    That is why model-based drops are "potential". With a real test account, `--usage-from stripe` or
    `--usage-from metronome` would confirm them.
  - **Harness parts:**
    - the vBilling harness re-sends a batch when an adapter returns a retryable error, the job vBilling's dispatcher does
    - it pre-fills the tenant→customer mapping that `EnsureTenant` would create
    - it answers Stripe's meter list itself
    - it runs the adapters, not the Kubernetes collectors
  - **Pricing:** the mixed-tier tutorial run prices each `image_type` with its own plan (`billing-tiers.yml`,
    dimensional pricing). No invoices were compared.
