/**
 * `kirbege migrate compare`: the parallel-run check before switching billing providers. Reads one period's invoices
 * from the old provider and the new one (or from saved files), compares them customer by customer, and writes a
 * report finance can sign off. Read-only on both providers. Exit code 1 when the gate fails.
 */
import { PROVIDER_IDS, PROVIDER_NAMES, removedProvider } from '@kirbege/core';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Command } from 'commander';
import {
  compareDrills, compareMigration, ConfigError, drillParityPasses, formatDrillParity, formatDrillParityMarkdown, formatMigrationCsv, formatMigrationMarkdown, formatMigrationText, loadTestFile,
  parseInvoices, parseMigrationMap, resolvePeriod, toAppCustomers, type DrillParity, type DrillResult, type MigrationMap, type NormalizedInvoice, type TestFile,
} from '@kirbege/core';
import { fetchMetronomeInvoices, metronomePlanLinks, resolveMetronomeCustomers } from '@kirbege/metronome';
import { fetchStripeInvoices, resolvePlanLinks } from '@kirbege/stripe';
import { makeMetronomeClient, makeStripeClient } from './assure.js';
import { EXIT, readText, VERSION, type Io, nowOf } from './io.js';
import { isGenericProvider, PROVIDERS } from './providers.js';

const NAMED: readonly string[] = PROVIDER_IDS;
const labelOf = (side: string) => PROVIDER_NAMES[side] ?? basename(side);

interface Opts {
  from: string; to: string; map?: string; period?: string; start?: string; end?: string; config: string;
  tolerance?: string; toleranceMinor?: string; includeTax?: boolean; format: string; output?: string; saveInvoices?: string; allowLiveRead?: boolean;
  fromName?: string; toName?: string; drillFrom?: string; drillTo?: string; drillMap?: string; meter: string[];
}

/** A drill result from its --out folder or its drill.json. */
function loadDrill(raw: string, flag: string): DrillResult {
  const file = existsSync(raw) && statSync(raw).isDirectory() ? join(raw, 'drill.json') : raw;
  if (!existsSync(file)) throw new ConfigError(`${flag} ${raw}: no drill result there. Give the folder kirbege drill --out wrote, or its drill.json`);
  let r: DrillResult;
  try { r = JSON.parse(readText(file)) as DrillResult; } catch { throw new ConfigError(`${flag} ${file} is not JSON`); }
  if (!r || typeof r !== 'object' || !Array.isArray(r.runs) || typeof r.periodStart !== 'string' || typeof r.periodEnd !== 'string') throw new ConfigError(`${flag} ${file} is not a drill result (drill.json)`);
  if (r.runs[0]?.status !== 'baseline') throw new ConfigError(`${flag} ${file}: its baseline did not run, so there is nothing to compare`);
  return r;
}

/** Two drills compared, in your own customer IDs when a map is given. */
function drillParity(from: DrillResult, to: DrillResult, opts: { map?: MigrationMap; meter?: string[]; fromName?: string; toName?: string }): DrillParity {
  const meters = new Map<string, string>();
  for (const m of opts.meter ?? []) {
    const pair = /^([^=]+)=([^=]+)$/.exec(m);
    if (!pair) throw new ConfigError(`--meter is <old name>=<new name> (got "${m}")`);
    meters.set(pair[1]!.trim(), pair[2]!.trim());
  }
  const name = (given: string | undefined, r: DrillResult) => given ?? (r.provider ? PROVIDER_NAMES[r.provider] ?? r.provider : undefined);
  const fromLabel = name(opts.fromName, from);
  const toLabel = name(opts.toName, to);
  try {
    return compareDrills(from, to, {
      ...(opts.map ? { fromToApp: opts.map.fromToApp, toToApp: opts.map.toToApp } : {}), ...(meters.size ? { meters } : {}),
      // Two drills of the same provider (a rewrite, not a switch) need names that tell them apart.
      ...(fromLabel && fromLabel !== toLabel ? { fromLabel } : { fromLabel: 'the old reporting' }), ...(toLabel && fromLabel !== toLabel ? { toLabel } : { toLabel: 'the new reporting' }),
    });
  } catch (err) {
    throw new ConfigError((err as Error).message);
  }
}

export function registerMigrateCommand(program: Command, io: Io, defaultConfig: string, setCode: (c: number) => void): void {
  const migrate = program.command('migrate').description('Switching billing providers: compare both providers\' invoices before cutting over (migrate compare)');
  migrate
    .command('compare')
    .description('Compare one period\'s invoices from the old billing provider and the new one, customer by customer, and write a parity report. Read-only on both. Exit 1 if any customer differs beyond the tolerance or is billed by only one provider')
    .requiredOption('--from <source>', `the old provider (${NAMED.join(', ')}) or an invoices JSON file`)
    .requiredOption('--to <source>', 'the new provider, or an invoices JSON file')
    .option('--map <file>', 'CSV with customer,from,to (your ID, the old provider\'s, the new one\'s), and optionally name. Needed to read a provider; a side left empty means "not on that provider"')
    .option('--period <period>', 'YYYY-MM, last-month, this-month (default: last-month)')
    .option('--start <iso>', 'period start (with --end, instead of --period)')
    .option('--end <iso>', 'period end, exclusive')
    .option('-c, --config <file>', 'optional config: its plans label invoice lines as usage or base fee', defaultConfig)
    .option('--tolerance <percent>', 'allowed difference per customer, as a percentage of the old amount (default 0: exact)')
    .option('--tolerance-minor <n>', 'allowed difference per customer in minor units, e.g. 1 for a cent of rounding (default 0)')
    .option('--include-tax', 'compare tax too (default: shown, not compared)')
    .option('-f, --format <format>', 'text, markdown, json or csv', 'text')
    .option('-o, --output <file>', 'write the report to a file (the text summary still prints)')
    .option('--from-name <name>', 'what to call the old side in the report (default: the provider, or the file name)')
    .option('--to-name <name>', 'what to call the new side in the report')
    .option('--drill-from <drill>', 'with --drill-to: add "Reporting under failure" to the report, from the drill of your current reporting (kirbege drill --out folder) and the drill of the new one. The gate then needs both: invoices that match and reporting that bills the same or better in every scenario')
    .option('--drill-to <drill>', 'the drill of the reporting for the new provider, over the same period and usage as --drill-from')
    .option('--drill-map <file>', 'the customer map for the drills, when their test customers are not in --map (same columns: customer,from,to)')
    .option('--meter <old=new>', 'for the drills: an event name on the old side and its name on the new one, when they differ and there are several (repeat for each)', (v: string, all: string[]) => [...all, v], [] as string[])
    .option('--save-invoices <dir>', 'save both sides\' normalized invoices, the exact inputs behind the report\'s fingerprints')
    .option('--allow-live-read', 'consent to read live accounts, read-only')
    .action(async (opts: Opts) => {
      if (!['text', 'markdown', 'json', 'csv'].includes(opts.format)) throw new ConfigError('--format must be text, markdown, json or csv');
      // A provider that was removed would otherwise be taken for the name of a file.
      for (const side of [opts.from, opts.to]) if (removedProvider(side)) throw new ConfigError(`${removedProvider(side)}.`);
      const sideKind = (s: string) => (NAMED.includes(s) ? s : 'file');
      const fromKind = sideKind(opts.from), toKind = sideKind(opts.to);
      if (fromKind !== 'file' && fromKind === toKind) throw new ConfigError(`--from and --to are both ${fromKind}: credentials come from one environment, so read one side first and pass it as a file (--save-invoices, then --from <file>)`);
      for (const [kind, raw] of [[fromKind, opts.from], [toKind, opts.to]] as const) {
        if (kind === 'file' && !existsSync(raw)) throw new ConfigError(`${raw} is neither a provider (${NAMED.join(', ')}) nor a file`);
      }
      if ((opts.drillFrom === undefined) !== (opts.drillTo === undefined)) throw new ConfigError('--drill-from and --drill-to go together');
      if ((opts.start === undefined) !== (opts.end === undefined)) throw new ConfigError('--start and --end go together');
      if (opts.start && opts.period) throw new ConfigError('use --period or --start/--end, not both');
      const period = opts.start ? { start: opts.start, end: opts.end! } : resolvePeriod(opts.period ?? 'last-month', nowOf(io));
      const map: MigrationMap | undefined = opts.map ? parseMigrationMap(readText(opts.map), basename(opts.map)) : undefined;
      if (!map && (fromKind !== 'file' || toKind !== 'file')) throw new ConfigError('Reading a provider needs --map: a CSV with customer,from,to (your customer ID, the old provider\'s ID, the new provider\'s ID)');
      // The config is optional here: without it, Stripe lines are classified from their prices, other providers' as they come.
      const file: TestFile = existsSync(opts.config) ? loadTestFile(opts.config, { recordingsOptional: true }) : ({ version: 1, meter: { eventName: 'usage' }, plans: {} } as unknown as TestFile);
      const pct = opts.tolerance?.replace(/%$/, '');
      if (pct !== undefined && !/^\d+(\.\d+)?$/.test(pct)) throw new ConfigError('--tolerance is a percentage, e.g. 1 or 0.5');
      const tolMinor = opts.toleranceMinor === undefined ? 0 : Number(opts.toleranceMinor);
      if (!Number.isInteger(tolMinor) || tolMinor < 0) throw new ConfigError('--tolerance-minor is a whole number of minor units');

      const warnings: string[] = [];
      const read = async (kind: string, raw: string, ids: string[]): Promise<NormalizedInvoice[]> => {
        if (kind === 'file') return parseInvoices(readText(raw), basename(raw));
        if (ids.length === 0) return [];
        if (kind === 'stripe') {
          const client = makeStripeClient(io, Boolean(opts.allowLiveRead));
          io.stderr(`Reading Stripe invoices (${client.mode === 'live-read' ? 'LIVE, read-only' : 'test mode'}).\n`);
          const links = Object.values(file.plans).some((p) => p.stripe) ? await resolvePlanLinks(client, file) : [];
          const got = await fetchStripeInvoices(client, ids, period, links, { classifyPrices: true, dimensions: true });
          warnings.push(...got.warnings.filter((w) => !/still a draft/.test(w)));
          return got.invoices;
        }
        if (kind === 'metronome') {
          const client = makeMetronomeClient(io, Boolean(opts.allowLiveRead));
          io.stderr('Reading Metronome invoices, read-only (Kirbege cannot tell a sandbox token from a production one).\n');
          const resolved = await resolveMetronomeCustomers(client, ids);
          warnings.push(...resolved.warnings);
          const got = await fetchMetronomeInvoices(client, resolved.map, period, metronomePlanLinks(file), { fixedAsBaseFee: true });
          // Both notes are about pricing against a plan in the config, which a migration check does not do.
          warnings.push(...got.warnings.filter((w) => !/No plan has metronome.product|fixed charges \(scheduled, subscription\)/.test(w)));
          return got.invoices;
        }
        if (!isGenericProvider(kind)) throw new ConfigError(`unknown provider ${kind}`);
        const env = io.env ?? process.env;
        const client = PROVIDERS[kind].client!(env, { ...(io.providerFetch ? { fetch: io.providerFetch } : {}), allowLiveRead: Boolean(opts.allowLiveRead) });
        io.stderr(`Reading ${PROVIDERS[kind].label} invoices${client.mode === 'test' ? ' (test data)' : ''}, read-only.\n`);
        // Stripe and Metronome are read above, with what a migration check needs of them: here only this client is used.
        const notHere = (): never => { throw new ConfigError(`unknown provider ${kind}`); };
        const got = await PROVIDERS[kind].open({ file, customers: ids, clients: { readOnly: () => client, stripe: notHere, metronome: notHere } }).invoices(period, {});
        warnings.push(...got.warnings);
        return got.invoices;
      };
      // Metronome invoices come back keyed by the ID asked for (an ingest alias or a Metronome ID); others by provider ID.
      const oldRaw = await read(fromKind, opts.from, map?.fromIds ?? []);
      const newRaw = await read(toKind, opts.to, map?.toIds ?? []);
      if (opts.saveInvoices) {
        mkdirSync(opts.saveInvoices, { recursive: true });
        writeFileSync(join(opts.saveInvoices, 'from-invoices.json'), `${JSON.stringify(oldRaw, null, 2)}\n`);
        writeFileSync(join(opts.saveInvoices, 'to-invoices.json'), `${JSON.stringify(newRaw, null, 2)}\n`);
      }
      const parity = compareMigration(toAppCustomers(oldRaw, map?.fromToApp), toAppCustomers(newRaw, map?.toToApp), {
        period, from: opts.fromName ?? labelOf(opts.from), to: opts.toName ?? labelOf(opts.to),
        ...(map ? { customers: map.customers } : {}), ...(map?.names ? { names: map.names } : {}),
        ...(pct !== undefined ? { tolerancePercent: pct } : {}), toleranceMinor: tolMinor, includeTax: Boolean(opts.includeTax),
        // Stripe's and Metronome's lines are told apart as they are read; the others' only through a plan's link.
        usageLink: { ...(isGenericProvider(fromKind) ? { from: PROVIDERS[fromKind].linkName } : {}), ...(isGenericProvider(toKind) ? { to: PROVIDERS[toKind].linkName } : {}) },
      });
      parity.warnings.push(...warnings);
      const meta = { generatedAt: nowOf(io).toISOString(), version: VERSION };
      // The drills, when given: the same two sides compared under failure. A drill's customers are test customers,
      // so they may have a map of their own.
      const drillMap = opts.drillMap ? parseMigrationMap(readText(opts.drillMap), basename(opts.drillMap)) : map;
      const drills = opts.drillFrom && opts.drillTo
        ? drillParity(loadDrill(opts.drillFrom, '--drill-from'), loadDrill(opts.drillTo, '--drill-to'), { ...(drillMap ? { map: drillMap } : {}), meter: opts.meter, ...(opts.fromName ? { fromName: opts.fromName } : {}), ...(opts.toName ? { toName: opts.toName } : {}) })
        : undefined;
      const drillsPass = drills ? drillParityPasses(drills) : true;
      const text = formatMigrationText(parity) + (drills ? `\n${formatDrillParity(drills)}` : '');
      const body = opts.format === 'markdown' ? formatMigrationMarkdown(parity, meta) + (drills ? `\n${formatDrillParityMarkdown(drills)}` : '')
        : opts.format === 'json' ? `${JSON.stringify({ ...parity, ...(drills ? { reportingUnderFailure: { ...drills, pass: drillsPass } } : {}), generatedAt: meta.generatedAt, kirbegeVersion: meta.version }, null, 2)}\n`
        : opts.format === 'csv' ? formatMigrationCsv(parity) : text;
      if (opts.output) {
        writeFileSync(opts.output, body);
        io.stdout(text);
        io.stdout(`Report written to ${opts.output}.\n`);
      } else io.stdout(body);
      if (drills && parity.summary.pass !== drillsPass) io.stdout(parity.summary.pass ? 'The invoices match; the reporting under failure does not.\n' : 'The reporting under failure passes; the invoices do not match.\n');
      // Said in words, on standard error, as assure and scan say it: the 1 is the comparison's result, not a crash.
      if (!(parity.summary.pass && drillsPass)) io.stderr(`Exit code 1: ${parity.summary.pass ? 'the reporting under failure does not pass' : 'the invoice comparison did not pass (the verdict above says why)'}. The comparison itself completed${opts.output ? `, and ${opts.output} is written` : ''}.\n`);
      setCode(parity.summary.pass && drillsPass ? EXIT.ok : EXIT.failed);
    });

  migrate
    .command('drill')
    .description('Compare two drills (kirbege drill): the usage reporting you run today and the reporting written for the provider you are moving to, through the same failures. Says whether the new one bills each customer the same units in the same period, before either sends a real event. Reads two result files; contacts nothing. Exit 1 unless every scenario bills the same or better')
    .requiredOption('--from <drill>', 'the drill of your current reporting: its --out folder, or the drill.json in it')
    .requiredOption('--to <drill>', 'the drill of the reporting for the new provider, over the same period and usage')
    .option('--map <file>', 'CSV with customer,from,to (your ID, the old provider\'s, the new one\'s), as customers --from <old> --to <new> writes it. Without it, customer IDs are compared as they are')
    .option('--meter <old=new>', 'an event name on the old side and its name on the new one, when they differ and there are several (repeat for each)', (v: string, all: string[]) => [...all, v], [] as string[])
    .option('--from-name <name>', 'what to call the old side (default: the provider in its drill)')
    .option('--to-name <name>', 'what to call the new side')
    .option('-f, --format <format>', 'text or json', 'text')
    .option('-o, --output <file>', 'write the result to a file (the text still prints)')
    .option('--fail-on <what>', 'exit 1 when a scenario is billed differently or could not be compared (differs), or never', 'differs')
    .action((opts: { from: string; to: string; map?: string; meter: string[]; fromName?: string; toName?: string; format: string; output?: string; failOn: string }) => {
      if (!['text', 'json'].includes(opts.format)) throw new ConfigError('--format must be text or json');
      if (!['differs', 'never'].includes(opts.failOn)) throw new ConfigError(`--fail-on must be differs or never (got "${opts.failOn}")`);
      const map: MigrationMap | undefined = opts.map ? parseMigrationMap(readText(opts.map), basename(opts.map)) : undefined;
      const parity = drillParity(loadDrill(opts.from, '--from'), loadDrill(opts.to, '--to'), { ...(map ? { map } : {}), meter: opts.meter, ...(opts.fromName ? { fromName: opts.fromName } : {}), ...(opts.toName ? { toName: opts.toName } : {}) });
      const text = formatDrillParity(parity);
      const body = opts.format === 'json' ? `${JSON.stringify({ ...parity, pass: drillParityPasses(parity), generatedAt: nowOf(io).toISOString(), kirbegeVersion: VERSION }, null, 2)}\n` : text;
      if (opts.output) {
        writeFileSync(opts.output, body);
        io.stdout(text);
        io.stdout(`Result written to ${opts.output}.\n`);
      } else io.stdout(body);
      setCode(opts.failOn === 'never' || drillParityPasses(parity) ? EXIT.ok : EXIT.failed);
    });
}
