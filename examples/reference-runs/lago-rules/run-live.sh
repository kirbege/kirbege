#!/usr/bin/env bash
# Lago's event rules, measured on a Lago you run yourself (docs/open-source-verification.md, section 3): how long a
# transaction_id may be, one transaction_id on two metrics of a subscription, changing or deleting a sent event, and
# usage sent after its invoice is final. It creates its own metrics, plan, customers and subscriptions (bc_probe_*,
# bc-probe-*) and leaves them there: never point it at a Lago with real customers. Only a local address is accepted.
#
#   LAGO_API_KEY=... LAGO_API_URL=http://localhost:3000/api/v1 ./run-live.sh          # part 1, about a minute
#   LAGO_API_KEY=... LAGO_API_URL=http://localhost:3000/api/v1 ./run-live.sh late <tag>
#
# Part 1 prints a tag and opens a second subscription whose monthly period ended today. Lago's clock bills that period
# within the hour (its bill_customers schedule). Part 2 waits for that invoice, sends an event dated inside the billed
# period and reads the invoice and the usage again.
set -euo pipefail
: "${LAGO_API_KEY:?set LAGO_API_KEY}" "${LAGO_API_URL:?set LAGO_API_URL}"
case "$LAGO_API_URL" in http://localhost:*|http://127.0.0.1:*) ;; *) echo "a local Lago only: LAGO_API_URL must start with http://localhost: or http://127.0.0.1:" >&2; exit 2 ;; esac
U=${LAGO_API_URL%/}
body=$(mktemp); trap 'rm -f "$body"' EXIT
req() { # method path [json]: prints the HTTP status, leaves the answer in $body
  curl -s -m 30 -o "$body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $LAGO_API_KEY" -H 'Content-Type: application/json' ${3:+--data-binary "$3"} "$U$2"
}
read_json() { python3 -I -c "import json,sys; d=json.load(open(sys.argv[1])); print($1)" "$body" "${@:2}"; }
event() { # transaction_id metric value timestamp subscription
  req POST /events "{\"event\":{\"transaction_id\":\"$1\",\"external_subscription_id\":\"$5\",\"code\":\"$2\",\"timestamp\":$4,\"properties\":{\"n\":\"$3\"}}}"
}
now() { date -u +%s; }
usage() { req GET "/customers/$1/current_usage?external_subscription_id=$2" >/dev/null; read_json '{c["billable_metric"]["code"][:10]: (c["units"], c["events_count"]) for c in d["customer_usage"]["charges_usage"]}'; }
invoice_of() { req GET "/invoices?external_customer_id=$1" >/dev/null; read_json '(d["invoices"] or [{"lago_id": ""}])[0]["lago_id"]'; }
show_invoice() { req GET "/invoices/$1" >/dev/null; read_json '("invoice", d["invoice"]["status"], d["invoice"]["total_amount_cents"], sorted((f["item"]["code"][:10], f["units"], f["events_count"]) for f in d["invoice"]["fees"] if f["item"]["type"] == "charge"))'; }
show_past() { req GET "/customers/$1/past_usage?external_subscription_id=$2&periods_count=3" >/dev/null; read_json '("past_usage", [sorted((c["billable_metric"]["code"][:10], c["units"], c["events_count"]) for c in p["charges_usage"]) for p in d["usage_periods"]])'; }

if [ "${1:-}" = late ]; then
  tag=${2:?usage: run-live.sh late <tag>}; A=bc_probe_a_$tag; CUS=bc-probe2-$tag; SUB=bc-probe2-sub-$tag
  inv=""; for _ in $(seq 1 200); do inv=$(invoice_of "$CUS"); [ -n "$inv" ] && break; sleep 20; done
  [ -n "$inv" ] || { echo "Lago has not billed the period yet; run this again later" >&2; exit 1; }
  sleep 10
  echo "before the late event:"; show_invoice "$inv"; show_past "$CUS" "$SUB"; echo "current_usage $(usage "$CUS" "$SUB")"
  echo "late event (7, dated inside the billed period): HTTP $(event "late-$tag" "$A" 7 "$(date -u -d '14 days ago' +%s)" "$SUB")"
  sleep 20
  echo "after it:"; show_invoice "$inv"; show_past "$CUS" "$SUB"; echo "current_usage $(usage "$CUS" "$SUB")"
  exit 0
fi

tag=$(date -u +%m%d%H%M%S); A=bc_probe_a_$tag; B=bc_probe_b_$tag; PLAN=bc_probe_$tag; CUS=bc-probe-$tag; SUB=bc-probe-sub-$tag
echo "tag: $tag"
ids=()
for code in "$A" "$B"; do
  req POST /billable_metrics "{\"billable_metric\":{\"name\":\"$code\",\"code\":\"$code\",\"aggregation_type\":\"sum_agg\",\"field_name\":\"n\"}}" >/dev/null
  ids+=("$(read_json 'd["billable_metric"]["lago_id"]')")
done
req POST /plans "{\"plan\":{\"name\":\"$PLAN\",\"code\":\"$PLAN\",\"interval\":\"monthly\",\"amount_cents\":0,\"amount_currency\":\"USD\",\"pay_in_advance\":false,\"charges\":[{\"billable_metric_id\":\"${ids[0]}\",\"charge_model\":\"standard\",\"properties\":{\"amount\":\"1\"}},{\"billable_metric_id\":\"${ids[1]}\",\"charge_model\":\"standard\",\"properties\":{\"amount\":\"1\"}}]}}" >/dev/null
req POST /customers "{\"customer\":{\"external_id\":\"$CUS\",\"name\":\"Probe $tag\",\"currency\":\"USD\"}}" >/dev/null
echo "subscription: HTTP $(req POST /subscriptions "{\"subscription\":{\"external_customer_id\":\"$CUS\",\"plan_code\":\"$PLAN\",\"external_id\":\"$SUB\"}}")"
sleep 3

echo; echo "1. How long a transaction_id may be (each event has value 1, on metric a)"
for n in 100 255 256 1000 10000 100000; do
  echo "   $n characters: HTTP $(event "$(python3 -I -c "print('L$n-' + 'x' * ($n - len('L$n-')))")" "$A" 1 "$(now)" "$SUB")"
done
sleep 6; echo "   usage (metric: units, events): $(usage "$CUS" "$SUB")"

echo; echo "2. One transaction_id on two metrics of one subscription"
echo "   metric a, value 10: HTTP $(event "same-$tag" "$A" 10 "$(now)" "$SUB")"
echo "   metric b, the same id, value 10: HTTP $(event "same-$tag" "$B" 10 "$(now)" "$SUB") $(head -c 160 "$body")"
echo "   metric b, a new id, value 5 (control): HTTP $(event "other-$tag" "$B" 5 "$(now)" "$SUB")"
sleep 6; echo "   usage: $(usage "$CUS" "$SUB")"

echo; echo "3. Changing or deleting a sent event"
echo "   GET /events/same-$tag: HTTP $(req GET "/events/same-$tag")"
for method in DELETE PUT PATCH; do echo "   $method /events/same-$tag: HTTP $(req "$method" "/events/same-$tag" '{"event":{"properties":{"n":"0"}}}') $(head -c 120 "$body")"; done
echo "   a correcting event, value -4 on metric a: HTTP $(event "neg-$tag" "$A" -4 "$(now)" "$SUB")"
sleep 6; echo "   usage: $(usage "$CUS" "$SUB")"

echo; echo "4. Usage sent after the invoice is final (the subscription is ended, which invoices it at once)"
before=$(now); sleep 2
echo "   end the subscription: HTTP $(req DELETE "/subscriptions/$SUB")"
inv=""; for _ in $(seq 1 30); do inv=$(invoice_of "$CUS"); [ -n "$inv" ] && break; sleep 2; done
echo "   $(show_invoice "$inv")"; echo "   $(show_past "$CUS" "$SUB")"
echo "   late event, value 7 on metric a, dated before the end: HTTP $(event "late-$tag" "$A" 7 "$before" "$SUB")"
sleep 10
echo "   $(show_invoice "$inv")"; echo "   $(show_past "$CUS" "$SUB")"

echo; echo "5. For part 2: a subscription whose monthly period ended today, with usage in it"
CUS2=bc-probe2-$tag; SUB2=bc-probe2-sub-$tag
req POST /customers "{\"customer\":{\"external_id\":\"$CUS2\",\"name\":\"Probe2 $tag\",\"currency\":\"USD\"}}" >/dev/null
echo "   subscription from a month ago: HTTP $(req POST /subscriptions "{\"subscription\":{\"external_customer_id\":\"$CUS2\",\"plan_code\":\"$PLAN\",\"external_id\":\"$SUB2\",\"billing_time\":\"anniversary\",\"subscription_at\":\"$(date -u -d '1 month ago' +%Y-%m-%dT00:00:00Z)\"}}")"
sleep 3
echo "   event in the ended period, value 10: HTTP $(event "p2-old-$tag" "$A" 10 "$(date -u -d '19 days ago' +%s)" "$SUB2")"
echo "   event in the new period, value 3: HTTP $(event "p2-new-$tag" "$A" 3 "$(now)" "$SUB2")"
echo; echo "Lago: $(curl -s -m 5 "${U%/api/v1}/health")"
echo "When Lago's clock has billed the ended period (within the hour): ./run-live.sh late $tag"
