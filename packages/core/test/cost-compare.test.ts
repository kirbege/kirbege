/** The estimate beside the provider's own report: every figure here is worked by hand in the comments. */
import { describe, expect, it } from 'vitest';
import {
  buildCostReport, compareWithProvider, ConfigError, costReportSchema, estimateCosts, formatCostMarkdown, formatCostText, parsePriceBook, parseProviderReport,
  type AiUsageRecord, type CostEstimate, type ProviderReportFile,
} from '../src/index.js';

const period = { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' };
const BOOK = parsePriceBook({ version: 1, currency: 'usd', prices: [
  { provider: 'anthropic', model: 'sonnet', rates: { input: '3', output: '15' } },
  { provider: 'anthropic', model: 'haiku', rates: { input: '1' } },
  { provider: 'openai', model: 'mini', rates: { input: '0.2', output: '0.8' } },
] }, 'prices.yml');
let n = 0;
const rec = (provider: string, model: string, quantities: Record<string, string>): AiUsageRecord => ({ id: `r${++n}`, timestamp: '2026-11-10T12:00:00Z', provider, model, customer: 'acme', quantities, ref: `usage.csv: row ${n}` });
const estimate = (records: AiUsageRecord[]): CostEstimate => estimateCosts({ period, book: BOOK, records });
// sonnet: 10M input (30) + 1M output (15) = 45. haiku: 2M input = 2. mini: 1M input (0.20) + 500k output (0.40) = 0.60.
const RECORDS = [rec('anthropic', 'sonnet', { input: '10000000', output: '1000000' }), rec('anthropic', 'haiku', { input: '2000000' }), rec('openai', 'mini', { input: '1000000', output: '500000' })];

const day = (d: number) => `2026-11-${String(d).padStart(2, '0')}T00:00:00Z`;
const group = (over: Record<string, unknown> = {}) => ({ model: 'sonnet', workspace_id: null, api_key_id: null, ...over });
const usageRow = (d: number, model: string | null, input: number, output: number, over: Record<string, unknown> = {}) => ({
  starting_at: day(d), ending_at: day(d + 1), group: group({ model, ...over }),
  usage: { uncached_input_tokens: input, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }, cache_read_input_tokens: 0, output_tokens: output, server_tool_use: { web_search_requests: 0 }, requests: 1 },
});
const costRow = (d: number, model: string | null, cents: string, over: Record<string, unknown> = {}, currency = 'USD') => ({
  starting_at: day(d), ending_at: day(d + 1), group: group({ model, cost_type: model ? 'tokens' : 'web_search', ...over }), cost: { currency, amount: cents, list_amount: cents, requests: null },
});
const anthropic = (kind: 'usage' | 'cost', rows: unknown[], over: Record<string, unknown> = {}, source = `anthropic-${kind}.json`): ProviderReportFile =>
  parseProviderReport(JSON.stringify({ data: rows, has_more: false, next_page: null, data_refreshed_at: '2026-12-09T00:00:00Z', ...over }), source, kind);
const SETTLED = '2026-12-10T00:00:00Z';
const compare = (files: ProviderReportFile[], extra: { records?: AiUsageRecord[]; now?: string; tolerancePercent?: string; modelAliases?: Record<string, string> } = {}) => {
  const { records, now, ...rest } = extra;
  return compareWithProvider({ estimate: estimate(records ?? RECORDS), files, now: now ?? SETTLED, ...rest });
};

describe('usage: your records against the provider\'s count', () => {
  it('sets each quantity of each model side by side, and names which side has more', () => {
    const c = compare([anthropic('usage', [
      usageRow(9, 'sonnet', 6000000, 600000), usageRow(10, 'sonnet', 4500000, 400000),   // input 10.5M: 500k more than recorded; output 1M: the same
      usageRow(10, 'opus', 70000, 0),                                                       // a model the records never saw
    ])]);
    expect(c).toMatchObject({ basis: 'provider_reported', confidence: 'investigate', tolerancePercent: '1', provisional: false, duplicates: 0, cost: [], totals: [], otherCost: [] });
    expect(c.usage).toEqual([
      { provider: 'anthropic', model: 'haiku', quantity: 'input', recorded: '2000000', reported: '0', difference: '-2000000', status: 'only_recorded' },
      { provider: 'anthropic', model: 'opus', quantity: 'input', recorded: '0', reported: '70000', difference: '70000', percent: '100.00', status: 'only_reported' },
      // 500,000 of 10,500,000 is 4.76%.
      { provider: 'anthropic', model: 'sonnet', quantity: 'input', recorded: '10000000', reported: '10500000', difference: '500000', percent: '4.76', status: 'reported_more' },
      { provider: 'anthropic', model: 'sonnet', quantity: 'output', recorded: '1000000', reported: '1000000', difference: '0', percent: '0.00', status: 'match' },
    ]);
    // OpenAI's records are not compared with anything: no report was given for it, and the result says so.
    expect(c.notes).toEqual(['No report was given for openai: its usage and cost are estimated only, with nothing to set beside them.']);
  });

  it('a difference up to the tolerance is a match, and one digit past it is not', () => {
    // Reported 10,000,000 against recorded 10,000,000 ± 100,000 is exactly 1%.
    const at = (input: number, tolerancePercent?: string) => compare([anthropic('usage', [usageRow(9, 'sonnet', input, 1000000)])], { records: [RECORDS[0]!], ...(tolerancePercent ? { tolerancePercent } : {}) }).usage[0]!;
    // (reported − recorded) ÷ reported: 100,000 ÷ 10,100,000 = 0.99%; 102,000 ÷ 10,102,000 = 1.0097%.
    expect(at(10100000)).toMatchObject({ percent: '0.99', status: 'match' });
    expect(at(10102000)).toMatchObject({ percent: '1.01', status: 'reported_more' });
    expect(at(9900000)).toMatchObject({ difference: '-100000', percent: '-1.01', status: 'reported_less' });
    expect(at(9900000, '1.5')).toMatchObject({ status: 'match' });
    expect(at(10000001, '0')).toMatchObject({ difference: '1', status: 'reported_more' });
    expect(at(10000000, '0')).toMatchObject({ status: 'match' });
    for (const bad of ['-1', '101', '1e1', 'one']) expect(() => at(10000000, bad), bad).toThrow(/tolerancePercent must be a number from 0 to 100/);
  });

  it('your name for a model is matched to the provider\'s through modelAliases, and two of yours can be one of theirs', () => {
    const records = [rec('anthropic', 'gateway/sonnet', { input: '4000000' }), rec('anthropic', 'sonnet-latest', { input: '6000000', output: '1000000' })];
    const file = anthropic('usage', [usageRow(9, 'sonnet', 10000000, 1000000)]);
    expect(compare([file], { records }).usage.map((u) => [u.model, u.status])).toEqual([['gateway/sonnet', 'only_recorded'], ['sonnet', 'only_reported'], ['sonnet', 'only_reported'], ['sonnet-latest', 'only_recorded'], ['sonnet-latest', 'only_recorded']]);
    const c = compare([file], { records, modelAliases: { 'gateway/sonnet': 'sonnet', 'sonnet-latest': 'sonnet' } });
    expect(c.usage.map((u) => [u.model, u.quantity, u.recorded, u.status])).toEqual([['sonnet', 'input', '10000000', 'match'], ['sonnet', 'output', '1000000', 'match']]);
  });

  it('uses the buckets inside the period, counts those outside it, and leaves out one that crosses its edge', () => {
    const file = anthropic('usage', [
      usageRow(30, 'sonnet', 10000000, 1000000),                                                                      // 30 November to 1 December: the last day
      { ...usageRow(1, 'sonnet', 5, 5), starting_at: '2026-10-31T00:00:00Z', ending_at: '2026-11-01T00:00:00Z' },      // ends where the period starts: outside
      { ...usageRow(1, 'sonnet', 7, 7), starting_at: '2026-12-01T00:00:00Z', ending_at: '2026-12-02T00:00:00Z' },      // starts where it ends: outside
      { ...usageRow(1, 'sonnet', 9, 9), starting_at: '2026-10-31T12:00:00Z', ending_at: '2026-11-01T12:00:00Z' },      // across the start
      { ...usageRow(1, 'sonnet', 9, 9), starting_at: '2026-11-01T00:00:00Z', ending_at: '2027-01-01T00:00:00Z' },      // longer than the period
    ]);
    const c = compare([file], { records: [RECORDS[0]!], now: '2027-02-01T00:00:00Z' });
    expect(c.sources[0]).toMatchObject({ rows: 5, inPeriod: 1, outside: 2, acrossEdge: 2, firstBucket: '2026-11-30T00:00:00Z', lastBucket: '2026-12-01T00:00:00Z' });
    expect(c.usage.map((u) => [u.reported, u.status])).toEqual([['10000000', 'match'], ['1000000', 'match']]);
    expect(c.notes).toContain('anthropic-usage.json (Anthropic, usage): 2 rows cover a time that crosses an edge of the period and cannot be divided, so they are left out. Fetch the report in buckets that end where the period ends (days, in UTC).');
    const none = compare([anthropic('usage', [{ ...usageRow(1, 'sonnet', 5, 5), starting_at: '2026-10-01T00:00:00Z', ending_at: '2026-10-02T00:00:00Z' }])]);
    expect(none.notes).toContain('anthropic-usage.json (Anthropic, usage): none of its 1 row is in the period.');
    // Nothing in the period to compare with: the note, and no model of yours against a report of another month.
    expect(none.usage).toEqual([]);
    const october = compare([anthropic('cost', [{ ...costRow(1, 'sonnet', '4500'), starting_at: '2026-10-01T00:00:00Z', ending_at: '2026-10-02T00:00:00Z' }])]);
    expect([october.cost, october.totals]).toEqual([[], []]);
    expect(october.notes).toContain('anthropic-cost.json (Anthropic, cost): none of its 1 row is in the period.');
    const empty = compare([anthropic('usage', []), anthropic('cost', [])]);
    expect([empty.usage, empty.cost]).toEqual([[], []]);
    expect(empty.notes).toEqual(expect.arrayContaining(['anthropic-usage.json (Anthropic, usage) holds no rows: there is nothing in it to set beside your records.', 'anthropic-cost.json (Anthropic, cost) holds no rows: there is nothing in it to set beside your records.']));
  });

  it('a row given twice is counted once; the same bucket with other values is refused, not chosen between', () => {
    const rows = [usageRow(9, 'sonnet', 10000000, 1000000)];
    const c = compare([anthropic('usage', rows), anthropic('usage', rows, {}, 'copy.json')], { records: [RECORDS[0]!] });
    expect(c.duplicates).toBe(1);
    expect(c.sources.map((s) => s.inPeriod)).toEqual([1, 0]);
    expect(c.usage.map((u) => u.status)).toEqual(['match', 'match']);
    expect(() => compare([anthropic('usage', rows), anthropic('usage', [usageRow(9, 'sonnet', 10000001, 1000000)], {}, 'later.json')]))
      .toThrow(/later.json: page 1, row 1 and anthropic-usage.json: page 1, row 1 are the same bucket and grouping of Anthropic's report with different values.*pass only the newer file/);
    // Rows that differ in a dimension that is not carried are different rows, and both are counted.
    const byKey = compare([anthropic('usage', [usageRow(9, 'sonnet', 6000000, 1000000, { api_key_id: 'k1' }), usageRow(9, 'sonnet', 4000000, 0, { api_key_id: 'k2' })])], { records: [RECORDS[0]!] });
    expect(byKey.usage.map((u) => [u.reported, u.status])).toEqual([['10000000', 'match'], ['1000000', 'match']]);
    expect(byKey.notes[0]).toContain('is grouped by api_key_id, which Kirbege does not carry into its report');
  });

  it('says of each file by itself that none of its rows is in the period, whatever another file repeated', () => {
    const rows = [usageRow(9, 'sonnet', 10000000, 1000000)];
    const late = parseProviderReport(JSON.stringify({ data: [{ ...usageRow(9, 'sonnet', 1, 1), starting_at: '2026-12-09T00:00:00Z', ending_at: '2026-12-10T00:00:00Z' }], has_more: false, next_page: null }), 'december.json', 'usage');
    const c = compare([anthropic('usage', rows), anthropic('usage', rows, {}, 'copy.json'), late], { records: [RECORDS[0]!] });
    expect(c.duplicates).toBe(1);
    expect(c.notes).toContain('december.json (Anthropic, usage): none of its 1 row is in the period.');
    expect(c.notes.some((n) => n.startsWith('copy.json'))).toBe(false);
  });

  it('refuses the two forms of one provider\'s report together: the same usage would be counted twice', () => {
    const legacy = parseProviderReport(JSON.stringify({ data: [{ starting_at: day(9), ending_at: day(10), results: [{ uncached_input_tokens: 10000000, cache_read_input_tokens: 0, output_tokens: 1000000, model: 'sonnet' }] }], has_more: false, next_page: null }), 'legacy.json', 'usage');
    expect(legacy.format).toBe('anthropic_legacy');
    expect(() => compare([anthropic('usage', [usageRow(9, 'sonnet', 10000000, 1000000)]), legacy]))
      .toThrow(/legacy.json and anthropic-usage.json are two forms of Anthropic's usage report \(anthropic_legacy, anthropic_analytics\).*pass one/);
    // A usage report in one form and a cost report in the other are different reports, and both are read.
    expect(() => compare([legacy, anthropic('cost', [costRow(9, 'sonnet', '4500')])])).not.toThrow();
    // A page with no rows reads as either form, so it is no second form: the last page of a report is often one.
    const empty = parseProviderReport(JSON.stringify({ data: [], has_more: false, next_page: null }), 'page2.json', 'usage');
    expect(compare([legacy, empty], { records: [RECORDS[0]!] }).usage.map((u) => u.status)).toEqual(['match', 'match']);
    expect(compare([empty, legacy], { records: [RECORDS[0]!] }).sources.map((s) => s.rows)).toEqual([0, 1]);
  });

  it('a model named like a built-in property is a model like any other', () => {
    const c = compare([anthropic('usage', [usageRow(9, 'constructor', 2000000, 0)])], { records: [rec('anthropic', 'constructor', { input: '2000000' })] });
    expect(c.usage).toEqual([{ provider: 'anthropic', model: 'constructor', quantity: 'input', recorded: '2000000', reported: '2000000', difference: '0', percent: '0.00', status: 'match' }]);
  });

  it('says when OpenAI counts audio or image tokens, which are in no class and are not added', () => {
    const row = (over: Record<string, unknown>) => ({ object: 'organization.usage.completions.result', input_tokens: 1000000, input_cached_tokens: 0, output_tokens: 500000, num_model_requests: 1, model: 'mini', ...over });
    const page = (results: unknown[][]) => JSON.stringify({ object: 'page', data: results.map((r, i) => ({ object: 'bucket', start_time: Date.parse(day(9 + i)) / 1000, end_time: Date.parse(day(10 + i)) / 1000, results: r })), has_more: false, next_page: null });
    const c = compare([parseProviderReport(page([[row({ input_audio_tokens: 300, output_audio_tokens: 20 })], [row({ input_tokens: 0, output_tokens: 0, input_audio_tokens: 5 })]]), 'openai-usage.json', 'usage')], { records: [RECORDS[2]!] });
    expect(c.usage.map((u) => [u.quantity, u.reported, u.status])).toEqual([['input', '1000000', 'match'], ['output', '500000', 'match']]);
    expect(c.notes).toContain('OpenAI\'s usage report also counts tokens by kind (input_audio_tokens 305, output_audio_tokens 20). Its reference does not say whether these are a part of the input and output counts or beside them: Kirbege reads them as a part and adds nothing. Audio and image tokens have prices of their own, so an estimate at text prices will differ for these models.');
  });

  it('rows that name no model cannot be compared by model, and the result says so', () => {
    const c = compare([anthropic('usage', [usageRow(9, null, 12000000, 1000000)])], { records: [RECORDS[0]!] });
    expect(c.usage).toEqual([]); // 12,000,000 under no model is not 0 for sonnet
    expect(c.notes).toContain('Anthropic\'s usage report has 1 row that names no model, so it cannot be set beside your records by model: fetch the report grouped by model.');
    // Some rows with a model, some without: a model that is not listed may be among those without.
    const some = compare([anthropic('usage', [usageRow(9, 'sonnet', 10000000, 1000000), usageRow(9, null, 2000000, 0)])], { records: RECORDS.slice(0, 2) });
    expect(some.usage.map((u) => [u.model, u.quantity, u.reported, u.difference, u.status])).toEqual([['haiku', 'input', null, null, 'not_in_report'], ['sonnet', 'input', '10000000', '0', 'match'], ['sonnet', 'output', '1000000', '0', 'match']]);
    expect(some.notes).toContain('Part of Anthropic\'s usage report could not be set beside your records, so a model it does not list is not shown as 0: haiku.');
  });

  it('a page is missing, or a bucket was left out: what is not listed is not 0, for usage or for cost', () => {
    const more = { has_more: true, next_page: 'page_2' };
    const c = compare([anthropic('usage', [usageRow(9, 'sonnet', 10000000, 1000000)], more), anthropic('cost', [costRow(9, 'sonnet', '4500')], more)], { records: RECORDS.slice(0, 2) });
    expect(c.usage[0]).toEqual({ provider: 'anthropic', model: 'haiku', quantity: 'input', recorded: '2000000', reported: null, difference: null, status: 'not_in_report' });
    expect(c.cost.map((x) => [x.model, x.estimated, x.reported, x.difference, x.status])).toEqual([['haiku', '2', null, null, 'not_in_report'], ['sonnet', '45', '45', '0', 'match']]);
    // The whole report, with no haiku in it: 0 is what the provider counted.
    expect(compare([anthropic('cost', [costRow(9, 'sonnet', '4500')])], { records: RECORDS.slice(0, 2) }).cost.map((x) => [x.model, x.reported, x.status])).toEqual([['haiku', '0', 'only_recorded'], ['sonnet', '45', 'match']]);
  });

  it('OpenAI\'s report covers completions only: an embeddings model, or searches, are not in it, and never 0', () => {
    const page = JSON.stringify({ object: 'page', data: [{ object: 'bucket', start_time: Date.parse(day(9)) / 1000, end_time: Date.parse(day(10)) / 1000, results: [{ object: 'organization.usage.completions.result', input_tokens: 1000000, input_cached_tokens: 0, output_tokens: 500000, model: 'mini' }] }], has_more: false, next_page: null });
    const records = [RECORDS[2]!, rec('openai', 'text-embedding-3-small', { input: '5000000' }), rec('openai', 'mini', { web_search_requests: '40' })];
    const e = estimate(records);
    const c = compareWithProvider({ estimate: e, files: [parseProviderReport(page, 'openai-usage.json', 'usage')], now: SETTLED });
    expect(c.usage.map((u) => [u.model, u.quantity, u.recorded, u.reported, u.status])).toEqual([
      ['mini', 'input', '1000000', '1000000', 'match'], ['mini', 'output', '500000', '500000', 'match'], ['mini', 'web_search_requests', '40', null, 'not_in_report'],
      ['text-embedding-3-small', 'input', '5000000', null, 'not_in_report'],
    ]);
    expect(c.notes).toContain('OpenAI\'s usage report covers completions only. Embeddings, images, audio and other calls are in reports Kirbege does not read, so a model it does not list is not shown as 0: text-embedding-3-small.');
    const r = buildCostReport(e, { generatedAt: SETTLED, sources: { usage: 'usage.csv', prices: 'prices.yml' }, reported: c });
    expect(formatCostText(r)).toContain('    OpenAI text-embedding-3-small, input: recorded 5,000,000: not in this report\n    All 2 quantities match.');
    expect(costReportSchema.parse(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });
});

describe('cost: your estimate against the provider\'s figure', () => {
  it('sets the estimate beside the reported cost by model, and keeps cost that names no model apart', () => {
    const c = compare([anthropic('cost', [
      costRow(9, 'sonnet', '2700.000000'), costRow(10, 'sonnet', '2000.000000'),   // 47.00 reported against 45 estimated
      costRow(10, 'haiku', '200.000000'),                                           // 2.00: the same
      costRow(10, 'opus', '310.5'),                                                 // 3.105, a model the records never saw
      costRow(10, null, '12.000000'), costRow(11, null, '8'),                       // web search: 0.20
    ])]);
    expect(c.usage).toEqual([]);
    expect(c.cost).toEqual([
      { provider: 'anthropic', model: 'haiku', estimated: '2', reported: '2', reportedList: '2', difference: '0', percent: '0.00', status: 'match', priceVersions: [BOOK.entries[1]!.id] },
      { provider: 'anthropic', model: 'opus', estimated: '0', reported: '3.105', reportedList: '3.105', difference: '3.105', percent: '100.00', status: 'only_reported', priceVersions: [] },
      // 2 of 47 is 4.26%.
      { provider: 'anthropic', model: 'sonnet', estimated: '45', reported: '47', reportedList: '47', difference: '2', percent: '4.26', status: 'reported_more', priceVersions: [BOOK.entries[0]!.id] },
    ]);
    expect(c.otherCost).toEqual([{ provider: 'anthropic', kind: 'web_search', currency: 'usd', amount: '0.2', rows: 2 }]);
    // Everything reported (47 + 2 + 3.105 + 0.20 = 52.305) against everything estimated for the provider (45 + 2).
    expect(c.totals).toEqual([{ provider: 'anthropic', currency: 'usd', estimated: '47', reported: '52.305', difference: '5.305', percent: '10.14' }]);
  });

  it('a cost report with no model on any row is set against the whole estimate, never model by model', () => {
    // Fetched without group_by model: 47 dollars under no model. Reading sonnet and haiku as "only in your estimate" would be wrong.
    const c = compare([anthropic('cost', [costRow(9, null, '4000', { cost_type: null }), costRow(10, null, '700', { cost_type: null })])], { records: RECORDS.slice(0, 2) });
    expect(c.cost).toEqual([]);
    expect(c.otherCost).toEqual([{ provider: 'anthropic', kind: null, currency: 'usd', amount: '47', rows: 2 }]);
    expect(c.totals).toEqual([{ provider: 'anthropic', currency: 'usd', estimated: '47', reported: '47', difference: '0', percent: '0.00' }]);
    expect(c.notes).toContain('Anthropic\'s cost report has 2 rows and none names a model, so its cost cannot be set beside your estimate by model: fetch the report grouped by model. Everything it reported is still set against everything estimated.');
    // One row with a model is enough for the others to be compared.
    const some = compare([anthropic('cost', [costRow(9, 'sonnet', '4500'), costRow(9, null, '12')])], { records: RECORDS.slice(0, 2) });
    expect(some.cost.map((x) => [x.model, x.status])).toEqual([['haiku', 'only_recorded'], ['sonnet', 'match']]);
    expect(some.notes.some((n) => n.includes('names a model'))).toBe(false);
  });

  it('an estimate that leaves out unpriced usage is marked, so the difference is not read as the provider\'s', () => {
    const records = [rec('anthropic', 'haiku', { input: '2000000', output: '500000' }), rec('anthropic', 'unlisted', { input: '5' })];   // haiku has no output rate
    const c = compare([anthropic('cost', [costRow(9, 'haiku', '450')])], { records });
    expect(c.cost).toEqual([
      { provider: 'anthropic', model: 'haiku', estimated: '2', reported: '4.5', reportedList: '4.5', difference: '2.5', percent: '55.56', status: 'reported_more', estimateIncomplete: true, priceVersions: [BOOK.entries[1]!.id] },
      // Recorded, with no price and nothing reported: listed, with an estimate of 0 that is marked incomplete.
      { provider: 'anthropic', model: 'unlisted', estimated: '0', reported: '0', difference: '0', status: 'only_recorded', estimateIncomplete: true, priceVersions: [] },
    ]);
    expect(c.notes).toContain('Where the estimate is marked incomplete, some of that model\'s recorded usage has no price, came without its token counts, or is in a count the mapping does not read: the estimate is off by that usage, and the difference is not all the provider\'s.');
  });

  it('cost in another currency is not compared and not converted', () => {
    const c = compare([anthropic('cost', [costRow(9, 'sonnet', '4500', {}, 'EUR'), costRow(9, null, '10', {}, 'EUR')])]);
    expect(c).toMatchObject({ cost: [], totals: [], otherCost: [] });
    expect(c.notes).toContain('Anthropic\'s cost is reported in a currency other than the price book\'s (USD). Kirbege does not convert currencies, so its cost is not compared.');
  });

  it('reads OpenAI and Anthropic in one run, each against its own records', () => {
    const openai = (kind: 'usage' | 'cost', results: unknown[]) => parseProviderReport(JSON.stringify({ object: 'page', data: [{ object: 'bucket', start_time: 1793491200, end_time: 1793577600, results }, { object: 'bucket', start_time: 1793577600, end_time: 1796083200, results: [] }], has_more: kind === 'cost', next_page: null }), `openai-${kind}.json`, kind);
    const c = compare([
      openai('usage', [{ object: 'organization.usage.completions.result', input_tokens: 1000000, input_cached_tokens: 0, output_tokens: 500000, num_model_requests: 3, model: 'mini' }]),
      openai('cost', [{ object: 'organization.costs.result', amount: { value: 0.2, currency: 'usd' }, line_item: 'mini, input', model: 'mini' }, { object: 'organization.costs.result', amount: { value: 0.4, currency: 'usd' }, line_item: 'mini, output', model: 'mini' }]),
      anthropic('usage', [usageRow(9, 'sonnet', 10000000, 1000000), usageRow(9, 'haiku', 2000000, 0)]),
    ]);
    expect(c.usage.map((u) => [u.provider, u.model, u.quantity, u.status])).toEqual([
      ['anthropic', 'haiku', 'input', 'match'], ['anthropic', 'sonnet', 'input', 'match'], ['anthropic', 'sonnet', 'output', 'match'], ['openai', 'mini', 'input', 'match'], ['openai', 'mini', 'output', 'match'],
    ]);
    // 0.2 + 0.4 as the numbers OpenAI wrote, added exactly: 0.6, not 0.6000000000000001.
    expect(c.cost).toEqual([{ provider: 'openai', model: 'mini', estimated: '0.6', reported: '0.6', difference: '0', percent: '0.00', status: 'match', priceVersions: [BOOK.entries[2]!.id] }]);
    expect(c.totals).toEqual([{ provider: 'openai', currency: 'usd', estimated: '0.6', reported: '0.6', difference: '0', percent: '0.00' }]);
    expect(c.notes).toEqual(['openai-cost.json (OpenAI, cost) ends with a page that says more pages follow: it is not the provider\'s whole answer, and every figure from it is too low until the rest is fetched.']);
  });
});

describe('figures that can still change', () => {
  const file = (refreshed: string | null) => anthropic('usage', [usageRow(30, 'sonnet', 10000000, 1000000)], { data_refreshed_at: refreshed });
  it('Anthropic\'s month is provisional until seven days after it ends, to the millisecond', () => {
    // November ends at 2026-12-01T00:00:00Z; seven days later is 2026-12-08T00:00:00Z.
    expect(compare([file(null)], { now: '2026-12-07T23:59:59.999Z' }).provisional).toBe(true);
    expect(compare([file(null)], { now: '2026-12-08T00:00:00Z' }).provisional).toBe(false);
    expect(compare([file(null)], { now: '2026-12-02T00:00:00Z' }).notes.at(-1)).toBe('Anthropic\'s figures for this period can still change: it revises a month\'s values until about 7 days after the month ends, and a report is partial after the time it was last refreshed. Run again once they have settled before acting on a difference.');
  });

  it('a bucket that ends after the report was last refreshed is provisional whatever the date', () => {
    expect(compare([file('2026-11-30T12:00:00Z')], { now: '2027-06-01T00:00:00Z' }).provisional).toBe(true);
    expect(compare([file('2026-12-01T00:00:00Z')], { now: '2027-06-01T00:00:00Z' }).provisional).toBe(false);
  });

  it('OpenAI documents no time after which values are final, so none is claimed either way', () => {
    const openai = parseProviderReport(JSON.stringify({ object: 'page', data: [{ object: 'bucket', start_time: 1793491200, end_time: 1793577600, results: [{ object: 'organization.usage.completions.result', input_tokens: 1000000, output_tokens: 500000, model: 'mini' }] }], has_more: false }), 'o.json', 'usage');
    expect(compare([openai], { now: '2026-11-02T00:00:01Z' }).provisional).toBe(false);
  });

  it('refuses a clock that is not a time', () => {
    expect(() => compare([file(null)], { now: 'today' })).toThrow(ConfigError);
  });
});

// AI financial review, 2026-12-16: a report saved on 15 November read as the provider counting nothing for the rest of
// the month. haiku, used on the 20th, was "only in your records", with a difference of -2,000,000.
describe('a report that does not cover the whole period', () => {
  const sonnetOnly = (over: Record<string, unknown> = {}) => [anthropic('usage', [usageRow(9, 'sonnet', 10000000, 1000000)], over), anthropic('cost', [costRow(9, 'sonnet', '4500')], over)];
  const LATER = '2026-12-20T00:00:00Z';

  it('refreshed before the period ended: what it does not list is not zero, and a note gives the dates', () => {
    const c = compare(sonnetOnly({ data_refreshed_at: '2026-11-15T00:00:00Z' }), { now: LATER });
    expect(c.usage.find((u) => u.model === 'haiku')).toEqual({ provider: 'anthropic', model: 'haiku', quantity: 'input', recorded: '2000000', reported: null, difference: null, status: 'not_in_report' });
    expect(c.cost.find((x) => x.model === 'haiku')).toMatchObject({ estimated: '2', reported: null, difference: null, status: 'not_in_report' });
    expect(c.usage.filter((u) => u.model === 'sonnet').map((u) => u.status)).toEqual(['match', 'match']);
    expect(c.provisional).toBe(true);
    expect(c.notes).toContain('anthropic-usage.json (Anthropic, usage) says nothing about 2026-11-15 to 2026-12-01 (last refreshed 2026-11-15). If anything was used then, its figures are too low by it, so a model it does not list is not shown as 0. Fetch the report again for the whole period.');
    // Refreshed after the month: it covers all of it, and haiku is then in your records alone.
    const whole = compare(sonnetOnly({ data_refreshed_at: LATER }), { now: LATER });
    expect(whole.usage.find((u) => u.model === 'haiku')).toMatchObject({ reported: '0', status: 'only_recorded' });
    expect(whole.notes.join()).not.toContain('says nothing about');
    expect(whole.provisional).toBe(false);
  });

  it('only as far as now, in a period that has not ended', () => {
    expect(compare(sonnetOnly({ data_refreshed_at: '2026-11-15T00:00:00Z' }), { now: '2026-11-15T00:00:00Z' }).notes.join()).not.toContain('says nothing about');
    expect(compare(sonnetOnly({ data_refreshed_at: '2026-11-15T00:00:00Z' }), { now: '2026-11-15T06:00:00Z' }).notes.join()).toContain('says nothing about 2026-11-15 to 2026-11-15T06:00:00Z');
  });

  const legacy = (source: string, buckets: [number, number, boolean][]) => parseProviderReport(JSON.stringify({ has_more: false, data: buckets.map(([from, to, used]) => ({
    starting_at: day(from), ending_at: to === 31 ? '2026-12-01T00:00:00Z' : day(to),
    results: used ? [{ model: 'sonnet', uncached_input_tokens: 10000000, cache_creation: {}, cache_read_input_tokens: 0, output_tokens: 1000000, server_tool_use: {} }] : [],
  })) }), source, 'usage');
  const haiku = (files: ProviderReportFile[]) => { const c = compare(files, { now: LATER }); return [c.usage.find((u) => u.model === 'haiku')!.status, c.notes.filter((x) => x.includes('nothing about')).map((x) => /about (.*?)\./.exec(x)![1])]; };

  it('in buckets: those with no rows count as covered, and a report that starts late or stops early does not cover the rest', () => {
    expect(haiku([legacy('a.json', [[1, 9, false], [9, 10, true], [10, 31, false]])])).toEqual(['only_recorded', []]);
    expect(haiku([legacy('a.json', [[1, 9, false], [9, 10, true], [10, 15, false]])])).toEqual(['not_in_report', ['2026-11-15 to 2026-12-01']]);
    expect(haiku([legacy('a.json', [[5, 9, false], [9, 10, true], [10, 31, false]])])).toEqual(['not_in_report', ['2026-11-01 to 2026-11-05']]);
  });

  it('several files of one report are read together, and the days between them are named', () => {
    expect(haiku([legacy('a.json', [[1, 9, false], [9, 10, true]]), legacy('b.json', [[10, 31, false]])])).toEqual(['only_recorded', []]);
    expect(haiku([legacy('a.json', [[1, 9, false], [9, 10, true]]), legacy('b.json', [[20, 31, false]])])).toEqual(['not_in_report', ['2026-11-10 to 2026-11-20']]);
    // A report that lists no quiet day may leave them out: a hole between two days it lists is not named.
    expect(haiku([legacy('a.json', [[1, 2, true], [30, 31, true]])])).toEqual(['only_recorded', []]);
  });
});

describe('in the report', () => {
  const files = [
    anthropic('usage', [usageRow(9, 'sonnet', 10500000, 1000000), usageRow(9, 'haiku', 2000000, 0)]),
    anthropic('cost', [costRow(9, 'sonnet', '4700'), costRow(9, 'haiku', '200'), costRow(9, null, '20')]),
  ];
  const e = estimate(RECORDS);
  const report = buildCostReport(e, { generatedAt: '2026-12-02T09:00:00Z', sources: { usage: 'usage.csv', prices: 'prices.yml' }, reported: compareWithProvider({ estimate: e, files, now: '2026-12-02T09:00:00Z' }) });

  it('reads as its own section, with both figures named and the provider\'s never called an invoice', () => {
    const text = formatCostText(report);
    expect(text).toContain(`Beside the provider's own report (provisional):
  The provider's own figures, not its invoice. A difference is something to look into, not a confirmed amount. Differences within 1% count as a match.

  Usage: your records against the provider's count:
    Anthropic sonnet, input: recorded 10,000,000, reported 10,500,000 (+500,000, 4.76%): the provider counted more
    2 of 3 quantities match.

  Cost: your estimate against the provider's figure:
    Anthropic sonnet: estimated 45.00 USD, reported 47.00 USD (+2.00, 4.26%): the provider reports more
    1 of 2 models match.

  Reported cost that names no model (nothing to set beside it):
    Anthropic web_search: 0.20 USD

  Everything reported against everything estimated:
    Anthropic: estimated 47.00 USD, reported 49.20 USD (+2.20, 4.47%). Reported: after discounts and before credits; Priority Tier commitment fees are billed outside it.

  Note: No report was given for openai: its usage and cost are estimated only, with nothing to set beside them.

  Note: Anthropic's figures for this period can still change: it revises a month's values until about 7 days after the month ends, and a report is partial after the time it was last refreshed. Run again once they have settled before acting on a difference.

  Read:
    anthropic-usage.json: Anthropic usage, 2 rows in the period, 2026-11-09 to 2026-11-10, refreshed 2026-12-09
    anthropic-cost.json: Anthropic cost, 3 rows in the period, 2026-11-09 to 2026-11-10, refreshed 2026-12-09
`);
    // The headline is still the estimate, and the provider's figure is never added to it.
    expect(text).toContain('Total: 47.60 USD estimated');
    const md = formatCostMarkdown(report);
    expect(md).toContain('### Beside the provider\'s own report (provisional)');
    expect(md).toContain('**Cost: your estimate against the provider\'s figure**\n\n- Anthropic sonnet: estimated 45.00 USD, reported 47.00 USD (+2.00, 4.26%): the provider reports more');
    expect(md).toContain('**Note:** No report was given for openai');
  });

  it('fits the published schema, with and without the comparison', () => {
    expect(costReportSchema.parse(JSON.parse(JSON.stringify(report)))).toEqual(report);
    expect(report.reported?.basis).toBe('provider_reported');
    expect(report.basis).toBe('estimated');
    expect(report.byModel.map((m) => [m.provider, m.model, m.cost])).toEqual([['anthropic', 'haiku', '2'], ['anthropic', 'sonnet', '45'], ['openai', 'mini', '0.6']]);
    expect(costReportSchema.safeParse({ ...report, reported: { ...report.reported, basis: 'invoiced' } }).success).toBe(false);
    expect(costReportSchema.safeParse({ ...report, reported: { ...report.reported, confidence: 'confirmed' } }).success).toBe(false);
  });

  it('when everything matches it says so in one line each', () => {
    const all = buildCostReport(e, { generatedAt: '2026-12-20T09:00:00Z', sources: { usage: 'usage.csv', prices: 'prices.yml' }, reported: compareWithProvider({ estimate: e, now: '2026-12-20T09:00:00Z', files: [
      anthropic('usage', [usageRow(9, 'sonnet', 10000000, 1000000), usageRow(9, 'haiku', 2000000, 0)]), anthropic('usage', [usageRow(9, 'sonnet', 10000000, 1000000)], {}, 'again.json'), anthropic('cost', [costRow(9, 'sonnet', '4500'), costRow(9, 'haiku', '200')]),
    ] }) });
    const text = formatCostText(all);
    expect(text).toContain('Beside the provider\'s own report:\n');
    expect(text).toContain('    All 3 quantities match.');
    expect(text).toContain('    All 2 models match.');
    expect(text).toContain('    1 row given twice with the same values, counted once.');
    expect(text).not.toContain('names no model');
  });
});
