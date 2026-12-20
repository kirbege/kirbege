/** `kirbege ledger`: check a usage export, write the query that exports it, or run that query read-only. */
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { checkLedger, ConfigError, formatLedgerCheck, EXPORT_DIALECTS, EXPORT_PROVIDERS, ledgerSql, loadTestFile, parseCustomerMap, providerExportSql, resolveMeter, resolvePeriod, SQL_DIALECTS, type ExportProvider, type SqlDialect } from '@kirbege/core';
import { exportLedger, exportWarehouse, type ExportResult } from './ledger-export.js';
import { placeholdersLeft } from './assure.js';
import { EXIT, nowOf, readRecording, readText, type Io } from './io.js';
import { monthlyFiles } from './monthly-files.js';

/** How many customers a query may name: past this, the list is no longer "the exceptions". */
const MAX_NAMED_CUSTOMERS = 5000;

/**
 * The customers to export, from --customers and --customers-from: every customer with a finding in the report that is
 * not resolved or ignored. Undefined when neither option is given.
 */
export function namedCustomers(opts: { customers?: string[]; customersFrom?: string }): string[] | undefined {
  if (!opts.customers && !opts.customersFrom) return undefined;
  const out = new Set<string>(opts.customers ?? []);
  if (opts.customersFrom) {
    let report: { discrepancies?: { customer?: unknown; status?: unknown }[] };
    try { report = JSON.parse(readFileSync(opts.customersFrom, 'utf8')) as typeof report; }
    catch (err) { throw new ConfigError(`--customers-from ${opts.customersFrom}: ${(err as Error).message}`); }
    if (!Array.isArray(report.discrepancies)) throw new ConfigError(`--customers-from ${opts.customersFrom} is not a report written by \`kirbege assure -o\` (it has no discrepancies)`);
    for (const d of report.discrepancies) {
      // Customers Kirbege names itself, such as "(unmapped)", are not values of the customer column.
      if (typeof d.customer === 'string' && !d.customer.startsWith('(') && d.status !== 'resolved' && d.status !== 'ignored') out.add(d.customer);
    }
    if (out.size === 0) throw new ConfigError(`--customers-from ${opts.customersFrom}: the report has no open finding, so there is no customer whose rows to export`);
  }
  if (out.size > MAX_NAMED_CUSTOMERS) throw new ConfigError(`${out.size} customers is more than a query can name (${MAX_NAMED_CUSTOMERS}): export every row instead, without --customers or --customers-from`);
  return [...out].sort();
}

/** Totals are the sum (or the number) of rows: a meter that takes the last or the largest value needs the rows. */
function assertTotalsFit(aggregation: string | undefined): void {
  if (!['sum', 'count'].includes(aggregation ?? 'sum')) throw new ConfigError(`--totals sums usage in the database, and this meter takes the ${aggregation} value: export the rows instead (without --totals)`);
}

export function registerLedgerCommands(program: Command, io: Io, defaultConfig: string, setCode: (c: number) => void): void {
  const ledgerCmd = program
    .command('ledger')
    .helpGroup('Start here:')
    .description('Your usage export: check it before reconciling (ledger check), write the query that exports it (ledger sql), or run that query read-only against Postgres, BigQuery or Snowflake (ledger export). With --totals the query sums per customer in the database, so the rows never leave it');
  ledgerCmd
    .command('check')
    .description('Check a usage export before reconciling: which columns are read, IDs, timestamps, the period, and (with a recording or a customer map) how well it matches the provider')
    .argument('[file]', 'the export (default: assure.ledger in the config)')
    .option('-c, --config <file>', 'config with an assure: section (optional)', defaultConfig)
    .option('--period <period>', 'last-month, this-month, 2026-01, 2026-01-01..2026-02-01, ...')
    .option('--recording <file>', 'what your app sent (kirbege record): checks that the ledger IDs are the identifiers sent')
    .option('--recording-session <name>', 'the session to read, when the --recording file holds several')
    .option('--customer-map <file>', 'CSV mapping your customer IDs to the provider\'s: checks every customer is mapped')
    .option('--json', 'print the result as JSON')
    .action((fileArg: string | undefined, opts: { config: string; period?: string; recording?: string; recordingSession?: string; customerMap?: string; json?: boolean }, cmd: Command) => {
      const configGiven = cmd.getOptionValueSource('config') === 'cli';
      const file = configGiven || existsSync(opts.config) ? loadTestFile(opts.config, { recordingsOptional: true }) : undefined;
      const a = file?.assure ?? {};
      const dir = dirname(opts.config);
      const rel = (p: string | undefined) => (p === undefined ? undefined : isAbsolute(p) ? p : join(dir, p));
      const spec = opts.period ?? a.period;
      // As assure and ledger export resolve it: `closing` is last month until the meter's grace after its end has passed.
      const period = spec ? resolvePeriod(spec, nowOf(io), file ? { graceSeconds: resolveMeter(file).lateArrivalGraceSeconds } : {}) : undefined;
      const given = rel(a.ledger);
      const paths = fileArg ? [fileArg] : !given ? [] : period ? monthlyFiles(given, period, nowOf(io), { option: 'the file argument' }) : [given];
      // One file is checked at a time: its columns, its rows. The first of several would pass for the whole period.
      if (paths.length > 1) throw new ConfigError(`The period is in ${paths.length} monthly files: ${paths.join(' and ')}. Check each on its own: kirbege ledger check <file>`);
      const path = paths[0];
      if (!path) throw new ConfigError('Which export? Pass the file, or set assure.ledger in the config');
      const recording = opts.recording ?? rel(a.recording);
      const mapPath = opts.customerMap ?? (a.customers && 'file' in a.customers ? rel(a.customers.file) : undefined);
      const provider = a.usage === 'stripe' || a.invoices === 'stripe' || (a.customers && 'stripeMetadata' in a.customers) ? 'stripe'
        : a.usage === 'metronome' || a.invoices === 'metronome' ? 'metronome' : undefined;
      const result = checkLedger(readText(path), basename(path), {
        ...(period ? { period } : {}),
        ...(recording ? { sentIds: readRecording(recording, opts.recordingSession ?? a.recordingSession ? { session: (opts.recordingSession ?? a.recordingSession)! } : {}).filter((e) => !e.cancels).map((e) => e.idempotencyKey ?? e.id) } : {}),
        ...(mapPath ? { mappedCustomers: new Set(parseCustomerMap(readText(mapPath), basename(mapPath)).toProvider.keys()) } : {}),
        ...(provider && !mapPath && !(a.customers && 'stripeMetadata' in a.customers) ? { provider } : {}),
        ...(file?.dimension ? { dimension: { key: file.dimension.key, values: Object.keys(file.dimension.plans) } } : {}),
        ...(file?.ledgerColumns ? { columns: file.ledgerColumns } : {}),
        ...(provider === 'stripe' || file?.meter.profile === 'stripe' ? { stripeLimits: true } : {}),
      });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatLedgerCheck(result, basename(path)));
      // The export can be ready while the config is not: said here, so `assure` is not where a new user finds out.
      const left = file && existsSync(opts.config) ? placeholdersLeft(opts.config, file) : [];
      if (left.length) io.stderr(`! ${basename(opts.config)} still has ${left.length === 1 ? 'a value' : `${left.length} values`} \`kirbege init\` left for you to fill in (line ${left.map(({ n }) => n).join(', ')}): \`kirbege assure\` does not run until ${left.length === 1 ? 'it is' : 'they are'} set.\n`);
      setCode(result.ok ? EXIT.ok : EXIT.failed);
    });

  ledgerCmd
    .command('provider-sql')
    .description('Write the query that reads what the provider counted per customer from the provider\'s own export in your warehouse (Stripe Data Pipeline, Metronome or Orb data export). Its result is the file --provider-usage takes. Written from the provider\'s documentation, not run against it. Prints the query; runs nothing')
    .requiredOption('--provider <provider>', `whose export: ${EXPORT_PROVIDERS.join(', ')}`)
    .requiredOption('--dialect <dialect>', `your warehouse: ${EXPORT_DIALECTS.join(', ')} (postgres also for Redshift)`)
    .requiredOption('--meter <id>', 'Stripe: the meter ID (mtr_...). Metronome: the event type. Orb: the billable metric ID')
    .option('--schema <name>', 'the schema or dataset holding the export (Stripe: STRIPE by default)')
    .option('--property <key>', 'Metronome: the event property holding the quantity (default: events are counted)')
    .option('--table <name>', 'Orb: the table holding its "Invoice Line Item Billing" export')
    .option('--customer-table <name>', 'Orb: the table holding its "Customer" export, to give your own customer IDs')
    .option('-c, --config <file>', 'config, for the period and the meter\'s aggregation when it exists', defaultConfig)
    .option('--period <period>', 'closing, last-month, 2026-01, 2026-01-01..2026-02-01, ... (default: assure.period, else last-month)')
    .action((opts: { provider: string; dialect: string; meter: string; schema?: string; property?: string; table?: string; customerTable?: string; config: string; period?: string }) => {
      const file = existsSync(opts.config) ? loadTestFile(opts.config, { recordingsOptional: true }) : undefined;
      const spec = opts.period ?? file?.assure?.period ?? 'last-month';
      const period = resolvePeriod(spec, nowOf(io), file ? { graceSeconds: resolveMeter(file).lateArrivalGraceSeconds } : {});
      const r = providerExportSql({
        provider: opts.provider as ExportProvider, dialect: opts.dialect as SqlDialect, period: { start: period.start, end: period.end }, meter: opts.meter,
        ...(opts.schema ? { schema: opts.schema } : {}),
        ...(opts.property ? { property: opts.property } : {}),
        ...(opts.table ? { table: opts.table } : {}),
        ...(opts.customerTable ? { customerTable: opts.customerTable } : {}),
        ...(file?.meter.aggregation ? { aggregation: file.meter.aggregation } : {}),
      });
      io.stdout(r.sql);
      io.stderr(`This reads ${r.measures}. Save the result as CSV (customer, quantity).\n${r.notes.map((n) => `Note: ${n}\n`).join('')}Then: kirbege assure --provider-usage provider-usage.csv --period ${spec} ...\n`);
    });

  ledgerCmd
    .command('sql')
    .description('Write the query that exports your usage for one period, from the config\'s ledgerColumns: the columns it reads, the period in UTC, times as ISO-8601. Prints the query; runs nothing')
    .requiredOption('--dialect <dialect>', `your database: ${SQL_DIALECTS.join(', ')}`)
    .requiredOption('--table <name>', 'the usage table or view, as your database names it (schema.table, project.dataset.table)')
    .option('-c, --config <file>', 'config with ledgerColumns', defaultConfig)
    .option('--period <period>', 'closing, last-month, 2026-01, 2026-01-01..2026-02-01, ... (default: assure.period, else last-month)')
    .option('--where <condition>', 'your own extra condition in SQL, e.g. "not internal": one condition, with no semicolon or comment. It is your SQL and is run as written: never build it from text someone else supplies')
    .option('--totals', 'sum per customer in the database, so the usage rows never leave it: one line per customer (and pricing dimension value)')
    .option('--customers <ids...>', 'only these customers\' usage (values of the customer column)')
    .option('--customers-from <report.json>', 'only the customers with an open finding in this report (kirbege assure -o): the rows behind the findings')
    .action((opts: { dialect: string; table: string; config: string; period?: string; where?: string; totals?: boolean; customers?: string[]; customersFrom?: string }) => {
      if (!(SQL_DIALECTS as readonly string[]).includes(opts.dialect)) throw new ConfigError(`--dialect must be one of ${SQL_DIALECTS.join(', ')}`);
      const file = loadTestFile(opts.config, { recordingsOptional: true });
      if (!file.ledgerColumns) throw new ConfigError(`${opts.config} has no ledgerColumns. Name the columns of your usage table there (customer, quantity, timestamp, id), or run \`kirbege ledger check\` on a sample export for a suggestion`);
      const spec = opts.period ?? file.assure?.period ?? 'last-month';
      const period = resolvePeriod(spec, nowOf(io), { graceSeconds: resolveMeter(file).lateArrivalGraceSeconds });
      if (opts.totals) assertTotalsFit(file.meter.aggregation);
      const customers = namedCustomers(opts);
      const r = ledgerSql({
        dialect: opts.dialect as SqlDialect, table: opts.table, columns: file.ledgerColumns, period,
        ...(opts.where ? { where: opts.where } : {}),
        ...(file.dimension ? { extra: [file.dimension.key] } : {}),
        ...(opts.totals ? { totals: true } : {}),
        ...(customers ? { customers } : {}),
      });
      io.stdout(r.sql);
      io.stderr(`Run it and save the result, for example:\n  ${r.run}\n${r.notes.map((n) => `Note: ${n}\n`).join('')}Then: ${opts.totals ? `kirbege assure --ledger usage.csv --period ${spec}` : `kirbege ledger check usage.csv --period ${spec}`}\n`);
    });

  ledgerCmd
    .command('export')
    .description('Run the `ledger sql` query against Postgres, BigQuery or Snowflake, read-only, and save the usage as CSV. Credentials come from the environment, never the command line')
    .requiredOption('--table <name>', 'the usage table or view (schema.table)')
    .option('--dialect <dialect>', 'postgres, bigquery or snowflake (mysql: run `ledger sql` and the command it prints)', 'postgres')
    .option('--location <region>', 'BigQuery: the dataset location, e.g. EU (default: BIGQUERY_LOCATION)')
    .option('-c, --config <file>', 'config with ledgerColumns', defaultConfig)
    .option('--period <period>', 'closing, last-month, 2026-01, 2026-01-01..2026-02-01, ... (default: assure.period, else last-month)')
    .option('--where <condition>', 'your own extra condition in SQL, e.g. "not internal": one condition, with no semicolon or comment. It is your SQL and is run as written: never build it from text someone else supplies')
    .option('--database-url-env <name>', 'the environment variable holding the connection string, e.g. DATABASE_URL', 'KIRBEGE_DATABASE_URL')
    .option('-o, --output <file>', 'where to save the CSV (default: assure.ledger in the config, else usage.csv)')
    .option('--totals', 'sum per customer in the database, so the usage rows never leave it: one line per customer (and pricing dimension value)')
    .option('--customers <ids...>', 'only these customers\' usage (values of the customer column)')
    .option('--customers-from <report.json>', 'only the customers with an open finding in this report (kirbege assure -o): the rows behind the findings')
    .action(async (opts: { table: string; dialect: string; config: string; period?: string; where?: string; databaseUrlEnv: string; output?: string; location?: string; totals?: boolean; customers?: string[]; customersFrom?: string }) => {
      if (!(SQL_DIALECTS as readonly string[]).includes(opts.dialect)) throw new ConfigError(`--dialect must be one of ${SQL_DIALECTS.join(', ')}`);
      const file = loadTestFile(opts.config, { recordingsOptional: true });
      if (!file.ledgerColumns) throw new ConfigError(`${opts.config} has no ledgerColumns. Name the columns of your usage table there (customer, quantity, timestamp, id), or run \`kirbege ledger check\` on a sample export for a suggestion`);
      const env = io.env ?? process.env;
      const warehouse = opts.dialect === 'bigquery' || opts.dialect === 'snowflake';
      if (opts.dialect === 'mysql') throw new ConfigError('ledger export does not run MySQL queries yet: run `kirbege ledger sql --dialect mysql` and the command it prints');
      const url = warehouse ? '' : env[opts.databaseUrlEnv];
      if (!warehouse && !url) {
        // The variable most projects already hold the string in: named when it is set, so the next try is the right one.
        const other = opts.databaseUrlEnv !== 'DATABASE_URL' && env.DATABASE_URL ? ' DATABASE_URL is set here: to read it, add --database-url-env DATABASE_URL.' : ` The string in another variable? Name it: --database-url-env <NAME>.`;
        throw new ConfigError(`Set ${opts.databaseUrlEnv} to the connection string of a read-only database user (SELECT on ${opts.table} only).${other}`);
      }
      const spec = opts.period ?? file.assure?.period ?? 'last-month';
      const period = resolvePeriod(spec, nowOf(io), { graceSeconds: resolveMeter(file).lateArrivalGraceSeconds });
      if (opts.totals) assertTotalsFit(file.meter.aggregation);
      const customers = namedCustomers(opts);
      const q = ledgerSql({
        dialect: opts.dialect as SqlDialect, table: opts.table, columns: file.ledgerColumns, period,
        ...(opts.where ? { where: opts.where } : {}),
        ...(file.dimension ? { extra: [file.dimension.key] } : {}),
        ...(opts.totals ? { totals: true } : {}),
        ...(customers ? { customers } : {}),
      });
      const dir = dirname(opts.config);
      const out = opts.output ?? (file.assure?.ledger ? (isAbsolute(file.assure.ledger) ? file.assure.ledger : join(dir, file.assure.ledger)) : 'usage.csv');
      // Written beside the file and moved over it only once every row is in. `out` is often the ledger `assure` reads: a
      // login that fails, or a connection lost half-way, must leave the last complete export, not an empty or partial
      // one that reads as usage your records do not have.
      const partial = `${out}.partial`;
      writeFileSync(partial, '');
      const write = (csv: string) => appendFileSync(partial, csv);
      let r: ExportResult;
      try {
        r = warehouse
          ? await exportWarehouse({ dialect: opts.dialect as 'bigquery' | 'snowflake', sql: q.select, env, write, note: io.stderr, ...(opts.location ? { location: opts.location } : {}), ...(io.bigquery ? { bigquery: io.bigquery } : {}), ...(io.snowflake ? { snowflake: io.snowflake } : {}) })
          : await exportLedger({ dialect: opts.dialect as SqlDialect, sql: q.select, connectionString: url!, write, ...(io.pg ? { pg: io.pg } : {}) });
      } catch (err) {
        rmSync(partial, { force: true });
        throw err;
      }
      renameSync(partial, out);
      // When the config already names this file and this period, the check needs no arguments, and it reads the
      // customer map from there too: one form to run, and the one the guides show.
      const named = file.assure?.ledger;
      const fromConfig = named !== undefined && resolve(dirname(opts.config), named) === resolve(out) && file.assure?.period === spec;
      const mapped = Boolean(file.assure?.customers && 'file' in file.assure.customers);
      const how = opts.dialect === 'bigquery' ? 'checked by a dry run to be a single SELECT' : opts.dialect === 'snowflake' ? 'one SELECT statement' : 'read-only transaction, rolled back';
      // With a billable column, a customer's billable and not billable usage are summed apart: two lines, one customer.
      const apart = [file.ledgerColumns?.billable ? 'billable and not billable' : '', file.dimension ? file.dimension.key : ''].filter(Boolean).join(', ');
      const what = opts.totals ? `${r.rows} ${r.rows === 1 ? 'line' : 'lines'} of totals (one per customer${apart ? `, with ${apart} apart` : ''})` : `${r.rows} ${r.rows === 1 ? 'row' : 'rows'}${customers ? ` of ${customers.length} ${customers.length === 1 ? 'customer' : 'customers'}` : ''}`;
      const then = opts.totals ? `kirbege assure --ledger ${out} --period ${spec} -o report.json\nThe usage rows stayed in the database. For the rows behind the findings: kirbege ledger export --table ${opts.table} --customers-from report.json -o detail.csv` : fromConfig ? `kirbege ledger check     (reads ${out}, the period${mapped ? ' and the customer map' : ''} from ${basename(opts.config)})` : `kirbege ledger check ${out} --period ${spec}`;
      io.stderr(`Exported ${what} for ${period.start} – ${period.end} to ${out} (${how}).\nThen: ${then}\n`);
    });
}
