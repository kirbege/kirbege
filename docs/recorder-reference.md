# Recorder reference

What the recorder records and answers, its control endpoints, the failures it injects and its limits. To set it up,
start with [Recorder](recorder.md); for the fixed set of failures around the end of a billing period, [the drill](drill.md).

## Requests it records

The recorder tells the providers apart by path and body; the table of paths is in [Recorder](recorder.md).

Stripe's v2 API is recorded too: `POST /v2/billing/meter_event_session` hands out a token (15 minutes, like
Stripe's), and `POST /v2/billing/meter_event_stream` (up to 100 events a request) and `POST /v2/billing/meter_events`
are recorded as one line a request, marked `"api": "v2"`. Point both of the SDK's hosts at the recorder: the stream
goes to `meter-events.stripe.com`, not `api.stripe.com`. Stripe answers a v2 request before it has checked the events
(measured: an unknown customer, a missing value and an unknown event name all get `200 {}`), so the recorder accepts
every readable request, and the bill then judges each event by the meter's rules, as Stripe does afterwards. What the
recorder cannot give you is Stripe's later notice of a rejected event (`v1.billing.meter.error_report_triggered`):
read rejections from the bill (`GET /__kirbege/bill`), not from the reply. Faults (by request number, outage and
unanswered windows) apply to v2 usage requests like any other; the token request is not numbered.

The recording decides whose rules judge it. A file with no `meter.profile` is judged by the provider the requests
were sent to; a `meter.profile` that names another provider is an error, not a silent choice. Set `meter.profile`
anyway in every file that is not for Stripe: `run` on hand-written events has no recording to go by and uses Stripe's
rules when the profile is missing.

## Control endpoints

| Endpoint | Purpose |
|---|---|
| `POST /__kirbege/reset` | Start a fresh session, as if against a new account. Optional body `{"loseResponses": [n], "failRequests": [n], "timeoutRequests": [n], "rateLimitRequests": [n], "delayRequests": {"n": seconds}, "outages": [{"from": iso, "to": iso, "status": 503}], "unanswered": [{"from": iso, "to": iso}], "unknownCustomers": ["cus_gone"], "preset": "flaky-network", "session": "name"}`, numbered from the session's first usage request. An outage answers its `status` (400 to 599, default 503). Presets: `lost-response`, `server-error`, `timeout`, `rate-limited`, `late-delivery`, `flaky-network`. Answers `{"ok": true, "session": "<label>"}`. |
| `POST /__kirbege/expect` | Body `{"expect": {...}}`, the same shape as a scenario's `expect`; optional `plan`, `period`, `name`, `credits`, `meter` (as in a scenario) and `eventName` (which meter). Returns `passed`, `mismatches`, `hints` and a printable `report`. |
| `GET /__kirbege/bill` | What each customer would be billed so far, and why any event was not counted. `?plan=&start=&end=&eventName=` optional. |
| `PUT /__kirbege/clock` | `{"now": "<ISO>"}`: for tests that fake time, so arrival times match the timestamps your app sends. |
| `GET /__kirbege/requests` | Every usage request of the session and what happened to it: `recorded`, `refused`, `lost`, `replayed`, `failed`, `outage`, `rate_limited` or `timeout`, with its status, arrival time, customers and the body as sent. `?customer=&outcome=&limit=` optional. |
| `GET /__kirbege/requests/unmatched` | Requests of the session that were not usage requests, each with the usage request it most likely meant (`"hint": "POST /v1/billing/meter_events"`). `?all=1` for every session. |
| `GET /__kirbege/health` | `{"ok": true, "requests": n, "recorded": n, "session": "<label>"}`. |

The server listens on 127.0.0.1, where these endpoints need no sign-in. To listen elsewhere (`--host 0.0.0.0` in a
container), choose: `--control-token <token>` (or `KIRBEGE_RECORDER_TOKEN`), and every `/__kirbege/*` request
must send `Authorization: Bearer <token>` (your command gets the token in `KIRBEGE_RECORDER_TOKEN`); or
`--allow-remote-control`, which leaves them open to anyone who can reach the port. Without one of the two, `record`
does not start on that interface.

Wherever it listens, a control request from a web page of another origin (an `Origin` header that is not the
recorder's own address) is refused with 403, so a page open in a browser cannot reset a test run. On 127.0.0.1 with no
control token, a control request must also be addressed to this machine by name (`Host` 127.0.0.1, localhost or
::1), or it gets 403: a page whose own name was made to resolve to 127.0.0.1 still sends its own name. To reach the
recorder under another name, set a control token. Usage requests are not affected by either rule.

The session's requests are priced exactly as a scenario with `eventsFile` would price them. With no period, the
whole session is one billing period. `--customer-key`, `--value-key` and `--quantity-property` set the payload
fields if your meter uses other names. A file with only a meter and plans is valid; `kirbege import --from stripe`
writes one.

## What the recorder answers

A request the provider would refuse gets the provider's refusal, so your error handling runs in the test too. The
reply and the bill come from the same rules, so they agree: an event the recorder refused is an event `/bill` does not
count, with the reason. Every request that reached the recorder is in the file, refused ones too, with the `status` it
was answered. A request whose body could not be read as events at all (a Metronome body wrapped in an object, text
that is not JSON) also carries `"unreadable"` with the reason: `/bill` and a scenario that reads the file list it as
one event that was not counted, under the customer `(unreadable request)`.

| Provider | Refused | Accepted, though never billed | Evidence |
|---|---|---|---|
| Stripe | 400: an identifier Stripe already holds, a timestamp over 35 days old or over 5 minutes ahead, a timestamp that is not whole unix seconds (an ISO-8601 string, milliseconds, a fraction), an identifier over 100 characters. With `--config`, also an event name that is none of the file's meters, and a missing or non-numeric value | Without `--config`: any event name and value | Measured in test mode ([stripe-verification.md](stripe-verification.md)); that the timestamp must be whole unix seconds is from Stripe's API reference, not measured |
| Metronome | 400 for the whole request: one event over 34 days old or over 24 hours ahead, or a `transaction_id` over 128 characters. Also a missing `transaction_id` and a body that is not a bare array | A repeated `transaction_id` (200, dropped), an unknown customer or event type | Limits and the accepted repeat measured in a sandbox ([metronome-verification.md](metronome-verification.md)); the missing ID and the body shape from Metronome's API reference, not measured |
| Lago | 422 for the whole request: a `transaction_id` the subscription already has, a timestamp that is not unix seconds | An unknown subscription or metric, a non-numeric value | Measured on Lago v1.57.0 ([open-source-verification.md](open-source-verification.md)) |
| Orb | 400 listing each failing event: a timestamp over 5 minutes ahead, a missing `idempotency_key` | A repeated `idempotency_key` (200, counted once) | Orb's documentation only; nothing measured |
| OpenMeter | Nothing: always 204 | Duplicates and malformed events (dropped afterwards) | OpenMeter's source; not run |
| Polar | 422 for the whole request: a timestamp over 5 seconds ahead or without a time zone | A repeated `external_id` (200, counted as a duplicate) | Polar's source; not run |

`kirbege providers <name>` prints the same, with what is not simulated.

### What a passing test does not prove

The recorder is a model of the provider, not the provider. A green test says your code sends what the model bills
as you expect. It does not say:

- **That the real provider answers the same.** Only the rows marked measured were run against the provider, and only
  for the cases listed in the verification documents. Orb, OpenMeter and Polar replies were never compared with a real
  account.
- **That your customers, meters and prices exist.** The recorder does not know your customers. Name the ones Stripe
  should not know with `unknownCustomers: ["cus_gone"]` (in `createRecorder`, or in the body of
  `POST /__kirbege/reset`): a v1 meter event for one is refused with 404, as measured, and keeps nothing.
  A v2 event for one is accepted, as Stripe accepts it, and the recorder's bill still counts it: Stripe would not.
  Stripe's 400 for a payload without the customer key is not simulated. Without `--config` the recorder does not know
  your meters either.
- **That the exact error text matches.** Stripe's "An event already exists with identifier …" and "must be at most
  100 characters" are as measured; other messages are Kirbege's wording. Match on status and `error.type`.
- **That authentication, API versions, or rate limits behave as in production.** None is simulated (rate limits
  only as the faults you inject). The v2 stream's token is handed out to anyone and never checked, and the v2 reply
  for one meter event is from Stripe's API reference, not measured.
- **That usage reached the provider in production.** That is what `assure` measures, from your ledger, your send log
  and the provider's own count.

Run `kirbege stripe probe` (test mode) to compare the Stripe rules with your own account, and keep one test
against the provider's sandbox for anything in this list your billing depends on.

## Retries, lost responses and Idempotency-Key

A lost response closes the connection after recording, which SDKs treat as a network error. What the retry gets
depends on how it is sent, as at Stripe:

- **An official Stripe SDK** retries a network error with the same `Idempotency-Key` header. The recorder answers a
  repeated key and body with the first answer again (header `Idempotent-Replayed: true`) and ingests nothing twice,
  even when the event has no `identifier`. The same key with another body gets a 400 `idempotency_error`. A refused
  request (a 400) saves no answer, so a retry under its key is judged again. This follows Stripe's documentation of
  idempotent requests; it was not measured for meter events.
- **Your own retry, without that header**, reaches the meter again: with the same `identifier`, Stripe answers 400
  "An event already exists with identifier …". The usage was counted the first time, so treat that 400 after an
  unanswered attempt as delivered, not as an error. Without an identifier the event is counted twice.

**An answer that never arrives, for longer than the SDK retries.** `"unanswered": [{"from": …, "to": …}]` (CLI:
`--unanswered from/to`) is a window, by the recorder's clock, in which the provider accepts and records every usage
request and no answer comes back, retries included. What is tested is the application's *next* run, which believes
nothing was sent. An application that then sends a larger amount under the same identifier has it refused as a
repeat, and loses the growth if it takes "already exists" as delivered. `kirbege drill` places such a window for
you ([drill.md](drill.md)).

`noSdkRetryInOutage: true` (with `createRecorder`) adds `Stripe-Should-Retry: false` to the answers inside
`outages` windows, so Stripe's SDKs return the failure at once instead of waiting out their own retries in real
time. Inside `unanswered` windows it makes the answer to a Stripe request begin (status line and headers, with the
same header) and break off before its body is complete, where it otherwise drops the connection with no answer at
all: either way the application has no answer and Stripe has the event, and Stripe's SDKs report a connection error,
but they retry only the second kind. A request from stripe-node (recognised by its `User-Agent`) gets a complete
answer whose body is cut short and cannot be read instead, which it reports as an API error at once: before version
23 it waits for ever on a body that breaks off together with its connection (measured on 17.7, 18.5, 19.3 and 20.4).
The drill sets it; answers outside the windows are unchanged, and `loseResponses` (by request number) always drops
the connection, so the SDK's retry of a single lost answer is still what a test sees.

Metronome accepts the repeat (200) and drops it. Lago refuses it (422) together with everything else in that request,
so a batch that is retried whole is refused whole, and a batch that mixes a repeat with new events loses the new ones
until they are sent again without it.

## Sessions and tests that run in parallel

A session is one test against a fresh account: its own identifiers, fault numbering, lines and, if you set one,
clock. `reset` starts a new one. Every line in the file carries its session's label (`"session": "1"`, `"2"`, … in
order, or the name you gave).

Every line also says the recorder wrote it: `"by": "kirbege record"`. The recorder answered each request as the
provider, so when every line of a `--recording` carries it, `kirbege assure` takes what the recorder counted as the
provider's count, and units billed beyond your records are potential over-billing (never confirmed). A production send
log has no such mark, and an excess read from it alone stays to investigate. A file with one line without the mark
(joined with a send log, or edited by hand) is read as a send log.

Tests that run at the same time must not share a session, or they would share fault numbers and identifiers. Each
names its own, either in the base URL or in a header, and uses the same name on control requests:

```python
url = os.environ["KIRBEGE_RECORDER_URL"] + "/session/checkout-retry"   # the SDK's base URL for this test
post(url + "/__kirbege/reset", {"loseResponses": [2]})
...
result = post(url + "/__kirbege/expect", {"expect": {...}})
```

`X-Kirbege-Session: checkout-retry` does the same for SDKs that take default headers; control requests also
accept `?session=` or `"session"` in the body. A name that is reset again gets a new label (`checkout-retry#2`), so
two runs never merge in the file.

## Requests that are not usage

Any other request (creating a customer, reading an invoice) gets a 404 that names it, so nothing is silently faked.
When it is a few characters from a usage request, or one sent with the wrong method, the 404 names the one it most
likely meant: `Did you mean POST /v1/billing/meter_events?`. `GET /__kirbege/requests/unmatched` lists them.

Like an unmatched request in a mock server, they fail the run: `record` exits 1 when the command succeeded, and lists
them. A usage request sent to the wrong path is otherwise easy to miss, since an app that logs and swallows the error
passes its own tests. `--allow-unexpected` accepts them. If your suite already runs a mock of the rest of the provider's API (for Stripe, [stripe-mock](https://github.com/stripe/stripe-mock)), `--forward http://127.0.0.1:<port>` passes those
requests to it and returns its answer; usage requests are still recorded and answered here. Only an address on this
machine is accepted. The recorder never sends anything to a billing provider.

## Several meters

One file can hold several meters (Stripe meters, Metronome event types): `meter.eventName` is the main one, and
`dimension: { key: event_name, plans: { <event name>: <plan> } }` lists the others with the plan that prices each.

```yaml
meter: { eventName: api_calls, profile: stripe }
dimension: { key: event_name, plans: { tokens: per_token } }
plans:
  per_call:  { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
  per_token: { currency: usd, usage: { type: per_unit, unitPrice: "0.001" } }
```

`/bill` prices the main meter and returns the others under `meters`; `/expect` checks one meter, the main one unless
`"eventName"` says otherwise. An event for another of the file's meters is left out of a check; an event for no meter
at all is still reported (and, for Stripe, refused when it arrives).

## Asserting in the scenario file instead

The recording is also a file, and a scenario can read it:

```yaml
scenarios:
  - name: every request is billed once
    plan: api
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    eventsFile: recordings/usage.jsonl   # relative to this file
    expect:
      customers: { cus_a: { usage: 6 } }
      events: { duplicate: 1 }
```

`eventsFile` also takes `{ path, session, provider, customerKey, valueKey, quantityProperty }`. A file that holds
several sessions must say which one (`session: "2"` or the name): sessions are separate accounts, and reading them as
one would report duplicates that never happened. This keeps the expectation away from the test that produced the
traffic, so the two must be kept in sync by hand.

## What was sent

`GET /__kirbege/requests` lists every usage request of the session and what happened to it, for debugging a test
and for checks the bill does not cover: `recorded`, `refused` (the provider answered 4xx), `lost` (accepted, the
response dropped), `replayed` (a repeated Idempotency-Key), or a fault that kept it from the provider (`failed`,
`outage`, `rate_limited`, `timeout`). Each entry has the request's number in the session (the number faults use),
the status the app got, when it arrived, the customers its events are for, and the body as sent.
`?customer=cus_a&outcome=refused&limit=5` filters it. In process, `recorder.journal({ customer, outcome, limit })`.
