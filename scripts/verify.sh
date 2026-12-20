#!/usr/bin/env bash
# Every verification Kirbege relies on, by name. What each proves is in docs/verification.md.
#
#   scripts/verify.sh list                     the checks, what they need, and how long they take
#   scripts/verify.sh offline                  typecheck, unit, source facts, release check (no keys, no network
#                                              beyond git and npm)
#   scripts/verify.sh <check> [<check> ...]    run some checks; exit 1 if any fails
#
# Containers: CONTAINER_ENGINE=podman (default when installed) or docker. `container` and `reference` run inside
# a container built from scripts/verify/Containerfile; `lago` runs Lago with compose on the same engine.
# Keys come from the environment only (never arguments, never written): STRIPE_SECRET_KEY (test mode),
# METRONOME_API_TOKEN (sandbox). A check whose key is missing is reported as skipped, not passed.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
ENGINE=${CONTAINER_ENGINE:-$(command -v podman >/dev/null 2>&1 && echo podman || echo docker)}
IMAGE=localhost/kirbege-verify:latest
declare -A RESULT

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

build() { [ -f packages/cli/dist/bin.js ] && [ -z "${REBUILD:-}" ] || npm run build >/dev/null; }
image() { $ENGINE build -q -t "$IMAGE" -f scripts/verify/Containerfile scripts/verify >/dev/null; }
# The committed tree (HEAD), not the working folder: proves the checks pass from what is in git.
in_container() {
  image || return 1
  git archive --format=tar HEAD | $ENGINE run --rm -i --security-opt label=disable -e CI=1 "$IMAGE" \
    bash -c 'mkdir -p /work/repo && tar -x -C /work/repo && cd /work/repo && '"$1"
}

check_typecheck() { npm run -s typecheck; }
check_unit()      { npx vitest run; }
check_e2e()       { build && npm run -s test:e2e; }
check_coverage()  { npm run -s coverage; }
check_accuracy()  { npx vitest run packages/core/test/accuracy.test.ts --testTimeout=600000; }
check_mutation()  { npm run -s mutation; }
check_generated() { npm run -s test:generated; }
check_release()   { [ -x gitlab-only/scripts/release.sh ] || return 77; gitlab-only/scripts/release.sh; }   # maintainers only (not on GitHub)
check_source()    { node scripts/verify/source-facts.mjs ${SOURCE_LATEST:+--latest}; }
check_drift()     { node scripts/verify/source-facts.mjs --latest; }
check_container() { in_container 'npm ci --no-audit --no-fund >/dev/null && npm run -s typecheck && npx vitest run && npm run -s build >/dev/null && npm run -s test:e2e'; }
check_reference() { in_container 'npm ci --no-audit --no-fund >/dev/null && WORK=/work/ref bash examples/reference-runs/run.sh'; }
# The hub's tests (tenant isolation by row-level security included) on a real Postgres 16, as CI's hub-postgres job.
check_postgres() {
  local name=kirbege-verify-pg pw; pw=$(openssl rand -hex 12)
  $ENGINE rm -f "$name" >/dev/null 2>&1
  $ENGINE run -d --name "$name" -e POSTGRES_PASSWORD="$pw" -p 127.0.0.1::5432 docker.io/library/postgres:16-alpine >/dev/null || return 1
  local port; port=$($ENGINE port "$name" 5432/tcp | head -1 | sed 's/.*://')
  local i; for i in $(seq 1 60); do $ENGINE exec "$name" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
  HUB_TEST_DATABASE_URL="postgres://postgres:$pw@127.0.0.1:$port/postgres" npx vitest run apps/hub; local code=$?
  $ENGINE rm -f "$name" >/dev/null
  return $code
}
# A fresh Lago (pinned commit) in its own settings folder and compose project, removed afterwards, so every run
# starts from nothing. Lago's compose file fixes container names: an engine already running another Lago is refused
# (Podman is the default, so a Lago kept on Docker is left alone).
check_lago() {
  build || return 1
  local env="$ROOT/.kirbege-env/verify-lago" out
  export KIRBEGE_ENV_DIR="$env" LAGO_PROJECT=kirbege-verify-lago LAGO_PORT="${LAGO_PORT:-3310}" CONTAINER_ENGINE=$ENGINE
  scripts/setup-test-env.sh --yes lago || { scripts/setup-test-env.sh --yes teardown lago; return 1; }
  ( set -a; . "$env/lago.env"; set +a
    npx vitest run -c vitest.live.config.ts packages/providers/test/live || exit 1
    out=$(examples/reference-runs/litellm-lago/run-live.sh); echo "$out"
    # docs/open-source-verification.md, section 3: the call lost in the outage, and the re-sent call.
    grep -q 'Confirmed · Missing usage · bolt · not billed 1.50 USD' <<<"$out" && grep -q 'Investigate · Unexplained difference · acme · over-billed 0.30 USD' <<<"$out" \
      || { echo "✗ assure did not report what docs/open-source-verification.md records"; exit 1; }
    echo "✓ assure reports bolt 1.50 USD confirmed and acme 0.30 USD to investigate, as recorded" )
  local code=$?
  scripts/setup-test-env.sh --yes teardown lago >/dev/null 2>&1; rm -rf "$env"
  git checkout -q -- examples/reference-runs/litellm-lago/usage.csv 2>/dev/null   # the sender rewrites it with today's dates
  unset KIRBEGE_ENV_DIR LAGO_PROJECT
  return $code
}
check_stripe() {
  [[ "${STRIPE_SECRET_KEY:-}" =~ ^(sk|rk)_test_ ]] || return 77
  build && npx vitest run -c vitest.live.config.ts packages/stripe/test/live && node packages/cli/dist/bin.js stripe probe
}
check_stripe-drafts() {
  [[ "${STRIPE_SECRET_KEY:-}" =~ ^(sk|rk)_test_ ]] || return 77
  build && node scripts/verify/stripe-drafts-price-change.mjs run
}
check_metronome() {
  [ -n "${METRONOME_API_TOKEN:-}" ] || return 77
  npx vitest run -c vitest.live.config.ts packages/metronome/test/live || return 1
  if [ "${METRONOME_SANDBOX:-}" = 1 ]; then node scripts/verify/metronome-probe.mjs; else echo "(ingest probe skipped: set METRONOME_SANDBOX=1 if the token is a sandbox's)"; fi
}
check_metronome-contracts() {
  [ -n "${METRONOME_API_TOKEN:-}" ] && [ "${METRONOME_SANDBOX:-}" = 1 ] || return 77
  build && node scripts/verify/metronome-contracts.mjs run
}
check_recorder-image() { CONTAINER_ENGINE="$ENGINE" node scripts/verify/recorder-image.mjs; }
check_cli-image() { CONTAINER_ENGINE="$ENGINE" node scripts/verify/cli-image.mjs; }
check_stripe-credit-notes() {
  [[ "${STRIPE_SECRET_KEY:-}" =~ ^(sk|rk)_test_ ]] || return 77
  build && node scripts/verify/stripe-credit-notes.mjs run
}
check_stripe-windows() {
  [[ "${STRIPE_SECRET_KEY:-}" =~ ^(sk|rk)_test_ ]] || return 77
  build && node scripts/verify/stripe-billing-windows.mjs run
}
check_stripe-package-price() {
  [[ "${STRIPE_SECRET_KEY:-}" =~ ^(sk|rk)_test_ ]] || return 77
  build && node scripts/verify/stripe-package-price.mjs run
}
# In no group: it measures only when it runs every day (the scheduled job, SCHEDULE=probe in .gitlab-ci.yml). A run by
# hand on a day the job also runs changes nothing: that day's identifiers are then repeats.
check_dedupe-window() {
  [[ "${STRIPE_SECRET_KEY:-}" =~ ^(sk|rk)_test_ ]] || { [ -n "${METRONOME_API_TOKEN:-}" ] && [ "${METRONOME_SANDBOX:-}" = 1 ]; } || return 77
  node scripts/verify/dedupe-window.mjs
}
check_stripe-credit-grants() {
  [[ "${STRIPE_SECRET_KEY:-}" =~ ^(sk|rk)_test_ ]] || return 77
  build && node scripts/verify/stripe-credit-grants.mjs run
}

list() {
  cat <<'L'
check           needs                         time     what it shows
typecheck       -                             1 min    the code compiles
unit            -                             1 min    997+ tests: engine, readers (fakes shaped like real answers), CLI, hub
e2e             Chromium                      2 min    the hub in a real browser
coverage        -                             3 min    statement and branch coverage
accuracy        -                             5 min    planted-fault benchmark (docs/accuracy.md), checked against docs/accuracy.json
generated       -                             3 min    the tests that make up their own cases; KIRBEGE_RUNS and KIRBEGE_SEED run others
mutation        -                             3 h      tests catch changed code (Stryker); MUTATION_PART=<part> runs one of seven
release         -                             3 min    packed packages install in an empty folder and run the example
source          git                           1 min    every "from source" provider fact, at its pinned commit
drift           git                           2 min    the same facts on each provider's current code
container       podman or docker              10 min   typecheck, unit and e2e from a clean checkout of HEAD, in a container
postgres        podman or docker              2 min    the hub's tests, tenant isolation included, on a real Postgres 16
reference       podman or docker              15 min   other projects' integrations (Metronome tutorial, vBilling, LiteLLM) run and reconciled, in a container
lago            podman or docker              10 min   a real Lago (pinned): readers' contract and the LiteLLM run against it
stripe          STRIPE_SECRET_KEY (test)      2 min    Stripe contract checks and ingest rules (stripe probe)
stripe-drafts   STRIPE_SECRET_KEY (test)      10 min   draft invoices and mid-period price changes (V8, V2), with assure's amounts
metronome       METRONOME_API_TOKEN           6 min    Metronome contract checks; with METRONOME_SANDBOX=1, 9 ingest rules probed
metronome-contracts  METRONOME_API_TOKEN + METRONOME_SANDBOX=1  5 min  overrides and credits end to end, through assure
stripe-credit-notes  STRIPE_SECRET_KEY (test)     1 min    credit notes end to end: Stripe's fields, the reader, the finding
stripe-windows  STRIPE_SECRET_KEY (test)      15 min   billing window edges: period end, mid-minute start, several and tiered price changes, another meter, cancellation
stripe-credit-grants  STRIPE_SECRET_KEY (test)    6 min    billing credits end to end: which grants Stripe uses on an invoice, the reader's positions, assure's findings
stripe-package-price  STRIPE_SECRET_KEY (test)    4 min    the quantity on a package price's invoice line, through scan
dedupe-window   STRIPE_SECRET_KEY (test) and/or METRONOME_API_TOKEN + METRONOME_SANDBOX=1  2 min  how long an identifier is remembered: one day's sends and the day before's readings (in no group; scheduled daily)
recorder-image  podman or docker              3 min    the recording server's image: token required, records, prices, 404 hints, pytest plugin
cli-image       podman or docker              3 min    the command line's image: version, unprivileged, no port, assure on a mounted example
Groups: offline = typecheck unit source release; sandbox = stripe stripe-drafts stripe-credit-notes stripe-windows stripe-credit-grants stripe-package-price metronome metronome-contracts lago; all = everything but mutation.
L
}

[ $# -gt 0 ] || { list; exit 0; }
case "$1" in list) list; exit 0 ;; esac
CHECKS=()
for a in "$@"; do
  case "$a" in
    offline) CHECKS+=(typecheck unit source release) ;;
    sandbox) CHECKS+=(stripe stripe-drafts stripe-credit-notes stripe-windows stripe-credit-grants stripe-package-price metronome metronome-contracts lago) ;;
    all)     CHECKS+=(typecheck unit e2e coverage accuracy release source drift container postgres reference recorder-image cli-image lago stripe stripe-drafts stripe-credit-notes stripe-windows stripe-credit-grants stripe-package-price metronome metronome-contracts) ;;
    *)       declare -F "check_$a" >/dev/null || { echo "unknown check: $a (scripts/verify.sh list)"; exit 2; }; CHECKS+=("$a") ;;
  esac
done

fail=0
for c in "${CHECKS[@]}"; do
  say "$c"
  start=$SECONDS
  "check_$c"; code=$?
  t=$((SECONDS - start))
  case $code in
    0)  RESULT[$c]="✓ passed (${t}s)" ;;
    77) RESULT[$c]="- skipped: its key is not set" ;;
    *)  RESULT[$c]="✗ FAILED (exit $code, ${t}s)"; fail=1 ;;
  esac
done
say "Summary ($(date -u +%Y-%m-%dT%H:%MZ), $(git rev-parse --short HEAD))"
for c in "${CHECKS[@]}"; do printf '  %-14s %s\n' "$c" "${RESULT[$c]}"; done
exit $fail
