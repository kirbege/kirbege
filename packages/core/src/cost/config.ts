/**
 * The `costs:` block of kirbege.yml: how `kirbege costs` reads AI usage from your export and prices it.
 *
 *   costs:
 *     ledger: usage.csv              # default: assure.ledger
 *     period: 2026-11                # default: assure.period
 *     prices: prices.yml             # your price book (price-book.ts)
 *     provider: openai               # every row is this provider; or columns.provider, when the export says
 *     columns: { id: request_id, timestamp: startTime, customer: end_user, feature: metadata.feature }
 *     tokens: { input: prompt_tokens, cacheRead: cached_tokens, output: completion_tokens }
 *     groupBy: [customer, model]
 *     budgets:
 *       - { limit: "500" }                         # the whole period, in the price book's currency
 *       - { limit: "50", customer: acme }
 *
 * This file has the block's shape only. It imports nothing from config.ts, so config.ts can hold it in the config's
 * schema without the two files needing each other to load.
 */
import { z } from 'zod';

const expr = z.string().min(1).max(500);
const name = z.string().min(1).max(200);
const convention = z.strictObject({
  cacheReadInsideInput: z.boolean(),
  cacheWriteInsideInput: z.boolean().optional(),
  reasoningInsideOutput: z.boolean().optional(),
});

/** The keys cost can be attributed to and grouped by. One list: usage.ts builds its type from it. */
export const ATTRIBUTION_KEYS = ['customer', 'provider', 'model', 'project', 'feature', 'environment'] as const;
export type AttributionKey = (typeof ATTRIBUTION_KEYS)[number];

const scope = Object.fromEntries(ATTRIBUTION_KEYS.map((k) => [k, name.optional()])) as Record<AttributionKey, z.ZodOptional<z.ZodString>>;

export const costsConfigSchema = z.strictObject({
  /** Your usage export. Default: assure.ledger. */
  ledger: z.string().min(1).optional(),
  /** last-month, this-month, yesterday, today, 2026-01, 2026-01-15, or 2026-01-01..2026-02-01 (UTC). Default: assure.period. */
  period: z.string().min(1).optional(),
  /** The price book file, relative to this file. */
  prices: z.string().min(1).optional(),
  /** The model provider of every row, when the export has no column for it. */
  provider: name.optional(),
  /** Where each field is read from: expressions, as in ledgerColumns. */
  columns: z.strictObject({
    id: expr.optional(), timestamp: expr.optional(), provider: expr.optional(), model: expr.optional(), customer: expr.optional(),
    project: expr.optional(), feature: expr.optional(), environment: expr.optional(),
  }).optional(),
  /** Raw token counts as the export has them; the provider's convention makes classes of them. */
  tokens: z.strictObject({ input: expr.optional(), cacheRead: expr.optional(), cacheWrite: expr.optional(), output: expr.optional(), reasoning: expr.optional() }).optional(),
  /** Anything else the provider prices, by the name the price book gives it. */
  quantities: z.record(name, expr).optional(),
  /** What a price may depend on besides the model (service_tier: tier). */
  attributes: z.record(name, expr).optional(),
  /** How a provider's raw counts overlap, for a provider Kirbege carries no convention for, or to override one. */
  conventions: z.record(name, convention).optional(),
  groupBy: z.array(z.enum(ATTRIBUTION_KEYS)).optional(),
  /** A limit on the period's estimated cost, in the price book's currency, for everything or for what the other keys name. */
  budgets: z.array(z.strictObject({ name: name.optional(), limit: z.union([z.string().min(1), z.number()]), ...scope })).optional(),
  /**
   * The provider's own usage and cost reports for the period, as files you saved (provider-report.ts). The estimate is
   * set beside them; nothing is fetched.
   */
  reported: z.strictObject({
    usage: z.array(z.string().min(1)).optional(),
    cost: z.array(z.string().min(1)).optional(),
    /** Your name for a model, to the provider's. */
    modelAliases: z.record(name, name).optional(),
    /** Differences up to this share of the provider's figure count as a match. Default 1. */
    tolerancePercent: z.union([z.string().min(1), z.number().min(0).max(100)]).optional(),
  }).optional(),
  failOn: z.enum(['budget', 'unpriced', 'never']).optional(),
  output: z.string().min(1).optional(),
  markdown: z.string().min(1).optional(),
});

export type CostsConfig = z.infer<typeof costsConfigSchema>;
