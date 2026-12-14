# @kirbege/mcp

A read-only [MCP](https://modelcontextprotocol.io) server for Kirbege findings. An assistant (Claude, an IDE, an
internal agent) can list billing findings, read revenue at risk and have a finding explained, from a report file or
from the Kirbege hub.

It narrates what Kirbege computed. Every amount and confidence comes from Kirbege, and every answer says so:
a potential or investigate finding is never presented as a confirmed loss, and the assistant is told not to
recompute amounts. No tool changes anything: the server sends the hub GET requests only, and never uploads,
changes a status or approves.

## Run it

From a report file (`kirbege assure -o report.json`):

```sh
npx @kirbege/mcp --report report.json
```

From the hub (the token's project):

```sh
KIRBEGE_HUB_URL=https://hub.example.com KIRBEGE_HUB_TOKEN=kbk_... npx @kirbege/mcp --hub
```

For work on the code that reports usage (a coding assistant in the project), give it the project's folder. It may
then read recordings and drill results under that folder, and nothing outside it. This works alone or with either
source above:

```sh
npx @kirbege/mcp --files .
```

In a client's MCP configuration:

```json
{ "mcpServers": { "kirbege": { "command": "npx", "args": ["-y", "@kirbege/mcp", "--report", "/path/to/report.json"] } } }
```

Use a **read-only** token (Settings → API access → API tokens, Access: Read only): the hub then refuses any upload made with it.
The hub address must use https (plain http only for localhost). The token is sent as a bearer header and never
printed, in errors included.

Each request to the hub has 30 seconds to answer completely, and an answer larger than 64 MiB is refused instead of
read into memory. Change either with `KIRBEGE_HUB_TIMEOUT_MS` and `KIRBEGE_HUB_MAX_RESPONSE_BYTES` (whole
numbers). A hub that stalls ends the tool call with an error that says so; nothing is retried.

## Tools

| Tool | What it returns |
|---|---|
| `findings_summary` | Findings open and by confidence, and Kirbege's revenue at risk (confirmed and potential apart) |
| `list_findings` | ID, title, customer, confidence, amount as Kirbege priced it, status; filters by confidence, status, customer, category |
| `explain_finding` | The finding in plain words, written by Kirbege (`explainFinding` in `@kirbege/core`): what happened, how sure, the money, the evidence, what to do next |
| `get_finding` | The finding as recorded: expected and actual, how the amount was worked out, evidence, recovery advice |

With `--files <folder>`, three more, for testing usage reporting code:

| Tool | What it returns |
|---|---|
| `check_send_log` | What a recording of usage requests (`kirbege record`) shows by itself: repeats under a reused identifier that carried more, failed sends never sent again, usage that arrived after its invoice closed, missing identifiers or timestamps |
| `drill_result` | What `kirbege drill` found: each scenario's verdict, what differed from the run where nothing failed, and what the reporting must do to pass |
| `drill_scenarios` | The scenarios a drill runs for a billing period, and the command that runs them |

These read files and compute. None runs a command, starts a drill or sends anything: the assistant runs
`npx kirbege drill` through its own shell, under its own permissions, and reads the result here. Paths are
relative to the folder; an absolute path, `..` or a link that leads out of the folder is refused. Every answer
says what it is: a test of reporting code against the provider's rules as Kirbege models them, not a measured
loss.

All tools are marked read-only (`readOnlyHint`).
