/** `kirbege costs` on examples/token-costs: the month in the README, worked by hand here. */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { costReportSchema, sha256Text, type CostReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const EX = join(__dirname, '../../../examples/token-costs');
const CONFIG = join(EX, 'kirbege.yml');

async function cli(args: string[]) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-12-02T09:00:00Z') };
  return { code: await main(args, io), out, err };
}
const scratch = () => mkdtempSync(join(tmpdir(), 'kirbege-token-costs-'));
/** A copy of the example's config with one part replaced, beside copies of its files. */
function variant(change: (yml: string) => string): string {
  const dir = scratch();
  for (const f of ['usage.csv', 'prices.yml']) writeFileSync(join(dir, f), readFileSync(join(EX, f)));
  cpSync(join(EX, 'reported'), join(dir, 'reported'), { recursive: true });
  writeFileSync(join(dir, 'kirbege.yml'), change(readFileSync(CONFIG, 'utf8')));
  return join(dir, 'kirbege.yml');
}

describe('examples/token-costs: what a month of AI usage cost, by customer and model', () => {
  it('costs each request with the price in force, in classes that do not overlap', async () => {
    const { code, out } = await cli(['costs', '-c', CONFIG, '--json']);
    expect(code).toBe(1); // the month's budget is passed
    const r = costReportSchema.parse(JSON.parse(out)) as CostReport;
    expect(r).toMatchObject({ kind: 'cost', version: 1, basis: 'estimated', currency: 'usd', generatedAt: '2026-12-02T09:00:00Z', complete: false, sources: { usage: 'usage.csv', prices: 'prices.yml' } });
    expect(r.period).toEqual({ start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' });
    expect(r.groups.map((g) => [g.key.customer, g.key.provider, g.key.model, g.cost, g.records])).toEqual([
      // req-b02 at 23:59:59 on the 15th, a second before the price change: 3M input at 3 + 1M output at 15.
      ['bolt', 'anthropic', 'claude-sonnet-4-5', '24', 1],
      // req-a02 on the old price: 2M at 3 + 1M cache-read at 0.30 + 200k cache-write at 3.75 + 400k output at 15 = 13.05.
      // req-a03 on the new one: 1M at 4 + 100k output at 20 = 6.
      ['acme', 'anthropic', 'claude-sonnet-4-5', '19.05', 2],
      // req-i01 names no customer: 500k at 3 + 50k output at 15.
      [null, 'anthropic', 'claude-sonnet-4-5', '2.25', 1],
      ['bolt', 'openai', 'gpt-4o-mini', '0.5', 1],
      // req-a01: OpenAI's 1M prompt tokens hold the 400k cached ones: 600k at 0.20 + 400k at 0.10 + 250k output at 0.80.
      ['acme', 'openai', 'gpt-4o-mini', '0.36', 1],
      ['bolt', 'gemini', 'gemini-2.5-pro', '0', 1],
    ]);
    // The quantities behind the total are the priced ones: the 120,000 tokens with no price are under `unpriced`.
    expect(r.total).toEqual({ cost: '46.16', roundedMinor: 4616, records: 7, quantities: { input: '7600000', cache_read: '1400000', cache_write: '200000', output: '2300000' } });
    expect(r.unattributed).toEqual({ cost: '2.25', roundedMinor: 225, records: 1 });
    // Anthropic's cached tokens are beside the input count, OpenAI's inside it.
    expect(r.groups[1]!.byQuantity).toMatchObject({ input: { quantity: '3000000' }, cache_read: { quantity: '1000000', cost: '0.3' }, cache_write: { quantity: '200000', cost: '0.75' } });
    expect(r.groups[4]!.byQuantity).toMatchObject({ input: { quantity: '600000', cost: '0.12' }, cache_read: { quantity: '400000', cost: '0.04' } });
    expect(r.groups[1]!.priceVersions).toHaveLength(2);
    expect(r.unpriced.map((u) => [u.provider, u.model, u.quantity, u.units, u.reason])).toEqual([['gemini', 'gemini-2.5-pro', 'input', '100000', 'no_price'], ['gemini', 'gemini-2.5-pro', 'output', '20000', 'no_price']]);
    expect(r.groups[5]!.unpriced).toEqual({ input: '100000', output: '20000' });
    // Nine rows: one in December, one read twice.
    expect(r.ingestion).toEqual({ read: 9, before: 0, after: 1, counted: 7, duplicates: 1, conflicts: { count: 0, examples: [] }, withoutId: 0, missingCounts: { records: 0, examples: [] }, emptyCacheCounts: 3 });
    expect(r.budgets.map((b) => [b.scope, b.cost, b.limit, b.exceeded])).toEqual([[{}, '46.16', '40', true], [{ customer: 'bolt' }, '24.5', '25', false]]);
    expect(r.priceVersions.map((v) => [v.model, v.from, v.cost, v.records])).toEqual([
      ['claude-sonnet-4-5', '2026-01-01T00:00:00Z', '39.3', 3],
      ['claude-sonnet-4-5', '2026-11-16T00:00:00Z', '6', 1],
      ['gpt-4o-mini', '2026-01-01T00:00:00Z', '0.86', 2],
    ]);
  });

  it('records what it read: both files by fingerprint, and never a path', async () => {
    const { out } = await cli(['costs', '-c', CONFIG, '--json']);
    const r = JSON.parse(out) as CostReport;
    expect(r.audit?.inputs.slice(0, 2)).toEqual([
      { role: 'usage export', source: 'usage.csv', sha256: sha256Text(readFileSync(join(EX, 'usage.csv'), 'utf8')), bytes: readFileSync(join(EX, 'usage.csv')).length, records: 9 },
      { role: 'price book', source: 'prices.yml', sha256: sha256Text(readFileSync(join(EX, 'prices.yml'), 'utf8')), bytes: readFileSync(join(EX, 'prices.yml')).length, records: 3 },
    ]);
    expect(r.audit?.inputs.slice(2).map((i) => [i.role, i.source, i.records])).toEqual([
      ['provider usage report', 'anthropic-usage.json', 5], ['provider usage report', 'openai-usage.json', 2], ['provider cost report', 'anthropic-cost.json', 6], ['provider cost report', 'openai-costs.json', 5],
    ]);
    for (const i of r.audit?.inputs ?? []) expect(i.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.audit?.parameters).toMatchObject({ period: '2026-11', groupBy: 'customer,provider,model', failOn: 'budget' });
    expect(out).not.toContain(EX);
  });

  it('says in the terminal that the figure is an estimate, what is left out, and which budget is passed', async () => {
    const { code, out, err } = await cli(['costs', '-c', CONFIG]);
    expect(code).toBe(1);
    expect(err).toBe('');
    expect(out).toContain('Estimated provider cost, 2026-11-01 to 2026-12-01 (UTC, end not included)');
    expect(out).toContain('Total: 46.16 USD estimated, for 7 requests. Incomplete: some usage is not priced (below).');
    expect(out).toContain('Of which with no customer: 2.25 USD (1 request).');
    expect(out).toContain('  bolt · gemini · gemini-2.5-pro                     not priced  1 request; not priced: input 100,000, output 20,000');
    expect(out).toContain('gemini gemini-2.5-pro: 100,000 input in 1 request: prices.yml has no price for this model');
    expect(out).toContain('Budget for the period: 46.16 USD of 40 USD (115.4%): over the limit');
    expect(out).toContain('Budget for customer bolt: 24.50 USD of 25 USD (98.0%): within the limit');
    expect(out).toContain('9 records read; 7 counted; 0 before the period and 1 after it left out; 1 repeat of a record already read counted once.');
    expect(out).toContain('It is not what the provider charged you.');
  });

  it('a cached count the mapping leaves out: the run says the total is not whole, and --fail-on unpriced fails', async () => {
    const at = (tokens: string) => variant((y) => y.replace(/^ {4}cacheRead: .*$/m, tokens).replace('limit: "40"', 'limit: "4000"'));
    const without = at('');
    const r = await cli(['costs', '-c', without, '--fail-on', 'unpriced']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/Incomplete: .*cache_read, cached tokens inside the input are charged for and not mapped\./);
    expect(r.out).toContain('Nothing is counted for cache_read, which prices.yml charges for on ');
    expect(costReportSchema.parse(JSON.parse((await cli(['costs', '-c', without, '--json'])).out))).toMatchObject({ complete: false, notMapped: expect.arrayContaining([expect.objectContaining({ quantity: 'cache_read' })]) });
    // Said to be none: nothing is missing. (The example also has a model with no price.)
    expect(JSON.parse((await cli(['costs', '-c', at('    cacheRead: \'"0"\''), '--json'])).out)).toMatchObject({ notMapped: [] });
  });

  it('breaks the same total down another way', async () => {
    const byFeature = JSON.parse((await cli(['costs', '-c', CONFIG, '--group-by', 'feature', '--json'])).out) as CostReport;
    expect(byFeature.groups.map((g) => [g.key, g.cost])).toEqual([[{ feature: 'search' }, '30'], [{ feature: 'chat' }, '13.91'], [{ feature: 'nightly-eval' }, '2.25']]);
    expect(byFeature.total.cost).toBe('46.16');
    const whole = JSON.parse((await cli(['costs', '-c', CONFIG, '--group-by', '', '--json'])).out) as CostReport;
    expect(whole.groups.map((g) => [g.key, g.cost])).toEqual([[{}, '46.16']]);
    const bad = await cli(['costs', '-c', CONFIG, '--group-by', 'customer,region']);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--group-by: cannot group by "region". Use any of: customer, provider, model, project, feature, environment');
  });

  it('exits by --fail-on: a budget, usage with no price, or never', async () => {
    expect((await cli(['costs', '-c', CONFIG, '--fail-on', 'never'])).code).toBe(0);
    expect((await cli(['costs', '-c', CONFIG, '--fail-on', 'unpriced'])).code).toBe(1);
    // With no budget passed, usage with no price fails the run only when asked to.
    const roomy = variant((y) => y.replace('limit: "40"', 'limit: "4000"'));
    expect((await cli(['costs', '-c', roomy])).code).toBe(0);
    expect((await cli(['costs', '-c', roomy, '--fail-on', 'unpriced'])).code).toBe(1);
    expect((await cli(['costs', '-c', variant((y) => `${y.replace('limit: "40"', 'limit: "4000"')}  failOn: unpriced\n`)])).code).toBe(1);
    // Another period: December holds one priced request and passes no budget.
    const december = await cli(['costs', '-c', CONFIG, '--period', '2026-12', '--fail-on', 'unpriced']);
    expect(december.code).toBe(0);
    expect(december.out).toContain('Total: 0.08 USD estimated, for 1 request.');
    expect(december.out).toContain('9 records read; 1 counted; 8 before the period and 0 after it left out.');
    const bad = await cli(['costs', '-c', CONFIG, '--fail-on', 'always']);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--fail-on must be budget, unpriced or never (got "always")');
  });

  it('a budget that can never be passed is refused, and one that matched nothing is named', async () => {
    const add = (b: string) => variant((y) => y.replace('  budgets:\n', `  budgets:\n    - ${b}\n`));
    // No column is mapped to project, so no row can have one.
    const unmapped = await cli(['costs', '-c', add('{ name: web, limit: "5", project: website }')]);
    expect(unmapped.code).toBe(2);
    expect(unmapped.out).toBe('');
    expect(unmapped.err).toContain('costs.budgets[0] ("web") limits by project, and costs.columns does not say which column holds the project: the budget could never be passed. Add project under costs.columns');
    // A provider and a model are on every record, whatever names them.
    expect((await cli(['costs', '-c', add('{ limit: "500", provider: anthropic, model: claude-sonnet-4-5 }'), '--fail-on', 'never'])).code).toBe(0);
    // A misspelled customer: the run says so, in the report and in the file, and the exit code stays the other budgets'.
    const misspelled = add('{ limit: "5", customer: blot }');
    const r = await cli(['costs', '-c', misspelled, '--json']);
    const report = costReportSchema.parse(JSON.parse(r.out)) as CostReport;
    expect(report.budgets[0]).toMatchObject({ scope: { customer: 'blot' }, records: 0, exceeded: false });
    expect(report.warnings.join('\n')).toContain('Budget for customer blot matched no usage in the period, so it limited nothing');
    expect((await cli(['costs', '-c', misspelled])).out).toContain('no usage matched it');
  });

  it('a damaged or an empty export is refused, not costed as far as it goes', async () => {
    const dir = scratch();
    const text = readFileSync(join(EX, 'usage.csv'), 'utf8').trimEnd();
    const withExport = async (body: string) => { writeFileSync(join(dir, 'u.csv'), body); return cli(['costs', '-c', CONFIG, '--ledger', join(dir, 'u.csv')]); };
    const cut = await withExport(text.slice(0, text.lastIndexOf(',')));
    expect([cut.code, cut.out]).toEqual([2, '']);
    expect(cut.err).toMatch(/u\.csv: row 9: \d+ cells where the header has \d+: the row is cut short/);
    const empty = await withExport(`${text.split('\n')[0]}\n`);
    expect([empty.code, empty.out]).toEqual([2, '']);
    expect(empty.err).toContain('u.csv has a header and no rows: the export returned nothing, so there is no cost to estimate');
  });

  it('writes the report as a file and as Markdown, the same report the terminal shows', async () => {
    const dir = scratch();
    const { code, out } = await cli(['costs', '-c', CONFIG, '-o', join(dir, 'costs.json'), '--markdown', join(dir, 'costs.md')]);
    expect(code).toBe(1);
    expect(out).toContain('Total: 46.16 USD estimated');
    const saved = costReportSchema.parse(JSON.parse(readFileSync(join(dir, 'costs.json'), 'utf8')));
    expect(saved.total.cost).toBe('46.16');
    const md = readFileSync(join(dir, 'costs.md'), 'utf8');
    expect(md).toContain('**Total: 46.16 USD estimated**, for 7 requests.');
    expect(md).toContain('| bolt · anthropic · claude-sonnet-4-5 | 24.00 USD | 1 | input 3,000,000, output 1,000,000 |  |');
    // Named in the config, they are written beside it.
    const named = variant((y) => `${y}  output: out.json\n  markdown: out.md\n`);
    await cli(['costs', '-c', named]);
    expect((JSON.parse(readFileSync(join(named, '../out.json'), 'utf8')) as CostReport).total.cost).toBe('46.16');
    expect(readFileSync(join(named, '../out.md'), 'utf8')).toContain('## Estimated provider cost');
  });

  it('a second run on the same files gives the same report', async () => {
    const [a, b] = [await cli(['costs', '-c', CONFIG, '--json']), await cli(['costs', '-c', CONFIG, '--json'])];
    expect(a.out).toBe(b.out);
  });

  it('one provider for every row is a setting, not a column', async () => {
    const dir = scratch();
    writeFileSync(join(dir, 'usage.jsonl'), [
      { id: 'r1', timestamp: '2026-11-03T00:00:00Z', model: 'gpt-4o-mini', user: 'acme', usage: { prompt_tokens: 1000000, prompt_tokens_details: { cached_tokens: 400000 }, completion_tokens: 250000 } },
      { id: 'r2', timestamp: '2026-11-04T00:00:00Z', model: 'gpt-4o-mini', usage: { prompt_tokens: 500000, completion_tokens: 500000 } },
    ].map((r) => JSON.stringify(r)).join('\n'));
    writeFileSync(join(dir, 'kirbege.yml'), `version: 1\nmeter: { eventName: llm_tokens }\nplans: {}\ncosts:\n  provider: OpenAI\n  columns: { id: id, customer: user }\n  tokens: { input: usage.prompt_tokens, cacheRead: usage.prompt_tokens_details.cached_tokens, output: usage.completion_tokens }\n  groupBy: [customer]\n`);
    const { code, out } = await cli(['costs', '-c', join(dir, 'kirbege.yml'), '--ledger', join(dir, 'usage.jsonl'), '--prices', join(EX, 'prices.yml'), '--period', '2026-11', '--json']);
    expect(code).toBe(0);
    const r = JSON.parse(out) as CostReport;
    expect(r.groups.map((g) => [g.key.customer, g.cost])).toEqual([[null, '0.5'], ['acme', '0.36']]);
    expect(r.budgets).toEqual([]);
    const both = variant((y) => y.replace('costs:\n', 'costs:\n  provider: openai\n'));
    const twice = await cli(['costs', '-c', both]);
    expect(twice.code).toBe(2);
    expect(twice.err).toContain('give the provider once');
    const quoted = await cli(['costs', '-c', variant((y) => y.replace('    provider: provider ', '    # ').replace('costs:\n', "costs:\n  provider: 'open\"ai'\n"))]);
    expect(quoted.code).toBe(2);
    expect(quoted.err).toContain('costs.provider: a provider name cannot contain a double quote');
    // A name with a backslash or an apostrophe is taken as written (and, with no convention for it, refused by name).
    const odd = await cli(['costs', '-c', variant((y) => y.replace('    provider: provider ', '    # ').replace('costs:\n', "costs:\n  provider: \"o'pen\\\\ai\"\n"))]);
    expect(odd.err).toContain(`no token convention for provider "o'pen\\ai"`);
  });

  it('says what is missing, and reads nothing it was not given', async () => {
    const dir = scratch();
    writeFileSync(join(dir, 'kirbege.yml'), 'version: 1\nmeter: { eventName: llm_tokens }\nplans: {}\n');
    const none = await cli(['costs', '-c', join(dir, 'kirbege.yml')]);
    expect(none.code).toBe(2);
    expect(none.err).toContain('kirbege.yml has no costs: section');
    for (const [change, message] of [
      [(y: string) => y.replace('  ledger: usage.csv\n', ''), 'No usage export: pass --ledger <file> or set costs.ledger'],
      [(y: string) => y.replace('  ledger: usage.csv\n', '  ledger: gone.csv\n'), 'gone.csv not found'],
      [(y: string) => y.replace('  prices: prices.yml\n', ''), 'No price book: pass --prices <file> or set costs.prices. Kirbege ships no prices'],
      [(y: string) => y.replace('  prices: prices.yml\n', '  prices: gone.yml\n'), 'gone.yml not found. The price book is a file you write'],
      [(y: string) => y.replace('  period: 2026-11\n', ''), 'No period: pass --period'],
      [(y: string) => y.replace('    provider: provider ', '    provider: vendor '), 'usage.csv has no column "vendor"'],
      [(y: string) => y.replace('customer: bolt', 'region: eu'), 'costs'],
    ] as [(y: string) => string, string][]) {
      const r = await cli(['costs', '-c', variant(change)]);
      expect(r.code, message).toBe(2);
      expect(r.err, message).toContain(message);
      expect(r.out, message).toBe('');
    }
    // The export's own period and file are used when the costs: section names none.
    const fromAssure = variant((y) => `${y.replace('  ledger: usage.csv\n', '').replace('  period: 2026-11\n', '')}assure:\n  ledger: usage.csv\n  period: 2026-11\n`);
    expect((await cli(['costs', '-c', fromAssure, '--fail-on', 'never'])).out).toContain('Total: 46.16 USD estimated');
  });

  it('reads a monthly ledger for the period\'s month, as assure does', async () => {
    for (const change of [
      (y: string) => `${y.replace('  ledger: usage.csv\n', '')}assure:\n  ledger: usage-{month}.csv\n`,
      (y: string) => y.replace('  ledger: usage.csv\n', '  ledger: usage-{month}.csv\n'),
    ]) {
      const config = variant(change);
      cpSync(join(EX, 'usage.csv'), join(dirname(config), 'usage-2026-11.csv'));
      const { out } = await cli(['costs', '-c', config, '--fail-on', 'never', '--json']);
      expect((JSON.parse(out) as CostReport).sources.usage).toBe('usage-2026-11.csv');
      // Another month is another file, and one that is not there is named in full.
      expect((await cli(['costs', '-c', config, '--period', '2026-10'])).err).toContain('usage-2026-10.csv not found');
    }
  });

  it('warns when a mapped field has a value in no row, and counts what it could read', async () => {
    const config = variant((y) => y.replace('  ledger: usage.csv\n', '  ledger: usage.jsonl\n').replace('    cacheRead: cached_tokens\n', '    cacheRead: usage.cache_tokens\n').replace('    input: prompt_tokens\n', '    input: usage.prompt_tokens\n')
      .replace('    cacheWrite: cache_write_tokens\n', '').replace('    output: completion_tokens\n', '    output: usage.completion_tokens\n'));
    // One OpenAI request: 1M prompt of which 400k cached, 250k output. The cached field is misspelt in the mapping.
    writeFileSync(join(dirname(config), 'usage.jsonl'), '{"request_id":"r1","end_user":"acme","provider":"openai","model":"gpt-4o-mini","usage":{"prompt_tokens":1000000,"cached_tokens":400000,"completion_tokens":250000},"startTime":"2026-11-03T09:12:44Z","feature":"chat"}\n');
    const { out } = await cli(['costs', '-c', config, '--fail-on', 'never', '--json']);
    const r = costReportSchema.parse(JSON.parse(out)) as CostReport;
    expect(r.total.quantities).toEqual({ input: '1000000', output: '250000' });
    expect(r.warnings).toContain('No row of usage.jsonl has a value for tokens.cacheRead: usage.cache_tokens. If the export does hold it, the mapping does not find it (a misspelt field reads as "not reported") and the figures leave it out.');
    const text = (await cli(['costs', '-c', config, '--fail-on', 'never'])).out;
    expect(text).toContain('Warning: No row of usage.jsonl has a value for tokens.cacheRead: usage.cache_tokens.');
  });

  it('a row it cannot read stops the run and is named', async () => {
    const dir = scratch();
    const ledger = join(dir, 'usage.csv');
    const rows = readFileSync(join(EX, 'usage.csv'), 'utf8');
    for (const [row, message] of [
      ['req-x,acme,openai,gpt-4o-mini,100,400,,5,2026-11-05T00:00:00Z,chat', 'row 10: the input count is 100 and it is said to include 400 read from a cache'],
      ['req-x,acme,openai,gpt-4o-mini,abc,,,5,2026-11-05T00:00:00Z,chat', 'input tokens is "abc", not a count'],
      ['req-x,acme,openai,gpt-4o-mini,100,,,5,2026-11-05 10:00:00,chat', 'row 10'],                       // a time with no zone
      ['req-x,acme,mistral,mistral-large,100,,,5,2026-11-05T00:00:00Z,chat', 'costs.conventions'],
      ['req-x,acme,openai,gpt-4o-mini,100,,7,5,2026-11-05T00:00:00Z,chat', 'set cacheWriteInsideInput to true or false, under costs.conventions.openai'],
    ] as [string, string][]) {
      writeFileSync(ledger, `${rows}${row}\n`);
      const r = await cli(['costs', '-c', CONFIG, '--ledger', ledger]);
      expect(r.code, row).toBe(2);
      expect(r.err, row).toContain(message);
      expect(r.out, row).toBe('');
    }
  });

  it('sets the estimate beside the providers\' own reports, read from saved files', async () => {
    const { out } = await cli(['costs', '-c', CONFIG, '--json']);
    const r = costReportSchema.parse(JSON.parse(out)) as CostReport;
    const c = r.reported!;
    expect(c).toMatchObject({ basis: 'provider_reported', confidence: 'investigate', tolerancePercent: '1', duplicates: 0 });
    // Run on 2 December: Anthropic can still revise November until about the 8th.
    expect(c.provisional).toBe(true);
    // The records say claude-sonnet-4-5 and the report names the dated model: costs.reported.modelAliases joins them.
    // The provider counted a request on the 22nd that the records do not have: 400,000 input and 80,000 output tokens.
    expect(c.usage.filter((u) => u.status !== 'match').map((u) => [u.provider, u.model, u.quantity, u.recorded, u.reported, u.status])).toEqual([
      ['anthropic', 'claude-sonnet-4-5-20250929', 'input', '6500000', '6900000', 'reported_more'],
      ['anthropic', 'claude-sonnet-4-5-20250929', 'output', '1550000', '1630000', 'reported_more'],
      ['anthropic', 'claude-sonnet-4-5-20250929', 'web_search_requests', '0', '12', 'only_reported'],
    ]);
    expect(c.usage.filter((u) => u.status === 'match').map((u) => `${u.provider} ${u.quantity}`)).toEqual(['anthropic cache_read', 'anthropic cache_write', 'openai input', 'openai cache_read', 'openai output']);
    // That request at the price in force on the 22nd: 400k at 4 + 80k at 20 = 3.20, the whole of the difference.
    expect(c.cost).toEqual([
      { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929', estimated: '45.3', reported: '48.5', reportedList: '48.5', difference: '3.2', percent: '6.60', status: 'reported_more', priceVersions: r.byModel.find((m) => m.provider === 'anthropic')!.priceVersions },
      { provider: 'openai', model: 'gpt-4o-mini', estimated: '0.86', reported: '0.86', difference: '0', percent: '0.00', status: 'match', priceVersions: r.byModel.find((m) => m.provider === 'openai')!.priceVersions },
    ]);
    expect(c.otherCost).toEqual([{ provider: 'anthropic', kind: 'web_search', currency: 'usd', amount: '0.12', rows: 1 }]);
    expect(c.totals.map((t) => [t.provider, t.estimated, t.reported, t.difference])).toEqual([['anthropic', '45.3', '48.62', '3.32'], ['openai', '0.86', '0.86', '0']]);
    expect(c.notes[0]).toBe('No report was given for gemini: its usage and cost are estimated only, with nothing to set beside them.');
    // The estimate is what it was: nothing from the provider's report is added to it, and the exit code does not change.
    expect(r.total.cost).toBe('46.16');
    const text = (await cli(['costs', '-c', CONFIG])).out;
    expect(text).toContain('Beside the provider\'s own report (provisional):');
    expect(text).toContain('Anthropic claude-sonnet-4-5-20250929: estimated 45.30 USD, reported 48.50 USD (+3.20, 6.60%): the provider reports more');
  });

  it('takes the reports from the command line instead, and refuses a file given as the wrong kind', async () => {
    const bare = variant((y) => y.slice(0, y.indexOf('  # The providers\' own reports')));
    const without = JSON.parse((await cli(['costs', '-c', bare, '--json'])).out) as CostReport;
    expect(without.reported).toBeUndefined();
    const one = await cli(['costs', '-c', bare, '--json', '--reported-usage', join(EX, 'reported/openai-usage.json')]);
    const r = JSON.parse(one.out) as CostReport;
    expect(r.reported?.usage.map((u) => [u.provider, u.status])).toEqual([['openai', 'match'], ['openai', 'match'], ['openai', 'match']]);
    expect(r.reported?.cost).toEqual([]);
    expect(r.reported?.notes).toEqual(['No report was given for anthropic, gemini: their usage and cost are estimated only, with nothing to set beside them.']);
    const wrong = await cli(['costs', '-c', bare, '--reported-cost', join(EX, 'reported/openai-usage.json')]);
    expect(wrong.code).toBe(2);
    expect(wrong.err).toContain('pass this file as the provider\'s usage');
    const missing = await cli(['costs', '-c', bare, '--reported-usage', join(EX, 'reported/none.json')]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('none.json not found');
    // The same exit code with and without the reports: a difference never fails a run.
    expect((await cli(['costs', '-c', bare])).code).toBe((await cli(['costs', '-c', CONFIG])).code);
  });

  it('is listed in the first screen of help, under its own heading', async () => {
    const { out } = await cli(['--help']);
    expect(out).toMatch(/Know what usage costs:\n\s+costs \[options\]\s+Estimate what the AI usage in your export cost/);
    const own = await cli(['costs', '--help']);
    const text = own.out.replace(/\s+/g, ' ');
    expect(text).toContain('The figure is an estimate, not what the provider charged');
    expect(text).toContain('Reads files only: no provider is contacted.');
  });
});
