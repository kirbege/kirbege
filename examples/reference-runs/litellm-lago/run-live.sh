#!/bin/sh
# The LiteLLM reproduction against a real Lago instead of the recorder. Needs a running Lago (see README in
# docs/open-source-verification.md) with the metric and plan in kirbege-live.yml, customers acme and bolt, and
# subscriptions whose external_id is the customer id. Call 3 is sent during an outage; call 5 is sent twice.
#   LAGO_API_KEY=… LAGO_API_URL=http://localhost:3300/api/v1 ./run-live.sh [period]
set -eu
cd "$(dirname "$0")"
: "${LAGO_API_KEY:?set LAGO_API_KEY}" "${LAGO_API_URL:?set LAGO_API_URL}"
LAGO_API_BASE="${LAGO_API_URL%/api/v1}" OUTAGE_CALL=3 RESEND_CALL=5 python3 -I send_like_litellm.py
sleep 5  # Lago aggregates events asynchronously
node ../../../packages/cli/dist/bin.js assure -c kirbege-live.yml --period "${1:-$(date -u +%Y-%m)}"
