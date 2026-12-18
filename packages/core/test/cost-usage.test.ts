/** Reading AI usage records from an export: what is kept, what is refused, and that nothing is skipped quietly. */
import { describe, expect, it } from 'vitest';
import { aiUsageRecords, ConfigError, costWarnings, estimateCosts, mappedQuantities, parsePriceBook, textLines, type AiUsageMapping } from '../src/index.js';

const read = (text: string, mapping: AiUsageMapping, source = 'usage.csv') => [...aiUsageRecords(textLines(text), source, mapping)];

// LiteLLM's spend log, as `kirbege ledger export` writes it, with a cached-token column added.
const LITELLM = `request_id,end_user,prompt_tokens,cached_tokens,completion_tokens,startTime,model,metadata
chatcmpl-a01,acme,1000,400,300,2026-11-03T09:12:44.120Z,gpt-4o-mini,"{""feature"":""summaries"",""env"":""prod""}"
chatcmpl-b01,,200,,50,2026-11-04 08:00:10+00,gpt-4o-mini,"{""feature"":""search""}"
`;
const mapping: AiUsageMapping = {
  columns: { id: 'request_id', timestamp: 'startTime', provider: '"OpenAI"', customer: 'end_user', feature: 'metadata.feature', environment: 'metadata.env' },
  tokens: { input: 'prompt_tokens', cacheRead: 'cached_tokens', output: 'completion_tokens' },
};

describe('AI usage records', () => {
  it('reads a CSV export: classes that do not overlap, attribution, and where each row came from', () => {
    expect(read(LITELLM, mapping)).toEqual([
      { id: 'chatcmpl-a01', timestamp: '2026-11-03T09:12:44.120Z', provider: 'openai', model: 'gpt-4o-mini', customer: 'acme', feature: 'summaries', environment: 'prod',
        quantities: { input: '600', cache_read: '400', output: '300' }, ref: 'usage.csv: row 1' },
      // No customer: kept, as unattributed usage. An empty cached-token cell is "not reported", not zero.
      { id: 'chatcmpl-b01', timestamp: '2026-11-04T08:00:10Z', provider: 'openai', model: 'gpt-4o-mini', feature: 'search',
        quantities: { input: '200', output: '50' }, notReported: ['cache_read'], ref: 'usage.csv: row 2' },
    ]);
  });

  it('says which quantities a mapping reads, by the price book\'s names', () => {
    expect(mappedQuantities(mapping)).toEqual(['input', 'cache_read', 'output']);
    // Reasoning tokens alone do not say what the output was.
    expect(mappedQuantities({ columns: {}, tokens: { cacheWrite: 'w', reasoning: 'r' }, quantities: { web_search_requests: 's' } })).toEqual(['cache_write', 'web_search_requests']);
  });

  it('reads JSON Lines and tab-separated exports the same way', () => {
    const jsonl = [
      '﻿{"id":"m1","ts":1762161164,"provider":"anthropic","model":"claude-sonnet-4-5","usage":{"input_tokens":600,"cache_read_input_tokens":400,"cache_creation_input_tokens":50,"output_tokens":300},"tenant":"acme","tier":"batch","searches":3}',
      '',
      '{"id":"m2","ts":1762161165,"provider":"anthropic","model":"claude-sonnet-4-5","usage":{"output_tokens":5}}',
    ].join('\n');
    const m: AiUsageMapping = {
      columns: { id: 'id', timestamp: 'seconds(ts)', provider: 'provider', customer: 'tenant' },
      tokens: { input: 'usage.input_tokens', cacheRead: 'usage.cache_read_input_tokens', cacheWrite: 'usage.cache_creation_input_tokens', output: 'usage.output_tokens' },
      quantities: { web_search_requests: 'searches' },
      attributes: { service_tier: 'tier' },
    };
    expect(read(jsonl, m, 'usage.jsonl')).toEqual([
      { id: 'm1', timestamp: '2025-11-03T09:12:44Z', provider: 'anthropic', model: 'claude-sonnet-4-5', customer: 'acme',
        quantities: { input: '600', cache_read: '400', cache_write: '50', output: '300', web_search_requests: '3' }, attributes: { service_tier: 'batch' }, ref: 'usage.jsonl: row 1' },
      { id: 'm2', timestamp: '2025-11-03T09:12:45Z', provider: 'anthropic', model: 'claude-sonnet-4-5', quantities: { output: '5' }, notReported: ['input', 'cache_read', 'cache_write'], ref: 'usage.jsonl: row 2' },
    ]);
    const tsv = 'timestamp\tprovider\tmodel\tin\tout\tcustomer\n2026-11-03T00:00:00Z\tanthropic\tclaude-sonnet-4-5\t10\t2\tNULL\n';
    expect(read(tsv, { columns: { provider: 'provider', customer: 'customer' }, tokens: { input: 'in', output: 'out' } }, 'usage.tsv')).toEqual([
      { timestamp: '2026-11-03T00:00:00Z', provider: 'anthropic', model: 'claude-sonnet-4-5', quantities: { input: '10', output: '2' }, ref: 'usage.tsv: row 1' },
    ]);
  });

  it('a tab-separated row with an empty first or last cell keeps every column in its place', () => {
    // psql -A -F with a tab writes an empty value as nothing at all: the row then begins or ends with a tab.
    const tsv = 'request_id\tts\tmodel\tin\tout\tcust\n\t2026-11-03T00:00:00Z\tgpt-4o-mini\t10\t5\t\nr2\t2026-11-03T00:00:01Z\tgpt-4o-mini\t20\t6\tacme\r\n';
    const m: AiUsageMapping = { columns: { id: 'request_id', timestamp: 'ts', provider: '"openai"', customer: 'cust' }, tokens: { input: 'in', output: 'out', cacheRead: '"0"' } };
    expect(read(tsv, m, 'usage.tsv')).toEqual([
      { timestamp: '2026-11-03T00:00:00Z', provider: 'openai', model: 'gpt-4o-mini', quantities: { cache_read: '0', input: '10', output: '5' }, ref: 'usage.tsv: row 1' },
      { id: 'r2', timestamp: '2026-11-03T00:00:01Z', provider: 'openai', model: 'gpt-4o-mini', customer: 'acme', quantities: { cache_read: '0', input: '20', output: '6' }, ref: 'usage.tsv: row 2' },
    ]);
    // Spaces around a CSV or JSON line, a byte-order mark and a blank line change nothing.
    expect(read('\uFEFF  ts,model,in  \n\n  2026-11-03T00:00:00Z,gpt-4o-mini,10  \n', { columns: { timestamp: 'ts', provider: '"openai"' }, tokens: { input: 'in' } })).toHaveLength(1);
    expect(read('  {"timestamp":"2026-11-03T00:00:00Z","model":"gpt-4o-mini","in":10}  \n', { columns: { provider: '"openai"' }, tokens: { input: 'in' } }, 'usage.jsonl')).toHaveLength(1);
  });

  it('a provider named like a built-in property gets no convention it was never given', () => {
    for (const name of ['constructor', '__proto__']) {
      const csv = `timestamp,provider,model,in\n2026-11-03T00:00:00Z,${name},m,10\n`;
      expect(() => read(csv, { columns: { provider: 'provider' }, tokens: { input: 'in' } }), name).toThrow(`Kirbege carries no token convention for provider "${name}"`);
    }
  });

  it('names a mapped field that no row had a value for: a misspelling inside JSON cannot be told from a field never used', () => {
    const jsonl = '{"ts":"2026-11-03T00:00:00Z","model":"gpt-4o-mini","usage":{"prompt_tokens":1000,"cached_tokens":400,"completion_tokens":250},"tenant":"acme"}\n';
    const m = (cacheRead: string, customer: string): AiUsageMapping => ({ columns: { timestamp: 'ts', provider: '"openai"', customer }, tokens: { input: 'usage.prompt_tokens', cacheRead, output: 'usage.completion_tokens' } });
    const run = (mapping: AiUsageMapping, text = jsonl) => { const found = { neverSet: [] as string[] }; const rows = [...aiUsageRecords(textLines(text), 'usage.jsonl', mapping, found)]; return { rows, found }; };
    expect(run(m('usage.cached_tokens', 'tenant')).found.neverSet).toEqual([]);
    // Misspelt: the cached tokens stay in the input class and the row has no customer. Both are said.
    const wrong = run(m('usage.cache_tokens', 'tenent'));
    expect(wrong.rows[0]).toMatchObject({ quantities: { input: '1000', output: '250' } });
    expect(wrong.rows[0]!.customer).toBeUndefined();
    expect(wrong.found.neverSet).toEqual(['columns.customer: tenent', 'tokens.cacheRead: usage.cache_tokens']);
    // A field that one row has is a field the export holds.
    expect(run(m('usage.cached_tokens', 'tenant'), `${jsonl.replace(',"tenant":"acme"', '')}${jsonl}`).found.neverSet).toEqual([]);
    // Filled in only when the read is finished.
    const found = { neverSet: [] as string[] };
    const it2 = aiUsageRecords(textLines(jsonl + jsonl), 'usage.jsonl', m('usage.cache_tokens', 'tenant'), found);
    it2.next();
    expect(found.neverSet).toEqual([]);
    for (const _ of it2) { /* to the end */ }
    expect(found.neverSet).toEqual(['tokens.cacheRead: usage.cache_tokens']);
  });

  it('refuses an export with a header and no rows: a cost of nothing would keep every budget', () => {
    const m: AiUsageMapping = { columns: { provider: '"openai"', customer: 'c' }, tokens: { input: 'in' } };
    for (const text of ['timestamp,model,in,c\n', 'timestamp,model,in,c', 'timestamp\tmodel\tin\tc\n\n']) {
      expect(() => read(text, m)).toThrow('usage.csv has a header and no rows: the export returned nothing, so there is no cost to estimate');
    }
  });

  it('refuses a row that does not line up with the header, with the row and the likely reason', () => {
    const m: AiUsageMapping = { columns: { provider: '"openai"', customer: 'c' }, tokens: { input: 'in', output: 'out' } };
    const head = 'timestamp,model,c,in,out\n2026-11-03T00:00:00Z,m,acme,1,2\n';
    expect(() => read(`${head}2026-11-03T00:00:00Z,m,Acme, Inc,1,2\n`, m)).toThrow('usage.csv: row 2: 6 cells where the header has 5: a value with a comma in it needs quotes ("Acme, Inc")');
    expect(() => read(`${head}2026-11-03T00:00:00Z,m,acme,1`, m)).toThrow('usage.csv: row 2: 4 cells where the header has 5: the row is cut short');
    expect(() => read(`${head}2026-11-03T00:00:00Z,m,"two\nlines",1,2\n`, m)).toThrow(/row 2: 3 cells where the header has 5, and a quote with no pair: a line break inside a value/);
    // Quoted as it should be, and with the commas of a spreadsheet's empty columns: read as ever.
    expect(read(`${head}2026-11-03T00:00:00Z,m,"Acme, Inc",1,2,,\n`, m).map((r) => [r.customer, r.quantities])).toEqual([['acme', { input: '1', output: '2' }], ['Acme, Inc', { input: '1', output: '2' }]]);
  });

  it('keeps a row whose counts are all empty, with no quantities, and says which count is not reported', () => {
    const rows = read('timestamp,model,in,out\n2026-11-03T00:00:00Z,gpt-4o-mini,,\n', { columns: { provider: '"openai"' }, tokens: { input: 'in', output: 'out' } });
    expect(rows).toEqual([{ timestamp: '2026-11-03T00:00:00Z', provider: 'openai', model: 'gpt-4o-mini', quantities: {}, notReported: ['input', 'output'], ref: 'usage.csv: row 1' }]);
    const some = read('timestamp,model,in,out\n2026-11-03T00:00:00Z,gpt-4o-mini,5,\n2026-11-03T00:00:00Z,gpt-4o-mini,5,0\n', { columns: { provider: '"openai"' }, tokens: { input: 'in', output: 'out' } });
    expect(some.map((r) => [r.quantities, r.notReported])).toEqual([[{ input: '5' }, ['output']], [{ input: '5', output: '0' }, undefined]]);
  });

  it('uses the config\'s convention for a provider Kirbege carries none for, and lets it override one', () => {
    const csv = 'timestamp,provider,model,in,cached,out,think\n2026-11-03T00:00:00Z,Mistral,large,100,40,10,\n2026-11-03T00:00:01Z,openai,gpt,100,40,10,4\n';
    const m: AiUsageMapping = { columns: { provider: 'provider' }, tokens: { input: 'in', cacheRead: 'cached', output: 'out', reasoning: 'think' } };
    expect(() => read(csv, m)).toThrow(/usage.csv: row 1: Kirbege carries no token convention for provider "mistral": say under costs.conventions.mistral/);
    const rows = read(csv, { ...m, conventions: { Mistral: { cacheReadInsideInput: false }, openai: { cacheReadInsideInput: true, reasoningInsideOutput: false } } });
    expect(rows.map((r) => r.quantities)).toEqual([{ input: '100', cache_read: '40', output: '10' }, { input: '60', cache_read: '40', output: '14' }]);
  });

  it('stops on a row it cannot read, with its place in the file', () => {
    const m: AiUsageMapping = { columns: { provider: '"openai"' }, tokens: { input: 'in', cacheRead: 'cached', output: 'out' } };
    const head = 'timestamp,model,in,cached,out\n';
    const bad: [string, RegExp][] = [
      [`${head}2026-11-03 09:12:44,gpt,1,,1\n`, /usage.csv: row 1: timestamp "2026-11-03 09:12:44" is not a time with a time zone/],
      [`${head},gpt,1,,1\n`, /usage.csv: row 1: no timestamp \(columns.timestamp: timestamp\)/],
      [`${head}2026-11-03T00:00:00Z,,1,,1\n`, /usage.csv: row 1: no model \(columns.model: model\)/],
      [`${head}2026-11-03T00:00:00Z,gpt,1,,1\n2026-11-03T00:00:00Z,gpt,10,11,1\n`, /usage.csv: row 2: the input count is 10 and it is said to include 11 read from a cache/],
      [`${head}2026-11-03T00:00:00Z,gpt,-5,,1\n`, /usage.csv: row 1: input tokens is "-5", not a count/],
      [`${head}2026-11-03T00:00:00Z,gpt,many,,1\n`, /usage.csv: row 1: input tokens is "many", not a count/],
    ];
    for (const [text, message] of bad) {
      expect(() => read(text, m), text).toThrow(ConfigError);
      expect(() => read(text, m), text).toThrow(message);
    }
    expect(() => read('{"timestamp":"2026-11-03T00:00:00Z","model":"gpt","in":1}\n{not json\n', m, 'usage.jsonl')).toThrow(/usage.jsonl: row 2: not valid JSON/);
    // A path that leads nowhere is "not reported", as in the billing ledger: no count, and no error.
    expect(read('{"timestamp":"2026-11-03T00:00:00Z","model":"gpt","in":{"a":1}}\n', { columns: { provider: '"openai"' }, tokens: { input: 'in.a.b' } }, 'usage.jsonl')[0]!.quantities).toEqual({});
    expect(() => read('{"timestamp":"2026-11-03T00:00:00Z","model":"gpt","meta":"plain","in":1}\n', { columns: { provider: '"openai"', feature: 'meta.feature' }, tokens: { input: 'in' } }, 'usage.jsonl')).toThrow(/usage.jsonl: row 1: columns.feature: meta.feature: meta is not JSON/);
    expect(() => read('', m)).toThrow(/usage.csv is empty/);
    expect(() => read('\n\n', m)).toThrow(/usage.csv is empty/);
    expect(() => read('{"a":1}\n[1]\n', m, 'usage.jsonl')).toThrow(/no timestamp/);
  });

  it('says once when a mapped column is not in the file, instead of reading every row as empty', () => {
    const csv = 'timestamp,model,in,out,customer\n2026-11-03T00:00:00Z,gpt,1,1,acme\n';
    expect(() => read(csv, { columns: { provider: '"openai"', customer: 'custmer' }, tokens: { input: 'in' } })).toThrow(/usage.csv has no column "custmer" \(columns.customer: custmer\)\. Its columns: timestamp, model, in, out, customer/);
    expect(() => read(csv, { columns: { provider: '"openai"' }, tokens: { input: 'inn' } })).toThrow(/no column "inn" \(tokens.input: inn\)/);
    // The two columns found by their usual names are checked too.
    expect(() => read('time,model,in\n2026-11-03T00:00:00Z,gpt,1\n', { columns: { provider: '"openai"' }, tokens: { input: 'in' } })).toThrow(/no column "timestamp" \(columns.timestamp: timestamp\)/);
    // Names match without regard to case, as the billing ledger's do (Snowflake writes headers in upper case).
    expect(read('TIMESTAMP,MODEL,IN\n2026-11-03T00:00:00Z,gpt,1\n', { columns: { provider: '"openai"' }, tokens: { input: 'in' } })).toHaveLength(1);
  });

  it('refuses a mapping that cannot produce a record', () => {
    const csv = 'timestamp,model,in\n2026-11-03T00:00:00Z,gpt,1\n';
    expect(() => read(csv, { columns: {}, tokens: { input: 'in' } })).toThrow(/usage.csv: columns.provider is missing/);
    expect(() => read(csv, { columns: { provider: '"openai"' } })).toThrow(/nothing to count/);
    expect(() => read(csv, { columns: { provider: '"openai"' }, quantities: { cache_read: 'in' } })).toThrow(/"cache_read" is a token class; map its raw count under tokens/);
    expect(() => read(csv, { columns: { provider: '"openai"' }, tokens: { input: 'in +' } })).toThrow(ConfigError);
    // A quantity of its own is enough.
    expect(read(csv, { columns: { provider: '"openai"' }, quantities: { images: 'in' } })[0]!.quantities).toEqual({ images: '1' });
  });

  it('is lazy: rows are read as they are asked for', () => {
    let given = 0;
    function* lines() { for (const l of ['timestamp,model,in', '2026-11-03T00:00:00Z,gpt,1', '2026-11-03T00:00:01Z,gpt,2', 'broken']) { given++; yield l; } }
    const it2 = aiUsageRecords(lines(), 'usage.csv', { columns: { provider: '"openai"' }, tokens: { input: 'in' } });
    expect(it2.next().value?.quantities).toEqual({ input: '1' });
    expect(given).toBe(2);
  });
});

// AI financial review, 2026-12-16: 1,200 reasoning tokens beside 300 of output, in a column nobody mapped. 0.003 USD was
// reported, as complete, where the request cost 0.015.
describe('reasoning tokens a provider reports beside the output, and the mapping leaves out', () => {
  const CSV = 'at,model,in,out,think\n2026-11-03T00:00:00Z,m,0,300,1200\n';
  const estimate = (provider: string, tokens: AiUsageMapping['tokens'], more: Partial<AiUsageMapping> = {}, output = '10') => {
    const m: AiUsageMapping = { columns: { timestamp: 'at', provider: `"${provider}"` }, tokens: { input: 'in', ...tokens }, ...more };
    const book = parsePriceBook({ version: 1, currency: 'usd', prices: [{ provider, model: 'm', rates: { input: '1', output } }] }, 'prices.yml');
    return estimateCosts({ period: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' }, records: read(CSV, m), book, mapped: mappedQuantities(m) });
  };

  it('makes the total incomplete and is named, for a provider that reports them apart or does not say', () => {
    for (const provider of ['gemini', 'bedrock']) {
      const e = estimate(provider, { output: 'out', cacheRead: '"0"' });
      expect(e).toMatchObject({ complete: false, total: { cost: '0.003' }, notMapped: [{ provider, model: 'm', quantity: 'reasoning', records: 1 }] });
      expect(costWarnings(e, 'prices.yml')).toEqual([`Nothing is counted for reasoning tokens, which prices.yml charges for as output on ${provider} m: the mapping does not say where the export holds them, so the total is not the whole cost. Map them under costs.tokens.reasoning, or write '"0"' there if this usage never has any.`]);
    }
  });

  it('mapped, said to be inside the output, or not charged for: complete', () => {
    expect(estimate('gemini', { output: 'out', cacheRead: '"0"', reasoning: 'think' })).toMatchObject({ complete: true, total: { cost: '0.015' } });
    expect(estimate('gemini', { output: 'out', cacheRead: '"0"', reasoning: '"0"' })).toMatchObject({ complete: true, total: { cost: '0.003' } });
    expect(estimate('bedrock', { output: 'out' }, { conventions: { bedrock: { cacheReadInsideInput: false, reasoningInsideOutput: true } } })).toMatchObject({ complete: true });
    expect(estimate('openai', { output: 'out', cacheRead: '"0"' }).complete).toBe(true);
    expect(estimate('gemini', { output: 'out' }, {}, '0').complete).toBe(true);
    // The output itself left out: that is what is named, once.
    expect(estimate('gemini', { cacheRead: '"0"' }).notMapped.map((x) => x.quantity)).toEqual(['output']);
  });
});

// AI financial review, 2026-12-16: 1,000,000 prompt tokens, 800,000 of them cached at half the price. 2.50 USD was
// reported, as complete, where the request cost 1.50.
describe('cached tokens inside the input count, which the mapping leaves out', () => {
  const CSV = 'at,model,in,cached,out\n2026-11-03T00:00:00Z,m,1000000,800000,0\n';
  const estimate = (provider: string, tokens: AiUsageMapping['tokens'], rates: Record<string, string> = { input: '2.50', output: '10' }, more: Partial<AiUsageMapping> = {}) => {
    const m: AiUsageMapping = { columns: { timestamp: 'at', provider: `"${provider}"` }, tokens: { output: 'out', reasoning: '"0"', ...tokens }, ...more };
    const book = parsePriceBook({ version: 1, currency: 'usd', prices: [{ provider, model: 'm', rates }] }, 'prices.yml');
    return estimateCosts({ period: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' }, records: read(CSV, m), book, mapped: mappedQuantities(m) });
  };
  const named = (provider: string) => [{ provider, model: 'm', quantity: 'cached_input', records: 1 }];

  it.each(['openai', 'gemini'])('%s: the total is not complete, and the report says that it can be too high', (provider) => {
    for (const rates of [{ input: '2.50', output: '10' }, { input: '2.50', output: '10', cache_read: '1.25' }]) {
      const e = estimate(provider, { input: 'in' }, rates);
      expect(e).toMatchObject({ complete: false, total: { cost: '2.5' }, notMapped: named(provider) });
      expect(costWarnings(e)).toEqual([`Cached tokens are a part of the input count on ${provider} m, and the mapping does not say how many there were: all of the input is priced as if none was cached, so the total can be more than the real cost. Map them under costs.tokens.cacheRead, or write '"0"' there if nothing is ever cached.`]);
    }
  });
  it('mapped, or said to be none: complete, at the right price', () => {
    expect(estimate('openai', { input: 'in', cacheRead: 'cached' }, { input: '2.50', output: '10', cache_read: '1.25' })).toMatchObject({ complete: true, total: { cost: '1.5' }, notMapped: [] });
    expect(estimate('openai', { input: 'in', cacheRead: '"0"' })).toMatchObject({ complete: true, total: { cost: '2.5' } });
  });
  it('nothing to say: a provider that counts them apart, free input, a model with no output, or no input mapped', () => {
    expect(estimate('anthropic', { input: 'in' }).notMapped).toEqual([]);
    expect(estimate('anthropic', { input: 'in' }, { input: '3', output: '15', cache_read: '0.3' }).notMapped.map((x) => x.quantity)).toEqual(['cache_read']);
    expect(estimate('openai', { input: 'in' }, { input: '0', output: '10' }).notMapped).toEqual([]);
    expect(estimate('openai', { input: 'in' }, { input: '0.02' }).notMapped).toEqual([]);
    expect(estimate('openai', {}, { input: '0', output: '10' }).notMapped).toEqual([]);
    expect(estimate('openai', { input: 'in' }, undefined, { conventions: { openai: { cacheReadInsideInput: false, reasoningInsideOutput: true } } }).notMapped).toEqual([]);
  });
});
