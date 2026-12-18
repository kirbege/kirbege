"""pytest plugin: a fresh Kirbege session for every test, billing assertions that fail with Kirbege's
explanation, and a failure when the code under test sent a request that was not a usage request.

    def test_retry_is_billed_once(kirbege):
        reporter = UsageReporter(api_base=kirbege.url)         # the SDK's base URL: this test's session
        reporter.record_request("cus_a", "r1", units=3)
        kirbege.assert_billed({"customers": {"cus_a": {"usage": 3}}})

    @pytest.mark.kirbege(lose_responses=[2])                   # faults for this test
    def test_lost_response(kirbege): ...

    @pytest.mark.kirbege(allow_unexpected=True)                # requests that are not usage requests are fine here
    def test_also_reads_customers(kirbege): ...

The server: under `npx kirbege record -- pytest` the plugin uses KIRBEGE_RECORDER_URL. Otherwise it starts
one for the run, on a free port, when given the scenario file (--kirbege-config, or kirbege_config in the
pytest ini). Sessions are named after the test, so tests can run in parallel (pytest-xdist).
"""
from __future__ import annotations

import os
import re
import shlex
import subprocess
import tempfile
import threading
from collections import deque
from typing import Iterator, Optional

import pytest

from .client import Recorder, RecorderError, Session

_OPTIONS = (
    ("config", "the scenario file whose meter and plans price what was sent; starts a recording server for the run"),
    ("output", "JSON Lines file the server started for the run writes (default: a temporary file)"),
    ("command", "how to run the Kirbege CLI (default: npx --no-install kirbege)"),
)


def pytest_addoption(parser: pytest.Parser) -> None:
    group = parser.getgroup("kirbege")
    for name, help_text in _OPTIONS:
        group.addoption(f"--kirbege-{name}", dest=f"kirbege_{name}", default=None, help=help_text)
        parser.addini(f"kirbege_{name}", help_text)


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line("markers", "kirbege(**faults, allow_unexpected=False): faults for this test's session "
                            "(lose_responses=[2], fail_requests, timeout_requests, rate_limit_requests, delay_requests, outages, "
                            "unanswered, unknown_customers, preset)")


def _setting(config: pytest.Config, name: str) -> Optional[str]:
    value = config.getoption(f"kirbege_{name}") or config.getini(f"kirbege_{name}")
    return str(value) if value else None


@pytest.fixture(scope="session")
def kirbege_recorder(pytestconfig: pytest.Config) -> Iterator[Recorder]:
    """The recording server for the run: the one this run is under, or one the plugin starts."""
    if os.environ.get("KIRBEGE_RECORDER_URL"):
        recorder = Recorder.from_env()
        recorder.wait_ready()
        yield recorder
        return
    config_file = _setting(pytestconfig, "config")
    if not config_file:
        raise pytest.UsageError("Kirbege: no recording server. Run the tests under `npx kirbege record --config billing-tests.yml -- pytest`, "
                                "or give the scenario file with --kirbege-config (or kirbege_config in the pytest ini) so the plugin starts one.")
    root = str(pytestconfig.rootpath)
    output = _setting(pytestconfig, "output") or os.path.join(tempfile.mkdtemp(prefix="kirbege-"), "usage.jsonl")
    command = shlex.split(_setting(pytestconfig, "command") or "npx --no-install kirbege")
    args = command + ["record", "--port", "0", "-o", os.path.join(root, output), "--config", os.path.join(root, config_file), "--allow-unexpected"]
    try:
        proc = subprocess.Popen(args, cwd=root, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    except OSError as e:
        raise pytest.UsageError(f"Kirbege: cannot start `{' '.join(args)}` ({e}); set --kirbege-command") from None
    # The server writes a line to stderr for every request that is not a usage request. Read it as it comes: a pipe
    # nobody reads fills up (64 KB), Node then holds the rest in memory and blocks on exit flushing it, so the server
    # never stops when asked and is killed. The last lines are kept for the error message.
    stderr_tail: deque = deque(maxlen=200)
    drained = threading.Thread(target=lambda: stderr_tail.extend(proc.stderr) if proc.stderr else None, daemon=True)
    drained.start()
    try:
        first = proc.stdout.readline().strip() if proc.stdout else ""
        if not re.match(r"^https?://", first):
            proc.kill()
            drained.join(timeout=5)
            err = "".join(stderr_tail)
            raise pytest.UsageError(f"Kirbege: the recording server did not start ({' '.join(args)}):\n{err.strip()}")
        # stdout says nothing more after the address, but is drained too so the server never waits on it.
        threading.Thread(target=lambda: proc.stdout.read() if proc.stdout else None, daemon=True).start()
        recorder = Recorder(first)
        recorder.wait_ready()
        yield recorder
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()


@pytest.fixture
def kirbege(request: pytest.FixtureRequest, kirbege_recorder: Recorder) -> Iterator[Session]:
    """This test's session, reset with the faults of its @pytest.mark.kirbege marker."""
    marker = request.node.get_closest_marker("kirbege")
    faults = dict(marker.kwargs) if marker else {}
    allow_unexpected = bool(faults.pop("allow_unexpected", False))
    session = kirbege_recorder.session(request.node.nodeid)
    try:
        session.reset(**faults)
    except RecorderError as e:
        pytest.fail(f"Kirbege: could not start the session: {e}", pytrace=False)
    yield session
    if allow_unexpected:
        return
    unmatched = session.unmatched()
    if unmatched:
        lines = "\n".join(f"  {u['method']} {u['path']}" + (f"  (did you mean {u['hint']}?)" if u.get("hint") else "") for u in unmatched)
        pytest.fail(f"Kirbege: the code under test sent {len(unmatched)} request(s) that are not usage requests (answered 404):\n{lines}\n"
                    "Fix the path, or mark the test @pytest.mark.kirbege(allow_unexpected=True).", pytrace=False)
