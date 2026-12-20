# Changelog

Changes that matter to someone using Kirbege: the CLI, the packages, the report format and the hub. Versions
follow [semantic versioning](https://semver.org/). Kirbege is in beta: before 1.0, a minor version may change
behaviour.

## 0.2.3

### Removed

- **Kirbege no longer reads 3scale.** Red Hat ends 3scale's maintenance in 2027, and the reader, written from
  3scale's source code, had never run against a real 3scale account, so nothing it found could be confirmed.
  `--usage-from threescale`, `--invoices-from threescale`, `assure: { usage: threescale }` and a plan's
  `threescale:` link are refused with a sentence that says so; so are `init --provider threescale`,
  `providers threescale` and `migrate compare` with it on either side. `THREESCALE_ACCESS_TOKEN` and
  `THREESCALE_ADMIN_URL` are no longer read. Usage and invoices exported from 3scale to files are compared as
  before, with `--provider-usage` and `--invoices`: remove the plan's link and name the files.

### Fixed

- `ledger check` reads `period: closing` as `assure` and `ledger export` do: last month until the meter's grace
  after its end has passed. Just after a month ended, it checked the new month and warned that no row fell inside it.
- **A send that got no answer is no longer read as delivered.** A production send log writes
  `"outcome":"unknown"` for a request that got no answer (a timeout, a dropped connection). `assure` read such a
  line as accepted, so the event was reported only where the provider's count was read and came up short. It is
  now read as [the docs describe](docs/revenue-assurance.md#events-stripe-refused): sent, with nothing known of
  what became of it. The finding is **potential** until the provider's count or the invoice shows the event missing
  (confirmed) or there (no finding), and there is none when a later send under the same identifier was accepted.
  A run over such a log can now exit 1 where it passed before.
- **`check` no longer says of a failed send that it never arrived.** A send that a real provider failed (a 5xx,
  a 408, a 409) or left unanswered, with no later send of it accepted, is a finding of its own,
  `failed_not_resent`: still a problem, and worded as what it is, usage that is counted only if the provider took
  the event before failing. `never_resent` keeps what was refused, and what a recorder's fault kept out in a test
  recording. A line with `"outcome":"unknown"` was counted among the accepted events and is now among these.
- **A Metronome run split by more than 20 values of a group key no longer fails.** Metronome takes at most 20
  values in one usage query (it answers more with a 400, "Please supply between 1 and 20 group_by.values"; measured
  in a sandbox on 20 December 2026, though its reference page says 200). The reader asked for up to 200 at once, so
  `assure` with `splitBy` and 21 or more values stopped on that answer. It now asks 20 at a time and adds the
  answers up. The limit of 200 values in all is unchanged.
- **Two price checks compared amounts as floating-point numbers.** `drift --from lago` compared the plan's base fee
  and minimum charge with Lago's as JavaScript numbers, and `import --from stripe` decided the same way whether a
  plan in the file had changed. Two amounts that differ past a number's sixteen digits were then the same amount:
  no drift reported, and "unchanged" for a plan that was not. Both compare exact decimals now, as the Stripe drift
  check did. A tier bound or an allowance goes into the plan file as a number only where that loses no digit, and
  as text where it would.
- **A quantity that is not a number is no longer read as zero.** Where a reader asks whether a line bills any units
  or an amount is nothing, an empty field counted as 0 (as JavaScript converts it). It is now what a missing one
  already was: not known to be zero.
- **Hub: `GET /api/v1/causes` no longer returns `confirmedMinor` and `potentialMinor`.** Each was usage not billed
  less over-billing, so a cause with 100.00 each way read 0: nothing confirmed. `confirmedUnderMinor`,
  `confirmedOverMinor`, `potentialUnderMinor` and `potentialOverMinor` beside them were right and are what to read.
- **An error about an amount too large to hold exactly names the amount.** Converting a report to another number of
  decimals named the amount after it had been rounded (…992 for …993).

### Changed

- `init --provider metronome` writes the plan's `metronome:` lines (billable metric, product) to fill in, commented out
  until they hold your IDs. A drill scenario that differs for several customers says which customer lost units and
  which was billed beyond the reference.
- `ledger export --totals` says how many lines of totals it wrote, one per customer, and that billable and not
  billable usage (and a pricing dimension) are summed apart: it said "10 customer totals" for 8 customers.
- **A drill's check line under a scenario that passed** now reads `· check, billed anyway:`, so the line itself
  says it is not a loss: the totals match the baseline, and the usage was billed through other requests.
- **`migrate compare`** prints a hint under a customer that one provider alone bills and that has no name: a
  `name` column in the customer map shows who it is.
- **A customer map reads your ID under the names your own files give it.** The map's column for your ID may now be
  called `customer_id`, `org_id`, `team_id` or `tenant_id`, as a usage export's customer column may. A column named
  plainly `id` is read as yours when no column has one of the known names, so an accounts table exported as it is
  (`id,name,stripe_customer_id`) is a map already. A bare `id` is never read as the provider's ID. A file with no
  header that is read is refused with the header it has.
- **`scan` says what exit code 1 means.** A scan that finds a confirmed gap ends with 1. It now says so on standard
  error ("Exit code 1: 2 confirmed findings. The scan itself completed"), as `assure` does, with `--json` too, where
  nothing else on the screen said what had happened. Standard output is unchanged.
- **`ledger export` names the flag for a connection string held in another variable.** When
  `KIRBEGE_DATABASE_URL` is not set, the message names `--database-url-env`, and says so when `DATABASE_URL` is
  set. `init` names the variable where it suggests the export, and the `billable` line for rows you do not bill.
- **The report's first line names every plan customers were priced with.** With customers on several plans
  (`customerPlans`, or plans read from the invoices) it read "plan starter", the plan of those not listed, as if
  that plan had priced everyone. It now reads "plans by customer: scale (4), starter (5)". With one plan, and in the
  report's JSON, nothing changes.
- **`ledger check` says how many rows are marked not billable.** Its first line read "279 rows, 267 billable",
  which left the other 12 to be taken for rows outside the period. It now reads "267 billable (12 marked not
  billable)"; `--json` has the count as `notBillableRows`.
- **`init` says that the customer map's file is yours to write.** With `--customers map:<file>` and no such file
  yet, its next steps name the file and where its layout is described.
- **"Check first" says which of its findings are not in its amount.** Under "What to do", the line for findings
  that are not confirmed counts the potential ones and those to investigate, beside the money of the potential ones
  alone: "24.00 USD over-billed · 3 findings" read as three over-charges. It now ends "(1 to investigate, not in the
  amount)". No total changes.
- **An amount's direction is written in words wherever the report gives one.** The list of causes and the "act
  before" lines gave it as a sign ("confirmed +65.00 USD", "potential −1,379.00 USD") while the totals and each
  finding gave it in words, so one report had three conventions. They now read "confirmed 65.00 USD not billed" and
  "potential 1,379.00 USD over-billed". The Markdown report's tables read the same way ("15.00 USD over-billed"
  in place of "−15.00 USD"), and so does each line of a scan ("not billed 6.00 USD", "over-billed 15.00 USD"). The
  JSON is unchanged: amounts there stay signed.
- **The totals line says how many records it leaves out.** With customers that have no billing customer, the
  report's count of records is lower than `ledger check`'s for the same export. The line under it now reads "Not
  in these totals: 1 customer with no billing customer, and their 39 records".
- **`import` prints the plan it wrote.** After "plan standard: updated usage from price_…" come the plan's lines
  as the file now has them, so the price that was read is on the screen. For Stripe, Metronome and Lago.
- **`import` under another name removes the placeholder plan.** `init` writes a placeholder plan named `standard`.
  Importing as `payg=price_…` left both in the file: `assure` then refused the config for the placeholder's mark,
  and `drift` listed it as linked to nothing. The placeholder is now removed and the import says so. A plan
  without the mark, one that `assure.plan` names, and any plan in a file with test scenarios are left alone.
- **An excess the size of the usage you do not bill is a cause of its own.** When a provider counted more than
  your billable records by the same quantity your records mark as not billable, the finding now says that this
  usage looks to have been sent and billed, in its title, its evidence and its next step, and it is grouped under
  its own cause (`non_billable_counted`) with its own advice. It was reported under "billed for more usage than
  your records show", with the match as one evidence line. It stays potential: two totals of the same size do not
  show that the same events were counted. No amount changes.
- **The report lists the money by customer.** With findings for more than one customer, "By customer, largest
  first" gives each customer's amounts by class and direction, ten at most, before the causes. The rows add up to
  the totals above them.
- **A wrong-price finding shows the plan's calculation.** "plan starter prices them at 260.00" is followed by
  "(130000 requests × 0.002, after 50000 included)" when the plan's side is one rate or one tier. Several tiers
  are in the finding's method, as before.
- **A scan says that it does not check the price.** Under its amounts and in its closing paragraph: a scan
  compares quantities and has no plan to compare a price with.
- **`migrate compare` says why a charge differs where the numbers show it.** Usage charges that differ at the same
  quantity read "the same quantity on both, so the price or a tier differs", and a base fee that one side does
  not bill reads "Metronome bills no base fee".
- **`customers --from --to` says why customers were left unpaired,** in counts: the paired field is empty on them,
  holds a value nobody on the other side has, or holds a value several customers share. Field names and counts
  only, as before.
- **A drill explains a check line under a scenario that passes.** "4 events failed or were refused and never
  reached Stripe afterwards" under "Billed the same as the baseline" read as a contradiction. A line now says that
  the totals match, so that usage was billed through other requests.
- **A config needs no `plans` when nothing is priced.** `drill -c`, `record --config` and the like refused a file
  without the line. `assure` on a config with no plan says so, in place of "Several plans are defined ()".
- **In a drill's "no answer arrives" scenarios, a client that is not a Stripe SDK gets no status line.** The
  recorder let the answer begin with a 200 and broke it off, which Stripe's SDKs need so that they do not retry by
  themselves. A job that calls the API with `fetch` and looks only at the status took the request for delivered
  and passed the scenario untested. Its connection is now dropped with no answer, as a lost answer really arrives.
  Stripe's SDKs are answered as before.
- **`ledger export` suggests the check with no arguments** when the config already names the file and the period:
  `kirbege ledger check` reads them, and the customer map, from the config.
- **A scan's findings name the price on their lines.** In the JSON, `price` is the ID of the price the compared
  lines bill at. The scan does not check a price; `import --from stripe --plan <name>=<that ID> --dry-run` prints
  it as Stripe holds it.
- **`assure`'s exit-code line says how many of the findings it counts.** With findings below `failOn` as well, it
  reads "3 of the 4 open findings are of confirmed confidence" in place of "3 open findings", which read as one
  gone missing under a headline of four.
- **`migrate compare` says what exit code 1 means,** on standard error, as `assure` and `scan` do: the comparison
  completed, and the report is written.
- **`ledger check` says which of its counts are of billable rows.** With rows marked not billable, the period
  and ID lines read "267 billable rows inside" and "283 distinct on 283 billable rows", under a first line that
  counts every row.
- **A duplicate invoice's evidence adds up to its amount.** Each invoice's line showed its usage lines alone
  ("quantity 2100000, 880.00") under a finding of 1,379.00. It now adds "other lines 499.00".
- **`init` names the settings that are yours beside the placeholders:** `assure.period`, written as `last-month`,
  and `ledgerColumns` for usage under your own column names.
- **`init`'s consent line reads true before and after you give it.** The comment beside `allowLiveRead` said
  "uncomment to consent" and still said so once the line was uncommented. It now says that consent is given once
  the line has no leading "#".

### Added

- **`init --period`** writes the month to check as `assure.period` (`2026-03`, `closing`, ...), checked as
  `assure` reads it; without it, `last-month` as before. So a config for a past month needs no edit by hand.
- **`scan -o scan.json`** writes the scan's result to a file as JSON and still prints the report, as `assure -o`
  does. `scan --json > scan.json` works as before.

### Documentation

- **The site and the README say that Kirbege is in beta.** The status page says what that means: published and
  usable, still changing before 1.0, checked against provider test environments more than production use. The
  home page, the start page, pricing, security and support pages and every page's footer link to it.
- **A script for Stripe's saved API answers.** The website serves `stripe-to-files.mjs`, which writes
  `provider-usage.csv` and `invoices.json` from a saved invoice list and saved meter event summaries, by the rules
  the reconcile page lists. Run with no price ID, it lists the prices on the invoices' lines. It reads the files
  you name and sends nothing anywhere.
- **Quick start: from exports, with no key.** A page of its own for a first run from files, with the steps in
  order: the config, a plan with a fee, included units and tiers, the customer map, the usage from an export or a
  database, the provider's two files, the check and the run. The reconcile page keeps the reference for the two
  files. The start page says which route fits what you have, and the home page leads to it.
- **The Stripe quick start shows what to edit after `init`.** Your own column names and the rows you do not bill,
  another month than the last, the customer map's file, and consent to read a live account. It shows the export
  of rows from a database, says that the scan compares quantities and not the price, and describes the scan's JSON.
- **The drill guide shows how to wrap a job you already have,** the smallest config a drill takes, which of its
  outputs a program should read, and what `lost`, `lostLate`, `extra` and `moved` mean in it. It has a variant for
  a job that reads its settings from the environment, says where the wrapper and the fixture go and how much
  usage the fixture needs, and shows an excerpt of `drill.json`.
- **The start page's routes are a table:** what you have, where to go, and what that route answers, with a row
  for saved answers from Stripe's API. It says that a scan cannot tell whether a customer was billed for more or
  less than they used.
- **The Stripe quick start has a whole `kirbege.yml`** as it stands after `init` and `import`, with the step that
  wrote each part, and says how to read a price from Stripe with a key alone (`import --dry-run`).
- **The quick start from exports shows an invoice in the file's layout,** a quantity worked out from two columns,
  where the script's files go, and the steps from a potential over-billing finding to an answer.
- **The migration guide shows a price difference and a missing base fee** as the report prints them, and says
  what `--include-unpaired` adds to the map.

## 0.2.2

### Changed

- **Usage sent twice and usage never sent are no longer netted into one smaller total.** With no identifiers to match
  event by event, `assure` compared a customer's whole-period totals, so a repeated send and a period's unsent tail
  cancelled out: one doubled hour and one missing hour of the same size read as "No discrepancies found". `assure`
  now also reads the send log's dates. Where more had been sent than your records hold up to the time it was sent,
  and that stays to the period's last send, the excess is a finding of its own (`sent_ahead_of_usage`, "most often
  usage sent twice"), naming the send from which it holds. What is left is reported as before (for example, the
  usage after the period's last send). It is not read where the sender is ahead of your records at most sends (a
  total dated at the start of the time it covers), since nothing can be told from the times there. Nor from one send
  at the end of the log, or from sends dated after your records end: a usage export a little older than the send
  log reads the same way. What such a last send adds stays in the difference, and a repeat from before it is still
  reported apart. Usage up to the last send before the period counts as sent then. The finding's next step is to
  look at the sender (the run before the named send, and how sends are dated), not to credit.
- **In a test, an excess over your records read from the recorder is potential over-billing.** `kirbege record` now
  marks every line it writes (`"by": "kirbege record"`). When every line of a `--recording` carries the mark, the
  recorder answered each request as the provider, so what it counted stands for the provider's count: units billed
  beyond your records are potential (and fail a default run, `failOn: potential`), as against the provider's own
  count. That holds for an event your records lack (a retry under a new identifier) as for a difference in totals.
  A negative send your records lack is read first: where it took the retry back in full, the recorder counted
  neither and nothing is reported; where it took back a part, nothing is rated above "to investigate". A production
  send log never carries the mark and is unchanged: an excess read from it alone stays to investigate. Nothing read
  this way is ever confirmed.
- **`check` finds a replay sent after the provider forgot its identifiers.** The same usage sent again under an
  identifier more than the deduplication window after the first (Stripe: 24 hours) is counted a second time. `check`
  said "Nothing found"; it now reports it as a problem (`counted_again`), with the units counted twice. A different
  amount under an old identifier is still read as a new event. Not on a meter that keeps one value (the last of a
  period, or one event per hour or day when the replay falls in the same one): nothing is counted twice there.
- **`check` gives units per meter.** A finding over events of more than one meter (requests and bytes) gives each
  meter's units apart instead of adding them together; `--json` has them as `unitsByEventName`, and the title with
  no meter named ("units of 2 meters") as `titleInTotal`. A drill's scorecard keeps that title: no meter's name, and
  no number made of bytes and requests added together. Over more than five meters the title itself reads that way.
- **`check` no longer reports false repeats for Polar events without an `external_id`.** Every such event in a file
  was given the same made-up identifier, so a clean run read as "repeated an identifier … not counted" and a failed
  send went unseen. They are now events with no identifier, like Stripe's, and `check` says so (a risk). The same
  holds for an OpenMeter, Lago, Orb or Metronome event missing its required identifier; one the provider refused for
  lacking it is still reported as never having arrived (a problem), unless the same usage (customer, event name,
  quantity and time) is sent again later with its identifier and accepted.
- **Events sent with no time of their own are noticed for Lago, Polar and OpenMeter**, as they were for Stripe: the
  provider dates them when they arrive, and `check` says so (a risk), with how many arrived just after a period
  ended. On a meter that keeps the last value they are placed by when they arrived, so a running total that falls
  is found for them, and for Stripe events with no timestamp too.
- **The message for several plans and none chosen says where to choose one.** It names `assure.plan` as well as
  `--plan`, and says what the plan is for beside a customer-plans file: it prices any customer the file does not
  list, so it is needed even when the file lists everyone. Nothing else about the run changes.
- **`assure` says which customers its totals leave out.** A customer with no billing customer is reported as a
  finding to investigate and is in none of the totals, so the line of customers and records read lower than
  `ledger check` on the same export. The text output now says so under that line: "Not in these totals: 1 customer
  with no billing customer". The report file and its numbers are unchanged.
- **`import --from stripe` no longer points a config with no test scenarios at `kirbege run`.** After changing an
  existing file it said that scenarios expecting the old prices would fail. It says that only when the file has
  scenarios; otherwise it names the check against Stripe, `kirbege drift`.

### Documentation

- The config reference says how an allowance and tiers work together: with `includedUnits`, a tier's `upTo` counts
  the units left after the allowance, not the period's total. It gives both ways to write such a price, and
  `kirbege simulate` to check a plan against your price list: https://kirbege.com/guides/config-reference/#allowance-tiers.
- The config reference says which ID a `customerPlans` file names, and that `plan` prices whoever it leaves out.
- How to write the two provider files from what Stripe's own API returned, field by field, and why
  `creditNotesMinor` is left out of them: https://kirbege.com/docs/reconcile/#files-from-stripe.
- The Stripe quick start says that the scan needs only the key, and that it ends with 1 on a confirmed gap.
- **Prompts to copy into an AI coding agent**, one per task, on the page of each task and together at
  https://kirbege.com/guides/ai-prompts/. Each names the task, sends the agent to the page that describes it, and
  sets rules for keys and for the billing provider. The site also has `/llms.txt`, a list of its pages for an agent.

## 0.2.1

### Changed

- **A customer map row with no provider ID no longer stops `assure`.** An account listed with your ID and an empty
  provider ID is read as a customer with no mapping: its usage is reported as having no billing customer, to
  investigate, and the report warns how many such rows the map held. A row with no ID of yours is still refused.
- **`kirbege init` no longer writes your consent to read live data.** `allowLiveRead: true` is written commented
  out, and the next steps start with a Stripe test-mode key. Uncomment the line to read a live account (every
  Metronome, Lago, Orb, OpenMeter, Polar, Chargebee and 3scale token needs it). Existing config files are unchanged.
- `init` says beside `failOn: confirmed` that over-billing read from a provider is at most potential, and that
  `failOn: potential` fails on it too. The help for `--customer-map` names the headers it reads.
- **`ledger check` and `assure` warn about a column that looks like it marks usage you do not bill and that nothing
  reads.** A true/false column named like `is_internal`, `test`, `free`, `sandbox` or `demo` (or `chargeable`,
  `paid`) with no `billable` mapping used to be listed as ignored and nothing more: every row then counted as
  billable, internal usage read as owed, and a customer billed for it was not found. The warning gives the line to
  add (`billable: not(is_internal)`); `ledger check --json` has it as `unreadBillableFlag`. Findings do not change.
- **A `# PLACEHOLDER` comment left behind no longer stops `assure`.** A line `kirbege init` marked is refused only
  while it still holds what `init` wrote (`your_event_name`, the 0.01 price). `ledger check` now says when such
  values are left, so `assure` is not where you find out.
- **`assure` says why it ends with 1.** When open findings reach the `failOn` level, the last line on standard error
  gives their number and the level. The exit codes are unchanged.

### Documentation

- The format of the files `assure` reads in place of a provider (`--provider-usage`, `--invoices`) is documented:
  https://kirbege.com/docs/reconcile/#files. The section now has a whole `kirbege.yml` for a first run from files.
- The AI token billing guide says at the top where to start with one price for every token and a table of your own.

## 0.2.0

### Renamed

- **Billconcile is now Kirbege.** **Breaking:** the CLI is `kirbege` (npm `kirbege`, packages `@kirbege/*`, MCP
  server `kirbege-mcp`), the config file is `kirbege.yml`, environment variables are `KIRBEGE_*`, the recorder's
  control routes are `/__kirbege/...`, the Python client is `kirbege-recorder` (pytest marker `kirbege`), and the Go
  module is `github.com/Kirbege/kirbege/clients/go`. The GitHub Action is `Kirbege/action`, the recorder image is
  `ghcr.io/kirbege/recorder`, and the website is https://kirbege.com. Hub API tokens start with `kbk_` (were
  `bck_`), sessions with `kbs_` and sign-in links with `kbl_`; cookies are `kb_session`, `kb_device` and `kb_flow`.
  Existing hub tokens and sessions stop working: sign in again and create new API tokens. Every past entry below
  uses the new names.

### Security

- **Provider requests go only to plain API paths.** The Stripe client and the other providers' readers refuse a
  path with a `.` or `..` segment (encoded or not), an empty segment, a backslash or a `#`, so an id read from data
  and put in a path cannot move a request to another route.
- **A password in a provider's address is never printed.** `assure` says which address it uses when one is set
  (`STRIPE_API_URL`, `METRONOME_API_URL` and the other providers' settings), and printed a user name and password in it
  to the terminal or the CI log. An address with a user name, password, query or fragment is now refused, the line
  shows the host alone, and no error repeats the address, the hub's included. Not in 0.1.0.
- **`kirbege-mcp --files` reads recordings only inside its folder.** A config in the folder could name an
  `eventsFile` anywhere on the machine (an absolute path, `..`, or a link out), and `check_send_log` read it. Those
  paths are now refused, with the same answer whether the file exists or not.
- **The hub serves this machine only, unless told otherwise.** It listens on `127.0.0.1` (it listened on every
  interface before), and `compose.yaml` publishes it on `127.0.0.1` (it published on every interface). A local hub
  also refuses requests for another host name (DNS rebinding). **Breaking:** a hub that other machines reach (Render,
  a server behind a proxy, a tunnel) must now set `HUB_REMOTE_ACCESS=1`, which requires an https `HUB_BASE_URL`; it
  refuses to start otherwise. `render.yaml` sets it. New: `HUB_HOST`, `HUB_PUBLISH_ADDRESS` (compose).
- **Request limits.** API calls and uploads per project (whichever of its tokens is used), failed API tokens per
  client address, and exports, hosted scans, settings and account changes per person or organization, with 429 and
  `Retry-After`. Kept in Postgres and shared across hub processes (migration `036_rate_limit_counters.sql`); each can
  be changed with `HUB_RATE_LIMIT_<NAME>`.
- **The logger sanitizes every field.** Structured log fields are written only if their name is on an allowlist and
  their value fits its kind; nested objects, arrays and errors are handled the same way. More credential formats are
  recognized in error text (Resend, Google, Microsoft, JWTs, database URLs, private keys, Slack webhooks, encryption keys).
- **Credential encryption.** Slack webhooks are now encrypted bound to their channel, like Stripe credentials.
  **Breaking:** a Slack webhook stored by 0.1.0 is not read: add the channel again. A key that is not random enough
  is refused. At start, the hub says how many stored credentials it cannot decrypt.
- **Account deletion** runs in one transaction (a failure leaves everything as it was), and can also remove the text
  of your comments. **Ownership transfer** (Settings → Ownership): an owner can now hand an organization to another
  admin or member, which an owner must do before deleting their account. Admins can remove the text of a comment
  that holds personal information. One owner per organization is now enforced by the database (migration
  `037_account_privacy.sql`). Expired sign-in links are purged daily.
- **Backups:** `scripts/backup/backup.sh` (encrypted, with a manifest and retention) and `scripts/backup/restore.sh`
  (into an empty database, then `verify-restore`), tested end to end in CI. See `docs/security/BACKUP_AND_RECOVERY.md`.
  The database password goes to `pg_dump`, `psql` and `pg_restore` in the environment, never on a command line, where
  other users of the machine could read it.
- **A Stripe form key can no longer change the process that reads it.** A meter event whose form keys were
  `__proto__[x]` or `constructor[prototype][x]` set a property on every object of the process that decoded it: the
  recording server, the in-process recorder (your test process) and `createSendLog`. Such keys are now kept as
  data. 0.1.0 has this too. A recording server on 127.0.0.1 could be reached this way only from the same machine;
  one started with `--host` beyond it takes usage requests from anyone who can reach the port.
- **Hub: an organization's admins see a member's passkey only after the member asks them to approve it.** While an
  organization required passkeys or single sign-on, its admins were shown the name and date of every member's passkeys
  that they had not approved, and anyone can be added as a member by email address without agreeing to it. The member
  now uses the passkey to open the organization and asks there (migration `044_passkey_requests.sql`). Not in 0.1.0.
- **Hub: an organization's approval of a passkey ends with the membership.** It outlived the member: someone removed, by an
  admin or by the directory, and added again later met the organization's passkey rule at once, with nobody having looked
  at the passkey since. They are now asked for a new approval (migration `045_passkey_approvals_member.sql`, which also
  deletes the approvals of people who have left). Not in 0.1.0.
- **Hub: a passkey counts for an organization's sign-in rule only once that organization approved it.** Adding a
  passkey needs only an email confirmation, so whoever could read a member's mailbox could add a passkey of their
  own and meet a "passkey" rule (or, as the owner, "single sign-on only"). A passkey now counts where an admin
  approved it (Settings → Security, while the organization requires passkeys or single sign-on), where the admin
  turning the rule on had just used it, where it was added in a session opened by that organization's single
  sign-on, or when an approved passkey was used in the same step as adding it ("Carry over approvals": using one
  earlier in the session is not enough, so a stolen session cookie gets no approved passkey). A member whose passkey
  is waiting is told so.
  Adding or removing a passkey sends the person an email. Migration `038_passkey_trust.sql`: existing passkeys are
  not approved by it, so with a passkey rule already on, an admin approves them once. An admin who loses their only
  approved passkey needs another admin to approve the replacement: keep a second approved passkey or a second admin.
- **Settings that silence the hub need a recent confirmation.** Changing materiality, automatic acceptance, the
  anomaly thresholds, the upload schedule or the scan schedule, and disconnecting Stripe, now ask for a confirmation
  in the last 10 minutes, as members, tokens and alert channels already did. A session left open could turn off what
  finds and reports a problem.
- **Invitations are limited and say who sent them.** One person can cause 30 invitation emails a day across their
  organizations and one address is sent 3 a day whoever invites it (`HUB_RATE_LIMIT_INVITE`,
  `HUB_RATE_LIMIT_INVITE_EMAIL`). The email names the inviter and says to ignore it if you do not know them. An
  organization's name cannot hold a link or a line break, and one person owns at most 10 organizations.
- **Directory sync adds only your own people.** A directory event adds an address only at a domain the organization
  listed and WorkOS has verified, the rule single sign-on already applied. Removing someone from the directory ends
  their membership; it signs them out everywhere only when their address is at such a domain, and otherwise ends
  only the sessions opened through that organization's single sign-on.
- **The GitHub Action prints results with the runner's commands off.** A scenario's name or a customer id from the
  scenario file could start a line with `::` in the job log, which the runner reads as a command (mask a value,
  forge an annotation, set an output). The results are printed between `::stop-commands::` and a one-time token.
  In the Markdown report (the step summary and the pull request comment) such text is now inert: it cannot add a
  link, an image, a code span or an @mention of its own.
- **Error text leaving the CLI redacts today's hub tokens.** The pattern still read `mt…_`, the prefixes from
  before the rename, so a `kbk_` token in an error message sent to the hub (`--report-failure`) was not removed.
  The hub's logger now also recognizes sign-in links (`kbl_`), device ids (`kbd_`) and Stripe connection states
  (`kbst_`; these two were `mtd_` and `mtst_`).
- **A confirmation link never signs anyone in.** The link the hub emails to confirm a sensitive action confirms only
  the session it was sent for, in the browser that holds it. Opened anywhere else it does nothing and stays usable
  where it was asked for; before, it opened a new session there.
- **Sign-in tokens from Google and Microsoft are checked further.** One that is longer than 16 KB, more than 10
  minutes old or without an issue time is refused. For these and for CI uploads, a key the provider publishes for
  encryption or for another algorithm no longer verifies a token.
- **A provider's redirect is refused, not followed**, by every reader, so a key goes only to the address it was given. If
  a self-hosted provider's address redirects (http to https, say), set the address it redirects to.
- **A redirect from the hub's address is refused too**, by the CLI and by `kirbege-mcp`. Followed, it could carry an
  uploaded report, and the identity token of a CI job, to an address nobody configured. If your hub's address
  redirects, set `--hub-url` or `KIRBEGE_HUB_URL` to the address the hub itself answers on.
- **An alert is not sent again to an auditor whose access has ended.** One that could not be delivered before then was
  still retried for up to a day.
- **The GitHub Action updates only a pull request comment that a bot or its own token's account wrote.** It took the
  first comment that held its marker, so someone who posted the marker first owned the comment the report landed in,
  and could rewrite it. The check's result was never affected. 0.1.0 has this too.
- **`stripe webhooks` asks for `--test-environment` for every public address.** A host name starting with `fc` or `fd`
  was taken for a private IPv6 address. 0.1.0 has this too.
- **`ledger sql` and `ledger export` take one self-contained `--where` condition.** A semicolon, a comment, a
  parenthesis it does not open or leaves open, dollar quoting, and (except on BigQuery) a backslash inside quotes are
  refused: each could change the query around the condition. `--table` accepts a hyphen on BigQuery only.
- **The hub refuses a usage total too large to write out.** A customer's usage in an uploaded report could be a few
  characters standing for hundreds of millions of digits (`1e900000000`). It was accepted, and opening that
  customer's page wrote every digit, which could run the hub out of memory for every organization on it. It took an
  API token that may upload. Usage past 10^100, or finer than 10^-100, is now refused with the upload, and the page
  shows such a number as an exponent. 0.1.0 has this too.
- **A `HEAD` request for an export counts toward the export limit.** It does the work of the export without sending
  it, and was not counted.
- **The website sends a Content-Security-Policy** that allows its own files only (no inline script or style, no
  other origin), and the early-access route stops reading a request body at its limit.
- **Container images are pinned by digest** in the hub's, the command line's and the recorder's Dockerfiles,
  `compose.yaml` and the GitLab pipeline; Renovate proposes each new digest.

### Removed and renamed commands

Fewer commands, each with one job. `kirbege --help` now lists them in five groups: compare your usage with the
bill (`scan`, `assure`, `explain`), switch billing providers (`migrate`), know what usage costs (`costs`), test usage
reporting before you ship (`drill`, `record`, `run`, `check`), and setup and tools. **Breaking** for scripts that call the old names:

| Before | Now |
|---|---|
| `kirbege drafts` | `kirbege scan --drafts` |
| `kirbege stripe drift` | `kirbege drift --from stripe` |
| `kirbege stripe import` | `kirbege import --from stripe` |
| `kirbege customers suggest` | `kirbege customers` |
| `kirbege migrate map` | `kirbege customers --from <old> --to <new>` (still writes `migration-map.csv`) |

- `kirbege stripe webhooks` still works and is no longer listed in help: it checks a webhook handler, not usage
  reporting. `kirbege stripe webhooks --help` shows its options.
- `kirbege assure --help` shows the eleven options most runs use. The others work as before and are listed
  under "Less common options"; all but `--start`/`--end` can live in `kirbege.yml`.
- `--start`/`--end` on the command line now override a `period` set in the config, where they were refused as
  "not both".
- **Breaking:** `assure` has one spelling for where it reads from: `--usage-from <provider>` and
  `--invoices-from <provider>`, for all eight providers. The older `--stripe-usage`, `--stripe-invoices`,
  `--metronome-usage` and `--metronome-invoices` are gone; `--usage-from stripe` and the config's
  `assure: { usage: stripe, invoices: stripe }` do the same. A config needs no change.

### Fixed

- **A customer charged in credits, or another unit that is not money (a Metronome custom pricing unit), has nothing
  confirmed.** A shortfall the provider's count showed was confirmed, and priced at the plan's money price ("5.00 USD"),
  though what the units cost that customer is not known. Their findings are potential, and say that the usage is charged
  in that unit.
- **Found by a review of the whole code base (2026-12-17).**
  - `assure`: an invoice that is `pending` (Chargebee), whose amounts can still change, was compared as if it were final,
    so a wrong quantity, price, fee or minimum on it was confirmed. It is potential, as on a draft, and says it is pending.
  - `ledger export` emptied its output, often the ledger `assure` reads, before it connected: a failed login or a lost
    connection left that file empty or half-written, and the next `assure` read it as usage your records did not have. It
    now writes beside the file and replaces it only once every row is in.
  - Hub: the alerts of an upload or a hosted scan were queued after the run was stored, in a transaction of their own. A
    hub that stopped, or a query that failed, in between kept the run and lost its alerts for good (the same report again
    is a duplicate). They are now queued in the run's own transaction: both are stored, or neither.
  - Hub: one organization whose weekly digest could not be put together stopped the digests of every organization after
    it for that week. Organizations are now claimed one at a time; one that fails is tried again at the next hourly check.
  - Hub: a client already over its sign-in limit still used up the sign-in links of whatever address it named, and could
    keep its owner from signing in by email for a day. The client's own limit is checked first, and links to confirm it is
    you are counted apart from sign-in links.
  - GitHub Action: with `drill-result` set, a `config` that named a file that is not there (a typo) passed the check with
    no scenario run. Only an unset `config` with no `billing-tests.yml` reports the drill alone now.

- **The docs and the website follow what is confirmed since this release.** Several pages still said over-billing read
  from a provider could be confirmed, that nothing is confirmed before the invoice is out, or that corrections are
  written for confirmed findings only. They now say over-billing from a provider is at most potential (only an invoice
  file with `creditNotesMinor` confirms it), that missing usage can be confirmed next to a draft, what `failOn:
  confirmed` does and does not fail on, and the limits (Stripe, Metronome and Lago readers only, no volume tiers, no
  split run or price change). The advice `assure` prints for events counted again after the deduplication window no
  longer says they are confirmed. Also put right: the variables an https hub needs, key rotation in the container, the
  Render sign-in check, `threescale` for 3scale, and the drill's seven failures.
- **`ledger export --dialect snowflake` can sign in with an encrypted key file.** `SNOWFLAKE_PRIVATE_KEY_PASSPHRASE`
  was hidden in error text but never given to the driver, so a key file with a passphrase could not be read. It is
  passed on now, and still never printed.
- **The website's Try page reads a late Stripe event as `assure` does.** It left out the meter's late-arrival settings,
  so an event that reached Stripe after the invoice closed got other findings there than in `assure`. The Try page never
  confirmed more money than the CLI.
- **A usage charge is no longer confirmed as wrong when it cannot be priced.** For a customer billed on several
  subscriptions, each with tiers or an allowance of its own, an invoice line that does not name its subscription was priced
  as if all of its units were on one. 150 units at 0.10 up to 100 and 0.05 beyond are 12.50 on one subscription and 15.00
  as 75 on each: a charge of 13.00 was confirmed as 0.50 too much, and may be 2.00 too little. Such a finding is now
  potential, and says why.
- An event whose sends were all refused or taken late, one of them late, was given the reason of the first send: it
  read "the provider would not count it (rejected)" when the provider took it late. The late send's reason is now
  given, and the finding is delayed usage.
- An event sent with another value of the dimension, matched only by its customer, quantity and time, whose value has
  no plan, is to investigate; its evidence said "potential, not confirmed". It now says "to investigate, not
  confirmed".
- Checked against the requests sent, with no usage count from the provider, an invoice that shows no quantity was said
  to be priced at "what the provider counted". It now says "what the requests sent predict". And "1 of these 2 events
  are dated outside it" now reads "is".
- A customer billed on several subscriptions whose invoice has usage lines that name none of them is no longer said
  to have "a usage line for 0" of them: the note says how many lines there are, and that they do not say whose.
- No invoice for a customer billed on several subscriptions, each priced on its own, with no count of each: the
  finding no longer names what one plan would charge for all of their usage ("the plan charges 12.50 USD"), which is
  not what they owe; it names the units. And every method of a finding that has no amount starts "Not priced:".
- An excess the requests in the send log carry themselves (the same event sent twice with no identifier) no longer
  says "the provider counted more than the requests in the send log predict": it did not. That line, and the same words
  in a title, are kept for a count above what was sent.
- **A bill below the ledger is no longer said to be "beyond the ledger".** Where the findings from the send log claimed
  more than the count shows (the provider counted 15 for 18 recorded, and the log alone reads 8 units as missing), what
  was left over read "5 units billed to a beyond the ledger". It now reads "beyond what the requests sent predict" (or
  "what the other findings leave" with no send log). It is to investigate, as before.
- A finding on an event sent with another quantity or for another customer, which the provider's count holds, now cites
  the count ("the provider counted 5 for a, 10 below the ledger, which covers this event"), as the other findings the
  count confirms do. It was confirmed on the count's word without saying so.
- **A confirmed finding no longer says it is not confirmed.** An event the provider answered with an error, which its count
  then showed missing, was confirmed and kept the evidence line "potential, not confirmed: an error of this kind can come
  after the event was taken…". The line goes once the count settles it.
- A usage charge priced on each invoice or each subscription states the plan's lines for each: it listed the lines for
  all of the units together, which did not add up to the amount it gave.
- A finding on an invoice's quantity that carries no amount (a customer on several subscriptions, or whose price the plan
  may not describe) still says why it is only potential: the reason was dropped with the amount.
- Wordings: an amount worked out from the plan reads "100 units × 0.1 = 10.00" (the "=" was missing); one repeated
  ledger row is "1 ledger row that repeats another", not "1 ledger rows that repeat" (in the warnings too, and "1
  ledger row has no timestamp"); an invoice "bills" units, not "counts" them ("The invoice bills 4 units less than the
  ledger for a", and units "the invoice did not bill"); and a total's evidence reads "what was billed is 5 units above
  the ledger, and the event-by-event findings explain 20 units the other way (missing)", not "explain 20 of the -5
  difference".
- **One run no longer changes the wording of another run's report.** Every finding that cites the meter model's
  prediction shared one piece of evidence, and each run rewrote it to name its own rule basis. A report still held while
  another run was made, as in a hub making several scans in one process, could say "as confirmed in test mode" of rules
  that were not, or the other way round.
- **A finding on an invoice with more than 50 usage lines no longer makes a report the hub refuses.** Its evidence named
  every line, and a report may hold 50 pieces of evidence for a finding. The first and the last are named, with how many
  were left out.
- **Wrong amounts and false findings, found by a thirteenth review of the calculations.**
  - `assure`: where the send log names a customer by the provider's ID and your records by your own, with no customer map,
    every event read as billed to the wrong customer, and confirmed. Those customers are reported to investigate, once each
    (cause `other_customer_id`), until a map says which IDs are the same.
  - `assure`: a count in another unit (tokens recorded, thousands counted) was a confirmed shortfall with one or two
    customers, which are too few to show a common ratio. A difference is potential where several customers are compared and
    none has totals that agree, or where the only one's are not within a factor of two. Where most customers, or most events, do show one ratio, what the send log says of single
    events is not priced either.
  - `assure`: ledger rows with no ID that repeat another exactly were confirmed as usage lost. They are potential, as rows
    with an ID are. `--totals` counts them for a ledger with no ID column too.
  - `assure`: a customer with no invoice whose subscription was billed for a part of the period, or none of it, was a missing
    invoice for all of their usage. It is to investigate, with no amount.
  - `assure` with 3scale: usage of an application in a free trial, which 3scale does not bill, was counted as billable. It is
    left out, or the customer is named and not compared. 0.1.0 has this too. With Chargebee, the same for a trial beside a
    subscription that is billed.
  - `assure` with Polar: refunds made on an order are read, and reported to investigate as credit notes are. For Lago,
    Metronome, OpenMeter and 3scale the report says that credit notes were not read. 0.1.0 read neither.
  - `scan`: a difference on an invoice that the customer's billing credit paid was confirmed. It is potential, and says how
    much credit was used (`creditUsedMinor`).
  - `costs`: where cached tokens are inside the input count and the mapping does not read them, all of the input was priced
    as if none was cached, and the total was called complete. It is incomplete, and says that it can be too high.
  - Hub: a report uploaded after a newer one of its period could send the notice before an invoice closes, for issues that
    were fixed. 0.1.0 has this too.
  - Hub: the close showed an expected charge of 0 for a customer with a finding who is not in the run. It shows none.
  - Stripe App: units billed beyond the meter, where they could not be priced, were counted as usage not billed. They have a
    line of their own.
- **Five faults found by a code review of the fixes below.** Each has a test that fails without its fix:
  - Exposure and the hub: a credit recorded, with its document, on a finding that has no amount (or comes to 0) was counted
    neither as credited nor as recovered. It counts as credited.
  - `assure` with usage from Stripe: a plan with no `stripe` link, or on a price with no meter, ended the run without a report
    once an invoice or `--customer-plans` named a customer's plan. Such a plan is counted nowhere in Stripe, and the run goes on.
  - `assure` with pricing by dimension: the report said that no billable usage was recorded when only the customers invoiced
    so far had none. It is said when no customer has any.
  - Lago: where a plan has two charges on one metric, the top-up to one charge's minimum was taken off the usage of both, so
    the count came out a unit short. It is taken off its own charge.
  - `assure --upload`: an earlier finding of a customer the run could not read in full was listed as no longer detected, while
    the hub kept it open. The hub's statuses name the customer, and the report says that it was not looked at again.
- **Wrong amounts and false findings, found by a twelfth review of the calculations.** Each was reproduced first:
  - `assure`: the base fee of another subscription (support, a second product) was compared with this plan's, and counted
    towards this plan's minimum, so right invoices were confirmed over-billings. A fee or a top-up is compared where it is
    the plan's: on the invoice, or of the subscription, that bills the usage. Where nothing says whose a fee is, or fees
    are on several invoices, a difference is to investigate. 0.1.0 compared every fee too.
  - `assure`: a minimum beside a fee the plan does not name, or a fee on another invoice, can be worked out in two ways. A
    top-up that is right either way is no finding, and one that fits neither is potential.
  - `assure`: a wrong price, base fee or minimum on an invoice that is still a draft was confirmed, with a credit to give. It
    is potential, and the advice is to correct the price before the invoice is final. 0.1.0 has this too.
  - Evidence packs: "Billing matches the usage recorded" was written for a customer whose invoice had not been read. The pack
    says that the comparison is not complete. 0.1.0 has this too.
  - `assure` with Orb or OpenMeter: a minimum on the usage alone was read as one on the fee and the usage together, and one
    on another metric or feature as this plan's, or left out of the invoice. 0.1.0 has this too.
  - `assure` with an account on a Stripe API version before 2025-03-31: tax that is inside the prices was added to the
    invoice's lines again. 0.1.0 has this too.
  - `scan`: one customer whose corrections took a meter below zero stopped the whole scan. 0.1.0 has this too.
  - Hub: a scan finding that a meter went silent, or that no line bills a meter, was marked as no longer detected when the
    invoices it was told from left the scan's window, and the overview could say that billing was accounted for. It stays
    until a scan looks at it again: the report lists those in `lookedAtAgain`. One that goes on has its time updated with its
    units. 0.1.0 has this too, for a meter that went silent.
  - Hub: a hosted scan that stopped at its limit of invoices was shown as a scan that failed. What was not read is said
    beside its result now (migration `050_scan_note.sql`).
  - Hub: the notice before an invoice closes wrote `-0.00` for a difference of less than a cent.
  - Hub: where an amount was billed or credited by hand and the issue later came to less, nothing said so. The close, its
    snapshot (`billedBeyondMinor`, `creditedBeyondMinor`) and the issue do. 0.1.0 has this too.
- **Wrong amounts and false findings, found by an eleventh review of the calculations.** Each was reproduced first:
  - `assure` and `migrate compare`: a void invoice in an `--invoices` file counted as issued, so usage billed once read as
    billed twice, and a migration could match on an invoice that bills nobody. Invoices with the status `void`, `voided`,
    `deleted` or `cancelled` are left out, and the report names them. 0.1.0 has this too.
  - `assure --previous`, `--upload` and the hub: a finding that was settled (billed, credited or written off) and then grew
    stayed settled whole, so what came after the decision was in no open total. It is two findings now: what was settled, at
    the amount it was settled at, and the rest, open. 0.1.0 has this too.
  - Reports: the table by cause added in findings already settled, without saying so. It holds open ones, as the totals
    beside it do now. 0.1.0 has this too.
  - `scan`: with a billing threshold, a line was a confirmed loss where the invoice that billed the rest of the same usage was
    finalized before the window, was a draft, or came after `--max-invoices`. Such invoices are looked for before a
    difference is reported. 0.1.0 has this too.
  - `scan`: an over-billing that a credit note may already have given back is potential, and says how much was credited.
    0.1.0 has this too.
  - `assure` and `scan` with an account on a Stripe API version before 2025-03-31: the subscription was not found on the
    invoice, so usage in a free trial could be a confirmed loss. A trial is also recognized now where the units are within
    the plan's free allowance. 0.1.0 has this too.
  - `assure` with OpenMeter or Polar: a meter that takes the largest, the smallest, the latest, the average or the unique
    values was read as the sum of its days. The provider's own figure for the period is read. A Polar period that starts or
    ends inside a UTC day is not compared, unless the meter is an average or a unique count. 0.1.0 has this too.
  - `assure` with Orb or Chargebee: credit notes made on an invoice were not read, so an over-billing already credited was
    written to `charges.csv` as a credit to give. 0.1.0 has this too.
  - Hub: a one-off charge that two months' scan findings both name tied those months together, and one month's shortfall
    could disappear into the other's.
  - Hub: a line the newest scan did not compare had its finding marked as no longer detected, and the overview could say that
    billing was accounted for. The finding stays, and the overview says how many customers were not checked in full.
  - Hub: a scan that arrived after a newer one, with another window, overwrote what the newer one found. 0.1.0 has this too.
  - Hub: a materiality threshold set before the first run was kept with two decimals whatever the currency: 2,500 yen
    became 250,000. It is converted when the first run says which currency it is.
  - Hub: the notice before an invoice closes gave the amount not billed and left out the amount over-billed. 0.1.0 has this
    too.
- **Wrong amounts and false findings, found by a tenth review of the calculations.** Each was reproduced first:
  - `assure`: an event refused under its own identifier and accepted under a new one was a confirmed loss. The second send
    is looked for now, an accepted one first, and what was billed is no loss. 0.1.0 has this too.
  - `assure`, pricing each value of a field: an event sent under another value (another model, another price period) was
    confirmed as never sent, at full price. It is one finding now, **Sent under the wrong value** (cause `wrong_value`),
    with what the difference in price is worth. 0.1.0 has this too.
  - `assure --previous`, pricing each value of a field: customers who went on using the product were reported as having
    stopped, and an earlier finding on a value whose plan was removed read as fixed.
  - Evidence packs and the drill dropped every record whose time is in unix seconds. 0.1.0's evidence packs do too. A time
    in milliseconds, or too short to be one, stops the run with the value and the fix, where usage was dropped without a
    word and then looked like over-billing.
  - `assure` with Stripe, and `scan`: what a customer used in a free trial could be a confirmed loss, though Stripe does
    not bill it. Where a line charges nothing, the invoice is read with its subscription: usage in a trial is not compared,
    and events missing from it are to investigate. A key that may not read subscriptions leaves such a finding potential.
    From Stripe's documentation, not measured. 0.1.0 has this too.
  - `assure` with Chargebee: for a subscription that had ended, was in a trial or was paused, usage was a confirmed loss.
    It is to investigate now; Orb and Lago subscriptions that ended are read the same way. 0.1.0 has this too.
  - `assure` with Chargebee: usage records were always added up, also for an item that bills the last or the highest. The
    item says which, and it is read; where it does not, differing records are not compared. 0.1.0 has this too.
  - `assure` with Chargebee: promotional credits read as discounts. 0.1.0 has this too.
  - `assure` with Lago: a charge's own minimum (its "true-up" fee) read as usage at a wrong price, a confirmed
    over-billing, and its unit was added to the usage. It is compared with the plan's `minimumCharge`. `import` and `drift`
    read it too, and refuse it beside a fee, where the plan here cannot hold it. 0.1.0 has this too.
  - `assure` with Orb: where threshold invoices bill a month in parts, the month's own invoice bills all of it again and
    takes them off; both were added, so the usage read as billed twice. Only the month's own is compared, once what it takes
    off agrees with them. An amount in a currency of the account's own (credits) was read as money. 0.1.0 has both.
  - `assure --credits`: credit that Lago, Orb or OpenMeter had applied was reported as not applied. It is read from their
    invoices now. Where the invoice does not say what credit paid for (Polar's balance, 3scale, credit notes, a Lago invoice
    with other charges or tax), it is not compared, and the report says why. 0.1.0 has this too.
  - `assure` with a Stripe send log: on a `count` meter, a cancellation made after the month closed counted as one more
    unit, for a customer called "(correction)".
  - `ledger sql --totals` for MySQL: customers whose IDs differ only in case, accents or a last space came out as one
    customer with all of their usage, and two events whose IDs differ only so as a repeat. They are told apart, on MySQL
    and for Postgres `citext` columns. Run on MySQL 8.4. Not in 0.1.0, which has no `--totals`.
  - `scan`: a shortfall already billed by hand stayed "confirmed, not billed" on every later scan. One-off charges the
    customer was sent since are named, and one of exactly that amount makes the finding potential. 0.1.0 has this too.
- **Hub: amounts stored with different numbers of decimals are no longer added as they are.** For a currency whose plan
  said 2 decimals in one project and 4 in another, totals were wrong by 100 times. Each is converted exactly, or the
  upload is refused where it cannot be. 0.1.0 has this too.
- **Hub: a customer invoiced only in another currency** read "invoiced 0.00". The other currencies are named.
- **Hub: an amount typed with a decimal comma is refused.** "12,34" was read as 1,234.00, also for the amount below which
  findings are accepted. A comma separates thousands only. 0.1.0 has this too.
- **Wrong amounts and false findings, found by a ninth review of the calculations.** Each was reproduced first:
  - `assure`: a minimum charge for longer than the period (a quarter's top-up on a monthly run) read as over-billing,
    confirmed. It is to investigate now, as a base fee for longer already was. 0.1.0 has this too.
  - `assure`: usage that arrived late and was also sent again, or refused once before, was reported twice: as late, and as
    dropped. At a provider that bills late usage with the next period (Polar), following the second would have billed it
    twice. 0.1.0 has the condition behind this too.
  - `assure`: for a duplicate at Stripe whose invoice was already finalized, the advice was to cancel the event, which
    changes nothing on that invoice. It is a credit now.
  - `assure`: a total of less than 0.000001 units stopped the run, and the report's own check of its sums could fail on a
    right report with very long decimals.
  - `assure` with prepaid credit: a discount was taken off the usage before comparing the credit, also where it was off the
    plan's fee. Stripe, Orb, OpenMeter and Chargebee say which charge it is off; where an invoice does not, the credit is
    not compared, and the report says so. 0.1.0 has this too.
  - `assure` with Stripe: a discount on next month's fee could be taken off this month's charges where it was the only
    discount on the invoice.
  - `assure` with OpenMeter: OpenMeter searches keys in part, so for a customer it does not have, another one whose key
    contains theirs (`cus_10` for `cus_1`) could be read in their place. 0.1.0 has this too.
  - `assure --stripe-meter-errors` with a CSV, which gives no times: a later send under the same identifier, which Stripe
    may have accepted, was marked as refused too, and the finding confirmed. As many sends are marked as the file lists.
    0.1.0 has this too.
  - `assure --corrections`, where the config prices each value of a field: the events to send again did not carry that
    value, so the provider would have billed them at another price or not at all. They carry it now, and an event whose
    value or quantity property is not known is listed to do by hand. The check of the file before sending also stopped on a
    config with several plans. 0.1.0 has this too.
  - `scan`: for a customer whose subscriptions are billed on different days, usage still to be invoiced could read as
    counted and billed nowhere. It is reported only where every subscription that bills the meter passed it over, and the
    rest is named as not looked at.
  - `scan`: a difference on a line with a discount was confirmed at the price before it. It is potential now, and the
    report says that amounts are before discounts and tax. 0.1.0 has this too.
  - `scan`: where one subscription's usage for the same time is on several invoices (a billing threshold), each was compared
    with the whole count. They are named and not compared. From Stripe's documentation, not measured. 0.1.0 has this too.
  - `costs`: reasoning tokens that the provider counts beside the output (Gemini), or that it does not say about (Bedrock),
    were left out without a word when the mapping reads only the output. The report names them and marks the total
    incomplete.
- **Hub: a decision has to fit what was found.** Usage nobody billed could be settled as credited, and over-billing as
  billed after all. The amount left the open total and was recovered nowhere. Both are refused now, and an upload with one
  arrives New with a note. 0.1.0 has this too.
- **Hub: what is waiting for approval is not billed twice.** `charges.csv` listed findings with a decision waiting for a
  second person. The hub leaves them out and names them, and the CLI lists them to do by hand. 0.1.0 has this too.
- **Hub: the close shows what was settled without recovering all of it.** 100.00 found and 40.00 recovered left 60.00 that
  no row held, and the unrecovered share read 0%. It has a row of its own for each direction, what was written off is shown
  for each direction, and the share includes both. 0.1.0 has this too.
- **Hub: `recovered` in `discrepancies.csv` is what the hub counts.** It held every amount somebody entered, also one with
  no document or one that another finding carries. New columns `recovered_ref` and `pending`, and in the API
  `countedRecoveredMinor`.
- **Hub: the alert before an invoice closes names over-billing too**, apart from what was not billed.
- **Wrong amounts and false findings, found by an eighth review of the calculations.** Each was reproduced first:
  - `assure` with every provider: where several plans in the config are billed under the same metric, product or price, one
    of them was taken for every customer. Customers on the others had a confirmed difference on a right invoice. The plan
    is now read from the invoice only where it says one; otherwise the customer is not priced, and the report says to name
    their plan with `--customer-plans`. And where the plans are counted on different meters, every customer was read on
    the first one's, so those on another plan read as having used nothing. Each is read on their own plan's. 0.1.0 has
    this too.
  - `assure` with Lago, Orb, Chargebee or 3scale: a customer on several subscriptions was priced as if one had used
    everything, while the provider starts the tiers, the allowance and the base fee again on each. They are now priced one
    by one where what each counted is known, and otherwise without an amount. 0.1.0 has this too.
  - `assure`: a negative quantity (a refund, a correction) that arrived late, was refused or was not sent was read as if it
    were usage, so a right invoice could have a confirmed finding.
  - `assure`: usage the plan charges nothing for (inside an allowance) may have no line on the invoice. It read as not
    billed, confirmed at 0.00.
  - Coupons, discounts and credit notes of a whole invoice were all taken off the period, also where the invoice bills
    other time. Lago, Stripe and Polar. Only the part for the period's lines is. 0.1.0 has this too.
  - Orb: a maximum was read as a top-up, though it takes off what is above the cap. An adjustment of a kind that is not
    known is no longer guessed at: that invoice is named and not compared.
  - Lago: an invoice with only a fee could take off what the period before had billed ahead.
  - 3scale: for a period given with an offset from UTC, the month before could be read. 0.1.0 has this too.
  - Stripe: tax that is inside the prices was added to the lines again. 0.1.0 has this too.
  - `check`: on a meter that keeps the last value, a send that did not arrive was reported with the whole running total.
    It is now what the total was short by, and nothing where the next send arrived. Units given back are counted apart
    (`unitsGivenBack` in `--json`).
  - The evidence pack added up the running totals of a meter that keeps the last value, and showed an invoice in another
    currency in the report's.
- **Hub: a finding that was settled in part counts only for what is left.** Where a scan's finding and a reconciliation's
  share an invoice line and the smaller was settled, the larger still counted in full, so 10.00 settled and 15.00 found
  read as 25.00. Totals, alerts, the close and the amount proposed for approval now take what is left.
- **Hub: a scan's finding belongs to the month it was reconciled in.** A customer whose period began on the 10th had the
  same amount at the close of one month as a scan's and of another as a reconciliation's.
- **Hub: two findings that contradict each other are not added up as one.** A scan that finds a line billed too little and a
  reconciliation that finds it billed too much were folded into one amount. Both stay open and name each other, and
  `charges.csv` holds them back.
- **Hub: no difference is shown for a customer whose plan is not known**, on the customer's page, at the close or in usage
  revenue. The Stripe app says how many findings have no amount instead of "None".
- **Hub: smaller corrections.** The digest no longer lists as new what was marked not an issue or withdrawn. A reopened
  finding that is potential is weighed as potential in an alert. Home says what was recovered in every currency, and its
  links for over- and under-billing open the findings they count (a new `direction` filter, also in the API). 0.1.0 has
  the first two.
- **Wrong amounts and false findings, found by a seventh review of the calculations.** Each was reproduced first:
  - `assure` with Lago: past usage has an entry for each invoice. One billed ahead at a threshold could be read as the
    whole period's, and the rest reported as not counted, confirmed. The invoice behind each entry is now looked up: the
    period's own is read, and a customer billed in advance event by event, or whose invoice Lago does not show, is named
    and not compared. From Lago's source (v1.57.0), not run against one.
  - `assure` with OpenMeter, Lago, Orb, Chargebee, Polar or Stripe: an invoice for a quarter or a year that began long
    before the period, or was made long after it, was not listed, and the month it bills could read as not billed,
    confirmed. Invoices up to 400 days from the period are now listed. 0.1.0 has this too.
  - `assure --corrections`: events of several customers under one identifier were to be sent again under that identifier,
    which the provider would drop as a duplicate. Each now gets one of its own (`<id>:corrected:<customer>`). 0.1.0
    has this too.
  - `assure`: one event counted several times could give two findings with one ID. The hub refused the report, and a
    status set on one was set on both. Each has its own ID now. 0.1.0 has this too.
- **Hub: what a Stripe scan and a reconciliation both find is counted once.** Both can find the same units of one invoice
  line, and 10.00 not billed read as 20.00 on Home, at the close and in `charges.csv`. Findings that cite the same invoice
  line now share one amount, and each page says which carries it (migration `048_counted_once.sql`). New in the API:
  `countedMinor`, `countedIn`, `partCountedIn` and `conflictsWith`; in `discrepancies.csv`: `counted`, `counted_in`,
  `part_counted_in` and `conflicts_with`. For that, a scan's findings
  now name the invoice lines compared (`invoiceLines` in `scan --json`). What a decision settled stays settled when a later
  report finds more or less of either (migration `053_settled_here.sql`), and the retention purge keeps a settled finding
  for as long as another about the same lines is still detected. 0.1.0 has this too.
- **Hub: usage corrected does not settle what a Stripe scan found.** A scan compares final invoices, which corrected usage
  does not change. The choice is not offered there, an upload with it arrives New with a note, and one settled so that a
  later scan still finds is reopened.
- **Hub: a reconciliation no longer closes a scan's findings.** One that did not repeat what a scan had found of the same
  month marked it as no longer detected. A report now closes only findings of its own kind. 0.1.0 has this too.
- **Hub: usage that drops or stops is noticed with a daily scan running.** A scan holds nobody's usage. After six of
  them the usual usage of every customer was zero, and no drop was seen. The same scans pushed real periods off a
  customer's page. 0.1.0 has this too.
- **Hub: "found" at the close no longer holds what a corrected report took back.** It stayed in the amount found, its
  share of revenue and the chart by period, though nothing was open or recovered. What someone settled stays. 0.1.0 has
  this too.
- **Hub: `close.csv` no longer nets customers against each other.** **Breaking:** `invoiced_below_expected` and
  `invoiced_above_expected` replace `invoiced_minus_expected`, whose total read 0.00 for 50.00 too little on one customer
  and 50.00 too much on another, and took a customer whose invoices were not read as invoiced nothing. 0.1.0 has this too.
- **Wrong amounts and false findings, found by a sixth review of the calculations.** Each was reproduced first:
  - `scan`: a price sold in several currencies was read in its default one, so a difference on a euro invoice was the
    dollar price written as euros, and confirmed. It is now priced in the line's own currency, or reported without an
    amount. 0.1.0 has this too.
  - `assure`: a repeat and a quantity sent too low, for one customer whose count equals your records, confirmed each
    other: one as over-billed or the other as not billed. What the send log shows for a customer is now confirmed only
    as far as the provider's count, or the invoice, differs from your records.
  - Lago: with progressive billing, usage billed ahead and again on the period's invoice was counted twice. Only the
    period's own invoice is added up. Where it does not take off what was billed ahead, or is not there yet, the
    customer is named and not compared. From Lago's documentation, not run against one. 0.1.0 has this too.
  - Chargebee: an item-level discount was taken off twice. From Chargebee's documentation. 0.1.0 has this too.
  - Metronome: an invoice that began before the period was not read, and its usage could read as not billed. It is now
    named, and that customer's usage is not compared. Two of your IDs for one Metronome customer were each compared with
    the whole count; neither is compared now, and the report says why.
  - `ledger provider-sql --provider orb`: a line across the edge of the period was dropped, and the customer's other
    lines read as their whole count. Such a customer now gets no row.
  - `assure --previous`: an open finding was listed as no longer detected when the customer's invoice was a draft or could
    not be read. It is kept, here and on the hub.
  - `assure --customer-periods`: paths set in the config were used for every period, so each wrote over the last; and
    with `invoices`, an invoice that ended some seconds into the next period was added to it whole.
  - `costs`: a token count the price book charges for and the mapping leaves out cost nothing, and the total was called
    complete. Beside a provider's report that stops partway through the period, the days it does not cover read as 0.
- **`scan` gives confirmed and potential amounts apart, in each direction.** Over-billing had one total of both, and was
  put down to cancelled events, which is wrong where more units cost less (volume pricing). The same in the Stripe app.
  **Breaking:** in `scan --json`, `totals` has `confirmedOverMinor` and `potentialOverMinor` in place of `overMinor`.
- **Hub: a Stripe scan is not a period to close.** A scan reads a moving window, and each finding keeps its invoice line's own
  period. The close page offered each window as a period with 0.00 confirmed and nothing open, whatever the scan had found,
  and let it be signed off without a note. Scans are left out of the close and of the chart by period, and the page says
  so. 0.1.0 has this too.
- **Hub: the close lists under confirmed issues only what was recovered on confirmed issues.** An amount billed after all on a
  potential issue was shown there, so the table did not add up. It has a line of its own. 0.1.0 has this too.
- **What Kirbege could not read is no longer taken as zero, fixed or correct.** Each of these was reproduced first:
  - Hub: when Stripe refused to show a price or a meter, or a reconciliation could not read a customer, that customer's
    open findings were marked as no longer detected, and Home could say "Billing is accounted for". They stay open, and
    Home says how many customers could not be checked (migration `047_runs_partly_checked.sql`). The report names them in
    a new optional field, `partlyChecked`, and `--previous` no longer lists their findings as gone.
  - `scan`: with two prices on one meter and one of them unreadable, what the second bills read as usage not billed,
    confirmed. Nothing is claimed on such a line. A tiered price is now read with its tiers, which Stripe leaves out
    unless asked, so a shortfall on one has an amount.
  - `assure`, `costs`, `customers`: a path with `{month}` was read for the first month of the period only, so for a period
    across a month's end the rest read as never recorded. Every month is read, and a missing file stops the run.
    `ledger check` names the files and checks one at a time.
  - Metronome: when a customer's contracts could not be read, the plan's price was taken as theirs and differences were
    confirmed. They are to investigate. One customer's failed read no longer drops everyone's contracts.
  - `costs`: requests without token counts cost nothing and the report called itself complete. It says how many, and is
    marked incomplete. Beside a provider's report, a model the report does not cover read as 0 there; it is now "not
    in the report".
- **`assure`: less is confirmed where the records do not prove it.** To investigate or potential instead of confirmed:
  - a base fee billed for several seats, beside another fee line, or for a longer time than the period;
  - usage the provider did not count from a time nobody was billed for (a trial, the days after a cancellation), and
    units it counted after billing ended that no invoice bills;
  - an event that got a 500, a 408 or a 409 for an answer, which does not say whether it was counted. The provider's count
    or the invoice settles it;
  - an event the provider has and your records lack, for a customer your export does not hold at all.
- **`assure`: an invoice that is in the input twice is one invoice.** Its base fee and usage were added up twice. Two
  different invoices under one ID are refused. Where each value of a dimension has its own price, whether two invoices
  are the same is decided on whole invoices, not on each value's part, and a migration check reads each invoice once.
- **Metronome: an overwrite on a contract replaces the whole rate**, so the plan's free units no longer apply to it. A
  tiered override on a price with free units or a cap is not worked out, and is to investigate.
- **Each amount in its own currency:** `migrate compare` wrote every customer in the first one's currency, the MCP
  server gave yen two decimals on a hub with several currencies, and `assure --currency` kept customers of another
  currency who were only in the send log, the provider's count or an invoice.
- **Hub: over-billing stopped before the invoice is not "recovered".** A cancelled duplicate of 50.00 counted as 50.00 of
  revenue billed after all, on Home, Reports, the close, the customer page and in the digest. It has its own line.
- **Hub: the Customers page has one row for each customer.** With pricing by dimension it had one for each value, each
  with the customer's whole open amount.
- **Hub: a name in the lines above a CSV export cannot start a formula.** After a comma in a project's name or a filter, a
  spreadsheet could run what followed.
- **Hub: findings in one currency are no longer marked as fixed by a report in another.** A Stripe scan uploads one report
  for each currency, and each one retired every finding it did not hold: for an account billing in dollars and euros,
  the second report marked the first one's findings as no longer detected. A report now speaks for its own currency
  only, and a scan uploads one for each currency it looked at, so that a currency whose findings were all fixed is
  still updated. If you correct a plan's currency, the findings in the old one stay open until you settle them.
- **Hub: amounts in different currencies are never added together, and each is written with its own decimals.** In a project
  with several, the overview, causes, customers, trend, close and weekly digest added or labelled them as if they were
  one, and an amount in yen in a project in dollars was written with two decimals (1,234 JPY as 12.34), also in
  `charges.csv` and when a recovered amount was typed in. Totals are now in the project's currency, with what is open in
  any other one said beside them. In the API, each finding has its own `minorUnitDigits`, and `/api/v1/causes` returns
  one entry for each cause and currency, with `currency` and `minorUnitDigits`.
- **Hub: the materiality threshold has a currency.** It was compared with every finding as a bare number, so the rule that accepts
  small issues could accept 900 yen against 10.00 dollars. It keeps the currency the project had when it was set
  (migration `046_materiality_currency.sql`), and a sign-off with a confirmed issue open in another one needs a note.
- **Hub: the weekly digest says what was over-billed.** "New confirmed issues this week" counted over-billed issues and gave
  only the amount not billed.
- **Hub: disconnecting Stripe while a scan is starting keeps it disconnected.** The scan could store the new token Stripe had
  just sent, and the project stayed connected. The same holds when another account was connected in the meantime.
- **Lago: usage Lago does not report yet is said, not read as none.** Between a period's end and its invoice, Lago reports the
  period's usage nowhere, and `assure` took that as a count of 0, which confirmed the whole month as not billed. The
  customer is now listed as not compared, with the dates. Every provider's reader now says for each customer either
  what it read or why it could not, and one test holds all eight to it.
- **`assure`: less is confirmed where an invoice leaves room for doubt.** A shortfall is potential, not confirmed, when the missing
  usage may be billed on a line Kirbege could not place, or on an invoice it set aside as a possible duplicate. Two
  equal invoices that together bill no more than was used are both counted. Usage that arrived late and is on the
  invoice all the same is no longer reported beside it.
- **A finding marked as fixed that is still wrong says which way.** An over-billed one was listed under "still not billed".
- **`scan` compares package prices.** It left them out, on the belief that such a line counts packages. Measured in Stripe's test
  mode: it carries the units. It also counts only the lines it compared as compared, where its first line and its
  report counted those it left out too, and a scan stopped by `--max-invoices` covers the dates it read, so findings
  on older invoices are not taken as fixed.
- **`assure`: a right invoice no longer gets two opposite findings when the provider's count is off.** Your records were
  compared with the count, and the count with the invoice, and nothing compared the two that decide what is owed. With
  150 units recorded, 100 counted and 150 invoiced, the report confirmed 50 units as not billed and 50 as over-billed,
  and `charges.csv` asked for a charge and a credit. Found by a fourth review of the calculations; 0.1.0 has it.
  - Where the count is not between your records and the invoice, only the difference between those two is reported, once,
    and priced from what was invoiced. A new finding to investigate, `count_disagrees`, says that the count bears out
    neither, with no amount, and names the events that explain it. The same holds for an invoice that shows a charge and
    no quantity (Polar).
  - Over-billing is potential, not confirmed, for a customer who has no invoice in the invoices read.
  - The accuracy benchmark had such months and expected both findings, so it scored the wrong answer as right. They now
    have an answer of their own, and CI fails on any month that gets another.
- **`assure`: a duplicate invoice in another currency than the run's is not priced.** Its amount was taken as the run's:
  10,000 JPY invoiced twice, in a run in USD, was 100.00 USD of potential over-billing. It is now named with its own
  amount and currency, and left out of every total. 0.1.0 has this too.
- **`scan --upload` and the hosted scan: the advice follows the amount.** A shortfall with no amount (a line with two
  prices) or an amount of 0 (inside an allowance) read as billed too much, with the advice to credit it. The title and
  cause now come from the units, and the advice from the amount: bill it, credit it, price it first, or nothing to do.
  0.1.0 has this too.
- **`assure`: wrong amounts in five situations.** Found by a third review of the calculations and reproduced before they
  were fixed; 0.1.0 has all five.
  - Several events under one identifier were matched with what was sent in the order they came. With another order, the
    wrong one was reported as lost, and events sent rightly were confirmed as sent with a wrong quantity or for a wrong
    customer. They are now told apart by customer, quantity and time, and what those cannot tell is potential.
  - Under a minimum charge, a wrong unit price confirmed the same money as over-billed (the price) and as not billed
    (the top-up that followed it). Each difference is now what it changes in the customer's total. Where the minimum
    makes the total the same, nothing is reported as owed, and a warning names the wrong price.
  - Pricing by dimension counted the base fee of a customer with no invoice once for every value, and reported a minimum
    charge as missing once for every value, whatever the invoice charged. The fee is counted once. The minimum is
    compared over the whole invoice, on all the charges together or on each value's, whichever the invoice follows.
  - Providers do not all write a currency with the same decimals, and some amounts were read 10 or 100 times too small or
    too large: among them ISK and UGX (Orb, OpenMeter, 3scale, Lago), HUF (Lago), and ISK and three-decimal currencies
    such as KWD (Chargebee). Invoices now say how they are written and are converted to the plan's decimals, in
    `migrate compare` and evidence packs too. An invoices file can say it (`minorUnitDigits`).
  - `charges.csv` asked for a credit that a credit note may already have given. It is now listed to do by hand, with the
    credit note's amount. The hub's **Charges to bill (CSV)** leaves it out and names the customer, until the credit note
    issue is decided.
- **An amount below a minor unit is called that in three-decimal currencies too** (KWD, BHD and others), where it read as
  no money at all.
- **Hub: the weekly digest says which amounts are potential.** It listed them like confirmed ones.
- **Hub: small issues folded into one line are counted, not added up.** The sum mixed confirmed with potential amounts and
  money not billed with money over-billed, on the period close, the overview and the lists.
- **`assure` no longer reads usage it cannot place on an invoice as usage that was not billed.** Each of these confirmed
  an amount that was not owed, and wrote it to `charges.csv`. Found by a second review of the calculations and
  reproduced before they were fixed; 0.1.0 has at least the first two.
  - A usage line under a price, metric or product that no plan is linked to was ignored, and the usage it bills
    confirmed as unbilled. The report now names the line and says the usage was not compared. Where a matched line
    stands beside it and what it bills is not known, a shortfall is potential. With Stripe the price is read to tell
    which meter it bills, with Polar the order's product.
  - Pricing by dimension, or across a price change: a usage line that does not say which value or which part it bills
    was ignored in the same way, once for every value.
  - Where the invoice's usage lines cover part of the period (the subscription started on the 10th), what was counted
    in the rest of it was confirmed as unbilled. It is now to investigate (`other_period_invoice`), and stays confirmed
    when all your recorded usage is inside the time billed.
  - An invoice whose usage runs across the period's edge (the 15th to the 15th) was left out without a word by the
    Chargebee, Orb, Lago, OpenMeter and Polar readers. It is now named, and the customer's other invoices are not read
    as all there is. The same goes for a customer OpenMeter or Metronome does not know.
- **Confirmed findings are priced before potential ones.** With tiers or included units, a potential finding priced
  first could move a confirmed one into another tier, and so change its amount. Totals are unchanged.
- **`costs`: reasoning tokens on a row with no output count are refused**, where they are a part of the output count
  (OpenAI, Anthropic). They were left out, so they cost nothing.
- **Hub: the period close records potential amounts in each direction.** It kept the net of the two, so a rise in both
  by the same amount was not shown as a change since the sign-off.
- **`assure` no longer reads "not invoiced yet" or "not read" as 0 units.** Each of these confirmed an amount that was
  not owed, and wrote it to `charges.csv`. Found by a review of the calculations and reproduced before they were fixed;
  0.1.0 has the same logic.
  - Run before the period's invoices are final (`--period closing`, or within the provider's grace period), an invoice
    for the fee alone was read as billing no usage: all of it was confirmed as unbilled. It is now listed as not
    invoiced yet.
  - A draft, pending or failed invoice, or one with amounts that cannot be read, was left out with a warning, and its
    usage confirmed as unbilled (Chargebee, Orb, Lago, OpenMeter, Polar, 3scale, Metronome). Usage missing from that
    customer's other invoices is no longer reported until it is final. Lago's failed invoices and OpenMeter's
    gathering ones were left out without a word; they are now named.
    Calling the packages yourself: pass a reader's `heldBack` to `reconcileRevenue` as `invoicesHeldBack`.
  - An invoiced customer missing from both your records and the provider's usage was confirmed as over-billed by the
    whole invoice. It is now to investigate, with no amount (`provider_unread`).
  - A quantity that differs on a draft invoice is potential, not confirmed: it can change until the invoice is final.
- **`--corrections` sends an event counted for the wrong customer again under a new identifier**
  (`<id>:corrected`, the same every time). It was written under its first one, which the provider had already used, so
  the provider could drop it as a duplicate and the right customer would still not be billed.
- **`assure --currency` with `--customer-map` leaves out the other currency's customers by the provider's ID too.**
  Their usage and invoices were compared in the wrong currency.
- **Usage after a customer's last usage line ended is no longer said to follow the end of the subscription.** It may
  have renewed inside the period, and then its next invoice bills that usage: the finding and its advice now say both.
- **Pricing by dimension: usage totals keep every digit.** They were rounded to 20.
- **`assure` confirmed amounts that were not owed, or the wrong amount, in eight situations.** Each was found by a
  review of the calculations and reproduced before it was fixed; 0.1.0 may have some of them too.
  - A correction your app had sent (a negative quantity) was counted as more over-billing. It is taken off first.
  - A wrong quantity or customer in the send log stayed confirmed when the provider's count already held the right
    total. It is withdrawn with a warning, and is potential where the count shows only part of it.
  - Usage counted after the invoice was finalized was priced above the provider's count, which already held it: wrong
    on tiers, volume prices, packages and included units.
  - An invoice for another period than the run's was compared as if it were the same one. The difference is now to
    investigate, with the new cause `other_period_invoice`.
  - A prorated base fee was confirmed as a wrong fee. The share for the days billed is now expected.
  - Quantities sent in another unit than your records (seconds and minutes) were one confirmed finding per event. They
    are one finding per customer, to investigate.
  - Pricing by dimension: a row your export holds twice was confirmed as usage not billed, and a customer the
    provider's read left out was read as counted at zero. The first is potential, the second unknown.
- **A cause with charges to one customer and credits to another shows both amounts**, in the report, on the Try it page
  and in the hub, which added them to "no money impact". `GET /api/v1/causes` has four new fields:
  `confirmedUnderMinor`, `confirmedOverMinor`, `potentialUnderMinor` and `potentialOverMinor`.
- **`--corrections` no longer writes different events under one identifier as resends.** The provider would keep the
  first and drop the rest; they are listed to do by hand. A row exported twice is written once.
- **`check`: a late event is counted once**, not once for every period that ended before it arrived.
- **The Markdown report says how much over-billing can still be corrected before the invoice closes**, as the terminal
  report did.
- **A damaged usage export is refused, not read as far as it goes.** A CSV or tab-separated row with fewer or more
  cells than the header stops `assure` and `costs` with the row and the likely reason, and `ledger check` lists every
  one. Before, `Acme, Inc` with no quotes was read as the customer `Acme` with the later columns moved along, and a
  row cut off part-way lost its last columns, so `costs` left tokens out without a word. Empty cells past the
  header's last column, as spreadsheets write them, are still accepted. **Breaking** for an export with such rows.
- **Customer IDs with a comma work in the small CSV files.** `kirbege customers -o` wrote `Acme, Inc` without quotes,
  and it was read back as the customer `Acme` with the provider ID `Inc`, without a word. Such an ID is now quoted,
  and the customer map, the migration map and the plan, discount, credit and period files read quoted values.
  **Breaking** for a file with a comma outside quotes: a row with more cells than the header is refused.
- **An export with a header and no rows is named.** `ledger check` said it was ready; it now fails. `costs` refuses
  it. `assure` still runs, and warns that its findings compare the provider with no usage at all. A file with only
  a header still gets a suggested column mapping from `ledger check`.
- **`costs`: a budget that limits nothing says so.** One on a key that `costs.columns` does not map (it could never be
  passed) is refused. One that matched no usage, for example through a misspelled customer, read "within the limit";
  it now reads "no usage matched it", with a warning. Each budget in the report file has the number of records it
  covers (`records`).
- **`migrate compare`: no false "the two providers counted different usage".** On Lago, Orb, OpenMeter, Polar,
  Chargebee and 3scale, only a plan's link in the config tells which lines bill usage. Without one, usage was read as
  0 there and reported as a different count. The report now says quantities were not compared, compares usage, base
  fees and other lines as one amount, and names the setting. The result and the exit code are unchanged. In the CSV a
  quantity that was not read is empty, not 0.
- **No finding about usage that was never there.** 0 was read as "some usage" in four places. With `--previous`, a
  customer on a flat fee who never had usage was reported as one whose usage stopped. `scan` reported a meter the
  customer never used as gone silent. Repeated ledger rows that add up to 0 units were a potential finding of 0
  units. And an event of 0 units that was dropped or never sent was confirmed by any provider count, with "0 below
  the ledger, which covers this event". A count cannot show an event that adds nothing to it: it is now potential.
- **The hub: a late or repeated upload raises no alert for what a newer run no longer finds.** A finding first seen in
  a run that is not its period's newest is stored as no longer detected.
- **The hub: an address or form with a malformed id is answered 400**, not 500.
- **Large inputs no longer stop a run with "Maximum call stack size exceeded".** A usage file with several hundred
  thousand blank or short lines, a send log of 130,000 requests or more, or one customer with that many rows in a
  period passed more arguments to one call than the engine allows. `ledger check`, `assure` and the send-log check
  now read them. With `ledgerMode: compact`, sums of more than 20 digits were rounded; they are exact (50 digits),
  as in the default mode.
- **The hub: a stuck query no longer stops everything.** Database statements have a time limit and a request waits
  a bounded time for a connection (`HUB_DB_STATEMENT_TIMEOUT_MS`, default 60 s; `HUB_DB_POOL_MAX`, default 10). Past
  either, the request is answered 503 with `Retry-After` and the transaction is rolled back. A connection lost in
  the middle of a request no longer ends the process. A tenant transaction starts in one round trip (it was three).
- **The hub: an alert that could not be delivered is sent again.** When the mail service or Slack failed, or the hub
  stopped between storing a report and alerting, the alert was lost. Alerts and invitations now wait in the database
  (migration `042_outbox_and_indexes.sql`) and are retried for up to a day; an invitation no longer fails the
  request after the member was added.
- **The hub: one slow job no longer holds the others.** Scheduled jobs each run on their own timer; they ran one
  after another, so a hosted scan of a large Stripe account delayed missed-run alerts. A hosted scan is stopped
  after 10 minutes and reads at most 20,000 invoices (it says so on the project when it stopped there), and
  scheduled scans run three at a time.
- **The hub: retention is applied organization by organization, in batches.** It was one transaction for every
  organization, so one large organization held the others' deletions and a failure undid them all.
- **The hub: the organization export is streamed.** It read every table whole into memory and built one string; it
  now reads a page at a time. The audit log, findings lists and CSV exports read only the columns they show, and
  lookups by member or finding gained indexes.
- **The hub: an address it cannot read is a 400, not a 500.** A period or date that is not one, and a customer id
  with a percent sign in its address. The audit log's full check (`?full=1`) counts as an export for the request
  limit.
- **`compose.yaml` passes every setting through.** Google, Microsoft and WorkOS sign-in, `HUB_CI_ISSUERS`,
  `HUB_SCHEDULER`, the database settings and each `HUB_RATE_LIMIT_<NAME>` were read from `.env` by nobody.
- **On Windows, the command after `--` keeps its arguments.** `kirbege record -- …` and `kirbege drill -- …` passed
  the arguments to the shell unquoted, so one with a space arrived as two.
- **Requests to a provider name the release that sent them.** The User-Agent said `0.1` whatever the version.
- **A Lago or OpenMeter send log now matches your records by event ID.** Lago deduplicates a `transaction_id` with
  the subscription and OpenMeter an `id` with the source, and the send was matched under the pair, so no ledger ID
  ever matched and only totals were compared. A send is matched under the identifier alone, and under the pair
  only where one identifier is used in two scopes.
- **Metronome lines in a custom pricing unit are no longer read as cents.** Their amounts were added to the
  invoice's lines as if they were the invoice's currency, and a fractional amount in the unit stopped the whole
  invoice from being compared.
- **"N below the ledger" in a finding's evidence is the number that covers the event.** Where other findings moved
  the customer's total too, the line showed the net difference, which could be smaller than the event or negative.
- **`assure` no longer confirms usage counted after a Stripe subscription ended.** When a subscription is cancelled
  inside the period, Stripe bills usage up to the cancellation and its meter keeps counting what is sent after. The
  invoice is now compared with the meter's count up to its last usage line, and usage counted after that is its own
  finding to investigate (`usage_after_billing_ended`), never part of the confirmed amount. Measured in Stripe test
  mode, with the other billing window edges (`scripts/verify.sh stripe-windows`, docs/stripe-verification.md). The
  same holds with pricing by dimension (a meter per model) and with `priceChanges`: each meter is read again over
  what is left of the period, or of its price period, after the customer's last usage line.
- **`scan` sees usage on a meter no invoice line bills any more.** After a customer's price moves to a price on
  another meter, events still sent to the old meter are counted and billed nowhere. For customers billed on more than
  one meter, `scan` now reads each meter over the windows its own lines do not cover, and reports what it counted
  there as a finding to investigate (`meter_not_billed`), not priced.
- **The hub's container image no longer serves your network by accident.** The image listens on every
  interface inside the container, and cannot see where its port is published: `docker run -p 8787:8787` served it to
  the whole network over plain http, with only a warning. It now refuses to start unless `HUB_PUBLISH_ADDRESS` names
  a local address (`compose.yaml` always passes it) or `HUB_REMOTE_ACCESS=1` is set. **Breaking** for a bare
  `docker run`: add `-e HUB_PUBLISH_ADDRESS=127.0.0.1` (and keep `-p 127.0.0.1:8787:8787`).
- **`scan` no longer calls an unchecked account clean.** "Every metered line billed what its meter counted" now
  appears only when every metered line was compared. When a price or meter could not be read (a missing permission,
  for instance), the report says how many lines were compared and how many were not; with nothing compared, it says
  so. The JSON result has two new fields, `compared` and `notCompared`. A safety refusal (a live object in a
  test-mode scan) or a cancelled scan now stops the scan, where a price or meter read used to treat it as a line not
  compared. The advice to bill a shortfall by hand appears only when there is a priced shortfall.
- **Drill: a ledger is compared when your command sends more than one meter.** The baseline's comparison with
  `ledger.csv` was skipped when the recording held two event names. A ledger with an `event_name` column is now
  compared meter by meter; a meter the ledger does not name is compared with the baseline only, and the result says
  which. A ledger without the column still stands for the one meter of a recording that holds one.
- **`check` and the drill's totals agree about a request Orb refuses in part.** Orb answers such a request with an
  error and lists the events that failed; its documentation does not say whether the others are kept. The totals
  kept them and `check` counted the whole request as never delivered, so one drill result could give two numbers.
  `check` now counts as refused only the events the provider's rules refuse, and lists under "not checked" that the
  documentation does not settle it. A refusal the rules do not explain still refuses everything in the request.
- **A 503 or a 429 is no longer answered with "fix the event".** The advice for events the provider refused when
  sent said to read the error, "often a customer ID that does not exist there". That is right for a 4xx. For a 5xx,
  429 or 408 it now says nothing is wrong with the events and to send them again under the same identifiers, dated
  when the usage happened. `check` and the drill also write "OpenMeter" as OpenMeter does.
- **A period shift reads as one thing, in both periods' reports.** Usage that happened at the end of a period and
  was billed in the next was two unlinked findings: "not billed" in the first report and "billed that your records
  do not have" in the second, and acting on the first alone would bill the usage twice. Now the closing period says
  an event was sent dated in the next period and is billed there (`billed_next_period`), or that usage is dated
  after the period's last send (`period_tail`), with the advice not to bill it by hand yet; the next period names
  the same usage from its side (`billed_from_previous_period`, `period_head`), with nothing to credit.
- **A difference in totals says where the two totals part.** When both sides are dated, each finding names the
  point from which the ledger and the provider differ, and the advice uses the direction: more billed than recorded
  is most often one send repeated, less is most often usage never sent.
- **Compared in totals, usage that arrived after the invoice was finalized was called billed.** The provider counts
  it, so the totals agreed and nothing was reported. Each customer now gets one potential finding
  (`late_units_not_invoiced`) with the units, the sends and when they arrived. `scan` uses the same cause for its
  per-line findings, which were titled in events.
- **A finding worth less than the smallest unit of the currency no longer reads "no money".** At a tenth of a cent
  an event, every finding showed 0.00 and only the cause's total was right. The finding now says it is less than
  0.01 on its own and that the customer's findings together carry the amount (`impact.belowMinorUnit` in the JSON).
  The hub keeps that and says it too, where it said "no money" and that the units fall within an allowance (migration
  `052_below_minor_unit.sql`). The weekly email no longer gives such a finding as "0.00 over-billed".
- **Hub: an overview that showed 0.00 while listing money below.** When every open issue was "to investigate", the
  revenue-at-risk tiles read as nothing found. A "To investigate" tile now shows the size of those differences, not
  billed and over-billed apart, counted in neither the confirmed nor the potential amount. `GET /api/v1/exposure`
  returns it as `investigate`.
- **A billing period that starts or ends inside an hour or a day, on a meter that keeps one value for each.** The
  numbers were right and nothing said why they differed at the boundary. A warning now names the boundary and says
  the value sent for that hour or day is counted whole on the side its timestamp falls in.
- **Assure: no delivery time is quoted for events sent with no time of their own.** A provider dates such an event
  when it arrives, so the report said "median 0s · slowest 0s" for events that had waited minutes in a queue. They
  are now left out of the delivery figures, and a note says how many there were, that usage waiting across the end
  of a period is billed in the next one, and to send the time the usage happened.
- **A group of late events was counted in customers.** "3 events reached the provider after the invoice was
  finalized" for 24 events across 3 customers, in the report's causes and on the hub's Issues page. It now counts
  the events.
- **Hub: a predicted count was called the provider's.** The invoice-close panel on Reports read "Counted by Stripe:
  units billed, from the provider's totals" for a report made from a send log alone. It now reads "Predicted for
  Stripe: units billed, predicted from what was sent: not read from the provider" unless the provider was read.
- **The warning blamed the ledger when the application sent no identifiers.** `assure` said "The ledger has no
  event IDs … Export the identifier your app sends" for a send log in which no event carries one. It now says the
  events were sent without an identifier, that a repeated send can then be counted twice, and to send one.
- **Hub: a cause's title repeated its customer count** ("3 customers' totals differ and no event explains it across
  3 customers"). It now reads as the report's own title does.
- **A wrong quantity was written as a resend under the same identifier**, which the provider drops as a duplicate
  (or, where identifiers are not compared, counts on top). It is now an amendment for Orb and, for other
  providers, a line to do by hand with the difference to send under a new identifier.
- **Hub: amounts kept apart by confidence and direction.** The Customers page added confirmed and potential findings
  into one "open impact" and netted not billed against over-billed (a customer 120.00 confirmed and 180.00 potential
  over-billed showed −300.00); it now has a column for each, and counts this period only, as the page says. The close
  page's ageing table added not billed and over-billed into one "confirmed amount"; the overview's "fixable before
  invoice close" added both directions too. The overview now shows potential over-billing, which it left out.
- **Hub: a potential finding's next step** is "Confirm with the provider", not the credit or charge it would need
  once confirmed, on the overview, the issues list and the ticket text.
- **Hub: the finding page** said "Your data proves this difference" twice.
- **Recorder: a request the provider cannot read no longer breaks the test's billing checks.** After a Metronome
  body wrapped in an object, an Orb or Metronome event without a timestamp, a Polar or Lago body without its events,
  or text that is not JSON, `/__kirbege/bill`, `/__kirbege/expect`, `recorder.bill()` and a scenario reading
  the file stopped with an error for the whole session. The request is now listed as not counted, with the reason;
  its line in the file carries `"unreadable"`. A file without that mark is read as before.
- **Recorder: a Stripe timestamp must be whole unix seconds.** An ISO-8601 timestamp on a v1 meter event was
  answered 200 and billed, so a test could pass on a request Stripe refuses. It now gets a 400 and is not billed,
  like milliseconds and fractions, and the message says what Stripe takes (it said the timestamp "must be ISO-8601
  with a timezone"). From Stripe's API reference; the format was not measured. v2 requests keep ISO-8601.
- **A gap in the send log is no longer a confirmed loss.** `assure` reported an event that your ledger had and the
  send log lacked as "Confirmed · never sent", even when the provider had counted it. The send log is written after
  each request and can miss lines (a crash, a failed write, a sender that does not log). Such an event is now
  confirmed only as far as the provider's count, or the invoice, is short by it too; when the provider counted
  everything, nothing is reported as lost and a warning names the gap; when the count is short by less than the
  missing events, they are potential. With a send log and nothing from the provider, the result is unchanged. An
  invoice counts as such evidence only when its usage lines carry quantities and lie inside the period: a
  month-to-date draft read for one day, or an invoice that shows amounts without quantities, changes nothing.
- **Pricing by dimension, or a price change in the period: discounts, credits and commitments are checked once, on
  the whole invoice.** Each value's part of the run saw only its own usage lines, so `--customer-terms` and
  `--credits` compared an agreed discount or a credit balance with no discount or credit lines at all, once per
  value. They, credit notes and postpaid commitments are now checked once per run against the invoices as issued, and
  their findings carry no value.
- **With a customer map, a customer's plan read from Metronome, Lago, Orb or another provider's invoices is used.**
  It was stored under the provider's customer ID and looked up under yours, so the customer was priced with the
  default plan. (Stripe's were already translated.)
- **A send log that cannot be read stops `assure` and `ledger check` with a message**, not a stack trace.
- **Stripe's 100-character identifier limit is applied to the identifier sent.** An event sent without one, and a
  cancellation, are known inside Kirbege by an id that holds the send log's path; in a long path that id was
  measured and the event reported as refused. A Metronome event without `transaction_id`, or an Orb event without
  `idempotency_key`, is now refused in the bill as it is in the recorder's reply.
- **A recording is judged by its own provider's rules.** A Metronome, Lago, Orb, OpenMeter or Polar recording read by
  a file with no `meter.profile` was judged by Stripe's rules. The provider is now taken from the recording, and a
  `meter.profile` naming another provider is an error (in `run`, in the recorder's `/bill` and `/expect`, and in
  `assure`, where an unset profile means Stripe).
- **Lago: a batch holding a repeated `transaction_id` is refused whole in the bill too.** The recorder answered 422,
  as Lago does, but the bill still counted the other events of that request.
- **A recording with several sessions is not read as one.** Each `reset` is a separate account; read together, the
  sessions showed duplicates that never happened. `eventsFile` now needs `{ path, session }` for such a file. `assure`
  and `ledger check` take `--recording-session <name>` (or `assure.recordingSession`). A send log holding requests
  for two providers is read for the run's provider (`meter.profile`), with a warning naming what was left out.
  Without `meter.profile`, `assure` judges a recording by the rules of the provider it was sent to (with two, the
  one `--usage-from` or `--invoices-from` reads), as `eventsFile` does.


- **Requests to billing providers have time limits.** A Stripe, Metronome, Lago, Orb, OpenMeter, Polar, Chargebee or
  3scale server that accepted a connection and never answered, or stopped part-way through an answer, used to hang the
  run for ever. Each request now has 60 seconds to answer completely (`timeoutMs`), and a read with its retries and
  waits 180 seconds in all (`deadlineMs`); both are options of `StripeClient`, `MetronomeClient` and the provider
  clients, which also take an `AbortSignal` (`signal`). A timeout is an `HttpTimeoutError` and a cancelled request an
  `HttpAbortError` (both from `@kirbege/core`), no longer a "Network error". Writes are still sent once: a write
  that times out says it may or may not have been applied.
- A retry no longer waits longer than its deadline allows: when the wait Stripe asks for (`Retry-After`) would use up
  the rest, the last answer (the 429 or 503) is reported at once.
- `StripeClient` removes its own key or OAuth access token from every error, whatever the token looks like (before,
  only text shaped like `sk_…`/`rk_…` keys was removed).
- The hub's own outbound requests (Slack, email, Google and Microsoft sign-in, WorkOS), the CLI's upload to the hub,
  the MCP server and the GitHub Action have time limits too.
- **Amounts are exact or refused, never rounded.** Minor-unit amounts are JSON integers, exact up to
  9,007,199,254,740,991. Sums that passed that (many large findings or customers) were rounded silently; so were
  BIGINT values and SQL sums read by the hub. Now every sum is checked and every value read from a provider or the
  database is converted exactly, and anything out of range is an error that names the amount
  (`MinorUnitRangeError`). The hub refuses a report whose amounts do not fit when added up. `calculateInvoice`
  refuses a whole number above 2^53 − 1 passed as a JavaScript number (pass it as a decimal string, which is exact
  at any size). Results for amounts within the range are unchanged, and so is the format of reports and of the API.
- **Hub: a passkey's signature counter can no longer go backwards.** Two sign-ins with one passkey at the same moment
  could leave the older count stored. The counter is now only ever raised, in one statement; both sign-ins succeed.
  A passkey removed while its sign-in is being verified no longer signs anyone in.

- **Every provider adapter reads money by one rule.** Lago, Chargebee and Polar amounts (integer cents in JSON) went
  into the comparison as they were parsed: a fraction, a `null`, or a number past 2^53 − 1 (already rounded by the
  time it is parsed) was carried along. They are now checked where they are read, like Orb's and OpenMeter's decimal
  strings and Stripe's and Metronome's integers: exact, or the run stops and names the invoice and line. Lines and
  invoices that each fit but add up past the limit stop the run too, in the adapters and in the invoice checks.
- **Two invoices are duplicates only if they bill the same thing.** The duplicate-invoice check matched on currency,
  quantities, amounts and periods: two subscriptions, or two products, billed the same amount for the same period
  were reported as one invoice and a duplicate, and the second was left out of every other check. The match now also
  needs the same price on each line (`priceRef`) and the same subscription. Normalized invoices have a new optional
  `subscription` field; the Stripe, Metronome (contract), Lago, Orb, Chargebee and Polar readers fill it, and an
  `--invoices` file may. A match between invoices that name neither a subscription nor the price of their usage lines
  is still reported, but the finding's method and a warning say it rests on amounts alone.
- **Hub: a scheduled job that outlives its lease can no longer release another instance's lease.** A job was released
  by its name alone, so an instance that stalled past its lease, then finished, cleared the lease of the instance
  that had taken the job over, and a third could start the job beside it. Each claim now writes a token
  (migration 034) and only the holder of that token can renew or release the lease or record the outcome. A running
  job renews its lease, so a job slower than its lease is not started twice; a job is told (an `AbortSignal`) when it
  has lost its lease.
- **MCP server: requests to the hub cannot hang or grow without bound.** One limit covers a whole request, a stalled
  answer included (`KIRBEGE_HUB_TIMEOUT_MS`, default 30000), and an answer larger than
  `KIRBEGE_HUB_MAX_RESPONSE_BYTES` (default 64 MiB) is refused instead of read into memory. A failed read of the
  answer, and an error message the hub echoes, can no longer show the token.
- **Usage ledger (`createUsageLedger`): `flush()` no longer hides a failed write.** It resolved even when earlier
  writes had failed. It now rejects with `UsageLedgerWriteError` (each failure is reported once). After a write that
  was cut short, the next line starts on a new line, so the fragment cannot swallow the record after it.

### Added
- **The Go and Python recorder clients set two more faults:** `unanswered` (a window in which every request is
  recorded and its answer never arrives) and `unknownCustomers` (customer IDs the provider refuses, as Stripe does with
  404). The recorder already took both; the clients could not send them.
- **Two website guides:** drilling your usage reporting through failures (`kirbege drill`), and estimating what AI
  usage cost (`kirbege costs`).
- **`kirbege costs`: what AI usage cost you, estimated.** A new command reads your usage export and a price book
  you keep, and reports the estimated cost at the model provider by customer, provider, model, project, feature or
  environment (`--group-by`). It reads files only: no provider is contacted and no key is needed.
  - Token counts become four classes that do not overlap (`input`, `cache_read`, `cache_write`, `output`), by each
    provider's own rule: OpenAI and Gemini count cached tokens inside the input count, Anthropic and Bedrock beside
    it. The rules are from the providers' documentation (read 2026-12-14), not checked against a live account. A
    provider or a count with no rule stops the run and names the setting (`costs.conventions`); nothing is guessed.
  - Kirbege ships no prices. The price book is your own file: each entry has the dates it holds from and to, an
    optional condition (`when: { service_tier: batch }`), and a version ID made from its terms. A price change in the
    middle of a month prices each request with the price in force at its time.
  - Usage with no price in force is listed with the reason and left out of the total, never costed at zero; the
    report is then marked incomplete. Rows with no customer are costed and totalled apart.
  - Costs are exact decimals, never rounded per row or per group; one rounded figure sits beside each for display.
  - `costs.budgets` sets limits on the period's estimated cost, overall or for a customer, model or feature. The
    command exits 1 when one is passed (`--fail-on budget|unpriced|never`).
  - The report (`-o`, `--json`, `--markdown`) is a file of its own kind with a published schema,
    `docs/cost-report.schema.json`. It is not part of the `assure` report, no cost figure enters revenue at risk,
    and the hub does not take it.
  - `--reported-usage` and `--reported-cost` (or `costs.reported`) set the estimate beside the provider's own usage
    and cost report, read from responses you saved from OpenAI's or Anthropic's reporting endpoints. Nothing is
    fetched and no key reaches Kirbege. It reports, model by model, usage the provider counted and your records did
    not, cost that differs from the estimate, and reported cost that names no model. Every difference is something
    to look into, never a confirmed amount, and never fails the run; figures the provider can still revise are
    marked provisional. A report grouped by a person or a key is added up in full and those values are not carried
    into any output. The shapes are written from the providers' API references (read 2026-12-14) and not yet checked
    against a real account's export.
  - The figure is an estimate from your records and your prices, and every output says so. It is not what the
    provider charged, and the provider's report is not its invoice. Margin is not built.
  - Try it on `examples/token-costs`. Reference: `docs/costs.md`.
- **Stripe credit grants are read with the invoices** (`invoices: stripe`, read-only: two GET lists per customer).
  Kirbege works out what a customer's grants held when the invoice was finalized and compares it with the credit on
  the invoice: usage billed while a grant had credit to use is `credit_not_applied` (potential), and credit that
  Stripe's rules kept from the invoice while the customer paid for usage is `credit_held_back` (to investigate, with
  the rule; a grant in another currency is named in its own currency and added to no amount). `--credits` replaces it.
  Built from Stripe's documentation and run end to end in test mode (`scripts/verify.sh stripe-credit-grants`,
  docs/stripe-verification.md): twelve cases, which found and fixed one gap (a grant not yet in effect when the
  invoice finalized has no ledger entry at Stripe; that customer's credit was listed as not compared, and is now read
  as held back). It still checks its own reading against the invoice and compares nothing where they differ. A restricted key needs read access to billing credits; without it the report
  says credit was not compared.
- **Usage charged in a Metronome custom pricing unit keeps its quantity**, which is compared with your records and
  Metronome's count. Its amounts are never read as money: the charge, commits in the unit and the conversion are
  listed as not compared, and that customer's findings are not priced with the plan. Their agreed discount, prepaid
  credit and commitments are not checked: each is worked out from a usage charge in money.
- **`examples/over-billing`** and the guide "Find over-billing before the invoice closes": six customers, five ways
  of being billed too much, what is confirmed and what is potential, with and without a send log.
- **A recipe for Lago's own event list** as event-level evidence, in the assure reference
  ([docs/revenue-assurance.md](docs/revenue-assurance.md#the-providers-own-event-list-lago)).
- **The accuracy benchmark measures over-billing**: eight more planted faults, traps that must never be confirmed
  (a second sender, usage billed a period late, every customer counted in another unit), and a gate that fails CI
  if any confirmed over-billing finding was not planted.
- **AI token billing: an example and a guide.** `examples/token-ledger` reconciles a month of token usage priced
  per model, from a table in the shape of LiteLLM's spend log, and shows a model that has no plan. The guide
  (kirbege.com/guides/ai-token-billing/) covers the column mapping, exporting LiteLLM's table, and which tokens
  belong in the quantity. No new command or setting.
- **The same check from Langfuse's export.** The example and the guide also take the month from Langfuse's
  scheduled export to blob storage (`langfuse.yml`): one `jq` command keeps the observations that have token counts
  and a user, once each, and the run gives the same findings as the LiteLLM export. Written from Langfuse's
  documentation of the export and run on a sample file in that shape, not on a real export. No new command or
  setting.
- **The report file has a published schema.** `docs/report.schema.json` is the report (`assure -o`, `--json`,
  `scan --json`) as JSON Schema, generated from the one definition in `@kirbege/core` (`reportJsonSchema()`), with a
  test that fails when the two differ. The reference says how a tool of your own should read a report: finding IDs
  that stay the same from run to run, exact amounts, confidence kept apart, and what a version 1 report may gain.
- **The command line as a container image**, for a job that has no Node: `packages/cli/Dockerfile` builds it. It
  runs on a mounted folder as an unprivileged user, publishes no port and holds no package manager
  (`docs/cli.md`, "Without Node"). Not published to a registry yet. `scripts/verify.sh cli-image` checks it.
- **Kirbege in the Stripe Dashboard.** The Stripe App has a full page of its own that runs the Stripe scan on the
  account it is installed in: invoices checked, confirmed and potential amounts kept apart, meters to investigate,
  each finding with its reason and invoice, and the lines not compared. It reads with the app's four read
  permissions, GET only, and keeps the result in the page. Not published yet (`apps/stripe-app/README.md`).
- **`assure` for customers who renew on different days.** `assure.customerPeriods: invoices` (or
  `--customer-periods invoices`) reconciles each customer in the billing period their own invoice covers, of the
  periods that ended inside `--period`, and writes one report a period. `--customer-periods periods.csv`
  (`customer,start,end`; a `*` row covers everyone not listed) does the same from a file. Before, such an account
  had to be split by hand and run once per customer.
- **The recorder stands in for Stripe's v2 meter events.** `POST /v2/billing/meter_event_session` hands out a token,
  and `/v2/billing/meter_event_stream` and `/v2/billing/meter_events` are recorded, one line a request, and accepted
  as Stripe accepts them (it answers before it has checked the events). The bill then judges each event by the
  meter's rules. Not simulated: Stripe's later notice of an event it rejected.
- **Recorder: customers Stripe does not know.** `unknownCustomers: ["cus_gone"]` (in `createRecorder`, or the body of
  `POST /__kirbege/reset`): a v1 meter event for one gets Stripe's 404 and is not counted.
- **The drill's two "no answer arrives" scenarios run in seconds on Stripe's SDKs.** Inside those windows the
  stand-in begins its answer and breaks it off, where it used to drop the connection: the application still has no
  answer and Stripe still has the event, and the SDK does not wait out its own retries (measured on stripe-python:
  five events took 5 to 6 seconds, and take under 20 milliseconds). stripe-node gets a complete answer it cannot
  read instead, and reports an API error in about 15 milliseconds: before version 23 it never returns from an answer
  that breaks off (measured on 17.7 to 23.3). `drill --sdk-retries` turns it off.
- **Stripe's time window measured on finalized invoices** (test mode, `scripts/verify/stripe-meter-window-invoice.mjs`):
  an invoice bills one event a window, as the meter counts; an event that arrives after finalization for a window
  already billed replaces the value in the meter and reaches no invoice.
  [docs/stripe-verification.md](docs/stripe-verification.md).
- **Documentation by task.** One page for each of the three commands most people start with
  ([scan](docs/scan.md), [assure](docs/assure.md), [drill](docs/drill.md)), with the detail moved to reference
  pages: [assure](docs/revenue-assurance.md), [recorder](docs/recorder-reference.md), and
  [every cause with its advice](docs/causes.md), generated from the engine. The drill guide gains a section for
  applications that report a running total.
- **The drill in the pipeline.** `kirbege drill -f markdown -o <file>` writes the scorecard as a table (one row
  a scenario, units added up over customers, no customer ID). The GitHub Action takes `drill-result: <folder>`: the
  scorecard goes in the job summary and in a pull request comment of its own, each differing scenario is an
  annotation, and the check fails unless `drill-fail-on: never`. New outputs `drill-differing`, `drill-not-run`.
- **The hub says when a drill got worse.** Each drill's page compares it with the drill before it on the same
  branch, and an upload that makes a scenario differ (or stop running) that came through before sends the
  organization an alert, worded as a test result. `POST /api/v1/drills` answers with `regressions` and `alerted`.
  No new table and no new data.
- **`migrate compare --drill-from --drill-to`: one sign-off for a switch of provider.** The report gains a section,
  "Reporting under failure", from the two drills (`--drill-map` when their test customers are not in the migration
  map), and the command exits 1 unless the invoices match and the drills pass.
- **Drill scenarios with an outage run in seconds on Stripe's SDKs.** During the drill's outage windows the
  recorder answers with `Stripe-Should-Retry: false` (recorder option `noSdkRetryInOutage`), so the SDK does not
  wait out its own backoff in real time. Single failed requests are answered as before. `drill --sdk-retries`
  turns it off.
- **MCP: three read-only tools for work on reporting code** (`kirbege-mcp --files <folder>`): `check_send_log`,
  `drill_result`, `drill_scenarios`. They read recordings and drill results under that folder only and run nothing.
- **`examples/drill`: four ways of reporting usage, drilled on Stripe and on Metronome,** with a table of what each
  scenario costs each pattern. A test runs the example and holds the table to what it prints.
- **`kirbege migrate drill`: the reporting for a new provider against the one you run, before the switch.**
  Compares two `drill` results scenario by scenario, in your own customer IDs (`--map`), and says where the new
  reporting would bill differently: the same, new with the switch, better, or billed differently. Exit 1 unless
  every scenario is the same or better. It reads two files and contacts nothing ([docs/drill.md](docs/drill.md)).
- **`kirbege drill --upload` and Reporting drills in the hub.** The drill's scorecard is kept under the project:
  when it ran, the commit and branch, each scenario's verdict. Only verdicts and totals are sent and stored; no
  customer ID, event or recording. New: `POST /api/v1/drills`, `GET /api/v1/drills`, `GET /api/v1/drills/:id`,
  hub migration 040. A drill never counts toward revenue at risk.
- **`kirbege drill`: your usage reporting through eight failures around the end of a billing period.** The
  drill runs your command once per scenario against the recorder (an outage across the period end, a longer one, a
  run whose answers never arrive, the same at the period end, rate limits, your own job being down, and single
  failed requests) and compares what each bills with a run where nothing failed: units not billed, billed twice, or
  moved to the next period, per customer. No ledger is needed; with one, the baseline is compared with it too. Each
  scenario's recording is kept, with what `check` found in it. [docs/drill.md](docs/drill.md).
- **`kirbege check`: a recording or a send log read on its own, with no ledger.** It lists sends repeated with
  more units under an identifier the provider already held, sends that failed and never arrived, usage that arrived
  after its invoice closed, events with no identifier or no time, and an application that keeps retrying an event
  the provider has. Problems, risks and notes are kept apart, each with examples by line.
  [docs/recorder.md](docs/recorder.md#check-a-recording-on-its-own).
- **Stripe meters that keep one event per hour or day (`event_time_window`) are modelled.** `meter.eventTimeWindow:
  hour | day`: the meter keeps one event per customer in each window and adds those up, as measured in Stripe test
  mode ([docs/stripe-verification.md](docs/stripe-verification.md)). Before, a sender that reports each day's total
  twice was reported as billing every day twice. `import --from stripe` writes the setting, `drift` names a config
  that disagrees with the meter, and events the meter replaced are reported under their own cause.
- **Recorder: a window in which the provider accepts every request and no answer arrives** (`unanswered`, CLI
  `--unanswered from/to`). Unlike a lost response by request number, it outlasts the SDK's retries: what is tested is
  the application's next run. Also `--keep-failed` (`keepFailed`), which writes the requests a fault kept from the
  provider to the file, marked `"outcome":"failed"`, and `keepFaultsOnReset` for runs whose faults are set from
  outside the tests.
- **Assure: a running total that falls inside a billing period is named as the cause.** For a meter that keeps the
  last value of a period, a total that starts again before the provider's period ends replaces the higher one, and
  the usage counted before it is on no bill. The finding used to read "no event explains it". It now says where the
  total fell and from what to what ("fell from 900 to 40 at …"), groups under its own cause with advice on where
  to start the count, and stays "to investigate".
- **Assure: a send refused as a duplicate that carried more than the first is named as the cause.** A provider
  keeps the first event under an identifier and refuses the rest, whatever they hold. An application that sends a
  difference again after it has grown, under the same identifier, and takes the refusal as delivered, loses the
  growth. `assure` reads this from the send log alone, with no ledger IDs: one finding for each customer, "potential",
  with the identifier, both amounts and the units not counted, and never more than the difference in the customer's
  totals. What it does not explain stays "to investigate".
- **Hub: CI uploads without a stored token.** A GitHub Actions or GitLab CI job shows the hub the short-lived ID
  token its CI gives it and gets a project token that ends after 30 minutes, so no long-lived token sits in CI
  variables. An admin trusts a repository and a branch or tag for a project (Settings → API access): a rule that lets jobs
  upload must name one (on GitLab, a protected environment will do), and one that names none gives read access only; the job sets `KIRBEGE_HUB_PROJECT` to that project's id and leaves `KIRBEGE_HUB_TOKEN` unset, and
  `--upload` does the exchange (`POST /api/v1/ci/token`). The hub checks the token's signature against the CI
  provider's published keys, its issuer, audience (the hub's own address) and expiry, and reads only the named
  project's rules, so a rule another organization wrote for the same repository neither receives the upload nor
  blocks it. The repository's and its owner's ids are fixed at the first upload; a GitLab rule naming a branch
  needs it protected, and one naming only an environment needs a protected environment (a job on any branch can
  name an unprotected one); a GitHub rule naming an environment must name the branch too. Self-managed GitLab and GitHub Enterprise Server: `HUB_CI_ISSUERS`. Migration
  `039_ci_trust.sql`. Each ID token is exchanged once: the hub keeps a hash of its issuer and id until it expires
  (migration `041_ci_token_uses.sql`, purged daily), so a token copied from a job's log gets nothing. On GitHub
  only `push`, `schedule`, `workflow_dispatch`, `release` and `merge_group` jobs get a token: other events (such as
  `pull_request_target` or `issue_comment`) carry the default branch's ref while running for someone else. Tested against
  faked issuers; not yet run from a real GitHub or GitLab job.
- **Usage summed in the warehouse.** `ledger sql --totals` and `ledger export --totals` write and run a query that
  sums per customer (and pricing dimension value) in the database, so the usage rows never leave it. `assure
  --ledger` reads the result and gives the same totals and findings as from the rows, exact repeats included (still
  potential, never confirmed). For meters that sum or count, with the customer in one column and the quantity in one
  column, optionally times or divided by a number; other mappings are refused with the reason. `--customers
  <ids...>` and `--customers-from <report.json>` export only named customers' rows: the detail behind the findings.
  The Postgres query runs in the tests against an embedded Postgres; BigQuery and Snowflake share its shape and
  have not been run against a live warehouse.
- **`ledger provider-sql`**: the query that reads what the provider counted, per customer, from the provider's own
  export in your warehouse (Stripe Data Pipeline, Metronome data export, Orb data export), for `--provider-usage`.
  Written from each provider's documentation, and each query says so; not run against a real export.
- **Corrections shaped for the provider's own fix.** For Orb, `--corrections` writes `backfill.jsonl` (events
  older than the grace period, as backfills of at most 31 days per customer) and `amend.jsonl` (events counted with
  the wrong quantity), and writes duplicates as deprecations. For Metronome it writes `preview.jsonl`: the missing
  events as bodies for the preview endpoint, to price a draft invoice before anything is sent. Recovery advice names
  Stripe's invoice revision and Metronome's void-and-regenerate where an invoice has closed. `CORRECTIONS.md` lists
  the provider's tools with their limits and sources. From documentation; not sent to a sandbox. Kirbege still
  sends nothing.

- **`kirbege explain [id] -r report.json`**: one finding of a saved report in full (what happened, how sure, the
  amount and its calculation, the evidence, what to do), from the first characters of its ID; without an ID, the
  findings one line each. Reads the file only.
- **What the terminal shows of `assure`.** `--customer <ids...>` prints only those customers' findings, `--summary`
  the totals and causes only, and `--limit n` caps the findings printed per cause (default 20, `0` for all). Files,
  the upload and the exit code still cover every customer. A report with open findings ends with `Next:`, the flags
  worth running that this run did not use.
- **Hub.** The Integrations page writes its config, keys and daily workflow for the provider picked (all eight). A
  finding page offers the finding as Markdown for an issue tracker, and links a confirmed bill-by-hand or credit
  finding to the customer in the Stripe Dashboard. The Customers page sorts, searches and shows invoiced minus
  expected.
- **`ledger check`** names a number column it did not pick because it is named like money (`amount`), and how to use
  it if it counts usage.
- **Recorder: what was sent.** `GET /__kirbege/requests` (in process, `recorder.journal()`) lists every usage
  request of the session and what happened to it: recorded, refused, lost, replayed, or a fault that kept it from the
  provider, with its status, arrival time, customers and the body as sent; filtered by `customer`, `outcome` and
  `limit`. `GET /__kirbege/requests/unmatched` lists the requests that were not usage requests.
- **Recorder: the route a near miss meant.** A request a few characters from a usage request, or sent with the wrong
  method, gets a 404 that says which: `Did you mean POST /v1/billing/meter_events?`.
- **pytest plugin and Python client** (`clients/python`, package `kirbege-recorder`, standard library only; not on
  PyPI yet). Each test gets its own session as the `kirbege` fixture, faults from
  `@pytest.mark.kirbege(lose_responses=[2])`, `assert_billed` failing with Kirbege's report, and a failure when
  its code sent a request that is not a usage request. It starts a recording server for the run from
  `kirbege_config`, or uses the one the run is under.
- **Go client** (`clients/go`, standard library only; not tagged yet). `kirbege.Main` in `TestMain` starts a
  recording server for the run, or uses the one the run is under. `kirbege.Start(t, WithFaults(...))` gives each
  test its own session, `AssertBilled` fails with Kirbege's report, and the test fails at cleanup when its code
  sent a request that is not a usage request.
- **`useRecorder` for Node test suites** (`@kirbege/recorder`): one recorder per file, reset before each test
  through the framework's `beforeEach`, and `assertBilled`, which throws `BillingAssertionError` with the report.
- **`assertSent` / `assert_sent` / `AssertSent`** (Node, Python and Go): how many usage requests a test sent, for a customer or with an
  outcome, like a mock server's `verify(exactly(n))`. A wrong count lists every request the test sent.
- **The recording server as a container** (`packages/recorder/Dockerfile`, not published yet): listens on 0.0.0.0
  with the control token required, reads the scenario file from `/config`, writes to `/recordings`, and reports its
  health. docs/recorder.md has a Testcontainers recipe (checked with testcontainers-python 4.15).
  `scripts/verify.sh recorder-image` builds it and checks it end to end, with Docker or Podman.
- **Recorder: sessions for parallel tests.** Every recorded line carries its session's label. A test names its own
  session in the base URL (`$KIRBEGE_RECORDER_URL/session/<name>`) or with `X-Kirbege-Session`, and gets its
  own identifiers, fault numbering and clock.
- **Recorder: `Idempotency-Key`.** A Stripe request repeated with the same key and body gets its first successful
  answer again and is not ingested twice; a refused request saves no answer, so its retry is judged again. As Stripe
  documents for idempotent requests (not measured for meter events).
- **Recorder: `--forward http://127.0.0.1:<port>`** passes requests that are not usage requests to a mock on the
  same machine instead of answering 404. Only local addresses are accepted.
- **`createRecorder`: `reset()`, `bill()` and `expect()`**, with `billing: { file }`, for assertions in a Node test
  with no server. `/expect` and `expect()` take `credits`, `meter` and `eventName`.
- **Several meters in one file:** `dimension: { key: event_name, plans }` lists meters beyond `meter.eventName`. A
  check of one meter leaves the others' events out, and `/bill` returns them under `meters`.
- **Baselines keep event counts** (counted, duplicate, rejected, …) per scenario. A change in a count is a
  regression even when no total moved. Baselines written before this still compare, on totals.
- **The send log records Stripe's v2 API** (`/v2/billing/meter_event_stream`, `/v2/billing/meter_events`), one line
  per request, and `assure` reads it.
- **`kirbege providers <name>`** says what the recorder answers in that provider's place, what it does not
  simulate, and whether that was measured.


- **Metronome contracts in `assure`.** With `invoices: metronome`, each customer's contracts are read (one more
  read-only query, `POST /v2/contracts/list`, approved under rule 2). An overwrite, multiplier or tiered override on
  the plan's product, or on one of its tags (read from the product only when an override uses tags), that covers the
  period becomes the customer's price. An override Kirbege cannot model makes the
  price unknown (new report input `priceUnknown`): price comparisons become *investigate* and amounts priced with the
  plan are left out, so a contract term is never reported as a confirmed loss. That includes an override on a product
  when the plan names no `metronome.product`, and any override in a run priced by dimension or across a price
  change, where the contract is read against every plan of the run. Prepaid commits and credits become
  the balances that applied-commit lines are checked against (`--credits` still replaces them). Read from
  Metronome's API reference, and checked end to end in a sandbox (`scripts/verify.sh metronome-contracts`):
  overrides, a credit, and a prepaid commit across a finalized invoice and the next period's draft.
- **Metronome postpaid commitments.** When a minimum-spend commitment's term ends in the period, the true-up billed
  is checked against the commitment less the usage in its term (usage lines on its product that end by the term's
  end; a line that runs across the term's end leaves it unchecked, and the report says so); a missing or wrong true-up is a potential
  `commitment_shortfall` finding (new report input `commitments`). A commitment's "applied" line, which is not in
  the invoice total, is no longer read as a credit. Checked end to end in a sandbox, with and without a true-up.
- **Stripe credit notes.** Read from each invoice's `pre_payment_credit_notes_amount` and
  `post_payment_credit_notes_amount` (never the credit notes API) into the new invoice field `creditNotesMinor`.
  Shown as a `credit_note` finding to investigate, and named on any over-billing finding for the same customer.
  Checked end to end in test mode (`scripts/verify.sh stripe-credit-notes`).
- `kirbege assure --help` lists `--customer-terms`, `--credits`, `--evidence-for` and `--upload-evidence` under
  "Less common options"; a test keeps every less common option listed.
- `createUsageLedger({ durable: true })` forces each line to the disk (fsync) before `record()` resolves, and
  `ledger.sync()` does it on demand. Without either, `record()` resolves when the operating system has accepted the
  line: that survives the process dying, not a power loss. The package README says what survives which crash.
- `kirbege record --control-token <token>` (or `KIRBEGE_RECORDER_TOKEN`; `controlToken` in
  `startRecordingServer`): the control endpoints (`/__kirbege/*`) then need `Authorization: Bearer <token>`. A
  command run under `record` gets the token in `KIRBEGE_RECORDER_TOKEN`.
- **Delete your own hub account** (Account → Delete your account): your sign-in, sessions, passkeys, linked accounts
  and security history go; what you did in organizations stays without your name. Refused while you own an
  organization: transfer ownership or delete it first (see Security, above). Migration `035_account_deletion.sql`.
- The hub's retention purge also removes failed-run messages and unusual-usage alerts past the organization's
  retention.
- **One-off charges on invoices** (new category `unexpected_charge`): a Stripe invoice item or an OpenMeter manual line
  on an invoice that bills your plan's usage is reported to investigate, with its amount. It may have been agreed (a
  setup fee, services), so it is never counted as exposure. Stripe's proration lines are the subscription's own and are
  not reported; nor is a charge on an invoice in another currency than the plan's, which is reported as a whole.
- **Billed usage your records mark as not billable** (new category `non_billable_usage`): an event your ledger holds
  with `billable = false` (a failed job, internal traffic) that the provider counted is now a confirmed finding. It
  was reported before as `not_in_ledger` to investigate, which said the event was missing from your records.
- **`STRIPE_API_URL` and `METRONOME_API_URL`** send the CLI's Stripe or Metronome requests to another address (a proxy,
  a local stand-in), as `ORB_API_URL` and `LAGO_API_URL` already do; the CLI says so on stderr. Both clients now
  refuse an address that is not https (plain http only for localhost) before sending the key.
- **Identifiers shared across meters** (Stripe and Metronome profiles, new meter setting `identifiersAcrossMeters`):
  an event for another meter in the send log now takes its identifier, so a later event of this meter that repeats it
  is reported as dropped (missing usage). Before, it was reported as billed but not in the ledger. Stripe's
  account-wide identifiers are verified in test mode, across customers and across meters.
- **Provider rules provenance table** (`docs/provider-rules.yaml`, `providerRules()` in `@kirbege/core`, `npm run
  provenance`). One row per provider rule Kirbege models: the modelled value, the meter field that overrides it,
  the verification level (experiment, provider source, provider docs, per account, none), the sources (recorded run,
  documentation URL, repository at a commit) and the date last checked. Generated from the provider matrix; a test
  fails when they disagree and when a rule claims evidence it does not carry. Documentation claims re-read on
  2026-12-08.
- **Provider matrix: Stripe, Metronome, Lago and Orb filled in** from their documentation (read 2026-12-09) and a
  second run against Lago v1.57.0 (`examples/reference-runs/lago-rules/run-live.sh`,
  `docs/open-source-verification.md`). Measured on Lago: no limit on a `transaction_id`'s length, the same ID refused
  on a second metric of one subscription, no way to change or delete a sent event, and usage sent after a period was
  billed counted nowhere (the invoice, `past_usage` and the open period all unchanged). Measured in Stripe test mode:
  an identifier already used on another meter is refused, and so is one longer than 100 characters. Measured in a
  Metronome sandbox: a `transaction_id` already used for another billable metric is dropped, 128 characters accepted
  and 129 refused, 23 hours ahead accepted and 25 refused, and a negative value subtracted. Documented, not measured:
  Stripe's 24-hour limit on cancelling; Orb's grace periods, negative values, and deprecating or amending an event.
  Still unknown, and said so: cancelling an event in Metronome, batches and identifier length in Orb.
- **Metronome ingest probe** (`scripts/verify/metronome-probe.mjs`, the `metronome` check of `scripts/verify.sh`)
  checks nine rules, up from five; it needs the fixture's second billable metric.
- **`kirbege stripe probe` has four more cases**: one identifier sent to two meters, identifiers of 100 and 101
  characters, and cancelling an event with a meter event adjustment. Test mode only, as before; it now makes a second
  meter and needs write access to meter event adjustments. All 15 cases matched Stripe on 2026-12-09
  (`docs/stripe-verification.md`).
- **Provider check jobs** (`docs/provider-checks/`): scheduled jobs for an AI agent with web access that compare the
  provider model with each provider's documentation, changelog and source (weekly, monthly, quarterly), with the URLs,
  what to look for, the quote seen last, what would count as a contradiction, and a prompt and report format. Read
  only, public pages only. A test fails when a rule has no job or a job states a value other than the one modelled.
- **Identifier scope across meters** is now a matrix fact for every modelled provider. Stripe's
  (`identifiersAcrossMeters: true`) is verified: its docs give no scope, and the probe sent one identifier to two
  meters (the second was refused). Lago, Orb, OpenMeter and Polar deduplicate across meters while their profiles
  compare within each meter; each says so as a `model_gap`.
- **Pricing engine review** (`docs/pricing-engine.md`). Property-based tests (fast-check, dev only) compare thousands
  of generated invoices with an independent exact oracle. `calculateInvoice` now checks its invariants on every
  invoice (total = sum of lines, total never negative, credit applied ≤ credit available, billable ≤ capped ≤ total
  usage) and throws instead of returning a broken one.
- `npm run test:reference`: a detection-accuracy suite that injects billing faults into synthetic PostHog,
  Trigger.dev and QuestDB usage and scores the findings against an independent billing oracle
  (`docs/testing/reference-workloads.md`).

### Changed
- **A finding is confirmed only when everything its amount depends on is known.** Every finding now starts as
  potential, and one function raises it, where each thing its kind of proof needs is known: both sides mean the same
  customer and count in one unit, the usage has times, the provider's count was read in full, the customer was billed at
  the time, the invoice is final, and no discount, prepaid credit, credit note or other charge covers it. What is not
  known is named in the evidence (`not_known`) and in the report's new `notKnown` list. Each provider's reader states
  what it reads; what it does not state is not known. `scan` decides by the same function.
  [What a confirmed finding needs](docs/revenue-assurance.md#what-a-confirmed-finding-needs). **This changes results and
  exit codes** for `--fail-on confirmed`, `scan`, and the hub's confirmed totals:
  - With counts and no invoices, a lost amount is potential: only an invoice that charges the customer for usage shows
    that they are billed, with no discount, prepaid credit or trial that would have covered it.
  - A discount or prepaid credit on a customer's invoices makes amounts about them potential. Under a 20% coupon, 10.00
    of lost usage was confirmed as 10.00 and is worth 8.00.
  - Over-billing is confirmed only where the reader also reads what was credited since. Metronome's, Lago's, OpenMeter's
    and 3scale's do not read credit notes; an `--invoices` file says it with `creditNotesMinor` on each invoice (`0` for
    nothing), and without it over-billing is potential.
  - One customer with totals only is potential: nothing shows that both sides count in one unit.
  - `scan`: a difference on a line that charges nothing is potential: a discount or credit that would have covered the
    usage does not show on it.
  - **Over-billing on a Stripe invoice is potential, never confirmed.** The money may be back already in a way Kirbege does not
    read: a balance credit, a credit on a later invoice, a dispute the customer won. 0.1.0 confirmed it, with the advice to
    credit it. `assure` reads credit notes and refunds, and names them where there are some (for refunds a restricted key
    needs Read on Balance transaction sources, which is optional). Orb and Chargebee do not show a refund made where the
    payment was taken, so it is potential on their paid invoices too. From an invoice file it is confirmed where the file
    says what was given back (`creditNotesMinor`).
  - `assure`: a shortfall that was billed by hand since was confirmed again, as usage sent late changes neither the count nor
    the old invoice. A charge made apart from the plan (a Stripe invoice item, a Lago one-off invoice, a scheduled Metronome
    charge) that comes to exactly that amount makes it potential; one of another amount made since is named. `scan`
    does the same. 0.1.0 has this too.
  - `assure`: usage missing for a customer invoiced in another currency than the plan's was confirmed at the plan's price, in
    the plan's currency. It is potential, in units, with no amount. 0.1.0 has this too.
  - Each run asks the provider how the meter counts. A meter that takes a largest or a last value, or counts unique ones, is
    not compared with records that are added up; 30 equal daily peaks were confirmed as lost usage. Where the provider
    does not say how it counts, the difference is potential. For Orb, which does not, the metric's one figure for the
    period is read (its days were added up) and its days show whether it is a sum.
  - A discount in `--customer-terms`, or prepaid credit the customer holds, makes a lost amount potential, also where the invoice
    shows neither. In a run split by a property or at a price change, so does a discount or credit on the whole
    invoice: it was dropped, and what it explained was confirmed.
  - A usage line with no quantity that also bills time outside the period is not confirmed as over-billed.
  - The Stripe App now also asks for Read on Subscriptions (`subscription_read`), so the hosted scan and the Dashboard page
    recognise a free trial. Without it, usage in a trial was reported as potentially not billed.
  - **Nothing read from Orb, OpenMeter, Polar, Chargebee or 3scale is confirmed**, because their readers have not run
    against a real account. Nor is anything under volume pricing, or in a run split by a property or at a price change. The
    finding, its amount and its evidence are the same, and it is potential. With `failOn: confirmed`, a run that can
    confirm nothing says so in a warning.
  - A customer's confirmed amounts together are never more than the plan charges for their records less what they were
    invoiced. Two faults on one bill could each be confirmed in full: 20.00 not charged for 200 units, for a customer
    who used 150.
  - An invoice that counts in a unit of its own (a price per 10 units, say) is recognised: a right bill read as a confirmed
    wrong price. An invoice for the quantity in your records no longer shows what unit the provider's count beside it is in.
  - A base fee in the plan that no invoice read for the period charges is named under "Not checked".
  - `--corrections` still writes events to send again or to cancel when the count is proven wrong and only the amount is
    not (before the invoice exists, for one); their headings give what is confirmed and what is potential as two amounts. Charges and credits are written only for confirmed findings. The hub shows
    the same next step (migration `051_count_shown.sql`).
- **Over-billing leads the report, and is classed more strictly than usage not billed.** A count above your records
  is an over-charge only if your records are complete, which the inputs cannot show. So a customer the provider
  counted or invoiced above your records is now `not_in_ledger`, **potential**, with both numbers and what it rests on
  (it was "unexplained", to investigate, and did not fail a default run). It is **confirmed** only when your own data
  proves it: an event marked not billable that was sent and counted, a quantity above the one recorded, a price above
  the plan, or one identifier counted more often than your records hold it where the provider's count is above your
  records by those units. **This changes exit codes:** a run with such a customer now exits 1 by default; use
  `--fail-on confirmed` to keep the old behaviour.
- **The provider's count tests the send log both ways.** A repeat the send log reads as counted is confirmed when the
  provider's count shows the excess, and withdrawn with a warning when it shows none (it was reported as a duplicate
  and, beside it, as a confirmed shortfall of the same size). The count must show it on its own: a repeat and a
  shortfall the send log alone predicts for the same customer (an event it lacks, a send it reads as dropped) no
  longer confirm each other under a count that equals your records. Each stays potential, and says what it rests on.
- **One ratio for most customers is one finding to investigate.** When at least three customers, and four in five of
  those compared, are billed at one ratio of their records (within 0.1%), the two sides count different things (a
  unit, a multiplier, a filter): their differences are reported under one cause with no amount claimed, instead of a
  finding per customer.
- **Report wording.** The totals read `Over-billed: … confirmed, and … potential (not confirmed, not added in).` and
  `Not billed: …`, over-billing first, in place of `Revenue at risk`. `How to recover it` is `What to do`, and
  `Confirm first (potential)` is `Not confirmed: check first`. An unproven over-charge says "check it before
  crediting anyone", not "confirm it with the provider first". The JSON report's fields are unchanged.
- **Advice names a negative quantity where it applies.** For usage counted in error while the invoice is still open,
  on a meter that adds events up at a provider whose meter accepts a negative quantity, the advice says to send the
  same quantity with the sign reversed, and that Stripe bills a period below zero as zero.
- **The scenario page is "Billing error scenarios"**, grouped by direction with over-billing first (same address).
- **`kirbege --help` and the docs lead with four things, not three.** `migrate` has a group of its own, "Switch
  billing providers", beside finding unbilled usage and testing before you ship. `migrate compare` reads both
  providers and a customer map and needs no usage export, no plans and no config file, so it is the shortest way to
  a first answer for a team that is switching. The command is unchanged.
- **The first `assure` run starts from totals.** The docs, the quick starts and `kirbege init` now lead with
  `ledger export --totals`: one line per customer, summed in your database, with the rows left where they are. An
  export of rows comes second, for findings that name events. `init` writes a commented `ledgerColumns` line and
  says how to make the export when there is none. Nothing changes in what either export does.
- **A daily run needs nothing deployed.** The scheduling guide's jobs no longer upload to a hub: they run
  `assure --period closing`, so the job fails and your CI emails you on a confirmed or potential finding. The hub is the
  later step, for when several people work the findings.
- **The Try it page reads your own columns.** It now applies `ledgerColumns` from the "Meter and price" box, as the
  command line does, so an export with its own column names can be tried in the browser with nothing installed or
  uploaded. It still prices with one plan.
- **Which providers are checked is said first.** The README and the guides name Stripe, Metronome and Lago as the
  providers whose readers are checked against a real account or sandbox, and say up front that the Orb, OpenMeter,
  Polar, Chargebee and 3scale readers are built from published APIs or source code and not yet run against a real
  account.
- **`assure`: a model with no plan is a finding, not an error.** With `dimension` pricing, usage under a value that
  `dimension.plans` does not list (a model added since the config was written) used to stop the run with "No plan
  for model ...". The run now goes on: each customer who used it gets a finding to investigate, category
  `unpriced_usage`, with the units recorded and what the provider counted or invoiced under that value. It is not
  priced, not compared and in no total, and the report's "not checked" list says so. A customer's evidence pack
  lists that usage on a row of its own, apart from the plan's charge. Such a finding does not fail a
  run at the default `--fail-on potential`; `--fail-on investigate` does. When no value in the period's data has a
  plan at all, the run still stops with an error: the config does not fit the data. With `priceChanges`, ledger rows
  of other periods are left out as they are without a price change (they stopped the run with "No plan for price
  from (outside)"), and a row with no timestamp is refused with the reason.
- **`assure`: every provider is read through one table.** Stripe and Metronome moved into the provider table the
  other six already used, so which meter or metric is read follows one rule: with `dimension` pricing, each value's
  own link when the plans name distinct ones, else one link grouped by the key. Two things read differently: the
  source line for one Stripe meter per value now ends ", one per <key>", as the other providers' does, and two values
  on the same Stripe meter are refused with the reason (Kirbege reads a Stripe meter as one total per customer;
  both values were compared with the meter's whole count before). With `priceChanges` on Metronome, each part is
  read from its own plan's billable metric when the plans name different ones.
- **Metronome is read through the shared read-only client.** `MetronomeClient` is now the client the other six
  providers use (`@kirbege/providers`), given Metronome's address and the six routes Metronome exposes as POST
  although they only read. The same requests are sent as before. Any other POST is refused before it is sent and
  the client has no other method; a safety test keeps the list of routes, and Metronome as the only provider that
  names any. For code that uses `@kirbege/metronome` as a library: `client.request(method, path, ...)` is gone
  (use `client.get(path, query)` and `client.postQuery(path, body, query)`), and `MetronomeSafetyError` and
  `MetronomeApiError` are gone (the client throws `ProviderSafetyError` and `ProviderApiError`).
- **The report schema is defined once, in `@kirbege/core`** (`reportSchema`), and the hub reads uploads with it; a
  Stripe scan's report is typed against it. The module says what may be added to a version 1 report without a new
  version. No change to the format.
- **`ledger sql` and `ledger export`: a Postgres name with a capital letter is quoted.** A column or table created
  with a capital letter (`startTime`, `LiteLLM_SpendLogs`: Prisma, Sequelize and TypeORM name them this way) could
  not be exported: the query left the name unquoted, Postgres read it in lower case, and found nothing. Such a name
  is now quoted, in `ledgerColumns` and in `--table`. A name written in lower case is unchanged. One thing reads
  differently: a lower-case column that a config wrote with a capital letter used to be found and is not now; the
  export says to write it in lower case. Checked on Postgres 16 with LiteLLM's spend-log table as its first
  migration creates it, with the server in another time zone and a user that can only read.
- **Hub: clearer pages, after a design review.** The hub says *issue* and *reconciliation* everywhere (it used to mix
  in "finding", "discrepancy" and "run"); alert emails follow, so subjects now read "3 new confirmed billing issues".
  Amounts carry no plus or minus sign: the direction is a word (not billed, over-billed, less, more). Billing periods
  are written by name ("January 2026"). The overview adds confirmed money not billed as a share of invoiced, what
  changed since the reconciliation before, and what was recovered. **Settings is now one page per subject**
  (Organization, Members, API access, Alerts, Review rules, Stripe scan, Data): bookmarks to `/settings#tokens` and
  the like land on the first page, and the forms' addresses are unchanged. On a phone the navigation is a menu, the
  decision on an issue sits under its recommended action, and wide tables no longer widen the page. Addresses, the
  API, CSV columns and the report format are unchanged.

- **Orb: an old event is no longer written to `resend.jsonl`.** Orb refuses events older than its grace period on
  normal ingestion, so those are now in `backfill.jsonl`.
- **One spelling for prices.** `kirbege drift --from stripe` and `kirbege import --from stripe` (with
  `--base-price`) run the same code as `stripe drift` and `stripe import`, which stay as aliases; advice and set-up
  text use the first.
- **`init` marks what you must fill in** with `# PLACEHOLDER`, and `assure` refuses a config that still has one (or
  `eventName: your_event_name`), naming each line, instead of pricing a run with a made-up price.
- **Shorter terminal report.** The provider's note about correcting a finalized invoice is printed once, not under
  every finding. With fewer than 20 events, delivery is described by counts and the slowest event ("1 of 7 events
  took longer than..."), not by a 95th percentile, in the CLI and the hub.
- 3scale is listed with the other providers in the README, the provider matrix and the hub.
- **`kirbege record` fails a run whose code sent requests that are not usage requests.** They were answered 404
  and the run passed, so a usage request sent to the wrong path went unnoticed when the app swallowed the error. Now
  `record` exits 1 when the command succeeded, listing them with the route each likely meant. `--allow-unexpected`
  restores the old behaviour; requests passed to `--forward` do not count.
- **The recorder answers as the provider does. Breaking for tests that relied on a 200.** Stripe: HTTP 400 for an
  identifier it already holds ("An event already exists with identifier …"), a timestamp over 35 days old or over 5
  minutes ahead, and an identifier over 100 characters; with `--config`, also for an event name that is none of the
  file's meters and for a missing or non-numeric value. Metronome: 400 for the whole request when one event is out of
  range. Orb: 400 listing the failing events (from its documentation). Before, all of these got a 200 and only the
  bill showed the refusal. Refused requests are still written to the file, now with the `status` they got. A retry
  after a lost response therefore gets Stripe's 400 unless it carries the same `Idempotency-Key`: treat that 400 as
  delivered. Not simulated: a payload without the customer key. See `docs/recorder-reference.md`.
- **`kirbege record` needs no `-o`:** it writes `recordings/usage.jsonl` unless told otherwise, so
  `kirbege record -- npm test` runs as written.
- `GET /__kirbege/health` and `POST /__kirbege/reset` also return the session's label.


- **`stripe` and `orb` meter profiles follow the providers' documentation more closely.** `stripe`: an identifier
  longer than 100 characters is refused (`maxIdLength: 100`). `orb`: a negative value is subtracted, not refused
  (`allowNegative: true`), and usage arriving up to 12 hours after the period ends is still on its invoice
  (`lateArrivalGraceSeconds: 43200`, Orb's documented default; it was 0). Override any of them under `meter:`. Orb's
  12-hour limit on an event's age is documented too, but the profile does not apply it yet: set `maxEventAgeDays: 0.5`
  to model it.
- **`metronome` profile: a negative value is subtracted, not refused** (`allowNegative: true`), as a Metronome sandbox
  did on 2026-12-09 with a sum metric. Before, a correction sent as a negative event was reported as rejected and its
  amount as missing from Metronome's count. Set `allowNegative: false` under `meter:` for the old behaviour.
- **`kirbege record --host` beyond this machine needs a decision.** The control endpoints (reset, clock, bill,
  expect) take no sign-in, and `--host 0.0.0.0` used to start with only a warning. It now refuses to start unless
  `--control-token` is set or `--allow-remote-control` accepts the exposure (`startRecordingServer`: `controlToken`,
  `allowRemoteControl`; otherwise it throws `RecorderExposureError`). The default, 127.0.0.1, is unchanged. On any
  interface, a control request from a web page of another origin is refused. Listening on this machine with no
  control token, a control request must also be addressed to this machine (`127.0.0.1`, `localhost`, `::1`), so a
  web page whose name is made to resolve to `127.0.0.1` (DNS rebinding) cannot read what the tests sent.
- **Hub: sessions and sign-in links have new prefixes** (`kbs_`, `kbl_`). Everyone is signed out once when a hub is
  upgraded, and sign-in links sent before the upgrade no longer work.
- **Hub: the Enterprise Edition (`apps/hub/src/ee/`, single sign-on and directory sync) is loaded only when
  `HUB_WORKOS_*` is set.** A hub without those variables runs MIT code only.
- Hub: an unhandled error is logged with its message (addresses and URLs removed) and where it was thrown, not only
  its name.
- Hub: configuration problems are all reported at start, not one per attempt.
- **Hub: a new look.** A tinted sidebar with Billing and Workspace groups, organization and account avatars, quieter
  cards, small-caps labels over figures and tables, compact controls, and issue titles held to two lines in lists (the
  issue's page shows it whole). Same pages, links, forms and print layout. "Sign out everywhere" moved off the sidebar
  to the Account page, where it already was.
- **Hub: the stylesheet loads faster.** Requested by its content hash, it is cached for a year as immutable, and it
  is served compressed (Brotli or gzip). Pages are still never compressed, so a CSRF token is never compressed beside
  text a request put on the page.

- **Minor-unit digits default to the currency's** (`@kirbege/pricing-engine`: `defaultMinorUnitDigits`). A plan
  without `minorUnitDigits` used 2 for every currency: a JPY plan was priced in hundredths of a yen while Stripe's
  amounts are whole yen, a 100× false difference on every invoice. Now 0 for JPY and Stripe's other zero-decimal
  currencies, 3 for BHD, JOD, KWD, OMR and TND, 2 otherwise (ISK and UGX too, as Stripe writes them; core's migration
  table had UGX as 0). A value set on the plan still wins. One table now serves the engine, core and Stripe drift.
- **Tier descriptions hold for fractional quantities:** `Tier 2 (over 100, up to 500)`, not `Tier 2 (101–500)`, which
  misdescribed 100.5 units. Quantities and amounts are never written in exponent notation.
- **Every report and export says what it is.** Markdown reports and the corrections summary end with a short notice:
  findings are differences between records, not a determination of what a customer owes
  (`DIAGNOSTIC_NOTICE` in `@kirbege/core`). The hub's CSV exports (findings, charges to bill, close) start with
  `#` lines giving when they were made, the organization, project, scope and that notice; add `?preamble=0` for the
  bare table. The organization's JSON export carries the notice and what each confidence level means.
- **Hub logs never carry a credential.** Error text in logs has Stripe keys and refresh tokens, webhook secrets, hub
  API tokens, session secrets and bearer tokens taken out, as emails and URLs already were. Failure messages a run
  uploads are redacted on receipt. `redact()` in `@kirbege/stripe` also covers `rt_` and `whsec_` values.

## 0.1.0

First version: the `kirbege` CLI (`run`, `record`, `assure`, `scan`, `ledger`, `stripe`), the engine and provider
adapters as `@kirbege/*` packages, the GitHub Action, the MCP server and the hub.
