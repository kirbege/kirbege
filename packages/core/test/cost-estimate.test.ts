/**
 * Estimated cost. The first block is worked by hand; the last checks properties over generated months, in the style
 * of invariants.test.ts (a seeded generator: a failure prints its seed).
 */
import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { ConfigError, costWarnings, estimateCosts, MAX_QUANTITY_DECIMALS, MAX_QUANTITY_DIGITS, parsePriceBook, type AiUsageRecord, type CostEstimate } from '../src/index.js';

const period = { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' };
const BOOK = parsePriceBook({
  version: 1, currency: 'usd',
  prices: [
    { provider: 'anthropic', model: 'claude-sonnet-4-5', from: '2026-01-01', source: 'worked example', rates: { input: '3', cache_read: '0.30', cache_write: '3.75', output: '15' } },
    { provider: 'openai', model: 'gpt-4o-mini', from: '2026-01-01', rates: { input: '0.15', output: '0.60' } },
  ],
}, 'prices.yml');
const [SONNET, MINI] = BOOK.entries.map((e) => e.id) as [string, string];

let n = 0;
const rec = (r: Partial<AiUsageRecord> & Pick<AiUsageRecord, 'quantities'>): AiUsageRecord => ({
  timestamp: '2026-11-10T12:00:00Z', provider: 'anthropic', model: 'claude-sonnet-4-5', ref: `test: row ${++n}`, ...r,
});
const D = Decimal.clone({ precision: 200 });
const sum = (xs: string[]) => xs.reduce((s, x) => s.plus(x), new D(0)).toFixed();

// AI financial review, 2026-12-16: 400,000 cached tokens in a column nobody mapped. 0.0063 USD was reported, as complete,
// where the request cost 0.1263.
describe('a quantity the price charges for and the mapping does not read', () => {
  const quantities = { input: '600', output: '300' };
  const run = (mapped: string[] | undefined, over: Partial<AiUsageRecord> = {}) => estimateCosts({ period, records: [rec({ quantities, ...over })], book: BOOK, ...(mapped ? { mapped } : {}) });

  it('makes the total incomplete, and is named with its model', () => {
    const e = run(['input', 'output']);
    expect(e.total.cost).toBe('0.0063');
    expect(e.complete).toBe(false);
    expect(e.notMapped).toEqual([{ provider: 'anthropic', model: 'claude-sonnet-4-5', quantity: 'cache_read', records: 1 }, { provider: 'anthropic', model: 'claude-sonnet-4-5', quantity: 'cache_write', records: 1 }]);
    expect(e.byModel[0]!.notMapped).toEqual(['cache_read', 'cache_write']);
    const [warning, ...rest] = costWarnings(e, 'prices.yml');
    expect(warning).toBe('Nothing is counted for cache_read, which prices.yml charges for on anthropic claude-sonnet-4-5: the mapping does not say where the export holds it, so the total is not the whole cost. Map it under costs.tokens.cacheRead, or write \'"0"\' there if this usage never has any.');
    expect(rest.join()).toContain('costs.tokens.cacheWrite');
    // Only the input mapped: the output is as unknown.
    expect(run(['input', 'cache_read', 'cache_write']).notMapped.map((x) => x.quantity)).toEqual(['output']);
  });

  it('a class mapped, or with no rate, or a rate of 0, is not one', () => {
    expect(run(['input', 'cache_read', 'cache_write', 'output'])).toMatchObject({ complete: true, notMapped: [] });
    expect(run(['input', 'output'], { provider: 'openai', model: 'gpt-4o-mini' })).toMatchObject({ complete: true, notMapped: [] });
    const free = parsePriceBook({ version: 1, currency: 'usd', prices: [{ provider: 'anthropic', model: 'claude-sonnet-4-5', rates: { input: '3', cache_read: '0', output: '15' } }] }, 'prices.yml');
    expect(estimateCosts({ period, records: [rec({ quantities })], book: free, mapped: ['input', 'output'] }).complete).toBe(true);
    // Not told what was read for: nothing is said.
    expect(run(undefined)).toMatchObject({ complete: true, notMapped: [] });
  });

  it('a mapped cached count that a row leaves empty is read as none, and counted', () => {
    const all = ['input', 'cache_read', 'cache_write', 'output'];
    expect(run(all, { notReported: ['cache_read'] })).toMatchObject({ complete: true, ingestion: { emptyCacheCounts: 1, missingCounts: { records: 0 } } });
    expect(run(all, { provider: 'openai', model: 'gpt-4o-mini', notReported: ['cache_read'] }).ingestion.emptyCacheCounts).toBe(0); // no rate for it
  });
});

describe('estimated cost: a month worked by hand', () => {
  const records = [
    rec({ id: 'r1', customer: 'acme', quantities: { input: '1000000', output: '200000' } }),                                       // 3.00 + 3.00
    rec({ id: 'r2', customer: 'acme', provider: 'openai', model: 'gpt-4o-mini', quantities: { input: '2000000', output: '500000' } }), // 0.30 + 0.30
    rec({ id: 'r3', customer: 'bolt', quantities: { input: '1' } }),                                                               // 0.000003
    rec({ id: 'r4', quantities: { cache_read: '10' } }),                                                                           // 0.000003, no customer
  ];
  const e = estimateCosts({ period, records, book: BOOK });

  it('is an estimate, in the book\'s currency, for the period given', () => {
    expect(e.basis).toBe('estimated');
    expect(e.currency).toBe('usd');
    expect(e.minorUnitDigits).toBe(2);
    expect(e.period).toEqual(period);
    expect(e.groupBy).toEqual(['customer', 'provider', 'model']);
    expect(e.complete).toBe(true);
    expect(e.unpriced).toEqual([]);
  });

  it('totals exactly, with one rounded figure beside it', () => {
    expect(e.total).toEqual({ cost: '6.600006', roundedMinor: 660, records: 4, quantities: { cache_read: '10', input: '3000001', output: '700000' } });
  });

  it('groups by customer, provider and model, largest first, with what was priced and by which price', () => {
    expect(e.groups).toEqual([
      { key: { customer: 'acme', provider: 'anthropic', model: 'claude-sonnet-4-5' }, records: 1, cost: '6', roundedMinor: 600,
        byQuantity: { input: { quantity: '1000000', cost: '3' }, output: { quantity: '200000', cost: '3' } }, priceVersions: [SONNET] },
      { key: { customer: 'acme', provider: 'openai', model: 'gpt-4o-mini' }, records: 1, cost: '0.6', roundedMinor: 60,
        byQuantity: { input: { quantity: '2000000', cost: '0.3' }, output: { quantity: '500000', cost: '0.3' } }, priceVersions: [MINI] },
      // Equal cost: ordered by key. A record with no customer has the key null.
      { key: { customer: 'bolt', provider: 'anthropic', model: 'claude-sonnet-4-5' }, records: 1, cost: '0.000003', roundedMinor: 0,
        byQuantity: { input: { quantity: '1', cost: '0.000003' } }, priceVersions: [SONNET] },
      { key: { customer: null, provider: 'anthropic', model: 'claude-sonnet-4-5' }, records: 1, cost: '0.000003', roundedMinor: 0,
        byQuantity: { cache_read: { quantity: '10', cost: '0.000003' } }, priceVersions: [SONNET] },
    ]);
  });

  it('totals the usage that names no customer', () => {
    expect(e.unattributed).toEqual({ cost: '0.000003', roundedMinor: 0, records: 1 });
  });

  it('says which price versions priced what, with their terms', () => {
    expect(e.priceVersions.find((v) => v.id === SONNET)).toEqual({
      id: SONNET, provider: 'anthropic', model: 'claude-sonnet-4-5', from: '2026-01-01T00:00:00Z', per: '1000000',
      rates: { input: '3', cache_read: '0.3', cache_write: '3.75', output: '15' }, source: 'worked example',
      records: 3, quantities: { cache_read: '10', input: '1000001', output: '200000' }, cost: '6.000006',
    });
    expect(sum(e.priceVersions.map((v) => v.cost))).toBe(e.total.cost);
  });

  it('counts what it read', () => {
    expect(e.ingestion).toEqual({ read: 4, before: 0, after: 0, counted: 4, duplicates: 0, conflicts: { count: 0, examples: [] }, withoutId: 0, missingCounts: { records: 0, examples: [] }, emptyCacheCounts: 0 });
  });

  it('groups by any attribution key, and by none', () => {
    const tagged = records.map((r, i) => ({ ...r, feature: i % 2 ? 'search' : 'chat', environment: 'prod', ...(i === 0 ? { project: 'p1' } : {}) }));
    const byFeature = estimateCosts({ period, records: tagged, book: BOOK, groupBy: ['feature'] });
    expect(byFeature.groups.map((g) => [g.key, g.cost, g.records])).toEqual([[{ feature: 'chat' }, '6.000003', 2], [{ feature: 'search' }, '0.600003', 2]]);
    expect(estimateCosts({ period, records: tagged, book: BOOK, groupBy: ['project', 'environment'] }).groups.map((g) => [g.key, g.cost])).toEqual([
      [{ project: 'p1', environment: 'prod' }, '6'], [{ project: null, environment: 'prod' }, '0.600006'],
    ]);
    const whole = estimateCosts({ period, records: tagged, book: BOOK, groupBy: [] });
    expect(whole.groups).toHaveLength(1);
    expect(whole.groups[0]!.key).toEqual({});
    expect(whole.groups[0]!.cost).toBe(e.total.cost);
    expect(() => estimateCosts({ period, records, book: BOOK, groupBy: ['region' as never] })).toThrow(/Cannot group cost by "region"/);
    expect(() => estimateCosts({ period, records, book: BOOK, groupBy: ['model', 'model'] })).toThrow(/same key twice/);
  });
});

describe('estimated cost: prices over time', () => {
  const book = parsePriceBook({
    version: 1, currency: 'usd',
    prices: [
      { provider: 'anthropic', model: 'claude-sonnet-4-5', from: '2026-01-01', rates: { input: '3' } },
      { provider: 'anthropic', model: 'claude-sonnet-4-5', from: '2026-11-15', rates: { input: '6' } },
    ],
  });
  const [oldId, newId] = book.entries.map((x) => x.id) as [string, string];

  it('prices each event with the price in force at its time, to the millisecond', () => {
    const e = estimateCosts({ period, book, groupBy: [], records: [
      rec({ timestamp: '2026-11-14T23:59:59.999Z', quantities: { input: '1000000' } }),   // 3
      rec({ timestamp: '2026-11-15T00:00:00Z', quantities: { input: '1000000' } }),       // 6
      rec({ timestamp: '2026-11-15T01:00:00+01:00', quantities: { input: '1000000' } }),  // the same instant, written in another zone: 6
    ] });
    expect(e.total.cost).toBe('15');
    expect(e.priceVersions.map((v) => [v.id, v.cost, v.records])).toEqual([[oldId, '3', 1], [newId, '12', 2]]); // oldest first
    expect(e.groups[0]!.priceVersions).toEqual([oldId, newId].sort());
  });

  it('a book whose first price starts inside the period leaves the earlier usage unpriced, and says so', () => {
    const late = parsePriceBook({ version: 1, currency: 'usd', prices: [{ provider: 'anthropic', model: 'claude-sonnet-4-5', from: '2026-11-15', rates: { input: '6' } }] });
    const e = estimateCosts({ period, book: late, records: [
      rec({ timestamp: '2026-11-03T00:00:00Z', quantities: { input: '500' } }),
      rec({ timestamp: '2026-11-09T00:00:00Z', quantities: { input: '700' } }),
      rec({ timestamp: '2026-11-20T00:00:00Z', quantities: { input: '1000000' } }),
    ] });
    expect(e.complete).toBe(false);
    expect(e.total.cost).toBe('6');
    expect(e.unpriced).toEqual([{ provider: 'anthropic', model: 'claude-sonnet-4-5', quantity: 'input', reason: 'not_in_force', units: '1200', records: 2, first: '2026-11-03T00:00:00Z', last: '2026-11-09T00:00:00Z' }]);
  });
});

describe('estimated cost: what is not priced is listed, never costed', () => {
  it('a model with no price, a quantity with no rate, and a tie are each reported with the reason', () => {
    const book = parsePriceBook({
      version: 1, currency: 'usd',
      prices: [
        { provider: 'openai', model: 'gpt-4o-mini', rates: { input: '0.15', output: '0.60' } },
        { provider: 'openai', model: 'tied', when: { a: '1' }, rates: { input: '1' } },
        { provider: 'openai', model: 'tied', when: { b: '1' }, rates: { input: '2' } },
      ],
    });
    const e = estimateCosts({ period, book, records: [
      rec({ customer: 'acme', provider: 'openai', model: 'gpt-4o-mini', quantities: { input: '1000000', cache_read: '400', output: '0' } }),
      rec({ customer: 'acme', provider: 'openai', model: 'gpt-new', quantities: { input: '10', output: '5' } }),
      rec({ customer: 'acme', provider: 'openai', model: 'gpt-new', timestamp: '2026-11-20T00:00:00Z', quantities: { input: '1' } }),
      rec({ customer: 'bolt', provider: 'openai', model: 'tied', attributes: { a: '1', b: '1' }, quantities: { input: '7' } }),
    ] });
    expect(e.complete).toBe(false);
    expect(e.total).toEqual({ cost: '0.15', roundedMinor: 15, records: 4, quantities: { input: '1000000' } });
    expect(e.unpriced).toEqual([
      { provider: 'openai', model: 'gpt-4o-mini', quantity: 'cache_read', reason: 'no_rate', units: '400', records: 1, first: '2026-11-10T12:00:00Z', last: '2026-11-10T12:00:00Z' },
      { provider: 'openai', model: 'gpt-new', quantity: 'input', reason: 'no_price', units: '11', records: 2, first: '2026-11-10T12:00:00Z', last: '2026-11-20T00:00:00Z' },
      { provider: 'openai', model: 'gpt-new', quantity: 'output', reason: 'no_price', units: '5', records: 1, first: '2026-11-10T12:00:00Z', last: '2026-11-10T12:00:00Z' },
      { provider: 'openai', model: 'tied', quantity: 'input', reason: 'ambiguous', between: [book.entries[1]!.id, book.entries[2]!.id].sort(), units: '7', records: 1, first: '2026-11-10T12:00:00Z', last: '2026-11-10T12:00:00Z' },
    ]);
    // A group with nothing priced is still a group: its cost is 0 and it says what it left out.
    expect(e.groups.map((g) => [g.key.model, g.cost, g.records, g.unpriced])).toEqual([
      ['gpt-4o-mini', '0.15', 1, { cache_read: '400' }],
      ['gpt-new', '0', 2, { input: '11', output: '5' }],
      ['tied', '0', 1, { input: '7' }],
    ]);
    expect(e.groups[1]!.byQuantity).toEqual({});
    expect(e.groups[1]!.priceVersions).toEqual([]);
  });

  it('a price of 0 is a price: the usage is priced, at nothing', () => {
    const book = parsePriceBook({ version: 1, currency: 'usd', prices: [{ provider: 'openai', model: 'free', rates: { input: '0' } }] });
    const e = estimateCosts({ period, book, records: [rec({ provider: 'openai', model: 'free', quantities: { input: '5' } })] });
    expect(e.complete).toBe(true);
    expect(e.total).toEqual({ cost: '0', roundedMinor: 0, records: 1, quantities: { input: '5' } });
  });
});

describe('estimated cost: reading twice, and the edges of the period', () => {
  const a = rec({ id: 'x1', customer: 'acme', quantities: { input: '1000000' } });

  it('a record read again under the same ID is counted once', () => {
    const e = estimateCosts({ period, book: BOOK, records: [a, { ...a, ref: 'retry: row 9' }, { ...a, ref: 'retry: row 10' }] });
    expect(e.total.cost).toBe('3');
    expect(e.ingestion).toMatchObject({ read: 3, counted: 1, duplicates: 2, conflicts: { count: 0 } });
    // The same content whatever order its fields were written in.
    const reordered: AiUsageRecord = { ref: 'z', quantities: { input: '1000000' }, customer: 'acme', model: a.model, provider: a.provider, timestamp: a.timestamp, id: 'x1' };
    expect(estimateCosts({ period, book: BOOK, records: [a, reordered] }).ingestion.duplicates).toBe(1);
  });

  it('two different records under one ID: the first is kept and both are named', () => {
    const other = { ...a, quantities: { input: '2000000' }, ref: 'later: row 3' };
    const e = estimateCosts({ period, book: BOOK, records: [a, other, { ...a, customer: 'bolt', ref: 'later: row 4' }] });
    expect(e.total.cost).toBe('3');
    expect(e.ingestion.conflicts).toEqual({ count: 2, examples: [{ id: 'x1', kept: a.ref, dropped: 'later: row 3' }, { id: 'x1', kept: a.ref, dropped: 'later: row 4' }] });
    expect(e.ingestion.duplicates).toBe(0);
    // Only ten examples are kept; all are counted.
    const many = Array.from({ length: 13 }, (_, i) => ({ ...a, quantities: { input: String(i + 2) }, ref: `c${i}` }));
    const m = estimateCosts({ period, book: BOOK, records: [a, ...many] }).ingestion.conflicts;
    expect([m.count, m.examples.length]).toEqual([13, 10]);
  });

  it('remembers every ID of a large export: each repeat and each reuse is still found, with the row that was kept', () => {
    const N = 20_000;
    function* records(): Generator<AiUsageRecord> {
      for (let i = 0; i < N; i++) yield { id: `req-${i}`, timestamp: '2026-11-10T12:00:00Z', provider: 'anthropic', model: 'claude-sonnet-4-5', quantities: { input: '1000000' }, ref: `usage.csv: row ${i + 1}` };
      // Every tenth again, unchanged; every hundredth again with another count. IDs that differ only in a lone surrogate are two IDs.
      for (let i = 0; i < N; i += 10) yield { id: `req-${i}`, timestamp: '2026-11-10T12:00:00Z', provider: 'anthropic', model: 'claude-sonnet-4-5', quantities: { input: i % 100 === 0 ? '5' : '1000000' }, ref: `usage.csv: row ${N + i / 10 + 1}` };
      yield { id: 'x\ud800', timestamp: '2026-11-10T12:00:00Z', provider: 'anthropic', model: 'claude-sonnet-4-5', quantities: { input: '1000000' }, ref: 'a' };
      yield { id: 'x\ud801', timestamp: '2026-11-10T12:00:00Z', provider: 'anthropic', model: 'claude-sonnet-4-5', quantities: { input: '1000000' }, ref: 'b' };
    }
    const e = estimateCosts({ period, book: BOOK, records: records() });
    expect(e.ingestion).toMatchObject({ read: N + N / 10 + 2, counted: N + 2, duplicates: N / 10 - N / 100, conflicts: { count: N / 100 } });
    expect(e.ingestion.conflicts.examples[1]).toEqual({ id: 'req-100', kept: 'usage.csv: row 101', dropped: `usage.csv: row ${N + 11}` });
    expect(e.total.quantities.input).toBe(String((N + 2) * 1_000_000));
  });

  it('records with no ID are all counted, and said to be unprotected when others have one', () => {
    const noId = rec({ customer: 'acme', quantities: { input: '1000000' } });
    const e = estimateCosts({ period, book: BOOK, records: [a, noId, { ...noId }, rec({ id: '', quantities: { input: '1000000' } })] });
    expect(e.total.cost).toBe('12');
    expect(e.ingestion).toMatchObject({ counted: 4, duplicates: 0, withoutId: 3 });
    // When no record has an ID there is nothing to compare with.
    expect(estimateCosts({ period, book: BOOK, records: [noId, noId] }).ingestion.withoutId).toBe(0);
  });

  it('the start is in the period and the end is not; what is outside is counted, by side', () => {
    const e = estimateCosts({ period, book: BOOK, records: [
      rec({ timestamp: '2026-10-31T23:59:59.999Z', quantities: { input: '1000000' } }),
      rec({ timestamp: '2026-11-01T00:00:00Z', quantities: { input: '1000000' } }),
      rec({ timestamp: '2026-11-30T23:59:59.999Z', quantities: { input: '1000000' } }),
      rec({ timestamp: '2026-12-01T00:00:00Z', quantities: { input: '1000000' } }),
      rec({ timestamp: '2027-01-01T00:00:00Z', quantities: { input: '1000000' } }),
    ] });
    expect(e.total.cost).toBe('6');
    expect(e.ingestion).toMatchObject({ read: 5, before: 1, after: 2, counted: 2 });
  });

  it('a period with no usage is an empty estimate, not an error', () => {
    const e = estimateCosts({ period, book: BOOK, records: [] });
    expect(e.total).toEqual({ cost: '0', roundedMinor: 0, records: 0, quantities: {} });
    expect(e.groups).toEqual([]);
    expect(e.complete).toBe(true);
  });

  it('refuses a period, a record or a setting it cannot work with', () => {
    expect(() => estimateCosts({ period: { start: '2026-11-01', end: '2026-12-01T00:00:00Z' }, book: BOOK, records: [] })).toThrow(ConfigError);
    expect(() => estimateCosts({ period: { start: period.end, end: period.start }, book: BOOK, records: [] })).toThrow(/a start and a later end/);
    expect(() => estimateCosts({ period: { start: period.start, end: period.start }, book: BOOK, records: [] })).toThrow(/a start and a later end/);
    expect(() => estimateCosts({ period, book: BOOK, records: [rec({ timestamp: '2026-11-10 12:00:00', quantities: {} })] })).toThrow(/not a time with a time zone/);
    expect(() => estimateCosts({ period, book: BOOK, records: [rec({ quantities: { input: '-1' } })] })).toThrow(/input is "-1", not a count/);
    expect(() => estimateCosts({ period, book: BOOK, records: [rec({ quantities: { input: '1e6' } })] })).toThrow(/not a count/);
    for (const digits of [-1, 7, 1.5]) expect(() => estimateCosts({ period, book: BOOK, records: [], minorUnitDigits: digits })).toThrow(/minorUnitDigits/);
  });
});

describe('estimated cost: exact arithmetic and rounding', () => {
  const book = (rates: Record<string, string>, currency = 'usd', per?: string) => parsePriceBook({ version: 1, currency, prices: [{ provider: 'anthropic', model: 'claude-sonnet-4-5', ...(per ? { per } : {}), rates }] });
  const cost = (quantity: string, rate: string, opts: { currency?: string; per?: string; digits?: number } = {}) =>
    estimateCosts({ period, book: book({ input: rate }, opts.currency, opts.per), records: [rec({ quantities: { input: quantity } })], ...(opts.digits !== undefined ? { minorUnitDigits: opts.digits } : {}) }).total;

  it('one token costs what it costs: nothing is rounded away', () => {
    expect(cost('1', '3')).toMatchObject({ cost: '0.000003', roundedMinor: 0 });
    expect(cost('1', '0.00000000000000000001')).toMatchObject({ cost: '0.00000000000000000000000001' });
    expect(cost('0.000000000001', '0.00000000000000000001').cost).toBe('0.00000000000000000000000000000000000001');
  });

  it('counts past what a float holds stay exact', () => {
    // 2^53 + 1 tokens at 3 per million.
    expect(cost('9007199254740993', '3').cost).toBe('27021597764.222979');
    expect(cost('9007199254740993', '3').roundedMinor).toBe(2702159776422);
    // The longest quantity that is taken (30 digits and 12), and the longest rate (15 and 20): every digit of the
    // product is kept. Each is paired with a small partner so the total stays an amount minor units can hold.
    const q = `${'9'.repeat(MAX_QUANTITY_DIGITS)}.${'9'.repeat(MAX_QUANTITY_DECIMALS)}`;
    const r = `${'9'.repeat(15)}.${'9'.repeat(20)}`;
    expect(cost(q, '0.00000000000000000001', { per: '1' }).cost).toBe(new D(q).times('0.00000000000000000001').toFixed());
    expect(cost(q, '0.00000000000000000001', { per: '1' }).cost).toBe('9999999999.99999999999999999999999999999999');
    expect(cost('0.000000000007', r, { per: '1' }).cost).toBe(new D(r).times('0.000000000007').toFixed());
    expect(cost('0.000000000007', r, { per: '1' }).cost).toBe(`6999.${'9'.repeat(31)}3`); // 35 nines times 7, moved 32 places
  });

  it('refuses a quantity too long to multiply exactly, instead of rounding it', () => {
    expect(() => cost('1'.repeat(MAX_QUANTITY_DIGITS + 1), '3')).toThrow(/at most 30 digits before the decimal point and 12 after/);
    expect(() => cost(`1.${'1'.repeat(MAX_QUANTITY_DECIMALS + 1)}`, '3')).toThrow(/at most 30 digits/);
    // Leading zeros are not digits.
    expect(cost(`000${'1'.repeat(MAX_QUANTITY_DIGITS)}`, '0.00000000000000000001', { per: '1' }).cost).toBe(`${'1'.repeat(10)}.${'1'.repeat(20)}`);
  });

  it('the rounded figure is half up, to the currency\'s minor unit', () => {
    // 5,000 tokens at 1 per million is half a cent exactly.
    expect(cost('5000', '1')).toMatchObject({ cost: '0.005', roundedMinor: 1 });
    expect(cost('4999', '1')).toMatchObject({ cost: '0.004999', roundedMinor: 0 });
    expect(cost('15000', '1')).toMatchObject({ cost: '0.015', roundedMinor: 2 });
    expect(cost('25000', '1')).toMatchObject({ cost: '0.025', roundedMinor: 3 }); // half up, not half even (which gives 2)
    // No decimals (JPY), three (KWD), and a setting of one's own.
    expect(cost('500000', '1', { currency: 'jpy' })).toMatchObject({ cost: '0.5', roundedMinor: 1 });
    expect(cost('499999', '1', { currency: 'jpy' })).toMatchObject({ cost: '0.499999', roundedMinor: 0 });
    expect(cost('1500', '1', { currency: 'kwd' })).toMatchObject({ cost: '0.0015', roundedMinor: 2 });
    expect(cost('1', '3', { digits: 6 })).toMatchObject({ cost: '0.000003', roundedMinor: 3 });
  });

  it('rounded parts need not add up to the rounded total; the exact parts always do', () => {
    // Three customers at 0.004 each: every part rounds to 0, the total (0.012) to 1.
    const e = estimateCosts({ period, book: book({ input: '1' }), groupBy: ['customer'], records: ['a', 'b', 'c'].map((customer) => rec({ customer, quantities: { input: '4000' } })) });
    expect(e.groups.map((g) => g.roundedMinor)).toEqual([0, 0, 0]);
    expect(e.total.roundedMinor).toBe(1);
    expect(sum(e.groups.map((g) => g.cost))).toBe('0.012');
    expect(e.total.cost).toBe('0.012');
  });

  it('a rate may be for another unit than a million', () => {
    expect(cost('1500', '0.002', { per: '1000' }).cost).toBe('0.003');
    expect(cost('3', '0.04', { per: '1' }).cost).toBe('0.12');
  });

  it('refuses a total past what minor units can hold exactly, instead of rounding it', () => {
    expect(() => cost('9'.repeat(30), '999999999999999', { per: '1' })).toThrow(/outside the range that can be held exactly/);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Properties over generated months
// ---------------------------------------------------------------------------------------------------------

/** mulberry32: small, fast, deterministic. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const GEN_BOOK = parsePriceBook({
  version: 1, currency: 'usd',
  prices: [
    { provider: 'anthropic', model: 'sonnet', from: '2026-01-01', rates: { input: '3', cache_read: '0.30', cache_write: '3.75', output: '15' } },
    { provider: 'anthropic', model: 'sonnet', from: '2026-11-12T06:30:00Z', rates: { input: '3.30', cache_read: '0.33', cache_write: '4.125', output: '16.50' } },
    { provider: 'anthropic', model: 'sonnet', when: { tier: 'batch' }, rates: { input: '1.50', output: '7.50' } },
    { provider: 'openai', model: 'mini', rates: { input: '0.15', cache_read: '0.075', output: '0.60' } },
    { provider: 'openai', model: 'o*', rates: { input: '1.1', output: '4.4' } },
  ],
});
const MODELS: [string, string][] = [['anthropic', 'sonnet'], ['openai', 'mini'], ['openai', 'o3'], ['openai', 'unlisted']];
const KINDS = ['input', 'cache_read', 'cache_write', 'output'];

function month(seed: number): AiUsageRecord[] {
  const r = rng(seed);
  const start = Date.parse(period.start);
  const span = Date.parse(period.end) - start;
  const customers = [undefined, 'acme', 'bolt', 'cove'];
  return Array.from({ length: 1 + Math.floor(r() * 60) }, (_, i): AiUsageRecord => {
    const [provider, model] = MODELS[Math.floor(r() * MODELS.length)]!;
    const customer = customers[Math.floor(r() * customers.length)];
    const quantities: Record<string, string> = {};
    for (const k of KINDS) if (r() < 0.6) quantities[k] = r() < 0.1 ? '0' : String(Math.floor(r() * 2_000_000));
    return {
      id: `s${seed}-${i}`, timestamp: new Date(start + Math.floor(r() * span)).toISOString(), provider: provider!, model: model!,
      ...(customer ? { customer } : {}), ...(r() < 0.2 ? { attributes: { tier: 'batch' } } : {}), feature: r() < 0.5 ? 'chat' : 'search',
      quantities, ref: `gen ${seed}: row ${i + 1}`,
    };
  });
}

function shuffled<T>(xs: T[], seed: number): T[] {
  const r = rng(seed);
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
}

const run = (records: AiUsageRecord[], extra: Partial<Parameters<typeof estimateCosts>[0]> = {}): CostEstimate => estimateCosts({ period, book: GEN_BOOK, records, ...extra });
const SEEDS = Array.from({ length: 120 }, (_, i) => i + 1);

describe('estimated cost: properties over 120 generated months', () => {
  it('the parts add up to the total exactly, however the cost is grouped', () => {
    for (const seed of SEEDS) {
      const records = month(seed);
      for (const groupBy of [undefined, ['customer'], ['feature', 'model'], ['provider'], []] as const) {
        const e = run(records, groupBy ? { groupBy: [...groupBy] } : {});
        expect(sum(e.groups.map((g) => g.cost)), `seed ${seed}`).toBe(new D(e.total.cost).toFixed());
        expect(sum(e.priceVersions.map((v) => v.cost)), `seed ${seed}`).toBe(new D(e.total.cost).toFixed());
        for (const g of e.groups) expect(sum(Object.values(g.byQuantity).map((q) => q.cost)), `seed ${seed}`).toBe(new D(g.cost).toFixed());
        expect(e.groups.reduce((s, g) => s + g.records, 0), `seed ${seed}`).toBe(e.total.records);
        // The total is the same whatever the grouping.
        expect(e.total, `seed ${seed}`).toEqual(run(records).total);
      }
    }
  });

  it('the order of the records changes nothing', () => {
    for (const seed of SEEDS) {
      const records = month(seed);
      expect(run(shuffled(records, seed * 7)), `seed ${seed}`).toEqual(run(records));
    }
  });

  it('reading every record a second time changes nothing but the count of repeats', () => {
    for (const seed of SEEDS) {
      const records = month(seed);
      const once = run(records);
      const twice = run(shuffled([...records, ...records], seed * 11));
      expect({ ...twice, ingestion: undefined }, `seed ${seed}`).toEqual({ ...once, ingestion: undefined });
      expect(twice.ingestion, `seed ${seed}`).toEqual({ ...once.ingestion, read: once.ingestion.read * 2, duplicates: records.length });
    }
  });

  it('splitting the period at any instant gives two estimates that add up to the whole', () => {
    for (const seed of SEEDS) {
      const records = month(seed);
      const cut = new Date(Date.parse(period.start) + 1 + Math.floor(rng(seed * 13)() * (Date.parse(period.end) - Date.parse(period.start) - 2))).toISOString();
      const whole = run(records);
      const a = run(records, { period: { start: period.start, end: cut } });
      const b = run(records, { period: { start: cut, end: period.end } });
      expect(new D(a.total.cost).plus(b.total.cost).toFixed(), `seed ${seed}`).toBe(new D(whole.total.cost).toFixed());
      expect(a.total.records + b.total.records, `seed ${seed}`).toBe(whole.total.records);
      expect(a.ingestion.after, `seed ${seed}`).toBe(b.ingestion.counted);
    }
  });

  it('usage with no price never changes a priced figure, and is always listed', () => {
    for (const seed of SEEDS) {
      const records = month(seed);
      const priced = records.filter((r) => r.model !== 'unlisted');
      const withUnlisted = run(records);
      const without = run(priced);
      expect(withUnlisted.total.cost, `seed ${seed}`).toBe(without.total.cost);
      expect(withUnlisted.total.quantities, `seed ${seed}`).toEqual(without.total.quantities);
      expect(withUnlisted.priceVersions, `seed ${seed}`).toEqual(without.priceVersions);
      const unlistedUnits = records.filter((r) => r.model === 'unlisted').flatMap((r) => Object.values(r.quantities));
      const listed = withUnlisted.unpriced.filter((u) => u.model === 'unlisted');
      expect(sum(listed.map((u) => u.units)), `seed ${seed}`).toBe(sum(unlistedUnits));
      expect(listed.every((u) => u.reason === 'no_price'), `seed ${seed}`).toBe(true);
      expect(withUnlisted.complete, `seed ${seed}`).toBe(withUnlisted.unpriced.length === 0);
    }
  });

  it('every unit read is either priced or listed as not priced: none disappears', () => {
    for (const seed of SEEDS) {
      const records = month(seed);
      const e = run(records);
      for (const k of KINDS) {
        const given = sum(records.map((r) => r.quantities[k] ?? '0'));
        const priced = e.total.quantities[k] ?? '0';
        const notPriced = sum(e.unpriced.filter((u) => u.quantity === k).map((u) => u.units));
        expect(new D(priced).plus(notPriced).toFixed(), `seed ${seed} ${k}`).toBe(given);
      }
    }
  });

  it('the cost is what an independent sum gives: quantity times the rate in force, record by record', () => {
    for (const seed of SEEDS) {
      const records = month(seed);
      let expected = new D(0);
      for (const r of records) {
        const t = Date.parse(r.timestamp);
        let rates: Record<string, string> | undefined;
        if (r.provider === 'anthropic') {
          rates = r.attributes?.tier === 'batch' ? { input: '1.50', output: '7.50' }
            : t >= Date.parse('2026-11-12T06:30:00Z') ? { input: '3.30', cache_read: '0.33', cache_write: '4.125', output: '16.50' }
            : { input: '3', cache_read: '0.30', cache_write: '3.75', output: '15' };
        } else if (r.model === 'mini') rates = { input: '0.15', cache_read: '0.075', output: '0.60' };
        else if (r.model === 'o3') rates = { input: '1.1', output: '4.4' };
        for (const [k, q] of Object.entries(r.quantities)) if (rates?.[k] !== undefined) expected = expected.plus(new D(q).times(rates[k]!).div(1_000_000));
      }
      expect(new D(run(records).total.cost).toFixed(), `seed ${seed}`).toBe(expected.toFixed());
    }
  });
});
