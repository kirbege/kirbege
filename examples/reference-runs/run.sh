#!/usr/bin/env bash
# Reproduces docs/reference-runs.md: runs two open-source billing integrations' real code against Kirbege's
# stand-in for Stripe and Metronome, then reconciles each one's own usage ledger with `kirbege assure`.
# Needs: node 20+, python3, git, curl. Go is downloaded into $WORK. Nothing reaches a real provider.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
WORK=${WORK:-$(mktemp -d)}
CLI="node $REPO/packages/cli/dist/bin.js"
echo "working in $WORK"
(cd "$REPO" && npm run build >/dev/null)

# ---- Metronome billing tutorial (Python, Metronome) ----
git clone -q https://github.com/Metronome-Industries/metronome-billing-tutorial "$WORK/tutorial"
git -C "$WORK/tutorial" checkout -q c2928a1a934820873c568b6870c1aece6462b416
python3 -m venv "$WORK/venv"
"$WORK/venv/bin/pip" install -q "metronome-sdk<2.0.0" python-dotenv "Flask>=2.3,<3.0"
$CLI record -o "$WORK/tutorial-rec.jsonl" --port 0 --config "$HERE/metronome-tutorial/billing.yml" -- \
  "$WORK/venv/bin/python" -I "$HERE/metronome-tutorial/drive.py" "$WORK/tutorial" "$WORK/tutorial-app" "$WORK/tutorial-ledger.csv"
DAY=$(date -u +%Y-%m-%d); NEXT=$(date -u -d "$DAY +1 day" +%Y-%m-%d)
$CLI assure -c "$HERE/metronome-tutorial/billing.yml" --ledger "$WORK/tutorial-ledger.csv" --recording "$WORK/tutorial-rec.jsonl" \
  --start "${DAY}T00:00:00Z" --end "${NEXT}T00:00:00Z" -o "$WORK/tutorial-report.json" || true

# The same app with all three tiers mixed, priced per tier (dimensional pricing).
$CLI record -o "$WORK/tutorial-mixed.jsonl" --port 0 --config "$HERE/metronome-tutorial/billing.yml" -- \
  "$WORK/venv/bin/python" -I "$HERE/metronome-tutorial/drive.py" "$WORK/tutorial" "$WORK/tutorial-app-mixed" "$WORK/tutorial-mixed-ledger.csv" mixed
$CLI assure -c "$HERE/metronome-tutorial/billing-tiers.yml" --ledger "$WORK/tutorial-mixed-ledger.csv" --recording "$WORK/tutorial-mixed.jsonl" \
  --start "${DAY}T00:00:00Z" --end "${NEXT}T00:00:00Z" -o "$WORK/tutorial-mixed-report.json" | head -8 || true

# ---- vBilling (Go, Stripe and Metronome) ----
git clone -q https://github.com/vClusterLabs-Experiments/vbilling "$WORK/vbilling"
git -C "$WORK/vbilling" checkout -q 6c45d1ac9ea8dc2f71daa8ff573096a1bccfefba
curl -sfL https://go.dev/dl/go1.27.4.linux-amd64.tar.gz | tar xz -C "$WORK"
export PATH="$WORK/go/bin:$PATH" GOPATH="$WORK/gopath" GOTOOLCHAIN=local GOFLAGS=-mod=mod
mkdir -p "$WORK/vbilling/cmd/kirbege-harness" && cp "$HERE/vbilling/harness/main.go" "$WORK/vbilling/cmd/kirbege-harness/"
(cd "$WORK/vbilling" && go build -o "$WORK/vbh" ./cmd/kirbege-harness)
P=(--start 2026-11-30T00:00:00Z --end 2026-12-30T00:00:00Z)
for p in stripe metronome; do
  Q=(); [ $p = metronome ] && Q=(--quantity-property value)
  (cd "$WORK" && $CLI record -o "$WORK/$p.jsonl" --port 0 -- "$WORK/vbh" -provider $p -state "$WORK/$p-state.json" -ledger "$WORK/$p-ledger.csv" -phase outage)
  echo "== vBilling → $p, after the outage: expect the 6 withheld hours, 18.75 USD =="
  $CLI assure -c "$HERE/vbilling/$p.yml" --ledger "$WORK/$p-ledger.csv" --recording "$WORK/$p.jsonl" "${Q[@]}" "${P[@]}" -o "$WORK/$p-report.json" | head -8 || true
  (cd "$WORK" && $CLI record -o "$WORK/$p.jsonl" --append --port 0 -- "$WORK/vbh" -provider $p -state "$WORK/$p-state.json" -ledger "$WORK/$p-ledger.csv" -phase recover)
  echo "== vBilling → $p, after recovery: expect no discrepancies =="
  $CLI assure -c "$HERE/vbilling/$p.yml" --ledger "$WORK/$p-ledger.csv" --recording "$WORK/$p.jsonl" "${Q[@]}" "${P[@]}" --previous "$WORK/$p-report.json" -o "$WORK/$p-recovered-report.json" | head -8 || true
done

# ---- The results recorded in docs/reference-runs.md, checked ----
node - "$WORK" <<'JS'
const { readFileSync } = require('fs');
const w = process.argv[2];
const s = (f) => JSON.parse(readFileSync(`${w}/${f}`, 'utf8')).summary;
const atRisk = (x) => x.confirmedUnderBilledMinor + x.potentialUnderBilledMinor;
const checks = [
  ['Tutorial: 57 images, 15 dropped, 1.50 USD', (x) => x.ledgerRecords === 57 && atRisk(x) === 150, s('tutorial-report.json')],
  ['Tutorial, tiers mixed: 13 dropped, 0.78 USD', (x) => atRisk(x) === 78, s('tutorial-mixed-report.json')],
  ['vBilling → Stripe, outage: 6 hours never sent, 18.75 USD', (x) => atRisk(x) === 1875, s('stripe-report.json')],
  ['vBilling → Metronome, outage: the same 6, 18.75 USD', (x) => atRisk(x) === 1875, s('metronome-report.json')],
  ['vBilling → Stripe, after recovery: no discrepancies', (x) => x.discrepancies === 0, s('stripe-recovered-report.json')],
  ['vBilling → Metronome, after recovery: no discrepancies', (x) => x.discrepancies === 0, s('metronome-recovered-report.json')],
];
let failed = 0;
for (const [name, ok, x] of checks) { const pass = ok(x); failed += pass ? 0 : 1; console.log(`${pass ? '✓' : '✗'} ${name} (records ${x.ledgerRecords}, at risk ${atRisk(x)} minor, ${x.discrepancies} findings)`); }
process.exit(failed ? 1 : 0);
JS
