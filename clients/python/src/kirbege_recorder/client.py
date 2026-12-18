"""The recording server's control endpoints (/__kirbege/*), as Python methods."""
from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

_FAULTS = {
    "lose_responses": "loseResponses",
    "fail_requests": "failRequests",
    "timeout_requests": "timeoutRequests",
    "rate_limit_requests": "rateLimitRequests",
    "delay_requests": "delayRequests",
    "outages": "outages",
    "unanswered": "unanswered",
    "unknown_customers": "unknownCustomers",
    "preset": "preset",
}


class RecorderError(Exception):
    """The recording server could not be reached, or refused a control request."""


class BillingAssertionError(AssertionError):
    """A billing expectation that did not hold. The message is Kirbege's report: what differs, and why."""

    def __init__(self, result: Dict[str, Any]):
        super().__init__("\n" + str(result.get("report", "")))
        self.result = result


class Recorder:
    """A running recording server."""

    def __init__(self, url: str, token: Optional[str] = None, timeout: float = 30):
        self.base_url = url.rstrip("/")
        self.token = token
        self.timeout = timeout

    @classmethod
    def from_env(cls) -> "Recorder":
        url = os.environ.get("KIRBEGE_RECORDER_URL")
        if not url:
            raise RecorderError("KIRBEGE_RECORDER_URL is not set: run the tests under `npx kirbege record -- <command>`")
        return cls(url, os.environ.get("KIRBEGE_RECORDER_TOKEN") or None)

    def call(self, method: str, path: str, body: Any = None, session: Optional[str] = None) -> Any:
        prefix = f"/session/{urllib.parse.quote(session, safe='')}" if session is not None else ""
        data = None if body is None else json.dumps(body).encode()
        headers = {"Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        req = urllib.request.Request(f"{self.base_url}{prefix}{path}", data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                text = res.read().decode()
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")
            try:
                detail = json.loads(detail)["error"]["message"]
            except (ValueError, KeyError, TypeError):
                pass
            raise RecorderError(f"{method} {path}: HTTP {e.code}: {detail}") from None
        except urllib.error.URLError as e:
            raise RecorderError(f"cannot reach the recording server at {self.base_url} ({e.reason})") from None
        return json.loads(text) if text else None

    def health(self) -> Dict[str, Any]:
        return self.call("GET", "/__kirbege/health")

    def wait_ready(self, timeout: float = 30) -> None:
        deadline = time.monotonic() + timeout
        while True:
            try:
                self.health()
                return
            except RecorderError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.1)

    def session(self, name: str) -> "Session":
        return Session(self, name)


class Session:
    """One test's session: as if against a fresh provider account, with its own requests, faults and identifiers."""

    def __init__(self, recorder: Recorder, name: str):
        self.recorder = recorder
        self.name = name

    @property
    def url(self) -> str:
        """The base URL to give the provider SDK: requests to it belong to this session."""
        return f"{self.recorder.base_url}/session/{urllib.parse.quote(self.name, safe='')}"

    @property
    def headers(self) -> Dict[str, str]:
        """For SDKs that take default headers instead of a base URL path."""
        return {"X-Kirbege-Session": self.name}

    def _call(self, method: str, path: str, body: Any = None) -> Any:
        return self.recorder.call(method, path, body, session=self.name)

    def reset(self, **faults: Any) -> str:
        """Starts the session afresh with these faults: lose_responses=[2], fail_requests=[1], timeout_requests,
        rate_limit_requests, delay_requests={3: 3600}, outages=[{"from": .., "to": ..}],
        unanswered=[{"from": .., "to": ..}] (every answer in the window is lost, retries included),
        unknown_customers=["cus_gone"] (refused with 404, as Stripe does), preset="flaky-network"."""
        unknown = set(faults) - set(_FAULTS)
        if unknown:
            raise TypeError(f"unknown fault(s): {', '.join(sorted(unknown))}; known: {', '.join(_FAULTS)}")
        body = {_FAULTS[k]: ({str(n): s for n, s in v.items()} if k == "delay_requests" else v) for k, v in faults.items()}
        return self._call("POST", "/__kirbege/reset", body)["session"]

    def set_clock(self, now: str) -> None:
        """For tests that fake time: arrival times continue from this ISO-8601 instant."""
        self._call("PUT", "/__kirbege/clock", {"now": now})

    def bill(self, **query: str) -> Dict[str, Any]:
        """What the provider would bill each customer so far (plan=, start=, end=, eventName=)."""
        q = urllib.parse.urlencode({k: v for k, v in query.items() if v is not None})
        return self._call("GET", f"/__kirbege/bill{'?' + q if q else ''}")

    def expect(self, expect: Dict[str, Any], **request: Any) -> Dict[str, Any]:
        """Checks a scenario `expect` against this session: returns passed, mismatches, hints and report."""
        return self._call("POST", "/__kirbege/expect", {"expect": expect, **request})

    def assert_billed(self, expect: Dict[str, Any], **request: Any) -> Dict[str, Any]:
        """Like expect(), but raises BillingAssertionError with Kirbege's report when it does not hold."""
        result = self.expect(expect, **request)
        if not result.get("passed"):
            raise BillingAssertionError(result)
        return result

    def requests(self, customer: Optional[str] = None, outcome: Optional[str] = None, limit: Optional[int] = None) -> List[Dict[str, Any]]:
        """Every usage request of the session and what happened to it (recorded, refused, lost, replayed, failed,
        outage, rate_limited, timeout), with the body as sent."""
        q = urllib.parse.urlencode({k: v for k, v in {"customer": customer, "outcome": outcome, "limit": limit}.items() if v is not None})
        return self._call("GET", f"/__kirbege/requests{'?' + q if q else ''}")["requests"]

    def assert_sent(self, count: int, customer: Optional[str] = None, outcome: Optional[str] = None) -> List[Dict[str, Any]]:
        """Asserts how many usage requests the session sent (for a customer, with an outcome): like a mock server's
        verify(exactly(n)). The failure lists every request of the session."""
        found = self.requests(customer=customer, outcome=outcome)
        if len(found) != count:
            what = " ".join(x for x in [f"for {customer}" if customer else "", f"with outcome {outcome}" if outcome else ""] if x)
            sent = "\n".join(f"  #{r['request']} {r['outcome']}" + (f" {r['status']}" if r.get("status") is not None else "") + f" customers={','.join(r['customers']) or '-'} events={r['events']}"
                             for r in self.requests()) or "  (none)"
            raise AssertionError(f"expected {count} usage request(s){' ' + what if what else ''}, got {len(found)}. The session's requests:\n{sent}")
        return found

    def unmatched(self) -> List[Dict[str, Any]]:
        """Requests of this session that were not usage requests (each with the route it likely meant, if any)."""
        return self._call("GET", "/__kirbege/requests/unmatched")["unmatched"]
