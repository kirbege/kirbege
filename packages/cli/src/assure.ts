/**
 * `kirbege assure`: gathers the four layers (your ledger, what was sent, what the provider counted, the
 * invoices) from files or provider APIs, reconciles them, and reports. Kept apart from the command wiring in
 * cli.ts: this is the product's main path.
 */
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { apiBase, isZero, pricedByVolume, type SourceSays, FILES_SAY, METER_PROFILE_NAMES, type MeterProfile, PROVIDER_IDS, isProviderId, removedProvider, type ProviderId, ConfigError, checkLedger, parseLedgerFile, priceSegments, segmentOf, stripePriceChangeRecovery, withStripeLinks, PRICE_SEGMENT_KEY, loadTestFile, resolvePlan, reconcileRevenue, reconcileRevenueByDimension, resolveMeter, resolvePeriod, parseCustomerCsv, parseCustomerMap, appCustomer, type CustomerMap, type TestFile, ledgerDimension, formatAssurance, formatAssuranceMarkdown, applyPreviousReport, usageOfReport, submittedFromRecording, invoicesOnce, parseInvoices, type AfterBillingEnded, type Period, type AssuranceReport, type Confidence, aggregateLedger, parseLedger, parseRecording, LEDGER_NAME_COLUMNS, buildCorrections, chargesCsv, correctionsSummary, checkRecordedEvents, closeWindow, exposureFromReport, coverageOf, parseStripeMeterErrors, applyMeterRejections, meterRejectionNotes, type LedgerRow, buildEvidencePack, type EvidencePack, type NormalizedInvoice, type SubmittedEvent, auditInputFromData, buildAudit, type AuditInput, type LedgerParseOptions, writtenByRecorder } from '@kirbege/core';
import { contractTerms, fetchMetronomeContracts, fetchMetronomeProductTags, type MetronomeContract } from '@kirbege/metronome';
import { fetchMetronomeMetric, fetchMetronomeQuantityProperty, MetronomeClient, resolveMetronomeCustomers } from '@kirbege/metronome';
import { customerMapFromStripeMetadata, fetchStripeMeterErrors, resolvePlanLinks, meterForPlan, StripeClient } from '@kirbege/stripe';

import { EXIT, readRecording, readText, VERSION, type Io, nowOf } from './io.js';
import { fileNames, monthlyFiles } from './monthly-files.js';
import { ASSURE_OPTIONS, type AssureOptionKey, type AssureOptions, type OptionSpec } from './assure-options.js';
import { asRecorded, countsUnlike, eachIsOne, PROVIDERS, type CreditResult, type GenericProvider, type InvoiceResult, type ProviderReader, type ProviderRun, type UsageResult } from './providers.js';
import { HubUploadError, hubRequest, hubTarget, redactSecrets } from './hub-client.js';

/**
 * `kirbege init` marks the values a person must fill in with `# PLACEHOLDER`. A run on them would price every
 * customer with a made-up price and report a wall of confirmed wrong-price findings, so it is refused until they go.
 *
 * A marked line counts only while it still holds what `init` wrote (a `your_...` name, the 0.01 price): once the
 * value is set, a comment left behind is only a comment.
 */
export function placeholdersLeft(path: string, file: TestFile): Array<{ l: string; n: number }> {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const asWritten = (l: string) => { const value = l.slice(0, l.search(/#\s*PLACEHOLDER\b/)); return /\byour_[a-z_]+\b/.test(value) || /unitPrice:\s*["']?0\.01["']?\s*[,}]?/.test(value); };
  const marked = lines.map((l, i) => ({ l, n: i + 1 })).filter(({ l }) => /#\s*PLACEHOLDER\b/.test(l) && asWritten(l));
  if (file.meter.eventName === 'your_event_name' && !marked.some(({ l }) => /eventName/.test(l))) {
    const n = lines.findIndex((l) => /eventName/.test(l)) + 1;
    marked.unshift({ l: lines[n - 1] ?? 'eventName: your_event_name', n });
  }
  return marked;
}

export function refusePlaceholders(path: string, file: TestFile): void {
  const marked = placeholdersLeft(path, file);
  if (marked.length === 0) return;
  throw new ConfigError(`${path} still has the values \`kirbege init\` left for you to fill in:\n${marked.map(({ l, n }) => `  line ${n}: ${l.trim()}`).join('\n')}\nSet each one (your meter's event name, your price, where the provider counts the usage). If your price really is 0.01, delete its "# PLACEHOLDER" comment.`);
}

/**
 * An export with a true/false column nothing reads, named like a mark for usage that is not billed (is_internal,
 * test): the run would price that usage as owed and say nothing. Read from the start of the file only, so a large
 * export is not read twice; `kirbege ledger check` reads all of it and counts the rows.
 */
export function unreadBillableFlagWarning(path: string, columns: TestFile['ledgerColumns'], config: string): string | undefined {
  try {
    const buf = Buffer.alloc(1 << 20);
    const fd = openSync(path, 'r');
    let n: number;
    try { n = readSync(fd, buf, 0, buf.length, 0); } finally { closeSync(fd); }
    const text = buf.subarray(0, n).toString('utf8');
    const head = n < buf.length ? text : text.slice(0, text.lastIndexOf('\n') + 1);
    const flag = checkLedger(head, basename(path), columns ? { columns } : {}).unreadBillableFlag;
    if (!flag) return undefined;
    const notBilled = flag.mapping.includes('not(');
    return `${basename(path)} has a column "${flag.column}" that nothing reads, so every row counts as billable. If it marks usage you ${notBilled ? 'do not bill' : 'bill'}, add ${flag.mapping} under ledgerColumns in ${basename(config)}: without it that usage reads as owed, and a customer billed for it is not found (kirbege ledger check counts the rows)`;
  } catch { return undefined; } // a hint only: the run itself reports a file it cannot read
}

/** Runs `kirbege assure` with the command line's options and resolves to the exit code. */
/**
 * Which customers one run covers, when customers have billing periods of their own (--customer-periods). With
 * `discover` the run stops once the invoices are read and hands them over, with the period it was asked for.
 */
interface CustomerScope {
  include?: Set<string>; exclude?: Set<string>;
  /** The run's period was read from the invoices and moved back to the minute: their own times are moved the same way. */
  wholeMinutes?: boolean;
  discover?: (invoices: NormalizedInvoice[], window: { start: string; end: string }, customers: string[]) => void;
}
interface PeriodGroup { start: string; end: string; customers: Set<string> }
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const floorMinute = (ms: number) => Math.floor(ms / 60_000) * 60_000;

/**
 * An invoice with its own period and its lines' moved back to the minute, as the run's period is. Left as they were,
 * the invoice before, which ends at 10:23:45, would reach 45 seconds into a run that starts at 10:23:00, and all of its
 * units would be added to this period's.
 */
function onWholeMinutes(inv: NormalizedInvoice): NormalizedInvoice {
  const floor = (p: { start: string; end: string }) => {
    const [s, e] = [Date.parse(p.start), Date.parse(p.end)];
    if (Number.isNaN(s) || Number.isNaN(e) || floorMinute(e) <= floorMinute(s) || (s % 60_000 === 0 && e % 60_000 === 0)) return p;
    return { start: isoSeconds(floorMinute(s)), end: isoSeconds(floorMinute(e)) };
  };
  return { ...inv, period: floor(inv.period), lines: inv.lines.map((l) => (l.period ? { ...l, period: floor(l.period) } : l)) };
}

/** `--customer-periods <file>`: a CSV with customer,start,end. */
function periodsFromFile(source: string): PeriodGroup[] {
  const { header: named, rows } = parseCustomerCsv(readText(source), source);
  const header = named.map((h) => h.toLowerCase());
  const at = { customer: header.indexOf('customer'), start: header.indexOf('start'), end: header.indexOf('end') };
  if (at.customer < 0 || at.start < 0 || at.end < 0) throw new ConfigError(`${source}: the first line must name the columns customer, start and end`);
  const groups = new Map<string, PeriodGroup>();
  const seen = new Set<string>();
  rows.forEach((cells, i) => {
    const [customer, start, end] = [cells[at.customer] ?? '', cells[at.start] ?? '', cells[at.end] ?? ''];
    const where = `${source}:${i + 2}`;
    if (!customer) throw new ConfigError(`${where}: no customer`);
    if (seen.has(customer)) throw new ConfigError(`${where}: ${customer} is listed twice; one period a customer for each run`);
    const [s, e] = [Date.parse(start), Date.parse(end)];
    if (!/[zZ]|[+-]\d\d:?\d\d$/.test(start) || !/[zZ]|[+-]\d\d:?\d\d$/.test(end) || Number.isNaN(s) || Number.isNaN(e)) throw new ConfigError(`${where}: start and end must be ISO-8601 times with a timezone (got ${start} and ${end})`);
    if (e <= s) throw new ConfigError(`${where}: the period's end must be after its start`);
    seen.add(customer);
    const key = `${s}/${e}`;
    const g = groups.get(key) ?? { start: isoSeconds(s), end: isoSeconds(e), customers: new Set<string>() };
    g.customers.add(customer);
    groups.set(key, g);
  });
  if (groups.size === 0) throw new ConfigError(`${source} lists no customer`);
  return [...groups.values()];
}

/**
 * `--customer-periods invoices`: each customer's period is the one their invoice bills usage for, of the periods that
 * ended inside the run's window (after its start, up to and including its end). Meter totals are read by whole
 * minutes, so a period that starts between two is moved back to the minute, as `scan` does. Customers with no
 * invoice in the window are reconciled over the window itself.
 */
function periodsFromInvoices(invoices: NormalizedInvoice[], window: { start: string; end: string }, customers: string[], io: Io): PeriodGroup[] {
  const [from, to] = [Date.parse(window.start), Date.parse(window.end)];
  const perCustomer = new Map<string, Map<string, { start: number; end: number }>>();
  for (const inv of invoices) {
    const usage = inv.lines.filter((l) => l.kind === 'usage');
    for (const p of usage.length ? usage.map((l) => l.period ?? inv.period) : []) {
      const [s, e] = [Date.parse(p.start), Date.parse(p.end)];
      if (Number.isNaN(s) || Number.isNaN(e) || e <= s || e <= from || e > to) continue;
      const mine = perCustomer.get(inv.customer) ?? new Map<string, { start: number; end: number }>();
      mine.set(`${s}/${e}`, { start: s, end: e });
      perCustomer.set(inv.customer, mine);
    }
  }
  const groups = new Map<string, PeriodGroup>([[`${from}/${to}`, { start: window.start, end: window.end, customers: new Set(['*']) }]]);
  const several: string[] = [];
  let moved = 0;
  for (const [customer, periods] of perCustomer) {
    const last = [...periods.values()].sort((a, b) => b.end - a.end)[0]!;
    if (periods.size > 1) several.push(customer);
    if (last.start % 60_000 !== 0 || last.end % 60_000 !== 0) moved++;
    const [s, e] = [floorMinute(last.start), floorMinute(last.end)];
    const g = groups.get(`${s}/${e}`) ?? { start: isoSeconds(s), end: isoSeconds(e), customers: new Set<string>() };
    g.customers.add(customer);
    groups.set(`${s}/${e}`, g);
  }
  if (several.length) io.stderr(`kirbege: note: ${several.length} ${several.length === 1 ? 'customer has' : 'customers have'} more than one billing period that ended in ${window.start} to ${window.end} (${several.slice(0, 5).join(', ')}${several.length > 5 ? ', …' : ''}): the last one is reconciled. Give a shorter --period for the others.\n`);
  if (moved) io.stderr(`kirbege: note: ${moved} ${moved === 1 ? 'customer\'s period does' : 'customers\' periods do'} not start and end on a whole minute; each was moved back to the minute, so usage in the boundary minutes can show as a small difference.\n`);
  // The window itself is for the customers with no invoice period: left out when the ledger has none such.
  if (customers.length && customers.every((c) => perCustomer.has(c)) && groups.get(`${from}/${to}`)!.customers.size === 1) groups.delete(`${from}/${to}`);
  return [...groups.values()];
}

const OUTPUT_NAMES = { output: 'Reports', markdown: 'Summaries', corrections: 'Corrections', evidence: 'Evidence' } as const;
const OUTPUT_KEYS = Object.keys(OUTPUT_NAMES) as (keyof typeof OUTPUT_NAMES)[];

/** Where the run writes, from the command line or the config's assure: section (a path there is beside the config). */
function configuredOutputs(cli: AssureCliOptions): Partial<Record<keyof typeof OUTPUT_NAMES, string>> {
  let file: Partial<Record<keyof typeof OUTPUT_NAMES, string>> = {};
  try { file = loadTestFile(cli.config, { recordingsOptional: true }).assure ?? {}; } catch { /* each run reports what is wrong with the file */ }
  return Object.fromEntries(OUTPUT_KEYS.flatMap((k) => {
    const path = cli[k] ?? besideConfig(cli.config, file[k]);
    return path === undefined ? [] : [[k, path]];
  }));
}

/**
 * `--customer-periods`: customers whose billing periods differ (each renews on the day they subscribed). The
 * customers are grouped by period and each group is reconciled in a run of its own, so every customer's usage is
 * compared inside their own period. Files are written once per period, with the period in the name.
 */
async function runPerCustomerPeriod(cliOpts: AssureCliOptions, io: Io, defaultConfig: string): Promise<number> {
  const source = cliOpts.customerPeriods!;
  const { customerPeriods: _source, ...rest } = cliOpts;
  let all: PeriodGroup[];
  if (source === 'invoices') {
    // A first pass reads the invoices for the window and stops there; nothing is written, printed or uploaded by it.
    let read: { invoices: NormalizedInvoice[]; window: { start: string; end: string }; customers: string[] } | undefined;
    let said = '';
    const { upload: _upload, uploadEvidence: _evidence, ...quietOpts } = rest;
    const code = await runAssure(quietOpts, { ...io, stdout: () => {}, stderr: (t) => { said += t; } }, defaultConfig, { discover: (invoices, window, customers) => { read = { invoices, window, customers }; } });
    if (!read) { io.stderr(said); return code === EXIT.ok ? EXIT.usage : code; }
    all = periodsFromInvoices(read.invoices, read.window, read.customers, io);
  } else {
    if (cliOpts.period !== undefined || cliOpts.start !== undefined || cliOpts.end !== undefined) throw new ConfigError('--customer-periods <file> gives each customer their period: leave out --period, --start and --end');
    all = periodsFromFile(source);
  }
  const listed = new Set(all.flatMap((g) => [...g.customers]).filter((c) => c !== '*'));
  // A period of "everyone else" with nobody else to cover is still run: customers the file or the invoices do not name are in it.
  const groups = all.filter((g) => g.customers.size > 0);
  const several = groups.length > 1;
  // report.json → report.2026-02-28_2026-03-31.json; a folder gets a folder inside it.
  const tag = (g: PeriodGroup) => `${g.start.slice(0, 10)}_${g.end.slice(0, 10)}`;
  const tags = groups.map(tag);
  const unique = (g: PeriodGroup) => (tags.filter((t) => t === tag(g)).length > 1 ? `${g.start.replace(/[:]/g, '')}_${g.end.replace(/[:]/g, '')}` : tag(g));
  const named = (path: string | undefined, g: PeriodGroup) => (path === undefined || !several ? path : /\.[^./\\]+$/.test(path) ? path.replace(/(\.[^./\\]+)$/, `.${unique(g)}$1`) : join(path, unique(g)));
  let worst: number = EXIT.ok;
  // From the command line or the config: a path set only in the config was given to every run, and each wrote over the last.
  const paths = configuredOutputs(cliOpts);
  const ordered = [...groups].sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  for (const g of ordered) {
    const everyoneElse = g.customers.has('*');
    const names = [...g.customers].filter((c) => c !== '*');
    const who = everyoneElse
      ? (source === 'invoices' ? `${names.length ? `${names.length} with an invoice for it, and ` : ''}every customer with no invoice period read` : `every customer not listed in ${basename(source)}${names.length ? ` and ${names.length} listed` : ''}`)
      : `${names.length} ${names.length === 1 ? 'customer' : 'customers'}`;
    if (several || source !== 'invoices') io.stderr(`\n══ Billing period ${g.start} to ${g.end} · ${who} ══\n`);
    // "Everyone else" is all but the customers listed under another period.
    const scope: CustomerScope = {
      ...(everyoneElse ? { exclude: new Set([...listed].filter((c) => !g.customers.has(c))) } : { include: new Set(names) }),
      ...(source === 'invoices' ? { wholeMinutes: true } : {}),
    };
    const { period: _period, ...run } = rest;
    const code = await runAssure({
      ...run, start: g.start, end: g.end,
      ...Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, named(path, g)])),
    }, io, defaultConfig, scope);
    if (code > worst) worst = code;
  }
  if (several) io.stderr(`\n${groups.length} billing periods reconciled, each customer in their own.${OUTPUT_KEYS.filter((k) => paths[k] !== undefined).map((k) => ` ${OUTPUT_NAMES[k]}: ${ordered.map((g) => named(paths[k], g)).join(', ')}.`).join('')}\n`);
  return worst;
}

/** A path written in the config: beside it, unless it is absolute. */
const besideConfig = (config: string, path: string | undefined) => (path === undefined || isAbsolute(path) ? path : join(dirname(config), path));

/** The config file's assure.customerPeriods, when the command line gives none; a file there is beside the config. */
function configuredCustomerPeriods(config: string): string | undefined {
  let value: string | undefined;
  try { value = (loadTestFile(config, { recordingsOptional: true }).assure as { customerPeriods?: string } | undefined)?.customerPeriods; } catch { return undefined; /* the run itself reports what is wrong with the file */ }
  return value === 'invoices' ? value : besideConfig(config, value);
}

export async function runAssure(cliOpts: AssureCliOptions, io: Io, _defaultConfig: string, scope?: CustomerScope): Promise<number> {
  if (!scope) {
    const wanted = cliOpts.customerPeriods ?? configuredCustomerPeriods(cliOpts.config);
    if (wanted !== undefined) return runPerCustomerPeriod({ ...cliOpts, customerPeriods: wanted }, io, _defaultConfig);
  }
  // Read before anything runs: a mistyped --limit found only when the report is printed would come after the files
  // are written and the report uploaded, and would then be told to the hub as a failed run.
  const perCause = parseLimit(cliOpts.limit);
  // With --upload, a run that fails before it can upload is reported to the hub, so the team hears about it.
  let hub = cliOpts.upload ? hubTarget(cliOpts.hubUrl, io.env ?? process.env) : undefined;
  let merged: RunOptions | undefined;
  try {
    let file = loadTestFile(cliOpts.config, { recordingsOptional: true });
    refusePlaceholders(cliOpts.config, file);
    const opts = mergeAssureOptions(cliOpts, file, nowOf(io));
    merged = opts;
    // A send log is judged by the rules of the provider it was sent to. With no meter.profile, that provider comes from
    // the recording, as for a scenario's eventsFile and the recorder; when it holds two, from this run's sources.
    if (opts.recording && !file.meter.profile) {
      const sent = [...new Set(opts.recordings.flatMap((f) => readRecording(f, opts.recordingSession ? { session: opts.recordingSession } : {})).map((e) => e.provider).filter((p): p is string => p !== undefined))];
      const chosen = sent.length === 1 ? sent[0]! : sent.length > 1 ? runProvider(file, opts) : undefined;
      if (chosen && (METER_PROFILE_NAMES as readonly string[]).includes(chosen)) file = { ...file, meter: { ...file.meter, profile: chosen as MeterProfile } };
    }
    if (!hub && opts.upload) hub = hubTarget(opts.hubUrl, io.env ?? process.env);
    if (opts.uploadEvidence && (!opts.upload || !opts.evidence)) throw new ConfigError('--upload-evidence needs --upload and --evidence <dir>: it stores the packs written there in the hub');
    const plans = Object.keys(file.plans);
    // Pricing by dimension (per model, per image type): each value has its own plan, from the file.
    const dim = file.dimension;
    if (dim && opts.customerPlans) throw new ConfigError('--customer-plans cannot be combined with dimension pricing yet');
    const planName = opts.plan ?? (plans.length === 1 ? plans[0]! : undefined);
    if (planName === undefined && !dim && plans.length === 0) {
      throw new ConfigError(`${basename(cliOpts.config)} defines no plan, and assure prices usage with one. Add your price under plans (https://kirbege.com/guides/config-reference/)${file.assure?.usage === 'stripe' || file.assure?.invoices === 'stripe' ? ', or import it: kirbege import --from stripe --plan <name>=price_...' : ''}`);
    }
    if (planName === undefined && !dim) {
      // With a file of customer plans the run still needs this one: it prices the customers the file leaves out.
      throw new ConfigError(`Several plans are defined (${plans.join(', ')}): set assure.plan in the config, or pass --plan. ${opts.customerPlans
        ? `It prices any customer that ${opts.customerPlans} does not list`
        : 'If customers are on different plans, also give assure.customerPlans a CSV of customer,plan'}`);
    }
    const period = { start: opts.start, end: opts.end };
    // A price change inside the period: usage is split by event time and each part priced with its own plan.
    let segments = file.priceChanges ? priceSegments(period, planName!, file.priceChanges) : null;
    if (segments && segments.length === 1) {
      // No change inside this period: the plan in force for all of it.
      if (!opts.plan) opts.plan = segments[0]!.plan;
      segments = null;
    }
    const effectivePlan = segments ? planName : opts.plan ?? planName;
    for (const named of [opts.usageFrom, opts.invoicesFrom]) if (removedProvider(named)) throw new ConfigError(`${removedProvider(named)}.`);
    if (opts.usageFrom && !isProviderId(opts.usageFrom)) throw new ConfigError(`--usage-from must be one of ${PROVIDER_IDS.join(', ')}`);
    if (opts.invoicesFrom && !isProviderId(opts.invoicesFrom)) throw new ConfigError(`--invoices-from must be one of ${PROVIDER_IDS.join(', ')}`);
    if (opts.providerUsage && opts.usageFrom) throw new ConfigError('use one source of provider usage: a file (--provider-usage) or a provider (--usage-from)');
    if (opts.invoices && opts.invoicesFrom) throw new ConfigError('use one source of invoices: a file (--invoices) or a provider (--invoices-from)');
    if (segments) {
      const cannot = [opts.usageFrom, opts.invoicesFrom].find((id) => id && !PROVIDERS[id].priceChanges);
      if (cannot) throw new ConfigError(`A price change inside the period is supported with ${PROVIDER_IDS.filter((id) => PROVIDERS[id].priceChanges).map((id) => PROVIDERS[id].label).join(', ')} and files; for ${PROVIDERS[cannot].label}, run each part with --start/--end.`);
      if (opts.providerUsage) throw new ConfigError('A price change inside the period needs what the provider counted per part: a --provider-usage file cannot be split. Run each part with --start/--end.');
    }
    // Only the columns the run reads: customer names, and the pricing dimension. Large exports stay small in memory.
    // Totals only (no send log, no split by price change; sum or count aggregation, with or without a pricing
    // dimension): rows are summed while reading, so memory follows customers × dimension values, not rows.
    // Anything that matches events one by one reads every row.
    const compact = !opts.recording && !opts.evidence && !file.priceChanges && ['sum', 'count'].includes(file.meter.aggregation ?? 'sum') && !opts.stripeMeterErrors
      ? { period: { start: opts.start, end: opts.end } } : undefined;
    // Exact repeats (same ID, customer, quantity and time) are counted once; a compact read counts them here.
    const ledgerDupes: NonNullable<LedgerParseOptions['duplicates']> = new Map();
    const dupesByValue: NonNullable<LedgerParseOptions['duplicatesByValue']> | undefined = dim ? { key: dim.key, values: new Map() } : undefined;
    const totals = { found: false };
    const seen = new Set<string>();
    const usage = opts.ledgers.flatMap((path) => parseLedgerFile(path, path, { ...(compact ? { compact, seen, duplicates: ledgerDupes, ...(dupesByValue ? { duplicatesByValue: dupesByValue } : {}) } : {}), totals, keepFields: [...LEDGER_NAME_COLUMNS, ...(dim ? [dim.key] : [])], ...(file.ledgerColumns ? { columns: file.ledgerColumns } : {}) }));
    // Warehouse totals (ledger export --totals) hold one line per customer: nothing in them can be matched event by event.
    if (totals.found && !compact) {
      const needs = [opts.recording && 'a send log (--recording)', opts.evidence && 'evidence packs (--evidence)', opts.stripeMeterErrors && 'Stripe\'s meter error reports', file.priceChanges && 'a price change inside the period', !['sum', 'count'].includes(file.meter.aggregation ?? 'sum') && `a meter that takes the ${file.meter.aggregation} value`].filter(Boolean);
      throw new ConfigError(`${fileNames(opts.ledgers)} holds totals per customer (ledger export --totals), and this run needs the usage rows: ${needs.join(', ')}. Run it on totals without ${needs.length === 1 ? 'that' : 'those'} first; then export the rows of the customers with findings (kirbege ledger export --customers-from <report.json>) and run again on them. That run says nothing for certain about a customer left out of the export: what the provider counted for them reads as not in your records, to investigate.`);
    }
    const env = io.env ?? process.env;
    // One Metronome client for the run, created on first use (only with --allow-live-read; reads only).
    let metronomeClient: MetronomeClient | undefined;
    const metronomeClientFor = () => (metronomeClient ??= makeMetronomeClient(io, Boolean(opts.allowLiveRead)));
    const metronomeMetric = opts.metronomeMetric ?? (dim ? Object.values(dim.plans).map((p) => file.plans[p]?.metronome?.billableMetric).find(Boolean) : file.plans[planName!]?.metronome?.billableMetric);
    const earlyWarnings: string[] = [];
    // A header and no rows is an export that returned nothing: possible, but far more often a wrong date or condition.
    if (usage.length === 0) earlyWarnings.push(`${fileNames(opts.ledgers)} has a header and no rows: the export returned nothing, so the provider's count and the invoices are compared with no usage at all. Check the export before acting on a finding.`);
    // Several meters on Metronome: each value's plan has its own billable metric, which may sum its own property.
    const dimMetrics = dim ? Object.values(dim.plans).map((p) => file.plans[p]?.metronome?.billableMetric) : [];
    const severalMetrics = Boolean(dim) && !opts.metronomeMetric && dimMetrics.every(Boolean) && new Set(dimMetrics).size === dimMetrics.length && dimMetrics.length > 1;
    let quantityProperties: Record<string, string> | undefined;
    if (opts.recording && !opts.quantityProperty && file.meter.profile === 'metronome' && severalMetrics && opts.usageFrom === 'metronome') {
      quantityProperties = {};
      for (const metric of dimMetrics as string[]) {
        const m = await fetchMetronomeMetric(metronomeClientFor(), metric);
        for (const t of m.eventTypes) if (m.quantityProperty) quantityProperties[t] = m.quantityProperty;
      }
    } else if (opts.recording && !opts.quantityProperty && file.meter.profile === 'metronome') {
      // A Metronome event carries its quantity in a property the billable metric names (its aggregation key).
      // Read it from the metric when the run reads Metronome anyway; otherwise say that each event counts as 1.
      const key = opts.usageFrom === 'metronome' && metronomeMetric ? await fetchMetronomeQuantityProperty(metronomeClientFor(), metronomeMetric) : null;
      if (key) opts.quantityProperty = key;
      else earlyWarnings.push('Metronome events in the recording are counted as 1 each: set --quantity-property to the property your billable metric sums (its aggregation key), or read usage from Metronome so Kirbege can take it from the metric.');
    }
    let submitted: SubmittedEvent[] | undefined;
    let byRecorder = false;
    if (opts.recording) {
      const recordingOpts = {
        ...(opts.customerKey ? { customerKey: opts.customerKey } : {}),
        ...(opts.valueKey ? { valueKey: opts.valueKey } : {}),
        ...(opts.quantityProperty ? { quantityProperty: opts.quantityProperty } : {}),
        ...(quantityProperties ? { quantityProperties } : {}),
        ...(dim ? { keepProperties: true } : {}),
        ...(opts.recordingSession ? { session: opts.recordingSession } : {}),
        keepRefused: true,
      };
      let recorded = opts.recordings.flatMap((f) => readRecording(f, recordingOpts));
      // An app that reports to two providers (during a migration, say) logs both in one file. One run applies one
      // provider's rules, so it reads that provider's requests and says which were left out.
      const providers = [...new Set(recorded.map((e) => e.provider).filter((p): p is string => p !== undefined))];
      if (providers.length > 1) {
        const mine = runProvider(file, opts);
        if (!providers.includes(mine)) throw new ConfigError(`${fileNames(opts.recordings)} holds requests for ${providers.join(' and ')}, and this run checks ${mine}: set meter.profile to the provider whose requests to read`);
        recorded = recorded.filter((e) => e.provider === undefined || e.provider === mine);
        earlyWarnings.push(`${fileNames(opts.recordings)} holds requests for ${providers.join(' and ')}: this run reads the ${mine} requests and leaves the others out (meter.profile chooses the provider; without one, --usage-from or --invoices-from).`);
      }
      submitted = submittedFromRecording(file, recorded, period, fileNames(opts.recordings), dim ? { dimensionKey: dim.key, dimensionValues: Object.keys(dim.plans) } : {});
      byRecorder = opts.recordings.length > 0 && opts.recordings.every((f) => writtenByRecorder(readText(f)));
    }
    let client: StripeClient | undefined;
    const stripeClient = () => (client ??= makeStripeClient(io, Boolean(opts.allowLiveRead)));
    // Customer mapping: everything is compared in your customer IDs; the provider is asked about its own.
    if (opts.customerMap && opts.stripeCustomerMetadata) throw new ConfigError('use --customer-map or --stripe-customer-metadata, not both');
    let customerMap: CustomerMap | undefined;
    if (opts.customerMap) customerMap = parseCustomerMap(readText(opts.customerMap), basename(opts.customerMap));
    else if (opts.stripeCustomerMetadata) customerMap = (await customerMapFromStripeMetadata(stripeClient(), opts.stripeCustomerMetadata)).map;
    const providerIdsSent = (submitted ?? []).map((e) => e.customer);
    if (customerMap && submitted) submitted = submitted.map((e) => ({ ...e, customer: appCustomer(customerMap, e.customer) }));
    // Stripe's own reports of events it refused: they replace Kirbege's prediction for those identifiers.
    let meterErrorNotes: ReturnType<typeof meterRejectionNotes> | undefined;
    if (opts.stripeMeterErrors) {
      let errors;
      if (opts.stripeMeterErrors === 'stripe') {
        // Read from the API (GET only): the meter's error reports since the period began.
        const c = stripeClient();
        const meters = opts.meter ? [opts.meter] : dim ? await Promise.all(Object.values(dim.plans).map((p) => meterForPlan(c, file, p))) : [await meterForPlan(c, file, planName!)];
        const fetched = await fetchStripeMeterErrors(c, meters, { since: opts.start });
        earlyWarnings.push(...fetched.warnings);
        errors = parseStripeMeterErrors(JSON.stringify(fetched.events), fetched.source);
      } else {
        try { errors = parseStripeMeterErrors(readText(opts.stripeMeterErrors), basename(opts.stripeMeterErrors)); }
        catch (err) { throw new ConfigError((err as Error).message); }
      }
      const match = submitted ? applyMeterRejections(submitted, errors) : null;
      if (match) submitted = match.submitted;
      meterErrorNotes = meterRejectionNotes(errors, match);
    }
    const ledgerCustomers = [...new Set(usage.filter((r) => r.billable !== false).map((r) => r.customer))];
    const unmappedCustomers = customerMap ? ledgerCustomers.filter((c) => !customerMap!.toProvider.has(c)) : [];
    const customers = (customerMap
      ? [...new Set([...ledgerCustomers.flatMap((c) => customerMap!.toProvider.get(c) ?? []), ...providerIdsSent])]
      : [...new Set([...ledgerCustomers, ...providerIdsSent])]).filter((c) => !c.startsWith('(')).sort();
    // Customers the provider bills on several subscriptions (or applications), each priced on its own.
    let billedApart: Record<string, { parts: string[]; counted?: Record<string, string> }> = {};
    const addParts = (parts: Record<string, string[]>, counted: Record<string, Record<string, string>> = {}) => {
      for (const [pc, ids] of Object.entries(parts)) {
        const c = customerMap ? appCustomer(customerMap, pc) : pc;
        const had = billedApart[c];
        const all = { parts: [...new Set([...(had?.parts ?? []), ...ids])], ...(counted[pc] ?? had?.counted ? { counted: counted[pc] ?? had!.counted! } : {}) };
        if (all.parts.length > 1 || had) billedApart[c] = all;
      }
    };
    const toApp = <T>(m: Record<string, T>) => (customerMap ? Object.fromEntries(Object.entries(m).map(([k, v]) => [appCustomer(customerMap, k), v])) : m);
    let metronome: { client: MetronomeClient; map: Record<string, string>; unresolved: Record<string, string> } | undefined;
    const metronomeAccess = async () => {
      if (!metronome) {
        const client = metronomeClientFor();
        io.stderr('Reading Metronome data, read-only (Kirbege cannot tell a sandbox token from a production one).\n');
        const resolved = await resolveMetronomeCustomers(client, customers);
        adapterWarnings.push(...resolved.warnings);
        metronome = { client, map: resolved.map, unresolved: resolved.unresolved };
      }
      return metronome;
    };
    const adapterWarnings: string[] = [...earlyWarnings];
    let providerTotals: Record<string, string> | undefined;
    // Stripe: each meter the totals were read from and over what, to read again after a subscription that ended inside
    // the period. `value` is the dimension's value or the price period, when usage is split by one.
    const stripeReads: { link: string; start: string; end: string; value?: string; customers?: string[] }[] = [];
    /** Where a run on one plan read what the provider counted: that plan's link, when the plans say it and no option does. */
    let readAt: { link: string; note?: string } | undefined;
    let providerAfterBillingEnded: Record<string, AfterBillingEnded> | undefined;
    let dimAfterBillingEnded: Record<string, Record<string, AfterBillingEnded>> | undefined;
    // Customers the provider could not be read for (unknown customer, no subscription, periods that do not line up):
    // unknown, never zero. Keyed like providerTotals until translated to your IDs below.
    let providerUnread: Record<string, string> = {};
    // When each customer's subscriptions ran, where that is not all of the period, by the provider that counts. Keyed alike.
    let providerSubscribedFor: Record<string, Period[]> = {};
    /** The meter that counts each customer, where their plans are counted by several. */
    let countedBy: Record<string, string> = {};
    /** Customers counted by a meter that does not say how it counts, and why that matters. Keyed like providerTotals. */
    let unitUnknown: Record<string, string> = {};
    let ones: boolean | undefined;
    const nameOf = (id: ProviderId, link: string) => `${PROVIDERS[id].label} ${PROVIDERS[id].linkNoun ? `${PROVIDERS[id].linkNoun[0]} ` : ''}${link}`;
    const onlyOnes = () => (ones ??= eachIsOne(usage));
    const ours = file.meter.aggregation ?? 'sum';
    const comparable = (read: UsageResult, link: string) => asRecorded(read, nameOf(opts.usageFrom!, link), ours, onlyOnes);
    const addTimes = (times: Record<string, Period[]> | undefined) => { for (const [c, p] of Object.entries(times ?? {})) (providerSubscribedFor[c] ??= []).push(...p); };
    let dimTotals: Record<string, Record<string, string>> | undefined;
    /** One meter counted every value or price period: one of them that agrees shows the unit of all. */
    let oneMeter = false;
    let providerSource: string | undefined;
    // One client per provider a run, made on first use: each says on stderr what it reads. Every client refuses
    // writes itself: the shared read-only client (these five, and Metronome's) and Stripe's.
    const genericClients = new Map<GenericProvider, ReturnType<NonNullable<(typeof PROVIDERS)[GenericProvider]['client']>>>();
    const genericClient = (kind: GenericProvider) => {
      const known = genericClients.get(kind);
      if (known) return known;
      const c = PROVIDERS[kind].client!(env, { ...(io.providerFetch ? { fetch: io.providerFetch } : {}), allowLiveRead: Boolean(opts.allowLiveRead) });
      io.stderr(`Reading ${PROVIDERS[kind].label} data${c.mode === 'test' ? ' (test data)' : ''}, read-only.\n`);
      genericClients.set(kind, c);
      return c;
    };
    const providerRun: ProviderRun = { file, customers, ...(io.now ? { now: io.now() } : {}), clients: { stripe: stripeClient, metronome: metronomeAccess, readOnly: genericClient } };
    const readers = new Map<ProviderId, ProviderReader>();
    const readerFor = (id: ProviderId) => {
      if (!readers.has(id)) readers.set(id, PROVIDERS[id].open(providerRun));
      return readers.get(id)!;
    };
    if (opts.providerUsage) {
      // What the provider counted, from a file: per customer, or per value and customer with the dimension's column.
      const rows = parseLedger(readText(opts.providerUsage), opts.providerUsage);
      if (dim) {
        dimTotals = {};
        for (const v of new Set(rows.map((r) => ledgerDimension(r, dim.key)))) dimTotals[v] = aggregateLedger(rows.filter((r) => ledgerDimension(r, dim.key) === v), 'sum');
      } else providerTotals = aggregateLedger(rows, 'sum');
      providerSource = basename(opts.providerUsage);
    } else if (opts.usageFrom) {
      // What the provider counted, read from it. One path for every provider (providers.ts): which link to read comes
      // from the plan, or from the option that names one for the run (--meter, --metronome-metric).
      const entry = PROVIDERS[opts.usageFrom];
      const reader = readerFor(opts.usageFrom);
      const named = entry.linkOption ? opts[entry.linkOption] : undefined;
      const noun = (n: number) => (entry.linkNoun ? `${entry.linkNoun[n === 1 ? 0 : 1]} ` : '');
      const note = (n: string | undefined) => ((n ?? entry.usageNote) ? ` (${n ?? entry.usageNote})` : '');
      const noLink = (): never => { throw new ConfigError(`Reading usage from ${entry.label} needs the plan to say where it is counted: ${entry.linkName}${entry.linkOption ? `, or ${ASSURE_OPTIONS[entry.linkOption].flag}` : ''}`); };
      // What each subscription counted, where the provider that counts is the one that bills, and by one read of the whole
      // period: with usage split by value or by a price change, only which ones there are.
      const own = !opts.invoicesFrom || opts.invoicesFrom === opts.usageFrom;
      const take = (found: UsageResult, link: string) => {
        const read = comparable(found, link);
        if (own) addParts(Object.fromEntries(Object.entries(read.parts ?? {}).map(([c, p]) => [c, Object.keys(p)])), dim || segments ? undefined : read.parts);
        adapterWarnings.push(...read.warnings);
        Object.assign(providerUnread, read.unread);
        Object.assign(unitUnknown, read.unitUnknown);
        addTimes(read.subscribed);
        return read;
      };
      if (segments) {
        // Each part of the period, read on its own: where its plan says the usage is counted (when the plan does not
        // say, where the run's plan or another part's does).
        const elsewhere = async () => {
          for (const plan of [planName!, ...segments!.map((g) => g.plan)]) {
            const link = await reader.usageLink(plan);
            if (link) return link;
          }
          return noLink();
        };
        dimTotals = {};
        const links: string[] = [];
        for (const g of segments) {
          const link = named ?? (await reader.usageLink(g.plan)) ?? (await elsewhere());
          links.push(link);
          if (opts.usageFrom === 'stripe') stripeReads.push({ link, start: g.start, end: g.end, value: g.label });
          dimTotals[g.label] = take(await reader.usage(link, { start: g.start, end: g.end }, {}), link).totals;
        }
        const unique = [...new Set(links)];
        oneMeter = unique.length === 1;
        providerSource = `${entry.label} ${noun(unique.length)}${unique.join(', ')}, per price period${reader.suffix()}`;
      } else if (dim) {
        // Pricing by dimension. When each value's plan names a link of its own, each is read on its own (several
        // meters); otherwise one link is grouped by the key, which only some providers can do. A link named for the
        // run is one link for every value, so it is grouped.
        const perValue: { value: string; link: string | undefined }[] = [];
        for (const [value, plan] of Object.entries(dim.plans)) perValue.push({ value, link: await reader.usageLink(plan) });
        const oneForAll = entry.groupsUsage ? named : undefined;
        const ownLinks = !oneForAll && perValue.every((v) => v.link) && new Set(perValue.map((v) => v.link)).size === perValue.length && (perValue.length > 1 || !entry.groupsLoneValue);
        if (ownLinks) {
          dimTotals = {};
          let readNote: string | undefined;
          for (const { value, link } of perValue) {
            const read = take(await reader.usage(link!, period, {}), link!);
            dimTotals[value] = read.totals;
            if (opts.usageFrom === 'stripe') stripeReads.push({ link: link!, ...period, value });
            readNote ??= read.note;
          }
          providerSource = `${entry.label} ${noun(perValue.length)}${perValue.map((v) => v.link).join(', ')}, one per ${dim.key}${reader.suffix()}${note(readNote)}`;
        } else if (!entry.groupsUsage) {
          throw new ConfigError(`${entry.label} usage cannot be grouped by ${dim.key}: give each plan in dimension.plans its own ${entry.linkName}, or pass what ${entry.label} counted per ${dim.key} with --provider-usage <file> (a ${dim.key} column)`);
        } else {
          const link = oneForAll ?? perValue.find((v) => v.link)?.link ?? noLink();
          const read = take(await reader.usage(link, period, { dimensionKey: dim.key, dimensionValues: Object.keys(dim.plans) }), link);
          dimTotals = read.byValue;
          oneMeter = true;
          // A customer who was read and used nothing is under no value: said as zero, or it would read as not known.
          const under = new Set(Object.values(read.byValue).flatMap((t) => Object.keys(t)));
          const anyValue = Object.keys(dim.plans)[0];
          if (anyValue !== undefined) for (const [c, u] of Object.entries(read.totals)) if (!under.has(c) && isZero(u)) dimTotals[anyValue] = { ...dimTotals[anyValue], [c]: '0' };
          providerSource = `${entry.label} ${noun(1)}${link}, grouped by ${dim.key}${reader.suffix()}${note(read.note)}`;
        }
      } else {
        const link = named ?? (await reader.usageLink(planName!)) ?? noLink();
        const read = take(await reader.usage(link, period, {}), link);
        providerTotals = read.totals;
        if (opts.usageFrom === 'stripe') stripeReads.push({ link, ...period });
        if (!named) readAt = { link, ...(read.note ? { note: read.note } : {}) };
        providerSource = `${entry.label} ${noun(1)}${link}${reader.suffix()}${note(read.note)}`;
      }
    }
    // Void ones are left out here already: their periods and plans are nobody's either (--customer-periods invoices).
    const inFile = opts.invoices ? invoicesOnce(parseInvoices(readText(opts.invoices), opts.invoices)) : undefined;
    let invoices = inFile?.invoices;
    adapterWarnings.push(...(inFile?.warnings ?? []));
    // Reports name their sources by file name only: an uploaded report should not carry local paths.
    let invoicesSource = opts.invoices ? basename(opts.invoices) : undefined;
    // Customers with an invoice for the period that the reader left out (a draft, one it could not read), and why.
    let invoicesHeldBack: Record<string, string> = {};
    const planOf: Record<string, string> = {};
    const planUnknown: Record<string, string> = {};
    let metronomeContracts: Record<string, MetronomeContract[]> | undefined;
    let contractsUnread: string[] = [];
    // Prepaid credit read from the provider (Stripe credit grants), unless --credits gives the balances.
    let providerCredits: CreditResult | undefined;
    let fetched: InvoiceResult | undefined;
    if (opts.invoicesFrom) {
      const reader = readerFor(opts.invoicesFrom);
      fetched = await reader.invoices(period, { split: Boolean(dim || segments), ...(dim ? { dimensionKey: dim.key } : {}) });
      invoices = fetched.invoices;
      invoicesHeldBack = { ...fetched.heldBack };
      invoicesSource = `${PROVIDERS[opts.invoicesFrom].label} invoices${reader.suffix()}`;
      adapterWarnings.push(...fetched.warnings);
      // The plan each customer's invoice bills, keyed by the ID the provider was asked about: translated to yours,
      // where the engine looks plans up. Pricing by dimension has a plan per value, not per customer.
      // Where the invoices do not settle it, nothing of theirs is priced as if it were known.
      if (!dim) Object.assign(planOf, toApp(fetched.customerPlans));
      if (!dim && !segments) Object.assign(planUnknown, toApp(fetched.priceUnknown ?? {}));
      addParts(fetched.parts ?? {});
    }
    if (opts.customerPlans) {
      const named = parseCustomerPlans(readText(opts.customerPlans), opts.customerPlans);
      Object.assign(planOf, named);
      for (const c of Object.keys(named)) delete planUnknown[c];
    }
    for (const [c, p] of Object.entries(planOf)) if (!(p in file.plans)) throw new ConfigError(`${c} is mapped to plan "${p}", which is not in ${opts.config} (plans: ${plans.join(', ')})`);
    // A customer on another plan than the run's is counted where that plan says: under the run's own link they would read
    // as having used nothing.
    if (opts.usageFrom && readAt && providerTotals) {
      const reader = readerFor(opts.usageFrom);
      const linkOf = new Map<string, string | undefined>();
      for (const p of plans) linkOf.set(p, Object.keys(planOf).length + Object.keys(planUnknown).length > 0 ? await reader.usageLink(p) : undefined);
      const places = new Set([...linkOf.values()].filter((l) => l !== undefined));
      const elsewhere = new Map<string, string[]>();
      for (const pc of customers) {
        const c = customerMap ? appCustomer(customerMap, pc) : pc;
        const link = planOf[c] === undefined ? undefined : linkOf.get(planOf[c]);
        if (link !== undefined && link !== readAt.link) elsewhere.set(link, [...(elsewhere.get(link) ?? []), pc]);
        else if (planUnknown[c] && places.size > 1) {
          delete providerTotals[pc];
          providerUnread[pc] ??= 'which plan they are on is not known, and the plans are counted in different places';
        }
      }
      for (const [link, group] of elsewhere) {
        const read = comparable(await reader.usage(link, period, { customers: group }), link);
        adapterWarnings.push(...read.warnings);
        for (const pc of group) { delete providerTotals[pc]; delete providerUnread[pc]; delete providerSubscribedFor[pc]; delete unitUnknown[pc]; }
        Object.assign(providerTotals, read.totals);
        Object.assign(unitUnknown, read.unitUnknown);
        Object.assign(providerUnread, read.unread);
        addTimes(read.subscribed);
        if (!opts.invoicesFrom || opts.invoicesFrom === opts.usageFrom) addParts(Object.fromEntries(Object.entries(read.parts ?? {}).map(([c, p]) => [c, Object.keys(p)])), read.parts);
        if (opts.usageFrom === 'stripe') stripeReads.push({ link, ...period, customers: group });
      }
      if (elsewhere.size > 0) {
        const moved = new Set([...elsewhere.values()].flat());
        countedBy = Object.fromEntries([...customers.map((pc) => [pc, readAt!.link]), ...[...elsewhere].flatMap(([link, group]) => group.map((pc) => [pc, link]))]) as Record<string, string>;
        for (const r of stripeReads) r.customers ??= customers.filter((c) => !moved.has(c));
        const entry = PROVIDERS[opts.usageFrom];
        const links = [readAt.link, ...elsewhere.keys()];
        const note = readAt.note ?? entry.usageNote;
        providerSource = `${entry.label} ${entry.linkNoun ? `${entry.linkNoun[1]} ` : ''}${links.join(', ')}, by the customer's plan${reader.suffix()}${note ? ` (${note})` : ''}`;
      }
    }
    addTimes(fetched?.subscribed);
    if (opts.invoicesFrom && opts.invoicesFrom !== opts.usageFrom && invoices?.some((i) => i.lines.some((l) => l.kind === 'usage' && l.quantity !== undefined))) {
      // The quantities on the invoices are what this provider counted, and its count was not read: its meter may take a
      // largest or a last value all the same.
      const [id, reader] = [opts.invoicesFrom, readerFor(opts.invoicesFrom)];
      const unlike = new Map<string, Promise<{ why: string; could?: string } | null>>();
      const look = async (plan: string) => {
        const link = await reader.usageLink(plan);
        if (link === undefined) return { why: `nothing says where ${PROVIDERS[id].label} counts what it bills on plan ${plan}, or how` };
        const found = countsUnlike(await reader.counts(link, period), nameOf(id, link), ours, onlyOnes);
        if (found?.could !== undefined) adapterWarnings.push(`${found.why}: the two numbers are not of one thing, so no difference from the invoices' quantities is confirmed.${found.could}`);
        return found;
      };
      for (const pc of customers) {
        const on = planOf[customerMap ? appCustomer(customerMap, pc) : pc];
        for (const plan of dim ? Object.values(dim.plans) : segments ? segments.map((g) => g.plan) : on ?? planName ? [(on ?? planName)!] : []) {
          if (!unlike.has(plan)) unlike.set(plan, look(plan));
          const found = await unlike.get(plan)!;
          if (found) unitUnknown[pc] ??= found.why;
        }
      }
    }
    if (opts.invoicesFrom && fetched && invoices) {
      const reader = readerFor(opts.invoicesFrom);
      if (reader.credits && !opts.credits && fetched.invoices.some((i) => i.lines.some((l) => l.kind === 'usage'))) {
        const got = await reader.credits(fetched, period);
        adapterWarnings.push(...got.warnings);
        providerCredits = { ...got, balances: toApp(got.balances) };
      }
      // A subscription that ended inside the period (a cancellation) bills usage up to its last line's end, and the
      // meter keeps counting after it (measured, docs/stripe-verification.md, W6). What it counted after that is read
      // on its own, so the invoice is compared with the count before the end. With usage split by value or by a price
      // change, each meter is read again over what is left of its own stretch. The end is the customer's, whatever the
      // value: a line of one value that stops while another is billed on is a price that was removed, not a cancellation.
      if (opts.invoicesFrom === 'stripe' && reader.usageFor && stripeReads.length > 0) {
        const periodStart = Date.parse(opts.start);
        // Each customer's latest usage line end, in one pass over the invoices (not one pass per customer).
        const lastEnd = new Map<string, number>();
        for (const i of invoices) {
          for (const l of i.lines) {
            if (l.kind !== 'usage' || !l.period) continue;
            const t = Date.parse(l.period.end);
            if (t > periodStart && t > (lastEnd.get(i.customer) ?? Number.NEGATIVE_INFINITY)) lastEnd.set(i.customer, t);
          }
        }
        const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
        for (const read of stripeReads) {
          const totals = read.value === undefined ? providerTotals : dimTotals?.[read.value];
          for (const customer of Object.keys(totals ?? {})) {
            if (read.customers && !read.customers.includes(customer)) continue;
            const latest = lastEnd.get(customer);
            if (latest === undefined) continue;
            const last = Math.ceil(latest / 60_000) * 60_000; // summaries are read by whole minutes
            if (last >= Date.parse(read.end)) continue;
            const start = last > Date.parse(read.start) ? iso(last) : read.start;
            const units = await reader.usageFor(read.link, customer, { start, end: read.end });
            // Kept when it is 0 too: the meter then counted nothing the last line does not cover.
            const after: AfterBillingEnded = { from: iso(last), units };
            if (read.value === undefined) (providerAfterBillingEnded ??= {})[customer] = after;
            // A part of the period says which stretch it counted: not "to the period's end".
            else ((dimAfterBillingEnded ??= {})[read.value] ??= {})[customer] = segments ? { ...after, counted: { start, end: read.end } } : after;
          }
        }
      }
    }
    if (opts.invoicesFrom === 'metronome') {
      // The customers' contracts: overrides change their price, prepaid commits and credits pay for their usage.
      const m = await metronomeAccess();
      const read = await fetchMetronomeContracts(m.client, m.map);
      metronomeContracts = read.contracts;
      contractsUnread = Object.keys(read.unread);
      if (contractsUnread.length) {
        const some = contractsUnread.slice(0, 3).join(', ') + (contractsUnread.length > 3 ? ` and ${contractsUnread.length - 3} more` : '');
        adapterWarnings.push(`Metronome contracts could not be read for ${contractsUnread.length} ${contractsUnread.length === 1 ? 'customer' : 'customers'} (${some}: ${read.unread[contractsUnread[0]!]}): a contract may override their price, so nothing priced with the plan is confirmed for them, and their commits and credits are not checked.`);
      }
    }
    let customerPlans: Record<string, { name: string; model: ReturnType<typeof resolvePlan> }> = Object.fromEntries(Object.entries(planOf).map(([c, p]) => [c, { name: p, model: resolvePlan(file, p) }]));
    // Metronome contracts: an override the engine can model becomes the customer's own plan; one it cannot makes their
    // price unknown, so it is never reported as a confirmed loss. Prepaid commits and credits become the balances the
    // invoices' credit lines are checked against (unless --credits gives them).
    let priceUnknown: Record<string, string> = { ...planUnknown };
    const contractCredits: Record<string, { balance: string; expiresAt?: string }> = {};
    const contractNotes: string[] = [];
    let overridden = 0;
    let commitments: Record<string, { id: string; name: string; amountMinor: number; termEnd: string; usedBeforeMinor: number; trueUpMinor: number | null; trueUpInvoice?: string; source: string }[]> = {};
    // A product's tags, read only when an override targets tags (one read per product).
    const usesTags = Object.values(metronomeContracts ?? {}).flat().some((k) => (k.overrides ?? []).some((o) => (o.applicable_product_tags ?? []).length || (o.override_specifiers ?? []).some((s) => ((s.product_tags as string[] | undefined) ?? []).length)));
    const tagsOf = new Map<string, string[]>();
    if (usesTags && metronome) {
      for (const p of new Set(Object.values(file.plans).map((x) => x.metronome?.product).filter((x): x is string => Boolean(x)))) {
        try { tagsOf.set(p, await fetchMetronomeProductTags(metronome.client, p)); } catch (err) { adapterWarnings.push(`Metronome product ${p}'s tags could not be read (${(err as Error).message}): overrides targeted by tags leave the price unknown.`); }
      }
    }
    // A split run (pricing by dimension, a price change in the period) has no single plan per customer: the contract is
    // read against every plan of the split. An override on any of them leaves the price unknown (the two are not
    // combined); commits and credits are checked when every plan's product reads them the same way.
    const splitPlans = dim ? [...new Set(Object.values(dim.plans))] : segments ? [...new Set(segments.map((g) => g.plan))] : null;
    for (const [pc, list] of Object.entries(metronomeContracts ?? {})) {
      const c = customerMap ? appCustomer(customerMap, pc) : pc;
      const otherCharges = (invoices ?? []).some((i) => i.customer === pc && i.lines.some((l) => (l.kind === 'other' || l.kind === 'base_fee' || l.kind === 'minimum') && l.amountMinor > 0));
      const invoiceIds = (invoices ?? []).filter((i) => i.customer === pc).map((i) => i.id);
      const base = planOf[c] ?? effectivePlan;
      const read = (splitPlans ?? [base!]).map((name) => {
        const model = resolvePlan(file, name);
        const product = file.plans[name]?.metronome?.product;
        return { name, model, terms: contractTerms(list, { period, ...(product ? { product } : {}), ...(product && tagsOf.has(product) ? { productTags: tagsOf.get(product)! } : {}), model, otherCharges, invoiceIds }) };
      });
      const unknown = read.find((r) => r.terms.priceUnknown)?.terms.priceUnknown;
      const override = read.find((r) => r.terms.usage);
      if (unknown) priceUnknown[c] = unknown;
      else if (override && splitPlans) priceUnknown[c] = `Metronome ${override.terms.label} with ${dim ? 'dimension pricing' : 'a price change in the period'}, which Kirbege does not combine`;
      else if (override) { customerPlans[c] = { name: `${override.name} with ${override.terms.label}`, model: { ...(override.terms.replacesAllowance ? withoutAllowance(override.model) : override.model), usage: override.terms.usage! } }; overridden++; }
      if (!opts.credits) {
        const notChecked = read.find((r) => r.terms.creditNotChecked)?.terms.creditNotChecked;
        if (notChecked) contractNotes.push(`Prepaid commits and credits for ${c}: ${notChecked}.`);
        else if (read[0]!.terms.credit) contractCredits[c] = read[0]!.terms.credit;
      }
      // A commitment on one product is read by that product's plan and declined by the others: kept once, and a
      // plan's "not checked" is only said for a commitment no plan read.
      const kept = new Map(read.flatMap((r) => r.terms.commitments ?? []).map((k) => [`${k.id}/${k.termEnd}`, k]));
      if (kept.size) commitments[c] = [...kept.values()].map((k) => ({ ...k, source: 'Metronome contract ledger' }));
      const declined = [...new Set(read.flatMap((r) => r.terms.commitmentNotChecked ?? []))].filter((n) => ![...kept.values()].some((k) => n.includes(`(${k.id})`)));
      if (declined.length) contractNotes.push(`Postpaid commitments for ${c}: ${declined[0]}.`);
    }
    // A contract that could not be read may hold an override: the list price is then not known to be the customer's.
    for (const pc of contractsUnread) {
      const c = customerMap ? appCustomer(customerMap, pc) : pc;
      priceUnknown[c] ??= 'their Metronome contracts could not be read, and one may override the price';
    }
    // Usage charged in a unit that is not money (a Metronome custom pricing unit): the plan's price is in the run's
    // currency, so nothing about this customer is priced with it. Quantities are still compared. Only the usage
    // the plans read (the lines kept as usage): another product's line in such a unit says nothing about their price.
    for (const i of invoices ?? []) {
      const unit = i.lines.find((l) => l.kind === 'usage' && l.amountUnit)?.amountUnit;
      const c = customerMap ? appCustomer(customerMap, i.customer) : i.customer;
      if (unit && !priceUnknown[c]) priceUnknown[c] = `the usage is charged in "${unit}", a custom pricing unit, not in money`;
    }
    // From here on every customer is named by your ID: the filters below compare these with the ledger's.
    if (customerMap) {
      if (providerTotals) providerTotals = toApp(providerTotals);
      if (providerAfterBillingEnded) providerAfterBillingEnded = toApp(providerAfterBillingEnded);
      if (dimAfterBillingEnded) dimAfterBillingEnded = Object.fromEntries(Object.entries(dimAfterBillingEnded).map(([v, t]) => [v, toApp(t)]));
      providerUnread = toApp(providerUnread);
      providerSubscribedFor = toApp(providerSubscribedFor);
      countedBy = toApp(countedBy);
      unitUnknown = toApp(unitUnknown);
      invoicesHeldBack = toApp(invoicesHeldBack);
      if (dimTotals) dimTotals = Object.fromEntries(Object.entries(dimTotals).map(([v, t]) => [v, toApp(t)]));
      if (invoices) invoices = invoices.map((inv) => ({ ...inv, customer: appCustomer(customerMap, inv.customer) }));
    }
    // Leaves customers out of the run, from everything it holds about them.
    const only = (keep: (customer: string) => boolean) => {
      const of = <T>(map: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(map).filter(([c]) => keep(c)));
      const kept = usage.filter((r) => keep(r.customer));
      usage.length = 0;
      for (const r of kept) usage.push(r);
      if (providerTotals) providerTotals = of(providerTotals);
      if (providerAfterBillingEnded) providerAfterBillingEnded = of(providerAfterBillingEnded);
      if (dimTotals) dimTotals = Object.fromEntries(Object.entries(dimTotals).map(([v, t]) => [v, of(t)]));
      if (dimAfterBillingEnded) dimAfterBillingEnded = Object.fromEntries(Object.entries(dimAfterBillingEnded).map(([v, t]) => [v, of(t)]));
      providerUnread = of(providerUnread);
      providerSubscribedFor = of(providerSubscribedFor);
      countedBy = of(countedBy);
      invoicesHeldBack = of(invoicesHeldBack);
      if (invoices) invoices = invoices.filter((i) => keep(i.customer));
      if (submitted) submitted = submitted.filter((e) => keep(e.customer));
      customerPlans = of(customerPlans);
      priceUnknown = of(priceUnknown);
      billedApart = of(billedApart);
      commitments = of(commitments);
      for (const repeats of [ledgerDupes, ...(dupesByValue?.values.values() ?? [])]) for (const c of [...repeats.keys()]) if (!keep(c)) repeats.delete(c);
    };
    // One currency per run: customers on plans in other currencies are left out, and the report says so.
    let defaultPlanName = effectivePlan;
    const currencyNotes: string[] = [];
    if (!dim && !segments) {
      const defaultCurrency = resolvePlan(file, effectivePlan!).currency;
      const currencies = [...new Set([defaultCurrency, ...Object.values(customerPlans).map((p) => p.model.currency)])];
      const chosen = opts.currency?.toLowerCase();
      if (currencies.length > 1 && !chosen) {
        throw new ConfigError(`Customers are on plans in ${currencies.map((c) => c.toUpperCase()).join(' and ')}. Reconcile one currency per run: ${currencies.map((c) => `--currency ${c}`).join(', then ')} (or assure.currency). With the hub, use one project per currency.`);
      }
      if (chosen && currencies.length > 0) {
        if (!currencies.includes(chosen)) throw new ConfigError(`--currency ${chosen}: no plan in this run is in ${chosen.toUpperCase()} (plans here: ${currencies.join(', ')})`);
        const keep = (c: string) => (customerPlans[c]?.model.currency ?? defaultCurrency) === chosen;
        // Everyone the run knows, not only who has usage: a customer found only in a send, a count or an invoice is on
        // the default plan too, and would be priced here in the other currency.
        const left = [...new Set([...usage.map((r) => r.customer), ...Object.keys(customerPlans), ...Object.keys(providerTotals ?? {}), ...Object.keys(providerUnread), ...Object.keys(invoicesHeldBack),
          ...(invoices ?? []).map((i) => i.customer), ...(submitted ?? []).map((e) => e.customer)])].filter((c) => !keep(c));
        if (left.length) {
          const otherCurrencies = [...new Set(left.map((c) => customerPlans[c]?.model.currency ?? defaultCurrency))];
          currencyNotes.push(`${left.length} customer${left.length === 1 ? '' : 's'} on ${otherCurrencies.map((c) => c.toUpperCase()).join('/')} plans: run again with ${otherCurrencies.map((c) => `--currency ${c}`).join(' or ')}.`);
          const leftSet = new Set(left);
          only((c) => !leftSet.has(c));
        }
        if (defaultCurrency !== chosen) defaultPlanName = Object.values(customerPlans)[0]?.name ?? effectivePlan;
      }
    }
    if (scope?.discover) {
      if (!invoices) throw new ConfigError('--customer-periods invoices reads each customer\'s period from their invoice: add --invoices (a file, stripe or metronome), or give the periods in a CSV with customer,start,end');
      scope.discover(invoices, period, [...new Set(usage.map((r) => r.customer))]);
      return EXIT.ok;
    }
    if (scope) {
      if (scope.wholeMinutes) invoices = invoices?.map(onWholeMinutes);
      // One period of --customer-periods: only its customers. The others are reconciled in their own period's run.
      only((c) => (scope.include ? scope.include.has(c) : !scope.exclude!.has(c)));
    }
    if (dim && invoices) {
      // Label invoice usage lines with their value: by the plan their price (Stripe) or product (Metronome)
      // belongs to, when that plan serves exactly one value.
      const valueOfPlan = new Map<string, string | null>();
      for (const [v, p] of Object.entries(dim.plans)) valueOfPlan.set(p, valueOfPlan.has(p) ? null : v);
      const planOfRef = new Map<string, string>();
      for (const [name, p] of Object.entries(file.plans)) {
        for (const id of PROVIDER_IDS) {
          const ref = PROVIDERS[id].invoiceRef(p);
          if (ref) planOfRef.set(ref, name);
        }
      }
      if (opts.invoicesFrom === 'stripe') for (const l of await resolvePlanLinks(stripeClient(), file)) planOfRef.set(l.usagePrice, l.plan);
      invoices = invoices.map((inv) => ({ ...inv, lines: inv.lines.map((l) => {
        if (l.kind !== 'usage' || l.dimension || !l.priceRef) return l;
        const v = valueOfPlan.get(planOfRef.get(l.priceRef) ?? '');
        return v ? { ...l, dimension: v } : l;
      }) }));
    }
    if (segments) {
      // Each record, request and invoice line belongs to the part its time falls in.
      // A row or request of another period gets a label no part has: the engine leaves both out, as it does without
      // a price change. A row with no time cannot be placed at all, and is never priced with a guess.
      const label = (t: string | undefined) => segmentOf(segments!, t)?.label ?? '(outside)';
      const undated = usage.filter((r) => r.billable !== false && r.count !== 0 && r.timestamp === undefined).reduce((n, r) => n + (r.count ?? 1), 0);
      if (undated > 0) throw new ConfigError(`${opts.ledgers.join(' and ')}: ${undated} ${undated === 1 ? 'row has' : 'rows have'} no timestamp, and priceChanges prices each row with the price in force at its time: add a timestamp column, or run without priceChanges`);
      for (const r of usage) r.fields = { ...(r.fields ?? {}), [PRICE_SEGMENT_KEY]: label(r.timestamp) };
      if (submitted) submitted = submitted.map((e) => ({ ...e, dimension: label(e.timestamp) }));
      // Usage lines of other periods (the next period's invoice, read within the grace window) are left out first,
      // as the engine leaves them out without a price change.
      const outside = (p: { start: string; end: string }) => Date.parse(p.end) <= Date.parse(period.start) || Date.parse(p.start) >= Date.parse(period.end);
      if (invoices) invoices = invoices.map((inv) => ({ ...inv, lines: inv.lines.filter((l) => !(l.kind === 'usage' && l.period && outside(l.period))).map((l) => {
        // A line that starts before the period and runs into it, or one that runs across a price change, belongs to no
        // one part: it is listed as not compared, and no part it reaches into reads as billed nothing.
        const first = l.kind === 'usage' && l.period ? segmentOf(segments!, l.period.start) : undefined;
        const part = first && Date.parse(l.period!.end) <= Date.parse(first.end) ? first.label : undefined;
        return part ? { ...l, dimension: part } : l;
      }) }));
    }
    // An earlier report (--previous): its statuses carry over, and its usage shows customers whose usage went quiet.
    let previousReport: AssuranceReport | undefined;
    if (opts.previous) {
      try {
        previousReport = JSON.parse(readText(opts.previous)) as AssuranceReport;
      } catch (err) {
        if (err instanceof ConfigError) throw err;
        throw new ConfigError(`${opts.previous}: not a JSON report (${(err as Error).message})`);
      }
      if (previousReport.version !== 1 || !Array.isArray(previousReport.discrepancies)) throw new ConfigError(`${opts.previous}: not a kirbege assure report`);
    }
    const repeatsOf = (of: NonNullable<LedgerParseOptions['duplicates']>) => Object.fromEntries([...of].map(([c, d]) => [c, { rows: d.rows, units: (file.meter.aggregation ?? 'sum') === 'count' ? String(d.rows) : d.quantity.toString() }]));
    // What each source looked for: the provider's reader, by the table, or the user's file.
    const usageSays = opts.providerUsage ? FILES_SAY.usage : opts.usageFrom ? PROVIDERS[opts.usageFrom].says.usage : undefined;
    const invoicesSay = opts.invoices ? FILES_SAY.invoices : opts.invoicesFrom ? PROVIDERS[opts.invoicesFrom].says.invoices : undefined;
    const common = {
      says: { ...(usageSays ? { usage: usageSays } : {}), ...(invoicesSay ? { invoices: invoicesSay } : {}) },
      period,
      aggregation: file.meter.aggregation ?? 'sum',
      usage,
      usageSource: fileNames(opts.ledgers),
      ...(Object.keys(providerUnread).length > 0 ? { providerUnread } : {}),
      ...(Object.keys(providerSubscribedFor).length > 0 ? { providerSubscribedFor } : {}),
      ...(Object.keys(countedBy).length > 0 ? { countedBy } : {}),
      ...(Object.keys(unitUnknown).length > 0 ? { unitUnknown } : {}),
      ...(submitted ? { submitted, submittedSource: fileNames(opts.recordings), ...(byRecorder ? { submittedByRecorder: true } : {}) } : {}),
      ...(invoices ? { invoices, invoicesSource: invoicesSource! } : {}),
      ...(Object.keys(invoicesHeldBack).length > 0 ? { invoicesHeldBack } : {}),
      ...(previousReport ? { previousUsage: { period: previousReport.period, source: basename(opts.previous!), usage: usageOfReport(previousReport) } } : {}),
      tolerance: opts.tolerance,
      criticalAmount: opts.criticalAmount,
      detectedAt: nowOf(io).toISOString(),
      // The provider's rules, for recovery deadlines and to say what a predicted drop rests on.
      rules: (() => {
        const meter = resolveMeter(file);
        // With no meter profile, name the provider the data was read from; Stripe only when nothing else says.
        const provider = runProvider(file, opts);
        return { provider, verified: provider === 'stripe', maxEventAgeDays: meter.maxEventAgeDays, cancelWindowHours: meter.cancelWindowHours, lateArrivalGraceSeconds: meter.lateArrivalGraceSeconds, lateEvents: meter.lateEvents, ...(meter.eventTimeWindow ? { eventTimeWindow: meter.eventTimeWindow } : {}),
          // A negative value corrects a meter that adds events up, where the provider subtracts it: named in the advice for an event counted in error.
          ...(meter.allowNegative && meter.aggregation === 'sum' && !meter.eventTimeWindow ? { negativeCorrection: true } : {}) };
      })(),
      ...(file.meter.unit ? { unit: file.meter.unit } : {}),
      ...(opts.customerTerms ? { customerTerms: parseCustomerTerms(readText(opts.customerTerms), opts.customerTerms), customerTermsSource: basename(opts.customerTerms) } : {}),
      ...(opts.credits ? { creditBalances: parseCredits(readText(opts.credits), opts.credits), creditBalancesSource: basename(opts.credits) }
        : Object.keys(contractCredits).length ? { creditBalances: contractCredits, creditBalancesSource: 'Metronome contracts' }
        : providerCredits && Object.keys(providerCredits.balances).length ? { creditBalances: providerCredits.balances, creditBalancesSource: providerCredits.source } : {}),
      ...(Object.keys(priceUnknown).length ? { priceUnknown } : {}),
      ...(Object.keys(billedApart).length ? { billedApart } : {}),
      ...(Object.keys(commitments).length ? { commitments } : {}),
      ...(customerMap ? { customersMapped: true } : {}),
      ...(customerMap?.names ? { customerNames: Object.fromEntries(customerMap.names) } : {}),
      ...(unmappedCustomers.length > 0 ? {
        unmapped: {
          customers: unmappedCustomers,
          provider: opts.stripeCustomerMetadata ? PROVIDERS.stripe.label : opts.usageFrom ? PROVIDERS[opts.usageFrom].label : opts.invoicesFrom ? PROVIDERS[opts.invoicesFrom].label : 'provider',
          source: customerMap!.source,
        },
      } : {}),
    };
    const splitBy = dim ?? (segments ? { key: PRICE_SEGMENT_KEY, plans: Object.fromEntries(segments.map((g) => [g.label, g.plan])) } : undefined);
    let report: AssuranceReport = splitBy ? reconcileRevenueByDimension({
      ...common,
      dimension: { key: splitBy.key, plans: Object.fromEntries(Object.entries(splitBy.plans).map(([v, p]) => [v, { name: p, model: resolvePlan(file, p) }])) },
      ...(dupesByValue?.values.size ? { ledgerDuplicates: Object.fromEntries([...dupesByValue.values].map(([v, of]) => [v, repeatsOf(of)])) } : {}),
      ...(dimTotals ? { providerTotals: dimTotals, providerSource: providerSource!, ...(oneMeter ? { oneMeter } : {}) } : {}),
      ...(dimAfterBillingEnded ? { providerAfterBillingEnded: dimAfterBillingEnded } : {}),
    }) : reconcileRevenue({
      // Everything both paths share comes from `common`, so a new input reaches both.
      ...common,
      ...(ledgerDupes.size > 0 ? { ledgerDuplicates: repeatsOf(ledgerDupes) } : {}),
      plan: { name: defaultPlanName!, model: resolvePlan(file, defaultPlanName!) },
      ...(providerTotals ? { providerTotals, providerSource: providerSource! } : {}),
      ...(providerAfterBillingEnded ? { providerAfterBillingEnded } : {}),
      ...(Object.keys(customerPlans).length > 0 ? { customerPlans } : {}),
    });
    report.warnings.push(...new Set(adapterWarnings), ...(opts.failOn === 'confirmed' ? neverFails([usageSays, invoicesSay], splitBy?.key, [...(defaultPlanName ? [{ name: defaultPlanName, model: resolvePlan(file, defaultPlanName) }] : []), ...Object.values(customerPlans)].filter((p) => pricedByVolume(p.model)).map((p) => p.name)) : []));
    if (customerMap?.withoutProvider?.length) {
      const w = customerMap.withoutProvider;
      report.warnings.push(`${w.length} ${w.length === 1 ? 'customer' : 'customers'} in ${customerMap.source} ${w.length === 1 ? 'has' : 'have'} no provider ID (${w.slice(0, 3).join(', ')}${w.length > 3 ? ', …' : ''}): any usage of theirs is reported as having no billing customer, to investigate`);
    }
    // Each Stripe invoice in the evidence links to the Stripe Dashboard, in the mode it was read in.
    if (opts.invoicesFrom === 'stripe') report = withStripeLinks(report, client?.mode === 'live-read' ? 'live' : 'test');
    if (segments && (opts.usageFrom === 'stripe' || opts.invoicesFrom === 'stripe')) {
      // Stripe bills each part before a price change when the change is made (verified, docs/stripe-verification.md).
      report = stripePriceChangeRecovery(report, segments, nowOf(io));
      report.compared.push('each part before a price change against what Stripe billed when the change was made (with prorations on, a line at the old price; with proration_behavior "none", nothing; usage for that part sent after the change is not billed; checked in test mode, 2026-12-05)');
    }
    if (!totals.found) report.warnings.push(...new Set(opts.ledgers.map((path) => unreadBillableFlagWarning(path, file.ledgerColumns, cliOpts.config)).filter((w): w is string => w !== undefined)));
    if (meterErrorNotes) { report.compared.push(meterErrorNotes.compared); report.warnings.push(...meterErrorNotes.warnings); }
    report.notChecked.push(...currencyNotes, ...contractNotes, ...(providerCredits?.notChecked ?? []));
    if (providerCredits && Object.keys(providerCredits.balances).length) {
      const n = Object.keys(providerCredits.balances).length;
      report.compared.push(`${providerCredits.source} for ${n} customer${n === 1 ? '' : 's'}: what their grants held when the invoices were finalized, against the credit on the invoices.`);
    }
    if (metronomeContracts && Object.keys(metronomeContracts).length) {
      const read = Object.keys(metronomeContracts).length;
      report.compared.push(`Metronome contracts for ${read} customer${read === 1 ? '' : 's'}: ${overridden} priced with a contract override, ${Object.keys(contractCredits).length} with prepaid commits and credits checked from the contract ledgers, ${Object.keys(commitments).length} with a postpaid commitment ending in the period (checked end to end in a Metronome sandbox, 2026-12-09)`);
    }
    let hold: Map<string, string> | undefined;
    if (hub && !opts.previous) {
      const statuses = await hubRequest(io, hub, 'GET', `/api/v1/statuses?start=${encodeURIComponent(opts.start)}&end=${encodeURIComponent(opts.end)}`) as Omit<AssuranceReport, 'discrepancies'> & { discrepancies?: (AssuranceReport['discrepancies'][number] & { hold?: string })[] };
      hold = new Map((statuses.discrepancies ?? []).flatMap((d) => (d.hold ? [[d.id, d.hold] as const] : [])));
      report = applyPreviousReport(report, { ...statuses, discrepancies: statuses.discrepancies ?? [] } as AssuranceReport);
    }
    if (previousReport) report = applyPreviousReport(report, previousReport);
    // When this period's invoice closes, what can still be fixed before it, and how fast events reach the provider.
    report.close = closeWindow(report, { rules: common.rules, ...(submitted ? { submitted } : {}), now: nowOf(io) });
    report.exposure = exposureFromReport(report, nowOf(io), common.rules.provider);
    report.coverage = coverageOf(report);
    report.audit = await auditFor(report, opts, file, { ...(providerTotals ? { providerTotals } : {}), ...(dimTotals ? { dimTotals } : {}), ...(invoices ? { invoices } : {}), ...(invoicesSource ? { invoicesSource } : {}) });
    if (opts.output) writeFileSync(opts.output, `${JSON.stringify(report, null, 2)}\n`);
    if (opts.markdown) writeFileSync(opts.markdown, formatAssuranceMarkdown(report));
    if (opts.corrections) io.stderr(writeCorrections(opts.corrections, report, file, usage, customerMap, { ...opts, ...(quantityProperties ? { quantityProperties } : {}), ...(hold ? { hold } : {}) }, nowOf(io)));
    const packs = opts.evidence ? writeEvidence(opts.evidence, report, file.meter.aggregation ?? 'sum', usage, invoices, submitted, opts.evidenceFor, nowOf(io)) : [];
    if (opts.evidence) io.stderr(`Evidence packs written to ${opts.evidence}: ${packs.length} customer${packs.length === 1 ? '' : 's'}, one Markdown file and one events CSV each.\n`);
    if (hub) {
      const up = await hubRequest(io, hub, 'POST', '/api/v1/reports', JSON.stringify(report)) as { runId: string; url: string; duplicate: boolean; new: number; newConfirmed: number; reopened?: number; awaitingApproval?: number };
      io.stderr(up.duplicate ? `Already uploaded: ${up.url}\n` : `Uploaded: ${up.url} (${up.new} new, ${up.newConfirmed} new confirmed${up.reopened ? `, ${up.reopened} reopened: marked fixed, but the bill is still wrong` : ''}${up.awaitingApproval ? `, ${up.awaitingApproval} settled in the previous report and waiting for a second approval in the hub` : ''})\n`);
      if (opts.uploadEvidence) {
        // One request per pack, so no request grows with the number of customers.
        let stored = 0;
        for (const p of packs) {
          const r = await hubRequest(io, hub, 'POST', `/api/v1/runs/${up.runId}/evidence`, JSON.stringify({ customer: p.customer, markdown: p.markdown, eventsCsv: p.eventsCsv, eventsSha256: p.eventsSha256 })) as { duplicate: boolean };
          if (!r.duplicate) stored++;
        }
        io.stderr(`Evidence packs stored in the hub: ${stored} new${packs.length - stored ? `, ${packs.length - stored} already there` : ''}.\n`);
      }
    }
    io.stdout(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatAssurance(report, {
      ...(opts.customer?.length ? { customers: opts.customer } : {}),
      ...(opts.summary ? { summaryOnly: true } : {}),
      perCause,
      next: nextSteps(report, opts, Boolean(hub)),
    }));
    const rank: Record<Confidence, number> = { confirmed: 0, potential: 1, investigate: 2 };
    const failOn = opts.failOn;
    const failing = failOn === 'never' ? 0 : report.discrepancies.filter((d) => (d.status === 'open' || d.status === 'investigating') && rank[d.confidence] <= rank[failOn]).length;
    // With findings below the bar as well, the line says how many of all it counts: "4 open findings" under a headline
    // of 5 discrepancies read as a finding gone missing.
    const openCount = report.discrepancies.filter((d) => d.status === 'open' || d.status === 'investigating').length;
    const counted = openCount > failing ? `${failing} of the ${openCount} open findings ${failing === 1 ? 'is' : 'are'}` : `${failing} open ${failing === 1 ? 'finding' : 'findings'}`;
    // Said in words, on standard error: a first run that ends with 1 otherwise reads as a crash, and it is the result.
    if (failing) io.stderr(`Exit code 1: ${counted} of ${failOn === 'confirmed' ? 'confirmed' : `at least ${failOn}`} confidence (failOn: ${failOn}). The run itself completed. failOn in ${basename(cliOpts.config)}, or --fail-on, sets what ends a run with 1.\n`);
    return failing ? EXIT.failed : EXIT.ok;
  } catch (err) {
    if (hub && !(err instanceof HubUploadError)) {
      const message = redactSecrets(`${(err as Error).name}: ${(err as Error).message}`).slice(0, 1000);
      try {
        await hubRequest(io, hub, 'POST', '/api/v1/failures', JSON.stringify({ message, ...(merged ? { start: merged.start, end: merged.end } : {}) }));
        io.stderr('Reported the failure to the hub.\n');
      } catch (reportErr) {
        io.stderr(`Could not report the failure to the hub: ${(reportErr as Error).message}\n`);
      }
    }
    throw err;
  }
}

/**
 * What `failOn: confirmed` cannot fail a run on, because nothing of it is ever confirmed (core's proof.ts, `reader` and
 * `pricing`): a scheduled job set so would stay green whatever the report holds.
 */
function neverFails(says: (SourceSays | undefined)[], splitBy: string | undefined, byVolume: string[]): string[] {
  const unlike = [...new Set(says.flatMap((s) => (typeof s?.tried === 'string' ? [s.tried] : [])))];
  const all = unlike.length ? unlike.join('; ') : splitBy !== undefined ? (splitBy === PRICE_SEGMENT_KEY ? 'the run is split at a price change' : `the run is split by ${splitBy}`) : undefined;
  const plans = [...new Set(byVolume)];
  if (all === undefined && plans.length === 0) return [];
  return [`failOn is "confirmed", and ${all !== undefined ? `nothing in this run is ever confirmed: ${all}. It ends with 0 whatever it finds` : `nothing about a customer priced by volume is ever confirmed (${plans.length === 1 ? 'plan' : 'plans'} ${plans.join(', ')}). It ends with 0 if that is all it finds`}. Set failOn: potential to be told.`];
}

/** `--limit`: findings per cause in the terminal, 20 unless set; 0 for all. */
function parseLimit(v: string | undefined): number {
  if (v === undefined) return 20;
  if (!/^\d+$/.test(v)) throw new ConfigError(`--limit must be a whole number (0 prints every finding), not "${v}"`);
  return Number(v);
}

/**
 * What to run next, from what this run found and what it did not write: at most three lines, none when nothing is
 * open. Each names a flag the run did not use, so a run that already writes everything prints nothing.
 */
export function nextSteps(report: AssuranceReport, opts: Pick<AssureOptions, 'corrections' | 'evidence' | 'output' | 'upload' | 'previous'>, uploading: boolean): string[] {
  const open = report.discrepancies.filter((d) => d.status === 'open' || d.status === 'investigating');
  if (open.length === 0) return [];
  const out: string[] = [];
  const confirmed = open.filter((d) => d.confidence === 'confirmed');
  if (confirmed.length && !opts.corrections) out.push(`--corrections corrections/   write what to send again, cancel or bill by hand for the ${confirmed.length} confirmed finding${confirmed.length === 1 ? '' : 's'} (files for you to review; nothing is sent)`);
  if (!opts.evidence) out.push('--evidence evidence/         one pack per customer with every event behind its findings, to check or share with that customer');
  if (!opts.output && !uploading) out.push('-o report.json               keep this report; the next run with --previous report.json keeps the statuses you set');
  else if (opts.output) out.push(`kirbege explain <id> -r ${opts.output}   one finding in full, with its evidence and the calculation`);
  if (!uploading && out.length < 3) out.push('--upload                     history, alerts and month-end sign-off in the hub (only the report is sent)');
  return out.slice(0, 3);
}

/** Streams a file through SHA-256: a large export never sits in memory. */
async function sha256File(path: string): Promise<{ sha256: string; bytes: number }> {
  const h = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) { h.update(chunk as Buffer); bytes += (chunk as Buffer).length; }
  return { sha256: h.digest('hex'), bytes };
}

/** Fingerprints every input of the run and records its parameters, for someone re-performing the report. */
async function auditFor(report: AssuranceReport, opts: RunOptions, file: TestFile, fetched: { providerTotals?: Record<string, string>; dimTotals?: Record<string, Record<string, string>>; invoices?: NormalizedInvoice[]; invoicesSource?: string }) {
  const inputs: AuditInput[] = [];
  const addFile = async (role: string, path: string | undefined, records?: number) => {
    if (!path || !existsSync(path)) return;
    const f = await sha256File(path);
    inputs.push({ role, source: basename(path), ...f, ...(records !== undefined ? { records } : {}) });
  };
  await addFile('config', opts.config);
  // The records of the run, with the one file that holds them all.
  for (const f of opts.ledgers) await addFile('usage export', f, opts.ledgers.length === 1 ? report.summary.ledgerRecords : undefined);
  for (const f of opts.recordings) await addFile('send log', f);
  await addFile('provider usage', opts.providerUsage);
  await addFile('invoices', opts.invoices, opts.invoices && fetched.invoices ? fetched.invoices.length : undefined);
  await addFile('customer map', opts.customerMap);
  await addFile('customer plans', opts.customerPlans);
  await addFile('agreed discounts', opts.customerTerms);
  await addFile('credit balances', opts.credits);
  if (opts.stripeMeterErrors && opts.stripeMeterErrors !== 'stripe') await addFile('Stripe meter error reports', opts.stripeMeterErrors);
  if (fetched.providerTotals && !opts.providerUsage) inputs.push(auditInputFromData('provider usage', report.sources.billed ?? 'provider API', fetched.providerTotals, Object.keys(fetched.providerTotals).length));
  if (fetched.dimTotals && !opts.providerUsage) inputs.push(auditInputFromData('provider usage by dimension', report.sources.billed ?? 'provider API', fetched.dimTotals));
  if (fetched.invoices && !opts.invoices) inputs.push(auditInputFromData('invoices', fetched.invoicesSource ?? 'provider API', fetched.invoices, fetched.invoices.length));
  return buildAudit(report, {
    version: VERSION, inputs,
    parameters: {
      period: `${report.period.start} to ${report.period.end}`, plan: report.plan, currency: report.currency,
      provider: file.meter.profile ?? 'generic',
      tolerance: opts.tolerance, failOn: opts.failOn, allowLiveRead: Boolean(opts.allowLiveRead),
      ...(file.dimension ? { dimension: file.dimension.key } : {}),
    },
  });
}

/** One evidence pack per customer (or the ones asked for): <customer>.md and <customer>-events.csv. */
function writeEvidence(dir: string, report: AssuranceReport, aggregation: 'sum' | 'count' | 'last', usage: LedgerRow[], invoices: NormalizedInvoice[] | undefined, submitted: SubmittedEvent[] | undefined, only: string[] | undefined, now: Date): EvidencePack[] {
  // Everyone the report says something about: a customer whose only usage is under a value with no plan has a
  // finding and no row among the customers reconciled.
  const known = new Set([...report.customers.map((c) => c.customer), ...report.discrepancies.filter((d) => d.category === 'unpriced_usage').map((d) => d.customer)]);
  const wanted = only?.length ? only : [...known];
  const missing = wanted.filter((c) => !known.has(c));
  if (missing.length) throw new ConfigError(`--evidence-for: no usage or billing for ${missing.join(', ')} in this period`);
  mkdirSync(dir, { recursive: true });
  const slugs = new Set<string>();
  const packs: EvidencePack[] = [];
  for (const customer of wanted) {
    const pack = buildEvidencePack({ report, customer, usage, aggregation, ...(invoices ? { invoices } : {}), ...(submitted ? { submitted } : {}), generatedAt: now.toISOString(), version: VERSION, minorUnitDigits: report.minorUnitDigits });
    let slug = pack.slug;
    for (let n = 2; slugs.has(slug); n++) slug = `${pack.slug}-${n}`;
    slugs.add(slug);
    writeFileSync(join(dir, `${slug}.md`), pack.markdown);
    writeFileSync(join(dir, `${slug}-events.csv`), pack.eventsCsv);
    packs.push(pack);
  }
  return packs;
}

/**
 * The provider a run is about, for its rules and the shape of corrections: the meter profile, else where the run
 * reads from (Chargebee has no profile), else Stripe.
 */
export function runProvider(file: TestFile, opts: Pick<AssureOptions, 'usageFrom' | 'invoicesFrom'>): string {
  return file.meter.profile ?? [opts.usageFrom, opts.invoicesFrom].find((id) => id && id !== 'stripe') ?? 'stripe';
}

/**
 * Writes the corrections pack (see core/corrections.ts) and checks the resend file against the provider's rules as
 * if it were sent now, so a pack that the provider would refuse (too old, past the invoice) says so up front.
 */
function writeCorrections(dir: string, report: AssuranceReport, file: TestFile, usage: LedgerRow[], customerMap: CustomerMap | undefined, opts: AssureOptions & { quantityProperties?: Record<string, string>; hold?: ReadonlyMap<string, string> }, now: Date): string {
  const provider = runProvider(file, opts);
  const pack = buildCorrections(report, {
    provider, eventName: file.meter.eventName, usage,
    ...(customerMap ? { toProvider: (c: string) => customerMap.toProvider.get(c) } : {}),
    ...(opts.customerKey ? { customerKey: opts.customerKey } : {}),
    ...(opts.valueKey ? { valueKey: opts.valueKey } : {}),
    ...(opts.quantityProperty ? { quantityProperty: opts.quantityProperty } : {}),
    ...(opts.quantityProperties ? { quantityProperties: opts.quantityProperties } : {}),
    aggregation: file.meter.aggregation ?? 'sum',
    ...(opts.hold ? { hold: opts.hold } : {}),
    ...((m) => (m === null ? {} : { maxIdLength: m }))(resolveMeter(file).maxIdLength),
    now: now.getTime(),
    // Orb's grace period for reporting usage is set per account: meter.maxEventAgeDays says yours (0.5 for 12 hours).
    ...(provider === 'orb' && file.meter.maxEventAgeDays !== undefined ? { orbGraceHours: file.meter.maxEventAgeDays * 24 } : {}),
  });
  mkdirSync(dir, { recursive: true });
  const files = { resend: 'resend.jsonl', cancel: 'cancel.jsonl', charges: 'charges.csv', backfill: 'backfill.jsonl', amend: 'amend.jsonl', preview: 'preview.jsonl' };
  writeFileSync(join(dir, files.resend), pack.resend.map((r) => `${r.line}\n`).join(''));
  writeFileSync(join(dir, files.cancel), pack.cancel.map((r) => `${r.line}\n`).join(''));
  writeFileSync(join(dir, files.charges), chargesCsv(pack));
  // The provider's own fixes, as files: written only for the provider they belong to.
  if (provider === 'orb') {
    writeFileSync(join(dir, files.backfill), pack.backfill.map((r) => `${r.line}\n`).join(''));
    writeFileSync(join(dir, files.amend), pack.amend.map((r) => `${r.line}\n`).join(''));
  }
  if (provider === 'metronome') writeFileSync(join(dir, files.preview), pack.preview.map((r) => `${r.line}\n`).join(''));
  let summary = correctionsSummary(pack, report, { provider, files });
  if (pack.resend.length) {
    // The provider's rules applied to the resend file, sent now: what it would count and what it would refuse.
    const sentAt = now.toISOString();
    const text = pack.resend.map((r) => JSON.stringify({ ...(JSON.parse(r.line) as object), sentAt })).join('\n');
    const recOpts = { ...(opts.customerKey ? { customerKey: opts.customerKey } : {}), ...(opts.valueKey ? { valueKey: opts.valueKey } : {}), ...(opts.quantityProperty ? { quantityProperty: opts.quantityProperty } : {}), ...(opts.quantityProperties ? { quantityProperties: opts.quantityProperties } : {}) };
    // One meter for each event name: each is checked by the same rules.
    const own = file.dimension?.key === 'event_name' ? file.dimension.plans : {};
    const events = parseRecording(text, files.resend, recOpts).map((e) => (Object.hasOwn(own, e.eventName) ? { ...e, eventName: file.meter.eventName } : e));
    // Only which of them would be billed is asked, which no plan decides: any will do, where the config has several.
    const checked = checkRecordedEvents(file, events, { plan: Object.keys(file.plans)[0]!, period: { start: opts.start, end: opts.end } });
    const refused = checked.notCounted.filter((n) => n.status !== 'counted');
    summary += refused.length
      ? `\nChecked against ${provider}'s rules as if sent now: ${refused.length} of ${pack.resend.length} would NOT be billed for this period:\n${refused.map((n) => `- ${n.id}: ${n.message}`).join('\n')}\n`
      : `\nChecked against ${provider}'s rules as if sent now: all ${pack.resend.length} would be billed for this period.\n`;
  }
  writeFileSync(join(dir, 'CORRECTIONS.md'), summary);
  const n = pack.resend.length + pack.cancel.length + pack.charges.length + pack.backfill.reduce((t, b) => t + b.events, 0) + pack.amend.length;
  return `Corrections pack: ${join(dir, 'CORRECTIONS.md')} (${n} correction${n === 1 ? '' : 's'}, ${pack.manual.length} by hand, ${pack.toConfirm.length} to confirm first; nothing was sent)\n`;
}

/**
 * Another address for a provider's API (STRIPE_API_URL, METRONOME_API_URL), as for Lago, Orb or OpenMeter: a proxy, or
 * a local stand-in in tests. Checked as the client checks it (https, or http to localhost only; no user name or
 * password), and only then said on stderr, so a run never reads from somewhere unexpected without a word. Only the host
 * is said: a path can hold a proxy's token.
 */
export function providerAddress(io: Io, provider: string, name: string): { baseUrl?: string } {
  const v = (io.env ?? process.env)[name]?.trim();
  if (!v) return {};
  const baseUrl = apiBase(provider, v, (m) => new ConfigError(`${name}: ${m}`));
  io.stderr(`Using ${provider} at ${new URL(baseUrl).origin} (${name}).\n`);
  return { baseUrl };
}

/** Stripe client from STRIPE_SECRET_KEY. Live keys need allowLiveRead and are GET-only (see StripeClient). */
export function makeStripeClient(io: Io, allowLiveRead: boolean): StripeClient {
  const env = io.env ?? process.env;
  const client = new StripeClient(env.STRIPE_SECRET_KEY ?? env.STRIPE_API_KEY, { ...(io.fetch ? { fetch: io.fetch } : {}), ...providerAddress(io, 'Stripe', 'STRIPE_API_URL'), allowLiveRead });
  if (client.mode === 'live-read') io.stderr('Reading LIVE Stripe data, read-only: only GET requests are sent.\n');
  return client;
}

/** Metronome client from METRONOME_API_TOKEN. Every token counts as live: it needs allowLiveRead (see MetronomeClient). */
export function makeMetronomeClient(io: Io, allowLiveRead: boolean): MetronomeClient {
  const env = io.env ?? process.env;
  return new MetronomeClient(env.METRONOME_API_TOKEN ?? env.METRONOME_BEARER_TOKEN, { ...(io.metronomeFetch ? { fetch: io.metronomeFetch } : {}), ...providerAddress(io, 'Metronome', 'METRONOME_API_URL'), allowLiveRead });
}

export type { AssureOptions } from './assure-options.js';

/** What the command line gives: everything optional, completed from the config's assure: section. */
export type AssureCliOptions = Partial<AssureOptions> & { config: string };

/** The options of one run, with the files a monthly ledger or send log ({month} in its path) is in for the period. */
type RunOptions = AssureOptions & { ledgers: string[]; recordings: string[] };

/** Fills the options from the config's `assure:` section (see ASSURE_OPTIONS); the command line wins. Paths are relative to the config. */
function mergeAssureOptions(cli: AssureCliOptions, file: TestFile, now: Date): RunOptions {
  const a = file.assure ?? {};
  const rel = (p: string | undefined) => besideConfig(cli.config, p);
  const fromConfig = a as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...cli };
  for (const [key, spec] of Object.entries(ASSURE_OPTIONS) as [AssureOptionKey, OptionSpec][]) {
    const onCli = cli[key];
    const inFile = fromConfig[key];
    switch (spec.config) {
      case 'path': merged[key] = onCli ?? (key === 'stripeMeterErrors' && inFile === 'stripe' ? 'stripe' : rel(inFile as string | undefined)); break;
      case 'value': merged[key] = onCli ?? inFile; break;
      case 'switch': merged[key] = Boolean(onCli || inFile); break;
      // Amounts stay strings: the engine reads them as decimals, never as floats.
      case 'amount': merged[key] = onCli ?? (inFile === undefined ? undefined : String(inFile)); break;
      case 'source': case 'customers': case 'cli': break;
    }
    if (merged[key] === undefined && spec.fallback !== undefined) merged[key] = spec.fallback;
  }
  // Composite config keys: where usage and invoices come from, and how customers are mapped. A source on the
  // command line replaces the config's source of the same layer.
  const fromSource = (x: typeof a.usage, kinds: { provider: AssureOptionKey; file: AssureOptionKey }) =>
    x === undefined ? {} : typeof x === 'string' ? { [kinds.provider]: x } : { [kinds.file]: rel(x.file) };
  const usageOnCli = cli.providerUsage !== undefined || cli.usageFrom;
  const invoicesOnCli = cli.invoices !== undefined || cli.invoicesFrom;
  if (!usageOnCli) Object.assign(merged, fromSource(a.usage, { provider: 'usageFrom', file: 'providerUsage' }));
  if (!invoicesOnCli) Object.assign(merged, fromSource(a.invoices, { provider: 'invoicesFrom', file: 'invoices' }));
  if (cli.customerMap === undefined && cli.stripeCustomerMetadata === undefined && a.customers) {
    if ('file' in a.customers) merged.customerMap = rel(a.customers.file);
    else merged.stripeCustomerMetadata = a.customers.stripeMetadata;
  }

  if (!merged.ledger) throw new ConfigError('No usage export: pass --ledger, or set assure.ledger in the config');
  // The period: --start and --end on the command line, or a named period from either side.
  if (cli.start !== undefined || cli.end !== undefined) {
    if (cli.start === undefined || cli.end === undefined) throw new ConfigError('--start and --end go together');
    // Only the command line's own --period conflicts: --start and --end override a period set in the config.
    if (cli.period !== undefined) throw new ConfigError('use --period or --start and --end, not both');
  } else {
    const spec = merged.period as string | undefined;
    if (!spec) throw new ConfigError('No period: pass --period last-month (or 2026-01, 2026-01-01..2026-02-01, ...), or set assure.period in the config');
    Object.assign(merged, resolvePeriod(spec, now, { graceSeconds: resolveMeter(file).lateArrivalGraceSeconds }));
  }
  // Monthly files written by the app: createUsageLedger({ file: 'logs/ledger-{month}.jsonl' }) and
  // createSendLog({ file: 'logs/usage-{month}.jsonl' }). Every month the period touches.
  const period = { start: merged.start as string, end: merged.end as string };
  merged.ledgers = monthlyFiles(merged.ledger as string, period, now, { option: '--ledger' });
  merged.recordings = typeof merged.recording === 'string' ? monthlyFiles(merged.recording, period, now, { option: '--recording', sends: true }) : [];
  return merged as unknown as RunOptions;
}

/** A plan's pricing without its free allowance and cap: for a rate that replaces the plan's and brings its own tiers. */
const withoutAllowance = ({ includedUnits: _i, maxBillableUnits: _m, ...model }: ReturnType<typeof resolvePlan>): ReturnType<typeof resolvePlan> => model;

/** `customer,discount_percent` CSV with a header row: each customer's agreed discount, 0 to 100. */
function parseCustomerTerms(text: string, source: string): Record<string, { discountPercent: string }> {
  const { header: named, rows } = parseCustomerCsv(text, source);
  const header = named.map((h) => h.toLowerCase());
  const ci = header.findIndex((h) => ['customer', 'customer_id'].includes(h));
  const di = header.findIndex((h) => ['discount_percent', 'discount'].includes(h));
  if (ci < 0 || di < 0) throw new ConfigError(`${source}: needs a header row with customer and discount_percent columns`);
  const out: Record<string, { discountPercent: string }> = {};
  rows.forEach((cells, i) => {
    const pct = cells[di] ?? '';
    if (!cells[ci] || !/^\d+(\.\d+)?$/.test(pct) || Number(pct) > 100) throw new ConfigError(`${source}: row ${i + 1} needs a customer and a discount_percent from 0 to 100 (got "${pct}")`);
    if (out[cells[ci]!]) throw new ConfigError(`${source}: ${cells[ci]} appears twice`);
    out[cells[ci]!] = { discountPercent: pct };
  });
  return out;
}

/** `customer,balance[,expires_at]` CSV: prepaid credit at the start of the period, in major units. */
function parseCredits(text: string, source: string): Record<string, { balance: string; expiresAt?: string }> {
  const { header: named, rows } = parseCustomerCsv(text, source);
  const header = named.map((h) => h.toLowerCase());
  const ci = header.findIndex((h) => ['customer', 'customer_id'].includes(h));
  const bi = header.findIndex((h) => ['balance', 'credit_balance', 'credit'].includes(h));
  const ei = header.findIndex((h) => ['expires_at', 'expires'].includes(h));
  if (ci < 0 || bi < 0) throw new ConfigError(`${source}: needs a header row with customer and balance columns (and optionally expires_at)`);
  const out: Record<string, { balance: string; expiresAt?: string }> = {};
  rows.forEach((cells, i) => {
    const balance = cells[bi] ?? '';
    if (!cells[ci] || !/^\d+(\.\d+)?$/.test(balance)) throw new ConfigError(`${source}: row ${i + 1} needs a customer and a balance of 0 or more, in major units (got "${balance}")`);
    const exp = ei >= 0 ? cells[ei] : undefined;
    if (exp && Number.isNaN(Date.parse(exp))) throw new ConfigError(`${source}: row ${i + 1}: expires_at "${exp}" is not a date`);
    if (out[cells[ci]!]) throw new ConfigError(`${source}: ${cells[ci]} appears twice`);
    out[cells[ci]!] = { balance, ...(exp ? { expiresAt: exp } : {}) };
  });
  return out;
}

/** `customer,plan` CSV with a header row. */
function parseCustomerPlans(text: string, source: string): Record<string, string> {
  const { header, rows } = parseCustomerCsv(text, source);
  const ci = header.findIndex((h) => ['customer', 'customer_id', 'stripe_customer_id'].includes(h));
  const pi = header.indexOf('plan');
  if (ci < 0 || pi < 0) throw new ConfigError(`${source}: needs a header row with customer and plan columns`);
  const out: Record<string, string> = {};
  rows.forEach((cells, i) => {
    if (!cells[ci] || !cells[pi]) throw new ConfigError(`${source}: row ${i + 1} has no customer or plan`);
    out[cells[ci]!] = cells[pi]!;
  });
  return out;
}
