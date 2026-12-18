/** The cost report: budgets, what it warns about, how it reads, and the schema a reader checks it with. */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  aiUsageRecords, buildCostReport, ConfigError, COST_NOTICE, costReportJsonSchema, costReportSchema, costWarnings, estimateCosts, fileLines, formatCostMarkdown, formatCostText,
  loadPriceBook, parsePriceBook, parseTestFile, sha256Text, type AiUsageRecord, type CostBudget, type CostReport,
} from '../src/index.js';

const period = { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' };
const BOOK = parsePriceBook({
  version: 1, currency: 'usd',
  prices: [
    { provider: 'anthropic', model: 'sonnet', from: '2026-01-01', until: '2027-01-01', source: 'worked example', rates: { input: '3', output: '15' } },
    { provider: 'anthropic', model: 'sonnet', when: { tier: 'batch' }, rates: { input: '1.5', output: '7.5' } },
    { provider: 'openai', model: 'mini', rates: { input: '0.2', output: '0.8', searches: '10' }, per: 1000 },
  ],
}, 'prices.yml');
let n = 0;
const rec = (r: Partial<AiUsageRecord> & Pick<AiUsageRecord, 'quantities'>): AiUsageRecord => ({ timestamp: '2026-11-10T12:00:00Z', provider: 'anthropic', model: 'sonnet', ref: `usage.csv: row ${++n}`, ...r });
const RECORDS = [
  rec({ id: 'a', customer: 'acme', feature: 'chat', quantities: { input: '10000000', output: '1000000' } }),     // 30 + 15 = 45
  rec({ id: 'b', customer: 'bolt', feature: 'chat', quantities: { input: '1000000' } }),                           // 3
  rec({ id: 'c', customer: 'bolt', feature: 'search', attributes: { tier: 'batch' }, quantities: { output: '2000000' } }), // 15
  rec({ id: 'd', quantities: { input: '1' } }),                                                                     // 0.000003, no customer
];
const report = (records: AiUsageRecord[], extra: { budgets?: CostBudget[]; groupBy?: ('customer' | 'feature' | 'model')[] } = {}): CostReport =>
  buildCostReport(estimateCosts({ period, book: BOOK, records, ...extra }), { generatedAt: '2026-12-02T09:00:00Z', sources: { usage: 'usage.csv', prices: 'prices.yml' } });

describe('budgets', () => {
  const budgets: CostBudget[] = [
    { limit: '63.000003', scope: {} },                                  // exactly the total: not passed
    { limit: '63.000002', scope: {} },                                  // one millionth less: passed
    { name: 'bolt', limit: '20', scope: { customer: 'bolt' } },         // 18
    { limit: '10', scope: { customer: 'bolt', feature: 'search' } },    // 15
    { limit: '5', scope: { provider: 'Anthropic', model: 'sonnet', feature: 'chat' } }, // 48
    { limit: '1', scope: { customer: 'nobody' } },                      // 0
  ];
  const r = report(RECORDS, { budgets });

  it('a budget is passed when the exact cost is more than the limit, to the last digit', () => {
    expect(r.total.cost).toBe('63.000003');
    expect(r.budgets.map((b) => [b.cost, b.limit, b.exceeded, b.usedPercent])).toEqual([
      ['63.000003', '63.000003', false, '100.0'],
      ['63.000003', '63.000002', true, '100.0'],
      ['18', '20', false, '90.0'],
      ['15', '10', true, '150.0'],
      ['48', '5', true, '960.0'],
      ['0', '1', false, '0.0'],
    ]);
    expect(r.budgets[2]).toEqual({ name: 'bolt', scope: { customer: 'bolt' }, limit: '20', records: 2, cost: '18', roundedMinor: 1800, exceeded: false, usedPercent: '90.0' });
    // The provider is matched as records hold it.
    expect(r.budgets[4]!.scope).toEqual({ provider: 'anthropic', model: 'sonnet', feature: 'chat' });
  });

  it('a budget that matched no usage limited nothing: said, and not called within its limit', () => {
    expect(r.budgets.map((b) => b.records)).toEqual([4, 4, 2, 1, 2, 0]);
    const said = 'Budget for customer nobody matched no usage in the period, so it limited nothing. If there should be some, check that customer "nobody" is written exactly as in the export.';
    expect(r.warnings).toContain(said);
    expect(r.warnings.filter((w) => w.includes('matched no usage'))).toHaveLength(1);
    const line = formatCostText(r).split('\n').find((l) => l.includes('customer nobody') && !l.startsWith('Warning'))!;
    expect(line).toContain('no usage matched it');
    expect(line).not.toContain('within the limit');
    // Usage with no price is usage: the budget covers it, at no known cost.
    const unpriced = report([rec({ customer: 'cove', model: 'unlisted', quantities: { input: '5' } })], { budgets: [{ limit: '1', scope: { customer: 'cove' } }] });
    expect(unpriced.budgets[0]).toMatchObject({ records: 1, cost: '0', exceeded: false });
    expect(unpriced.warnings.join()).not.toContain('matched no usage');
    // With nothing in the period at all, that is the one thing to say, not once for every budget.
    const none = report([rec({ customer: 'acme', timestamp: '2026-10-01T00:00:00Z', quantities: { input: '5' } })], { budgets });
    expect(none.warnings.join()).toContain('is in the period');
    expect(none.warnings.join()).not.toContain('matched no usage');
  });

  it('usage that is not priced is not counted against a budget', () => {
    const withUnpriced = report([...RECORDS, rec({ id: 'e', customer: 'bolt', model: 'unlisted', quantities: { input: '999999999' } })], { budgets: [{ limit: '20', scope: { customer: 'bolt' } }] });
    expect(withUnpriced.budgets[0]).toMatchObject({ cost: '18', exceeded: false });
    expect(withUnpriced.complete).toBe(false);
    expect(formatCostText(withUnpriced)).toContain('Usage that is not priced, came without its counts or is not mapped is not counted against a budget, so one within its limit here may not be.');
  });

  it('refuses a budget it cannot check', () => {
    for (const [b, message] of [
      [{ limit: '0', scope: {} }, /budgets\[0\]: limit "0" must be a plain number above 0, in USD/],
      [{ limit: '-5', scope: {} }, /must be a plain number above 0/],
      [{ limit: '1e3', scope: {} }, /must be a plain number above 0/],
      [{ name: 'x', limit: '1'.repeat(31), scope: {} }, /budgets\[0\] \("x"\): limit .* has too many digits/],
      [{ limit: '5', scope: { region: 'eu' } }, /cannot limit by "region"/],
    ] as [CostBudget, RegExp][]) {
      expect(() => report(RECORDS, { budgets: [b] }), JSON.stringify(b)).toThrow(ConfigError);
      expect(() => report(RECORDS, { budgets: [b] }), JSON.stringify(b)).toThrow(message);
    }
  });
});

describe('what the report warns about', () => {
  it('nothing, when there is nothing to say', () => {
    expect(report(RECORDS).warnings).toEqual([]);
    expect(costWarnings(estimateCosts({ period, book: BOOK, records: [] }))).toEqual([]);
  });

  it('usage with no price, naming the models', () => {
    const models = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'].map((model) => rec({ id: model, model, quantities: { input: '5' } }));
    expect(report([...RECORDS, ...models.slice(0, 1)]).warnings).toEqual(['Some usage has no price in prices.yml, so the total leaves it out and the real cost is higher: anthropic m1. It is listed under "Not priced".']);
    expect(report(models).warnings[0]).toContain('anthropic m1, anthropic m2, anthropic m3, anthropic m4, anthropic m5 and 2 more.');
    expect(costWarnings(estimateCosts({ period, book: BOOK, records: models }))[0]).toContain('no price in the price book');
  });

  it('requests that came without their counts: the number, where, and that the total is not complete', () => {
    // 10 requests of 1,000,000 input at 3.00 per million are 30.00. Four came with no counts (a streamed call whose usage was not logged): 18.00.
    const ten = Array.from({ length: 10 }, (_, i) => rec({ id: `s${i}`, customer: 'bolt', ref: `usage.csv: row ${i + 1}`, ...(i % 3 === 0 ? { quantities: {}, notReported: ['input', 'output'] } : { quantities: { input: '1000000', output: '0' } }) }));
    const r = report(ten, { budgets: [{ limit: '20', scope: {} }] });
    expect([r.total.cost, r.total.records, r.complete, r.unpriced]).toEqual(['18', 10, false, []]);
    expect(r.ingestion.missingCounts).toEqual({ records: 4, examples: ['usage.csv: row 1', 'usage.csv: row 10', 'usage.csv: row 4'] });
    expect(r.warnings).toEqual(['4 requests came without token counts they are charged for (for example usage.csv: row 1). Nothing is counted for what is missing, so the real cost can be higher than the total. A streamed request logs no usage unless the provider is asked for it. For a request that used nothing (it failed), write 0.']);
    expect([r.groups[0]!.missingCounts, r.byModel[0]!.missingCounts]).toEqual([4, 4]);
    const text = formatCostText(r);
    expect(text).toContain('for 10 requests. Incomplete: 4 requests came without token counts.');
    expect(text).toContain('10 requests: input 6,000,000; counts missing on 4 requests');
    expect(text).toContain('came without its counts or is not mapped is not counted against a budget');
    expect(formatCostMarkdown(r)).toContain('| counts missing on 4 requests |');
    expect(costReportSchema.parse(JSON.parse(JSON.stringify(r)))).toEqual(r);
    // Nothing known at all: not a cost of zero.
    expect(formatCostText(report(ten.filter((_, i) => i % 3 === 0)))).toContain('not known  4 requests; counts missing on 4 requests');
  });

  it('an input with no output is missing only where the model is charged for output', () => {
    const one = (model: string, provider = 'anthropic') => report([rec({ model, provider, quantities: { input: '1000000' }, notReported: ['output'] })]);
    expect([one('sonnet').complete, one('sonnet').ingestion.missingCounts.records]).toEqual([false, 1]);
    // A model with no output rate (embeddings) has none to report.
    const flat = estimateCosts({ period, book: parsePriceBook({ version: 1, currency: 'usd', prices: [{ provider: 'openai', model: 'embed', rates: { input: '1' } }] }, 'p.yml'), records: [rec({ provider: 'openai', model: 'embed', quantities: { input: '1000000' }, notReported: ['output'] })] });
    expect([flat.complete, flat.total.cost, flat.ingestion.missingCounts.records]).toEqual([true, '1', 0]);
    // Reported as 0 is reported.
    expect(report([rec({ quantities: { input: '5', output: '0' } })]).complete).toBe(true);
  });

  it('records under a reused ID, records with no ID, a period with nothing in it, and a budget passed', () => {
    const r = report([...RECORDS, { ...RECORDS[0]!, quantities: { input: '5' }, ref: 'usage.csv: row 99' }, rec({ quantities: { input: '1' } })], { budgets: [{ limit: '1', scope: {} }, { name: 'ok', limit: '1000', scope: {} }] });
    expect(r.warnings).toEqual([
      '1 record came under an ID already read with different content (for example "a": usage.csv: row 1 and usage.csv: row 99). The first of each was counted and the others were not. Find out which is right before relying on the total.',
      '1 record has no ID, so a row read twice among them would be counted twice.',
      'Budget for the period: the estimated cost (63.00 USD) is over the limit of 1 USD.',
    ]);
    const empty = report([rec({ timestamp: '2026-10-01T00:00:00Z', quantities: { input: '1' } }), rec({ timestamp: '2027-01-01T00:00:00Z', quantities: { input: '1' } })]);
    expect(empty.warnings).toEqual(['None of the 2 records read is in the period (1 before it, 1 after it).']);
  });
});

describe('the report, as a person reads it', () => {
  const full = report([
    ...RECORDS,
    rec({ id: 'f', customer: 'acme', provider: 'openai', model: 'mini', feature: 'chat', quantities: { input: '1500', searches: '3', cache_read: '40' } }), // per 1,000: 0.30 + 0.03 = 0.33; cache_read has no rate
    rec({ id: 'g', customer: 'cove', model: 'unlisted', quantities: { input: '700', output: '9' } }),
    rec({ id: 'h', customer: 'cove', timestamp: '2027-02-01T00:00:00Z', quantities: { input: '1' } }),
    { ...RECORDS[1]!, ref: 'usage.csv: row 50' },
  ], { budgets: [{ limit: '50', scope: {} }, { name: 'bolt', limit: '20', scope: { customer: 'bolt' } }, { limit: '100', scope: { feature: 'chat', model: 'sonnet' } }] });

  it('as text', () => {
    expect(formatCostText(full)).toBe(`Estimated provider cost, 2026-11-01 to 2026-12-01 (UTC, end not included)

usage.csv priced with prices.yml. Estimated from your records: not what the provider charged.

Total: 63.33 USD estimated (exactly 63.330003), for 6 requests. Incomplete: some usage is not priced (below).
Of which with no customer: under 0.01 USD (1 request).

Warning: Some usage has no price in prices.yml, so the total leaves it out and the real cost is higher: anthropic unlisted, openai mini. It is listed under "Not priced".

Warning: Budget for the period: the estimated cost (63.33 USD) is over the limit of 50 USD.

By customer, provider, model:
  acme · anthropic · sonnet                45.00 USD  1 request: input 10,000,000, output 1,000,000
  bolt · anthropic · sonnet                18.00 USD  2 requests: input 1,000,000, output 2,000,000
  acme · openai · mini                      0.33 USD  1 request: input 1,500, searches 3; not priced: cache_read 40
  (no customer) · anthropic · sonnet  under 0.01 USD  1 request: input 1
  cove · anthropic · unlisted             not priced  1 request; not priced: input 700, output 9

Not priced (left out of the total):
  anthropic unlisted: 700 input in 1 request: prices.yml has no price for this model
  anthropic unlisted: 9 output in 1 request: prices.yml has no price for this model
  openai mini: 40 cache_read in 1 request: the price in force has no rate for cache_read

Budgets:
  Budget for the period: 63.33 USD of 50 USD (126.7%): over the limit
  Budget "bolt": 18.00 USD of 20 USD (90.0%): within the limit
  Budget for feature chat, model sonnet: 48.00 USD of 100 USD (48.0%): within the limit

  Usage that is not priced, came without its counts or is not mapped is not counted against a budget, so one within its limit here may not be.

Prices used:
  ${BOOK.entries[1]!.id} anthropic sonnet, when tier is batch: input 1.5, output 7.5 USD per 1,000,000
  ${BOOK.entries[0]!.id} anthropic sonnet, from 2026-01-01 until 2027-01-01: input 3, output 15 USD per 1,000,000 (worked example)
  ${BOOK.entries[2]!.id} openai mini: input 0.2, output 0.8, searches 10 USD per 1,000

8 records read; 6 counted; 0 before the period and 1 after it left out; 1 repeat of a record already read counted once.

${COST_NOTICE}
`);
  });

  it('as Markdown', () => {
    const md = formatCostMarkdown(full);
    expect(md).toContain('## Estimated provider cost, 2026-11-01 to 2026-12-01 (UTC, end not included)');
    expect(md).toContain('**Total: 63.33 USD estimated** (exactly 63.330003), for 6 requests. Incomplete: some usage is not priced (below).');
    expect(md).toContain('### By customer, provider, model\n\n| | Estimated cost | Requests | Priced | Not priced |\n|---|---:|---:|---|---|\n| acme · anthropic · sonnet | 45.00 USD | 1 | input 10,000,000, output 1,000,000 |  |');
    expect(md).toContain('| cove · anthropic · unlisted | not priced | 1 |  | input 700, output 9 |');
    expect(md).toContain('### Not priced (left out of the total)\n\n- anthropic unlisted: 700 input in 1 request: prices.yml has no price for this model');
    expect(md).toContain('- Budget for the period: 63.33 USD of 50 USD (126.7%): **over the limit**');
    expect(md).toContain(`- \`${BOOK.entries[1]!.id}\` anthropic sonnet, when tier is batch`);
    expect(md).toContain(`<sub>${COST_NOTICE}</sub>`);
    expect(md).toContain('**Warning:** Some usage has no price');
  });

  it('a name with a bar or a line break in it stays inside its cell of the Markdown table', () => {
    const md = formatCostMarkdown(report([rec({ id: 'p', customer: 'a|b\nc', quantities: { input: '1000000' } })]));
    expect(md).toContain('| a\\|b c · anthropic · sonnet | 3.00 USD | 1 | input 1,000,000 |  |');
  });

  it('says the same two things first whatever is in it: an estimate, and not the provider\'s charge', () => {
    for (const r of [full, report([]), report(RECORDS, { groupBy: [] })]) {
      for (const out of [formatCostText(r), formatCostMarkdown(r)]) {
        expect(out).toContain('Estimated from your records: not what the provider charged.');
        expect(out).toContain(COST_NOTICE);
        expect(out).toMatch(/Total: .* estimated/);
      }
    }
    expect(full.notice).toBe(COST_NOTICE);
    expect(full.basis).toBe('estimated');
  });

  it('an empty period, a whole-period total, a price out of force and a tie read plainly', () => {
    expect(formatCostText(report([]))).toContain('Total: 0.00 USD estimated, for 0 requests.\n\n0 records read; 0 counted.');
    const whole = formatCostText(report(RECORDS, { groupBy: [] }));
    expect(whole).toContain('All usage:\n  all usage       63.00 USD  4 requests: input 11,000,001, output 3,000,000');
    const book = parsePriceBook({ version: 1, currency: 'jpy', prices: [
      { provider: 'anthropic', model: 'sonnet', from: '2026-11-15', until: '2026-11-20T12:30:00Z', rates: { input: '500' } },
      { provider: 'anthropic', model: 'tied', when: { a: '1' }, rates: { input: '1' } },
      { provider: 'anthropic', model: 'tied', when: { b: '1' }, rates: { input: '2' } },
    ] }, 'p.yml');
    const text = formatCostText(buildCostReport(estimateCosts({ period, book, groupBy: ['model'], records: [
      rec({ timestamp: '2026-11-03T00:00:00Z', quantities: { input: '5' } }), rec({ timestamp: '2026-11-25T08:00:00.500Z', quantities: { input: '5' } }),
      rec({ timestamp: '2026-11-04T00:00:00Z', model: 'tied', attributes: { a: '1', b: '1' }, quantities: { input: '5' } }),
      rec({ timestamp: '2026-11-16T00:00:00Z', quantities: { input: '3000' } }),
    ] }), { generatedAt: '2026-12-02T09:00:00Z', sources: { usage: 'u.csv', prices: 'p.yml' } }));
    // Yen have no minor unit: 1.5 rounds half up to 2.
    expect(text).toContain('Total: 2 JPY estimated (exactly 1.5), for 4 requests.');
    expect(text).toContain('anthropic sonnet: 10 input in 2 requests: p.yml has this model, but no price in force when it was used (2026-11-03 to 2026-11-25T08:00:00Z)');
    expect(text).toContain(`anthropic tied: 5 input in 1 request: two prices apply and nothing says which (${[book.entries[1]!.id, book.entries[2]!.id].sort().join(' and ')})`);
    expect(text).toContain('anthropic sonnet, from 2026-11-15 until 2026-11-20T12:30:00Z: input 500 JPY per 1,000,000');
  });

  it('lists the first twenty groups and says how many more the file holds', () => {
    const many = Array.from({ length: 23 }, (_, i) => rec({ customer: `c${String(i).padStart(2, '0')}`, quantities: { input: String((30 - i) * 1_000_000) } }));
    const r = report(many, { groupBy: ['customer'] });
    expect(formatCostText(r)).toContain('  c19       33.00 USD  1 request: input 11,000,000\n\n  And 3 more, in the JSON report (-o).');
    expect(formatCostText(r)).not.toContain('c20');
    expect(formatCostMarkdown(r)).toContain('And 3 more, in the JSON report (-o).');
    expect(r.groups).toHaveLength(23);
  });
});

describe('the report, as data', () => {
  const r = report([...RECORDS, rec({ id: 'g', customer: 'cove', model: 'unlisted', quantities: { input: '700' } })], { budgets: [{ name: 'all', limit: '50', scope: {} }] });

  it('fits the schema a reader checks it with, and survives being written and read', () => {
    const withAudit: CostReport = { ...r, audit: { kirbegeVersion: '0.2.0', parameters: { period: '2026-11' }, inputs: [{ role: 'usage export', source: 'usage.csv', sha256: sha256Text('x'), bytes: 1, records: 5 }] } };
    expect(costReportSchema.parse(JSON.parse(JSON.stringify(withAudit)))).toEqual(withAudit);
    expect(costReportSchema.parse(JSON.parse(JSON.stringify(report([]))))).toEqual(report([]));
  });

  it('a reader refuses what is not a cost report of this version and basis', () => {
    for (const change of [{ kind: 'assurance' }, { version: 2 }, { basis: 'provider_reported' }, { currency: 'USD' }, { generatedAt: '2026-12-02 09:00' }, { total: { ...r.total, cost: '-1' } }, { total: { ...r.total, cost: '1e3' } }, { total: { ...r.total, roundedMinor: 1.5 } }]) {
      expect(costReportSchema.safeParse({ ...r, ...change }).success, JSON.stringify(change)).toBe(false);
    }
    expect(costReportSchema.safeParse(r).success).toBe(true);
  });

  it('docs/cost-report.schema.json is the schema the code checks with', () => {
    const FILE = join(__dirname, '../../../docs/cost-report.schema.json');
    const want = costReportJsonSchema();
    if (process.env.UPDATE_PROVENANCE) writeFileSync(FILE, want);
    expect(readFileSync(FILE, 'utf8'), 'run `npm run provenance` and commit docs/cost-report.schema.json').toBe(want);
    const schema = JSON.parse(want) as { title: string; properties: Record<string, unknown>; required: string[] };
    expect(schema.title).toBe('Kirbege cost report, version 1');
    expect(schema.required).toEqual(expect.arrayContaining(['kind', 'version', 'basis', 'currency', 'total', 'groups', 'unpriced', 'complete', 'budgets', 'ingestion', 'warnings']));
    expect(schema.required).not.toContain('audit');
  });
});

describe('the costs: section of the config', () => {
  const base = { version: 1, meter: { eventName: 'llm_tokens' }, plans: {} };
  it('is read with its mapping, budgets and settings', () => {
    const file = parseTestFile({ ...base, costs: {
      ledger: 'usage.csv', period: '2026-11', prices: 'prices.yml', provider: 'openai',
      columns: { id: 'request_id', timestamp: 'startTime', customer: 'end_user', feature: 'metadata.feature' },
      tokens: { input: 'prompt_tokens', cacheRead: 'cached_tokens', output: 'completion_tokens' },
      quantities: { searches: 'web_searches' }, attributes: { tier: 'service_tier' },
      conventions: { mistral: { cacheReadInsideInput: false, reasoningInsideOutput: true } },
      groupBy: ['customer', 'feature'], budgets: [{ limit: '500' }, { name: 'acme', limit: 50, customer: 'acme', model: 'mini' }], failOn: 'unpriced', output: 'costs.json', markdown: 'costs.md',
    } });
    expect(file.costs?.budgets).toEqual([{ limit: '500' }, { name: 'acme', limit: 50, customer: 'acme', model: 'mini' }]);
    expect(file.costs?.groupBy).toEqual(['customer', 'feature']);
    expect(parseTestFile(base).costs).toBeUndefined();
  });

  it('refuses a key it does not know, so a misspelling is not a setting that silently does nothing', () => {
    for (const costs of [{ ledgers: 'usage.csv' }, { columns: { custmer: 'end_user' } }, { tokens: { cached: 'x' } }, { groupBy: ['region'] }, { budgets: [{ limit: '5', region: 'eu' }] }, { budgets: [{ customer: 'acme' }] },
      { failOn: 'always' }, { conventions: { mistral: { reasoningInsideOutput: true } } }, { conventions: { mistral: { cacheReadInsideInput: 'no' } } }]) {
      expect(() => parseTestFile({ ...base, costs }), JSON.stringify(costs)).toThrow(ConfigError);
    }
  });
});

describe('reading the inputs from disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-costs-'));

  it('reads a file line by line and fingerprints exactly the bytes read', () => {
    const path = join(dir, 'usage.csv');
    const text = 'timestamp,model,in\r\n2026-11-03T00:00:00Z,sonnet,10\n\n2026-11-04T00:00:00Z,sonnet,é5';
    writeFileSync(path, text);
    const f = fileLines(path);
    expect(() => f.digest()).toThrow(/has not been read to its end/);
    expect([...f.lines]).toEqual(['timestamp,model,in\r', '2026-11-03T00:00:00Z,sonnet,10', '', '2026-11-04T00:00:00Z,sonnet,é5']);
    expect(f.digest()).toEqual({ sha256: sha256Text(text), bytes: Buffer.byteLength(text) });
    // The reader takes the lines as they are: a carriage return is trimmed, a blank line skipped.
    const again = fileLines(path);
    expect(() => [...aiUsageRecords(again.lines, 'usage.csv', { columns: { provider: '"anthropic"' }, tokens: { input: 'in' } })]).toThrow(/usage.csv: row 2: input tokens is "é5", not a count/);
    expect(() => fileLines(join(dir, 'missing.csv'))).toThrow(/Cannot read .*missing.csv/);
  });

  it('a file larger than one chunk is read whole, and a character split across chunks is kept', () => {
    const path = join(dir, 'big.csv');
    const row = `2026-11-03T00:00:00Z,sonnet,1,${'é'.repeat(50)}`;
    const rows = Array.from({ length: 30_000 }, () => row);
    const text = `timestamp,model,in,note\n${rows.join('\n')}\n`;
    writeFileSync(path, text);
    const f = fileLines(path);
    const e = estimateCosts({ period, book: BOOK, records: aiUsageRecords(f.lines, 'big.csv', { columns: { provider: '"anthropic"' }, tokens: { input: 'in' } }) });
    expect(e.total).toMatchObject({ records: 30_000, cost: '0.09' });
    expect(f.digest()).toEqual({ sha256: sha256Text(text), bytes: Buffer.byteLength(text) });
    expect(Buffer.byteLength(text)).toBeGreaterThan(1 << 20);
  });

  it('reads a price book as YAML or JSON, and says what is wrong with one it cannot read', () => {
    const yml = join(dir, 'prices.yml');
    writeFileSync(yml, 'version: 1\ncurrency: usd\nprices:\n  - { provider: anthropic, model: sonnet, from: 2026-01-01, rates: { input: "3", output: 15 } }\n');
    const fromYaml = loadPriceBook(yml);
    expect(fromYaml.book.entries[0]).toMatchObject({ provider: 'anthropic', model: 'sonnet', from: '2026-01-01T00:00:00Z', rates: { input: '3', output: '15' }, where: 'prices.yml: prices[0]' });
    expect(fromYaml.sha256).toBe(sha256Text(readFileSync(yml, 'utf8')));
    const json = join(dir, 'prices.json');
    writeFileSync(json, JSON.stringify({ version: 1, currency: 'usd', prices: [{ provider: 'anthropic', model: 'sonnet', from: '2026-01-01', rates: { input: '3', output: 15 } }] }));
    expect(loadPriceBook(json).book.entries[0]!.id).toBe(fromYaml.book.entries[0]!.id);
    writeFileSync(yml, 'version: 1\ncurrency: usd\nprices: [\n');
    expect(() => loadPriceBook(yml)).toThrow(/Cannot parse prices.yml/);
    writeFileSync(json, '{');
    expect(() => loadPriceBook(json)).toThrow(/Cannot parse prices.json/);
    writeFileSync(yml, 'version: 1\ncurrency: usd\nprices: []\n');
    expect(() => loadPriceBook(yml)).toThrow(/Invalid prices.yml/);
    expect(() => loadPriceBook(join(dir, 'none.yml'))).toThrow(/Cannot read .*none.yml/);
    // The fingerprint is of the file's bytes, so `sha256sum` gives the same, even where the bytes are not UTF-8.
    const bytes = Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from('\nversion: 1\ncurrency: usd\nprices:\n  - { provider: anthropic, model: sonnet, rates: { input: "3" } }\n')]);
    writeFileSync(yml, bytes);
    expect(loadPriceBook(yml)).toMatchObject({ sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
  });
});
