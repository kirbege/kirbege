/**
 * Token classes: each provider's raw counts become the same four classes, which never overlap. The cases are worked
 * by hand from the providers' own definitions (tokens.ts names them).
 */
import { describe, expect, it } from 'vitest';
import { normalizeTokenCounts, quantityText, TOKEN_CONVENTIONS, TokenCountError, tokenConventionFor } from '../src/index.js';

const { openai, anthropic, gemini, bedrock } = TOKEN_CONVENTIONS as Record<string, (typeof TOKEN_CONVENTIONS)[string]>;

describe('token classes', () => {
  it('OpenAI: cached tokens are taken out of the input count they are a part of', () => {
    // prompt_tokens 1,000 of which 400 cached; completion_tokens 300 of which 120 reasoning.
    expect(normalizeTokenCounts({ input: '1000', cacheRead: '400', output: '300', reasoning: '120' }, openai!))
      .toEqual({ input: '600', cache_read: '400', output: '300' });
  });

  it('Anthropic: cached tokens are beside the input count, which is kept whole', () => {
    expect(normalizeTokenCounts({ input: '600', cacheRead: '400', cacheWrite: '50', output: '300' }, anthropic!))
      .toEqual({ input: '600', cache_read: '400', cache_write: '50', output: '300' });
  });

  it('the same request reported both ways gives the same classes', () => {
    const asOpenAi = normalizeTokenCounts({ input: '1000', cacheRead: '400', output: '300' }, openai!);
    const asAnthropic = normalizeTokenCounts({ input: '600', cacheRead: '400', output: '300' }, anthropic!);
    expect(asOpenAi).toEqual(asAnthropic);
  });

  it('Gemini: reasoning tokens are beside the output count and are added to it', () => {
    expect(normalizeTokenCounts({ input: '1000', cacheRead: '250', output: '300', reasoning: '120' }, gemini!))
      .toEqual({ input: '750', cache_read: '250', output: '420' });
    // Reasoning with no output count is still output.
    expect(normalizeTokenCounts({ reasoning: '7' }, gemini!)).toEqual({ output: '7' });
  });

  it('a count that was not reported is absent, not zero', () => {
    expect(normalizeTokenCounts({ input: '10', output: '2' }, openai!)).toEqual({ input: '10', output: '2' });
    expect(normalizeTokenCounts({ output: '2' }, anthropic!)).toEqual({ output: '2' });
    expect(normalizeTokenCounts({}, openai!)).toEqual({});
    // A reported zero is a zero.
    expect(normalizeTokenCounts({ input: '10', cacheRead: '0' }, openai!)).toEqual({ input: '10', cache_read: '0' });
  });

  it('every cached token: the uncached input is 0, never negative', () => {
    expect(normalizeTokenCounts({ input: '400', cacheRead: '400' }, openai!)).toEqual({ input: '0', cache_read: '400' });
  });

  it('refuses a cached count larger than the input it is said to be inside', () => {
    expect(() => normalizeTokenCounts({ input: '399', cacheRead: '400' }, openai!)).toThrow(TokenCountError);
    expect(() => normalizeTokenCounts({ input: '399', cacheRead: '400' }, openai!)).toThrow(/input count is 399 .* 400 read from a cache/);
    // Beside the input count, the same numbers are fine.
    expect(normalizeTokenCounts({ input: '399', cacheRead: '400' }, anthropic!)).toEqual({ input: '399', cache_read: '400' });
  });

  it('refuses cached tokens that are a part of an input count nobody gave', () => {
    expect(() => normalizeTokenCounts({ cacheRead: '400' }, openai!)).toThrow(/no input count/);
    expect(normalizeTokenCounts({ cacheRead: '400' }, anthropic!)).toEqual({ cache_read: '400' });
    // A cached count of zero beside no input count is a request that used nothing (a failed one, logged): it is read.
    expect(normalizeTokenCounts({ cacheRead: '0' }, openai!)).toEqual({ cache_read: '0' });
    expect(normalizeTokenCounts({ cacheRead: '0', cacheWrite: '0', output: '0' }, { cacheReadInsideInput: true, cacheWriteInsideInput: true })).toEqual({ cache_read: '0', cache_write: '0', output: '0' });
    expect(() => normalizeTokenCounts({ cacheWrite: '1' }, { cacheReadInsideInput: true, cacheWriteInsideInput: true })).toThrow(/no input count/);
  });

  it('refuses reasoning that is a part of an output count the row does not have: left out, it would cost nothing', () => {
    for (const convention of [openai!, anthropic!]) {
      expect(() => normalizeTokenCounts({ input: '1000', reasoning: '500' }, convention)).toThrow(/reasoning tokens that are a part of the output count, and no output count/);
      expect(normalizeTokenCounts({ input: '1000', reasoning: '0' }, convention)).toEqual({ input: '1000' });
    }
  });
  it('refuses reasoning larger than the output it is said to be inside', () => {
    expect(() => normalizeTokenCounts({ output: '10', reasoning: '11' }, openai!)).toThrow(/output count is 10 .* 11 reasoning/);
  });

  it('does not guess what a convention leaves open', () => {
    // OpenAI's documentation, as Kirbege carries it, does not say where cache writes are counted.
    expect(() => normalizeTokenCounts({ input: '100', cacheWrite: '10' }, openai!)).toThrow(/cacheWriteInsideInput/);
    expect(normalizeTokenCounts({ input: '100', cacheWrite: '0' }, openai!)).toEqual({ input: '100', cache_write: '0' });
    expect(normalizeTokenCounts({ input: '100', cacheWrite: '10' }, { ...openai!, cacheWriteInsideInput: true })).toEqual({ input: '90', cache_write: '10' });
    expect(normalizeTokenCounts({ input: '100', cacheRead: '20', cacheWrite: '10' }, { ...openai!, cacheWriteInsideInput: true })).toEqual({ input: '70', cache_read: '20', cache_write: '10' });
    // Bedrock serves many vendors' models: reasoning is the config's to say.
    expect(() => normalizeTokenCounts({ output: '100', reasoning: '10' }, bedrock!)).toThrow(/reasoningInsideOutput/);
    expect(normalizeTokenCounts({ output: '100', reasoning: '0' }, bedrock!)).toEqual({ output: '100' });
  });

  it('counts are exact: larger than a float holds, and fractional', () => {
    expect(normalizeTokenCounts({ input: '9007199254740993', cacheRead: '1' }, openai!)).toEqual({ input: '9007199254740992', cache_read: '1' });
    expect(normalizeTokenCounts({ input: '0.30', cacheRead: '0.10' }, openai!)).toEqual({ input: '0.2', cache_read: '0.1' });
  });

  it('refuses anything that is not a count', () => {
    for (const bad of ['-1', '1e3', 'abc', '', ' ', '1,000', 'NaN', '0x10']) {
      expect(() => normalizeTokenCounts({ input: bad }, anthropic!), bad).toThrow(TokenCountError);
    }
    expect(quantityText(' 0012.500 ', 'x')).toBe('12.5');
    expect(quantityText('0', 'x')).toBe('0');
  });

  it('knows a convention only for providers whose documentation states one', () => {
    expect(tokenConventionFor('openai')).toBe(openai);
    expect(tokenConventionFor('mistral')).toBeUndefined();
    // Not a property every object has.
    expect(tokenConventionFor('constructor')).toBeUndefined();
    expect(tokenConventionFor('toString')).toBeUndefined();
  });
});
