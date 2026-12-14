"""
Drives the REAL Metronome billing tutorial app (unmodified) against Kirbege's stand-in for Metronome, and writes
the app's own usage ledger: one row per image it served, with the transaction_id it assigned.

Usage (run by `kirbege record ... -- python3 -I drive.py <tutorial-dir> <workdir> <ledger.csv> [mixed]`):
the recorder sets KIRBEGE_RECORDER_URL; the tutorial's Metronome SDK is pointed at it with METRONOME_BASE_URL.

Phases, on the 'ultra' tier (10 cents per image in the tutorial's price list), or with `mixed` cycling through
'standard', 'high-res' and 'ultra' (2, 5 and 10 cents), priced per tier with dimensional pricing:
  A  40 images                                    normal operation
  B  1 image whose first response is lost         the SDK retries with the same transaction_id
  C  5 images while the state file is read-only,  the tutorial's _save_state() logs a warning and continues,
     then 1 more after it is writable again       so its counter repeats
  D  10 images after the state file is reset      "Delete to reset demo state": the counter restarts at 0001

Independently of Kirbege, this script counts which images Metronome bills: an image is billed only if its
transaction_id was not used before (Metronome deduplicates transaction_id for 34 days, account-wide).
"""
import csv
import json
import os
import stat
import sys
import urllib.request

tutorial, workdir, ledger_path = sys.argv[1], sys.argv[2], sys.argv[3]
mixed = len(sys.argv) > 4 and sys.argv[4] == "mixed"
TIERS = ["standard", "high-res", "ultra"] if mixed else ["ultra"]
recorder = os.environ["KIRBEGE_RECORDER_URL"]
os.environ["METRONOME_BASE_URL"] = recorder
os.environ["METRONOME_BEARER_TOKEN"] = "kirbege-dummy-token"  # never leaves this machine
os.makedirs(workdir, exist_ok=True)
os.chdir(workdir)

CUSTOMER = "c0ffee00-1234-4abc-9def-00000000a7b2"
STATE = ".metronome_config.json"


def write_state():
    if os.path.exists(STATE):
        os.chmod(STATE, stat.S_IRUSR | stat.S_IWUSR)
        os.remove(STATE)
    with open(STATE, "w") as f:
        json.dump({"customer_id": CUSTOMER}, f)


def control(path, body):
    req = urllib.request.Request(recorder + path, data=json.dumps(body).encode(), method="POST", headers={"Content-Type": "application/json"})
    urllib.request.urlopen(req).read()


write_state()
sys.path.insert(0, tutorial)
import app as tutorial_app  # noqa: E402  (the tutorial's own Flask app and Metronome client)

client = tutorial_app.app.test_client()
rows, used, tally = [], set(), {"served": 0, "billed": 0, "lost": 0}
lost_by_tier = {}
count = 0


def image(phase):
    global count
    tier = TIERS[count % len(TIERS)]
    count += 1
    res = client.post("/api/generate", json={"tier": tier})
    body = res.get_json()
    if res.status_code != 200:
        raise SystemExit(f"phase {phase}: the app answered {res.status_code}: {body}")
    tx = body["transaction_id"]
    tally["served"] += 1
    if tx in used:
        tally["lost"] += 1
        lost_by_tier[tier] = lost_by_tier.get(tier, 0) + 1
    else:
        tally["billed"] += 1
        used.add(tx)
    rows.append({"id": tx, "customer": CUSTOMER, "quantity": 1, "timestamp": body["timestamp"], "image_type": tier, "phase": phase})


control("/__kirbege/reset", {"loseResponses": [41]})  # the 41st request to Metronome: phase B
for _ in range(40):
    image("A")
image("B")
os.chmod(STATE, stat.S_IRUSR)  # read-only: _save_state() fails, logs a warning, carries on
for _ in range(5):
    image("C")
os.chmod(STATE, stat.S_IRUSR | stat.S_IWUSR)
image("C")
write_state()  # an operator resets the demo state
for _ in range(10):
    image("D")

with open(ledger_path, "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
    w.writeheader()
    w.writerows(rows)
tally["lost_by_tier"] = lost_by_tier
print(json.dumps(tally), file=sys.stderr)
