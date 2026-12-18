#!/usr/bin/env bash
# Sets up everything Kirbege's live checks need, on your machine and in Stripe TEST mode only.
#
#   scripts/setup-test-env.sh check          tools present? (node 20+, docker or podman, curl, python3, openssl, git)
#   scripts/setup-test-env.sh build          npm install (if needed) and build the CLI, recorder and hub
#   scripts/setup-test-env.sh stripe         create a test-mode fixture: meter, price, test clock, 2 customers,
#                                            subscriptions, usage events, a finalized invoice, a late event and a
#                                            refused event, plus a matching ledger, send log and config
#   scripts/setup-test-env.sh stripe-errors  fetch Stripe's meter error reports for the fixture's meter (they can
#                                            take a while to appear; run again later if none yet)
#   scripts/setup-test-env.sh lago           run Lago locally (docker or podman compose, pinned commit) on port 3300 with
#                                            the metric, plan, customers and subscriptions run-live.sh expects
#   scripts/setup-test-env.sh hub            create the hub's encryption key (file, mode 600)
#   scripts/setup-test-env.sh all            check, build, hub, lago, stripe
#   scripts/setup-test-env.sh status         what exists, and the commands to run against it
#   scripts/setup-test-env.sh teardown [stripe|lago|all]
#
# Unit tests (npm test) need none of this: they run offline.
#
# Containers: CONTAINER_ENGINE=podman (or docker) picks the engine; by default Docker if its daemon answers,
# else Podman. Podman runs Lago's compose file through `podman compose`.
#
# Safety:
# - Stripe: only sk_test_/rk_test_ keys are accepted; every object Stripe returns is checked for livemode=false.
#   The key is read from STRIPE_SECRET_KEY or typed at a hidden prompt, passed to curl on stdin (never on the
#   command line), never written to disk and never printed.
# - Everything this writes stays in .kirbege-env/ (mode 700). Secrets there (Lago's local keys, the hub key)
#   are mode 600 and only ever used on this machine.
# - Nothing is sent anywhere but api.stripe.com (test mode), github.com (Lago's source) and Docker Hub.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_DIR="${KIRBEGE_ENV_DIR:-$ROOT/.kirbege-env}"   # scripts/verify.sh lago uses its own
STATE="$ENV_DIR/state.env"
LAGO_DIR="$ROOT/.cache/lago"
LAGO_COMMIT=64946350af22ca26f6d9624a92f18058e2df32d0   # Lago v1.57.0, the version verified in docs/open-source-verification.md
LAGO_PORT="${LAGO_PORT:-$(grep -sE "^LAGO_PORT=" "$ENV_DIR/state.env" | cut -d= -f2 || true)}"; LAGO_PORT="${LAGO_PORT:-3300}"   # LAGO_PORT=3301 if 3300 is taken
CLI="node $ROOT/packages/cli/dist/bin.js"
LAGO_PROJECT="${LAGO_PROJECT:-kirbege-lago}"
if [ -n "${CONTAINER_ENGINE:-}" ]; then ENGINE=$CONTAINER_ENGINE
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then ENGINE=docker
elif command -v podman >/dev/null 2>&1; then ENGINE=podman
else ENGINE=docker; fi
# Compose labels are read differently by the two engines.
engine_ps_projects() { if [ "$ENGINE" = podman ]; then podman ps -a --filter name='^lago-' --format '{{.Names}} {{index .Labels "com.docker.compose.project"}}'; else docker ps -a --filter name='^lago-' --format '{{.Names}} {{.Label "com.docker.compose.project"}}'; fi; }
YES=0

say()  { printf '\033[1m==>\033[0m %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die()  { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is not installed"; }
py()   { python3 -I -c "$@"; }
# jget 'a.b.0.c' reads a field from JSON on stdin; prints nothing if absent.
jget() { py 'import json,sys
try: d=json.load(sys.stdin)
except ValueError: sys.exit(1)
for k in sys.argv[1].split("."):
    if d is None: break
    d=d[int(k)] if isinstance(d,list) else d.get(k)
print("" if d is None else d)' "$1"; }

init_env() { mkdir -p "$ENV_DIR"; chmod 700 "$ENV_DIR"; touch "$STATE"; chmod 600 "$STATE"; }
state_get() { [ -f "$STATE" ] && grep -E "^$1=" "$STATE" | tail -1 | cut -d= -f2- || true; }
state_set() { init_env; grep -vE "^$1=" "$STATE" > "$STATE.tmp" || true; echo "$1=$2" >> "$STATE.tmp"; mv "$STATE.tmp" "$STATE"; chmod 600 "$STATE"; }
confirm() {
  [ "$YES" = 1 ] && return 0
  printf '%s [y/N] ' "$1"; read -r a; [ "$a" = y ] || [ "$a" = Y ] || die "stopped"
}

# ---------------------------------------------------------------------------------------------------- check / build

cmd_check() {
  say "Checking tools"
  local ok=1
  for t in node npm curl python3 openssl git "$ENGINE"; do
    if command -v "$t" >/dev/null 2>&1; then note "✓ $t"; else note "✗ $t (missing)"; ok=0; fi
  done
  if command -v node >/dev/null; then
    local major; major=$(node -p 'process.versions.node.split(".")[0]')
    [ "$major" -ge 20 ] && note "✓ node $major (20+ needed)" || { note "✗ node $major: 20+ needed"; ok=0; }
  fi
  if command -v "$ENGINE" >/dev/null; then
    $ENGINE compose version >/dev/null 2>&1 && note "✓ $ENGINE compose" || { note "✗ $ENGINE compose (needed for Lago)"; ok=0; }
    $ENGINE info >/dev/null 2>&1 && note "✓ $ENGINE reachable" || note "! $ENGINE not reachable (needed for Lago only)"
  fi
  local free; free=$(df -Pk "$ROOT" | awk 'NR==2{print int($4/1048576)}')
  [ "$free" -ge 5 ] && note "✓ ${free} GB free" || note "! only ${free} GB free: Lago's images need about 5 GB"
  [ "$ok" = 1 ] || die "install the missing tools first"
}

cmd_build() {
  say "Building Kirbege"
  cd "$ROOT"
  [ -d node_modules ] || npm install
  npm run build
  note "✓ built; run the offline tests with: npm test"
}

# --------------------------------------------------------------------------------------------------------- stripe

STRIPE_KEY=""
stripe_key() {
  [ -n "$STRIPE_KEY" ] && return 0
  STRIPE_KEY="${STRIPE_SECRET_KEY:-}"
  if [ -z "$STRIPE_KEY" ]; then
    printf 'Stripe TEST secret key (sk_test_... or rk_test_..., input hidden): '
    read -rs STRIPE_KEY; echo
  fi
  case "$STRIPE_KEY" in
    sk_test_*|rk_test_*) ;;
    sk_live_*|rk_live_*) STRIPE_KEY=""; die "that is a LIVE key. This script only ever uses test mode." ;;
    *) STRIPE_KEY=""; die "not a Stripe test key (expected sk_test_ or rk_test_)" ;;
  esac
}

# stripe_api METHOD PATH [curl args...]: prints the JSON body; on an HTTP error prints Stripe's message and fails.
stripe_api() {
  local method=$1 path=$2; shift 2
  local out code body
  out=$(printf 'user = "%s:"\n' "$STRIPE_KEY" | curl -sS -K - -X "$method" "https://api.stripe.com$path" "$@" -w $'\n%{http_code}') \
    || die "could not reach api.stripe.com"
  code=${out##*$'\n'}; body=${out%$'\n'*}
  if [ "$code" -ge 400 ]; then
    local msg; msg=$(printf '%s' "$body" | jget 'error.message' 2>/dev/null || true)
    msg=$(printf '%s' "${msg:-$(printf '%s' "$body" | head -c 300)}" | sed -E 's/(sk|rk)_(test|live)_[A-Za-z0-9*]+/[key redacted]/g')
    die "Stripe $method $path → HTTP $code: $msg"
  fi
  # A live-mode object means the key is not what it claims: stop before anything else happens.
  if printf '%s' "$body" | grep -q '"livemode": *true'; then die "Stripe returned a live-mode object; stopping"; fi
  printf '%s' "$body"
}

clock_wait() {
  local id=$1 i status
  for i in $(seq 1 120); do
    status=$(stripe_api GET "/v1/test_helpers/test_clocks/$id" | jget status)
    [ "$status" = ready ] && return 0
    [ "$status" = internal_failure ] && die "Stripe's test clock failed to advance"
    sleep 3
  done
  die "test clock still advancing after 6 minutes"
}
clock_advance() { stripe_api POST "/v1/test_helpers/test_clocks/$1/advance" --data-urlencode "frozen_time=$2" >/dev/null; clock_wait "$1"; CLOCK_NOW=$2; }
# Stripe judges arrival on a test clock by the clock's time, so the send log records that, a few seconds apart.
CLOCK_NOW=0; SENT_SEQ=0
sent_now() { SENT_SEQ=$((SENT_SEQ + 1)); iso $((CLOCK_NOW + SENT_SEQ)); }

# send_event ID CUSTOMER VALUE TIMESTAMP: sends one meter event and appends it to the send log, as an app would.
send_event() {
  local id=$1 cust=$2 value=$3 ts=$4 sent_at
  sent_at=$(sent_now)
  stripe_api POST /v1/billing/meter_events \
    --data-urlencode "event_name=$EVENT_NAME" --data-urlencode "identifier=$id" --data-urlencode "timestamp=$ts" \
    --data-urlencode "payload[stripe_customer_id]=$cust" --data-urlencode "payload[value]=$value" >/dev/null
  py 'import json,sys; print(json.dumps({"provider":"stripe","sentAt":sys.argv[1],"body":{"event_name":sys.argv[2],"identifier":sys.argv[3],"timestamp":sys.argv[4],"payload":{"stripe_customer_id":sys.argv[5],"value":sys.argv[6]}}}))' \
    "$sent_at" "$EVENT_NAME" "$id" "$ts" "$cust" "$value" >> "$ENV_DIR/stripe/sent.jsonl"
}
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

# send_event_refused ID CUSTOMER VALUE TIMESTAMP: a v1 event Stripe refuses on the spot (verified 2026-12-03: an unknown
# customer is a 404, a missing value or customer key, a non-number value, an unknown event name and too many payload
# keys are 400s). The app sees the error; a good send log records it as refused, which this does.
send_event_refused() {
  local id=$1 cust=$2 value=$3 ts=$4 sent_at out code
  sent_at=$(sent_now)
  out=$(printf 'user = "%s:"\n' "$STRIPE_KEY" | curl -sS -K - -X POST https://api.stripe.com/v1/billing/meter_events \
    --data-urlencode "event_name=$EVENT_NAME" --data-urlencode "identifier=$id" --data-urlencode "timestamp=$ts" \
    --data-urlencode "payload[stripe_customer_id]=$cust" --data-urlencode "payload[value]=$value" -o /dev/null -w '%{http_code}')
  [ "${out:0:1}" = 4 ] || die "expected Stripe to refuse $id, got HTTP $out"
  code=$out
  py 'import json,sys; print(json.dumps({"provider":"stripe","sentAt":sys.argv[1],"outcome":"rejected","status":int(sys.argv[7]),"body":{"event_name":sys.argv[2],"identifier":sys.argv[3],"timestamp":sys.argv[4],"payload":{"stripe_customer_id":sys.argv[5],"value":sys.argv[6]}}}))' \
    "$sent_at" "$EVENT_NAME" "$id" "$ts" "$cust" "$value" "$code" >> "$ENV_DIR/stripe/sent.jsonl"
  echo "$code"
}

# send_event_stream ID CUSTOMER VALUE TIMESTAMP: one event through Stripe's high-throughput v2 meter event stream.
# The stream answers 200 before it validates (verified 2026-12-03: an unknown customer, a missing value and an unknown
# event name were all accepted); Stripe reports the invalid ones later, in meter error reports.
STRIPE_V2_VERSION=2025-09-30.clover
send_event_stream() {
  local id=$1 cust=$2 value=$3 ts=$4 sent_at token body code
  sent_at=$(sent_now)
  token=$(stripe_api POST /v2/billing/meter_event_session -H "Stripe-Version: $STRIPE_V2_VERSION" | jget authentication_token)
  body=$(py 'import json,sys; print(json.dumps({"events":[{"event_name":sys.argv[1],"identifier":sys.argv[2],"timestamp":sys.argv[3],"payload":{"stripe_customer_id":sys.argv[4],"value":sys.argv[5]}}]}))' \
    "$EVENT_NAME" "$id" "$(iso "$ts")" "$cust" "$value")
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$token" | curl -sS -K - -X POST https://meter-events.stripe.com/v2/billing/meter_event_stream \
    -H "Stripe-Version: $STRIPE_V2_VERSION" -H 'Content-Type: application/json' -d "$body" -o /dev/null -w '%{http_code}')
  [ "${code:0:1}" = 2 ] || die "Stripe's meter event stream answered HTTP $code for $id"
  py 'import json,sys; print(json.dumps({"provider":"stripe","sentAt":sys.argv[1],"body":{"event_name":sys.argv[2],"identifier":sys.argv[3],"timestamp":sys.argv[4],"payload":{"stripe_customer_id":sys.argv[5],"value":sys.argv[6]}}}))' \
    "$sent_at" "$EVENT_NAME" "$id" "$ts" "$cust" "$value" >> "$ENV_DIR/stripe/sent.jsonl"
}

cmd_stripe() {
  need curl; need python3; need openssl
  [ -n "$(state_get STRIPE_CLOCK)" ] && die "a Stripe fixture already exists (see: $0 status). Remove it first: $0 teardown stripe"
  [ -f "$ROOT/packages/cli/dist/bin.js" ] || die "build first: $0 build"
  stripe_key
  cat <<EOF
This creates, in your Stripe TEST account:
  - a meter (meters can't be deleted; teardown deactivates it), a product and a metered price of 0.10 USD/unit
  - a test clock set 33 days ago, with customers "acme" and "bolt" on it, each with a monthly subscription
  - usage events, one invoice per customer finalized by advancing the clock, then one late event, and two events
    for a customer Stripe doesn't know: one Stripe refuses at once (v1), one it accepts and reports later (v2 stream)
It takes 2–5 minutes. Teardown deletes the clock (and with it the customers and subscriptions).
EOF
  confirm "Create it?"
  init_env; mkdir -p "$ENV_DIR/stripe"; : > "$ENV_DIR/stripe/sent.jsonl"

  local now t0 tag
  now=$(date -u +%s)
  t0=$(( (now - 33*86400) / 60 * 60 ))      # minute-aligned, so kirbege scan can confirm what it finds
  tag=$(openssl rand -hex 3)
  EVENT_NAME="mt_setup_$tag"
  state_set STRIPE_EVENT_NAME "$EVENT_NAME"

  say "Meter $EVENT_NAME"
  local meter; meter=$(stripe_api POST /v1/billing/meters \
    --data-urlencode "display_name=Kirbege setup $tag" --data-urlencode "event_name=$EVENT_NAME" \
    --data-urlencode "default_aggregation[formula]=sum" \
    --data-urlencode "customer_mapping[type]=by_id" --data-urlencode "customer_mapping[event_payload_key]=stripe_customer_id" \
    --data-urlencode "value_settings[event_payload_key]=value" | jget id)
  state_set STRIPE_METER "$meter"; note "$meter"

  say "Product and price"
  local product price
  product=$(stripe_api POST /v1/products --data-urlencode "name=Kirbege setup $tag" | jget id)
  state_set STRIPE_PRODUCT "$product"
  price=$(stripe_api POST /v1/prices --data-urlencode "product=$product" --data-urlencode "currency=usd" \
    --data-urlencode "unit_amount_decimal=10" --data-urlencode "recurring[interval]=month" \
    --data-urlencode "recurring[usage_type]=metered" --data-urlencode "recurring[meter]=$meter" | jget id)
  state_set STRIPE_PRICE "$price"; note "$price (0.10 USD per unit)"

  say "Test clock at $(iso "$t0")"
  local clock; clock=$(stripe_api POST /v1/test_helpers/test_clocks --data-urlencode "frozen_time=$t0" \
    --data-urlencode "name=Kirbege setup $tag" | jget id)
  state_set STRIPE_CLOCK "$clock"; note "$clock"; CLOCK_NOW=$t0

  say "Customers and subscriptions"
  local acme bolt sub period_end
  acme=$(stripe_api POST /v1/customers --data-urlencode "name=acme" --data-urlencode "email=acme@example.com" \
    --data-urlencode "test_clock=$clock" --data-urlencode "metadata[app_id]=acme" | jget id)
  bolt=$(stripe_api POST /v1/customers --data-urlencode "name=bolt" --data-urlencode "email=bolt@example.com" \
    --data-urlencode "test_clock=$clock" --data-urlencode "metadata[app_id]=bolt" | jget id)
  state_set STRIPE_CUSTOMER_ACME "$acme"; state_set STRIPE_CUSTOMER_BOLT "$bolt"
  for c in "$acme" "$bolt"; do
    sub=$(stripe_api POST /v1/subscriptions --data-urlencode "customer=$c" --data-urlencode "items[0][price]=$price" \
      --data-urlencode "collection_method=send_invoice" --data-urlencode "days_until_due=30")
    period_end=$(printf '%s' "$sub" | jget 'items.data.0.current_period_end')
    [ -n "$period_end" ] || period_end=$(printf '%s' "$sub" | jget 'current_period_end')
  done
  [ -n "$period_end" ] || die "could not read the subscription's period end"
  state_set STRIPE_PERIOD_START "$(iso "$t0")"; state_set STRIPE_PERIOD_END "$(iso "$period_end")"
  note "acme $acme, bolt $bolt; period $(iso "$t0") → $(iso "$period_end")"

  say "Advancing the clock 10 days, then sending usage"
  clock_advance "$clock" $(( t0 + 10*86400 ))
  local d=86400
  # Stripe identifiers are unique across the whole account, so every ID carries this fixture's tag.
  # The app's ledger: everything that happened. What was sent differs on purpose, to give each check something to find.
  cat > "$ENV_DIR/stripe/ledger.csv" <<EOF
id,customer,quantity,timestamp
$tag-acme-1,acme,600,$(iso $((t0 + 1*d)))
$tag-acme-2,acme,500,$(iso $((t0 + 2*d)))
$tag-acme-3,acme,400,$(iso $((t0 + 3*d)))
$tag-acme-4,acme,700,$(iso $((t0 + 6*d)))
$tag-bolt-1,bolt,300,$(iso $((t0 + 2*d)))
$tag-bolt-2,bolt,200,$(iso $((t0 + 4*d)))
$tag-bolt-3,bolt,100,$(iso $((t0 + 5*d)))
$tag-bolt-4,bolt,150,$(iso $((t0 + 7*d)))
EOF
  send_event "$tag-acme-1" "$acme" 600 $((t0 + 1*d))
  send_event "$tag-acme-2" "$acme" 500 $((t0 + 2*d))
  # acme-3 is never sent: a worker crashed (only the ledger shows it).
  send_event "$tag-bolt-1" "$bolt" 300 $((t0 + 2*d))
  send_event "$tag-bolt-2" "$bolt" 200 $((t0 + 4*d))
  # bolt-3 and bolt-4 go out with a wrong customer ID (a mapping bug).
  local refused; refused=$(send_event_refused "$tag-bolt-3" "cus_kirbege_unknown_$tag" 100 $((t0 + 5*d)))
  note "bolt-3 via v1: Stripe answered HTTP $refused at once (logged as refused)"
  send_event_stream "$tag-bolt-4" "cus_kirbege_unknown_$tag" 150 $((t0 + 7*d))
  note "bolt-4 via the v2 stream: accepted; Stripe reports it later"
  note "acme-3 held back: never sent"

  say "Advancing past the period end so Stripe creates and finalizes the invoices"
  note "(waiting ~60 s first so Stripe has aggregated the events)"
  sleep 60
  clock_advance "$clock" $(( period_end + 2*3600 ))
  local inv status tries
  for c in "$acme" "$bolt"; do
    for tries in 1 2 3; do
      inv=$(stripe_api GET /v1/invoices -G --data-urlencode "customer=$c" --data-urlencode "limit=1")
      status=$(printf '%s' "$inv" | jget 'data.0.status')
      [ "$status" = open ] || [ "$status" = paid ] && break
      note "invoice is '${status:-none}'; advancing another 2 hours"
      clock_advance "$clock" $(( period_end + (2 + 2*tries)*3600 ))
    done
    note "$(printf '%s' "$inv" | jget 'data.0.id'): $status"
  done

  say "Sending a late event (inside the period, after the invoice closed)"
  send_event "$tag-acme-4" "$acme" 700 $((t0 + 6*d))
  note "Stripe counts it in the meter but bills it on no invoice: kirbege scan should find it"

  printf 'account_id,stripe_customer_id\nacme,%s\nbolt,%s\n' "$acme" "$bolt" > "$ENV_DIR/stripe/customers.csv"
  cat > "$ENV_DIR/stripe/kirbege.yml" <<EOF
# Written by scripts/setup-test-env.sh for the Stripe test fixture $tag.
version: 1
meter: { eventName: $EVENT_NAME, profile: stripe }
plans:
  usage:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.10" }
    stripe: { price: $price }
EOF
  state_set STRIPE_READY 1
  say "Stripe fixture ready"
  note "Stripe's error report for bolt-4 can take a while. Later, run: $0 stripe-errors"
  cmd_status_stripe
}

cmd_stripe_errors() {
  local meter; meter=$(state_get STRIPE_METER)
  [ -n "$meter" ] || die "no Stripe fixture: run $0 stripe first"
  stripe_key
  say "Fetching meter error reports for $meter"
  local list ids
  list=$(stripe_api GET /v2/core/events -G --data-urlencode "object_id=$meter" -H "Stripe-Version: $STRIPE_V2_VERSION")
  ids=$(printf '%s' "$list" | py 'import json,sys; print("\n".join(e["id"] for e in json.load(sys.stdin).get("data",[]) if e.get("type") in ("v1.billing.meter.error_report_triggered","v1.billing.meter.no_meter_found")))')
  if [ -z "$ids" ]; then
    note "none yet. Stripe sends error reports on its own schedule; try again in an hour."
    return 0
  fi
  local out="$ENV_DIR/stripe/stripe-errors.json"
  { echo '['; local first=1; for id in $ids; do
      [ $first = 1 ] || echo ','; first=0
      stripe_api GET "/v2/core/events/$id" -H "Stripe-Version: $STRIPE_V2_VERSION"
    done; echo ']'; } > "$out"
  note "✓ $(echo "$ids" | wc -l) report(s) saved to $out"
  note "This is the first real report Kirbege will parse: compare it with the guide's assumptions."
}

cmd_status_stripe() {
  [ "$(state_get STRIPE_READY)" = 1 ] || { note "Stripe: not set up"; return 0; }
  local dir="$ENV_DIR/stripe" errors=""
  [ -f "$dir/stripe-errors.json" ] && errors=" --stripe-meter-errors stripe-errors.json"
  cat <<EOF

Stripe test fixture (meter $(state_get STRIPE_METER), clock $(state_get STRIPE_CLOCK))
  Expected findings: acme-3 never sent (400 units, 40.00 USD); acme-4 counted but not invoiced (700 units,
  70.00 USD); bolt-3 refused at once, logged as refused (100 units, 10.00 USD); bolt-4 accepted by the v2 stream
  and refused later (150 units, 15.00 USD: confirmed once Stripe's error report is added; it arrives in minutes).
  Each command needs STRIPE_SECRET_KEY in the environment (it is never saved):

  cd $dir
  $CLI scan --test-clock $(state_get STRIPE_CLOCK)   # counted vs invoiced, no config
  $CLI drift --from stripe kirbege.yml             # plan vs Stripe price and meter
  $CLI stripe probe                           # Stripe's ingest rules vs Kirbege's model
  $CLI assure -c kirbege.yml --ledger ledger.csv --recording sent.jsonl --customer-map customers.csv \\
      --usage-from stripe --invoices-from stripe --start $(state_get STRIPE_PERIOD_START) --end $(state_get STRIPE_PERIOD_END)$errors
EOF
}

teardown_stripe() {
  local clock meter product price
  clock=$(state_get STRIPE_CLOCK); meter=$(state_get STRIPE_METER); product=$(state_get STRIPE_PRODUCT); price=$(state_get STRIPE_PRICE)
  [ -n "$clock$meter$product" ] || { note "Stripe: nothing to remove"; return 0; }
  stripe_key
  say "Removing the Stripe test fixture"
  [ -n "$clock" ]   && stripe_api DELETE "/v1/test_helpers/test_clocks/$clock" >/dev/null && note "deleted clock $clock (and its customers and subscriptions)"
  [ -n "$price" ]   && stripe_api POST "/v1/prices/$price" --data-urlencode "active=false" >/dev/null && note "archived price $price"
  [ -n "$product" ] && stripe_api POST "/v1/products/$product" --data-urlencode "active=false" >/dev/null && note "archived product $product"
  [ -n "$meter" ]   && stripe_api POST "/v1/billing/meters/$meter/deactivate" >/dev/null && note "deactivated meter $meter (Stripe meters can't be deleted)"
  rm -rf "$ENV_DIR/stripe"
  for k in STRIPE_CLOCK STRIPE_METER STRIPE_PRODUCT STRIPE_PRICE STRIPE_EVENT_NAME STRIPE_CUSTOMER_ACME STRIPE_CUSTOMER_BOLT STRIPE_PERIOD_START STRIPE_PERIOD_END STRIPE_READY; do
    grep -vE "^$k=" "$STATE" > "$STATE.tmp" || true; mv "$STATE.tmp" "$STATE"
  done
}

# ----------------------------------------------------------------------------------------------------------- lago

lago_compose() { (cd "$LAGO_DIR" && API_PORT=$LAGO_PORT LAGO_API_URL=http://localhost:$LAGO_PORT $ENGINE compose -p $LAGO_PROJECT --env-file "$ENV_DIR/lago/.env" -f docker-compose.yml -f "$ENV_DIR/lago/compose.override.yml" "$@"); }

cmd_lago() {
  need "$ENGINE"; need git; need curl; need openssl; need python3
  $ENGINE info >/dev/null 2>&1 || die "$ENGINE isn't reachable"
  init_env; mkdir -p "$ENV_DIR/lago"; chmod 700 "$ENV_DIR/lago"

  if [ ! -d "$LAGO_DIR/.git" ]; then
    say "Fetching Lago at $LAGO_COMMIT"
    mkdir -p "$LAGO_DIR"
    git -C "$LAGO_DIR" init -q
    git -C "$LAGO_DIR" remote add origin https://github.com/getlago/lago.git
    git -C "$LAGO_DIR" fetch -q --depth 1 origin "$LAGO_COMMIT"
    git -C "$LAGO_DIR" checkout -q FETCH_HEAD
  fi

  if [ ! -f "$ENV_DIR/lago/.env" ]; then
    say "Generating Lago's local secrets"
    ( umask 077; cat > "$ENV_DIR/lago/.env" <<EOF
SECRET_KEY_BASE=$(openssl rand -hex 64)
LAGO_RSA_PRIVATE_KEY=$(openssl genrsa 2048 2>/dev/null | base64 | tr -d '\n')
LAGO_ENCRYPTION_PRIMARY_KEY=$(openssl rand -hex 32)
LAGO_ENCRYPTION_DETERMINISTIC_KEY=$(openssl rand -hex 32)
LAGO_ENCRYPTION_KEY_DERIVATION_SALT=$(openssl rand -hex 32)
LAGO_DISABLE_PDF_GENERATION=true
LAGO_DISABLE_SEGMENT=true
LAGO_CREATE_ORG=true
LAGO_ORG_NAME=Kirbege Verify
LAGO_ORG_USER_EMAIL=admin@kirbege.local
LAGO_ORG_USER_PASSWORD=$(openssl rand -hex 16)
LAGO_ORG_API_KEY=$(openssl rand -hex 24)
EOF
    )
    # Keep Postgres and Redis off the host's ports.
    printf 'services:\n  db:\n    ports: !reset []\n  redis:\n    ports: !reset []\n' > "$ENV_DIR/lago/compose.override.yml"
  fi

  # Lago's compose file fixes its container names, so only one Lago can exist on this machine.
  local other; other=$(engine_ps_projects | awk -v p="$LAGO_PROJECT" '$2!=p{print $1}' | tr '\n' ' ')
  [ -z "$other" ] || die "another Lago's containers exist ($other). Remove them first (docker compose down, in that Lago's folder)"
  say "Starting Lago (API on port $LAGO_PORT; the first start pulls images and migrates, several minutes)"
  lago_compose up -d db redis migrate api api-worker api-clock 2>&1 | grep -v 'level=warning' || true
  lago_compose ps -q api 2>/dev/null | grep -q . || die "Lago's containers didn't start (see the output above)"
  local i; for i in $(seq 1 100); do curl -sf "localhost:$LAGO_PORT/health" >/dev/null && break; sleep 3; done
  curl -sf "localhost:$LAGO_PORT/health" >/dev/null || die "Lago didn't become healthy; see: $ENGINE compose -p $LAGO_PROJECT logs api migrate"
  note "✓ healthy"

  local key api; key=$(grep '^LAGO_ORG_API_KEY=' "$ENV_DIR/lago/.env" | cut -d= -f2); api="http://localhost:$LAGO_PORT/api/v1"
  lp() {  # POST, tolerating "already exists" so the step can be run again
    local out code; out=$(printf 'header = "Authorization: Bearer %s"\n' "$key" | curl -sS -K - -X POST "$api/$1" -H 'Content-Type: application/json' -d "$2" -w $'\n%{http_code}')
    code=${out##*$'\n'}
    case "$code" in 2*) printf '%s' "${out%$'\n'*}";; 422) printf '';; *) die "Lago POST $1 → HTTP $code: ${out%$'\n'*}";; esac
  }
  lg() { printf 'header = "Authorization: Bearer %s"\n' "$key" | curl -sS -K - "$api/$1"; }

  say "Creating the metric, plan, customers and subscriptions"
  lp billable_metrics '{"billable_metric":{"name":"LLM tokens","code":"litellm_tokens","aggregation_type":"sum_agg","field_name":"total_tokens"}}' >/dev/null
  local bm; bm=$(lg billable_metrics/litellm_tokens | jget 'billable_metric.lago_id')
  lp plans "{\"plan\":{\"name\":\"Tokens\",\"code\":\"tokens\",\"interval\":\"monthly\",\"amount_cents\":0,\"amount_currency\":\"USD\",\"pay_in_advance\":false,\"charges\":[{\"billable_metric_id\":\"$bm\",\"charge_model\":\"standard\",\"properties\":{\"amount\":\"0.001\"}}]}}" >/dev/null
  local start; start="$(date -u +%Y-%m)-01T00:00:00Z"
  for c in acme bolt; do
    lp customers "{\"customer\":{\"external_id\":\"$c\",\"name\":\"$c\",\"currency\":\"USD\"}}" >/dev/null
    lp subscriptions "{\"subscription\":{\"external_customer_id\":\"$c\",\"plan_code\":\"tokens\",\"external_id\":\"$c\",\"billing_time\":\"calendar\",\"subscription_at\":\"$start\"}}" >/dev/null
  done
  ( umask 077; printf 'LAGO_API_KEY=%s\nLAGO_API_URL=http://localhost:%s/api/v1\n' "$key" "$LAGO_PORT" > "$ENV_DIR/lago.env" )
  state_set LAGO_READY 1; state_set LAGO_PORT "$LAGO_PORT"
  say "Lago ready"
  cmd_status_lago
}

cmd_status_lago() {
  [ "$(state_get LAGO_READY)" = 1 ] || { note "Lago: not set up"; return 0; }
  cat <<EOF

Lago on http://localhost:$LAGO_PORT (metric litellm_tokens, plan tokens, customers acme and bolt)
  set -a; . $ENV_DIR/lago.env; set +a
  $ROOT/examples/reference-runs/litellm-lago/run-live.sh      # sends like LiteLLM, then runs assure against Lago
  Stop:  (cd $LAGO_DIR && $ENGINE compose -p $LAGO_PROJECT stop)
EOF
}

teardown_lago() {
  [ -d "$LAGO_DIR" ] && [ -f "$ENV_DIR/lago/.env" ] || { note "Lago: nothing to remove"; return 0; }
  say "Removing Lago's containers and volumes"
  lago_compose down -v 2>&1 | grep -v 'level=warning' || true
  rm -rf "$ENV_DIR/lago" "$ENV_DIR/lago.env"
  grep -v '^LAGO_READY=' "$STATE" > "$STATE.tmp" || true; mv "$STATE.tmp" "$STATE"
  note "(Lago's source stays in $LAGO_DIR; delete it to free the space)"
}

# ------------------------------------------------------------------------------------------------------------ hub

cmd_hub() {
  need openssl; init_env
  local k="$ENV_DIR/hub-encryption.key"
  if [ -f "$k" ]; then note "hub key already exists: $k"
  else ( umask 077; openssl rand -base64 32 > "$k" ); say "Created the hub's encryption key ($k, mode 600)"; fi
  state_set HUB_READY 1
  cmd_status_hub
}
cmd_status_hub() {
  [ "$(state_get HUB_READY)" = 1 ] || { note "Hub: not set up"; return 0; }
  cat <<EOF

Hub (local, emails printed to the log instead of sent)
  cd $ROOT && HUB_ENCRYPTION_KEY="\$(cat $ENV_DIR/hub-encryption.key)" HUB_DATA_DIR=$ENV_DIR/hub-data \\
    HUB_DEV_EMAIL_TO_LOG=1 PORT=8787 node apps/hub/dist/server.js
EOF
}

# ---------------------------------------------------------------------------------------------------------- main

cmd_status() { say "Test environment ($ENV_DIR)"; cmd_status_hub; cmd_status_lago; cmd_status_stripe; }

args=()
for a in "$@"; do case "$a" in -y|--yes) YES=1;; -h|--help) sed -n '2,27p' "$0"; exit 0;; *) args+=("$a");; esac; done
set -- "${args[@]:-}"

case "${1:-}" in
  check) cmd_check ;;
  build) cmd_build ;;
  stripe) cmd_stripe ;;
  stripe-errors) cmd_stripe_errors ;;
  lago) cmd_lago ;;
  hub) cmd_hub ;;
  status) cmd_status ;;
  all) cmd_check; cmd_build; cmd_hub; cmd_lago; cmd_stripe ;;
  teardown)
    case "${2:-all}" in
      stripe) teardown_stripe ;; lago) teardown_lago ;;
      all) teardown_stripe; teardown_lago ;;
      *) die "teardown what? stripe, lago or all" ;;
    esac ;;
  *) sed -n '2,27p' "$0"; exit 1 ;;
esac
