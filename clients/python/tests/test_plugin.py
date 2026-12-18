"""The pytest plugin, end to end: an inner pytest run (pytester) against a recording server the plugin starts with
this repository's CLI (packages/cli/dist, so `npm run build` first)."""
import os
import shutil
import sys

import pytest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
CLI = os.path.join(ROOT, "packages", "cli", "dist", "bin.js")
SRC = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "src"))
# pytester gives the inner run a temporary HOME, which hides a user-site pytest: pass this interpreter's path on.
PATH = [p for p in sys.path if p]

pytestmark = pytest.mark.skipif(not (shutil.which("node") and os.path.exists(CLI)), reason="needs node and the built CLI (npm run build)")

CONFIG = """version: 1
meter: { eventName: api_requests, profile: stripe }
plans:
  api: { currency: usd, usage: { type: per_unit, unitPrice: "0.05" } }
"""

# A tiny app: reports usage to Stripe Billing Meters and retries a lost response under the same identifier.
APP = '''
import time, urllib.error, urllib.parse, urllib.request

def report(base, customer, request_id, units, path="/v1/billing/meter_events", retries=2):
    body = urllib.parse.urlencode({"event_name": "api_requests", "identifier": f"{customer}_{request_id}",
        "timestamp": str(int(time.time())), "payload[stripe_customer_id]": customer, "payload[value]": str(units)}).encode()
    for _ in range(retries):
        try:
            with urllib.request.urlopen(urllib.request.Request(base + path, data=body, method="POST"), timeout=5):
                return
        except urllib.error.HTTPError as e:
            if e.code == 400:
                return  # Stripe already holds it
            if e.code < 500:
                raise
        except OSError:  # a dropped connection (RemoteDisconnected) or a refused one: retry
            pass
'''


@pytest.fixture
def inner(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("KIRBEGE_RECORDER_URL", raising=False)
    monkeypatch.setenv("PYTHONPATH", os.pathsep.join([SRC, str(pytester.path), *PATH]))
    pytester.makefile(".yml", **{"billing-tests": CONFIG})
    pytester.makepyfile(app=APP)
    pytester.makeini(f"[pytest]\nkirbege_config = billing-tests.yml\nkirbege_command = node {CLI}\n")

    def run(test_source: str):
        pytester.makepyfile(test_inner=test_source)
        return pytester.runpytest_subprocess("-p", "kirbege_recorder.pytest_plugin", "-q", "-p", "no:cacheprovider")
    return run


def test_passes_and_fails_with_the_report(inner):
    result = inner('''
import pytest
from app import report

def test_billed_once(kirbege):
    report(kirbege.url, "cus_a", "r1", 3)
    kirbege.assert_billed({"customers": {"cus_a": {"usage": 3, "total": "0.15"}}})

@pytest.mark.kirbege(lose_responses=[1])
def test_retry_after_a_lost_response(kirbege):
    report(kirbege.url, "cus_a", "r1", 3)
    kirbege.assert_billed({"customers": {"cus_a": {"usage": 3}}, "events": {"duplicate": 1}})
    assert [r["outcome"] for r in kirbege.requests()] == ["lost", "refused"]
    kirbege.assert_sent(2, customer="cus_a")
    kirbege.assert_sent(1, outcome="refused")

def test_wrong_expectation(kirbege):
    report(kirbege.url, "cus_a", "r1", 3)
    kirbege.assert_billed({"customers": {"cus_a": {"usage": 4}}})
''')
    result.assert_outcomes(passed=2, failed=1)
    result.stdout.fnmatch_lines(["*customers.cus_a.usage: expected 4, got 3*"])


def test_unanswered_window_and_unknown_customers(inner):
    result = inner('''
import datetime, urllib.error
import pytest
from app import report

NOW = datetime.datetime.now(datetime.timezone.utc)
WINDOW = {"from": (NOW - datetime.timedelta(minutes=1)).isoformat(), "to": (NOW + datetime.timedelta(hours=1)).isoformat()}

@pytest.mark.kirbege(unanswered=[WINDOW])
def test_unanswered(kirbege):
    report(kirbege.url, "cus_a", "r1", 3)
    assert [r["outcome"] for r in kirbege.requests()] == ["lost", "lost"]
    kirbege.assert_billed({"customers": {"cus_a": {"usage": 3}}})

@pytest.mark.kirbege(unknown_customers=["cus_gone"])
def test_unknown_customer(kirbege):
    with pytest.raises(urllib.error.HTTPError) as e:
        report(kirbege.url, "cus_gone", "r1", 3)
    assert e.value.code == 404
    report(kirbege.url, "cus_a", "r1", 2)
    assert [r["status"] for r in kirbege.assert_sent(1, customer="cus_gone", outcome="refused")] == [404]
    kirbege.assert_sent(1, customer="cus_a", outcome="recorded")

def test_a_misspelt_fault_is_refused(kirbege):
    with pytest.raises(TypeError, match="unknown_customer"):
        kirbege.reset(unknown_customer=["cus_gone"])
''')
    result.assert_outcomes(passed=3)


def test_assert_sent_lists_the_requests_when_the_count_is_wrong(inner):
    result = inner('''
from app import report

def test_count(kirbege):
    report(kirbege.url, "cus_a", "r1", 3)
    kirbege.assert_sent(2, customer="cus_a")
''')
    result.assert_outcomes(failed=1)
    result.stdout.fnmatch_lines(["*expected 2 usage request(s) for cus_a, got 1. The session's requests:*", "*#1 recorded 200 customers=cus_a events=1*"])


def test_sessions_are_per_test(inner):
    result = inner('''
from app import report

def test_one(kirbege):
    report(kirbege.url, "cus_a", "r1", 3)

def test_two_starts_empty(kirbege):
    assert kirbege.requests() == []
    kirbege.assert_billed({"customers": {}})
''')
    result.assert_outcomes(passed=2)


def test_a_request_that_is_not_a_usage_request_fails_the_test(inner):
    result = inner('''
import pytest
from app import report

def test_typo(kirbege):
    try:
        report(kirbege.url, "cus_a", "r1", 3, path="/v1/billing/meter_event")
    except Exception:
        pass  # an app that swallows the error: the test still fails

@pytest.mark.kirbege(allow_unexpected=True)
def test_allowed(kirbege):
    try:
        report(kirbege.url, "cus_a", "r1", 3, path="/v1/customers")
    except Exception:
        pass
''')
    result.assert_outcomes(passed=2, errors=1)
    result.stdout.fnmatch_lines(["*POST /v1/billing/meter_event  (did you mean POST /v1/billing/meter_events?)*"])


def test_a_run_with_many_requests_that_are_not_usage_requests_ends_promptly(inner):
    # The server writes a stderr line for each one. Unread, the pipe fills at 64 KB: Node keeps the rest in memory,
    # then blocks on exit flushing it, so the server outlives the plugin's 10-second wait and is killed.
    result = inner('''
import urllib.error, urllib.request
import pytest

@pytest.mark.kirbege(allow_unexpected=True)
def test_many(kirbege):
    for i in range(300):
        try:
            urllib.request.urlopen(kirbege.url + "/v1/customers/" + "x" * 400 + str(i), timeout=10)
        except urllib.error.HTTPError as e:
            assert e.code == 404
''')
    result.assert_outcomes(passed=1)
    assert result.duration < 8, f"the run took {result.duration:.1f}s: the server did not stop when asked"


def test_no_server_and_no_config_is_a_usage_error(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("KIRBEGE_RECORDER_URL", raising=False)
    monkeypatch.setenv("PYTHONPATH", os.pathsep.join([SRC, *PATH]))
    pytester.makepyfile(test_inner="def test_x(kirbege):\n    pass\n")
    result = pytester.runpytest_subprocess("-p", "kirbege_recorder.pytest_plugin", "-q", "-p", "no:cacheprovider")
    result.stdout.fnmatch_lines(["*no recording server*"])
