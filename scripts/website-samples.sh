#!/usr/bin/env bash
# Regenerates the sample reports shown on the website's /for-finance/ page from the examples, with the CLI itself,
# so the page always shows what Kirbege really writes. Run after changing the report formats.
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build >/dev/null
out=apps/website/public/samples
mkdir -p "$out"
cli="node $PWD/packages/cli/dist/bin.js"
(cd examples/revenue-assurance && $cli assure --evidence "$PWD/../../$out/evidence" --evidence-for cus_bolt --fail-on never >/dev/null)
(cd examples/migration && $cli migrate compare --from stripe-invoices.json --to metronome-invoices.json --map map.csv --period 2026-11 --from-name Stripe --to-name Metronome -f markdown -o "$PWD/../../$out/migration-parity.md" >/dev/null) || true
echo "Samples written to $out"
ls -R "$out"
