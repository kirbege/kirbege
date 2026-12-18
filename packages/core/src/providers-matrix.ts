/**
 * What Kirbege knows about each billing provider, and how it knows it. One source of truth: the docs page
 * (/docs/providers) is rendered from this table, and a test checks every modelled value against METER_PROFILES,
 * so the documentation and the engine cannot drift apart.
 *
 * Every fact carries its basis. Nothing here is stronger than its evidence:
 * - verified: measured against the real provider (Stripe test mode with `kirbege stripe probe`, a running Lago)
 * - source:   read in the provider's own server code (commit given)
 * - docs:     taken from the provider's documentation, not measured
 * - account:  set per account; Kirbege cannot know it and you must configure it
 * - unknown:  not documented and not measured; the model's value is a placeholder, stated as such
 */
import { METER_PROFILES, type MeterConfig, type MeterProfile } from './meter.js';
import type { ProviderId } from './provider-registry.js';

export type Basis = 'verified' | 'source' | 'docs' | 'account' | 'unknown';
export const BASES: readonly Basis[] = ['verified', 'source', 'docs', 'account', 'unknown'];

export const BASIS_LABEL: Record<Basis, string> = {
  verified: 'Verified',
  source: 'From source',
  docs: 'From docs',
  account: 'Per account',
  unknown: 'Unknown',
};

export const BASIS_MEANING: Record<Basis, string> = {
  verified: 'measured against the real provider',
  source: 'read in the provider\'s own server code, not run',
  docs: 'taken from the provider\'s documentation, not measured',
  account: 'set per account: configure it yourself',
  unknown: 'neither documented nor measured; the model\'s value is a placeholder',
};


export const BEHAVIORS = [
  'dedupeKey', 'identifierScope', 'dedupeWindow', 'maxAge', 'futureSkew', 'batch', 'negatives', 'idLength', 'cancellation', 'invoiceClose', 'lateEvents', 'reads',
] as const;
export type Behavior = (typeof BEHAVIORS)[number];

export const BEHAVIOR_LABEL: Record<Behavior, string> = {
  dedupeKey: 'What counts as a duplicate',
  identifierScope: 'Identifiers shared across meters',
  dedupeWindow: 'How long identifiers are remembered',
  maxAge: 'Oldest event accepted',
  futureSkew: 'Furthest ahead accepted',
  batch: 'One bad event in a request',
  negatives: 'Negative quantities',
  idLength: 'Longest identifier',
  cancellation: 'Cancelling an event already sent',
  invoiceClose: 'When the invoice closes',
  lateEvents: 'Usage that arrives after the invoice closed',
  reads: 'What Kirbege reads (read-only)',
};

/** The MeterConfig field a behavior is modelled by, when it is modelled. */
export const BEHAVIOR_FIELD: Partial<Record<Behavior, keyof Omit<MeterConfig, 'eventName'>>> = {
  identifierScope: 'identifiersAcrossMeters',
  dedupeWindow: 'dedupeWindowHours',
  maxAge: 'maxEventAgeDays',
  futureSkew: 'maxFutureSkewMinutes',
  batch: 'batchAtomic',
  negatives: 'allowNegative',
  idLength: 'maxIdLength',
  cancellation: 'cancelWindowHours',
  invoiceClose: 'lateArrivalGraceSeconds',
  lateEvents: 'lateEvents',
};

export interface Fact {
  /** Plain words: what the provider does. */
  value: string;
  basis: Basis;
  /** How it was established, or what is still open. */
  note?: string;
  /** A link or `repo @ commit (file)`. */
  ref?: string;
  /** The value the meter profile uses for it (checked against METER_PROFILES by the tests). */
  model?: MeterConfig[keyof MeterConfig];
  /** When the evidence was last checked (ISO date): the run, or the reading of the docs. A source fact pins a commit instead. */
  checked?: string;
  /** The repository document recording the run, for a verified fact. */
  doc?: string;
  /**
   * Where the model knowingly differs from the evidence: what the provider does that the profile does not model.
   * Stated so the provenance table never presents a known gap as agreement.
   */
  modelGap?: string;
}

export interface ProviderMatrix {
  id: ProviderId;
  label: string;
  /** Has a meter profile: the recorder and the model apply its ingest rules. */
  modelled: boolean;
  facts: Partial<Record<Behavior, Fact>>;
}

const STRIPE_PROBE = 'kirbege stripe probe, test mode, 2026-11-30 (docs/stripe-verification.md)';
const METRONOME_PROBE = 'Metronome sandbox, 9 December 2026 (scripts/verify/metronome-probe.mjs, docs/metronome-verification.md)';
const STRIPE_PROBE_2 = 'kirbege stripe probe, test mode, 2026-12-09 (docs/stripe-verification.md)';
const LAGO_RUN = 'Lago v1.57.0 run locally, 2026-12-01 (docs/open-source-verification.md)';
const OPENMETER_SRC = 'openmeterio/openmeter @ b39e088';
const POLAR_SRC = 'polarsource/polar @ 4dcc4ee';

export const PROVIDER_MATRIX: readonly ProviderMatrix[] = [
  {
    id: 'stripe', label: 'Stripe', modelled: true,
    facts: {
      dedupeKey: { value: 'The identifier, whichever customer or meter sends it; the first value is kept and a repeat gets HTTP 400', basis: 'verified', checked: '2026-12-09', doc: 'docs/stripe-verification.md', note: STRIPE_PROBE_2 },
      identifierScope: { value: 'Unique across the account: an identifier already used on another meter, by the same customer, gets HTTP 400 and is not counted there', basis: 'verified', checked: '2026-12-09', doc: 'docs/stripe-verification.md', note: `${STRIPE_PROBE_2}. Stripe's docs give no scope.`, ref: 'https://docs.stripe.com/api/billing/meter-event/create', model: true },
      dedupeWindow: { value: 'At least 24 hours (rolling)', basis: 'docs', checked: '2026-12-09', note: 'The window\'s length is not measured: it needs two runs a day apart.', ref: 'https://docs.stripe.com/api/billing/meter-event/create', model: 24 },
      maxAge: { value: '35 days before the send time, exactly', basis: 'verified', checked: '2026-11-30', doc: 'docs/stripe-verification.md', note: STRIPE_PROBE, model: 35 },
      futureSkew: { value: '5 minutes after the send time, exactly', basis: 'verified', checked: '2026-11-30', doc: 'docs/stripe-verification.md', note: STRIPE_PROBE, model: 5 },
      batch: { value: 'One event per request. The v2 stream takes up to 100 events per request and checks them afterwards, so a bad event comes back as a meter error report, not as a refused request', basis: 'docs', checked: '2026-12-09', note: 'The v2 reference says "Events are processed asynchronously, including validation"; it does not say what a malformed request gets. The probe sends one event per request.', ref: 'https://docs.stripe.com/api/v2/billing/meter-event-stream/create', model: false },
      negatives: { value: 'Accepted and subtracted; decimals accepted', basis: 'verified', checked: '2026-11-30', doc: 'docs/stripe-verification.md', note: STRIPE_PROBE, model: true },
      idLength: { value: 'identifier: at most 100 characters; 101 gets HTTP 400 ("must be at most 100 characters")', basis: 'verified', checked: '2026-12-09', doc: 'docs/stripe-verification.md', note: STRIPE_PROBE_2, ref: 'https://docs.stripe.com/api/billing/meter-event/create', model: 100 },
      cancellation: { value: 'A meter event adjustment cancels one event, named by its identifier, within 24 hours of receipt. Usage already on a finalized invoice is not corrected', basis: 'docs', checked: '2026-12-09', note: 'That a cancellation removes the event from the meter\'s summaries is measured: one sent 75 seconds after its event showed in the summary within about 70 seconds (probe, 2026-12-09, docs/stripe-verification.md). The 24-hour limit is not: it is on the meter configuration page ("You can only cancel events sent to Stripe within the last 24 hours"), where cancelling a time range is "not supported yet".', ref: 'https://docs.stripe.com/billing/subscriptions/usage-based/meters/configure', model: 24 },
      invoiceClose: { value: '1 hour after the period ends by default; configurable up to 72 hours in Billing settings. Usage arriving later is on no invoice. A price change mid-period bills the part before it when the change is made', basis: 'verified', checked: '2026-12-05', doc: 'docs/stripe-verification.md', note: 'Test mode, 2026-12-05: drafts created at the period end carried automatically_finalizes_at one hour later and finalized then; usage sent while a draft was billed on it, usage sent after was not. With a price change, usage before it was billed at the old price on a proration line (or not at all with proration_behavior none), and usage for that part arriving after the change was never billed (docs/stripe-verification.md). The 72-hour maximum is from Stripe\'s docs. Set lateArrivalGraceSeconds if your account\'s grace is not the default.', ref: 'https://docs.stripe.com/billing/subscriptions/usage-based/configure-grace-period', model: 3600 },
      lateEvents: { value: 'Counted in the meter\'s summaries, billed on no invoice (this one or the next)', basis: 'verified', checked: '2026-12-03', doc: 'docs/stripe-verification.md', note: 'Seen in a sandbox on 2026-12-03: an event sent after finalization made the meter count 1800 against 1100 invoiced (docs/stripe-verification.md). Also in Stripe\'s docs. On a meter with a time window (event_time_window) the same holds: a late event for a day or hour the invoice already billed replaced that window\'s value in the meter (14 became 109) and neither the finalized invoice nor the next one billed it (measured with test clocks on 2026-12-12).', ref: 'https://docs.stripe.com/billing/subscriptions/usage-based/configure-grace-period', model: 'counted_not_billed' },
      reads: { value: 'Meter event summaries, invoices and line items, subscriptions, prices, customers (for mapping), and meter error reports (v2 events, by meter). GET only with a live key, which must be restricted (rk_live_) and needs --allow-live-read; sk_live_ is always refused', basis: 'verified', checked: '2026-12-05', doc: 'docs/stripe-verification.md', note: 'Enforced in packages/stripe and covered by tests. A real meter error report was read in a sandbox on 2026-12-03 (docs/stripe-verification.md); `npm run test:live` re-checks the shapes.' },
    },
  },
  {
    id: 'metronome', label: 'Metronome', modelled: true,
    facts: {
      dedupeKey: { value: 'transaction_id; a repeat is accepted (200) and dropped, and the first value is kept', basis: 'verified', checked: '2026-12-03', doc: 'docs/metronome-verification.md', note: 'Metronome sandbox, 3 December 2026.', ref: 'https://docs.metronome.com/api-reference/usage/ingest-events' },
      identifierScope: { value: 'Unique across billable metrics: a transaction_id already used for one metric is accepted (200) and dropped for another', basis: 'verified', checked: '2026-12-09', doc: 'docs/metronome-verification.md', note: `${METRONOME_PROBE}: 5 sent to one metric, then 7 with the same transaction_id and another event type; the second metric counted only its control event. Neither the guide nor the ingest reference gives a scope.`, ref: 'https://docs.metronome.com/guides/events/send-usage-events', model: true },
      dedupeWindow: { value: '34 days', basis: 'docs', checked: '2026-12-09', ref: 'https://docs.metronome.com/guides/events/send-usage-events', model: 34 * 24 },
      maxAge: { value: 'Backdated up to 34 days; older is refused (400 "more than 34 days in the past")', basis: 'verified', checked: '2026-12-03', doc: 'docs/metronome-verification.md', note: 'Metronome sandbox, 3 December 2026.', ref: 'https://docs.metronome.com/api-reference/usage/ingest-events', model: 34 },
      futureSkew: { value: 'Up to 24 hours ahead: 23 hours accepted, 25 hours refused (400)', basis: 'verified', checked: '2026-12-09', doc: 'docs/metronome-verification.md', note: `${METRONOME_PROBE}. The exact boundary is from the documentation.`, ref: 'https://docs.metronome.com/guides/events/send-usage-events', model: 24 * 60 },
      batch: { value: 'One out-of-range event fails the whole request (400)', basis: 'verified', checked: '2026-12-03', doc: 'docs/metronome-verification.md', note: 'Metronome sandbox, 3 December 2026: an in-range event in the same request was not counted.', ref: 'https://docs.metronome.com/api-reference/usage/ingest-events', model: true },
      negatives: { value: 'Accepted (200) and subtracted by a sum billable metric: 5, 1 and -2 counted as 4', basis: 'verified', checked: '2026-12-09', doc: 'docs/metronome-verification.md', note: `${METRONOME_PROBE}. Not in Metronome's documentation; only a sum metric was run.`, model: true },
      idLength: { value: 'transaction_id 1-128 characters: 128 accepted, 129 refused (400)', basis: 'verified', checked: '2026-12-09', doc: 'docs/metronome-verification.md', note: METRONOME_PROBE, ref: 'https://docs.metronome.com/api-reference/usage/ingest-events', model: 128 },
      cancellation: { value: 'No way to cancel or change a sent event is documented; the model has none', basis: 'unknown', checked: '2026-12-09', note: 'The docs describe voiding and regenerating a finalized invoice, not removing an event (send-usage guide, ingest reference, how invoicing works; read 2026-12-09).', model: null },
      invoiceClose: { value: 'Usage invoices finalize after a grace period, 24 hours by default; changed through Metronome support. A finalized invoice does not change, even if more usage is reported for its period', basis: 'docs', checked: '2026-12-09', note: 'Set lateArrivalGraceSeconds if yours differs.', ref: 'https://docs.metronome.com/guides/implement-metronome/core-concepts/how-invoicing-works', model: 24 * 3600 },
      lateEvents: { value: 'The usage query counts it; the finalized invoice does not, and it is not moved to the next one. To bill it, void and regenerate the invoice', basis: 'verified', checked: '2026-12-03', doc: 'docs/metronome-verification.md', note: 'Checked in a Metronome sandbox on 3 December 2026.', ref: 'https://docs.metronome.com/guides/implement-metronome/core-concepts/how-invoicing-works', model: 'counted_not_billed' },
      reads: { value: 'Billable metric usage, billable metrics, customers, invoices, and prices (rate cards and products, for drift and import). Every token is treated as live: --allow-live-read is required, and only GET and named read queries that Metronome exposes as POST (usage, rates, rate cards, products) are sent', basis: 'verified', checked: '2026-12-03', doc: 'docs/metronome-verification.md', note: 'Enforced in the client and covered by tests. Sandbox, 2026-12-03: a TIERED rate bills graduated by tier width; a rate change mid-period splits the invoice line at the change, each event priced by its timestamp (priceChanges); a DRAFT invoice is reported in upper case (docs/metronome-verification.md).' },
    },
  },
  {
    id: 'lago', label: 'Lago', modelled: true,
    facts: {
      dedupeKey: { value: 'transaction_id per subscription; a repeat gets 422 value_already_exist and the first value is kept; the same ID on another subscription counts', basis: 'verified', checked: '2026-12-01', doc: 'docs/open-source-verification.md', note: `${LAGO_RUN}. With Lago's ClickHouse event store the latest copy replaces the earlier one instead; the profile does not model that.` },
      identifierScope: { value: 'transaction_id is unique per subscription, whatever the billable metric: the same ID on a second metric of one subscription gets 422 and is not counted', basis: 'verified', checked: '2026-12-09', doc: 'docs/open-source-verification.md', note: 'Lago v1.57.0 run locally, 2026-12-09 (docs/open-source-verification.md).', model: false, modelGap: 'The lago profile compares identifiers within each meter: two metrics of one subscription sharing a transaction_id are not modelled as a drop.' },
      dedupeWindow: { value: 'Forever (Postgres event store)', basis: 'verified', checked: '2026-12-01', doc: 'docs/open-source-verification.md', note: LAGO_RUN, model: null },
      maxAge: { value: 'No limit documented; an event from 2020 was accepted', basis: 'verified', checked: '2026-12-01', doc: 'docs/open-source-verification.md', note: LAGO_RUN, model: 3650 },
      futureSkew: { value: 'No limit documented; an event 7 days ahead was accepted', basis: 'verified', checked: '2026-12-01', doc: 'docs/open-source-verification.md', note: LAGO_RUN, model: 365 * 24 * 60 },
      batch: { value: 'One bad event refuses the whole batch (422)', basis: 'verified', checked: '2026-12-01', doc: 'docs/open-source-verification.md', note: `${LAGO_RUN}. The model also refuses a batch that holds a repeated transaction_id beside new events: that follows from this rule and the 422 a repeat gets, and was not run as one request.`, model: true },
      negatives: { value: 'Accepted and subtracted; decimals summed', basis: 'verified', checked: '2026-12-01', doc: 'docs/open-source-verification.md', note: LAGO_RUN, model: true },
      idLength: { value: 'No limit found: a 100,000-character transaction_id was accepted and counted', basis: 'verified', checked: '2026-12-09', doc: 'docs/open-source-verification.md', note: 'Lago v1.57.0 run locally, 2026-12-09 (docs/open-source-verification.md). The code has no length check either (getlago/lago-api @ 4ebd4f0, app/models/event.rb).', model: null },
      cancellation: { value: 'None: a sent event cannot be changed or deleted (DELETE, PUT and PATCH on an event give 404). Correct it with a new event; a negative one subtracts', basis: 'verified', checked: '2026-12-09', doc: 'docs/open-source-verification.md', note: 'Lago v1.57.0 run locally, 2026-12-09 (docs/open-source-verification.md). Lago\'s guide says the same for the Postgres event store ("Use a new transaction_id to correct an event"); with the ClickHouse store, an event sent again with the same transaction_id and timestamp replaces the first.', ref: 'https://getlago.com/docs/guide/events/ingesting-usage', model: null },
      invoiceClose: { value: 'Invoices stay in draft for the grace period: a number of days set on the billing entity or the customer (a premium feature)', basis: 'account', checked: '2026-12-09', note: 'The profile uses 0, which is what the Lago run locally had; set lateArrivalGraceSeconds to yours.', ref: 'https://getlago.com/docs/guide/invoicing/invoicing-settings/grace-period', model: 0 },
      lateEvents: { value: 'In neither: accepted (200), but the finalized invoice, past_usage and the open period\'s usage all stay as they were. Closed periods are read from the invoiced fees, which are fixed when the invoice is finalized', basis: 'verified', checked: '2026-12-09', doc: 'docs/open-source-verification.md', note: 'Lago v1.57.0 run locally, 2026-12-09 (docs/open-source-verification.md): an event dated inside a monthly period that Lago\'s clock had billed, and another after a subscription was ended. Lago\'s guide adds that a late event for a recurring metric affects the next cycle; only a sum metric was run.', ref: 'getlago/lago-api @ 1833318 (app/queries/past_usage_query.rb, invoices/refresh_draft_service.rb)', model: 'not_counted' },
      reads: { value: 'Customer usage (past_usage is built from invoiced fees, and the report says so; a period that has ended and has no invoice yet is in neither past_usage nor current_usage, so it is reported as not read, never as 0), invoices, and plans (for drift and import); GET only, live needs --allow-live-read', basis: 'verified', checked: '2026-12-03', doc: 'docs/open-source-verification.md', note: `Run against ${LAGO_RUN.split(',')[0]}; readers checked against getlago/lago-api @ 1833318.` },
    },
  },
  {
    id: 'orb', label: 'Orb', modelled: true,
    facts: {
      dedupeKey: { value: 'One event per idempotency_key', basis: 'docs', checked: '2026-12-09', note: 'The page says "exactly one" in one place and "at most one" in another. A request holding one key twice with different bodies is refused whole (read 2026-12-09).', ref: 'https://docs.withorb.com/api-reference/event/ingest-events' },
      identifierScope: { value: 'One event per idempotency_key, with no per-metric qualifier', basis: 'docs', checked: '2026-12-09', note: 'The ingest page says both "exactly one" and "at most one" event per key (read 2026-12-09); neither limits it to a metric.', ref: 'https://docs.withorb.com/api-reference/event/ingest-events', model: false, modelGap: 'The orb profile compares identifiers within each meter.' },
      dedupeWindow: { value: 'At least the account\'s grace period: duplicates are "never processed within the account grace period". Older events are refused anyway, so the model never forgets a key', basis: 'docs', checked: '2026-12-09', note: 'No longer period is documented.', ref: 'https://docs.withorb.com/events-and-metrics/event-ingestion', model: null },
      maxAge: { value: 'Up to 12 hours old as documented: the grace period for reporting events, set account-wide. Older events fail validation and need a backfill', basis: 'docs', checked: '2026-12-09', note: 'Set maxEventAgeDays to your account\'s grace period (0.5 for 12 hours) to model the refusal.', ref: 'https://docs.withorb.com/events-and-metrics/reporting-errors', model: 3650, modelGap: 'The orb profile does not refuse old events (it allows 3650 days). The corrections pack does tell them apart: an event older than the grace period (12 hours, or your maxEventAgeDays) is written to backfill.jsonl as an Orb backfill, not to be sent again the normal way.' },
      futureSkew: { value: 'At most 5 minutes ahead', basis: 'docs', checked: '2026-12-09', ref: 'https://docs.withorb.com/api-reference/event/ingest-events', model: 5 },
      batch: { value: 'Not documented; not modelled as all-or-nothing', basis: 'unknown', checked: '2026-12-09', note: 'A request with a failing event gets a 4xx that lists the failures, and a failed event can be sent again with its key; the page does not say whether the valid events of that request were kept (read 2026-12-09). Up to 500 events per request by default.', ref: 'https://docs.withorb.com/api-reference/event/ingest-events', model: false },
      negatives: { value: 'Accepted: a numeric property may be anything from -9223372036854775808 to 9223372036854775807. Modelled as subtracted', basis: 'docs', checked: '2026-12-09', note: 'How a metric treats a negative value is not stated; a sum is modelled as adding it.', ref: 'https://docs.withorb.com/events-and-metrics/event-ingestion', model: true },
      idLength: { value: 'No limit documented; none modelled', basis: 'unknown', checked: '2026-12-09', note: 'The ingest reference gives idempotency_key a minimum of 1 character and no maximum (read 2026-12-09).', ref: 'https://docs.withorb.com/api-reference/event/ingest-events', model: null },
      cancellation: { value: 'Deprecating an event stops billing it and amending one replaces it, for events in the current billing period or the grace period of the one before; never once the period is invoiced. By default 100 of each per customer in 100 days', basis: 'docs', checked: '2026-12-09', ref: 'https://docs.withorb.com/api-reference/event/deprecate-event', model: null, modelGap: 'The orb profile has no cancellation window in hours. Recovery advice offers deprecating a duplicate until the period\'s invoice is issued, and amending an event counted with the wrong quantity; the 100-per-customer limit is not counted.' },
      invoiceClose: { value: 'Usage invoices are issued after a grace period, 12 hours after the period ends by default; changed through Orb support. An issued invoice does not change', basis: 'docs', checked: '2026-12-09', note: 'Set lateArrivalGraceSeconds if yours differs.', ref: 'https://docs.withorb.com/invoicing/invoice-issuance', model: 12 * 3600 },
      lateEvents: { value: 'Refused at ingest: events older than the account\'s grace period fail validation', basis: 'docs', checked: '2026-12-09', note: 'So never late in Kirbege\'s sense; set maxEventAgeDays to your grace period to model the refusal. A backfill can still add them, which the profile does not model.', ref: 'https://docs.withorb.com/api-reference/event/ingest-events', model: 'not_counted' },
      reads: { value: 'Billable metric usage and invoices; GET only, live needs --allow-live-read', basis: 'docs', note: 'Built from Orb\'s official SDK; not run against Orb (closed source).' },
    },
  },
  {
    id: 'openmeter', label: 'OpenMeter', modelled: true,
    facts: {
      dedupeKey: { value: 'id together with source (namespace-source-id); a duplicate still gets 204 and is dropped silently', basis: 'source', ref: `${OPENMETER_SRC} (openmeter/dedupe/dedupe.go)` },
      identifierScope: { value: 'The dedupe key is namespace, source and id, not the event type: events of two meters from one source share identifiers', basis: 'source', ref: `${OPENMETER_SRC} (openmeter/dedupe/dedupe.go)`, model: false, modelGap: 'The openmeter profile compares identifiers within each meter.' },
      dedupeWindow: { value: '24 hours (Redis deduplicator default). Self-hosted ships with deduplication off: set dedupeWindowHours: 0', basis: 'source', ref: `${OPENMETER_SRC} (app/config/sink.go)`, model: 24 },
      maxAge: { value: 'No limit at ingest', basis: 'source', ref: OPENMETER_SRC, model: 3650 },
      futureSkew: { value: 'No limit at ingest', basis: 'source', ref: OPENMETER_SRC, model: 365 * 24 * 60 },
      batch: { value: 'A request that does not parse is refused whole (400)', basis: 'source', ref: OPENMETER_SRC, model: true },
      negatives: { value: 'Summed as numbers, so negatives subtract; a non-numeric value is ignored', basis: 'source', ref: OPENMETER_SRC, model: true },
      idLength: { value: 'No limit modelled', basis: 'unknown', model: null },
      cancellation: { value: 'No per-event cancellation modelled', basis: 'unknown', model: null },
      invoiceClose: { value: 'The invoice is created after a collection period, 1 hour by default (PT1H), and its quantities are taken then', basis: 'source', note: 'Set lateArrivalGraceSeconds to your billing profile\'s collection period.', ref: `${OPENMETER_SRC} (openmeter/billing/defaults.go)`, model: 3600 },
      lateEvents: { value: 'Counted by the meter query (by event time); billed on no invoice: quantities are snapshotted when the invoice is created and an issued invoice is immutable', basis: 'source', ref: `${OPENMETER_SRC} (openmeter/billing/lineengine, service/stdinvoicestate.go)`, model: 'counted_not_billed' },
      reads: { value: 'Meter queries (UTC daily windows) and invoices; GET only, live needs --allow-live-read', basis: 'source', note: 'Readers checked against openmeterio/openmeter @ 9c8ecdc.' },
    },
  },
  {
    id: 'polar', label: 'Polar', modelled: true,
    facts: {
      dedupeKey: { value: 'external_id per organization; an event without external_id is never deduplicated', basis: 'source', ref: `${POLAR_SRC} (models/event.py, event/repository.py)` },
      identifierScope: { value: 'external_id is unique per organization, across meters', basis: 'source', ref: `${POLAR_SRC} (models/event.py, event/repository.py)`, model: false, modelGap: 'The polar profile compares identifiers within each meter.' },
      dedupeWindow: { value: 'Forever (a unique index)', basis: 'source', ref: POLAR_SRC, model: null },
      maxAge: { value: 'No limit', basis: 'source', ref: POLAR_SRC, model: 3650 },
      futureSkew: { value: '5 seconds ahead of Polar\'s clock', basis: 'source', ref: `${POLAR_SRC} (event/schemas.py)`, model: 5 / 60 },
      batch: { value: 'Any validation error refuses the whole request (422)', basis: 'source', ref: POLAR_SRC, model: true },
      negatives: { value: 'Summed as Numeric, so negatives subtract', basis: 'source', ref: POLAR_SRC, model: true },
      idLength: { value: 'No limit modelled', basis: 'unknown', model: null },
      cancellation: { value: 'No per-event cancellation modelled', basis: 'unknown', model: null },
      invoiceClose: { value: 'Not modelled', basis: 'unknown', note: 'The profile uses 0; set lateArrivalGraceSeconds if needed.', model: 0 },
      lateEvents: { value: 'Counted by timestamp, and billed on the next invoice: pending billing entries dated before the next cycle\'s cutoff join its order', basis: 'source', ref: `${POLAR_SRC} (meter/service.py, billing_entry/repository.py)`, model: 'billed_next_period' },
      reads: { value: 'Meter quantities and orders; GET only, live needs --allow-live-read', basis: 'source', note: 'Readers checked against polarsource/polar @ 4dcc4ee.' },
    },
  },
  {
    id: 'chargebee', label: 'Chargebee', modelled: false,
    facts: {
      dedupeKey: { value: 'Not modelled: Chargebee\'s ingest rules cannot be checked against its source', basis: 'unknown' },
      lateEvents: { value: 'Usage dated in a period already invoiced is stored but never invoiced, unless the invoice is regenerated', basis: 'docs', ref: 'https://apidocs.chargebee.com/docs/api/usages' },
      reads: { value: 'Usages and invoices for an item price; GET only, live needs --allow-live-read', basis: 'docs', note: 'Built from Chargebee\'s published OpenAPI specification; not run against Chargebee.' },
    },
  },
  {
    id: 'threescale', label: '3scale', modelled: false,
    facts: {
      dedupeKey: { value: 'Not modelled: 3scale counts reported hits in its own backend (apisonator), not read here', basis: 'unknown' },
      invoiceClose: { value: 'Monthly: usage is billed as one variable-cost line per application and metric; lines that cost nothing are not written', basis: 'source', ref: 'https://github.com/3scale/porta (app/lib/finance/variable_cost.rb @ 0fb2ef9)' },
      lateEvents: { value: 'Variable costs are billed once per period (variable_cost_paid_until); usage counted after that is never billed. Applications in a trial are not billed for usage', basis: 'source', ref: 'https://github.com/3scale/porta (app/lib/finance/variable_cost.rb @ 0fb2ef9)' },
      reads: { value: 'Application usage stats and invoices with line items; GET only, live needs --allow-live-read', basis: 'source', note: 'Built from 3scale/porta @ 0fb2ef9 (API docs and representers); not run against 3scale. 3scale reaches end of life in 2027.' },
    },
  },
];

/**
 * What the recorder (`kirbege record`, createRecorder) answers in the provider's place. It is a stand-in: each
 * reply copies what the evidence says the provider does, and the basis says how good that evidence is. A reply the
 * recorder gives is never proof of what the provider would answer; `notSimulated` lists what it does not attempt.
 */
export interface RecorderReply {
  /** Requests it refuses, with the status the provider gives. */
  refuses: string;
  /** Requests it accepts although the provider will not bill them (the bill explains each). */
  accepts: string;
  /** Provider answers it does not reproduce. */
  notSimulated: string;
  /** The weakest evidence behind the replies it does give. */
  basis: Basis;
  note: string;
}

export const RECORDER_REPLIES: Record<MeterProfile, RecorderReply> = {
  stripe: {
    refuses: 'HTTP 400 for an identifier Stripe already holds ("An event already exists with identifier …"), a timestamp more than 35 days old, more than 5 minutes ahead or not in whole unix seconds, and an identifier over 100 characters; with a scenario file (--config) also for an event name that is none of its meters and for a missing or non-numeric value; HTTP 404 for a customer you name as unknown (unknownCustomers)',
    accepts: 'Without a scenario file: any event name and value (the recorder does not know your meters)',
    notSimulated: 'A payload without the customer key (400); more than 10 payload keys (400); Stripe\'s later notice of a v2 event it rejected (v2 requests are accepted and recorded, and the recorder\'s bill judges their events); the v2 stream\'s token is never checked; rate limits other than the ones you inject',
    basis: 'verified',
    note: 'Statuses and the two quoted messages as measured in test mode (docs/stripe-verification.md, 2026-12-09); the wording of the other messages is Kirbege\'s. That a timestamp must be whole unix seconds (an ISO-8601 string is refused) is from Stripe\'s API reference and was not measured. Replaying a request by Idempotency-Key follows Stripe\'s documentation of idempotent requests and was not measured for meter events.',
  },
  metronome: {
    refuses: 'HTTP 400 for the whole request when one event is more than 34 days old or more than 24 hours ahead, has no transaction_id or one over 128 characters, or the body is not a bare array',
    accepts: 'A repeated transaction_id (200; Metronome drops it), an unknown customer_id or event_type (Metronome matches events to customers and metrics afterwards)',
    notSimulated: 'The exact wording of Metronome\'s error body; requests over 100 events',
    basis: 'verified',
    note: 'The age, future and length limits and the accepted repeat are as measured in a Metronome sandbox (docs/metronome-verification.md, 2026-12-09). The 400 for a missing transaction_id and for a body that is not an array follows Metronome\'s API reference, where both are required, and was not measured.',
  },
  lago: {
    refuses: 'HTTP 422 for the whole request when a transaction_id repeats one the subscription already has (value_already_exist) or a timestamp is not unix seconds (invalid_format)',
    accepts: 'An unknown subscription or billable metric and a non-numeric value (200; Lago never bills them)',
    notSimulated: 'A Lago set up with the ClickHouse event store, which does not refuse repeats; anything about customers, subscriptions or plans',
    basis: 'verified',
    note: 'As a Lago v1.57.0 run locally answered (docs/open-source-verification.md, 2026-12-01); Lago Cloud was not measured. A batch holding a repeat beside new events was not run as one request: its refusal follows from the two measured rules.',
  },
  orb: {
    refuses: 'HTTP 400 listing each failing event under validation_failed: a timestamp more than 5 minutes ahead or a missing idempotency_key',
    accepts: 'A repeated idempotency_key (200; counted once), an event outside the grace period (Orb\'s limit is set per account)',
    notSimulated: 'Whether Orb keeps the valid events of a request it answers 400 (not documented; the recorder and the model keep them); debug mode; the backfill API',
    basis: 'docs',
    note: 'From Orb\'s documentation only: no reply here was measured against Orb.',
  },
  openmeter: {
    refuses: 'Nothing: every request is answered 204',
    accepts: 'Duplicates and malformed events (OpenMeter answers 204 and drops them afterwards)',
    notSimulated: 'The 400 OpenMeter gives a request that does not parse as CloudEvents',
    basis: 'source',
    note: `Read in ${OPENMETER_SRC}; not run.`,
  },
  polar: {
    refuses: 'HTTP 422 for the whole request when a timestamp is more than 5 seconds ahead, has no time zone, or the body has no events list',
    accepts: 'A repeated external_id (200, counted under "duplicates"), an unknown customer',
    notSimulated: 'Polar\'s other validation rules (metadata limits, customer lookups)',
    basis: 'source',
    note: `Read in ${POLAR_SRC}; not run.`,
  },
};

export function providerMatrix(id: ProviderId): ProviderMatrix {
  return PROVIDER_MATRIX.find((p) => p.id === id)!;
}

/** Counts per basis, across every fact: for the docs page's summary. */
export function basisCounts(): Record<Basis, number> {
  const out = Object.fromEntries(BASES.map((b) => [b, 0])) as Record<Basis, number>;
  for (const p of PROVIDER_MATRIX) for (const f of Object.values(p.facts)) out[f!.basis]++;
  return out;
}

/** Disagreements between the matrix and the meter profiles; empty when they match. */
export function matrixDrift(): string[] {
  const out: string[] = [];
  for (const p of PROVIDER_MATRIX) {
    const profile = (METER_PROFILES as Record<string, Omit<MeterConfig, 'eventName'>>)[p.id];
    if (p.modelled !== Boolean(profile)) out.push(`${p.id}: modelled is ${p.modelled} but a profile ${profile ? 'exists' : 'is missing'}`);
    if (!profile) continue;
    for (const [b, field] of Object.entries(BEHAVIOR_FIELD) as [Behavior, keyof Omit<MeterConfig, 'eventName'>][]) {
      const fact = p.facts[b];
      if (!fact) { out.push(`${p.id}: no fact for ${b}`); continue; }
      const modelled = profile[field] ?? (typeof fact.model === 'boolean' ? false : profile[field]);
      if (fact.model !== modelled) out.push(`${p.id}.${b}: matrix says ${String(fact.model)}, METER_PROFILES.${p.id}.${field} is ${String(profile[field])}`);
    }
  }
  return out;
}

/** Plain-text matrix for the terminal: one provider in full, or a one-line-per-provider overview. */
/** When each provider was last checked against the real thing (a sandbox, test mode, or a running instance). */
export const LAST_CHECKED: Partial<Record<ProviderId, { on: string; how: string }>> = {
  stripe: { on: '2026-12-09', how: 'test mode: probe (15 cases) and live contract checks; scan, error reports, drafts and price changes on test clocks on 2026-12-05' },
  metronome: { on: '2026-12-09', how: 'sandbox: ingest probe (9 rules) and live contract checks; late events, tiers, rate change and two meters on 2026-12-03' },
  lago: { on: '2026-12-09', how: 'v1.57.0 run locally: event rules (identifier length and scope, corrections, late usage), live contract checks; usage, invoices, graduated and package charges on 2026-12-03' },
};
/** Older than this, a check is shown as due again: providers change their APIs. */
export const STALE_AFTER_DAYS = 90;

export function formatProviderMatrix(id?: ProviderId, now: Date = new Date()): string {
  const checked = (p: ProviderId) => {
    const c = LAST_CHECKED[p];
    if (!c) return 'never checked against the real provider';
    const days = Math.floor((now.getTime() - Date.parse(`${c.on}T00:00:00Z`)) / 86_400_000);
    return `last checked ${c.on}${days > STALE_AFTER_DAYS ? ` (${days} days ago: due again, run \`npm run test:live\`)` : ''}`;
  };
  const tag = (b: Basis) => `[${BASIS_LABEL[b].toLowerCase()}]`;
  if (!id) {
    const lines = PROVIDER_MATRIX.map((p) => {
      const n: Partial<Record<Basis, number>> = {};
      for (const f of Object.values(p.facts)) n[f!.basis] = (n[f!.basis] ?? 0) + 1;
      const counts = BASES.filter((b) => n[b]).map((b) => `${n[b]} ${BASIS_LABEL[b].toLowerCase()}`).join(', ');
      return `  ${p.label.padEnd(10)} ${p.modelled ? 'ingest rules modelled' : 'reads only           '}  ${counts}; ${checked(p.id)}`;
    });
    return `What Kirbege knows about each provider, and how it knows it:\n\n${lines.join('\n')}\n\n${BASES.map((b) => `  ${BASIS_LABEL[b].padEnd(12)} ${BASIS_MEANING[b]}`).join('\n')}\n\nDetails: kirbege providers <name>\n`;
  }
  const p = providerMatrix(id);
  const out = [`${p.label}${p.modelled ? `: ingest rules modelled (meter.profile: ${p.id})` : ': reads only; ingest rules not modelled'}`, `${checked(p.id)[0]!.toUpperCase()}${checked(p.id).slice(1)}${LAST_CHECKED[p.id] ? `: ${LAST_CHECKED[p.id]!.how}` : ''}.`, ''];
  for (const b of BEHAVIORS) {
    const f = p.facts[b];
    if (!f) continue;
    out.push(`${BEHAVIOR_LABEL[b]} ${tag(f.basis)}`, `  ${f.value}`);
    if (f.note) out.push(`  ${f.note}`);
    if (f.ref) out.push(`  ${f.ref}`);
  }
  const reply = (RECORDER_REPLIES as Partial<Record<ProviderId, RecorderReply>>)[id];
  if (reply) {
    out.push(`What the recorder answers in its place ${tag(reply.basis)}`, `  Refuses: ${reply.refuses}`, `  Accepts: ${reply.accepts}`, `  Not simulated: ${reply.notSimulated}`, `  ${reply.note}`);
  }
  return `${out.join('\n')}\n`;
}

export type { MeterProfile };
