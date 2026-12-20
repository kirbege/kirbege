// Prompts a reader copies into an AI coding agent, written once here and filled into the pages at build time:
//
//   <!-- ai-prompt: scan -->   one prompt's name and its Copy button, on the page whose task it is;
//   <!-- ai-prompts -->        every prompt, by group, on /guides/ai-prompts/;
//   <!-- ai-prompt-rules -->   the rules the prompts carry, as a list, on that page;
//   <!-- ai-prompt-standing --> the same rules as a section for a project's AGENTS.md or CLAUDE.md.
//
// A prompt names the task, points the agent at the page that describes it, and ends with the rules below. It does not
// repeat the page: the page is where the steps live, so a prompt cannot fall behind it. A guide does not show a
// prompt's text either, only its button: an agent sent to the guide by one prompt would otherwise read another's
// instructions there (the first test run did). The text is on the prompts page. test/ai-prompts.test.ts checks
// that every address in a prompt is a page and a section of this site, and every command and flag one the CLI has.
import type { Plugin } from 'vite';
import { esc } from './escape.js';

/** The address prompts send an agent to. Prompts are pasted elsewhere, so their links cannot be relative. */
export const SITE = 'https://kirbege.com';

export const RULES = {
  readOnly: 'Kirbege only reads billing data. Do not send any request that creates or changes anything at the billing provider, with Kirbege or with any other tool.',
  keys: 'Keys stay in environment variables that I set myself. Never ask me to paste a key here, and never print one or write one to a file.',
  docs: 'Follow the pages above and "npx kirbege <command> --help". Do not guess a flag, a setting or a file layout. If the docs do not answer a question, stop and ask me.',
  labels: 'Keep the report\'s own labels: confirmed, potential, to investigate. Never present a potential finding as a confirmed loss.',
  show: 'Show me each file before you write it, and each command that reads my database or my billing provider before you run it for the first time. A command this prompt gives word for word is one I have seen already.',
  local: 'Work against Kirbege\'s local recorder only. No live key is needed, and nothing may be sent to the real billing provider.',
  setup: 'Point the billing SDK at the recorder in test setup only, never in a path production runs.',
  honest: 'Do not weaken or delete an existing test to make a new one pass. Show me the failing result before you change application code.',
  diff: 'Do not commit, push or deploy. Show me the diff and how to try it locally.',
} as const;
export type Rule = keyof typeof RULES;

const DATA: Rule[] = ['readOnly', 'keys', 'docs', 'labels', 'show'];
const TESTS: Rule[] = ['local', 'setup', 'docs', 'honest', 'diff'];

export interface AiPrompt {
  /** In the marker, the element IDs and the address on the prompts page. */
  id: string;
  title: string;
  /** One sentence shown above the folded prompt: what the reader gets. */
  about: string;
  group: 'first' | 'setup' | 'run' | 'findings' | 'tests' | 'switch';
  /** The task and its steps. The rules are added after it. */
  task: string;
  rules: Rule[];
}

export const GROUPS: { id: AiPrompt['group']; title: string }[] = [
  { id: 'first', title: 'A first run' },
  { id: 'setup', title: 'Set up' },
  { id: 'run', title: 'Run it' },
  { id: 'findings', title: 'Read the findings' },
  { id: 'tests', title: 'Test before release' },
  { id: 'switch', title: 'Switch providers' },
];

/** Which period: the reader's to name. Said once, in each prompt that reconciles one, so that no step assumes last month. */
const PERIOD = 'The period is last month, unless I name another: set it as assure.period in kirbege.yml (2026-03 for a named month), so that every command reads the same one.';
/** The export step the quick starts share. */
const EXPORT = 'Export that period\'s usage read-only; for a database, leave the connection string in its environment variable (--database-url-env). Run "npx kirbege ledger check" and fix what it reports before going on. A customer with no billing customer is a finding to keep, not a fault in the export.';
/** The customer map, before the first command that reads it: a prompt that named the file and not its export left the agent to find the order. */
const MAP = `If my customer IDs are not the provider's own, write the customer map first, as ${SITE}/guides/map-customer-ids/ shows: a read-only export to customers.csv.`;
const SUMMARY = 'Summarise report.json for me: the totals for not billed and for over-billed, confirmed apart from potential; then each finding with its customer, its amount, whether it is confirmed, potential or to investigate and the report\'s own recovery step. List what the report says was not checked.';

export const AI_PROMPTS: AiPrompt[] = [
  {
    id: 'sample', group: 'first', rules: ['docs', 'labels'],
    title: 'Run the sample and explain it',
    about: 'The worked over-billing example, run and explained, before anything of yours is connected.',
    task: `Show me Kirbege on its sample data before I connect anything of mine.

1. Read ${SITE}/guides/find-over-billing/#example
2. In a scratch folder outside this project, run:
     git clone https://github.com/Kirbege/kirbege && cd kirbege/examples/over-billing
     npx kirbege assure
   Exit code 1 means the run completed and found something.
3. Explain the result: each finding, why it is confirmed or potential, and which of the example's input files it rests on.
4. List what I would need from my own systems to run the same check on my billing: the usage export, the prices, and a read-only key or the provider's files.`,
  },
  {
    id: 'scan', group: 'first', rules: DATA,
    title: 'Scan my Stripe account',
    about: 'The five-minute scan with a restricted key, and a summary of what it found.',
    task: `Run Kirbege's read-only scan of my Stripe account and tell me what it found.

1. Read ${SITE}/guides/quick-start-stripe/#scan (the section "Before you start: a five-minute scan").
2. Check that STRIPE_SECRET_KEY is set by printing only its first 8 characters. It must be a restricted key (rk_live_ or rk_test_). If it is missing, or it is a full secret key (sk_live_), stop and tell me which read permissions the restricted key needs (the page lists them under "What you need", and says which are optional).
3. Run:
     npx kirbege scan --allow-live-read --json > kirbege-scan.json
   Exit code 1 means the scan found a confirmed gap. That is a result, not a failure.
4. Summarise kirbege-scan.json: how many invoices and metered lines were compared, then each finding with its customer, its invoice, what the meter counted, what was billed, the amount and whether it is confirmed, potential or to investigate.
5. Tell me what the scan cannot see, and what the rest of the quick start checks that the scan does not.`,
  },
  {
    id: 'stripe', group: 'first', rules: DATA,
    title: 'Reconcile a month against Stripe',
    about: 'The whole quick start: the config, your price, your usage export and the first report.',
    task: `Set up Kirbege in this project and reconcile one billing period's usage against Stripe. ${PERIOD}

1. Read ${SITE}/guides/quick-start-stripe/ and follow its steps in order. Read ${SITE}/guides/export-your-usage/ and ${SITE}/guides/map-customer-ids/ when you reach them.
2. Before you write anything, find where this project records usage (the table or file with one row per usage event) and how it names customers. Tell me what you found, and ask me for what you cannot find: the Stripe price IDs and, when there are several plans, the plan each customer is on.
3. ${MAP} Then create kirbege.yml with "npx kirbege init", passing the answers as flags.
4. Kirbege reads a live Stripe account only with my consent. If my key is a live one (rk_live_), ask me before you pass --allow-live-read to a command, and before you set assure.allowLiveRead in kirbege.yml. A test key needs neither.
5. Bring my price in with "npx kirbege import --from stripe", and compare it with "npx kirbege drift --from stripe". Then edit the file for what init has no flag for: my export's column names (ledgerColumns), the rows I do not bill (ledgerColumns.billable), and the period.
6. ${EXPORT}
7. Run:
     npx kirbege assure -o report.json
   Exit code 1 means it completed with open findings.
8. ${SUMMARY}`,
  },
  {
    id: 'metronome', group: 'first', rules: DATA,
    title: 'Reconcile a month against Metronome',
    about: 'The Metronome quick start, from the config to the first report.',
    task: `Set up Kirbege in this project and reconcile one billing period's usage against Metronome. ${PERIOD}

1. Read ${SITE}/guides/quick-start-metronome/ and follow its steps in order. Read ${SITE}/guides/export-your-usage/ and ${SITE}/guides/map-customer-ids/ when you reach them.
2. Before you write anything, find where this project records usage and what it sends to Metronome: the customer ID and the properties. Tell me what you found, and ask me for what you cannot find: the billable metric, the product and the price.
3. ${MAP} Then create kirbege.yml with "npx kirbege init --provider metronome", passing the other answers as flags. Then edit the file: describe the meter and the price as the guide's step 2 says, and set my export's column names (ledgerColumns), the rows I do not bill (ledgerColumns.billable), and the period.
4. ${EXPORT}
5. Check that METRONOME_API_TOKEN is set, without printing it. Kirbege treats every Metronome token as live and reads only with my consent: ask me before you set assure.allowLiveRead in kirbege.yml.
6. Run:
     npx kirbege assure -o report.json
   Exit code 1 means it completed with open findings.
7. ${SUMMARY}`,
  },
  {
    id: 'other', group: 'first', rules: DATA,
    title: 'Reconcile against Lago, Orb, OpenMeter, Polar or Chargebee',
    about: 'Link the plan, set the key and run, for the five other providers Kirbege reads.',
    task: `Set up Kirbege against my billing provider (Lago, Orb, OpenMeter, Polar or Chargebee) and reconcile one billing period. ${PERIOD}

1. Read ${SITE}/guides/other-providers/ and my provider's entry on ${SITE}/providers/ . Tell me whether its reader is checked against a real account or experimental, and what that means for the findings.
2. Create the config with "npx kirbege init --provider lago" (or my provider's name), then link the plan to where the provider counts its usage, as the guide's step 1 shows. Ask me for the price and the provider's IDs if they are not in this project.
3. Tell me which environment variables the guide names for my provider, and check that they are set without printing them. Reading production data needs allowLiveRead in the config: ask me before you add it.
4. Export that period's usage read-only (${SITE}/guides/export-your-usage/). Run "npx kirbege ledger check", then:
     npx kirbege assure -o report.json
5. ${SUMMARY}`,
  },
  {
    id: 'files', group: 'first', rules: ['readOnly', 'docs', 'labels', 'show'],
    title: 'Reconcile from files, without a key',
    about: 'Your usage export against what the provider counted and invoiced, from files alone.',
    task: `Reconcile one billing period from files: my usage export, and what the billing provider counted and invoiced. No provider key is used. ${PERIOD}

1. Read ${SITE}/guides/quick-start-files/ and follow its steps in order. It has a whole kirbege.yml; ${SITE}/docs/reconcile/#files gives every field of the provider's two files.
2. Look at the files in this folder and tell me which is which. If the provider's side is what Stripe's own API returned, write the two files from it with the script the page gives (${SITE}/stripe-to-files.mjs): download it, run it once with no price ID to list the prices on the invoices, and show me the command with the metered price before you run it. Leave creditNotesMinor out unless I tell you that refunds and balance credit were checked.
3. Write kirbege.yml: my prices (ask me for the price list if it is not here), my export's column names, and a customers file if my IDs differ from the provider's: an accounts file I already have may be one as it is.
4. Run "npx kirbege ledger check", then:
     npx kirbege assure -o report.json
   Exit code 1 means it completed with open findings.
5. ${SUMMARY}`,
  },
  {
    id: 'export', group: 'setup', rules: ['keys', 'docs', 'show'],
    title: 'Write my usage export',
    about: 'Finds your usage table, writes a read-only export of one month, and checks it.',
    task: `Write a read-only export of one billing period's usage for Kirbege: last month, unless I name another.

1. Read ${SITE}/guides/export-your-usage/
2. Find the table that holds one row per usage event in this project (the schema, migrations or models). Tell me the table, which columns hold the customer, the quantity, the time and the event's ID, and which rows are not billed (internal, test, failed). Wait for me to agree before going on.
3. Write the query with "npx kirbege ledger sql", or let Kirbege run it with "npx kirbege ledger export" and the connection string in an environment variable (--database-url-env). Use a read-only database user, and run nothing that writes to the database.
4. Where my columns have other names, set ledgerColumns in kirbege.yml. Do not rename them in the database.
5. Run:
     npx kirbege ledger check usage.csv --period <the period>
   and fix what it reports.`,
  },
  {
    id: 'customers', group: 'setup', rules: ['readOnly', 'keys', 'docs', 'show'],
    title: 'Map my customer IDs',
    about: 'Picks the way that fits your project to connect your customer IDs to the provider’s, and sets it up.',
    task: `Connect my customer IDs to the billing provider's, so Kirbege reports findings under my IDs.

1. Read ${SITE}/guides/map-customer-ids/ . Tell me which of its ways fits this project, and why: look at how the usage export names customers and at where the provider's customer ID is stored.
2. For a mapping file, write a read-only query that exports my ID, the provider's ID and the name, with the header the guide gives, to customers.csv. Keep the customers that have no provider ID in it: step 4 lists them. For Stripe metadata, tell me which metadata key holds my ID and which read permission the restricted key needs.
3. Set assure.customers in kirbege.yml, then check the map:
     npx kirbege ledger check --customer-map customers.csv
4. List the customers with usage and no billing customer. Do not drop them: the guide says what they mean.`,
  },
  {
    id: 'plans', group: 'setup', rules: ['docs', 'show'],
    title: 'Write my price list as plans',
    about: 'Turns your price list into plans in kirbege.yml, and proves each one with worked amounts.',
    task: `Write my price list as plans in kirbege.yml, and prove each plan with worked amounts.

1. Read ${SITE}/guides/config-reference/#plans and ${SITE}/docs/rules/#pricing
2. Ask me for the price list if it is not in this folder. For each plan write the currency, the monthly fee, the allowance and the usage price.
3. Where a plan has an allowance and tiers, follow ${SITE}/guides/config-reference/#allowance-tiers : a tier's upTo counts the units left after the allowance, not the month's total.
4. For each plan, price three usage amounts: one inside the allowance, one in the first tier, one above the last bound.
     npx kirbege simulate kirbege.yml -p <plan> -u <units>
   Beside each, work out the charge from my price list by hand. Show me the table, and stop on any difference.
5. If customers are on different plans, write the customer,plan file the page describes under assure, and set assure.plan for customers the file does not list.`,
  },
  {
    id: 'tokens', group: 'setup', rules: DATA,
    title: 'Reconcile AI tokens priced per model',
    about: 'Maps your gateway’s request log to plans per model and runs the first comparison.',
    task: `Set Kirbege up to reconcile the AI tokens I bill, priced per model. ${PERIOD}

1. Read ${SITE}/guides/ai-token-billing/
2. Find where this project records each model request: a gateway's table such as LiteLLM's spend log, a Langfuse export, or a table of our own. Tell me which columns hold the customer, the model, the token counts and the time, and ask me which token counts I bill (the guide's section "Which tokens are in the number").
3. Map the columns with ledgerColumns and give each model its plan with dimension, as the guide shows. List every model in the data that has no plan and ask me for its price. Do not invent a price.
4. Export that period's usage read-only. Run "npx kirbege ledger check", then:
     npx kirbege assure -o report.json
5. ${SUMMARY}`,
  },
  {
    id: 'schedule', group: 'run', rules: ['readOnly', 'keys', 'docs', 'diff'],
    title: 'Add a daily run to CI',
    about: 'Writes the scheduled job for your CI, and names the secrets it needs.',
    task: `Add a daily Kirbege run to this project's CI.

1. Read ${SITE}/guides/run-it-every-day/
2. Tell me which CI this repository uses, and whether the repository is private: the guide asks for a private one. Write the job from the guide's example for that CI. It exports the usage read-only, then runs:
     npx --yes kirbege assure --period closing
3. Name the secrets the job needs and where I add them. Put no key, token or connection string in the workflow file or in kirbege.yml.
4. Tell me what each exit code means for the job (the guide's last section), which failOn level the config has, and who hears of it when the job fails.
5. Do not change CI settings or secrets yourself.`,
  },
  {
    id: 'closing', group: 'run', rules: DATA,
    title: 'Check this period before its invoice closes',
    about: 'Runs the period whose invoice closes next, and says what can still be fixed the normal way.',
    task: `Check the billing period whose invoice closes next, while a problem can still be fixed the normal way.

1. Read ${SITE}/docs/invoice-close/ and ${SITE}/guides/find-over-billing/
2. With kirbege.yml already set up here, export that period's usage so far, then run:
     npx kirbege assure --period closing -o report.json
3. Tell me how long is left before the invoice closes, as the report says it, and which findings can still be fixed before then.
4. For over-billing, say what it rests on. Read from a provider it is potential at most: list what must be looked at first (credit notes, refunds, balance credit).
5. Tell me the report's own recovery step for each finding. Send, cancel, credit and bill nothing: what a customer owes is my decision.`,
  },
  {
    id: 'send-log', group: 'run', rules: ['keys', 'docs', 'diff'],
    title: 'Add the send log to my app',
    about: 'Wraps your billing client so every usage request is logged, and findings can name the event.',
    task: `Add Kirbege's send log to the code that reports usage to my billing provider, so that findings can name the event.

1. Read ${SITE}/guides/production-send-log/
2. Find where this project creates its Stripe or Metronome client and sends usage. Show me the place, and the change the guide gives for my language, before you make it.
3. The log holds the identifier, customer, quantity, time and outcome of each usage request. Choose a path that is not served to anyone and not committed, and tell me how long the logs are kept.
4. Set assure.recording in kirbege.yml to the log's path. Then check that my export's IDs are the identifiers that were sent:
     npx kirbege ledger check --recording <the log>`,
  },
  {
    id: 'report', group: 'findings', rules: ['readOnly', 'docs', 'labels'],
    title: 'Explain my report',
    about: 'Reads report.json and tells you what was found, how sure it is, and what to do first.',
    task: `Explain this Kirbege report to me and help me decide what to look at first.

1. Read ${SITE}/docs/report/ and ${SITE}/guides/how-discrepancies-work/
2. The report is report.json in this folder, written by "npx kirbege assure -o report.json". List its findings with:
     npx kirbege explain
   and open the largest with "npx kirbege explain <id>".
3. Give me the totals for not billed and for over-billed, confirmed apart from potential. Then the findings grouped by cause, largest first, each with what it rests on and the report's own recovery step.
4. Tell me what the report says it did not check, and which input would let it check that.
5. Say which findings have a deadline, because their invoice has not closed yet: ${SITE}/docs/invoice-close/
6. Send, cancel, credit and bill nothing: what a customer owes is my decision.`,
  },
  {
    id: 'troubleshoot', group: 'findings', rules: ['readOnly', 'keys', 'docs'],
    title: 'Fix a message Kirbege stopped with',
    about: 'Looks the message up, finds the cause in your config or export, and runs the command again.',
    task: `Kirbege stopped with the message below. Find the cause and fix it.

[paste the command you ran and the message it printed]

1. Find the message on ${SITE}/guides/troubleshooting/ and tell me what the page says to do.
2. Run "npx kirbege ledger check": most problems show there first, with the row.
3. Fix the config or the export query. Do not delete or edit rows of my usage export to make a check pass: if rows are wrong at the source, tell me which and why.
4. Run the command again and show me the result. Exit code 1 from assure or scan is a result; exit code 2 means it could not run.
5. If the page does not list the message, say so, and write what I should send to support@kirbege.com, with keys and customer data taken out.`,
  },
  {
    id: 'rejected', group: 'findings', rules: DATA,
    title: 'Find usage Stripe refused',
    about: 'Matches Stripe’s meter error reports to what your app sent, and prices each refused event.',
    task: `Find the usage events Stripe refused after it accepted them, and what they were worth.

1. Read ${SITE}/guides/stripe-rejected-events/
2. Matching a refusal to my records needs the send log (${SITE}/guides/production-send-log/). Tell me whether this project writes one. If it does not, stop and tell me what adding it involves.
3. Let Kirbege read Stripe's meter error reports with my restricted key, GET only: set assure.stripeMeterErrors to stripe, or pass --stripe-meter-errors stripe. Tell me first what the guide says the key must be able to read.
4. Run "npx kirbege assure" with the send log as its recording, and -o report.json.
5. Summarise the refused events by Stripe's reason, with the guide's meaning for each code: how many there were, how many were matched to an event we sent, the amount and whether it is confirmed, potential or to investigate.`,
  },
  {
    id: 'tests', group: 'tests', rules: TESTS,
    title: 'Add billing tests to my test suite',
    about: 'Runs your own tests against a local stand-in for the provider and asserts what each customer would be billed.',
    task: `Add billing tests to this project: run its own tests against Kirbege's local stand-in for the billing provider, and assert what each customer would be billed.

1. Read ${SITE}/guides/test-your-integration/ and ${SITE}/docs/testing/
2. Find the code that sends usage to the billing provider and the tests that exercise it. Tell me what you found, and which test runner the project uses.
3. In test setup, point the billing SDK at KIRBEGE_RECORDER_URL as the guide's table shows for my language. If there is no config yet, start from "npx kirbege init --tests". Then run the suite under the recorder:
     npx kirbege record --config kirbege.yml -- <my test command>
4. Write one test for each failure the guide lists under "The failures worth a test each" that can happen here. Start with a retry after a lost response: it must be billed once.
5. Add the pull-request job from the guide's step 4 for this repository's CI.
6. Tell me what a passing test proves and what it does not (the guide's section on limits).`,
  },
  {
    id: 'duplicates', group: 'tests', rules: TESTS,
    title: 'Check whether a retry can bill twice',
    about: 'Finds the identifier your retries carry, proves the result with a lost response, and fixes it.',
    task: `Check whether a retried request can be billed twice in this project, and fix it if it can.

1. Read ${SITE}/guides/duplicate-usage-events/
2. Find where usage is sent to the billing provider. Tell me which identifier each event carries, where it is made, and whether a retry sends the same one. Show me the code.
3. Prove it before changing anything. Run the usage tests under the recorder with a lost response:
     npx kirbege record --lose-responses 2 -- <my test command>
   and show me what the customer would be billed.
4. If a retry can bill twice, propose the fix from the guide's section "The fix". Make it after I agree, and run the test again.
5. Go through the guide's checklist and tell me which items this project meets.`,
  },
  {
    id: 'drill', group: 'tests', rules: TESTS,
    title: 'Drill my usage reporting',
    about: 'Runs your reporting job through the failures around the end of a billing period.',
    task: `Run Kirbege's drill on this project's usage reporting: outages, lost answers and a job that is down around the end of a billing period.

1. Read ${SITE}/guides/drill-your-usage-reporting/ : the example first, then the section "Your command".
2. Find the job that reports usage to the billing provider, and how it is scheduled. Tell me what you found.
3. Write the command that section describes: it sends usage to the recorder at KIRBEGE_RECORDER_URL, plays the days around the period's end the same way every time, and keeps the recorder's clock in step with its own. Put it in a script and show it to me.
4. Set lateArrivalGraceSeconds in kirbege.yml to what my billing account uses. Ask me for the value; do not assume the default.
5. Run:
     npx kirbege drill -c kirbege.yml --period-start <start> --period-end <end> -- <the command>
   Exit code 1 means a scenario differs.
6. For each scenario that differs, tell me what was lost or sent twice, the "check:" lines that explain it, and what would have to change in the job. Then tell me what the drill does not show (the guide's last section).`,
  },
  {
    id: 'migrate', group: 'switch', rules: DATA,
    title: 'Compare two providers before I switch',
    about: 'Pairs your customers on both providers and compares one period’s invoices, customer by customer.',
    task: `Compare one billing period on the provider I use now and on the one I am moving to, customer by customer.

1. Read ${SITE}/guides/switch-billing-providers/
2. Ask me which two providers, and which period both of them billed. Check that both read-only keys are set, without printing them.
3. Pair the customers:
     npx kirbege customers --from <old> --to <new> --include-unpaired -o migration-map.csv
   Show me the customers it could not pair. Pair none of them by guessing.
4. Compare the period:
     npx kirbege migrate compare --from <old> --to <new> --map migration-map.csv --period <YYYY-MM> -f markdown -o parity.md --save-invoices parity-inputs
5. Summarise parity.md: the customers that match, the ones that differ and by how much, and what the guide says each kind of difference means.
6. Reading live data needs --allow-live-read: ask me before you add it.`,
  },
  {
    id: 'costs', group: 'run', rules: ['keys', 'docs', 'show'],
    title: 'Estimate what my AI usage cost',
    about: 'Prices the token counts you recorded with a price book you keep, by customer and model.',
    task: `Estimate what my AI usage cost at the model provider, by customer and by model, for last month unless I name another period.

1. Read ${SITE}/guides/estimate-ai-usage-cost/ and run its example first.
2. Find where this project records token counts for each request, and which counts they are: input, output, cached. Tell me what you found.
3. Write the costs section of kirbege.yml and the price book the guide describes. Take each price from the model provider's published price list and give me its source and date. A model in the data with no price stays unpriced: list it, do not invent one.
4. Run:
     npx kirbege costs --period <the period> -o costs.json --markdown costs.md
5. Summarise the cost by customer and by model, and list the unpriced models. Say plainly that this is an estimate from my own token counts, not the provider's bill.`,
  },
];

/** For a project's own instructions file, so an agent keeps the rules in every session and not only after a paste. */
export const STANDING_RULES = `## Kirbege (billing reconciliation)

- Docs: ${SITE}/docs/ and ${SITE}/guides/ . Every page is listed in ${SITE}/llms.txt . Read the page for a task before running its commands, and use "npx kirbege <command> --help" for flags.
- Kirbege only reads billing data. Never send a request that creates or changes anything at the billing provider, with Kirbege or with any other tool.
- A person sets keys in the environment. Never print a key, write one to a file, or ask for one in chat.
- Exit code 1 from "kirbege assure" or "kirbege scan" is a result: it ran and has findings. Exit code 2 means it could not run.
- Findings are confirmed, potential or to investigate. Never report a potential finding as a confirmed loss, and never decide what a customer owes.
`;

export const promptById = (id: string): AiPrompt | undefined => AI_PROMPTS.find((p) => p.id === id);

/** What the Copy button copies: the task, then its rules. */
export function promptText(p: AiPrompt): string {
  return `${p.task}\n\nRules for this task:\n${p.rules.map((r) => `- ${RULES[r]}`).join('\n')}\n`;
}

export const LIBRARY = '/guides/ai-prompts/';
export const marker = (id: string) => `<!-- ai-prompt: ${id} -->`;
export const MARKER = /<!-- ai-prompt: ([a-z-]+) -->/g;
export const LIBRARY_MARKER = '<!-- ai-prompts -->';
export const RULES_MARKER = '<!-- ai-prompt-rules -->';
export const STANDING_MARKER = '<!-- ai-prompt-standing -->';

/**
 * One prompt: its name, a Copy button and a line on what it does. On the prompts page the text is shown, and the
 * button copies that element (data-copy). On a guide the text is not part of what the page says: the button carries
 * it (data-copy-text), and a link leads to where it can be read (site.ts copies either).
 */
export function renderPrompt(p: AiPrompt, where: 'page' | 'library' = 'page'): string {
  const id = `ai-prompt-${p.id}`;
  const at = `${LIBRARY}#${p.id}`;
  const head = (button: string) => `<aside class="ai-prompt" aria-labelledby="${id}-title">`
    + `<div class="ai-prompt-head"><p class="ai-prompt-title" id="${id}-title"><span class="ai-prompt-kind">AI prompt</span> ${esc(p.title)}</p>`
    + `<button type="button" class="btn btn-small" ${button}>Copy prompt</button></div>`;
  // On the prompts page the heading above the block is its name (renderLibrary), so the block does not repeat it.
  if (where === 'library') {
    return `<aside class="ai-prompt" aria-labelledby="${p.id}"><div class="ai-prompt-head"><p class="ai-prompt-about">${esc(p.about)}</p>`
      + `<button type="button" class="btn btn-small" data-copy="${id}">Copy prompt</button></div>`
      + `<pre class="ai-prompt-text" id="${id}" tabindex="0">${esc(promptText(p))}</pre></aside>`;
  }
  return `${head(`data-copy-text="${esc(promptText(p))}" data-copy-from="${at}"`)}`
    + `<p class="ai-prompt-about">${esc(p.about)} For a coding agent with a terminal in your project, such as Claude Code, Cursor or Codex. <a href="${at}">Read the prompt</a> before you paste it.</p></aside>`;
}

/** Every prompt, by group: a section a group, a heading a prompt, so each has an address. */
export function renderLibrary(): string {
  return GROUPS.map((g) => `<h2 id="${g.id}">${esc(g.title)}</h2>\n${AI_PROMPTS.filter((p) => p.group === g.id).map((p) => `<h3 id="${p.id}">${esc(p.title)}</h3>\n${renderPrompt(p, 'library')}`).join('\n')}`).join('\n');
}

export const renderStanding = (): string => '<aside class="ai-prompt" aria-labelledby="ai-standing-title">'
  + '<div class="ai-prompt-head"><p class="ai-prompt-title" id="ai-standing-title">For AGENTS.md or CLAUDE.md</p>'
  + '<button type="button" class="btn btn-small" data-copy="ai-standing">Copy rules</button></div>'
  + `<pre class="ai-prompt-text" id="ai-standing" tabindex="0">${esc(STANDING_RULES)}</pre></aside>`;

export const renderRules = (): string => `<ul>${(Object.keys(RULES) as Rule[]).map((r) => `<li>${esc(RULES[r])}</li>`).join('')}</ul>`;

export function fillAiPrompts(html: string): string {
  return html
    .replace(MARKER, (whole, id: string) => {
      const p = promptById(id);
      if (!p) throw new Error(`${whole}: no prompt has that name (src/ai-prompts.ts)`);
      return renderPrompt(p);
    })
    .replace(LIBRARY_MARKER, renderLibrary)
    .replace(RULES_MARKER, renderRules)
    .replace(STANDING_MARKER, renderStanding);
}

export function aiPromptsPlugin(): Plugin {
  return {
    name: 'kirbege-ai-prompts',
    transformIndexHtml(html) {
      return fillAiPrompts(html);
    },
  };
}
