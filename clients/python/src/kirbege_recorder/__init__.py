"""Client for the Kirbege recording server (`kirbege record`), standard library only.

    from kirbege_recorder import Recorder

    session = Recorder.from_env().session("test_retry")      # KIRBEGE_RECORDER_URL (and _TOKEN)
    session.reset(lose_responses=[2])                          # a fresh account, with the faults this test is about
    stripe.api_base = session.url                              # the SDK talks to this test's session
    ...                                                        # drive your code
    session.assert_billed({"customers": {"cus_a": {"usage": 3}}})   # fails with Kirbege's explanation

With pytest, the plugin gives each test such a session as the `kirbege` fixture (see pytest_plugin.py).
"""
from .client import BillingAssertionError, Recorder, RecorderError, Session

__all__ = ["BillingAssertionError", "Recorder", "RecorderError", "Session"]
__version__ = "0.2.0"
