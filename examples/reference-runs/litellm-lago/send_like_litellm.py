"""
Sends what LiteLLM's Lago callback sends (litellm/integrations/lago.py, BerriAI/litellm commit 1e1aeb1), for five
LLM calls. A reproduction of its payload and error handling, not LiteLLM itself:
  - transaction_id is a fresh uuid4 on every send (the response id is computed and discarded);
  - no timestamp (Lago then uses the arrival time);
  - external_subscription_id is the customer id (LAGO_API_CHARGE_BY=end_user_id);
  - on an HTTP error LiteLLM's logging layer logs the exception and drops the event: no retry.
It also writes usage.csv: what the app knows it served (response id, user, tokens, time).

Against a real Lago (run-live.sh) three settings stand in for what happens in production:
  LAGO_API_KEY   the real key (the recorder accepts any);
  OUTAGE_CALL    the call (1-5) sent while Lago is unreachable;
  RESEND_CALL    the call whose event is sent a second time, as any re-send would be. LiteLLM makes a new
                 uuid4 for it, exactly as for the first send.
"""
import json, os, urllib.request, uuid
base = (os.environ.get("LAGO_API_BASE") or os.environ["KIRBEGE_RECORDER_URL"]).rstrip("/") + "/api/v1/events"
import datetime
today = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
calls = [("chatcmpl-001", "acme", 1200), ("chatcmpl-002", "acme", 800), ("chatcmpl-003", "bolt", 1500), ("chatcmpl-004", "bolt", 700), ("chatcmpl-005", "acme", 300)]
with open("usage.csv", "w") as f:
    f.write("id,customer,quantity,timestamp\n")
    for i, (rid, user, tokens) in enumerate(calls):
        f.write(f"{rid},{user},{tokens},{today}T00:0{i}:00Z\n")
key = os.environ.get("LAGO_API_KEY", "lago_key")
outage = int(os.environ.get("OUTAGE_CALL", "0"))
resend = int(os.environ.get("RESEND_CALL", "0"))
sends = [c for i, c in enumerate(calls, 1) for _ in range(2 if i == resend else 1)]
for n, (rid, user, tokens) in enumerate(sends, 1):
    i = [c[0] for c in calls].index(rid) + 1
    url = "http://127.0.0.1:9/api/v1/events" if i == outage else base  # port 9: nothing listens, as in an outage
    body = {"event": {"transaction_id": str(uuid.uuid4()), "external_subscription_id": user, "code": "litellm_tokens",
                      "properties": {"model": "gpt-4o-mini", "response_cost": 0.001, "prompt_tokens": tokens // 2, "completion_tokens": tokens - tokens // 2, "total_tokens": tokens}}}
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "Authorization": "Bearer " + key}, method="POST")
    try:
        urllib.request.urlopen(req, timeout=5).read()
    except Exception as e:  # LiteLLM: "LiteLLM.LoggingError: [Non-Blocking] ..." and nothing else
        print(f"{rid}: dropped after {type(e).__name__}")
