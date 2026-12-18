/**
 * The cost report: what `kirbege costs` writes. An estimate with where it came from, as data (`-o`, `--json`),
 * as text for a terminal and as Markdown.
 *
 * It is a report of its own (`kind: 'cost'`, its own `version`), not a part of the assurance report: a hub or a
 * script that reads findings never meets a cost figure in one, and nothing here is revenue at risk.
 *
 * Every way of showing it says the same two things first: that the figure is estimated from your records and your
 * price book, and what it leaves out. A figure that is zero only because it was rounded is never shown as zero.
 */
import { Decimal } from '../decimal.js';
import { z } from 'zod';
import { formatMinorUnits } from '../labels.js';
import { mdText } from '../markdown.js';
import { parseTimestamp } from '../meter.js';
import { ATTRIBUTION_KEYS } from './config.js';
import { TOKEN_CLASSES } from './tokens.js';
import type { CostDifference, DifferenceStatus, ProviderComparison, UsageDifference } from './compare.js';
import type { BudgetResult, CostAmount, CostEstimate, CostGroup, UnpricedUsage } from './estimate.js';
import { COST_PROVIDER_IDS, COST_PROVIDERS } from './provider-report.js';

export const COST_NOTICE =
  'Estimated cost: quantities from your own usage records, priced with the prices in your price book. It is not ' +
  'what the provider charged you. Discounts, credits, commitments, taxes and usage your records do not hold are ' +
  'not in it. Compare it with the provider\'s own bill before relying on it.';

export interface CostAudit {
  kirbegeVersion: string;
  parameters: Record<string, string | number | boolean>;
  /** Each input with a SHA-256 fingerprint, so the exact files can be identified later. Never a local path. */
  inputs: { role: string; source: string; sha256: string; bytes?: number; records?: number }[];
}

export interface CostReport extends CostEstimate {
  kind: 'cost';
  version: 1;
  generatedAt: string;
  notice: string;
  /** File names, never paths. */
  sources: { usage: string; prices: string };
  /** What a reader must know before using the total. */
  warnings: string[];
  /** The estimate beside the provider's own report, when one was given (compare.ts). Its own basis, never added to the estimate. */
  reported?: ProviderComparison;
  audit?: CostAudit;
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const grouped = (decimal: string) => {
  const [whole = '0', frac] = decimal.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${frac ? `.${frac}` : ''}`;
};

/** What a reader must know before using the total: each as one sentence. Empty when there is nothing to say. */
export function costWarnings(e: CostEstimate, prices = 'the price book'): string[] {
  const out: string[] = [];
  if (e.unpriced.length > 0) {
    const models = [...new Set(e.unpriced.map((u) => `${u.provider} ${u.model}`))];
    out.push(`Some usage has no price in ${prices}, so the total leaves it out and the real cost is higher: ${models.slice(0, 5).join(', ')}${models.length > 5 ? ` and ${models.length - 5} more` : ''}. It is listed under "Not priced".`);
  }
  if (e.notMapped.length > 0) {
    // By quantity, with the models that are charged for it.
    const by = new Map<string, string[]>();
    for (const n of e.notMapped) by.set(n.quantity, [...(by.get(n.quantity) ?? []), `${n.provider} ${n.model}`]);
    const at: Record<string, string> = { input: 'costs.tokens.input', cache_read: 'costs.tokens.cacheRead', cache_write: 'costs.tokens.cacheWrite', output: 'costs.tokens.output', reasoning: 'costs.tokens.reasoning' };
    for (const [quantity, models] of by) {
      const on = `${models.slice(0, 5).join(', ')}${models.length > 5 ? ` and ${models.length - 5} more` : ''}`;
      if (quantity === 'cached_input') {
        out.push(`Cached tokens are a part of the input count on ${on}, and the mapping does not say how many there were: all of the input is priced as if none was cached, so the total can be more than the real cost. Map them under costs.tokens.cacheRead, or write '"0"' there if nothing is ever cached.`);
        continue;
      }
      const [what, as, it] = quantity === 'reasoning' ? ['reasoning tokens', 'as output ', 'them'] : [quantity, '', 'it'];
      out.push(`Nothing is counted for ${what}, which ${prices} charges for ${as}on ${on}: the mapping does not say where the export holds ${it}, so the total is not the whole cost. Map ${it} under ${at[quantity] ?? `costs.quantities.${quantity}`}, or write '"0"' there if this usage never has any.`);
    }
  }
  const missing = e.ingestion.missingCounts;
  if (missing.records > 0) out.push(`${count(missing.records, 'request')} came without token counts they are charged for (for example ${missing.examples[0]!}). Nothing is counted for what is missing, so the real cost can be higher than the total. A streamed request logs no usage unless the provider is asked for it. For a request that used nothing (it failed), write 0.`);
  if (e.ingestion.conflicts.count > 0) {
    const ex = e.ingestion.conflicts.examples[0]!;
    out.push(`${count(e.ingestion.conflicts.count, 'record')} came under an ID already read with different content (for example "${ex.id}": ${ex.kept} and ${ex.dropped}). The first of each was counted and the others were not. Find out which is right before relying on the total.`);
  }
  if (e.ingestion.withoutId > 0) out.push(`${count(e.ingestion.withoutId, 'record has', 'records have')} no ID, so a row read twice among them would be counted twice.`);
  if (e.ingestion.counted === 0 && e.ingestion.read > 0) out.push(`None of the ${count(e.ingestion.read, 'record')} read is in the period (${e.ingestion.before} before it, ${e.ingestion.after} after it).`);
  for (const b of e.budgets) if (b.exceeded) out.push(`${budgetName(b)}: the estimated cost (${money(b, e)}) is over the limit of ${grouped(b.limit)} ${e.currency.toUpperCase()}.`);
  // Only beside usage that was counted: with none in the period, the warning above says why every budget is at 0.
  if (e.ingestion.counted > 0) for (const b of e.budgets) if (b.records === 0) out.push(`${budgetName(b)} matched no usage in the period, so it limited nothing. If there should be some, check that ${Object.entries(b.scope).map(([k, v]) => `${k} "${v}"`).join(' and ')} is written exactly as in the export.`);
  return out;
}

/** `neverSet`: mapped fields that had a value in no row of the export (usage.ts), each of which becomes a warning. */
export function buildCostReport(estimate: CostEstimate, meta: { generatedAt: string; sources: { usage: string; prices: string }; reported?: ProviderComparison; audit?: CostAudit; neverSet?: readonly string[] }): CostReport {
  const unread = (meta.neverSet ?? []).map((m) => `No row of ${meta.sources.usage} has a value for ${m}. If the export does hold it, the mapping does not find it (a misspelt field reads as "not reported") and the figures leave it out.`);
  return {
    kind: 'cost', version: 1, generatedAt: meta.generatedAt, notice: COST_NOTICE, sources: { ...meta.sources },
    ...estimate, warnings: [...costWarnings(estimate, meta.sources.prices), ...unread], ...(meta.reported ? { reported: meta.reported } : {}), ...(meta.audit ? { audit: meta.audit } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------
// As data
// ---------------------------------------------------------------------------------------------------------

const iso = z.string().max(64).refine((v) => parseTimestamp(v) !== null, 'must be an ISO-8601 time with a time zone');
const text = (max: number) => z.string().max(max);
/** An exact, plain decimal, zero or more: a quantity or a cost in major units. */
const decimal = z.string().max(120).regex(/^\d+(\.\d+)?$/);
const amount = { cost: decimal, roundedMinor: z.number().int().min(0) };
const quantities = z.record(text(200), decimal);
const scope = z.partialRecord(z.enum(ATTRIBUTION_KEYS), text(200).nullable());
/** A difference or a provider's amount: exact, and it may be negative. */
const signed = z.string().max(140).regex(/^-?\d+(\.\d+)?$/);
const costProvider = z.enum(COST_PROVIDER_IDS);
const differenceStatus = z.enum(['match', 'reported_more', 'reported_less', 'only_recorded', 'only_reported', 'not_in_report']);
const percent = z.string().max(60).regex(/^-?\d+\.\d{2}$/).optional();

/**
 * A cost report as it is read back. `basis` is a closed list on purpose: a reader that knows `estimated` must not
 * take a report with another basis for the same thing.
 */
export const costReportSchema = z.object({
  kind: z.literal('cost'),
  version: z.literal(1),
  generatedAt: iso,
  notice: text(2000),
  basis: z.literal('estimated'),
  currency: z.string().regex(/^[a-z]{3}$/),
  minorUnitDigits: z.number().int().min(0).max(6),
  period: z.object({ start: iso, end: iso }),
  sources: z.object({ usage: text(300), prices: text(300) }),
  groupBy: z.array(z.enum(ATTRIBUTION_KEYS)).max(ATTRIBUTION_KEYS.length),
  total: z.object({ ...amount, records: z.number().int().min(0), quantities }),
  groups: z.array(z.object({
    key: scope, records: z.number().int().min(0), ...amount,
    byQuantity: z.record(text(200), z.object({ quantity: decimal, cost: decimal })),
    priceVersions: z.array(text(40)),
    unpriced: quantities.optional(),
    missingCounts: z.number().int().min(1).optional(),
  })),
  unattributed: z.object({ ...amount, records: z.number().int().min(0) }),
  byModel: z.array(z.object({ provider: text(200), model: text(200), records: z.number().int().min(0), quantities, cost: decimal, priceVersions: z.array(text(40)), unpriced: quantities.optional(), missingCounts: z.number().int().min(1).optional(), notMapped: z.array(text(200)).optional() })),
  priceVersions: z.array(z.object({
    id: z.string().regex(/^pv_[0-9a-f]{16}$/), provider: text(200), model: text(201), from: iso.optional(), until: iso.optional(),
    per: decimal, rates: z.record(text(200), decimal), when: z.record(text(200), text(200)).optional(), source: text(500).optional(),
    records: z.number().int().min(0), quantities, cost: decimal,
  })),
  unpriced: z.array(z.object({
    provider: text(200), model: text(200), quantity: text(200), reason: z.enum(['no_price', 'not_in_force', 'no_rate', 'ambiguous']),
    between: z.tuple([text(40), text(40)]).optional(), units: decimal, records: z.number().int().min(1), first: iso, last: iso,
  })),
  notMapped: z.array(z.object({ provider: text(200), model: text(200), quantity: text(200), records: z.number().int().min(1) })),
  complete: z.boolean(),
  budgets: z.array(z.object({ name: text(200).optional(), scope, limit: decimal, records: z.number().int().min(0), ...amount, exceeded: z.boolean(), usedPercent: decimal })),
  ingestion: z.object({
    read: z.number().int().min(0), before: z.number().int().min(0), after: z.number().int().min(0), counted: z.number().int().min(0),
    duplicates: z.number().int().min(0),
    conflicts: z.object({ count: z.number().int().min(0), examples: z.array(z.object({ id: text(500), kept: text(500), dropped: text(500) })).max(10) }),
    withoutId: z.number().int().min(0),
    missingCounts: z.object({ records: z.number().int().min(0), examples: z.array(text(500)).max(3) }),
    emptyCacheCounts: z.number().int().min(0),
  }),
  warnings: z.array(text(2000)),
  reported: z.object({
    basis: z.literal('provider_reported'),
    confidence: z.literal('investigate'),
    tolerancePercent: decimal,
    sources: z.array(z.object({
      kind: z.enum(['usage', 'cost']), provider: costProvider, format: z.enum(['openai', 'anthropic_analytics', 'anthropic_legacy']), source: text(300), pages: z.number().int().min(1),
      rows: z.number().int().min(0), inPeriod: z.number().int().min(0), outside: z.number().int().min(0), acrossEdge: z.number().int().min(0),
      firstBucket: iso.optional(), lastBucket: iso.optional(), refreshedAt: iso.optional(), moreFollow: z.boolean(), notKept: z.array(text(100)),
    })),
    duplicates: z.number().int().min(0),
    usage: z.array(z.object({ provider: costProvider, model: text(200), quantity: text(200), recorded: decimal, reported: decimal.nullable(), difference: signed.nullable(), percent, status: differenceStatus })),
    cost: z.array(z.object({
      provider: costProvider, model: text(200), estimated: decimal, reported: signed.nullable(), reportedList: signed.optional(), difference: signed.nullable(), percent, status: differenceStatus,
      estimateIncomplete: z.literal(true).optional(), priceVersions: z.array(text(40)),
    })),
    otherCost: z.array(z.object({ provider: costProvider, kind: text(300).nullable(), currency: z.string().regex(/^[a-z]{3}$/), amount: signed, rows: z.number().int().min(1) })),
    totals: z.array(z.object({ provider: costProvider, currency: z.string().regex(/^[a-z]{3}$/), estimated: decimal, reported: signed, difference: signed, percent })),
    provisional: z.boolean(),
    notes: z.array(text(2000)),
  }).optional(),
  audit: z.object({
    kirbegeVersion: text(40),
    parameters: z.record(text(100), z.union([z.string(), z.number(), z.boolean()])),
    inputs: z.array(z.object({ role: text(100), source: text(300), sha256: z.string().regex(/^[0-9a-f]{64}$/), bytes: z.number().int().min(0).optional(), records: z.number().int().min(0).optional() })),
  }).optional(),
});

/** Fails to compile when the report the code builds stops fitting the schema that reads it back. */
export const costReportFitsSchema = (report: CostReport): z.input<typeof costReportSchema> => report;

/** The schema as JSON Schema (draft 2020-12): `docs/cost-report.schema.json`, kept in step by a test (`npm run provenance`). */
export function costReportJsonSchema(): string {
  const { $schema, ...rest } = z.toJSONSchema(costReportSchema, { io: 'input' }) as Record<string, unknown>;
  return `${JSON.stringify({
    $schema,
    title: 'Kirbege cost report, version 1',
    description: 'What `kirbege costs -o` and `--json` write. Generated from packages/core/src/cost/report.ts. Every cost is an exact decimal string in major units of `currency`; `roundedMinor` is the same figure rounded half up to the minor unit, for display only. `basis` says what kind of figure this is: `estimated` is your usage records priced with your price book, never what the provider charged. When `complete` is false the total is not the whole cost: usage listed under `unpriced` is left out of it, and so is what `notMapped` names (charged for, and not read from the export) and the requests counted in `ingestion.missingCounts`. `reported`, when present, sets the estimate beside the provider\'s own usage and cost report (basis `provider_reported`): a difference there is something to look into, never a confirmed amount, and the provider\'s report is not its invoice. Two rules this file cannot say: a time is ISO-8601 with a zone, and keys it does not name may be added by a later release.',
    ...rest,
  }, null, 2)}\n`;
}

// ---------------------------------------------------------------------------------------------------------
// For a person
// ---------------------------------------------------------------------------------------------------------

/** A cost for display. One that rounds to nothing and is not nothing says so. */
function money(c: CostAmount, r: Pick<CostEstimate, 'currency' | 'minorUnitDigits'>): string {
  const cur = r.currency.toUpperCase();
  if (c.roundedMinor === 0 && c.cost !== '0') return `under ${formatMinorUnits(1, r.minorUnitDigits)} ${cur}`;
  return `${formatMinorUnits(c.roundedMinor, r.minorUnitDigits, { grouping: true })} ${cur}`;
}

const day = (isoTime: string) => isoTime.replace(/T00:00:00(\.000)?Z$/, '').replace(/\.\d{3}Z$/, 'Z');

/** Text from the data inside a Markdown table: a bar or a line break in a name would end its cell. */
const mdCell = mdText;

function groupLabel(g: CostGroup, groupBy: readonly string[]): string {
  if (groupBy.length === 0) return 'all usage';
  return groupBy.map((k) => g.key[k as keyof CostGroup['key']] ?? `(no ${k})`).join(' · ');
}

/** The token classes in the order a person reads them, then any other quantity by name. */
const inOrder = <T>(entries: [string, T][]): [string, T][] => {
  const rank = (k: string) => { const i = (TOKEN_CLASSES as readonly string[]).indexOf(k); return i === -1 ? TOKEN_CLASSES.length : i; };
  return [...entries].sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
};
const quantityList = (q: Record<string, string>) => inOrder(Object.entries(q)).map(([k, v]) => `${k} ${grouped(v)}`).join(', ');
/** A group's cost for display: one with nothing priced has no cost to show, which is not a cost of zero. */
const groupMoney = (g: CostGroup, r: CostReport) => (g.cost === '0' && g.unpriced ? 'not priced' : g.cost === '0' && g.missingCounts ? 'not known' : money(g, r));
const missingText = (g: CostGroup) => (g.missingCounts ? `counts missing on ${count(g.missingCounts, 'request')}` : '');

function unpricedWhy(u: UnpricedUsage, prices: string): string {
  switch (u.reason) {
    case 'no_price': return `${prices} has no price for this model`;
    case 'not_in_force': return `${prices} has this model, but no price in force when it was used (${day(u.first)}${u.first === u.last ? '' : ` to ${day(u.last)}`})`;
    case 'no_rate': return `the price in force has no rate for ${u.quantity}`;
    case 'ambiguous': return `two prices apply and nothing says which (${u.between?.join(' and ')})`;
  }
}

function budgetName(b: BudgetResult): string {
  const scope = Object.entries(b.scope).map(([k, v]) => `${k} ${v}`).join(', ');
  return b.name ? `Budget "${b.name}"` : scope ? `Budget for ${scope}` : 'Budget for the period';
}

const SHOWN = 20;

const USAGE_STATUS: Record<DifferenceStatus, string> = {
  match: 'match', reported_more: 'the provider counted more', reported_less: 'your records count more', only_recorded: 'only in your records', only_reported: 'only in the provider\'s report', not_in_report: 'not in this report',
};
const COST_STATUS: Record<DifferenceStatus, string> = {
  match: 'match', reported_more: 'the provider reports more', reported_less: 'the estimate is higher', only_recorded: 'only in your estimate', only_reported: 'only in the provider\'s report', not_in_report: 'not in this report',
};
/** An exact amount for display: rounded half up to the currency's minor unit, grouped, with its sign. */
const shown = (amount: string, digits: number, sign = false) => {
  const d = new Decimal(amount);
  const body = grouped(d.abs().toFixed(digits, Decimal.ROUND_HALF_UP));
  return `${d.isNegative() ? '-' : sign && !d.isZero() ? '+' : ''}${body}`;
};
const signedCount = (v: string) => `${v.startsWith('-') ? '-' : v === '0' ? '' : '+'}${grouped(v.replace(/^-/, ''))}`;

function reportedLines(r: CostReport, c: ProviderComparison, md: boolean): string[] {
  const out: string[] = [];
  const cur = r.currency.toUpperCase();
  const item = md ? '- ' : '    ';
  const sub = (title: string) => { out.push('', md ? `**${title}**` : `  ${title}:`); if (md) out.push(''); };
  const name = (p: UsageDifference['provider']) => COST_PROVIDERS[p].name;
  const title = `Beside the provider's own report${c.provisional ? ' (provisional)' : ''}`;
  out.push('', md ? `### ${title}` : `${title}:`);
  out.push(...(md ? [''] : []), `${md ? '' : '  '}The provider's own figures, not its invoice. A difference is something to look into, not a confirmed amount. Differences within ${c.tolerancePercent}% count as a match.`);

  if (c.usage.length > 0) {
    sub('Usage: your records against the provider\'s count');
    const off = c.usage.filter((u) => u.status !== 'match');
    const compared = c.usage.filter((u) => u.status !== 'not_in_report').length;
    const matched = c.usage.length - off.length;
    for (const u of off.slice(0, SHOWN)) out.push(`${item}${name(u.provider)} ${u.model}, ${u.quantity}: recorded ${grouped(u.recorded)}${u.reported === null ? '' : `, reported ${grouped(u.reported)} (${signedCount(u.difference!)}${u.percent ? `, ${u.percent}%` : ''})`}: ${USAGE_STATUS[u.status]}`);
    if (off.length > SHOWN) out.push(`${item}And ${off.length - SHOWN} more, in the JSON report (-o).`);
    if (compared > 0) out.push(`${item}${matched === compared ? `All ${compared}` : `${matched} of ${compared}`} quantities match.`);
  }
  if (c.cost.length > 0) {
    sub('Cost: your estimate against the provider\'s figure');
    const off = c.cost.filter((x: CostDifference) => x.status !== 'match');
    const compared = c.cost.filter((x) => x.status !== 'not_in_report').length;
    const matched = c.cost.length - off.length;
    for (const x of off.slice(0, SHOWN)) out.push(`${item}${name(x.provider)} ${x.model}: estimated ${shown(x.estimated, r.minorUnitDigits)} ${cur}${x.estimateIncomplete ? ' (incomplete)' : ''}${x.reported === null ? '' : `, reported ${shown(x.reported, r.minorUnitDigits)} ${cur} (${shown(x.difference!, r.minorUnitDigits, true)}${x.percent ? `, ${x.percent}%` : ''})`}: ${COST_STATUS[x.status]}`);
    if (off.length > SHOWN) out.push(`${item}And ${off.length - SHOWN} more, in the JSON report (-o).`);
    if (compared > 0) out.push(`${item}${matched === compared ? `All ${compared}` : `${matched} of ${compared}`} models match.`);
  }
  if (c.otherCost.length > 0) {
    sub('Reported cost that names no model (nothing to set beside it)');
    for (const o of c.otherCost) out.push(`${item}${name(o.provider)} ${o.kind ?? 'not broken down'}: ${shown(o.amount, r.minorUnitDigits)} ${o.currency.toUpperCase()}`);
  }
  if (c.totals.length > 0) {
    sub('Everything reported against everything estimated');
    for (const t of c.totals) out.push(`${item}${name(t.provider)}: estimated ${shown(t.estimated, r.minorUnitDigits)} ${cur}, reported ${shown(t.reported, r.minorUnitDigits)} ${cur} (${shown(t.difference, r.minorUnitDigits, true)}${t.percent ? `, ${t.percent}%` : ''}). Reported: ${COST_PROVIDERS[t.provider].costExcludes}.`);
  }
  for (const n of c.notes) out.push('', `${md ? '**Note:**' : '  Note:'} ${n}`);
  sub('Read');
  for (const s of c.sources) {
    out.push(`${item}${s.source}: ${name(s.provider)} ${s.kind}, ${count(s.inPeriod, 'row')} in the period${s.outside ? `, ${s.outside.toLocaleString('en-US')} outside it` : ''}${s.firstBucket ? `, ${day(s.firstBucket)} to ${day(s.lastBucket!)}` : ''}${s.refreshedAt ? `, refreshed ${day(s.refreshedAt)}` : ''}`);
  }
  if (c.duplicates > 0) out.push(`${item}${count(c.duplicates, 'row')} given twice with the same values, counted once.`);
  return out;
}

function lines(r: CostReport, md: boolean): string[] {
  const out: string[] = [];
  const b = (s: string) => (md ? `**${s}**` : s);
  const title = `Estimated provider cost, ${day(r.period.start)} to ${day(r.period.end)} (UTC, end not included)`;
  out.push(md ? `## ${title}` : title, '');
  out.push(`${r.sources.usage} priced with ${r.sources.prices}. Estimated from your records: not what the provider charged.`, '');
  const exact = r.total.cost !== formatMinorUnits(r.total.roundedMinor, r.minorUnitDigits) && r.total.cost !== '0' ? ` (exactly ${grouped(r.total.cost)})` : '';
  out.push(`${b(`Total: ${money(r.total, r)} estimated`)}${exact}, for ${count(r.total.records, 'request')}.${r.complete ? '' : ` Incomplete: ${[r.unpriced.length > 0 && 'some usage is not priced (below)', r.ingestion.missingCounts.records > 0 && `${count(r.ingestion.missingCounts.records, 'request')} came without token counts`, r.notMapped.length > 0 && `${[...new Set(r.notMapped.map((n) => (n.quantity === 'cached_input' ? 'cached tokens inside the input' : n.quantity)))].join(', ')} ${new Set(r.notMapped.map((n) => n.quantity)).size === 1 ? 'is' : 'are'} charged for and not mapped`].filter(Boolean).join(', and ')}.`}`);
  if (r.unattributed.records > 0) out.push(`Of which with no customer: ${money(r.unattributed, r)} (${count(r.unattributed.records, 'request')}).`);
  for (const w of r.warnings) out.push('', `${b('Warning:')} ${w}`);

  if (r.groups.length > 0) {
    const heading = r.groupBy.length ? `By ${r.groupBy.join(', ')}` : 'All usage';
    out.push('', md ? `### ${heading}` : `${heading}:`);
    const shown = r.groups.slice(0, SHOWN);
    if (md) {
      out.push('', '| | Estimated cost | Requests | Priced | Not priced |', '|---|---:|---:|---|---|');
      for (const g of shown) out.push(`| ${mdCell(groupLabel(g, r.groupBy))} | ${groupMoney(g, r)} | ${g.records.toLocaleString('en-US')} | ${mdCell(quantityList(Object.fromEntries(Object.entries(g.byQuantity).map(([k, v]) => [k, v.quantity]))))} | ${mdCell([g.unpriced ? quantityList(g.unpriced) : '', missingText(g)].filter(Boolean).join('; '))} |`);
    } else {
      const width = Math.max(...shown.map((g) => groupLabel(g, r.groupBy).length));
      for (const g of shown) {
        const priced = quantityList(Object.fromEntries(Object.entries(g.byQuantity).map(([k, v]) => [k, v.quantity])));
        out.push(`  ${groupLabel(g, r.groupBy).padEnd(width)}  ${groupMoney(g, r).padStart(14)}  ${count(g.records, 'request')}${priced ? `: ${priced}` : ''}${g.unpriced ? `; not priced: ${quantityList(g.unpriced)}` : ''}${g.missingCounts ? `; ${missingText(g)}` : ''}`);
      }
    }
    if (r.groups.length > SHOWN) out.push('', `${md ? '' : '  '}And ${r.groups.length - SHOWN} more, in the JSON report (-o).`);
  }

  if (r.unpriced.length > 0) {
    out.push('', md ? '### Not priced (left out of the total)' : 'Not priced (left out of the total):');
    if (md) out.push('');
    for (const u of r.unpriced) out.push(`${md ? '- ' : '  '}${u.provider} ${u.model}: ${grouped(u.units)} ${u.quantity} in ${count(u.records, 'request')}: ${unpricedWhy(u, r.sources.prices)}`);
  }

  if (r.budgets.length > 0) {
    out.push('', md ? '### Budgets' : 'Budgets:');
    if (md) out.push('');
    for (const x of r.budgets) {
      out.push(`${md ? '- ' : '  '}${budgetName(x)}: ${money(x, r)} of ${grouped(x.limit)} ${r.currency.toUpperCase()} (${x.usedPercent}%): ${x.exceeded ? b('over the limit') : x.records === 0 ? 'no usage matched it' : 'within the limit'}`);
    }
    if (!r.complete) out.push('', `${md ? '' : '  '}Usage that is not priced, came without its counts or is not mapped is not counted against a budget, so one within its limit here may not be.`);
  }

  if (r.reported) out.push(...reportedLines(r, r.reported, md));

  if (r.priceVersions.length > 0) {
    out.push('', md ? '### Prices used' : 'Prices used:');
    if (md) out.push('');
    for (const v of r.priceVersions) {
      const when = v.when ? `, when ${Object.entries(v.when).map(([k, x]) => `${k} is ${x}`).join(' and ')}` : '';
      const dates = v.from || v.until ? `, ${v.from ? `from ${day(v.from)}` : ''}${v.from && v.until ? ' ' : ''}${v.until ? `until ${day(v.until)}` : ''}` : '';
      out.push(`${md ? '- ' : '  '}${md ? `\`${v.id}\`` : v.id} ${v.provider} ${v.model}${dates}${when}: ${inOrder(Object.entries(v.rates)).map(([k, x]) => `${k} ${x}`).join(', ')} ${r.currency.toUpperCase()} per ${grouped(v.per)}${v.source ? ` (${v.source})` : ''}`);
    }
  }

  const i = r.ingestion;
  const read = [`${count(i.read, 'record')} read`, `${i.counted.toLocaleString('en-US')} counted`];
  if (i.before || i.after) read.push(`${i.before.toLocaleString('en-US')} before the period and ${i.after.toLocaleString('en-US')} after it left out`);
  if (i.duplicates) read.push(`${count(i.duplicates, 'repeat')} of a record already read counted once`);
  if (i.conflicts.count) read.push(`${count(i.conflicts.count, 'record')} with a reused ID not counted`);
  out.push('', `${read.join('; ')}.`);
  if (i.emptyCacheCounts) out.push(`${count(i.emptyCacheCounts, 'request')} had no value for a cached token count that is charged for, read as none: many exports leave it out when nothing was cached.`);
  out.push('', md ? `<sub>${r.notice}</sub>` : r.notice);
  return out;
}

export function formatCostText(r: CostReport): string {
  return `${lines(r, false).join('\n')}\n`;
}

export function formatCostMarkdown(r: CostReport): string {
  return `${lines(r, true).join('\n')}\n`;
}
