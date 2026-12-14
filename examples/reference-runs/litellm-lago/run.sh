#!/bin/sh
# Reproduces what LiteLLM's Lago callback sends (see send_like_litellm.py) against the Kirbege recorder, with
# Lago answering 503 to the third request, then reconciles it. Needs Node 20+ and Python 3; no network.
set -eu
cd "$(dirname "$0")"
M="node ../../../packages/cli/dist/bin.js"
$M record -o sent.jsonl --port 0 --fail-requests 3 --config kirbege.yml -- python3 -I send_like_litellm.py
# What Lago counted: the four events it accepted.
printf 'customer,quantity\nacme,2300\nbolt,700\n' > lago-counted.csv
$M assure --ledger usage.csv --recording sent.jsonl --quantity-property total_tokens --provider-usage lago-counted.csv --period "$(date -u +%Y-%m-%d)" --fail-on never
