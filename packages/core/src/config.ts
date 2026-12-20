import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { PricingModel } from '@kirbege/pricing-engine';
import { METER_PROFILE_NAMES, METER_PROFILES, parseTimestamp, type MeterConfig } from './meter.js';
import { recordingProvider, type RecordedEvent, type RecordingOptions } from './recorded.js';
// Only used inside validation, so the import cycle (ledger-columns uses ConfigError) never runs at load time.
import { parseColumnExpr, type LedgerField } from './ledger-columns.js';
import { PROVIDER_IDS, removedProvider } from './provider-registry.js';
import { costsConfigSchema } from './cost/config.js';

const decimal = z.union([z.string(), z.number()]);
/** Harness-controlled timestamps (periods, receivedAt) must be valid; event timestamps are data under test. */
const timestamp = z.string().refine((v) => parseTimestamp(v) !== null, 'must be a valid ISO-8601 time with a timezone, e.g. 2026-01-01T00:00:00Z');
const eventTimestamp = z.string().min(1);
const eventStatus = z.enum(['counted', 'duplicate', 'rejected', 'outside_period', 'late', 'cancelled', 'adjustment', 'superseded']);

const tier = z.strictObject({
  upTo: z.union([decimal, z.literal('inf')]),
  unitPrice: decimal.optional(),
  flatFee: decimal.optional(),
});

const usagePrice = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('per_unit'), unitPrice: decimal }),
  z.strictObject({ type: z.literal('package'), packageSize: decimal, packagePrice: decimal, round: z.enum(['up', 'down']) }),
  z.strictObject({ type: z.literal('graduated'), tiers: z.array(tier).min(1) }),
  z.strictObject({ type: z.literal('volume'), tiers: z.array(tier).min(1) }),
]);

/** Where `assure` can read provider usage and invoices from, besides files. */
export const PROVIDER_SOURCES = PROVIDER_IDS;

const plan = z.strictObject({
  currency: z.string(),
  minorUnitDigits: z.number().int().optional(),
  rounding: z.enum(['half_up', 'half_even']).optional(),
  baseFee: decimal.optional(),
  includedUnits: decimal.optional(),
  maxBillableUnits: decimal.optional(),
  minimumCharge: decimal.optional(),
  usage: usagePrice,
  /** The Metronome billable metric and product this plan describes, for `kirbege assure`. Ignored when pricing. */
  metronome: z
    .strictObject({
      /** Billable metric ID: its usage is what the provider counted (POST /v1/usage). */
      billableMetric: z.string().uuid().optional(),
      /** Product ID: invoice line items of this product are this plan's usage charges. */
      product: z.string().uuid().optional(),
      /** Rate card ID: its rate for the product is the price `kirbege drift --from metronome` compares. */
      rateCard: z.string().uuid().optional(),
    })
    .optional(),
  /** The Lago billable metric (code) this plan's usage charge bills, and optionally the Lago plan code. */
  lago: z.strictObject({ billableMetric: z.string().min(1).optional(), plan: z.string().min(1).optional() }).optional(),
  /** The Orb billable metric (ID) this plan's usage price bills. */
  orb: z.strictObject({ billableMetric: z.string().min(1).optional() }).optional(),
  /** The OpenMeter meter (slug or ID) counting this plan's usage, and the feature its invoice lines carry if different. */
  openmeter: z.strictObject({ meter: z.string().min(1).optional(), feature: z.string().min(1).optional() }).optional(),
  /** The Polar meter (ID) and the metered price (ID) whose order items are this plan's usage charges. */
  polar: z.strictObject({ meter: z.string().min(1).optional(), price: z.string().min(1).optional() }).optional(),
  /** The Chargebee metered item price (ID) of this plan's usage. */
  chargebee: z.strictObject({ itemPrice: z.string().min(1).optional() }).optional(),
  /** The Stripe price(s) this plan describes, for `kirbege drift --from stripe`. Ignored when pricing scenarios. */
  stripe: z
    .strictObject({
      /** The metered usage price, by ID (price_...)... */
      price: z.string().min(1).optional(),
      /** ...or by lookup key, which survives replacing the price. */
      lookupKey: z.string().min(1).optional(),
      /** The licensed price charging baseFee, if the plan has one. */
      basePrice: z.string().min(1).optional(),
    })
    .refine((v) => (v.price === undefined) !== (v.lookupKey === undefined), 'set exactly one of price or lookupKey')
    .optional(),
});

const meterOverrides = z.strictObject({
  /** What the meter counts, for reports: "tokens", "GPU-hours", "API requests". */
  unit: z.string().min(1).max(40).optional(),
  /** Provider defaults to start from (dedupe window, max event age). Default: stripe. */
  profile: z.enum(METER_PROFILE_NAMES).optional(),
  eventName: z.string().min(1).optional(),
  aggregation: z.enum(['sum', 'count', 'last']).optional(),
  /** null = never forgotten; 0 = the provider does not deduplicate. */
  dedupeWindowHours: z.number().nonnegative().nullable().optional(),
  maxEventAgeDays: z.number().positive().optional(),
  maxFutureSkewMinutes: z.number().nonnegative().optional(),
  allowNegative: z.boolean().optional(),
  integerOnly: z.boolean().optional(),
  lateArrivalGraceSeconds: z.number().nonnegative().optional(),
  batchAtomic: z.boolean().optional(),
  maxIdLength: z.number().int().positive().nullable().optional(),
  cancelWindowHours: z.number().positive().nullable().optional(),
  lateEvents: z.enum(['not_counted', 'counted_not_billed', 'billed_next_period']).optional(),
  metricActiveFrom: timestamp.optional(),
  /** The meter keeps one event per customer in each UTC hour or day (Stripe: the meter's event_time_window). */
  eventTimeWindow: z.enum(['hour', 'day']).optional(),
});

const event = z.strictObject({
  id: z.string().min(1),
  customer: z.string().min(1).optional(),
  eventName: z.string().min(1).optional(),
  /** Defaults to 1 (convenient for count meters). */
  quantity: z.union([z.string(), z.number()]).optional(),
  /** Invalid values are allowed here and become rejected events, so bad timestamps can be tested. */
  timestamp: eventTimestamp,
  receivedAt: timestamp.optional(),
  idempotencyKey: z.string().min(1).optional(),
  /** Label shared by events sent in one ingest request (all must share receivedAt). */
  batch: z.string().min(1).optional(),
  /** A correction: cancels the earlier event with this identifier (Stripe meter event adjustment). */
  cancels: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const customerExpectation = z.strictObject({
  usage: decimal.optional(),
  billableUnits: decimal.optional(),
  total: decimal.optional(),
});

const expectation = z.strictObject({
  // Shorthand for single-customer scenarios:
  usage: decimal.optional(),
  billableUnits: decimal.optional(),
  total: decimal.optional(),
  customers: z.record(z.string(), customerExpectation).optional(),
  events: z
    .strictObject({
      counted: z.number().int().nonnegative().optional(),
      duplicate: z.number().int().nonnegative().optional(),
      rejected: z.number().int().nonnegative().optional(),
      outside_period: z.number().int().nonnegative().optional(),
      late: z.number().int().nonnegative().optional(),
      cancelled: z.number().int().nonnegative().optional(),
      adjustment: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /**
   * Exact outcome per event ID. For an ID that appears several times, give a list in input order.
   * Stronger than counts: it proves WHICH event was dropped.
   */
  eventStatus: z.record(z.string(), z.union([eventStatus, z.array(eventStatus).min(1)])).optional(),
});

const scenario = z.strictObject({
  name: z.string().min(1),
  description: z.string().optional(),
  plan: z.string().min(1),
  period: z.strictObject({ start: timestamp, end: timestamp }),
  meter: meterOverrides.optional(),
  /** Defaults applied to every event in this scenario. */
  defaults: z.strictObject({ customer: z.string().min(1).optional(), eventName: z.string().min(1).optional() }).optional(),
  /** Credit balance per customer, in major units. */
  credits: z.record(z.string(), decimal).optional(),
  events: z.array(event),
  expect: expectation,
});

export const testFileSchema = z.strictObject({
  version: z.literal(1),
  meter: meterOverrides.extend({ eventName: z.string().min(1) }),
  // Optional: a config for `drill`, `record` or `scan` prices nothing. A command that prices says which plan it lacks.
  plans: z.record(z.string(), plan).default({}),
  /** Optional: a file may hold only the meter and plans, for `kirbege record --config` and `drift --from stripe`/`import`. */
  scenarios: z.array(scenario).default([]),
  /**
   * How `kirbege assure` runs, so a scheduled job needs no flags. Paths are relative to this file. Flags on the
   * command line override these.
   */
  assure: z.strictObject({
    /** Your usage export. */
    ledger: z.string().min(1).optional(),
    /** last-month, this-month, yesterday, today, 2026-01, 2026-01-15, or 2026-01-01..2026-02-01 (UTC). */
    period: z.string().min(1).optional(),
    plan: z.string().min(1).optional(),
    /** What your app sent (kirbege record), for event-by-event explanations. */
    recording: z.string().min(1).optional(),
    /** The session to read, when the recording holds several (write it in quotes: "2"). */
    recordingSession: z.string().min(1).optional(),
    stripeMeterErrors: z.string().min(1).optional(),
    /** What the provider counted: read from stripe or metronome, or a file. */
    usage: z.union([z.enum(PROVIDER_SOURCES), z.strictObject({ file: z.string().min(1) })]).optional(),
    /** The invoices: read from stripe or metronome, or a file. */
    invoices: z.union([z.enum(PROVIDER_SOURCES), z.strictObject({ file: z.string().min(1) })]).optional(),
    /** Your customer IDs → the provider's: a CSV, or a metadata key on each Stripe customer. */
    customers: z.union([z.strictObject({ file: z.string().min(1) }), z.strictObject({ stripeMetadata: z.string().min(1) })]).optional(),
    /** Consent to read live (production) billing data, read-only. */
    allowLiveRead: z.boolean().optional(),
    /** CSV with customer,plan: the plan each customer is on, when they are not all on one plan. */
    /** `invoices` (each customer's period is read from their invoice), or a CSV with customer,start,end. */
    customerPeriods: z.string().min(1).optional(),
    customerPlans: z.string().min(1).optional(),
    customerTerms: z.string().min(1).optional(),
    /** CSV with customer,balance[,expires_at]: prepaid credit at the start of the period, checked against invoices. */
    credits: z.string().min(1).optional(),
    /** One currency per run (usd, eur): customers on plans in other currencies are left out. */
    currency: z.string().length(3).optional(),
    failOn: z.enum(['confirmed', 'potential', 'investigate', 'never']).optional(),
    tolerance: z.union([z.string(), z.number()]).optional(),
    criticalAmount: z.union([z.string(), z.number()]).optional(),
    upload: z.boolean().optional(),
    uploadEvidence: z.boolean().optional(),
    hubUrl: z.string().url().optional(),
    meter: z.string().min(1).optional(),
    metronomeMetric: z.string().min(1).optional(),
    customerKey: z.string().min(1).optional(),
    valueKey: z.string().min(1).optional(),
    quantityProperty: z.string().min(1).optional(),
    output: z.string().min(1).optional(),
    markdown: z.string().min(1).optional(),
    /** A folder for the corrections pack: what to resend, cancel and bill by hand. Nothing is sent. */
    corrections: z.string().min(1).optional(),
    /** A folder for evidence packs: per customer, usage recorded, sent, counted and invoiced. One customer per file. */
    evidence: z.string().min(1).optional(),
    /** An earlier report (often last run's output): investigation statuses carry forward from it. */
    previous: z.string().min(1).optional(),
  }).optional(),
  /**
   * Price one meter differently per value of a field (per model, per image type): `kirbege assure` reconciles
   * each value with its own plan. `key` is a ledger column, and in recordings a Metronome property, a Stripe
   * payload key, or `event_name` (one Stripe meter per value).
   */
  dimension: z.strictObject({
    key: z.string().min(1),
    plans: z.record(z.string().min(1), z.string().min(1)),
  }).optional(),
  /**
   * Price changes during a period: from each `from` (UTC, at midnight), usage is priced with `plan`. Usage is split
   * by event time and each part is priced on its own, as Metronome bills a rate change (verified 2026-12-03: one
   * invoice line per rate, each event at the rate in force at its timestamp).
   */
  priceChanges: z.array(z.strictObject({ from: z.string().min(1), plan: z.string().min(1) })).min(1).optional(),
  /** How `kirbege costs` reads AI usage from your export and prices it with your price book (cost/config.ts). */
  costs: costsConfigSchema.optional(),
  /**
   * How each field is read from your usage export, when its columns have other names or need a little work:
   * `quantity: input_tokens + output_tokens`, `timestamp: ms(event_ts)`, `id: "req_" + request_id`. Fields left
   * out are found by their usual names. See ledger-columns.ts for the expressions.
   */
  ledgerColumns: z.strictObject(Object.fromEntries((['customer', 'quantity', 'timestamp', 'id', 'billable', 'name'] as const satisfies readonly LedgerField[]).map((f) => [f, z.string().min(1).superRefine((v, ctx) => {
    try { parseColumnExpr(v, `ledgerColumns.${f}`); } catch (e) { ctx.addIssue({ code: 'custom', message: (e as Error).message.replace(/^ledgerColumns\.\w+: /, '') }); }
  }).optional()])) as Record<LedgerField, z.ZodOptional<z.ZodString>>).optional(),
});

export type TestFile = z.infer<typeof testFileSchema>;
export type ScenarioDef = TestFile['scenarios'][number];
export type Expectation = ScenarioDef['expect'];

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Validate a parsed config object, including cross-references the schema cannot express. */
/** A scenario's `eventsFile`: a recording of the requests an application sent (see recorded.ts). */
export interface EventsFileSpec extends RecordingOptions {
  path: string;
}

export interface ParseOptions {
  /** Loads a scenario's eventsFile. Only the Node loader (CLI, GitHub Action) provides one. */
  resolveEventsFile?: (spec: EventsFileSpec) => RecordedEvent[];
}

const eventsFileSpec = z.union([
  z.string().min(1).transform((path) => ({ path })),
  z.strictObject({
    path: z.string().min(1),
    customerKey: z.string().min(1).optional(),
    valueKey: z.string().min(1).optional(),
    quantityProperty: z.string().min(1).optional(),
    /** One session of a recording that holds several (the recorder starts one at each reset). */
    session: z.string().min(1).optional(),
    /** One provider's requests, when the app reports to two. */
    provider: z.enum(METER_PROFILE_NAMES).optional(),
  }),
]);

/** Replaces each scenario's eventsFile with the recorded events, appended after any inline events. */
function expandEventsFiles(raw: unknown, sourceName: string, opts: ParseOptions): unknown {
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { scenarios?: unknown }).scenarios)) return raw;
  const scenarios = (raw as { scenarios: unknown[] }).scenarios.map((s, i) => {
    if (typeof s !== 'object' || s === null || !('eventsFile' in s)) return s;
    const { eventsFile, ...rest } = s as Record<string, unknown>;
    const where = `${sourceName}: scenarios[${i}].eventsFile`;
    const spec = eventsFileSpec.safeParse(eventsFile);
    if (!spec.success) throw new ConfigError(`${where}: expected a path or { path, customerKey?, valueKey?, quantityProperty?, session?, provider? }\n${z.prettifyError(spec.error)}`);
    if (!opts.resolveEventsFile) throw new ConfigError(`${where}: recorded events can only be loaded from disk (the CLI or the GitHub Action)`);
    let recorded: RecordedEvent[];
    try {
      recorded = opts.resolveEventsFile(spec.data as EventsFileSpec);
    } catch (err) {
      throw new ConfigError(`${where}: ${(err as Error).message}`);
    }
    // The recording's provider decides whose rules judge it: used when no profile is set, refused when one differs.
    const profileOf = (m: unknown) => (typeof m === 'object' && m !== null && typeof (m as { profile?: unknown }).profile === 'string' ? (m as { profile: string }).profile : undefined);
    const declared = profileOf(rest.meter) ?? profileOf((raw as { meter?: unknown }).meter);
    let provider: string | undefined;
    try {
      provider = recordingProvider(recorded, declared, (spec.data as EventsFileSpec).path);
    } catch (err) {
      throw new ConfigError(`${where}: ${(err as Error).message}`);
    }
    const meter = provider !== undefined && declared === undefined
      ? { meter: { ...(typeof rest.meter === 'object' && rest.meter !== null ? rest.meter : {}), profile: provider } }
      : {};
    const inline = Array.isArray(rest.events) ? rest.events : [];
    return { ...rest, ...meter, events: [...inline, ...recorded.map(({ provider: _provider, scope: _scope, ...e }) => e)] };
  });
  return { ...(raw as object), scenarios };
}

/** A config that still names a provider Kirbege no longer reads is told so, before the schema calls the name unknown. */
function refuseRemovedProviders(raw: unknown, sourceName: string): void {
  if (!raw || typeof raw !== 'object') return;
  const { assure, plans } = raw as { assure?: unknown; plans?: unknown };
  if (assure && typeof assure === 'object') {
    for (const key of ['usage', 'invoices'] as const) {
      const named = (assure as Record<string, unknown>)[key];
      const gone = removedProvider(named);
      if (gone) throw new ConfigError(`Invalid ${sourceName}: assure.${key} is "${String(named)}". ${gone}.`);
    }
  }
  if (plans && typeof plans === 'object') {
    for (const [name, plan] of Object.entries(plans)) {
      const link = plan && typeof plan === 'object' ? Object.keys(plan).find((key) => removedProvider(key)) : undefined;
      if (link) throw new ConfigError(`Invalid ${sourceName}: plans.${name} has a "${link}" link. ${removedProvider(link)}. Remove the link.`);
    }
  }
}

export function parseTestFile(raw: unknown, sourceName = 'config', opts: ParseOptions = {}): TestFile {
  refuseRemovedProviders(raw, sourceName);
  const result = testFileSchema.safeParse(expandEventsFiles(raw, sourceName, opts));
  if (!result.success) {
    throw new ConfigError(`Invalid ${sourceName}:\n${z.prettifyError(result.error)}`);
  }
  const file = result.data;
  for (const c of file.priceChanges ?? []) {
    if (!(c.plan in file.plans)) throw new ConfigError(`priceChanges: "${c.from}" switches to unknown plan "${c.plan}". Defined plans: ${Object.keys(file.plans).join(', ')}`);
    const t = parseTimestamp(c.from);
    if (t === null) throw new ConfigError(`priceChanges: "${c.from}" is not a timestamp with a timezone (2026-12-15T00:00:00Z)`);
    if (t % 86_400_000 !== 0) throw new ConfigError(`priceChanges: "${c.from}" must be at midnight UTC: provider usage is read by the day`);
  }
  if (file.priceChanges && file.dimension) throw new ConfigError('priceChanges cannot be combined with dimension pricing yet');
  for (const [value, planName] of Object.entries(file.dimension?.plans ?? {})) {
    if (!(planName in file.plans)) throw new ConfigError(`dimension.plans: "${value}" maps to unknown plan "${planName}". Defined plans: ${Object.keys(file.plans).join(', ')}`);
  }
  const names = new Set<string>();
  file.scenarios.forEach((s, i) => {
    const where = `scenarios[${i}] ("${s.name}")`;
    if (names.has(s.name)) throw new ConfigError(`${where}: duplicate scenario name`);
    names.add(s.name);
    if (!(s.plan in file.plans)) {
      throw new ConfigError(`${where}: unknown plan "${s.plan}". Defined plans: ${Object.keys(file.plans).join(', ') || '(none)'}`);
    }
    const batchArrival = new Map<string, string>();
    s.events.forEach((e, j) => {
      if (!e.customer && !s.defaults?.customer && e.cancels === undefined) {
        throw new ConfigError(`${where}.events[${j}] ("${e.id}"): no customer; set event.customer or scenario.defaults.customer`);
      }
      if (e.batch !== undefined) {
        // One request arrives at one instant.
        const arrival = e.receivedAt ?? e.timestamp;
        const first = batchArrival.get(e.batch);
        if (first === undefined) batchArrival.set(e.batch, arrival);
        else if (parseTimestamp(first) !== parseTimestamp(arrival)) {
          throw new ConfigError(`${where}.events[${j}] ("${e.id}"): every event in batch "${e.batch}" must share one receivedAt (one request arrives at one time)`);
        }
      }
    });
    const ex = s.expect;
    const hasShorthand = ex.usage !== undefined || ex.billableUnits !== undefined || ex.total !== undefined;
    if (hasShorthand && ex.customers) {
      throw new ConfigError(`${where}.expect: use either top-level usage/billableUnits/total or customers, not both`);
    }
    for (const id of Object.keys(ex.eventStatus ?? {})) {
      if (!s.events.some((e) => e.id === id)) throw new ConfigError(`${where}.expect.eventStatus: no event with id "${id}"`);
    }
    if (!hasShorthand && !ex.customers && !ex.events && !ex.eventStatus) {
      throw new ConfigError(`${where}.expect: nothing to assert`);
    }
  });
  return file;
}

/** Parse a scenario file's text (YAML, or JSON when `format` is 'json'). */
export function parseTestFileText(text: string, sourceName = 'config', format: 'yaml' | 'json' = 'yaml', opts: ParseOptions = {}): TestFile {
  let raw: unknown;
  try {
    raw = format === 'json' ? JSON.parse(text) : parseYaml(text);
  } catch (err) {
    throw new ConfigError(`Cannot parse ${sourceName}: ${(err as Error).message}`);
  }
  return parseTestFile(raw, sourceName, opts);
}

/** The meter in force: the file's, or with a scenario, the file's with that scenario's overrides. */
export function resolveMeter(file: TestFile, s: Pick<ScenarioDef, 'meter'> = {}): MeterConfig {
  const strip = <T extends object>(o: T | undefined): Partial<T> =>
    Object.fromEntries(Object.entries(o ?? {}).filter(([k, v]) => v !== undefined && k !== 'profile')) as Partial<T>;
  // Precedence: profile defaults < file meter < scenario meter. The scenario may also switch profile.
  const profile = s.meter?.profile ?? file.meter.profile ?? 'stripe';
  const meter = { ...METER_PROFILES[profile], ...strip(file.meter), ...strip(s.meter) } as MeterConfig;
  if (meter.eventTimeWindow && meter.aggregation !== 'sum') {
    throw new ConfigError(`meter.eventTimeWindow needs aggregation: sum (this meter has ${meter.aggregation}). Stripe refuses a time window on count and last meters.`);
  }
  return meter;
}

/**
 * The event names of the file's meters: `meter.eventName`, and with `dimension: { key: event_name, plans }` one more
 * per value (one Stripe meter, or one Metronome event type, per name). An event of another of these names is that
 * meter's business: a check of one meter leaves it out instead of calling it refused.
 */
export function meterNames(file: Pick<TestFile, 'meter' | 'dimension'>): string[] {
  const extra = file.dimension?.key === 'event_name' ? Object.keys(file.dimension.plans) : [];
  return [...new Set([file.meter.eventName, ...extra])];
}

export function resolvePlan(file: TestFile, name: string): PricingModel {
  const p = file.plans[name];
  if (!p) throw new ConfigError(`Unknown plan "${name}". Defined plans: ${Object.keys(file.plans).join(', ')}`);
  // The price alone: a plan's links to its providers (stripe: { price }, lago: { billableMetric }, ...) are not part of it.
  const model: Record<string, unknown> = { ...p };
  for (const id of PROVIDER_IDS) delete model[id];
  return model as unknown as PricingModel;
}
