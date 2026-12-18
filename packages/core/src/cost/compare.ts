/**
 * The estimate beside the provider's own record of the same period.
 *
 *   usage: what your records counted for a model, against what the provider counted (per provider, model and
 *          quantity). Usage the provider counted and your records never saw is usage nobody could have billed.
 *   cost:  what your records and your price book come to for a model, against what the provider says it cost.
 *          A difference is a wrong price book, a discount the book does not have, or usage on one side only.
 *
 * The two bases are never added together or netted: every row holds both figures and the difference, and each
 * keeps its name (`estimated`, `reported`). Nothing here is a finding of the assurance report, nothing enters
 * revenue at risk, and every difference is something to look into, not a confirmed loss: a provider's report covers
 * the whole organization (other products, internal use), moves for days after the fact, and is not the invoice.
 *
 * Whole-period only: a bucket of the provider's report is used when it lies inside the period. One that crosses
 * an edge of the period cannot be divided and is left out, and the result says so.
 */
import { Decimal } from '../decimal.js';
import { ConfigError } from '../config.js';
import { parseTimestamp } from '../meter.js';
import type { CostEstimate } from './estimate.js';
import { COST_PROVIDERS, joinStretches, type CostProviderId, type ProviderReportFile, type ProviderReportFormat, type ProviderReportKind, type ReportedCostRow, type ReportedUsageRow } from './provider-report.js';
import { TOKEN_CLASSES } from './tokens.js';

const D = Decimal.clone({ precision: 120, toExpNeg: -60, toExpPos: 120 });
type Dec = InstanceType<typeof D>;

/**
 * `not_in_report`: recorded, and the report given does not say: it does not cover this model or quantity, or some of it
 * could not be read by model. Not the same as `only_recorded`, where the report covers it and holds none.
 */
export type DifferenceStatus = 'match' | 'reported_more' | 'reported_less' | 'only_recorded' | 'only_reported' | 'not_in_report';

export interface UsageDifference {
  provider: CostProviderId;
  /** The provider's name for the model. */
  model: string;
  quantity: string;
  /** From your records. */
  recorded: string;
  /** From the provider's report. Null when the report does not say (`not_in_report`). */
  reported: string | null;
  /** reported − recorded. Null with `reported`. */
  difference: string | null;
  /** The difference as a share of the provider's figure, in percent to two decimals. Absent when that figure is 0. */
  percent?: string;
  status: DifferenceStatus;
}

export interface CostDifference {
  provider: CostProviderId;
  model: string;
  /** Your records priced with your price book. Not the whole when `estimateIncomplete`. */
  estimated: string;
  /** Null when the report does not say (`not_in_report`). */
  reported: string | null;
  /** At list price, where every row of the provider's report for the model has one. */
  reportedList?: string;
  difference: string | null;
  percent?: string;
  status: DifferenceStatus;
  /** Some of the model's usage has no price, came without its counts, or is in a count the export is not read for. */
  estimateIncomplete?: true;
  priceVersions: string[];
}

export interface ProviderComparison {
  /** What the provider's figures are: its own report. Never what it invoiced. */
  basis: 'provider_reported';
  /** How far any difference here can be taken: something to look into. */
  confidence: 'investigate';
  tolerancePercent: string;
  sources: {
    kind: ProviderReportKind; provider: CostProviderId; format: ProviderReportFormat; source: string; pages: number; rows: number;
    /** Rows whose bucket is inside the period, entirely outside it, or across one of its edges (left out). */
    inPeriod: number; outside: number; acrossEdge: number;
    firstBucket?: string; lastBucket?: string; refreshedAt?: string; moreFollow: boolean; notKept: string[];
  }[];
  /** Rows given twice with the same values, counted once. */
  duplicates: number;
  usage: UsageDifference[];
  cost: CostDifference[];
  /** Reported cost that names no model (web search, code execution, an ungrouped total): nothing to set beside it. */
  otherCost: { provider: CostProviderId; kind: string | null; currency: string; amount: string; rows: number }[];
  /** Per provider with a cost report: everything it reported in the period against everything estimated for it. */
  totals: { provider: CostProviderId; currency: string; estimated: string; reported: string; difference: string; percent?: string }[];
  /** Some of the provider's figures can still change, by its own documentation. */
  provisional: boolean;
  /** What a reader must know before using a difference. */
  notes: string[];
}

export interface CompareInput {
  estimate: CostEstimate;
  files: readonly ProviderReportFile[];
  /** When the run happens: decides which of the provider's figures can still change. */
  now: string;
  /** Your name for a model, to the provider's: `{ "anthropic/claude-sonnet-4-5": "claude-sonnet-4-5-20250929" }`. */
  modelAliases?: Readonly<Record<string, string>>;
  /** Differences up to this share of the provider's figure count as a match. Default 1. */
  tolerancePercent?: string;
}

/** What a provider's usage report counts besides the token classes; anything else recorded is on no row of it. */
const ALSO_COUNTED: Record<CostProviderId, readonly string[]> = { openai: [], anthropic: ['web_search_requests'] };

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const classRank = (k: string) => { const i = (TOKEN_CLASSES as readonly string[]).indexOf(k); return i === -1 ? TOKEN_CLASSES.length : i; };

function difference(mine: Dec | undefined, theirs: Dec | undefined, tolerance: Dec): { difference: string; percent?: string; status: DifferenceStatus } {
  const a = mine ?? new D(0);
  const b = theirs ?? new D(0);
  const diff = b.minus(a);
  const percent = b.isZero() ? undefined : diff.div(b).times(100);
  const status: DifferenceStatus = theirs === undefined ? 'only_recorded' : mine === undefined ? 'only_reported'
    : diff.isZero() || percent?.abs().lessThanOrEqualTo(tolerance) ? 'match' : diff.isPositive() ? 'reported_more' : 'reported_less';
  return { difference: diff.toFixed(), ...(percent ? { percent: percent.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2) } : {}), status };
}

/** The end of the calendar month (UTC) a bucket ending at `endMs` falls in, plus `days`. */
function settledAt(endMs: number, days: number): number {
  const last = new Date(endMs - 1);
  return Date.UTC(last.getUTCFullYear(), last.getUTCMonth() + 1, 1) + days * 86_400_000;
}

const stamp = (ms: number) => new Date(ms).toISOString().replace(/T00:00:00\.000Z$/, '').replace(/\.000Z$/, 'Z');

/**
 * The time from `start` to `until` that no file of one report covers: where it has no bucket, and after it was last
 * refreshed. A hole between two buckets counts only when the report lists its quiet days: one that leaves them out has
 * such a hole on every quiet day. Rows without buckets do not say what was asked for, so only the refresh time counts.
 */
function notCovered(files: readonly ProviderReportFile[], start: number, until: number): { start: number; end: number }[] {
  if (files.length === 0 || until <= start) return [];
  const time = (t: string) => parseTimestamp(t)!;
  const covered = joinStretches(files.flatMap((f): { start: string; end: string }[] => {
    const to = f.refreshedAt === undefined ? Number.POSITIVE_INFINITY : time(f.refreshedAt);
    const ranges = f.covered ? f.covered.stretches.map((c) => [time(c.start), Math.min(time(c.end), to)] as const) : [[start, Math.min(until, to)] as const];
    return ranges.filter(([s, e]) => e > s && s < until && e > start).map(([s, e]) => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() }));
  }));
  // Nothing in the period at all: said on its own ("none of its rows is in the period", "holds no rows").
  if (covered.length === 0) return [{ start, end: until }];
  const listsEmpty = files.some((f) => f.covered?.listsEmpty);
  const gaps: { start: number; end: number }[] = [];
  let at = start;
  covered.forEach((c, i) => {
    if (time(c.start) > at && (i === 0 || listsEmpty)) gaps.push({ start: at, end: time(c.start) });
    at = Math.max(at, time(c.end));
  });
  if (at < until) gaps.push({ start: at, end: until });
  return gaps;
}

export function compareWithProvider(input: CompareInput): ProviderComparison {
  const { estimate } = input;
  const start = parseTimestamp(estimate.period.start)!;
  const end = parseTimestamp(estimate.period.end)!;
  const now = parseTimestamp(input.now);
  if (now === null) throw new ConfigError(`now "${input.now}" is not a time with a time zone`);
  const tolText = input.tolerancePercent ?? '1';
  if (!/^\d+(\.\d+)?$/.test(tolText) || new D(tolText).greaterThan(100)) throw new ConfigError(`tolerancePercent must be a number from 0 to 100 (got "${tolText}")`);
  const tolerance = new D(tolText);
  const notes: string[] = [];
  const sources: ProviderComparison['sources'] = [];
  const seen = new Map<string, { print: string; ref: string }>();
  let duplicates = 0;
  let provisional = false;
  const provisionalProviders = new Set<string>();

  const usage = new Map<string, { provider: CostProviderId; model: string; quantities: Map<string, Dec> }>();
  const cost = new Map<string, { provider: CostProviderId; model: string; amount: Dec; list: Dec; listRows: number; rows: number }>();
  const other = new Map<string, { provider: CostProviderId; kind: string | null; currency: string; amount: Dec; rows: number }>();
  const reportedTotal = new Map<CostProviderId, { currency: string; amount: Dec }>();
  const unmodelled = new Map<CostProviderId, { rows: number }>();
  const has = { usage: new Set<CostProviderId>(), cost: new Set<CostProviderId>() };
  const partRead = { usage: new Set<CostProviderId>(), cost: new Set<CostProviderId>() };
  const skipCost = new Set<CostProviderId>();
  /** Cost rows in the period, per provider: all of them, and those that name a model. */
  const costRows = new Map<CostProviderId, { all: number; modelled: number }>();
  /** OpenAI's split of a row's tokens by kind (audio, image), added up per provider. */
  const byKind = new Map<CostProviderId, Map<string, Dec>>();

  // One provider's report in two forms (Anthropic's analytics and its older report) is the same usage twice.
  const forms = new Map<string, ProviderReportFile>();
  for (const file of input.files) {
    // A page with no rows reads as either form: it says nothing about which the report is.
    if (file.usage.length + file.cost.length === 0) continue;
    const k = `${file.provider} ${file.kind}`;
    const first = forms.get(k);
    if (first && first.format !== file.format) throw new ConfigError(`${file.source} and ${first.source} are two forms of ${COST_PROVIDERS[file.provider].name}'s ${file.kind} report (${file.format}, ${first.format}). Together they would count the same ${file.kind} twice: pass one`);
    if (!first) forms.set(k, file);
  }

  for (const file of input.files) {
    let repeated = 0;
    const src: ProviderComparison['sources'][number] = {
      kind: file.kind, provider: file.provider, format: file.format, source: file.source, pages: file.pages, rows: 0, inPeriod: 0, outside: 0, acrossEdge: 0,
      ...(file.refreshedAt ? { refreshedAt: file.refreshedAt } : {}), moreFollow: file.moreFollow, notKept: [...file.notKept],
    };
    sources.push(src);
    has[file.kind].add(file.provider);
    const refreshed = file.refreshedAt ? parseTimestamp(file.refreshedAt) : null;
    const settles = COST_PROVIDERS[file.provider].settlesDaysAfterMonthEnd;
    const rows: (ReportedUsageRow | ReportedCostRow)[] = file.kind === 'usage' ? file.usage : file.cost;
    for (const row of rows) {
      src.rows++;
      const s = parseTimestamp(row.start)!;
      const e = parseTimestamp(row.end)!;
      if (e <= start || s >= end) { src.outside++; continue; }
      if (s < start || e > end) { src.acrossEdge++; continue; }
      const first = seen.get(row.key);
      if (first) {
        if (first.print !== row.print) throw new ConfigError(`${row.ref} and ${first.ref} are the same bucket and grouping of ${COST_PROVIDERS[row.provider].name}'s report with different values. A later copy of a report replaces an earlier one: pass only the newer file`);
        duplicates++;
        repeated++;
        continue;
      }
      seen.set(row.key, { print: row.print, ref: row.ref });
      src.inPeriod++;
      if (src.firstBucket === undefined || row.start < src.firstBucket) src.firstBucket = row.start;
      if (src.lastBucket === undefined || row.end > src.lastBucket) src.lastBucket = row.end;
      if ((refreshed !== null && e > refreshed) || (settles !== null && now < settledAt(e, settles))) { provisional = true; provisionalProviders.add(file.provider); }

      if ('quantities' in row) {
        if (row.model === null) {
          let u = unmodelled.get(row.provider);
          if (!u) { u = { rows: 0 }; unmodelled.set(row.provider, u); }
          u.rows++;
          continue;
        }
        const k = JSON.stringify([row.provider, row.model]);
        let m = usage.get(k);
        if (!m) { m = { provider: row.provider, model: row.model, quantities: new Map() }; usage.set(k, m); }
        for (const [name, v] of Object.entries(row.quantities)) m.quantities.set(name, (m.quantities.get(name) ?? new D(0)).plus(v));
        if (row.byKind) {
          let kinds = byKind.get(row.provider);
          if (!kinds) { kinds = new Map(); byKind.set(row.provider, kinds); }
          for (const [name, v] of Object.entries(row.byKind)) kinds.set(name, (kinds.get(name) ?? new D(0)).plus(v));
        }
      } else {
        if (row.currency !== estimate.currency) { skipCost.add(row.provider); continue; }
        const n = costRows.get(row.provider) ?? { all: 0, modelled: 0 };
        n.all++;
        if (row.model !== null) n.modelled++;
        costRows.set(row.provider, n);
        const total = reportedTotal.get(row.provider) ?? { currency: row.currency, amount: new D(0) };
        total.amount = total.amount.plus(row.amount);
        reportedTotal.set(row.provider, total);
        if (row.model === null) {
          const k = JSON.stringify([row.provider, row.kind]);
          const o = other.get(k) ?? { provider: row.provider, kind: row.kind, currency: row.currency, amount: new D(0), rows: 0 };
          o.amount = o.amount.plus(row.amount);
          o.rows++;
          other.set(k, o);
          continue;
        }
        const k = JSON.stringify([row.provider, row.model]);
        let c = cost.get(k);
        if (!c) { c = { provider: row.provider, model: row.model, amount: new D(0), list: new D(0), listRows: 0, rows: 0 }; cost.set(k, c); }
        c.amount = c.amount.plus(row.amount);
        c.rows++;
        if (row.listAmount !== undefined) { c.list = c.list.plus(row.listAmount); c.listRows++; }
      }
    }
    const what = `${file.source} (${COST_PROVIDERS[file.provider].name}, ${file.kind})`;
    // Part of the report was not read: a model it does not list may be in that part.
    if (file.moreFollow || src.acrossEdge > 0) partRead[file.kind].add(file.provider);
    if (src.rows === 0) notes.push(`${what} holds no rows${file.moreFollow ? '' : ': there is nothing in it to set beside your records'}.`);
    if (file.moreFollow) notes.push(`${what} ends with a page that says more pages follow: it is not the provider's whole answer, and every figure from it is too low until the rest is fetched.`);
    if (src.acrossEdge > 0) notes.push(`${what}: ${src.acrossEdge} row${src.acrossEdge === 1 ? '' : 's'} cover a time that crosses an edge of the period and cannot be divided, so ${src.acrossEdge === 1 ? 'it is' : 'they are'} left out. Fetch the report in buckets that end where the period ends (days, in UTC).`);
    if (src.rows > 0 && src.inPeriod === 0 && src.acrossEdge === 0 && repeated === 0) notes.push(`${what}: none of its ${src.rows} row${src.rows === 1 ? '' : 's'} is in the period.`);
    if (file.notKept.length > 0) notes.push(`${what} is grouped by ${file.notKept.join(', ')}, which Kirbege does not carry into its report (they name a person, a key or a session). The amounts are all counted.`);
  }

  // Part of the period is in no file of a report: what it does not list may have been used then, and what it lists may
  // be too low. A report saved halfway through the month read as the provider counting nothing for the rest of it.
  const until = Math.min(end, now);
  for (const kind of ['usage', 'cost'] as const) {
    for (const provider of has[kind]) {
      const files = input.files.filter((f) => f.kind === kind && f.provider === provider);
      const gaps = notCovered(files, start, until);
      if (gaps.length === 0) continue;
      partRead[kind].add(provider);
      // Nothing in the period, or more pages that were not saved: each file's own note says so.
      if ((gaps.length === 1 && gaps[0]!.start === start && gaps[0]!.end === until) || files.some((f) => f.moreFollow)) continue;
      const refreshed = files.map((f) => f.refreshedAt).filter((t): t is string => t !== undefined).sort(cmp).at(-1);
      const stale = refreshed !== undefined && parseTimestamp(refreshed)! < until;
      if (stale) provisional = true;
      const many = files.length > 1;
      notes.push(`${files.map((f) => f.source).join(', ')} (${COST_PROVIDERS[provider].name}, ${kind}) ${many ? 'say' : 'says'} nothing about ${gaps.map((g) => `${stamp(g.start)} to ${stamp(g.end)}`).join(', ')}${stale ? ` (last refreshed ${stamp(parseTimestamp(refreshed)!)})` : ''}. If anything was used then, ${many ? 'their' : 'its'} figures are too low by it, so a model ${many ? 'they do' : 'it does'} not list is not shown as 0. Fetch the report again for the whole period.`);
    }
  }

  for (const provider of skipCost) {
    notes.push(`${COST_PROVIDERS[provider].name}'s cost is reported in a currency other than the price book's (${estimate.currency.toUpperCase()}). Kirbege does not convert currencies, so its cost is not compared.`);
    reportedTotal.delete(provider);
    for (const [k, c] of cost) if (c.provider === provider) cost.delete(k);
    for (const [k, o] of other) if (o.provider === provider) other.delete(k);
  }
  for (const [provider, u] of unmodelled) notes.push(`${COST_PROVIDERS[provider].name}'s usage report has ${u.rows === 1 ? '1 row that names' : `${u.rows} rows that name`} no model, so ${u.rows === 1 ? 'it' : 'they'} cannot be set beside your records by model: fetch the report grouped by model.`);

  // A report with no model on any row in the period has nothing to set beside a model of yours: fetched without a
  // grouping, for another month, or empty. Without this, every model would read as "only in your records", against a
  // provider that reported all of it under no model, or was not asked about the period.
  const costByModel = (p: CostProviderId) => (costRows.get(p)?.modelled ?? 0) > 0;
  const usageByModel = new Set([...usage.values()].map((u) => u.provider));
  /** Whether a provider's usage report says nothing about what it does not list: some of it was not read by model, or it covers only some calls. */
  const usageInPart = (p: CostProviderId) => p === 'openai' || partRead.usage.has(p) || unmodelled.has(p);
  for (const [provider, n] of costRows) {
    if (!skipCost.has(provider) && n.all > 0 && !costByModel(provider)) notes.push(`${COST_PROVIDERS[provider].name}'s cost report has ${n.all === 1 ? '1 row and it names no model' : `${n.all} rows and none names a model`}, so its cost cannot be set beside your estimate by model: fetch the report grouped by model. Everything it reported is still set against everything estimated.`);
  }
  for (const [provider, kinds] of byKind) {
    const list = [...kinds.entries()].sort(([a], [b]) => cmp(a, b)).map(([name, v]) => `${name} ${v.toFixed()}`).join(', ');
    notes.push(`${COST_PROVIDERS[provider].name}'s usage report also counts tokens by kind (${list}). Its reference does not say whether these are a part of the input and output counts or beside them: Kirbege reads them as a part and adds nothing. Audio and image tokens have prices of their own, so an estimate at text prices will differ for these models.`);
  }

  // Your records, under the provider's name for each model.
  const aliases = input.modelAliases ?? {};
  const recorded = new Map<string, { provider: string; model: string; quantities: Map<string, Dec>; cost: Dec; incomplete: boolean; versions: Set<string> }>();
  for (const m of estimate.byModel) {
    // A model's name comes from the data: only a name the config wrote is an alias.
    const model = Object.hasOwn(aliases, m.model) ? aliases[m.model]! : m.model;
    const k = JSON.stringify([m.provider, model]);
    let r = recorded.get(k);
    if (!r) { r = { provider: m.provider, model, quantities: new Map(), cost: new D(0), incomplete: false, versions: new Set() }; recorded.set(k, r); }
    for (const [name, v] of Object.entries(m.quantities)) r.quantities.set(name, (r.quantities.get(name) ?? new D(0)).plus(v));
    r.cost = r.cost.plus(m.cost);
    if (m.unpriced || m.missingCounts || m.notMapped) r.incomplete = true;
    for (const id of m.priceVersions) r.versions.add(id);
  }

  const usageOut: UsageDifference[] = [];
  const costOut: CostDifference[] = [];
  const keys = [...new Set([...recorded.keys(), ...usage.keys(), ...cost.keys()])].sort();
  const estimatedTotal = new Map<string, Dec>();
  /** Models of yours that a usage report read or given in part does not list. */
  const notListed = new Map<CostProviderId, Set<string>>();
  for (const k of keys) {
    const [provider, model] = JSON.parse(k) as [CostProviderId, string];
    const mine = recorded.get(k);
    if (mine) estimatedTotal.set(provider, (estimatedTotal.get(provider) ?? new D(0)).plus(mine.cost));
    if (has.usage.has(provider) && usageByModel.has(provider)) {
      const theirs = usage.get(k);
      const names = [...new Set([...(mine?.quantities.keys() ?? []), ...(theirs?.quantities.keys() ?? [])])].sort((a, b) => classRank(a) - classRank(b) || cmp(a, b));
      for (const quantity of names) {
        const a = mine?.quantities.get(quantity);
        const b = theirs?.quantities.get(quantity);
        const counted = (TOKEN_CLASSES as readonly string[]).includes(quantity) || ALSO_COUNTED[provider].includes(quantity);
        if (b === undefined && (!counted || (!theirs && usageInPart(provider)))) {
          usageOut.push({ provider, model, quantity, recorded: a!.toFixed(), reported: null, difference: null, status: 'not_in_report' });
          if (!theirs && counted) notListed.set(provider, (notListed.get(provider) ?? new Set()).add(model));
          continue;
        }
        usageOut.push({ provider, model, quantity, recorded: (a ?? new D(0)).toFixed(), reported: (b ?? new D(0)).toFixed(), ...difference(a, b, tolerance) });
      }
    }
    if (has.cost.has(provider) && !skipCost.has(provider) && costByModel(provider)) {
      const theirs = cost.get(k);
      // A model with no cost on either side (recorded usage that is all unpriced, and nothing reported) has nothing to compare.
      if (!theirs && (!mine || (mine.cost.isZero() && !mine.incomplete))) continue;
      if (!theirs && partRead.cost.has(provider)) {
        costOut.push({ provider, model, estimated: mine!.cost.toFixed(), reported: null, difference: null, status: 'not_in_report', ...(mine!.incomplete ? { estimateIncomplete: true as const } : {}), priceVersions: [...mine!.versions].sort() });
        continue;
      }
      costOut.push({
        provider, model, estimated: (mine?.cost ?? new D(0)).toFixed(), reported: (theirs?.amount ?? new D(0)).toFixed(),
        ...(theirs && theirs.listRows === theirs.rows ? { reportedList: theirs.list.toFixed() } : {}),
        ...difference(mine ? mine.cost : undefined, theirs?.amount, tolerance),
        ...(mine?.incomplete ? { estimateIncomplete: true as const } : {}), priceVersions: mine ? [...mine.versions].sort() : [],
      });
    }
  }

  for (const [provider, models] of notListed) {
    const list = [...models].sort(cmp);
    const some = `${list.slice(0, 5).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`;
    notes.push(provider === 'openai'
      ? `OpenAI's usage report covers completions only. Embeddings, images, audio and other calls are in reports Kirbege does not read, so a model it does not list is not shown as 0: ${some}.`
      : `Part of ${COST_PROVIDERS[provider].name}'s usage report could not be set beside your records, so a model it does not list is not shown as 0: ${some}.`);
  }

  const recordedProviders = new Set(estimate.byModel.map((m) => m.provider));
  const withoutReport = [...recordedProviders].filter((p) => !has.usage.has(p as CostProviderId) && !has.cost.has(p as CostProviderId)).sort();
  if (withoutReport.length > 0) notes.push(`No report was given for ${withoutReport.join(', ')}: ${withoutReport.length === 1 ? 'its' : 'their'} usage and cost are estimated only, with nothing to set beside them.`);
  for (const provider of provisionalProviders) {
    const days = COST_PROVIDERS[provider as CostProviderId].settlesDaysAfterMonthEnd;
    notes.push(`${COST_PROVIDERS[provider as CostProviderId].name}'s figures for this period can still change${days !== null ? `: it revises a month's values until about ${days} days after the month ends, and a report is partial after the time it was last refreshed` : ''}. Run again once they have settled before acting on a difference.`);
  }
  if (!estimate.complete && costOut.some((c) => c.estimateIncomplete)) notes.push('Where the estimate is marked incomplete, some of that model\'s recorded usage has no price, came without its token counts, or is in a count the mapping does not read: the estimate is off by that usage, and the difference is not all the provider\'s.');

  return {
    basis: 'provider_reported', confidence: 'investigate', tolerancePercent: tolerance.toFixed(), sources, duplicates,
    usage: usageOut, cost: costOut,
    otherCost: [...other.values()].sort((a, b) => cmp(a.provider, b.provider) || cmp(a.kind ?? '', b.kind ?? '')).map((o) => ({ provider: o.provider, kind: o.kind, currency: o.currency, amount: o.amount.toFixed(), rows: o.rows })),
    totals: [...reportedTotal.entries()].sort(([a], [b]) => cmp(a, b)).map(([provider, t]) => {
      const estimated = estimatedTotal.get(provider) ?? new D(0);
      const { difference: diff, percent } = difference(estimated, t.amount, tolerance);
      return { provider, currency: t.currency, estimated: estimated.toFixed(), reported: t.amount.toFixed(), difference: diff, ...(percent !== undefined ? { percent } : {}) };
    }),
    provisional, notes,
  };
}
