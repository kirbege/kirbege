/**
 * Token classes: the quantities a model provider prices, as counts that do not overlap.
 *
 * "Tokens" is not one number, and providers do not agree on what is inside each count:
 *   - OpenAI and Gemini count cached tokens inside the input count; Anthropic and Bedrock count them beside it
 *     ("Total input tokens in a request is the summation of input_tokens, cache_creation_input_tokens, and
 *     cache_read_input_tokens", Anthropic's Messages API reference);
 *   - reasoning tokens are part of the output count on OpenAI and Anthropic, and an addition to it on Gemini.
 * (Both from the providers' documentation as read on 2026-12-14; docs/costs.md, "Which tokens are which",
 * has the table. Not checked against a live account: the basis is `docs`.)
 *
 * So adding a cached-token column to an input column is right for one provider and counts the same tokens twice
 * for another. Everything downstream (the price book, the estimate, comparisons with a provider's report) works on
 * four classes that never overlap:
 *
 *   input        input tokens that were neither read from nor written to a cache
 *   cache_read   input tokens read from a cache
 *   cache_write  input tokens written to a cache
 *   output       output tokens, reasoning included
 *
 * A convention says how one provider's raw counts become those classes. Nothing is guessed: a count a convention
 * does not cover is refused with the setting that would cover it, and a cached count larger than the input it is
 * said to be inside is an error that names both, never a negative number.
 *
 * Anything else a provider prices (web searches, images, audio seconds) is a quantity with its own name, carried
 * beside the classes and priced by the same name in the price book.
 */
import { Decimal } from '../decimal.js';

const D = Decimal.clone({ precision: 50, toExpNeg: -40, toExpPos: 60 });

export const TOKEN_CLASSES = ['input', 'cache_read', 'cache_write', 'output'] as const;
export type TokenClass = (typeof TOKEN_CLASSES)[number];

export interface TokenConvention {
  /** The raw input count includes tokens read from a cache. */
  cacheReadInsideInput: boolean;
  /**
   * The raw input count includes tokens written to a cache. Left out when the provider's documentation does not
   * say: a row with a cache-write count is then refused until the config says which it is.
   */
  cacheWriteInsideInput?: boolean;
  /**
   * The raw output count includes reasoning tokens. When false, reasoning tokens are added to the output class.
   * Left out when the documentation does not say: a row with a reasoning count is then refused, as above.
   */
  reasoningInsideOutput?: boolean;
}

/**
 * The conventions of the providers whose documentation states them. A provider not listed here needs its convention
 * written in the config: there is no default, because the wrong one miscounts every cached request.
 */
export const TOKEN_CONVENTIONS: Readonly<Record<string, TokenConvention>> = {
  // Cached tokens are a part of prompt_tokens (prompt_tokens_details.cached_tokens); reasoning a part of completion_tokens.
  openai: { cacheReadInsideInput: true, reasoningInsideOutput: true },
  // input_tokens excludes cache_read_input_tokens and cache_creation_input_tokens; output_tokens includes thinking.
  anthropic: { cacheReadInsideInput: false, cacheWriteInsideInput: false, reasoningInsideOutput: true },
  // Bedrock reports input the way Anthropic does. It serves many vendors' models, so reasoning is left to the config.
  bedrock: { cacheReadInsideInput: false, cacheWriteInsideInput: false },
  // cachedContentTokenCount is a part of promptTokenCount; thoughtsTokenCount is beside candidatesTokenCount.
  gemini: { cacheReadInsideInput: true, reasoningInsideOutput: false },
};

/** Raw counts as a provider or a gateway reports them, as decimal strings. A count left out is not reported, not zero. */
export interface RawTokenCounts {
  input?: string;
  cacheRead?: string;
  cacheWrite?: string;
  output?: string;
  reasoning?: string;
}

export class TokenCountError extends Error {
  /** The part of a provider's convention that has to be set before the row can be read, when that is what is wrong. */
  constructor(message: string, readonly setting?: keyof TokenConvention) {
    super(message);
    this.name = 'TokenCountError';
  }
}

const COUNT = /^\d+(\.\d+)?$/;

/** A quantity as an exact, plain decimal string ("1500", "0.5"): no exponent, no trailing zeros. */
export function quantityText(value: string, what: string): string {
  const v = value.trim();
  if (!COUNT.test(v)) throw new TokenCountError(`${what} is "${value}", not a count (a plain number, zero or more)`);
  const s = new D(v).toFixed();
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}

/**
 * Raw counts as non-overlapping classes. A class is present only when the raw data gave what it is made of, so a
 * provider that reported no cache counts has no cache classes, not classes of zero.
 */
export function normalizeTokenCounts(raw: RawTokenCounts, convention: TokenConvention): Partial<Record<TokenClass, string>> {
  const num = (v: string | undefined, what: string) => (v === undefined ? undefined : new D(quantityText(v, what)));
  const input = num(raw.input, 'input tokens');
  const cacheRead = num(raw.cacheRead, 'cache-read tokens');
  const cacheWrite = num(raw.cacheWrite, 'cache-write tokens');
  const output = num(raw.output, 'output tokens');
  const reasoning = num(raw.reasoning, 'reasoning tokens');
  if (cacheWrite !== undefined && !cacheWrite.isZero() && convention.cacheWriteInsideInput === undefined) {
    throw new TokenCountError('the row has cache-write tokens, and this provider\'s convention does not say whether its input count includes them: set cacheWriteInsideInput to true or false', 'cacheWriteInsideInput');
  }
  if (reasoning !== undefined && !reasoning.isZero() && convention.reasoningInsideOutput === undefined) {
    throw new TokenCountError('the row has reasoning tokens, and this provider\'s convention does not say whether its output count includes them: set reasoningInsideOutput to true or false', 'reasoningInsideOutput');
  }
  const out: Partial<Record<TokenClass, string>> = {};
  const text = (d: Decimal) => quantityText(d.toFixed(), 'tokens');
  if (input !== undefined) {
    let uncached = input;
    const inside: string[] = [];
    if (convention.cacheReadInsideInput && cacheRead !== undefined) { uncached = uncached.minus(cacheRead); inside.push(`${text(cacheRead)} read from a cache`); }
    if (convention.cacheWriteInsideInput && cacheWrite !== undefined) { uncached = uncached.minus(cacheWrite); inside.push(`${text(cacheWrite)} written to one`); }
    if (uncached.isNegative()) {
      throw new TokenCountError(`the input count is ${text(input)} and it is said to include ${inside.join(' and ')}, which is more: check the convention (which counts are inside the input count) and the mapped columns`);
    }
    out.input = text(uncached);
  } else if ((convention.cacheReadInsideInput && cacheRead !== undefined && !cacheRead.isZero()) || (convention.cacheWriteInsideInput && cacheWrite !== undefined && !cacheWrite.isZero())) {
    // The cached tokens are a part of a total that is missing: the uncached part cannot be known. A cached count of
    // zero beside no input count is a request that used nothing (a failed one, logged), and is read as that.
    throw new TokenCountError('the row has cached tokens that are a part of the input count, and no input count');
  }
  if (cacheRead !== undefined) out.cache_read = text(cacheRead);
  if (cacheWrite !== undefined) out.cache_write = text(cacheWrite);
  if (output !== undefined) {
    const inside = convention.reasoningInsideOutput ? reasoning : undefined;
    if (inside?.greaterThan(output)) {
      throw new TokenCountError(`the output count is ${text(output)} and it is said to include ${text(inside)} reasoning tokens, which is more: check the convention and the mapped columns`);
    }
    out.output = text(convention.reasoningInsideOutput || reasoning === undefined ? output : output.plus(reasoning));
  } else if (reasoning !== undefined && convention.reasoningInsideOutput === false) {
    out.output = text(reasoning);
  } else if (reasoning !== undefined && !reasoning.isZero()) {
    // As for cached tokens above: a part of a total that is missing. Left out, these tokens would cost nothing.
    throw new TokenCountError('the row has reasoning tokens that are a part of the output count, and no output count');
  }
  return out;
}

/** The convention for a provider by name (lower case), or undefined when its documentation states none here. */
export function tokenConventionFor(provider: string): TokenConvention | undefined {
  return Object.hasOwn(TOKEN_CONVENTIONS, provider) ? TOKEN_CONVENTIONS[provider] : undefined;
}
