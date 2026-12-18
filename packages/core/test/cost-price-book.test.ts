/** The price book: which entry prices an event, when, and what makes a book unusable. */
import { describe, expect, it } from 'vitest';
import { ConfigError, parsePriceBook, priceAt, type PriceLookup } from '../src/index.js';

const at = (iso: string) => Date.parse(iso);
const sonnet = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
const book = (prices: unknown[], currency = 'usd') => parsePriceBook({ version: 1, currency, prices }, 'prices.yml');
const idOf = (l: PriceLookup) => (l.priced ? l.version.id : `not priced: ${l.reason}`);

describe('price book: reading', () => {
  it('reads rates exactly, whether written as text or as numbers', () => {
    const b = book([{ ...sonnet, rates: { input: '3', cache_read: 0.3, cache_write: '3.750', output: 15, tiny: 0.0000001 } }]);
    expect(b.entries[0]!.rates).toEqual({ input: '3', cache_read: '0.3', cache_write: '3.75', output: '15', tiny: '0.0000001' });
    expect(b.entries[0]!.per).toBe('1000000');
    expect(b.currency).toBe('usd');
  });

  it('gives each entry an ID made from its terms, not its source note', () => {
    const a = book([{ ...sonnet, from: '2026-01-01', rates: { input: '3' }, source: 'price page, read 2026-12-14' }]).entries[0]!;
    const sameTerms = book([{ ...sonnet, from: '2026-01-01T00:00:00Z', rates: { input: '3.0' }, source: 'another note' }]).entries[0]!;
    const otherRate = book([{ ...sonnet, from: '2026-01-01', rates: { input: '3.01' } }]).entries[0]!;
    const otherDate = book([{ ...sonnet, from: '2026-01-02', rates: { input: '3' } }]).entries[0]!;
    const otherCurrency = book([{ ...sonnet, from: '2026-01-01', rates: { input: '3' } }], 'eur').entries[0]!;
    const otherUnit = book([{ ...sonnet, from: '2026-01-01', per: 1000, rates: { input: '3' } }]).entries[0]!;
    expect(a.id).toMatch(/^pv_[0-9a-f]{16}$/);
    expect(sameTerms.id).toBe(a.id);
    expect(new Set([a.id, otherRate.id, otherDate.id, otherCurrency.id, otherUnit.id]).size).toBe(5);
    expect(a.source).toBe('price page, read 2026-12-14');
    expect(a.from).toBe('2026-01-01T00:00:00Z');
  });

  it('refuses a book it cannot price with, naming the entry', () => {
    const bad: [unknown, RegExp][] = [
      [{ version: 2, currency: 'usd', prices: [{ ...sonnet, rates: { input: '3' } }] }, /Invalid prices.yml/],
      [{ version: 1, currency: 'USD', prices: [{ ...sonnet, rates: { input: '3' } }] }, /three lowercase letters/],
      [{ version: 1, currency: 'usd', prices: [] }, /Invalid prices.yml/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: {} }] }, /at least one rate/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: { input: '3' }, price: 1 }] }, /Invalid prices.yml/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: { input: '-3' } }] }, /prices\[0\]\.rates\.input must be a plain decimal number/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: { input: 'three' } }] }, /plain decimal number/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: { input: Number.POSITIVE_INFINITY } }] }, /Invalid prices.yml/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: { input: Number.NaN } }] }, /Invalid prices.yml/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: { input: '0.000000000000000000001' } }] }, /at most 15 digits before the decimal point and 20 after/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: { input: '1000000000000000' } }] }, /at most 15 digits/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: { input: '1e999999999' } }] }, /plain decimal number/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: { input: '1e-999999999' } }] }, /plain decimal number/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, rates: { input: '1e300' } }] }, /at most 15 digits/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, per: 3, rates: { input: '3' } }] }, /per is 3: it must be 1, 10, 100/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, per: 0, rates: { input: '3' } }] }, /per is 0/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, from: '01/02/2026', rates: { input: '3' } }] }, /prices\[0\]\.from: "01\/02\/2026" is not a date/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, from: '2026-02-30', rates: { input: '3' } }] }, /is not a date/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, from: '2026-01-01T00:00:00', rates: { input: '3' } }] }, /time zone/],
      [{ version: 1, currency: 'usd', prices: [{ ...sonnet, from: '2026-02-01', until: '2026-02-01', rates: { input: '3' } }] }, /until .* must be after from/],
      [{ version: 1, currency: 'usd', prices: [{ provider: 'anthropic', model: 'claude-*-4', rates: { input: '3' } }] }, /one \*, at the end/],
      [{ version: 1, currency: 'usd', prices: [{ provider: 'anthropic', model: '*', rates: { input: '3' } }] }, /every model of anthropic alike/],
    ];
    for (const [raw, message] of bad) {
      expect(() => parsePriceBook(raw, 'prices.yml'), JSON.stringify(raw)).toThrow(ConfigError);
      expect(() => parsePriceBook(raw, 'prices.yml'), JSON.stringify(raw)).toThrow(message);
    }
    // One with 15 digits before the point and 20 after is the longest that is taken.
    expect(book([{ ...sonnet, rates: { input: '999999999999999.00000000000000000001' } }]).entries[0]!.rates.input).toBe('999999999999999.00000000000000000001');
    expect(book([{ ...sonnet, per: '1000000000000', rates: { input: '3' } }]).entries[0]!.per).toBe('1000000000000');
  });

  it('refuses two prices for the same model, conditions and time', () => {
    expect(() => book([{ ...sonnet, rates: { input: '3' } }, { ...sonnet, rates: { input: '4' } }])).toThrow(/prices\[0\] and prices.yml: prices\[1\] price the same model under the same conditions from the same time/);
    expect(() => book([{ ...sonnet, from: '2026-01-01', until: '2026-07-01', rates: { input: '3' } }, { ...sonnet, from: '2026-06-01', rates: { input: '4' } }])).toThrow(/both in force for a time/);
    // The provider's name is compared without regard to case.
    expect(() => book([{ ...sonnet, rates: { input: '3' } }, { provider: 'Anthropic', model: sonnet.model, rates: { input: '4' } }])).toThrow(/same time/);
    // Different conditions, a different model or a later date tell entries apart.
    expect(book([
      { ...sonnet, rates: { input: '3' } },
      { ...sonnet, when: { service_tier: 'batch' }, rates: { input: '1.5' } },
      { ...sonnet, from: '2026-06-01', rates: { input: '4' } },
      { provider: 'anthropic', model: 'claude-sonnet-4-5*', rates: { input: '3' } },
      { ...sonnet, from: '2025-01-01', until: '2025-06-01', rates: { input: '2' } },
    ]).entries).toHaveLength(5);
  });
});

describe('price book: the entry in force', () => {
  const b = book([
    { ...sonnet, from: '2026-01-01', rates: { input: '3' } },                               // 0
    { ...sonnet, from: '2026-11-15', rates: { input: '6' } },                               // 1: a price change
    { ...sonnet, from: '2026-01-01', when: { service_tier: 'batch' }, rates: { input: '1.5' } }, // 2
    { provider: 'anthropic', model: 'claude-*', from: '2026-01-01', rates: { input: '9' } },     // 3
    { provider: 'anthropic', model: 'claude-sonnet*', from: '2026-01-01', rates: { input: '8' } }, // 4
    { provider: 'openai', model: 'gpt-old', from: '2025-01-01', until: '2025-07-01', rates: { input: '1' } }, // 5
    { provider: 'openai', model: 'gpt-old', from: '2025-09-01', until: '2026-01-01', rates: { input: '2' } }, // 6
  ]);
  const id = (i: number) => b.entries[i]!.id;
  const q = (model: string, time: string, attributes?: Record<string, string>, provider = 'anthropic') => idOf(priceAt(b, { provider, model, timeMs: at(time), ...(attributes ? { attributes } : {}) }));

  it('prices an event with the price in force at its time: from is included, the next from ends it', () => {
    expect(q('claude-sonnet-4-5', '2026-01-01T00:00:00Z')).toBe(id(0));
    expect(q('claude-sonnet-4-5', '2026-11-14T23:59:59.999Z')).toBe(id(0));
    expect(q('claude-sonnet-4-5', '2026-11-15T00:00:00Z')).toBe(id(1));
    expect(q('claude-sonnet-4-5', '2030-01-01T00:00:00Z')).toBe(id(1));
  });

  it('until is not included, and a gap between entries has no price', () => {
    expect(q('gpt-old', '2025-06-30T23:59:59.999Z', undefined, 'openai')).toBe(id(5));
    expect(q('gpt-old', '2025-07-01T00:00:00Z', undefined, 'openai')).toBe('not priced: not_in_force');
    expect(q('gpt-old', '2025-08-31T23:59:59Z', undefined, 'openai')).toBe('not priced: not_in_force');
    expect(q('gpt-old', '2025-09-01T00:00:00Z', undefined, 'openai')).toBe(id(6));
    expect(q('gpt-old', '2026-01-01T00:00:00Z', undefined, 'openai')).toBe('not priced: not_in_force');
    expect(q('gpt-old', '2024-12-31T23:59:59Z', undefined, 'openai')).toBe('not priced: not_in_force');
  });

  it('an exact model wins over a prefix, and a longer prefix over a shorter', () => {
    expect(q('claude-sonnet-4-5', '2026-03-01T00:00:00Z')).toBe(id(0));
    expect(q('claude-sonnet-4-5-20250929', '2026-03-01T00:00:00Z')).toBe(id(4));
    expect(q('claude-haiku-4-5', '2026-03-01T00:00:00Z')).toBe(id(3));
    // Before any exact entry is in force, the prefix is not either here (same from), so nothing prices it.
    expect(q('claude-sonnet-4-5', '2025-12-31T23:59:59Z')).toBe('not priced: not_in_force');
  });

  it('a conditional price applies only to usage that carries the attribute, and then wins', () => {
    expect(q('claude-sonnet-4-5', '2026-03-01T00:00:00Z', { service_tier: 'batch' })).toBe(id(2));
    expect(q('claude-sonnet-4-5', '2026-03-01T00:00:00Z', { service_tier: 'standard' })).toBe(id(0));
    expect(q('claude-sonnet-4-5', '2026-03-01T00:00:00Z', { region: 'eu' })).toBe(id(0));
    // The exact model still comes first: a prefix with a condition does not beat it.
    expect(q('claude-sonnet-4-5', '2026-12-01T00:00:00Z', { service_tier: 'batch' })).toBe(id(2));
  });

  it('has no price for a model or a provider the book does not name', () => {
    expect(q('gpt-new', '2026-03-01T00:00:00Z', undefined, 'openai')).toBe('not priced: no_price');
    expect(q('claude-sonnet-4-5', '2026-03-01T00:00:00Z', undefined, 'bedrock')).toBe('not priced: no_price');
    // Model names are exact: case matters, as the provider writes them. Provider names do not.
    expect(q('Claude-Sonnet-4-5', '2026-03-01T00:00:00Z')).toBe('not priced: no_price');
    expect(q('claude-sonnet-4-5', '2026-03-01T00:00:00Z', undefined, 'Anthropic')).toBe(id(0));
  });

  it('never chooses between two entries that tie: the event is not priced, and both are named', () => {
    const tie = book([
      { ...sonnet, when: { service_tier: 'batch' }, rates: { input: '1.5' } },
      { ...sonnet, when: { region: 'eu' }, rates: { input: '3.3' } },
      { ...sonnet, rates: { input: '3' } },
    ]);
    const l = priceAt(tie, { ...sonnet, timeMs: at('2026-03-01T00:00:00Z'), attributes: { service_tier: 'batch', region: 'eu' } });
    expect(l).toEqual({ priced: false, reason: 'ambiguous', between: [tie.entries[0]!.id, tie.entries[1]!.id].sort() });
    // With one of the attributes only, there is no tie.
    expect(idOf(priceAt(tie, { ...sonnet, timeMs: at('2026-03-01T00:00:00Z'), attributes: { region: 'eu' } }))).toBe(tie.entries[1]!.id);
  });
});
