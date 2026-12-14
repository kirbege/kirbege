/**
 * `kirbege assure`: gathers the four layers (your ledger, what was sent, what the provider counted, the
 * invoices) from files or provider APIs, reconciles them, and reports. Kept apart from the command wiring in
 * cli.ts: this is the product's main path.
 */
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { METER_PROFILE_NAMES, type MeterProfile, ConfigError, parseLedgerFile, priceSegments, segmentOf, stripePriceChangeRecovery, withStripeLinks, PRICE_SEGMENT_KEY, loadTestFile, resolvePlan, reconcileRevenue, reconcileRevenueByDimension, resolveMeter, resolvePeriod, parseCustomerMap, appCustomer, type CustomerMap, type TestFile, ledgerDimension, formatAssurance, formatAssuranceMarkdown, applyPreviousReport, submittedFromRecording, parseInvoices, type AssuranceReport, type Confidence, aggregateLedger, parseLedger, parseRecording, LEDGER_NAME_COLUMNS, buildCorrections, chargesCsv, correctionsSummary, checkRecordedEvents, closeWindow, exposureFromReport, coverageOf, parseStripeMeterErrors, applyMeterRejections, meterRejectionNotes, type LedgerRow, buildEvidencePack, type EvidencePack, type NormalizedInvoice, type SubmittedEvent, auditInputFromData, buildAudit, type AuditInput, type LedgerParseOptions } from '@kirbege/core';
import { contractTerms, fetchMetronomeContracts, fetchMetronomeProductTags, type MetronomeContract } from '@kirbege/metronome';
import { fetchMetronomeInvoices, fetchMetronomeMetric, fetchMetronomeQuantityProperty, fetchMetronomeUsage, fetchMetronomeUsageGrouped, MetronomeClient, metronomePlanLinks, resolveMetronomeCustomers } from '@kirbege/metronome';
import { customerMapFromStripeMetadata, fetchStripeMeterErrors, fetchStripeInvoices, resolvePlanLinks, fetchStripeMeterUsage, meterForPlan, StripeClient, stripeScaleWarnings, unknownStripeCustomer } from '@kirbege/stripe';

import { EXIT, readRecording, readText, VERSION, type Io, nowOf } from './io.js';
import { ASSURE_OPTIONS, type AssureOptionKey, type AssureOptions, type OptionSpec } from './assure-options.js';
import { GENERIC_PROVIDERS, isGenericProvider, PROVIDERS, usageLinkFor, type GenericProvider } from './providers.js';
import { HubUploadError, hubRequest, hubTarget, redactSecrets } from './hub-client.js';

/**
 * `kirbege init` marks the values a person must fill in with `# PLACEHOLDER`. A run on them would price every
 * customer with a made-up price and report a wall of confirmed wrong-price findings, so it is refused until they go.
 */
export function refusePlaceholders(path: string, file: TestFile): void {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const marked = lines.map((l, i) => ({ l, n: i + 1 })).filter(({ l }) => /#\s*PLACEHOLDER\b/.test(l));
  if (file.meter.eventName === 'your_event_name' && !marked.some(({ l }) => /eventName/.test(l))) {
    const n = lines.findIndex((l) => /eventName/.test(l)) + 1;
    marked.unshift({ l: lines[n - 1] ?? 'eventName: your_event_name', n });
  }
  if (marked.length === 0) return;
  throw new ConfigError(`${path} still has the values \`kirbege init\` left for you to fill in:\n${marked.map(({ l, n }) => `  line ${n}: ${l.trim()}`).join('\n')}\nSet each one (your meter's event name, your price, where the provider counts the usage) and delete its "# PLACEHOLDER" comment.`);
}

/** Runs `kirbege assure` with the command line's options and resolves to the exit code. */
/**
 * Which customers one run covers, when customers have billing periods of their own (--customer-periods). With
 * `discover` the run stops once the invoices are read and hands them over, with the period it was asked for.
 */
interface CustomerScope { include?: Set<string>; exclude?: Set<string>; discover?: (invoices: NormalizedInvoice[], window: { start: string; end: string }, customers: string[]) => void }
interface PeriodGroup { start: string; end: string; customers: Set<string> }
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

/** `--customer-periods <file>`: a CSV with customer,start,end. */
function periodsFromFile(source: string): PeriodGroup[] {
  const lines = readText(source).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const header = (lines.shift() ?? '').split(',').map((h) => h.trim().toLowerCase());
  const at = { customer: header.indexOf('customer'), start: header.indexOf('start'), end: header.indexOf('end') };
  if (at.customer < 0 || at.start < 0 || at.end < 0) throw new ConfigError(`${source}: the first line must name the columns customer, start and end`);
  const groups = new Map<string, PeriodGroup>();
  const seen = new Set<string>();
  lines.forEach((line, i) => {
    const cells = line.split(',').map((c) => c.trim());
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
  const minute = (ms: number) => Math.floor(ms / 60_000) * 60_000;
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
    const [s, e] = [minute(last.start), minute(last.end)];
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
  const ordered = [...groups].sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  for (const g of ordered) {
    const everyoneElse = g.customers.has('*');
    const names = [...g.customers].filter((c) => c !== '*');
    const who = everyoneElse
      ? (source === 'invoices' ? `${names.length ? `${names.length} with an invoice for it, and ` : ''}every customer with no invoice period read` : `every customer not listed in ${basename(source)}${names.length ? ` and ${names.length} listed` : ''}`)
      : `${names.length} ${names.length === 1 ? 'customer' : 'customers'}`;
    if (several || source !== 'invoices') io.stderr(`\n══ Billing period ${g.start} to ${g.end} · ${who} ══\n`);
    // "Everyone else" is all but the customers listed under another period.
    const scope: CustomerScope = everyoneElse ? { exclude: new Set([...listed].filter((c) => !g.customers.has(c))) } : { include: new Set(names) };
    const { period: _period, ...run } = rest;
    const code = await runAssure({
      ...run, start: g.start, end: g.end,
      ...(cliOpts.output !== undefined ? { output: named(cliOpts.output, g)! } : {}),
      ...(cliOpts.markdown !== undefined ? { markdown: named(cliOpts.markdown, g)! } : {}),
      ...(cliOpts.corrections !== undefined ? { corrections: named(cliOpts.corrections, g)! } : {}),
      ...(cliOpts.evidence !== undefined ? { evidence: named(cliOpts.evidence, g)! } : {}),
    }, io, defaultConfig, scope);
    if (code > worst) worst = code;
  }
  if (several) io.stderr(`\n${groups.length} billing periods reconciled, each customer in their own.${cliOpts.output ? ` Reports: ${ordered.map((g) => named(cliOpts.output, g)).join(', ')}.` : ''}\n`);
  return worst;
}

/** The config file's assure.customerPeriods, when the command line gives none; a file there is beside the config. */
function configuredCustomerPeriods(config: string): string | undefined {
  let value: string | undefined;
  try { value = (loadTestFile(config, { recordingsOptional: true }).assure as { customerPeriods?: string } | undefined)?.customerPeriods; } catch { return undefined; /* the run itself reports what is wrong with the file */ }
  return value === undefined || value === 'invoices' || isAbsolute(value) ? value : join(dirname(config), value);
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
  let merged: AssureOptions | undefined;
  try {
    let file = loadTestFile(cliOpts.config, { recordingsOptional: true });
    refusePlaceholders(cliOpts.config, file);
    const opts = mergeAssureOptions(cliOpts, file, nowOf(io));
    merged = opts;
    // A send log is judged by the rules of the provider it was sent to. With no meter.profile, that provider comes from
    // the recording, as for a scenario's eventsFile and the recorder; when it holds two, from this run's sources.
    if (opts.recording && !file.meter.profile) {
      const sent = [...new Set(readRecording(opts.recording, opts.recordingSession ? { session: opts.recordingSession } : {}).map((e) => e.provider).filter((p): p is string => p !== undefined))];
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
    if (planName === undefined && !dim) throw new ConfigError(`Several plans are defined (${plans.join(', ')}); choose one with --plan`);
    const period = { start: opts.start, end: opts.end };
    // A price change inside the period: usage is split by event time and each part priced with its own plan.
    let segments = file.priceChanges ? priceSegments(period, planName!, file.priceChanges) : null;
    if (segments && segments.length === 1) {
      // No change inside this period: the plan in force for all of it.
      if (!opts.plan) opts.plan = segments[0]!.plan;
      segments = null;
    }
    const effectivePlan = segments ? planName : opts.plan ?? planName;
    if (segments) {
      if (opts.usageFrom || opts.invoicesFrom) throw new ConfigError(`A price change inside the period is supported with Stripe, Metronome and files; for ${opts.usageFrom ?? opts.invoicesFrom}, run each part with --start/--end.`);
      if (opts.providerUsage) throw new ConfigError('A price change inside the period needs what the provider counted per part: a --provider-usage file cannot be split. Run each part with --start/--end.');
    }
    if ([opts.providerUsage, opts.stripeUsage, opts.metronomeUsage, opts.usageFrom].filter(Boolean).length > 1) throw new ConfigError('use one source of provider usage: a file, Stripe, Metronome or --usage-from');
    if ([opts.invoices, opts.stripeInvoices, opts.metronomeInvoices, opts.invoicesFrom].filter(Boolean).length > 1) throw new ConfigError('use one source of invoices: a file, Stripe, Metronome or --invoices-from');
    if (opts.usageFrom && !isGenericProvider(opts.usageFrom)) throw new ConfigError(`--usage-from must be one of ${GENERIC_PROVIDERS.join(', ')}`);
    if (opts.invoicesFrom && !isGenericProvider(opts.invoicesFrom)) throw new ConfigError(`--invoices-from must be one of ${GENERIC_PROVIDERS.join(', ')}`);
    // Only the columns the run reads: customer names, and the pricing dimension. Large exports stay small in memory.
    // Totals only (no send log, no split by price change; sum or count aggregation, with or without a pricing
    // dimension): rows are summed while reading, so memory follows customers × dimension values, not rows.
    // Anything that matches events one by one reads every row.
    const compact = !opts.recording && !opts.evidence && !file.priceChanges && ['sum', 'count'].includes(file.meter.aggregation ?? 'sum') && !opts.stripeMeterErrors
      ? { period: { start: opts.start, end: opts.end } } : undefined;
    // Exact repeats (same ID, customer, quantity and time) are counted once; a compact read counts them here.
    const ledgerDupes: NonNullable<LedgerParseOptions['duplicates']> = new Map();
    const totals = { found: false };
    const usage = parseLedgerFile(opts.ledger, opts.ledger, { ...(compact ? { compact, duplicates: ledgerDupes } : {}), totals, keepFields: [...LEDGER_NAME_COLUMNS, ...(dim ? [dim.key] : [])], ...(file.ledgerColumns ? { columns: file.ledgerColumns } : {}) });
    // Warehouse totals (ledger export --totals) hold one line per customer: nothing in them can be matched event by event.
    if (totals.found && !compact) {
      const needs = [opts.recording && 'a send log (--recording)', opts.evidence && 'evidence packs (--evidence)', opts.stripeMeterErrors && 'Stripe\'s meter error reports', file.priceChanges && 'a price change inside the period', !['sum', 'count'].includes(file.meter.aggregation ?? 'sum') && `a meter that takes the ${file.meter.aggregation} value`].filter(Boolean);
      throw new ConfigError(`${basename(opts.ledger)} holds totals per customer (ledger export --totals), and this run needs the usage rows: ${needs.join(', ')}. Run it on totals without ${needs.length === 1 ? 'that' : 'those'} first; then export the rows of the customers with findings (kirbege ledger export --customers-from <report.json>) and run again on them.`);
    }
    const env = io.env ?? process.env;
    // One Metronome client for the run, created on first use (only with --allow-live-read; reads only).
    let metronomeClient: MetronomeClient | undefined;
    const metronomeClientFor = () => (metronomeClient ??= makeMetronomeClient(io, Boolean(opts.allowLiveRead)));
    const metronomeMetric = opts.metronomeMetric ?? (dim ? Object.values(dim.plans).map((p) => file.plans[p]?.metronome?.billableMetric).find(Boolean) : file.plans[planName!]?.metronome?.billableMetric);
    const earlyWarnings: string[] = [];
    // Several meters on Metronome: each value's plan has its own billable metric, which may sum its own property.
    const dimMetrics = dim ? Object.values(dim.plans).map((p) => file.plans[p]?.metronome?.billableMetric) : [];
    const severalMetrics = Boolean(dim) && !opts.metronomeMetric && dimMetrics.every(Boolean) && new Set(dimMetrics).size === dimMetrics.length && dimMetrics.length > 1;
    let quantityProperties: Record<string, string> | undefined;
    if (opts.recording && !opts.quantityProperty && file.meter.profile === 'metronome' && severalMetrics && opts.metronomeUsage) {
      quantityProperties = {};
      for (const metric of dimMetrics as string[]) {
        const m = await fetchMetronomeMetric(metronomeClientFor(), metric);
        for (const t of m.eventTypes) if (m.quantityProperty) quantityProperties[t] = m.quantityProperty;
      }
    } else if (opts.recording && !opts.quantityProperty && file.meter.profile === 'metronome') {
      // A Metronome event carries its quantity in a property the billable metric names (its aggregation key).
      // Read it from the metric when the run reads Metronome anyway; otherwise say that each event counts as 1.
      const key = opts.metronomeUsage && metronomeMetric ? await fetchMetronomeQuantityProperty(metronomeClientFor(), metronomeMetric) : null;
      if (key) opts.quantityProperty = key;
      else earlyWarnings.push('Metronome events in the recording are counted as 1 each: set --quantity-property to the property your billable metric sums (its aggregation key), or read usage from Metronome so Kirbege can take it from the metric.');
    }
    let submitted;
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
      let recorded = readRecording(opts.recording, recordingOpts);
      // An app that reports to two providers (during a migration, say) logs both in one file. One run applies one
      // provider's rules, so it reads that provider's requests and says which were left out.
      const providers = [...new Set(recorded.map((e) => e.provider).filter((p): p is string => p !== undefined))];
      if (providers.length > 1) {
        const mine = runProvider(file, opts);
        if (!providers.includes(mine)) throw new ConfigError(`${basename(opts.recording)} holds requests for ${providers.join(' and ')}, and this run checks ${mine}: set meter.profile to the provider whose requests to read`);
        recorded = recorded.filter((e) => e.provider === undefined || e.provider === mine);
        earlyWarnings.push(`${basename(opts.recording)} holds requests for ${providers.join(' and ')}: this run reads the ${mine} requests and leaves the others out (meter.profile chooses the provider; without one, --usage-from or --invoices-from).`);
      }
      submitted = submittedFromRecording(file, recorded, period, basename(opts.recording), dim ? { dimensionKey: dim.key, dimensionValues: Object.keys(dim.plans) } : {});
    }
    let client: StripeClient | undefined;
    const stripeClient = () => (client ??= makeStripeClient(io, Boolean(opts.allowLiveRead)));
    const modeLabel = () => (client?.mode === 'live-read' ? 'LIVE, read-only' : 'test mode');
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
    const toApp = <T>(m: Record<string, T>) => (customerMap ? Object.fromEntries(Object.entries(m).map(([k, v]) => [appCustomer(customerMap, k), v])) : m);
    let metronome: { client: MetronomeClient; map: Record<string, string> } | undefined;
    const metronomeAccess = async () => {
      if (!metronome) {
        const client = metronomeClientFor();
        io.stderr('Reading Metronome data, read-only (Kirbege cannot tell a sandbox token from a production one).\n');
        const resolved = await resolveMetronomeCustomers(client, customers);
        adapterWarnings.push(...resolved.warnings);
        metronome = { client, map: resolved.map };
      }
      return metronome;
    };
    const adapterWarnings: string[] = [...earlyWarnings];
    let providerTotals: Record<string, string> | undefined;
    // Customers the provider could not be read for (unknown customer, no subscription, periods that do not line up):
    // unknown, never zero. Keyed like providerTotals until translated to your IDs below.
    let providerUnread: Record<string, string> = {};
    let dimTotals: Record<string, Record<string, string>> | undefined;
    let providerSource: string | undefined;
    if (segments && opts.metronomeUsage) {
      // What Metronome counted in each part, read per part.
      const metric = opts.metronomeMetric ?? file.plans[planName!]?.metronome?.billableMetric ?? segments.map((g) => file.plans[g.plan]?.metronome?.billableMetric).find(Boolean);
      if (!metric) throw new ConfigError('--metronome-usage needs a billable metric: --metronome-metric <id> or metronome: { billableMetric: ... } on the plan');
      const m = await metronomeAccess();
      dimTotals = {};
      for (const g of segments) dimTotals[g.label] = await fetchMetronomeUsage(m.client, metric, m.map, { start: g.start, end: g.end });
      providerSource = `Metronome billable metric ${metric}, per price period`;
    } else if (segments && opts.stripeUsage) {
      // What the Stripe meter counted in each part, read per part (each part's plan names its meter).
      const client = stripeClient();
      dimTotals = {};
      const meters: string[] = [];
      for (const g of segments) {
        const meter = opts.meter ?? (await meterForPlan(client, file, g.plan));
        meters.push(meter);
        const notFound: string[] = [];
        dimTotals[g.label] = await fetchStripeMeterUsage(client, meter, customers, g.start, g.end, notFound);
        if (notFound.length) adapterWarnings.push(unknownStripeCustomer([...new Set(notFound)]));
        for (const c of notFound) providerUnread[c] = 'no such Stripe customer';
      }
      providerSource = `Stripe meter${new Set(meters).size === 1 ? '' : 's'} ${[...new Set(meters)].join(', ')}, per price period (${modeLabel()})`;
    } else if (dim && opts.providerUsage) {
      dimTotals = {};
      const rows = parseLedger(readText(opts.providerUsage), opts.providerUsage);
      for (const v of new Set(rows.map((r) => ledgerDimension(r, dim.key)))) dimTotals[v] = aggregateLedger(rows.filter((r) => ledgerDimension(r, dim.key) === v), 'sum');
      providerSource = basename(opts.providerUsage);
    } else if (dim && opts.stripeUsage) {
      // One Stripe meter per value, found through each value's plan and its stripe price link.
      const client = stripeClient();
      dimTotals = {};
      const meters: string[] = [];
      for (const [value, plan] of Object.entries(dim.plans)) {
        const meter = await meterForPlan(client, file, plan);
        meters.push(meter);
        const notFound: string[] = [];
        dimTotals[value] = await fetchStripeMeterUsage(client, meter, customers, opts.start, opts.end, notFound);
        if (notFound.length) adapterWarnings.push(unknownStripeCustomer([...new Set(notFound)]));
        for (const c of notFound) providerUnread[c] = 'no such Stripe customer';
      }
      providerSource = `Stripe meters ${[...new Set(meters)].join(', ')} (${modeLabel()})`;
    } else if (dim && opts.metronomeUsage && severalMetrics) {
      // Several meters: each value's plan has a billable metric of its own (input and output tokens, requests).
      const m = await metronomeAccess();
      dimTotals = {};
      const metrics: string[] = [];
      for (const [value, plan] of Object.entries(dim.plans)) {
        const metric = file.plans[plan]!.metronome!.billableMetric!;
        metrics.push(metric);
        dimTotals[value] = await fetchMetronomeUsage(m.client, metric, m.map, period);
      }
      providerSource = `Metronome billable metrics ${metrics.join(', ')}, one per ${dim.key}`;
    } else if (dim && opts.metronomeUsage) {
      // One billable metric grouped by the dimension's key.
      const metric = opts.metronomeMetric ?? Object.values(dim.plans).map((p) => file.plans[p]?.metronome?.billableMetric).find(Boolean);
      if (!metric) throw new ConfigError('--metronome-usage needs a billable metric: --metronome-metric <id> or metronome: { billableMetric: ... } on a plan');
      const m = await metronomeAccess();
      dimTotals = await fetchMetronomeUsageGrouped(m.client, metric, m.map, period, dim.key, Object.keys(dim.plans));
      providerSource = `Metronome billable metric ${metric}, grouped by ${dim.key}`;
    } else if (opts.providerUsage) {
      providerTotals = aggregateLedger(parseLedger(readText(opts.providerUsage), opts.providerUsage), 'sum');
      providerSource = basename(opts.providerUsage);
    } else if (opts.stripeUsage) {
      const client = stripeClient();
      const meter = opts.meter ?? (await meterForPlan(client, file, planName!));
      const notFound: string[] = [];
      providerTotals = await fetchStripeMeterUsage(client, meter, customers, opts.start, opts.end, notFound);
      providerSource = `Stripe meter ${meter} (${modeLabel()})`;
      if (notFound.length) adapterWarnings.push(unknownStripeCustomer(notFound));
      for (const c of notFound) providerUnread[c] = 'no such Stripe customer';
    } else if (opts.metronomeUsage) {
      const metric = opts.metronomeMetric ?? file.plans[planName!]?.metronome?.billableMetric;
      if (!metric) throw new ConfigError('--metronome-usage needs a billable metric: --metronome-metric <id> or metronome: { billableMetric: ... } on the plan');
      const m = await metronomeAccess();
      providerTotals = await fetchMetronomeUsage(m.client, metric, m.map, period);
      providerSource = `Metronome billable metric ${metric}`;
    }
    // Lago, Orb, OpenMeter, Polar, Chargebee: keyed by your own customer IDs, read with GET only.
    const genericClients = new Map<GenericProvider, ReturnType<(typeof PROVIDERS)[GenericProvider]['client']>>();
    const genericClient = (kind: GenericProvider) => {
      const known = genericClients.get(kind);
      if (known) return known;
      const c = PROVIDERS[kind].client(env, { ...(io.providerFetch ? { fetch: io.providerFetch } : {}), allowLiveRead: Boolean(opts.allowLiveRead) });
      io.stderr(`Reading ${PROVIDERS[kind].label} data${c.mode === 'test' ? ' (test data)' : ''}, read-only.\n`);
      genericClients.set(kind, c);
      return c;
    };
    if (opts.usageFrom) {
      const kind = opts.usageFrom;
      const entry = PROVIDERS[kind];
      const now = io.now ? { now: io.now() } : {};
      const note = (n: string | undefined) => ((n ?? entry.usageNote) ? ` (${n ?? entry.usageNote})` : '');
      // Pricing by dimension: when each value's plan names its own metric (meter, item price), each is read on its
      // own; otherwise one metric is grouped by the key, which only some providers can do.
      const perValue = dim ? Object.entries(dim.plans).map(([value, plan]) => ({ value, link: file.plans[plan] ? entry.usageLink(file.plans[plan]!) : undefined })) : [];
      const ownLinks = perValue.length > 0 && perValue.every((v) => v.link) && new Set(perValue.map((v) => v.link)).size === perValue.length;
      if (dim && ownLinks) {
        dimTotals = {};
        const seen = new Set<string>();
        let readNote: string | undefined;
        for (const { value, link } of perValue) {
          const read = await entry.usage(genericClient(kind), link!, customers, period, now);
          for (const w of read.warnings) if (!seen.has(w)) { seen.add(w); adapterWarnings.push(w); }
          Object.assign(providerUnread, read.unread ?? {});
          dimTotals[value] = read.totals;
          readNote ??= read.note;
        }
        providerSource = `${entry.label} ${perValue.map((v) => v.link).join(', ')}, one per ${dim.key}${note(readNote)}`;
      } else if (dim && !entry.groupsUsage) {
        throw new ConfigError(`${entry.label} usage cannot be grouped by ${dim.key}: give each plan in dimension.plans its own ${entry.linkName}, or pass what ${entry.label} counted per ${dim.key} with --provider-usage <file> (a ${dim.key} column)`);
      } else {
        const link = usageLinkFor(kind, file, dim ? Object.values(dim.plans) : [planName!]);
        const read = await entry.usage(genericClient(kind), link, customers, period, { ...now, ...(dim ? { dimensionKey: dim.key } : {}) });
        adapterWarnings.push(...read.warnings);
        Object.assign(providerUnread, read.unread ?? {});
        if (dim) dimTotals = read.byValue; else providerTotals = read.totals;
        providerSource = `${entry.label} ${link}${dim ? `, grouped by ${dim.key}` : ''}${note(read.note)}`;
      }
    }
    let invoices = opts.invoices ? parseInvoices(readText(opts.invoices), opts.invoices) : undefined;
    // Reports name their sources by file name only: an uploaded report should not carry local paths.
    let invoicesSource = opts.invoices ? basename(opts.invoices) : undefined;
    const planOf: Record<string, string> = {};
    let metronomeContracts: Record<string, MetronomeContract[]> | undefined;
    if (opts.stripeInvoices) {
      const client = stripeClient();
      const fetched = await fetchStripeInvoices(client, customers, period, await resolvePlanLinks(client, file), dim || segments ? { dimensions: true } : {});
      invoices = fetched.invoices;
      invoicesSource = `Stripe invoices (${modeLabel()})`;
      adapterWarnings.push(...fetched.warnings);
      // Stripe's amounts are compared with the plan's as integers: a plan on another scale would be out by 10 or 100 times.
      adapterWarnings.push(...stripeScaleWarnings(file.plans));
      // Keyed by Stripe customer ID: translate to your IDs, like the invoices and totals.
      Object.assign(planOf, toApp(fetched.customerPlans));
    }
    if (opts.metronomeInvoices) {
      const m = await metronomeAccess();
      const fetched = await fetchMetronomeInvoices(m.client, m.map, period, metronomePlanLinks(file), dim ? { dimensionKey: dim.key } : {});
      invoices = fetched.invoices;
      invoicesSource = 'Metronome invoices';
      adapterWarnings.push(...fetched.warnings);
      // Keyed by the ID Metronome was asked about: translated to yours, where the engine looks plans up.
      Object.assign(planOf, toApp(fetched.customerPlans));
      // The customers' contracts: overrides change their price, prepaid commits and credits pay for their usage.
      try {
        metronomeContracts = (await fetchMetronomeContracts(m.client, m.map)).contracts;
      } catch (err) {
        adapterWarnings.push(`Metronome contracts could not be read (${(err as Error).message}): contract overrides, commits and credits are not checked, and a price a contract overrides shows up as a pricing difference.`);
      }
    }
    if (opts.invoicesFrom) {
      const kind = opts.invoicesFrom;
      const fetched = await PROVIDERS[kind].invoices(genericClient(kind), customers, period, file, dim ? { dimensionKey: dim.key } : {});
      invoices = fetched.invoices;
      invoicesSource = `${PROVIDERS[kind].label} invoices`;
      adapterWarnings.push(...fetched.warnings);
      if (!dim) Object.assign(planOf, toApp(fetched.customerPlans));
    }
    if (opts.customerPlans) Object.assign(planOf, parseCustomerPlans(readText(opts.customerPlans), opts.customerPlans));
    for (const [c, p] of Object.entries(planOf)) if (!(p in file.plans)) throw new ConfigError(`${c} is mapped to plan "${p}", which is not in ${opts.config} (plans: ${plans.join(', ')})`);
    let customerPlans: Record<string, { name: string; model: ReturnType<typeof resolvePlan> }> = Object.fromEntries(Object.entries(planOf).map(([c, p]) => [c, { name: p, model: resolvePlan(file, p) }]));
    // Metronome contracts: an override the engine can model becomes the customer's own plan; one it cannot makes their
    // price unknown, so it is never reported as a confirmed loss. Prepaid commits and credits become the balances the
    // invoices' credit lines are checked against (unless --credits gives them).
    const priceUnknown: Record<string, string> = {};
    const contractCredits: Record<string, { balance: string; expiresAt?: string }> = {};
    const contractNotes: string[] = [];
    let overridden = 0;
    const commitments: Record<string, { id: string; name: string; amountMinor: number; termEnd: string; usedBeforeMinor: number; trueUpMinor: number | null; trueUpInvoice?: string; source: string }[]> = {};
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
      else if (override) { customerPlans[c] = { name: `${override.name} with ${override.terms.label}`, model: { ...override.model, usage: override.terms.usage! } }; overridden++; }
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
        const left = [...new Set([...usage.map((r) => r.customer), ...Object.keys(customerPlans)])].filter((c) => !keep(c));
        if (left.length) {
          const otherCurrencies = [...new Set(left.map((c) => customerPlans[c]?.model.currency ?? defaultCurrency))];
          currencyNotes.push(`${left.length} customer${left.length === 1 ? '' : 's'} on ${otherCurrencies.map((c) => c.toUpperCase()).join('/')} plans: run again with ${otherCurrencies.map((c) => `--currency ${c}`).join(' or ')}.`);
          const leftSet = new Set(left);
          usage.splice(0, usage.length, ...usage.filter((r) => !leftSet.has(r.customer)));
          if (providerTotals) providerTotals = Object.fromEntries(Object.entries(providerTotals).filter(([c]) => !leftSet.has(c)));
          providerUnread = Object.fromEntries(Object.entries(providerUnread).filter(([c]) => !leftSet.has(c)));
          if (invoices) invoices = invoices.filter((i) => !leftSet.has(i.customer));
          if (submitted) submitted = submitted.filter((e) => !leftSet.has(e.customer));
          customerPlans = Object.fromEntries(Object.entries(customerPlans).filter(([c]) => !leftSet.has(c)));
        }
        if (defaultCurrency !== chosen) defaultPlanName = Object.values(customerPlans)[0]?.name ?? effectivePlan;
      }
    }
    if (customerMap) {
      if (providerTotals) providerTotals = toApp(providerTotals);
      providerUnread = toApp(providerUnread);
      if (dimTotals) dimTotals = Object.fromEntries(Object.entries(dimTotals).map(([v, t]) => [v, toApp(t)]));
      if (invoices) invoices = invoices.map((inv) => ({ ...inv, customer: appCustomer(customerMap, inv.customer) }));
    }
    if (scope?.discover) {
      if (!invoices) throw new ConfigError('--customer-periods invoices reads each customer\'s period from their invoice: add --invoices (a file, stripe or metronome), or give the periods in a CSV with customer,start,end');
      scope.discover(invoices, period, [...new Set(usage.map((r) => r.customer))]);
      return EXIT.ok;
    }
    if (scope) {
      // One period of --customer-periods: only its customers. The others are reconciled in their own period's run.
      const inScope = (c: string) => (scope.include ? scope.include.has(c) : !scope.exclude!.has(c));
      usage.splice(0, usage.length, ...usage.filter((r) => inScope(r.customer)));
      if (providerTotals) providerTotals = Object.fromEntries(Object.entries(providerTotals).filter(([c]) => inScope(c)));
      providerUnread = Object.fromEntries(Object.entries(providerUnread).filter(([c]) => inScope(c)));
      if (dimTotals) dimTotals = Object.fromEntries(Object.entries(dimTotals).map(([v, t]) => [v, Object.fromEntries(Object.entries(t).filter(([c]) => inScope(c)))]));
      if (invoices) invoices = invoices.filter((i) => inScope(i.customer));
      if (submitted) submitted = submitted.filter((e) => inScope(e.customer));
      customerPlans = Object.fromEntries(Object.entries(customerPlans).filter(([c]) => inScope(c)));
    }
    if (dim && invoices) {
      // Label invoice usage lines with their value: by the plan their price (Stripe) or product (Metronome)
      // belongs to, when that plan serves exactly one value.
      const valueOfPlan = new Map<string, string | null>();
      for (const [v, p] of Object.entries(dim.plans)) valueOfPlan.set(p, valueOfPlan.has(p) ? null : v);
      const planOfRef = new Map<string, string>();
      for (const [name, p] of Object.entries(file.plans)) {
        if (p.stripe?.price) planOfRef.set(p.stripe.price, name);
        if (p.metronome?.product) planOfRef.set(p.metronome.product, name);
        for (const ref of [p.lago?.billableMetric, p.orb?.billableMetric, p.openmeter?.feature ?? p.openmeter?.meter, p.polar?.price, p.chargebee?.itemPrice, p.threescale?.metric]) if (ref) planOfRef.set(ref, name);
      }
      if (opts.stripeInvoices) for (const l of await resolvePlanLinks(stripeClient(), file)) planOfRef.set(l.usagePrice, l.plan);
      invoices = invoices.map((inv) => ({ ...inv, lines: inv.lines.map((l) => {
        if (l.kind !== 'usage' || l.dimension || !l.priceRef) return l;
        const v = valueOfPlan.get(planOfRef.get(l.priceRef) ?? '');
        return v ? { ...l, dimension: v } : l;
      }) }));
    }
    if (segments) {
      // Each record, request and invoice line belongs to the part its time falls in.
      const label = (t: string | undefined) => segmentOf(segments!, t)?.label ?? '(outside)';
      for (const r of usage) r.fields = { ...(r.fields ?? {}), [PRICE_SEGMENT_KEY]: label(r.timestamp) };
      if (submitted) submitted = submitted.map((e) => ({ ...e, dimension: label(e.timestamp) }));
      // Usage lines of other periods (the next period's invoice, read within the grace window) are left out first,
      // as the engine leaves them out without a price change.
      const outside = (p: { start: string; end: string }) => Date.parse(p.end) <= Date.parse(period.start) || Date.parse(p.start) >= Date.parse(period.end);
      if (invoices) invoices = invoices.map((inv) => ({ ...inv, lines: inv.lines.filter((l) => !(l.kind === 'usage' && l.period && outside(l.period))).map((l) => (l.kind === 'usage' && l.period ? { ...l, dimension: label(l.period.start) } : l)) }));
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
    const common = {
      period,
      aggregation: file.meter.aggregation ?? 'sum',
      usage,
      usageSource: basename(opts.ledger),
      ...(Object.keys(providerUnread).length > 0 ? { providerUnread } : {}),
      ...(ledgerDupes.size > 0 ? { ledgerDuplicates: Object.fromEntries([...ledgerDupes].map(([c, d]) => [c, { rows: d.rows, units: (file.meter.aggregation ?? 'sum') === 'count' ? String(d.rows) : d.quantity.toString() }])) } : {}),
      ...(submitted ? { submitted, submittedSource: basename(opts.recording!) } : {}),
      ...(invoices ? { invoices, invoicesSource: invoicesSource! } : {}),
      ...(previousReport ? { previousUsage: { period: previousReport.period, source: basename(opts.previous!), usage: Object.fromEntries((previousReport.customers ?? []).map((c) => [c.customer, c.ledgerUsage])) } } : {}),
      tolerance: opts.tolerance,
      criticalAmount: opts.criticalAmount,
      detectedAt: nowOf(io).toISOString(),
      // The provider's rules, for recovery deadlines and to say what a predicted drop rests on.
      rules: (() => {
        const meter = resolveMeter(file);
        // With no meter profile, name the provider the data was read from; Stripe only when nothing else says.
        const provider = runProvider(file, opts);
        return { provider, verified: provider === 'stripe', maxEventAgeDays: meter.maxEventAgeDays, cancelWindowHours: meter.cancelWindowHours, lateArrivalGraceSeconds: meter.lateArrivalGraceSeconds, lateEvents: meter.lateEvents, ...(meter.eventTimeWindow ? { eventTimeWindow: meter.eventTimeWindow } : {}) };
      })(),
      ...(file.meter.unit ? { unit: file.meter.unit } : {}),
      ...(opts.customerTerms ? { customerTerms: parseCustomerTerms(readText(opts.customerTerms), opts.customerTerms), customerTermsSource: basename(opts.customerTerms) } : {}),
      ...(opts.credits ? { creditBalances: parseCredits(readText(opts.credits), opts.credits), creditBalancesSource: basename(opts.credits) } : Object.keys(contractCredits).length ? { creditBalances: contractCredits, creditBalancesSource: 'Metronome contracts' } : {}),
      ...(Object.keys(priceUnknown).length ? { priceUnknown } : {}),
      ...(Object.keys(commitments).length ? { commitments } : {}),
      ...(customerMap?.names ? { customerNames: Object.fromEntries(customerMap.names) } : {}),
      ...(unmappedCustomers.length > 0 ? {
        unmapped: {
          customers: unmappedCustomers,
          provider: opts.stripeUsage || opts.stripeInvoices || opts.stripeCustomerMetadata ? 'Stripe' : opts.metronomeUsage || opts.metronomeInvoices ? 'Metronome' : opts.usageFrom ? PROVIDERS[opts.usageFrom].label : opts.invoicesFrom ? PROVIDERS[opts.invoicesFrom].label : 'provider',
          source: customerMap!.source,
        },
      } : {}),
    };
    const splitBy = dim ?? (segments ? { key: PRICE_SEGMENT_KEY, plans: Object.fromEntries(segments.map((g) => [g.label, g.plan])) } : undefined);
    let report: AssuranceReport = splitBy ? reconcileRevenueByDimension({
      ...common,
      dimension: { key: splitBy.key, plans: Object.fromEntries(Object.entries(splitBy.plans).map(([v, p]) => [v, { name: p, model: resolvePlan(file, p) }])) },
      ...(dimTotals ? { providerTotals: dimTotals, providerSource: providerSource! } : {}),
    }) : reconcileRevenue({
      // Everything both paths share comes from `common`, so a new input reaches both.
      ...common,
      plan: { name: defaultPlanName!, model: resolvePlan(file, defaultPlanName!) },
      ...(providerTotals ? { providerTotals, providerSource: providerSource! } : {}),
      ...(Object.keys(customerPlans).length > 0 ? { customerPlans } : {}),
    });
    report.warnings.push(...new Set(adapterWarnings));
    // Each Stripe invoice in the evidence links to the Stripe Dashboard, in the mode it was read in.
    if (opts.stripeInvoices) report = withStripeLinks(report, client?.mode === 'live-read' ? 'live' : 'test');
    if (segments && (opts.stripeUsage || opts.stripeInvoices)) {
      // Stripe bills each part before a price change when the change is made (verified, docs/stripe-verification.md).
      report = stripePriceChangeRecovery(report, segments, nowOf(io));
      report.compared.push('each part before a price change against what Stripe billed when the change was made (with prorations on, a line at the old price; with proration_behavior "none", nothing; usage for that part sent after the change is not billed; checked in test mode, 2026-12-05)');
    }
    if (meterErrorNotes) { report.compared.push(meterErrorNotes.compared); report.warnings.push(...meterErrorNotes.warnings); }
    report.notChecked.push(...currencyNotes, ...contractNotes);
    if (metronomeContracts) {
      const read = Object.keys(metronomeContracts).length;
      report.compared.push(`Metronome contracts for ${read} customer${read === 1 ? '' : 's'}: ${overridden} priced with a contract override, ${Object.keys(contractCredits).length} with prepaid commits and credits checked from the contract ledgers, ${Object.keys(commitments).length} with a postpaid commitment ending in the period (checked end to end in a Metronome sandbox, 2026-12-09)`);
    }
    if (hub && !opts.previous) {
      const statuses = await hubRequest(io, hub, 'GET', `/api/v1/statuses?start=${encodeURIComponent(opts.start)}&end=${encodeURIComponent(opts.end)}`) as AssuranceReport;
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
    if (opts.corrections) io.stderr(writeCorrections(opts.corrections, report, file, usage, customerMap, opts, nowOf(io)));
    const packs = opts.evidence ? writeEvidence(opts.evidence, report, usage, invoices, submitted, opts.evidenceFor, nowOf(io)) : [];
    if (opts.evidence) io.stderr(`Evidence packs written to ${opts.evidence}: ${packs.length} customer${packs.length === 1 ? '' : 's'}, one Markdown file and one events CSV each.\n`);
    if (hub) {
      const up = await hubRequest(io, hub, 'POST', '/api/v1/reports', JSON.stringify(report)) as { runId: string; url: string; duplicate: boolean; new: number; newConfirmed: number; reopened?: number; awaitingApproval?: number };
      io.stderr(up.duplicate ? `Already uploaded: ${up.url}\n` : `Uploaded: ${up.url} (${up.new} new, ${up.newConfirmed} new confirmed${up.reopened ? `, ${up.reopened} reopened: marked fixed but still not billed` : ''}${up.awaitingApproval ? `, ${up.awaitingApproval} settled in the previous report and waiting for a second approval in the hub` : ''})\n`);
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
    const failing = failOn !== 'never' && report.discrepancies.some((d) => (d.status === 'open' || d.status === 'investigating') && rank[d.confidence] <= rank[failOn]);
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
async function auditFor(report: AssuranceReport, opts: AssureOptions, file: TestFile, fetched: { providerTotals?: Record<string, string>; dimTotals?: Record<string, Record<string, string>>; invoices?: NormalizedInvoice[]; invoicesSource?: string }) {
  const inputs: AuditInput[] = [];
  const addFile = async (role: string, path: string | undefined, records?: number) => {
    if (!path || !existsSync(path)) return;
    const f = await sha256File(path);
    inputs.push({ role, source: basename(path), ...f, ...(records !== undefined ? { records } : {}) });
  };
  await addFile('config', opts.config);
  await addFile('usage export', opts.ledger, report.summary.ledgerRecords);
  await addFile('send log', opts.recording);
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
function writeEvidence(dir: string, report: AssuranceReport, usage: LedgerRow[], invoices: NormalizedInvoice[] | undefined, submitted: SubmittedEvent[] | undefined, only: string[] | undefined, now: Date): EvidencePack[] {
  const known = new Set(report.customers.map((c) => c.customer));
  const wanted = only?.length ? only : [...known];
  const missing = wanted.filter((c) => !known.has(c));
  if (missing.length) throw new ConfigError(`--evidence-for: no usage or billing for ${missing.join(', ')} in this period`);
  mkdirSync(dir, { recursive: true });
  const slugs = new Set<string>();
  const packs: EvidencePack[] = [];
  for (const customer of wanted) {
    const pack = buildEvidencePack({ report, customer, usage, ...(invoices ? { invoices } : {}), ...(submitted ? { submitted } : {}), generatedAt: now.toISOString(), version: VERSION, minorUnitDigits: report.minorUnitDigits });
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
 * reads from (Chargebee and 3scale have no profile), else Stripe.
 */
export function runProvider(file: TestFile, opts: Pick<AssureOptions, 'usageFrom' | 'invoicesFrom' | 'metronomeUsage' | 'metronomeInvoices'>): string {
  return file.meter.profile ?? opts.usageFrom ?? opts.invoicesFrom ?? (opts.metronomeUsage || opts.metronomeInvoices ? 'metronome' : 'stripe');
}

/**
 * Writes the corrections pack (see core/corrections.ts) and checks the resend file against the provider's rules as
 * if it were sent now, so a pack that the provider would refuse (too old, past the invoice) says so up front.
 */
function writeCorrections(dir: string, report: AssuranceReport, file: TestFile, usage: LedgerRow[], customerMap: CustomerMap | undefined, opts: AssureOptions, now: Date): string {
  const provider = runProvider(file, opts);
  const pack = buildCorrections(report, {
    provider, eventName: file.meter.eventName, usage,
    ...(customerMap ? { toProvider: (c: string) => customerMap.toProvider.get(c) } : {}),
    ...(opts.customerKey ? { customerKey: opts.customerKey } : {}),
    ...(opts.valueKey ? { valueKey: opts.valueKey } : {}),
    ...(opts.quantityProperty ? { quantityProperty: opts.quantityProperty } : {}),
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
    const recOpts = { ...(opts.customerKey ? { customerKey: opts.customerKey } : {}), ...(opts.valueKey ? { valueKey: opts.valueKey } : {}), ...(opts.quantityProperty ? { quantityProperty: opts.quantityProperty } : {}) };
    const checked = checkRecordedEvents(file, parseRecording(text, files.resend, recOpts), { period: { start: opts.start, end: opts.end } });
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
 * a local stand-in in tests. The client checks it (https, or http to localhost only). Said on stderr when set, so a
 * run never reads from somewhere unexpected without a word.
 */
export function providerAddress(io: Io, provider: string, name: string): { baseUrl?: string } {
  const v = (io.env ?? process.env)[name]?.trim();
  if (!v) return {};
  io.stderr(`Using ${provider} at ${v} (${name}).\n`);
  return { baseUrl: v };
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

/** Fills the options from the config's `assure:` section (see ASSURE_OPTIONS); the command line wins. Paths are relative to the config. */
function mergeAssureOptions(cliIn: AssureCliOptions, file: TestFile, now: Date): AssureOptions {
  let cli = cliIn;
  const a = file.assure ?? {};
  const dir = dirname(cli.config);
  const rel = (p: string | undefined) => (p === undefined ? undefined : isAbsolute(p) ? p : join(dir, p));
  const fromConfig = a as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...cli };
  // One flag for every provider: --usage-from stripe is --stripe-usage (the older flags keep working).
  for (const [from, flags] of [['usageFrom', { stripe: 'stripeUsage', metronome: 'metronomeUsage' }], ['invoicesFrom', { stripe: 'stripeInvoices', metronome: 'metronomeInvoices' }]] as const) {
    const v = merged[from] as string | undefined;
    if (v === 'stripe' || v === 'metronome') { delete merged[from]; merged[flags[v]] = true; }
  }
  cli = merged as AssureCliOptions;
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
  const fromSource = (x: typeof a.usage, kinds: { stripe: AssureOptionKey; metronome: AssureOptionKey; generic: AssureOptionKey; file: AssureOptionKey }) =>
    x === undefined ? {} : x === 'stripe' ? { [kinds.stripe]: true } : x === 'metronome' ? { [kinds.metronome]: true } : typeof x === 'string' ? { [kinds.generic]: x } : { [kinds.file]: rel(x.file) };
  const usageOnCli = cli.providerUsage !== undefined || cli.stripeUsage || cli.metronomeUsage || cli.usageFrom;
  const invoicesOnCli = cli.invoices !== undefined || cli.stripeInvoices || cli.metronomeInvoices || cli.invoicesFrom;
  if (!usageOnCli) Object.assign(merged, fromSource(a.usage, { stripe: 'stripeUsage', metronome: 'metronomeUsage', generic: 'usageFrom', file: 'providerUsage' }));
  if (!invoicesOnCli) Object.assign(merged, fromSource(a.invoices, { stripe: 'stripeInvoices', metronome: 'metronomeInvoices', generic: 'invoicesFrom', file: 'invoices' }));
  if (cli.customerMap === undefined && cli.stripeCustomerMetadata === undefined && a.customers) {
    if ('file' in a.customers) merged.customerMap = rel(a.customers.file);
    else merged.stripeCustomerMetadata = a.customers.stripeMetadata;
  }

  if (!merged.ledger) throw new ConfigError('No usage export: pass --ledger, or set assure.ledger in the config');
  // The period: --start and --end on the command line, or a named period from either side.
  if (cli.start !== undefined || cli.end !== undefined) {
    if (cli.start === undefined || cli.end === undefined) throw new ConfigError('--start and --end go together');
    // Only the command line's own --period conflicts: --start and --end override a period set in the config.
    if (cliIn.period !== undefined) throw new ConfigError('use --period or --start and --end, not both');
  } else {
    const spec = merged.period as string | undefined;
    if (!spec) throw new ConfigError('No period: pass --period last-month (or 2026-01, 2026-01-01..2026-02-01, ...), or set assure.period in the config');
    Object.assign(merged, resolvePeriod(spec, now, { graceSeconds: resolveMeter(file).lateArrivalGraceSeconds }));
  }
  // A monthly send log (createSendLog({ file: 'logs/usage-{month}.jsonl' })): the period's month.
  if (typeof merged.recording === 'string') merged.recording = merged.recording.replace('{month}', (merged.start as string).slice(0, 7));
  // A monthly usage ledger written by the app (createUsageLedger({ file: 'logs/ledger-{month}.jsonl' })).
  if (typeof merged.ledger === 'string') merged.ledger = merged.ledger.replace('{month}', (merged.start as string).slice(0, 7));
  return merged as unknown as AssureOptions;
}

/** `customer,discount_percent` CSV with a header row: each customer's agreed discount, 0 to 100. */
function parseCustomerTerms(text: string, source: string): Record<string, { discountPercent: string }> {
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const header = rows.shift()?.split(',').map((h) => h.trim().replace(/^"|"$/g, '').toLowerCase());
  const ci = header?.findIndex((h) => ['customer', 'customer_id'].includes(h)) ?? -1;
  const di = header?.findIndex((h) => ['discount_percent', 'discount'].includes(h)) ?? -1;
  if (ci < 0 || di < 0) throw new ConfigError(`${source}: needs a header row with customer and discount_percent columns`);
  const out: Record<string, { discountPercent: string }> = {};
  rows.forEach((r, i) => {
    const cells = r.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    const pct = cells[di] ?? '';
    if (!cells[ci] || !/^\d+(\.\d+)?$/.test(pct) || Number(pct) > 100) throw new ConfigError(`${source}: row ${i + 1} needs a customer and a discount_percent from 0 to 100 (got "${pct}")`);
    if (out[cells[ci]!]) throw new ConfigError(`${source}: ${cells[ci]} appears twice`);
    out[cells[ci]!] = { discountPercent: pct };
  });
  return out;
}

/** `customer,balance[,expires_at]` CSV: prepaid credit at the start of the period, in major units. */
function parseCredits(text: string, source: string): Record<string, { balance: string; expiresAt?: string }> {
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const header = rows.shift()?.split(',').map((h) => h.trim().replace(/^"|"$/g, '').toLowerCase());
  const ci = header?.findIndex((h) => ['customer', 'customer_id'].includes(h)) ?? -1;
  const bi = header?.findIndex((h) => ['balance', 'credit_balance', 'credit'].includes(h)) ?? -1;
  const ei = header?.findIndex((h) => ['expires_at', 'expires'].includes(h)) ?? -1;
  if (ci < 0 || bi < 0) throw new ConfigError(`${source}: needs a header row with customer and balance columns (and optionally expires_at)`);
  const out: Record<string, { balance: string; expiresAt?: string }> = {};
  rows.forEach((r, i) => {
    const cells = r.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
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
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const header = rows.shift()?.split(',').map((h) => h.trim().replace(/^"|"$/g, ''));
  const ci = header?.findIndex((h) => ['customer', 'customer_id', 'stripe_customer_id'].includes(h)) ?? -1;
  const pi = header?.indexOf('plan') ?? -1;
  if (ci < 0 || pi < 0) throw new ConfigError(`${source}: needs a header row with customer and plan columns`);
  const out: Record<string, string> = {};
  rows.forEach((r, i) => {
    const cells = r.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    if (!cells[ci] || !cells[pi]) throw new ConfigError(`${source}: row ${i + 1} has no customer or plan`);
    out[cells[ci]!] = cells[pi]!;
  });
  return out;
}
