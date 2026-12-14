# @kirbege/recorder

Three things for [Kirbege](https://www.npmjs.com/package/kirbege), in one package:

| | What it is | Where it runs |
|---|---|---|
| `createRecorder`, `startRecordingServer` | A stand-in for your billing provider (Stripe, Metronome, Lago, Orb, OpenMeter, Polar): records the usage requests your app sends, answers them as the provider would, and says what would be billed | Your tests |
| `createSendLog` | A `fetch` wrapper that logs each usage request your app sends and how the provider answered. Best effort: it never holds a request up, and a failed write is dropped | Production |
| `createUsageLedger` | A durable record of each billable event, written before you send it | Production |

In tests, most people use the CLI, which starts the recording server around any test command, in any language:

```
npx kirbege record --config billing-tests.yml -- npm test
```

In a Node test, the recorder can also run in-process:

```js
import { createRecorder } from '@kirbege/recorder';
import { loadTestFile } from '@kirbege/core';

const recorder = createRecorder({ file: 'recordings/usage.jsonl', billing: { file: loadTestFile('billing-tests.yml') } });
const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient(recorder.fetch) });

recorder.reset({ loseResponses: [2] });           // Stripe takes request 2; its response is lost
await reportUsage(stripe);
const result = recorder.expect({ customers: { cus_a: { usage: 3 } } });
assert.ok(result.passed, result.report);
```

The recorder is a model of the provider, not the provider: what it answers, what was measured against the real
provider and what was not are in [docs/recorder-reference.md](https://github.com/Kirbege/kirbege/blob/main/docs/recorder-reference.md#what-the-recorder-answers).

## The send log and the ledger are different records

`createSendLog` writes a line after a request finishes, so a line shows that a request was sent and how it was
answered. A missing line shows nothing by itself: the process may have stopped between the request and the write.
`kirbege assure` reads it that way, and reports an event missing from the log as a confirmed loss only when the
provider's own count or the invoice is short by it too. `createUsageLedger` is the record of what should be billed,
and the one to make durable. Stripe's v2 meter event stream is logged by the send log (one line per request), and
the recorder accepts and records it as Stripe does: every readable request gets 200, and the bill judges the events.

## What "written" means in the usage ledger

`createUsageLedger` appends one JSON line per billable event. What "written" means depends on what you ask for:

| | `record()` resolves when | Survives the process dying | Survives power loss or a kernel crash |
|---|---|---|---|
| default | the operating system has accepted the whole line | yes | not for the last seconds of lines |
| `durable: true` | the line is forced to the disk (fsync), and a new file's directory entry too | yes | yes |
| `await ledger.sync()` | (on demand) everything written so far is forced to the disk | yes | yes, up to that call |

`durable` costs one disk flush per event, one after another: milliseconds each. Use it when losing the last seconds
of usage records to a power cut matters more than that; otherwise call `sync()` at checkpoints and before exit.

- A write that fails (disk full, no permission) rejects `record()`: do not send that event as if it were recorded.
- `flush()` waits for every `record()` so far and rejects with `UsageLedgerWriteError` if any failed since the last
  flush, even when nobody awaited those `record()` calls. Each failure is reported once. One failed write does not
  stop the ledger: later records are still written.
- After a crash the file is whole lines, except that the last one may be cut short. `kirbege assure` and
  `kirbege ledger check` stop on a line that is not JSON and name it; they never skip it. Delete the cut line
  (`record()` had not resolved, so the event was not sent) and run again.
- Lines are written one at a time, in the order `record()` was called. Several processes may append to one file.

## The recording server beyond this machine

`startRecordingServer` (and `kirbege record`) listen on 127.0.0.1, where the control endpoints
(`/__kirbege/reset`, `clock`, `bill`, `expect`, `health`) need no sign-in. On any other interface it refuses to
start (`RecorderExposureError`) unless you set `controlToken` (control requests must then send
`Authorization: Bearer <token>`) or `allowRemoteControl: true` (open to whoever can reach the port). Usage requests
need no token either way.


## In your tests

`useRecorder(options, { beforeEach })` gives a Node test file one recorder, reset before each test, with
`assertBilled(expect)` that throws with Kirbege's report. `recorder.journal()` lists what was sent and what
happened to each request. For pytest and Go, see `clients/python` and `clients/go` in the repository; for a container,
`packages/recorder/Dockerfile`. Details: [docs/recorder.md](https://github.com/Kirbege/kirbege/blob/main/docs/recorder.md).

MIT licensed.
