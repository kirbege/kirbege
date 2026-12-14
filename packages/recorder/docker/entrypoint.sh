#!/bin/sh
# Starts `kirbege record` for a test run in a container. The scenario file at $KIRBEGE_CONFIG (default
# /config/billing-tests.yml), when mounted, prices what is sent for /__kirbege/bill and /expect. Arguments are
# passed on: docker run ... kirbege/recorder --faults flaky-network
set -eu
config="${KIRBEGE_CONFIG:-/config/billing-tests.yml}"
set -- record --host 0.0.0.0 --port "${PORT:-12111}" -o "${KIRBEGE_OUTPUT:-/recordings/usage.jsonl}" "$@"
if [ -f "$config" ]; then set -- "$@" --config "$config"; fi
exec node /app/packages/cli/dist/bin.js "$@"
