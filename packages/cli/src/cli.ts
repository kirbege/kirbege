import { runChild } from './child.js';
import { existsSync, writeFileSync } from 'node:fs';
import { Command, CommanderError, Option } from 'commander';
import { calculateInvoice, PricingError } from '@kirbege/pricing-engine';
import { compareBaseline, ConfigError, readerTried, removedProvider, createBaseline, formatBaselineText, formatInvoice, formatJson, formatJunit, formatMarkdown, formatText, loadBaseline, loadTestFile, resolvePeriod, resolvePlan, runTestFile, serializeBaseline, STARTER_TEMPLATE, METER_PROFILE_NAMES, PROVIDER_IDS, formatProviderMatrix, type ProviderId, type Baseline, type BaselineComparison } from '@kirbege/core';
import { FAULT_PRESET_NAMES, isLoopbackHost, RecorderExposureError, startRecordingServer, type FaultPreset, type Outage } from '@kirbege/recorder';
import { runAssure, type AssureCliOptions } from './assure.js';
import { assureCommanderOptions } from './assure-options.js';
import { PROVIDERS, isGenericProvider } from './providers.js';
import { HubUploadError, } from './hub-client.js';
import { LedgerExportError } from './ledger-export.js';
import { registerPricingCommands } from './pricing-commands.js';
import { registerLedgerCommands } from './ledger-commands.js';
import { registerScanCommands, registerStripeCommands } from './stripe-commands.js';
import { registerExplainCommand } from './explain-command.js';
import { registerCheckCommand } from './check-command.js';
import { registerDrillCommand } from './drill-command.js';
import { registerCustomersCommand } from './customers-command.js';
import { registerMigrateCommand } from './migrate-command.js';
import { registerCostsCommand } from './costs-command.js';
import { defaultIo, EXIT, VERSION, type Io, } from './io.js';

export { EXIT, VERSION, type Io } from './io.js';
export { HubUploadError, redactSecrets, type HubFetch } from './hub-client.js';
import { ProviderApiError, ProviderSafetyError } from '@kirbege/providers';
import { MetronomeReconcileError } from '@kirbege/metronome';
import { WebhookTargetError, StripeReconcileError, StripeImportError, StripeApiError, StripeSafetyError } from '@kirbege/stripe';



/** Runs the CLI and resolves to an exit code. Never calls process.exit, so it is testable. */
export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  let code: number = EXIT.ok;
  // One config file: kirbege.yml, or the older billing-tests.yml when that is what this folder has.
  const defaultConfig = existsSync('kirbege.yml') || !existsSync('billing-tests.yml') ? 'kirbege.yml' : 'billing-tests.yml';
  const program = new Command()
    .name('kirbege')
    .description('Compare the usage you recorded with what your billing provider counted and invoiced: customers billed for too much, and usage never billed. Check a switch of billing providers, and test your usage reporting before you ship. On Stripe, start with `kirbege scan` (no setup); with your own usage export, `kirbege init`; before a switch, `kirbege migrate compare`.')
    .version(VERSION)
    .exitOverride()
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr });

  program
    .command('run')
    .helpGroup('Test your integration:')
    .description('Run billing scenarios and report expected vs actual results')
    .argument('[file]', 'scenario file (YAML or JSON)', defaultConfig)
    .addOption(new Option('-f, --format <format>', 'report format for --output (or stdout if no --output)').choices(['text', 'json', 'junit', 'markdown']).default('text'))
    .option('-o, --output <path>', 'write the report to a file; a text summary still goes to stdout')
    .option('--only <names...>', 'run only scenarios with these names')
    .option('-v, --verbose', 'show invoice breakdowns for passing scenarios too')
    .option('--no-color', 'disable colored output')
    .option('-b, --baseline <file>', 'compare totals and usage against a saved baseline; changes fail the run')
    .option('-u, --update-baseline', 'write current results to --baseline (accepts changes)')
    .option('-t, --tolerance <percent>', 'allowed change vs baseline before failing, in percent', '0')
    .action((file: string, opts: RunOptions) => {
      code = runCommand(file, opts, io);
    });

  program
    .command('simulate')
    .helpGroup('Test your integration:')
    .description('Price a usage quantity with a plan from a scenario file')
    .argument('[file]', 'scenario file containing plans', defaultConfig)
    .requiredOption('-p, --plan <name>', 'plan name')
    .requiredOption('-u, --usage <quantity>', 'aggregated usage for the period')
    .option('-c, --credits <amount>', 'credit balance to apply')
    .option('--json', 'print the invoice as JSON')
    .action((file: string, opts: { plan: string; usage: string; credits?: string; json?: boolean }) => {
      const plan = resolvePlan(loadTestFile(file), opts.plan);
      const invoice = calculateInvoice(plan, opts.credits ? { usage: opts.usage, credits: opts.credits } : { usage: opts.usage });
      io.stdout(opts.json ? `${JSON.stringify(invoice, null, 2)}\n` : `Plan ${opts.plan}\n${formatInvoice(invoice)}\n`);
    });

  program
    .command('init')
    .helpGroup('Start here:')
    .description('Set up kirbege.yml for revenue assurance, asking a few questions (or give a file name, or --tests, for starter test scenarios)')
    .argument('[file]', 'write starter test scenarios to this file instead')
    .option('--tests', 'write starter test scenarios (billing-tests.yml)')
    .option('--provider <name>', PROVIDER_IDS.join(', '))
    .option('--ledger <file>', 'your usage export')
    .option('--unit <name>', 'what you meter: tokens, API requests, GPU-hours...')
    .option('--customers <how>', 'how your usage names customers: provider (their IDs), map:<file.csv>, or stripe-metadata:<key>')
    .option('--period <period>', 'the month to check: 2026-03, last-month (the default), closing, ... (written as assure.period)')
    .option('--force', 'overwrite an existing file')
    .action(async (fileArg: string | undefined, opts: { tests?: boolean; provider?: string; ledger?: string; unit?: string; customers?: string; period?: string; force?: boolean }) => {
      if (fileArg || opts.tests) {
        const file = fileArg ?? 'billing-tests.yml';
        if (existsSync(file) && !opts.force) throw new ConfigError(`${file} already exists (use --force to overwrite)`);
        writeFileSync(file, STARTER_TEMPLATE);
        io.stdout(`Created ${file}. Run: npx kirbege run ${file}\n`);
        return;
      }
      const file = 'kirbege.yml';
      if (existsSync(file) && !opts.force) throw new ConfigError(`${file} already exists (use --force to overwrite)`);
      // Checked as assure reads it, so a month init writes is one assure runs: a mistyped one stops here.
      const period = opts.period?.trim() || 'last-month';
      resolvePeriod(period);
      const ask = async (question: string, fallback: string, valid?: (a: string) => boolean): Promise<string> => {
        if (!io.prompt) return fallback;
        for (;;) {
          const a = (await io.prompt(`${question} [${fallback}] `)).trim() || fallback;
          if (!valid || valid(a)) return a;
          io.stdout('  Please answer with one of the choices.\n');
        }
      };
      const choices: string[] = [...PROVIDER_IDS];
      const provider = opts.provider ?? await ask(`Billing provider (${choices.join(', ')})?`, 'stripe', (a) => choices.includes(a));
      if (removedProvider(provider)) throw new ConfigError(`${removedProvider(provider)}.`);
      if (!choices.includes(provider)) throw new ConfigError(`--provider must be one of ${choices.join(', ')}`);
      const generic = isGenericProvider(provider) ? PROVIDERS[provider] : null;
      // Event rules (deduplication, age limits) are known for these; the others use Kirbege's defaults.
      const hasProfile = (METER_PROFILE_NAMES as readonly string[]).includes(provider);
      const ledger = opts.ledger ?? await ask('Your usage export (CSV or JSON Lines)?', 'usage.csv');
      const unit = opts.unit ?? await ask('What do you meter (tokens, API requests, GPU-hours...)?', 'units');
      const customers = opts.customers ?? await ask(`How does your export name customers: provider (${provider === 'stripe' ? 'cus_...' : 'their IDs'}), map:<file.csv>, or stripe-metadata:<key>?`, 'provider',
        (a) => a === 'provider' || /^map:.+/.test(a) || /^stripe-metadata:.+/.test(a));
      const customersLine = customers.startsWith('map:') ? `  customers: { file: ${customers.slice(4)} }\n`
        : customers.startsWith('stripe-metadata:') ? `  customers: { stripeMetadata: ${customers.slice('stripe-metadata:'.length)} }\n` : '';
      const label = generic?.label ?? (provider === 'stripe' ? 'Stripe' : 'Metronome');
      // Consent to read live data is the user's to give: it is written commented out, and they remove the mark. The
      // comment beside it reads true before and after that.
      const liveLine = provider === 'stripe'
        ? '  # allowLiveRead: true               # your consent to reading live data, read-only: given once this line has no leading "#"; test mode needs none\n'
        : `  # allowLiveRead: true               # your consent to reading ${generic?.label ?? 'Metronome'}, read-only: given once this line has no leading "#"; every token needs it\n`;
      // Where the plan's usage is counted, e.g. "lago: { billableMetric: <code> }" → "lago: { billableMetric: your_code }".
      const planLink = generic ? `    ${generic.linkName.replace(/<([a-z]+)>/g, 'your_$1')}   # PLACEHOLDER: where ${label} counts this plan's usage\n` : '';
      // Metronome's links are IDs that must be UUIDs, so a placeholder value would not load: the lines go in commented.
      const metronomeLink = provider === 'metronome'
        ? '    # Where Metronome counts and invoices this plan: put in its IDs, then remove the "#" from the three lines.\n'
          + '    # metronome:\n'
          + '    #   billableMetric: 00000000-0000-0000-0000-000000000000   # Offering → Billable metrics → your metric\n'
          + '    #   product: 00000000-0000-0000-0000-000000000000          # the product on your rate card, to check invoices\n'
        : '';
      writeFileSync(file, `# Kirbege: reconcile your usage with the bill. Docs: https://kirbege.com/docs/reconcile/
version: 1
meter:
  eventName: your_event_name          # PLACEHOLDER: the meter event name (Stripe event_name, Metronome event_type)
${hasProfile ? `  profile: ${provider}\n` : ''}${provider === 'openmeter' ? '  # dedupeWindowHours: 0              # self-hosted OpenMeter: deduplication is off unless you enable it\n' : ''}  unit: ${unit}
  aggregation: sum                    # sum, count or last
plans:
  # Your price. ${provider === 'stripe' ? 'Import it instead: npx kirbege import --from stripe --plan standard=price_...' : 'Copy it from your rate card.'}
  standard:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.01" }   # PLACEHOLDER: your price
${planLink}${metronomeLink}# No export yet? Name your usage table's columns here, and \`npx kirbege ledger export --table <table> --totals\` sums
# the period per customer in your database (Postgres, BigQuery or Snowflake, read-only) and writes ${ledger}:
# ledgerColumns: { customer: customer_id, quantity: quantity, timestamp: created_at, id: event_id }
# A true/false column that marks usage you do not bill is read with one more line there: billable: not(is_internal)
# The connection string is read from KIRBEGE_DATABASE_URL, or from the variable --database-url-env names.
assure:
  ledger: ${ledger}
  period: ${period}
  usage: ${provider.padEnd(28)} # what ${label} counted (read-only)
  invoices: ${provider}
${liveLine}${customersLine}${readerTried(provider as ProviderId) === true ? `  # confirmed fails on usage your data proves was not billed. Over-billing read from ${label} is at most potential:\n  # set failOn: potential to fail on that too.\n` : ''}  failOn: ${readerTried(provider as ProviderId) === true ? 'confirmed' : `potential                   # nothing read from ${label} is confirmed yet: docs/providers.md`}
`);
      io.stdout([
        `Created ${file}. Next:`,
        '  1. Replace every line marked PLACEHOLDER: meter.eventName and your plan' + (provider === 'stripe' ? ' (npx kirbege import --from stripe --plan standard=price_...)' : ''),
        ...(generic ? [`     and where ${label} counts its usage: ${generic.linkName}`] : []),
        // init names the map's file and never writes it: said when the file is not there yet.
        ...(customers.startsWith('map:') && !existsSync(customers.slice(4)) ? [`     and write ${customers.slice(4)}, which init does not: your customer IDs beside ${label}'s. https://kirbege.com/guides/map-customer-ids/#file`] : []),
        opts.period
          ? `     Also yours to set in ${file}: ledgerColumns when your usage has its own column names (assure.period is ${period})`
          : `     Also yours to set in ${file}: assure.period (written as last-month; init --period 2026-03 writes another), and ledgerColumns when your usage has its own column names`,
        `  2. npx kirbege ledger check     # is ${ledger} ready?`,
        `     No export yet? Fill in ledgerColumns in ${file} (and assure.period: the export reads both), then: npx kirbege ledger export --table <table> --totals`,
        '     (the connection string is read from KIRBEGE_DATABASE_URL; held in another variable: --database-url-env DATABASE_URL)',
        `  3. ${provider === 'stripe' ? 'STRIPE_SECRET_KEY=rk_test_... npx kirbege assure     # test mode first' : provider === 'metronome' ? 'METRONOME_API_TOKEN=... npx kirbege assure' : `set ${generic!.env}, then: npx kirbege assure`}`,
        provider === 'stripe'
          ? `     Live data: a restricted read-only key (rk_live_), and remove the "#" before allowLiveRead in ${file}`
          : `     Remove the "#" before allowLiveRead in ${file} first: it is your consent to read ${label}, read-only`,
        '     No key? assure also reads what the provider counted and invoiced from files: https://kirbege.com/docs/reconcile/#files',
        '',
      ].join('\n'));
    });

  program
    .command('record')
    .helpGroup('Test your integration:')
    .description('Stand in for your billing provider (Stripe, Metronome, Lago, Orb, OpenMeter, Polar) while your app\'s tests run, in any language: record the usage requests it sends and answer them as the provider would. Point the SDK\'s base URL at the printed address; assert in your tests, or use the file as a scenario\'s eventsFile.')
    .argument('[command...]', 'run this command (after --) with the server up, then stop; it gets KIRBEGE_RECORDER_URL')
    .option('-o, --output <file>', 'JSON Lines file to write (truncated unless --append)', 'recordings/usage.jsonl')
    .option('-p, --port <port>', 'port to listen on (0 = any free port)', '12111')
    .option('--host <host>', 'interface to listen on; anything but this machine (127.0.0.1) needs --control-token or --allow-remote-control', '127.0.0.1')
    .option('--control-token <token>', 'require "Authorization: Bearer <token>" on the control endpoints (/__kirbege/*); also read from KIRBEGE_RECORDER_TOKEN, and passed to the command as that variable')
    .option('--allow-remote-control', 'with a --host beyond this machine and no token: leave the control endpoints open to anyone who can reach the port')
    .option('--append', 'append to the file instead of truncating it')
    .option('--lose-responses <numbers>', 'usage-request numbers (1 = first, comma-separated) that are accepted and recorded, then the connection drops')
    .option('--fail-requests <numbers>', 'usage-request numbers that are answered 503 and not recorded')
    .option('--timeout-requests <numbers>', 'usage-request numbers that hang without reaching the provider, until the client times out')
    .option('--rate-limit-requests <numbers>', 'usage-request numbers answered 429 (Retry-After: 1) and not recorded')
    .option('--outage <from/to>', 'a window when the provider is down (ISO-8601 from/to, by the recorder\'s clock): every usage request in it gets 503 and is not recorded')
    .option('--unanswered <from/to>', 'a window when the provider accepts and records every usage request and its answer never arrives, retries included (ISO-8601 from/to, by the recorder\'s clock)')
    .option('--keep-failed', 'also write the requests a fault kept from the provider to the file, marked "outcome":"failed", so `kirbege check` can tell a failed send that was sent again from one that was dropped')
    .option('--faults <preset>', `a named set of faults: ${FAULT_PRESET_NAMES.join(', ')}`)
    .option('--delay-requests <n=seconds>', 'usage requests that reach the provider late, e.g. 2=3600 (comma-separated): out-of-order delivery and backfills')
    .option('-c, --config <file>', 'scenario file whose meter and plans price the recording, so tests can assert on /__kirbege/bill and /__kirbege/expect')
    .option('--forward <url>', 'answer requests that are not usage requests from a server on this machine (a provider mock, http://127.0.0.1:<port>) instead of 404; only local addresses')
    .option('--allow-unexpected', 'do not fail the run when the app sent requests that are not usage requests (answered 404); by default they fail it, since one is often a usage request sent to the wrong path')
    .option('--customer-key <key>', 'Stripe payload key holding the customer (default stripe_customer_id)')
    .option('--value-key <key>', 'Stripe payload key holding the value (default value)')
    .option('--quantity-property <name>', 'Metronome property holding the quantity (default: count events)')
    .action(async (command: string[], opts: RecordOptions) => {
      code = await recordCommand(command, opts, io);
    });

  const assure = program
    .command('assure')
    .helpGroup('Start here:')
    .description('Revenue assurance: reconcile your usage ledger with what was sent, what the provider counted and what was invoiced. Every discrepancy gets an ID, a confidence, a priced impact and its evidence.');
  // Flags come from ASSURE_OPTIONS, which also drives merging with the config's assure: section.
  for (const option of assureCommanderOptions(defaultConfig)) assure.addOption(option);
  assure
    .addHelpText('after', `
Less common options. Most runs need none of them on the command line: all but --start/--end can live in
kirbege.yml's assure: section, where \`kirbege init\` writes them.
  --provider-usage <file>  what the provider counted, from a file     --invoices <file>  the invoices, from a file
  --customer-map <file>  CSV with a header: your ID (account_id, customer, ...) and the provider's (stripe_customer_id, provider_customer_id, ...); kirbege customers writes it
  --stripe-customer-metadata <key>  the Stripe customer metadata key that holds your customer ID
  --recording-session <name>  the session to read, when the --recording file holds several
  --corrections <dir>  write what to send or credit, as files     --evidence <dir>  write an evidence pack per finding
  --customer <ids...>  only these customers     --summary  totals only     --limit <n>  findings shown per cause
  --start/--end <iso>  an exact period instead of --period     --plan <name>  default plan
  --previous <file>    carry statuses from an earlier report     --markdown <file>  write a Markdown summary
  --tolerance <units>  --critical-amount <amount>  --customer-plans <file>  --currency <code>  --meter <id>  --metronome-metric <id>
  --customer-key <key>  --value-key <key>  --quantity-property <name>  --hub-url <url>
  --stripe-meter-errors <file|stripe>  Stripe's reports of refused events
  --customer-terms <file>  agreed discounts (customer,discount_percent), checked against invoice discounts
  --credits <file>     prepaid credit (customer,balance[,expires_at]), checked against credit lines on invoices
  --evidence-for <customers...>  only these customers' evidence packs   --upload-evidence  store the packs in the hub
  --customer-periods <invoices|file>  customers who renew on different days: each is reconciled in the period their
                       invoice covers (invoices), or the one a CSV with customer,start,end gives them
Start with \`kirbege init\`, then \`kirbege ledger check\`.`)
    .action(async (cliOpts: AssureCliOptions) => {
      code = await runAssure(cliOpts, io, defaultConfig);
    });

  registerExplainCommand(program, io, (c) => { code = c; });
  registerCheckCommand(program, io, (c) => { code = c; });
  registerDrillCommand(program, io, (c) => { code = c; });
  registerScanCommands(program, io, (c) => { code = c; });
  registerLedgerCommands(program, io, defaultConfig, (c) => { code = c; });

  registerPricingCommands(program, io, defaultConfig, (c) => { code = c; });
  registerCustomersCommand(program, io, defaultConfig, (c) => { code = c; });
  registerMigrateCommand(program, io, defaultConfig, (c) => { code = c; });
  registerCostsCommand(program, io, defaultConfig, (c) => { code = c; });

  program
    .command('providers')
    .helpGroup('Providers:')
    .argument('[name]', `one of ${PROVIDER_IDS.join(', ')}`)
    .description('What Kirbege knows about each provider (duplicates, time limits, batches, invoice close, what it reads), and whether each fact is verified, from source, from docs, set per account or unknown')
    .action((name?: string) => {
      if (name && !(PROVIDER_IDS as readonly string[]).includes(name)) {
        io.stderr(removedProvider(name) ? `${removedProvider(name)}.\n` : `Unknown provider "${name}". One of: ${PROVIDER_IDS.join(', ')}\n`);
        code = EXIT.usage;
        return;
      }
      io.stdout(formatProviderMatrix(name as ProviderId | undefined));
    });

  registerStripeCommands(program, io, defaultConfig, (c) => { code = c; });

  // The first screen of help: five groups, one short line a command, the jobs first. Each command's own
  // --help keeps its full description. `migrate` has a group of its own: it reads two providers and a customer map,
  // with no usage export and no plans, so it is the shortest way to a first answer for someone switching providers.
  const layout: [group: string, name: string, summary: string][] = [
    ['Compare your usage with the bill:', 'scan', 'No setup: read a Stripe account (GET only) and find usage the meters counted and no invoice billed'],
    ['Compare your usage with the bill:', 'assure', 'With your own usage export: reconcile it with what was sent, what the provider counted and what was invoiced'],
    ['Compare your usage with the bill:', 'explain', 'Explain one finding of a saved report: what happened, how sure, the amount, the evidence, what to do'],
    ['Switch billing providers:', 'migrate', 'Compare what the old and the new provider bill each customer before cutting over: two read-only keys and a customer map, no usage export'],
    ['Know what usage costs:', 'costs', 'Estimate what the AI usage in your export cost at the model provider, with your own price book: files only, no key'],
    ['Test usage reporting before you ship:', 'drill', 'Run your reporting through outages, lost answers and rate limits at the end of a billing period'],
    ['Test usage reporting before you ship:', 'record', 'Stand in for your billing provider while your tests run, and record what your app sends'],
    ['Test usage reporting before you ship:', 'run', 'Run billing scenarios from a file and compare expected with actual'],
    ['Test usage reporting before you ship:', 'check', 'Read a recording or a send log on its own: repeats, failed sends, late usage'],
    ['Setup and tools:', 'init', 'Write kirbege.yml, asking a few questions'],
    ['Setup and tools:', 'ledger', 'Check your usage export, or write and run the query that exports it'],
    ['Setup and tools:', 'customers', 'Suggest the map between your customer IDs and the provider\'s, or between two providers'],
    ['Setup and tools:', 'import', 'Write plans into the config from the provider\'s prices'],
    ['Setup and tools:', 'drift', 'Check that the provider\'s prices still match the config'],
    ['Setup and tools:', 'simulate', 'Price a quantity with a plan'],
    ['Setup and tools:', 'providers', 'What Kirbege knows about each provider, and on what evidence'],
    ['Setup and tools:', 'stripe', 'Stripe test mode: probe how Stripe treats edge-case meter events'],
  ];
  const place = new Map(layout.map(([group, name, summary], i) => [name, { group, summary, i }]));
  for (const c of program.commands as Command[]) {
    const at = place.get(c.name());
    if (at) c.helpGroup(at.group).summary(at.summary);
  }
  (program.commands as Command[]).sort((a, b) => (place.get(a.name())?.i ?? layout.length) - (place.get(b.name())?.i ?? layout.length));

  try {
    await program.parseAsync(argv, { from: 'user' });
    return code;
  } catch (err) {
    if (err instanceof CommanderError) {
      // --help / --version exit with code 0; argument errors were already printed by commander.
      return err.exitCode === 0 ? EXIT.ok : EXIT.usage;
    }
    if (err instanceof StripeSafetyError || err instanceof StripeApiError || err instanceof StripeImportError || err instanceof StripeReconcileError
      || err instanceof MetronomeReconcileError || err instanceof ProviderSafetyError || err instanceof ProviderApiError || err instanceof HubUploadError
      || err instanceof WebhookTargetError || err instanceof LedgerExportError) {
      io.stderr(`kirbege: ${err.message}\n`);
      return EXIT.usage;
    }
    if (err instanceof ConfigError || err instanceof PricingError) {
      const missing = /^Cannot read (\S+?\.(?:ya?ml|json)): ENOENT/.exec(err.message);
      if (missing) {
        io.stderr(`kirbege: there is no ${missing[1]} here. Create one with \`npx kirbege init\`, or point to yours with -c <file>.\n`);
        return EXIT.usage;
      }
      io.stderr(`kirbege: ${err.message}\n`);
      return EXIT.usage;
    }
    throw err;
  }
}





interface RecordOptions {
  allowUnexpected?: boolean;
  output: string;
  port: string;
  host: string;
  controlToken?: string;
  allowRemoteControl?: boolean;
  append?: boolean;
  loseResponses?: string;
  failRequests?: string;
  delayRequests?: string;
  timeoutRequests?: string;
  rateLimitRequests?: string;
  outage?: string;
  unanswered?: string;
  keepFailed?: boolean;
  faults?: string;
  config?: string;
  forward?: string;
  customerKey?: string;
  valueKey?: string;
  quantityProperty?: string;
}

function requestNumbers(flag: string, value: string | undefined): number[] {
  if (value === undefined) return [];
  if (!/^\d+(,\d+)*$/.test(value.replace(/\s/g, ''))) throw new ConfigError(`${flag} expects comma-separated request numbers, e.g. 2,5 (got "${value}")`);
  return value.replace(/\s/g, '').split(',').map(Number);
}

async function recordCommand(command: string[], opts: RecordOptions, io: Io): Promise<number> {
  const port = Number(opts.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError(`--port must be 0-65535 (got "${opts.port}")`);
  const loseResponses = requestNumbers('--lose-responses', opts.loseResponses);
  const failRequests = requestNumbers('--fail-requests', opts.failRequests);
  const delayRequests: Record<number, number> = {};
  for (const part of (opts.delayRequests ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^([1-9]\d*)=(\d+(?:\.\d+)?)$/.exec(part);
    if (!m) throw new ConfigError(`--delay-requests expects request=seconds pairs, e.g. 2=3600 (got "${part}")`);
    delayRequests[Number(m[1])] = Number(m[2]);
  }
  const timeoutRequests = requestNumbers('--timeout-requests', opts.timeoutRequests);
  const rateLimitRequests = requestNumbers('--rate-limit-requests', opts.rateLimitRequests);
  const outages: Outage[] = [];
  if (opts.outage) {
    const [from, to] = opts.outage.split('/');
    if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to)) || Date.parse(to) <= Date.parse(from)) {
      throw new ConfigError(`--outage expects from/to as ISO-8601 times, e.g. 2026-01-31T21:00:00Z/2026-02-01T00:00:00Z (got "${opts.outage}")`);
    }
    outages.push({ from, to });
  }
  const unanswered: Outage[] = [];
  if (opts.unanswered) {
    const [from, to] = opts.unanswered.split('/');
    if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to)) || Date.parse(to) <= Date.parse(from)) {
      throw new ConfigError(`--unanswered expects from/to as ISO-8601 times, e.g. 2026-01-31T21:00:00Z/2026-01-31T22:00:00Z (got "${opts.unanswered}")`);
    }
    unanswered.push({ from, to });
  }
  if (opts.faults && !(FAULT_PRESET_NAMES as string[]).includes(opts.faults)) throw new ConfigError(`--faults must be one of ${FAULT_PRESET_NAMES.join(', ')} (got "${opts.faults}")`);
  const env = io.env ?? process.env;
  const controlToken = opts.controlToken ?? (env.KIRBEGE_RECORDER_TOKEN?.trim() || undefined);
  if (controlToken !== undefined && (controlToken.length < 16 || /\s/.test(controlToken))) throw new ConfigError('--control-token (or KIRBEGE_RECORDER_TOKEN) must be at least 16 characters, with no spaces');
  if (!isLoopbackHost(opts.host)) {
    // The control endpoints reset the session, inject faults, move the clock and read what was recorded.
    if (controlToken === undefined && !opts.allowRemoteControl) {
      throw new ConfigError(`--host ${opts.host} makes the recording server reachable from other machines, and its control endpoints (/__kirbege/reset, clock, bill, expect) need no sign-in. Add --control-token <token> (callers then send "Authorization: Bearer <token>"; or set KIRBEGE_RECORDER_TOKEN), or --allow-remote-control to leave them open on purpose, or keep the default --host 127.0.0.1.`);
    }
    io.stderr(controlToken !== undefined
      ? `kirbege: warning: listening on ${opts.host}; usage requests are recorded from anyone who can reach the port, control endpoints need the token\n`
      : `kirbege: warning: listening on ${opts.host} with the control endpoints open (--allow-remote-control): anyone who can reach the port can reset or change this run; keep it off untrusted networks\n`);
  }
  const billing = opts.config
    ? {
        file: loadTestFile(opts.config, { recordingsOptional: true }),
        recording: {
          ...(opts.customerKey ? { customerKey: opts.customerKey } : {}),
          ...(opts.valueKey ? { valueKey: opts.valueKey } : {}),
          ...(opts.quantityProperty ? { quantityProperty: opts.quantityProperty } : {}),
        },
      }
    : undefined;
  let server;
  try {
    server = await startRecordingServer({
      file: opts.output, port, host: opts.host, ...(controlToken !== undefined ? { controlToken } : {}), ...(opts.allowRemoteControl ? { allowRemoteControl: true } : {}), loseResponses, failRequests, delayRequests, timeoutRequests, rateLimitRequests, outages, unanswered,
      ...(opts.keepFailed ? { keepFailed: true } : {}),
      ...(opts.faults ? { preset: opts.faults as FaultPreset } : {}),
      ...(billing ? { billing } : {}),
      ...(opts.append ? { append: true } : {}),
      ...(opts.forward ? { forward: opts.forward } : {}),
      onUnexpected: (method, path) => io.stderr(`kirbege record: ${method} ${path} is not a usage request; ${opts.forward ? `forwarded to ${opts.forward}` : 'answered 404'}\n`),
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EADDRINUSE') throw new ConfigError(`port ${port} is in use (pick another with --port, or --port 0 for any free one)`);
    if (err instanceof RecorderExposureError) throw new ConfigError(err.message);
    throw err;
  }
  io.stdout(`${server.url}\n`);
  io.stderr(`Recording usage requests to ${opts.output}. Point your billing SDK's base URL at ${server.url} (KIRBEGE_RECORDER_URL)\n`);
  if (billing) io.stderr(`Billing checks enabled with ${opts.config}: GET ${server.url}/__kirbege/bill, POST ${server.url}/__kirbege/expect\n`);
  io.record?.onListening?.(server.url);

  let exit: number = EXIT.ok;
  try {
    if (command.length > 0) {
      exit = await runChild(command, { ...env, KIRBEGE_RECORDER_URL: server.url, ...(controlToken !== undefined ? { KIRBEGE_RECORDER_TOKEN: controlToken } : {}) });
    } else {
      await waitForStop(io.record?.signal);
    }
  } finally {
    await server.close();
  }
  io.stderr(`Recorded ${server.recorded} of ${server.requests} usage request${server.requests === 1 ? '' : 's'} to ${opts.output}` +
    (server.unexpected.length ? `; ${server.unexpected.length} other request(s) ${opts.forward ? 'forwarded' : 'answered 404'}` : '') + '\n');
  if (server.recorded > 0) io.stderr(`What in it loses, doubles or moves usage: kirbege check ${opts.output}${opts.config ? ` -c ${opts.config}` : ''}\n`);
  // Like an unmatched request in a mock server, a request answered 404 fails the run: it is often a usage request
  // sent to the wrong path, which the app's own tests would not notice if it swallows the error.
  const answered404 = server.unmatched.filter((u) => !u.forwarded);
  if (answered404.length && !opts.allowUnexpected) {
    const shown = answered404.slice(0, 10).map((u) => `  ${u.method} ${u.path}${u.hint ? `  (did you mean ${u.hint}?)` : ''}${/^\d+$/.test(u.session) ? '' : `  [session ${u.session}]`}`);
    io.stderr(`kirbege: ${answered404.length} request${answered404.length === 1 ? ' was' : 's were'} not a usage request and got 404:\n${shown.join('\n')}${answered404.length > 10 ? `\n  ... and ${answered404.length - 10} more` : ''}\n` +
      'Fix the path, answer them with --forward http://127.0.0.1:<port> (a provider mock), or pass --allow-unexpected.\n');
    if (exit === EXIT.ok) exit = EXIT.failed;
  }
  return exit;
}

function waitForStop(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal) {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
      return;
    }
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

interface RunOptions {
  format: 'text' | 'json' | 'junit' | 'markdown';
  output?: string;
  only?: string[];
  verbose?: boolean;
  color: boolean;
  baseline?: string;
  updateBaseline?: boolean;
  tolerance: string;
}

function runCommand(file: string, opts: RunOptions, io: Io): number {
  if (opts.updateBaseline && !opts.baseline) throw new ConfigError('--update-baseline requires --baseline <file>');
  const tolerancePercent = Number(opts.tolerance);
  if (!Number.isFinite(tolerancePercent) || tolerancePercent < 0) {
    throw new ConfigError(`--tolerance must be a non-negative number of percent, got "${opts.tolerance}"`);
  }
  const config = loadTestFile(file);
  const run = runTestFile(config, opts.only ? { only: opts.only } : {});
  if (opts.only && run.scenarios.length === 0) {
    throw new ConfigError(`--only matched no scenarios. Available: ${config.scenarios.map((s) => `"${s.name}"`).join(', ')}`);
  }

  let comparison: BaselineComparison | undefined;
  let baselineNote = '';
  if (opts.baseline) {
    const configScenarios = config.scenarios.map((s) => s.name);
    const exists = existsSync(opts.baseline);
    if (!exists && !opts.updateBaseline) {
      throw new ConfigError(`Baseline ${opts.baseline} not found. Create it with: kirbege run ${file} --baseline ${opts.baseline} --update-baseline`);
    }
    const previous = exists ? loadBaseline(opts.baseline) : undefined;
    if (previous) comparison = compareBaseline(previous, run, { tolerancePercent, configScenarios });
    if (opts.updateBaseline) {
      // Keep entries for scenarios that were not run (--only) or errored; drop scenarios deleted from the config.
      const kept: Baseline | undefined = previous && {
        ...previous,
        scenarios: Object.fromEntries(Object.entries(previous.scenarios).filter(([name]) => configScenarios.includes(name))),
      };
      const next = createBaseline(run, kept);
      writeFileSync(opts.baseline, serializeBaseline(next));
      baselineNote = `Baseline ${exists ? 'updated' : 'created'}: ${opts.baseline} (${Object.keys(next.scenarios).length} scenarios)\n`;
    }
  }

  const color = io.color && opts.color;
  const verbose = opts.verbose ?? false;
  const baselineText = comparison ? formatBaselineText(comparison, { color, source: opts.baseline! }) : '';
  const text = `${formatText(run, { color, verbose })}${baselineText ? `\n${baselineText}` : ''}${baselineNote}`;
  const report =
    opts.format === 'json'
      ? formatJson(run, comparison)
      : opts.format === 'junit'
        ? formatJunit(run, 'kirbege', comparison)
        : opts.format === 'markdown'
          ? formatMarkdown(run, comparison, { title: file })
          : `${formatText(run, { verbose })}${comparison ? `\n${formatBaselineText(comparison, { source: opts.baseline! })}` : ''}`;
  if (opts.output) {
    writeFileSync(opts.output, report);
    io.stdout(text);
    io.stdout(`Report written to ${opts.output}\n`);
  } else {
    io.stdout(opts.format === 'text' ? text : report);
    if (opts.format !== 'text' && baselineNote) io.stderr(baselineNote);
  }
  const regressions = comparison && !opts.updateBaseline ? comparison.regressions : 0;
  return run.failed || run.errored || regressions ? EXIT.failed : EXIT.ok;
}
