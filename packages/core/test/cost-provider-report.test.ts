/**
 * A provider's own usage and cost report, read from a saved response. The shapes are written from each provider's API
 * reference as read on 2026-12-14 (field names and nesting from the reference; the values here are made up). None is
 * checked against a live account.
 */
import { describe, expect, it } from 'vitest';
import { ConfigError, COST_PROVIDER_IDS, COST_PROVIDERS, parseProviderReport, PROVIDER_IDS } from '../src/index.js';

const openaiUsageRow = (over: Record<string, unknown> = {}) => ({
  object: 'organization.usage.completions.result', input_tokens: 1000, input_cached_tokens: 400, input_cache_write_tokens: 100, input_cache_write_30m_tokens: 75, input_cache_write_12h_tokens: 25,
  input_uncached_tokens: 500, output_tokens: 500, input_audio_tokens: 50, output_audio_tokens: 50, num_model_requests: 5,
  project_id: null, user_id: null, api_key_id: null, model: 'gpt-x', batch: null, service_tier: null, ...over,
});
const openaiPage = (results: unknown[], over: Record<string, unknown> = {}) => ({ object: 'page', data: [{ object: 'bucket', start_time: 1793491200, end_time: 1793577600, results }], has_more: false, next_page: null, ...over });
const text = (v: unknown) => JSON.stringify(v);

describe('the model providers are a list of their own', () => {
  it('none is a billing provider, and each says where its facts come from', () => {
    for (const id of COST_PROVIDER_IDS) {
      expect((PROVIDER_IDS as readonly string[]).includes(id), id).toBe(false);
      expect(COST_PROVIDERS[id]).toMatchObject({ basis: 'docs', read: '2026-12-14' });
    }
    // Anthropic documents when a month stops changing; OpenAI documents no such time, and none is invented for it.
    expect(COST_PROVIDERS.anthropic.settlesDaysAfterMonthEnd).toBe(7);
    expect(COST_PROVIDERS.openai.settlesDaysAfterMonthEnd).toBeNull();
  });
});

describe('OpenAI: /v1/organization/usage/completions', () => {
  it('reads the report\'s own classes: input_tokens holds the cached and cache-write tokens, and they are taken out once', () => {
    const f = parseProviderReport(text(openaiPage([openaiUsageRow()])), 'usage.json', 'usage');
    expect(f).toMatchObject({ kind: 'usage', provider: 'openai', format: 'openai', pages: 1, moreFollow: false, notKept: [], cost: [] });
    expect(f.usage).toHaveLength(1);
    expect(f.usage[0]).toMatchObject({
      provider: 'openai', start: '2026-11-01T00:00:00Z', end: '2026-11-02T00:00:00Z', model: 'gpt-x', scope: {},
      quantities: { input: '500', cache_read: '400', cache_write: '100', output: '500' }, requests: '5', ref: 'usage.json: page 1, bucket 1, row 1',
    });
    // 500 + 400 + 100 is the 1,000 the report calls input_tokens: nothing is counted twice.
  });

  it('carries the counts by kind (audio, image) beside the classes, and adds them to none', () => {
    const f = parseProviderReport(text(openaiPage([openaiUsageRow({ input_audio_tokens: 999, input_cached_audio_tokens: 0, output_audio_tokens: 888, input_image_tokens: 7 })])), 'u.json', 'usage');
    expect(f.usage[0]!.byKind).toEqual({ input_audio_tokens: '999', input_image_tokens: '7', output_audio_tokens: '888' });
    const plain = parseProviderReport(text(openaiPage([openaiUsageRow({ input_audio_tokens: 0, output_audio_tokens: 0 })])), 'u.json', 'usage');
    expect(plain.usage[0]!.byKind).toBeUndefined();
    expect(f.usage[0]!.quantities).toEqual(plain.usage[0]!.quantities);
    // The same row with other counts by kind is not the same row read twice.
    expect(f.usage[0]!.key).toBe(plain.usage[0]!.key);
    expect(f.usage[0]!.print).not.toBe(plain.usage[0]!.print);
    expect(() => parseProviderReport(text(openaiPage([openaiUsageRow({ output_audio_tokens: 1.5 })])), 'u.json', 'usage')).toThrow(/output_audio_tokens is 1.5, not a whole count/);
  });

  it('works the uncached count out when an older response has none, and refuses one that cannot be', () => {
    const older = parseProviderReport(text(openaiPage([openaiUsageRow({ input_uncached_tokens: undefined, input_cache_write_tokens: undefined })])), 'u.json', 'usage');
    expect(older.usage[0]!.quantities).toEqual({ input: '600', cache_read: '400', output: '500' });
    expect(() => parseProviderReport(text(openaiPage([openaiUsageRow({ input_uncached_tokens: undefined, input_tokens: 300 })])), 'u.json', 'usage'))
      .toThrow(/u.json: page 1, bucket 1, row 1: input_tokens is 300, less than its cached \(400\) and cache-write \(100\) tokens together/);
  });

  it('keeps where usage ran, and never who ran it', () => {
    const f = parseProviderReport(text(openaiPage([openaiUsageRow({ project_id: 'proj_1', service_tier: 'flex', batch: true, user_id: 'user_9', api_key_id: 'key_3' })])), 'u.json', 'usage');
    expect(f.usage[0]!.scope).toEqual({ project: 'proj_1', service_tier: 'flex', batch: 'true' });
    expect(f.notKept).toEqual(['api_key_id', 'user_id']);
    expect(JSON.stringify(f.usage)).not.toMatch(/user_9|key_3/);
    // Two rows that differ only in a dimension that is not carried are still two rows.
    const two = parseProviderReport(text(openaiPage([openaiUsageRow({ user_id: 'a' }), openaiUsageRow({ user_id: 'b' })])), 'u.json', 'usage');
    expect(two.usage[0]!.key).not.toBe(two.usage[1]!.key);
    expect(two.usage[0]!.print).toBe(two.usage[1]!.print);
  });

  it('reads one page, an array of pages or a page a line, and says when more pages follow', () => {
    const p1 = openaiPage([openaiUsageRow()], { has_more: true, next_page: 'page_2' });
    const p2 = openaiPage([openaiUsageRow({ model: 'gpt-y' })]);
    for (const body of [text([p1, p2]), `${text(p1)}\n${text(p2)}\n`, `﻿${text(p1)}\r\n\r\n${text(p2)}`]) {
      const f = parseProviderReport(body, 'u.jsonl', 'usage');
      expect(f).toMatchObject({ pages: 2, moreFollow: false });
      expect(f.usage.map((r) => [r.model, r.ref])).toEqual([['gpt-x', 'u.jsonl: page 1, bucket 1, row 1'], ['gpt-y', 'u.jsonl: page 2, bucket 1, row 1']]);
    }
    expect(parseProviderReport(text(p1), 'u.json', 'usage').moreFollow).toBe(true);
    // A bucket with no usage has no rows, and is not an error.
    expect(parseProviderReport(text(openaiPage([])), 'u.json', 'usage').usage).toEqual([]);
  });

  it('refuses what it cannot read, naming the row', () => {
    for (const [body, message] of [
      ['', /u.json is empty/],
      ['{"object":"page","data":[', /u.json: line 1 is not JSON/],
      [text([1]), /page 1 is not an object/],
      [text({ hello: 1 }), /is not a usage or cost report Kirbege reads/],
      [text({ error: { message: 'Invalid admin key', type: 'invalid_request_error' } }), /holds the provider's error response, not a report: Invalid admin key/],
      [text(openaiPage([openaiUsageRow({ output_tokens: 1.5 })])), /row 1: output_tokens is 1.5, not a whole count/],
      [text(openaiPage([openaiUsageRow({ input_cached_tokens: -1 })])), /input_cached_tokens is -1, not a whole count/],
      [text(openaiPage([openaiUsageRow({ output_tokens: '7' })])), /output_tokens is "7", not a whole count/],
      [text(openaiPage([openaiUsageRow({ model: 7 })])), /model is 7, not a name/],
      [text(openaiPage([openaiUsageRow({ object: 'organization.usage.embeddings.result' })])), /this is "organization.usage.embeddings.result". As usage, Kirbege reads the response of \/v1\/organization\/usage\/completions/],
      [text(openaiPage([{ object: 'organization.costs.result', amount: { value: 1, currency: 'usd' } }])), /pass this file as the provider's cost/],
      [text({ object: 'page', data: [{ object: 'bucket', start_time: 'yesterday', end_time: 5, results: [] }], has_more: false }), /bucket 1: start_time is "yesterday", not a time/],
      [text({ object: 'page', data: [{ object: 'bucket', start_time: 10, end_time: 10, results: [openaiUsageRow()] }], has_more: false }), /the bucket ends .* at or before it starts/],
      [text({ object: 'page', data: [{ start_time: 1, end_time: 2 }], has_more: false }), /bucket 1: not a bucket with results/],
      [text([openaiPage([]), { data: [{ starting_at: '2026-11-01T00:00:00Z', ending_at: '2026-11-02T00:00:00Z', results: [] }], has_more: false }]), /holds pages of different reports/],
    ] as [string, RegExp][]) {
      expect(() => parseProviderReport(body, 'u.json', 'usage'), String(message)).toThrow(ConfigError);
      expect(() => parseProviderReport(body, 'u.json', 'usage'), String(message)).toThrow(message);
    }
  });
});

describe('OpenAI: /v1/organization/costs', () => {
  const row = (over: Record<string, unknown> = {}) => ({ object: 'organization.costs.result', amount: { value: 0.06, currency: 'usd' }, line_item: 'gpt-x, input_tokens', project_id: null, model: 'gpt-x', token_type: 'input', quantity: 10000, quantity_unit: 'tokens', ...over });

  it('reads the amount as the number it was written as, in major units', () => {
    const f = parseProviderReport(text(openaiPage([row(), row({ amount: { value: 1e-7, currency: 'USD' }, token_type: 'input_cached', quantity: 2.5, quantity_unit: '1000_tokens', line_item: 'gpt-x, cached' }),
      row({ amount: { value: -3.25, currency: 'usd' }, line_item: null, model: null, token_type: null, quantity: null, quantity_unit: null })])), 'c.json', 'cost');
    expect(f.cost.map((c) => [c.amount, c.currency, c.kind, c.model, c.tokenClass, c.quantity, c.quantityUnit])).toEqual([
      ['0.06', 'usd', 'gpt-x, input_tokens', 'gpt-x', 'input', '10000', 'tokens'],
      ['0.0000001', 'usd', 'gpt-x, cached', 'gpt-x', 'cache_read', '2500', 'tokens'],
      // A negative row is kept as it is: OpenAI says one alone does not establish a credit on the invoice.
      ['-3.25', 'usd', null, null, undefined, undefined, undefined],
    ]);
    expect(f.usage).toEqual([]);
  });

  it('refuses a row with no readable amount, and a usage file given as cost', () => {
    expect(() => parseProviderReport(text(openaiPage([row({ amount: { value: '0.06', currency: 'usd' } })])), 'c.json', 'cost')).toThrow(/amount.value is "0.06", not a number/);
    expect(() => parseProviderReport(text(openaiPage([row({ amount: { value: 1, currency: 'dollars' } })])), 'c.json', 'cost')).toThrow(/amount.currency is "dollars", not a currency code/);
    expect(() => parseProviderReport(text(openaiPage([row({ amount: undefined })])), 'c.json', 'cost')).toThrow(/row 1: no amount/);
    expect(() => parseProviderReport(text(openaiPage([openaiUsageRow()])), 'c.json', 'cost')).toThrow(/As cost, Kirbege reads the response of \/v1\/organization\/costs: pass this file as the provider's usage/);
  });
});

describe('Anthropic: /v1/organizations/analytics/usage and /analytics/cost', () => {
  const group = (over: Record<string, unknown> = {}) => ({ product: null, model: 'claude-x', context_window: null, inference_geo: null, speed: null, workspace_id: null, service_tier: null, session_id: null, actor: null, actor_type: null, api_key_id: null, tags: null, ...over });
  const usage = (over: Record<string, unknown> = {}) => ({ uncached_input_tokens: 1284500, cache_creation: { ephemeral_1h_input_tokens: 700, ephemeral_5m_input_tokens: 215300 }, cache_read_input_tokens: 3200000, output_tokens: 891000, total_tokens: 5591500, server_tool_use: { web_search_requests: 12 }, requests: 4210, ...over });
  const page = (rows: unknown[], over: Record<string, unknown> = {}) => ({ data: rows, has_more: false, next_page: null, data_refreshed_at: '2026-12-02T06:00:00Z', ...over });
  const at = { starting_at: '2026-11-09T00:00:00Z', ending_at: '2026-11-10T00:00:00Z' };

  it('reads the four classes as the report has them, with both cache-write lifetimes as one class', () => {
    const f = parseProviderReport(text(page([{ ...at, group: group(), usage: usage() }])), 'a.json', 'usage');
    expect(f).toMatchObject({ provider: 'anthropic', format: 'anthropic_analytics', refreshedAt: '2026-12-02T06:00:00Z', moreFollow: false });
    expect(f.usage[0]).toMatchObject({
      start: '2026-11-09T00:00:00Z', end: '2026-11-10T00:00:00Z', model: 'claude-x',
      quantities: { input: '1284500', cache_read: '3200000', cache_write: '216000', output: '891000', web_search_requests: '12' }, requests: '4210', ref: 'a.json: page 1, row 1',
    });
  });

  it('keeps workspace, tier and product; an actor, a key or a session is noted and not carried', () => {
    const f = parseProviderReport(text(page([{ ...at, group: group({ model: null, workspace_id: 'wrk_1', service_tier: 'priority', product: 'claude_code', context_window: '0-200k',
      actor: { type: 'user_actor', user_id: 'u_1', email_address: 'person@example.com', name: 'A Person', deleted: false }, actor_type: 'user_actor', api_key_id: 'apikey_7', session_id: 's_1', tags: { claude_project: { cost_code: 'CC1' } } }), usage: usage({ requests: null }) }])), 'a.json', 'usage');
    expect(f.usage[0]).toMatchObject({ model: null, scope: { project: 'wrk_1', service_tier: 'priority', product: 'claude_code', context_window: '0-200k' } });
    expect(f.usage[0]!.requests).toBeUndefined();
    expect(f.notKept).toEqual(['actor', 'actor_type', 'api_key_id', 'session_id', 'tags']);
    expect(JSON.stringify(f)).not.toMatch(/person@example.com|A Person|u_1|apikey_7/);
  });

  it('reads cost from cents, as a decimal string, to the last digit', () => {
    const cost = (amount: string, list: string | null, g: Record<string, unknown> = {}) => ({ ...at, group: group({ cost_type: 'tokens', token_type: null, ...g }), cost: { currency: 'USD', amount, list_amount: list, requests: null } });
    const f = parseProviderReport(text(page([cost('41280.000000', '51600.000000'), cost('0.000001', null, { token_type: 'cache_creation.ephemeral_1h_input_tokens' }), cost('12.5', '12.5', { model: null, cost_type: 'web_search' })])), 'a.json', 'cost');
    expect(f.cost.map((c) => [c.amount, c.listAmount, c.currency, c.kind, c.model, c.tokenClass])).toEqual([
      ['412.8', '516', 'usd', 'tokens', 'claude-x', undefined],     // "41280.000000" cents is 412.80 dollars
      ['0.00000001', undefined, 'usd', 'tokens', 'claude-x', 'cache_write'],
      ['0.125', '0.125', 'usd', 'web_search', null, undefined],
    ]);
    // Rows of one bucket that differ in cost type are different rows.
    expect(new Set(f.cost.map((c) => c.key)).size).toBe(3);
  });

  it('takes the earliest watermark of several pages, and reads a page with no rows', () => {
    const f = parseProviderReport(text([page([{ ...at, group: group(), usage: usage() }], { data_refreshed_at: '2026-12-02T10:00:00Z', has_more: true }), page([], { data_refreshed_at: '2026-12-02T06:00:00Z' })]), 'a.json', 'usage');
    expect(f).toMatchObject({ refreshedAt: '2026-12-02T06:00:00Z', pages: 2, moreFollow: false });
    expect(parseProviderReport(text(page([], { data_refreshed_at: null })), 'a.json', 'usage')).toMatchObject({ provider: 'anthropic', usage: [] });
  });

  it('refuses a file of the other kind, and a value that is not what the reference says', () => {
    const cost = { ...at, group: group(), cost: { currency: 'USD', amount: '1.0', list_amount: '1.0', requests: null } };
    expect(() => parseProviderReport(text(page([cost])), 'a.json', 'usage')).toThrow(/a.json: page 1, row 1: no usage object. This looks like a cost report: pass this file as the provider's cost/);
    expect(() => parseProviderReport(text(page([{ ...at, group: group(), usage: usage() }])), 'a.json', 'cost')).toThrow(/no cost object. This looks like a usage report: pass this file as the provider's usage/);
    expect(() => parseProviderReport(text(page([{ ...cost, cost: { ...cost.cost, amount: 12.5 } }])), 'a.json', 'cost')).toThrow(/amount is 12.5, not a decimal string/);
    expect(() => parseProviderReport(text(page([{ ...cost, cost: { ...cost.cost, currency: null } }])), 'a.json', 'cost')).toThrow(/currency is null, not a currency code/);
    expect(() => parseProviderReport(text(page([{ ...at, starting_at: '2026-11-09', group: group(), usage: usage() }])), 'a.json', 'usage')).toThrow(/starting_at is "2026-11-09", not a time/);
    expect(() => parseProviderReport(text(page([{ ...at, group: group(), usage: usage({ output_tokens: 1e20 }) }])), 'a.json', 'usage')).toThrow(/output_tokens is 100000000000000000000, not a whole count/);
  });
});

describe('Anthropic: /v1/organizations/usage_report/messages and /cost_report (legacy)', () => {
  const bucket = (results: unknown[]) => ({ starting_at: '2026-11-09T00:00:00Z', ending_at: '2026-11-10T00:00:00Z', results });
  const page = (results: unknown[], over: Record<string, unknown> = {}) => ({ data: [bucket(results)], has_more: false, next_page: null, ...over });

  it('reads buckets of results, with the same classes', () => {
    const f = parseProviderReport(text(page([
      { uncached_input_tokens: 1500, cache_creation: { ephemeral_1h_input_tokens: 1000, ephemeral_5m_input_tokens: 500 }, cache_read_input_tokens: 200, output_tokens: 500, server_tool_use: { web_search_requests: 0 },
        api_key_id: 'apikey_1', workspace_id: 'wrk_1', model: 'claude-x', service_tier: 'standard', context_window: '0-200k', inference_geo: 'us', speed: 'fast', account_id: null, service_account_id: null },
    ])), 'l.json', 'usage');
    expect(f).toMatchObject({ provider: 'anthropic', format: 'anthropic_legacy', notKept: ['api_key_id'] });
    expect(f.refreshedAt).toBeUndefined();
    expect(f.usage[0]).toMatchObject({
      model: 'claude-x', quantities: { input: '1500', cache_read: '200', cache_write: '1500', output: '500' },
      scope: { project: 'wrk_1', service_tier: 'standard', context_window: '0-200k', inference_geo: 'us', speed: 'fast' }, ref: 'l.json: page 1, bucket 1, row 1',
    });
  });

  it('reads cost in cents: "123.45" in USD is 1.2345 dollars', () => {
    const f = parseProviderReport(text(page([
      { currency: 'USD', amount: '123.45', workspace_id: null, description: 'Claude X Usage - Input Tokens', cost_type: 'tokens', context_window: '0-200k', model: 'claude-x', service_tier: 'standard', token_type: 'uncached_input_tokens', inference_geo: null, speed: null },
      { currency: 'USD', amount: '7', workspace_id: null, description: 'Code Execution Usage', cost_type: 'code_execution', context_window: null, model: null, service_tier: null, token_type: null },
    ])), 'l.json', 'cost');
    expect(f.cost.map((c) => [c.amount, c.kind, c.model, c.tokenClass, c.description])).toEqual([
      ['1.2345', 'tokens', 'claude-x', 'input', 'Claude X Usage - Input Tokens'],
      ['0.07', 'code_execution', null, undefined, 'Code Execution Usage'],
    ]);
  });

  it('an empty bucket has no rows, a page with more to come says so, and a file of the other kind is refused', () => {
    expect(parseProviderReport(text(page([], { has_more: true, next_page: 'page_x' })), 'l.json', 'usage')).toMatchObject({ format: 'anthropic_legacy', usage: [], moreFollow: true });
    expect(() => parseProviderReport(text(page([{ currency: 'USD', amount: '1', model: null }])), 'l.json', 'usage')).toThrow(/row 1: no uncached_input_tokens: not a usage row. This looks like a cost report/);
    expect(() => parseProviderReport(text(page([{ uncached_input_tokens: 1, output_tokens: 1, model: 'm' }])), 'l.json', 'cost')).toThrow(/row 1: no amount: not a cost row. This looks like a usage report/);
    expect(() => parseProviderReport(text(page(['x'])), 'l.json', 'usage')).toThrow(/row 1: not an object/);
  });
});
