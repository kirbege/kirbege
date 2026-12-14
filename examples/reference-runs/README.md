# Reference runs

Real open-source billing integrations, run unmodified against Kirbege's stand-in for Stripe and Metronome, then
reconciled with `kirbege assure`. The results and the limits are in [docs/reference-runs.md](../../docs/reference-runs.md).

| Directory | Project | What it contains |
|---|---|---|
| `metronome-tutorial/` | Metronome's billing tutorial (Python) | `drive.py` imports the tutorial's `app.py` and sends it requests; `billing.yml` holds its ultra-tier price |
| `lago-rules/` | Lago's own event rules | `run-live.sh` measures them on a real, self-hosted Lago: identifier length, one identifier on two metrics, changing a sent event, usage after the invoice is final (see docs/open-source-verification.md) |
| `litellm-lago/` | LiteLLM's Lago callback (payload reproduced) | `run.sh` replays it through the recorder; `run-live.sh` sends it to a real, self-hosted Lago (see docs/open-source-verification.md) |
| `vbilling/` | vBilling (Go) | `harness/main.go` is copied into vBilling's checkout to drive its Stripe and Metronome adapters; one config per provider |

`./run.sh` clones both projects at the tested commits, installs what they need into a temporary directory, and runs
everything. Nothing reaches a real provider.
