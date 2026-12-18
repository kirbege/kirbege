/**
 * `kirbege costs`: what the usage in your export cost at the model provider, estimated with your own price book.
 * Reads two files and nothing else: no provider is contacted and no key is needed. The result is an estimate and
 * every output says so; it is never a finding and never part of revenue at risk.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Command } from 'commander';
import {
  aiUsageRecords, ATTRIBUTION_KEYS, buildCostReport, compareWithProvider, ConfigError, estimateCosts, parseProviderReport, fileLines, formatCostMarkdown, formatCostText, loadPriceBook, loadTestFile, mappedQuantities,
  resolvePeriod, sha256Text, type AiUsageFound, type AiUsageMapping, type AttributionKey, type CostAudit, type CostBudget, type CostsConfig, type ProviderReportFile, type ProviderReportKind,
} from '@kirbege/core';
import { EXIT, nowOf, VERSION, type Io } from './io.js';
import { fileNames, monthlyFiles } from './monthly-files.js';

interface CostsOptions {
  config: string;
  ledger?: string;
  period?: string;
  prices?: string;
  groupBy?: string;
  output?: string;
  markdown?: string;
  json?: boolean;
  failOn?: string;
  reportedUsage?: string[];
  reportedCost?: string[];
}

const FAIL_ON = ['budget', 'unpriced', 'never'] as const;

export function registerCostsCommand(program: Command, io: Io, defaultConfig: string, setCode: (c: number) => void): void {
  program
    .command('costs')
    .description('Estimate what the AI usage in your export cost at the model provider: token counts from your records, priced with your own price book (a file with the dates each price holds from). By customer, model, provider, feature or any mix. Reads files only: no provider is contacted. The figure is an estimate, not what the provider charged; usage with no price is listed, never costed at zero.')
    .option('-c, --config <file>', 'the config whose costs: section says how the export is read', defaultConfig)
    .option('--ledger <file>', 'your usage export: CSV, TSV or JSON Lines (default: costs.ledger, then assure.ledger)')
    .option('--period <period>', 'last-month, this-month, yesterday, today, 2026-01, 2026-01-15 or 2026-01-01..2026-02-01, in UTC (default: costs.period, then assure.period)')
    .option('--prices <file>', 'your price book (default: costs.prices)')
    .option('--group-by <keys>', `how the cost is broken down, comma-separated: ${ATTRIBUTION_KEYS.join(', ')} (default: customer,provider,model)`)
    .option('--reported-usage <files...>', 'the provider\'s own usage report for the period, as saved responses of its usage endpoint (OpenAI, Anthropic): set beside your records, model by model')
    .option('--reported-cost <files...>', 'the provider\'s own cost report for the period, as saved responses of its cost endpoint: set beside the estimate. Its report, not its invoice')
    .option('-o, --output <file>', 'also write the report as JSON')
    .option('--markdown <file>', 'also write the report as Markdown')
    .option('--json', 'print the report as JSON instead of text')
    .option('--fail-on <level>', 'exit 1 when: a budget is exceeded (budget), a budget is exceeded or some usage has no price or no counts (unpriced), or never (default: budget)')
    .action((opts: CostsOptions) => {
      setCode(costs(opts, io));
    });
}

export function costs(opts: CostsOptions, io: Io): number {
  const file = loadTestFile(opts.config, { recordingsOptional: true });
  const section: CostsConfig | undefined = file.costs;
  if (!section) throw new ConfigError(`${basename(opts.config)} has no costs: section. It says where the provider, the model and the token counts are in your export, and names your price book: see docs/costs.md.`);
  const here = (p: string) => (isAbsolute(p) ? p : join(dirname(opts.config), p));

  const failOn = opts.failOn ?? section.failOn ?? 'budget';
  if (!(FAIL_ON as readonly string[]).includes(failOn)) throw new ConfigError(`--fail-on must be budget, unpriced or never (got "${failOn}")`);

  const periodSpec = opts.period ?? section.period ?? file.assure?.period;
  if (!periodSpec) throw new ConfigError('No period: pass --period (2026-11, last-month, ...) or set costs.period');
  const period = resolvePeriod(periodSpec, nowOf(io));
  // A monthly ledger written by the app (logs/ledger-{month}.jsonl): every month the period touches, as `assure` reads it.
  const given = opts.ledger ?? (section.ledger ?? file.assure?.ledger ? here((section.ledger ?? file.assure?.ledger)!) : undefined);
  if (!given) throw new ConfigError('No usage export: pass --ledger <file> or set costs.ledger');
  const ledgers = monthlyFiles(given, period, nowOf(io), { option: '--ledger' });
  for (const path of ledgers) if (!existsSync(path)) throw new ConfigError(`${path} not found`);
  const pricesPath = opts.prices ?? (section.prices ? here(section.prices) : undefined);
  if (!pricesPath) throw new ConfigError('No price book: pass --prices <file> or set costs.prices. Kirbege ships no prices; the book is your own file (docs/costs.md, "The price book").');
  if (!existsSync(pricesPath)) throw new ConfigError(`${pricesPath} not found. The price book is a file you write: see docs/costs.md, "The price book"`);

  const groupBy = opts.groupBy !== undefined
    ? opts.groupBy.split(',').map((k) => k.trim()).filter(Boolean)
    : section.groupBy;
  for (const k of groupBy ?? []) if (!(ATTRIBUTION_KEYS as readonly string[]).includes(k)) throw new ConfigError(`--group-by: cannot group by "${k}". Use any of: ${ATTRIBUTION_KEYS.join(', ')}`);

  if (section.provider !== undefined && section.columns?.provider !== undefined) throw new ConfigError('costs: give the provider once: costs.provider (every row is that provider) or costs.columns.provider (a column says)');
  // A column expression has no escapes inside quoted text, so the name is taken only when it needs none.
  if (section.provider?.includes('"')) throw new ConfigError(`costs.provider: a provider name cannot contain a double quote (got ${section.provider})`);
  const mapping: AiUsageMapping = {
    columns: { ...(section.columns ?? {}), ...(section.provider !== undefined ? { provider: `"${section.provider}"` } : {}) },
    ...(section.tokens ? { tokens: section.tokens } : {}),
    ...(section.quantities ? { quantities: section.quantities } : {}),
    ...(section.attributes ? { attributes: section.attributes } : {}),
    ...(section.conventions ? { conventions: section.conventions as NonNullable<AiUsageMapping['conventions']> } : {}),
  };
  const budgets = (section.budgets ?? []).map(({ name, limit, ...scope }): CostBudget => ({
    ...(name !== undefined ? { name } : {}), limit: String(limit).trim(),
    scope: Object.fromEntries(Object.entries(scope).filter(([, v]) => v !== undefined)) as CostBudget['scope'],
  }));

  // A budget on something the export is not read for could never be passed: a mistake in the config, not a limit kept.
  budgets.forEach((b, i) => {
    for (const k of Object.keys(b.scope) as AttributionKey[]) {
      if (k === 'provider' || k === 'model' || mapping.columns[k] !== undefined) continue; // every record has these two
      throw new ConfigError(`costs.budgets[${i}]${b.name ? ` ("${b.name}")` : ''} limits by ${k}, and costs.columns does not say which column holds the ${k}: the budget could never be passed. Add ${k} under costs.columns`);
    }
  });

  const prices = loadPriceBook(pricesPath);
  const usage = ledgers.map((path) => ({ ...fileLines(path), name: basename(path), found: { neverSet: [] } as AiUsageFound, records: 0 }));
  function* records() {
    for (const u of usage) for (const r of aiUsageRecords(u.lines, u.name, mapping, u.found)) { u.records++; yield r; }
  }
  const estimate = estimateCosts({
    period, book: prices.book, records: records(),
    ...(groupBy ? { groupBy: groupBy as AttributionKey[] } : {}), budgets,
    mapped: mappedQuantities(mapping),
  });
  // A mapped field with a value in none of the files.
  const neverSet = usage[0]!.found.neverSet.filter((m) => usage.every((u) => u.found.neverSet.includes(m)));

  // The provider's own reports, from files. Nothing is fetched.
  const inputs: CostAudit['inputs'] = [];
  const files: ProviderReportFile[] = [];
  for (const [kind, given] of [['usage', opts.reportedUsage ?? section.reported?.usage?.map(here)], ['cost', opts.reportedCost ?? section.reported?.cost?.map(here)]] as [ProviderReportKind, string[] | undefined][]) {
    for (const path of given ?? []) {
      if (!existsSync(path)) throw new ConfigError(`${path} not found`);
      const bytes = readFileSync(path);
      const file = parseProviderReport(bytes.toString('utf8'), basename(path), kind);
      files.push(file);
      // Of the file's bytes, so the fingerprint is the one `sha256sum` gives.
      inputs.push({ role: `provider ${kind} report`, source: basename(path), sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, records: kind === 'usage' ? file.usage.length : file.cost.length });
    }
  }
  const tolerance = section.reported?.tolerancePercent;
  const reported = files.length === 0 ? undefined : compareWithProvider({
    estimate, files, now: nowOf(io).toISOString(),
    ...(section.reported?.modelAliases ? { modelAliases: section.reported.modelAliases } : {}),
    ...(tolerance !== undefined ? { tolerancePercent: String(tolerance).trim() } : {}),
  });

  const report = buildCostReport(estimate, {
    generatedAt: nowOf(io).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    sources: { usage: fileNames(ledgers), prices: basename(pricesPath) },
    ...(reported ? { reported } : {}), neverSet,
    audit: {
      kirbegeVersion: VERSION,
      parameters: { period: periodSpec, groupBy: estimate.groupBy.join(','), failOn, mapping: sha256Text(JSON.stringify(mapping)) },
      inputs: [
        ...usage.map((u) => ({ role: 'usage export', source: u.name, ...u.digest(), records: u.records })),
        { role: 'price book', source: basename(pricesPath), sha256: prices.sha256, bytes: prices.bytes, records: prices.book.entries.length },
        ...inputs,
      ],
    },
  });

  const output = opts.output ?? (section.output ? here(section.output) : undefined);
  const markdown = opts.markdown ?? (section.markdown ? here(section.markdown) : undefined);
  if (output) writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  if (markdown) writeFileSync(markdown, formatCostMarkdown(report));
  io.stdout(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatCostText(report));

  if (failOn === 'never') return EXIT.ok;
  if (report.budgets.some((b) => b.exceeded)) return EXIT.failed;
  return failOn === 'unpriced' && !report.complete ? EXIT.failed : EXIT.ok;
}
