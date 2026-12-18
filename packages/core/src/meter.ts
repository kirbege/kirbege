import { Decimal } from './decimal.js';

const D = Decimal;
type Dec = InstanceType<typeof D>;

/**
 * How the billing platform (or your own pipeline) treats incoming events.
 * Defaults follow Stripe Billing Meters' documented behavior where it is documented;
 * see docs/stripe-verification.md. Values marked UNVERIFIED have not been checked against Stripe yet.
 */
export interface MeterConfig {
  /** Only events with this name count toward the meter. */
  eventName: string;
  /** sum of quantities, count of events, or last quantity in the period (by event timestamp). */
  aggregation: 'sum' | 'count' | 'last';
  /** Window in which a repeated identifier is dropped as a duplicate; null = forever. Stripe: ≥24h rolling. */
  dedupeWindowHours: number | null;
  /** Events whose timestamp is older than this (relative to arrival) are rejected. Stripe: 35 days. */
  maxEventAgeDays: number;
  /** Events whose timestamp is further than this in the future (relative to arrival) are rejected. Stripe: 5 minutes. */
  maxFutureSkewMinutes: number;
  /**
   * Accept negative quantities (usage reversals): they are subtracted. Stripe: verified in test mode
   * (2026-11-30, `kirbege stripe probe`): a -5 event is accepted and subtracted. Default false.
   */
  allowNegative: boolean;
  /** Reject quantities with a fractional part. */
  integerOnly: boolean;
  /**
   * How long after the period ends an event for that period can still arrive and be billed.
   * Stripe: 1 hour by default (the invoice finalization grace period, configurable up to 72 hours). Default 0
   * (anything arriving after period end is "late"); set it to your account's.
   */
  lateArrivalGraceSeconds: number;
  /**
   * Requests are all-or-nothing: if any event in a `batch` fails validation (timestamp unreadable,
   * too old, too far in the future, identifier too long), the provider refuses the whole request,
   * so none of its events are ingested. Metronome: one out-of-range event returns a 400 for the batch.
   */
  batchAtomic: boolean;
  /**
   * A request holding an identifier the provider already has is refused whole: its other events are not ingested
   * either. Lago (Postgres event store), from two rules measured on v1.57.0: a repeated transaction_id gets 422
   * value_already_exist, and one bad event refuses the whole batch. A batch holding a repeat beside new events was
   * not itself run, so this combination is inferred (docs/open-source-verification.md).
   * Default false: a repeat is dropped on its own and the rest of the request counts.
   */
  batchRefusesRepeats?: boolean;
  /** Longest accepted dedupe identifier; null = no limit. Metronome transaction_id: 1-128 characters. */
  maxIdLength: number | null;
  /**
   * When the billable metric (meter) started counting. Events that ARRIVE before it are stored
   * but never counted, and their identifiers are still consumed, so resending them later is
   * deduplicated. Metronome streaming metrics do not backfill. Unset = the meter always existed.
   */
  metricActiveFrom?: string;
  /**
   * How long after an event's arrival it can still be cancelled by a correction (an event with `cancels`);
   * null = the provider has no per-event cancellation. Stripe: meter event adjustments of type "cancel",
   * within 24 hours of receiving the event.
   */
  cancelWindowHours: number | null;
  /**
   * What the provider does with an event that arrives after its period's invoice closed (after the grace):
   * - not_counted: it is in neither the usage total Kirbege reads nor any invoice (Lago: past usage is read from
   *   the invoiced fees). The conservative default for anything not checked.
   * - counted_not_billed: the provider's usage total includes it (by the event's timestamp) but no invoice bills it,
   *   this one or the next. Stripe (verified 2026-12-03), OpenMeter (source).
   * - billed_next_period: counted by timestamp, and billed on the next invoice: not lost, just later. Polar (source).
   */
  lateEvents: LateEvents;
  /**
   * Identifiers are unique across all of the account's meters, not per meter: an event for another meter in the send
   * log takes its identifier, and a later event of this meter that repeats it is dropped. Stripe and Metronome
   * document account-wide identifiers; Stripe's is verified with `kirbege stripe probe`, across customers of one
   * meter (2026-11-30) and across two meters (2026-12-09); Metronome's across two billable metrics in a sandbox
   * (2026-12-09). Default false: identifiers
   * are compared within this meter only.
   */
  identifiersAcrossMeters?: boolean;
  /**
   * The meter keeps ONE event for each customer in each UTC hour or day (by the event's timestamp) and counts only
   * that one: the event that ARRIVED last, whatever its timestamp inside the window. The windows' kept values are
   * then added up. Stripe: a meter's `event_time_window`, for senders that report each hour's or day's total.
   * Measured in test mode on 2026-12-12 (docs/stripe-verification.md): on a `sum` meter with a day window, events of
   * 3, 4 and 5 in one day came to 5 (12 without a window); an event of 1000 sent afterwards with an earlier timestamp
   * in the same day made it 1000. Stripe accepts the setting on `sum` meters only (refused for `count` and `last`).
   * A finalized invoice bills what such a meter counted, and an event that arrives afterwards for a window it billed
   * replaces the value in the meter and reaches no invoice (measured with test clocks, same document).
   * Unset: every event counts.
   */
  eventTimeWindow?: 'hour' | 'day';
}

export type LateEvents = 'not_counted' | 'counted_not_billed' | 'billed_next_period';

export const DEFAULT_METER: Omit<MeterConfig, 'eventName'> = {
  aggregation: 'sum',
  dedupeWindowHours: 24,
  maxEventAgeDays: 35,
  maxFutureSkewMinutes: 5,
  allowNegative: false,
  integerOnly: false,
  lateArrivalGraceSeconds: 0,
  batchAtomic: false,
  maxIdLength: null,
  cancelWindowHours: null,
  lateEvents: 'not_counted',
};

/** Providers whose ingest rules Kirbege models. Chargebee is not here: its rules can't be checked against source. */
export const METER_PROFILE_NAMES = ['stripe', 'metronome', 'lago', 'orb', 'openmeter', 'polar'] as const;
export type MeterProfile = (typeof METER_PROFILE_NAMES)[number];

/**
 * Provider defaults. Only documented behavior is encoded; anything else falls back to DEFAULT_METER.
 * - stripe: identifier unique for a rolling >=24h; events up to 35 days old; 5 minutes future skew;
 *   negative values subtracted. Verified in test mode on 2026-11-30 with `kirbege stripe probe`:
 *   identifiers account-wide and first value kept, the 35-day and 5-minute limits exact, decimals and
 *   negatives accepted. The 24h window length itself is not verified (it needs a 24h wait).
 *   https://docs.stripe.com/billing/subscriptions/usage-based/recording-usage-api
 *   Cancellations (meter event adjustments) within 24 hours of receipt, from Stripe's docs: that a cancellation
 *   removes the event is verified in test mode (2026-12-09), the 24-hour limit is not.
 *   https://docs.stripe.com/api/billing/meter-event-adjustment
 *   The identifier is at most 100 characters: verified in test mode on 2026-12-09 (100 accepted, 101 refused), as
 *   is an identifier already used on another meter being refused (identifiersAcrossMeters).
 *   Invoices finalize 1 hour after the period ends by default (the finalization grace period, up to 72 hours in
 *   Billing settings); usage that arrives later is in meter summaries but on no invoice. Set
 *   lateArrivalGraceSeconds to your account's grace. https://docs.stripe.com/billing/subscriptions/usage-based/configure-grace-period
 * Late events (lateEvents, after the invoice closes): Stripe's meter summaries count them and no invoice bills them,
 *   verified 2026-12-03 (docs/stripe-verification.md). OpenMeter's meter query counts every event by its time, and an
 *   invoice's quantities are snapshotted once, when it is created after the collection period (default PT1H,
 *   billing/defaults.go), then immutable (openmeter/billing, b39e088). Polar turns events into billing entries as they
 *   are ingested and links every pending entry dated before the cycle's cutoff to the next cycle's order
 *   (billing_entry/repository.py, 4dcc4ee): late usage is billed next period. Lago reads closed periods from the
 *   invoiced fees, so a late event is in neither (past_usage_query.rb); verified 2026-12-09 on Lago v1.57.0 (an
 *   event dated inside a period Lago's clock had billed: 200, and the invoice, past_usage and current usage
 *   unchanged). Metronome: a finalized invoice takes no
 *   further usage ("void and regenerate"), and /v1/usage counts the late event: verified 2026-12-03 in a sandbox (a
 *   November event sent after November's invoice finalized: usage 200, invoice 0, December's draft unchanged).
 *   Orb refuses events older than the account's grace at ingest (rejected, not late). Chargebee: stored, "never
 *   invoiced unless the invoice is regenerated" (no profile).
 * - metronome: transaction_id deduplicated for 34 days; events backdated up to 34 days; timestamps
 *   more than 24 hours in the future rejected; transaction_id 1-128 characters; one out-of-range
 *   event fails the whole ingest request. Verified in a sandbox on 2026-12-09 (scripts/verify/metronome-probe.mjs):
 *   128 characters accepted and 129 refused, 23 hours ahead accepted and 25 refused, a transaction_id used for one
 *   billable metric dropped for another (identifiersAcrossMeters), and a negative value subtracted by a sum metric
 *   (allowNegative; until then the profile refused negatives, which Metronome's documentation does not mention).
 *   https://docs.metronome.com/api-reference/usage/ingest-events
 *   https://docs.metronome.com/guides/events/send-usage-events
 *   https://github.com/Metronome-Industries/ai (skills/metronome-best-practices/references/events.md)
 *   Usage invoices finalize after a grace period of 24 hours by default, customizable through support
 *   (docs.metronome.com, how-invoicing-works).
 * - lago: transaction_id (with the subscription) is never billed twice; with Lago's Postgres event store the
 *   first copy stands and repeats are refused. Batches are all-or-nothing. Future-dated events count. Lago
 *   documents no age limit here. Verified on a real Lago v1.57.0 (2026-12-01): repeats refused with 422
 *   (value_already_exist) and the first value kept; the same transaction_id on another subscription accepted;
 *   one bad event refuses the whole batch; events 7 days ahead and from 2020 accepted; negative values
 *   subtracted and decimals summed; timestamps must be unix seconds (an ISO string is refused, 422
 *   invalid_format). Accepted with 200 but never billed: an unknown subscription or metric code, and a missing
 *   or non-numeric value (counted as 0). Verified on the same Lago on 2026-12-09: a 100,000-character
 *   transaction_id is accepted; the same transaction_id on a second metric of one subscription is refused (422),
 *   which this profile does not model (it compares identifiers within each meter); a sent event cannot be changed
 *   or deleted (404). Caution: with Lago's ClickHouse store the LATEST copy replaces the earlier one
 *   (and the key includes the timestamp), which this profile does not model.
 *   https://getlago.com/docs/guide/events/ingesting-usage
 * - orb: exactly one event per idempotency_key; timestamps at most 5 minutes in the future; events older than the
 *   account's grace period fail validation and need a backfill: 12 hours as documented, set account-wide. The
 *   profile does NOT refuse them (3650 days): set maxEventAgeDays to yours (0.5 for 12 hours). Keys are remembered
 *   for at least the grace period. Numeric properties may be negative. Usage invoices are issued 12 hours after
 *   the period ends by default. All from Orb's docs, read 2026-12-09; none measured.
 *   https://docs.withorb.com/api-reference/event/ingest-events
 *   https://docs.withorb.com/events-and-metrics/reporting-errors
 *   https://docs.withorb.com/invoicing/invoice-issuance
 * - openmeter: CloudEvents; deduplicated on id together with source. Read from openmeterio/openmeter @ b39e088:
 *   the key is namespace-source-id (dedupe/dedupe.go); duplicates are dropped silently (the request still gets
 *   204); the Redis deduplicator remembers keys for 24 hours by default (app/config/sink.go). Self-hosted
 *   OpenMeter ships with deduplication OFF (dedupe.enabled: false): there, set dedupeWindowHours: 0. No age or
 *   future limit at ingest; an event without a time is dated on arrival; values are summed as numbers
 *   (negatives subtract; a non-numeric value is ignored); a request that does not parse is refused whole (400).
 * - polar: deduplicated on external_id per organization, forever (a unique index, insert ON CONFLICT DO
 *   NOTHING), and an event without external_id is never deduplicated. Timestamps more than 5 SECONDS ahead of
 *   Polar's clock are refused, and a refusal refuses the whole request (422). No age limit; no timestamp means
 *   now; values are summed as Numeric (negatives subtract). Read from polarsource/polar @ 4dcc4ee
 *   (server/polar/event/schemas.py, service.py, repository.py; models/event.py).
 */
export const METER_PROFILES: Record<MeterProfile, Omit<MeterConfig, 'eventName'>> = {
  stripe: { ...DEFAULT_METER, allowNegative: true, maxIdLength: 100, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed', identifiersAcrossMeters: true },
  metronome: { ...DEFAULT_METER, identifiersAcrossMeters: true, allowNegative: true, dedupeWindowHours: 34 * 24, maxEventAgeDays: 34, maxFutureSkewMinutes: 24 * 60, batchAtomic: true, maxIdLength: 128, lateArrivalGraceSeconds: 24 * 3600, lateEvents: 'counted_not_billed' },
  lago: { ...DEFAULT_METER, dedupeWindowHours: null, maxEventAgeDays: 3650, maxFutureSkewMinutes: 365 * 24 * 60, batchAtomic: true, batchRefusesRepeats: true, allowNegative: true },
  orb: { ...DEFAULT_METER, dedupeWindowHours: null, maxEventAgeDays: 3650, maxFutureSkewMinutes: 5, allowNegative: true, lateArrivalGraceSeconds: 12 * 3600 },
  openmeter: { ...DEFAULT_METER, dedupeWindowHours: 24, maxEventAgeDays: 3650, maxFutureSkewMinutes: 365 * 24 * 60, batchAtomic: true, allowNegative: true, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' },
  polar: { ...DEFAULT_METER, dedupeWindowHours: null, maxEventAgeDays: 3650, maxFutureSkewMinutes: 5 / 60, batchAtomic: true, allowNegative: true, lateEvents: 'billed_next_period' },
};

export interface UsageEvent {
  /** Your event ID. Used as the dedupe identifier unless idempotencyKey is set. */
  id: string;
  eventName: string;
  customerId: string;
  quantity: string | number;
  /** When the usage happened. ISO-8601 with timezone (Z or ±hh:mm). */
  timestamp: string;
  /** When the platform received it. Defaults to timestamp. Arrival order drives deduplication. */
  receivedAt?: string;
  /** Dedupe identifier (Stripe: `identifier`). Retries must reuse it. */
  idempotencyKey?: string;
  /** Events sent in the same ingest request share a batch label (see MeterConfig.batchAtomic). */
  batch?: string;
  /**
   * A correction, not usage: cancels the earlier event with this identifier (Stripe: a meter event
   * adjustment of type "cancel"). Its quantity and customer are ignored.
   */
  cancels?: string;
  metadata?: Record<string, unknown>;
}

export interface BillingPeriod {
  /** Inclusive. */
  start: string;
  /** Exclusive: an event exactly at `end` belongs to the next period. */
  end: string;
}

export type RejectReason =
  | 'invalid_timestamp'
  | 'wrong_event_name'
  | 'invalid_quantity'
  | 'negative_quantity'
  | 'non_integer_quantity'
  | 'too_old'
  | 'too_far_in_future'
  | 'invalid_id'
  | 'batch_rejected'
  | 'no_billable_metric'
  | 'cancel_not_supported'
  | 'cancel_target_missing'
  | 'cancel_too_late';

/** `cancelled`: usage removed by a later correction. `adjustment`: the correction itself (not usage). */
/** `superseded`: accepted, and replaced by a later event in the same hour or day of a meter with `eventTimeWindow`. */
export type EventStatus = 'counted' | 'duplicate' | 'rejected' | 'outside_period' | 'late' | 'cancelled' | 'adjustment' | 'superseded';

export interface EventOutcome {
  eventId: string;
  customerId: string;
  status: EventStatus;
  reason?: RejectReason | 'before_period' | 'after_period';
  /** For duplicates: the event whose identifier this one repeated. */
  duplicateOf?: string;
  /** For duplicates: set when the earlier event with this identifier belonged to a DIFFERENT customer. */
  duplicateOfCustomer?: string;
  /** For cancelled events: the correction that cancelled it. For adjustments: the event it cancelled. */
  cancelledBy?: string;
  cancelled?: string;
  /** For superseded events: the event the meter kept for the same window. */
  supersededBy?: string;
  /** Counted although it reused an identifier, because the dedupe window had expired. */
  dedupeWindowExpiredFor?: string;
  message: string;
}

export interface MeterResult {
  /** In input order. */
  outcomes: EventOutcome[];
  /** Aggregated usage per customer (only customers with counted events), sorted by customer ID. */
  usageByCustomer: Record<string, string>;
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/i;
const DECIMAL_RE = /^-?\d+(\.\d+)?$/;

const daysInMonth = (y: number, m: number): number => [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;

/**
 * Parse an ISO-8601 timestamp to epoch milliseconds, or null if invalid.
 * A timezone is required so results never depend on the host's local time, and calendar fields
 * are validated: Date.parse silently rolls "2026-02-30" over to March 2, which would bill
 * corrupt timestamps into the wrong period.
 */
export function parseTimestamp(value: string): number | null {
  if (typeof value !== 'string') return null;
  const fast = parseUtcSeconds(value);
  if (fast !== undefined) return fast;
  const m = ISO_RE.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, sec, , tz, , oh, om] = m;
  const year = Number(y), month = Number(mo), day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  if (Number(h) > 23 || Number(mi) > 59 || Number(sec ?? 0) > 59) return null;
  if (tz!.toUpperCase() !== 'Z' && (Number(oh) > 14 || Number(om) > 59)) return null;
  const ms = Date.parse(value.trim());
  return Number.isNaN(ms) ? null : ms;
}

/**
 * When a row of the application's own records happened, in epoch milliseconds: ISO-8601 with a timezone, or unix seconds.
 * Null for anything else. One reading, shared by everything that takes a ledger's rows, so a row the engine counts in the
 * period is in it everywhere. Digits are seconds only where they can be (9 to 11 of them, 1973 to 5138): 13 are
 * milliseconds, and read as seconds they are a date past the year 50000, so the row was left out without a word
 * (2026-12-16 review); a date written 20260115 would be a day in 1970.
 */
export function ledgerTime(t: string): number | null {
  return parseTimestamp(t) ?? (/^\d{9,11}$/.test(t) ? Number(t) * 1000 : null);
}

/** Why `ledgerTime` cannot read a time, as a sentence for an error. */
export function ledgerTimeProblem(t: string): string {
  return /^\d{13}$/.test(t)
    ? `ledger timestamp "${t}" looks like milliseconds; use ISO-8601 with a timezone, or unix seconds`
    : `ledger timestamp "${t}" is neither ISO-8601 with a timezone nor unix seconds`;
}

/**
 * The common case, "2026-01-15T12:00:00Z", without a regular expression: reconciling millions of rows reads
 * each timestamp several times. undefined when the value has any other shape (the full parser decides).
 */
function parseUtcSeconds(v: string): number | null | undefined {
  if (v.length !== 20 || v.charCodeAt(19) !== 90 /* Z */ || v.charCodeAt(4) !== 45 || v.charCodeAt(7) !== 45 || v.charCodeAt(10) !== 84 /* T */ || v.charCodeAt(13) !== 58 || v.charCodeAt(16) !== 58) return undefined;
  const n = (i: number, len: number) => {
    let x = 0;
    for (let k = i; k < i + len; k++) { const c = v.charCodeAt(k) - 48; if (c < 0 || c > 9) return -1; x = x * 10 + c; }
    return x;
  };
  const year = n(0, 4), month = n(5, 2), day = n(8, 2), h = n(11, 2), mi = n(14, 2), sec = n(17, 2);
  if (year < 100 || month < 0 || day < 0 || h < 0 || mi < 0 || sec < 0) return undefined; // Date.UTC reads years below 100 as 19xx
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) || h > 23 || mi > 59 || sec > 59) return null;
  return Date.UTC(year, month - 1, day, h, mi, sec);
}

const HOUR = 3_600_000;
/** "45min", "6h", "40 days": whichever a person reads fastest. */
const fmtHours = (ms: number): string =>
  ms < HOUR ? `${Math.round(ms / 60_000)}min`
    : ms < 48 * HOUR ? `${(ms / HOUR).toFixed(1).replace(/\.0$/, '')}h`
    : `${(ms / (24 * HOUR)).toFixed(1).replace(/\.0$/, '')} days`;

/**
 * What the provider checks when a request arrives, before it ingests anything: the timestamp is readable and in
 * range for the arrival time, and the identifier is not too long. Null when the event passes. The model applies it
 * to every event, and the recorder answers a request with it, so a reply and a bill never disagree.
 */
export function arrivalError(meter: Pick<MeterConfig, 'maxIdLength' | 'maxEventAgeDays' | 'maxFutureSkewMinutes'>, e: Pick<UsageEvent, 'id' | 'idempotencyKey' | 'timestamp' | 'cancels'>, ts: number | null, rcv: number | null): [RejectReason, string] | null {
  if (ts === null || rcv === null) {
    // A recording puts text in place of a timestamp the provider would not take, or of a body it could not read
    // (recorded.ts): the text starts with one of these marks and carries what the message needs.
    const after = (mark: string) => (e.timestamp.startsWith(mark) ? e.timestamp.slice(mark.length) : null);
    const unreadable = after('unreadable request: ');
    if (unreadable !== null) return ['batch_rejected', `the request could not be read as usage events, so nothing in it was counted: ${unreadable}`];
    const lagoRaw = after('not unix seconds: ');
    if (lagoRaw !== null) return ['invalid_timestamp', `Lago takes timestamps in unix seconds only and refuses "${lagoRaw}"`];
    const stripeRaw = after('Stripe: not unix seconds: ');
    if (stripeRaw !== null) return ['invalid_timestamp', `Stripe takes timestamps in whole unix seconds only and refuses ${stripeRaw}`];
    if (e.timestamp === '(missing timestamp)') return ['invalid_timestamp', 'the event has no timestamp, and the provider requires one'];
    return ['invalid_timestamp', `timestamp/receivedAt must be ISO-8601 with a timezone (got "${e.timestamp}")`];
  }
  // A recording gives an event that came without an identifier a made-up id (recorded.ts), and the provider never
  // saw that id. Metronome and Orb require theirs, so such an event is refused, as the recorder answers it.
  const missing = e.idempotencyKey === undefined ? /^missing-(transaction-id|idempotency-key):/.exec(e.id) : null;
  if (missing) return ['invalid_id', missing[1] === 'transaction-id' ? 'transaction_id is required (1-128 characters)' : 'idempotency_key is required'];
  // The length limit is on the identifier the app sent: for a cancellation, the one it cancels; for a Stripe event
  // sent without one ("auto:", Stripe makes its own), none. The made-up ids hold a file path and can be any length.
  const key = e.cancels ?? (e.idempotencyKey === undefined && e.id.startsWith('auto:') ? null : e.idempotencyKey ?? e.id);
  if (key !== null && meter.maxIdLength !== null && key.length > meter.maxIdLength) {
    return ['invalid_id', `identifier is ${key.length} characters; limit is ${meter.maxIdLength}`];
  }
  if (rcv - ts > meter.maxEventAgeDays * 24 * HOUR) return ['too_old', `the event was ${fmtHours(rcv - ts)} old when it arrived; the limit is ${meter.maxEventAgeDays} days`];
  if (ts - rcv > meter.maxFutureSkewMinutes * 60_000) {
    return ['too_far_in_future', `timestamp is ${fmtHours(ts - rcv)} ahead of arrival; limit is ${fmtHours(meter.maxFutureSkewMinutes * 60_000)}`];
  }
  return null;
}

/**
 * Apply meter semantics to a batch of events for one billing period.
 * Events are processed in arrival order (receivedAt, then input order) — the order in which
 * a platform would see them — but outcomes are returned in input order.
 */
export function processEvents(meter: MeterConfig, events: UsageEvent[], period: BillingPeriod): MeterResult {
  const periodStart = parseTimestamp(period.start);
  const periodEnd = parseTimestamp(period.end);
  if (periodStart === null || periodEnd === null) {
    throw new Error(`Billing period timestamps must be ISO-8601 with a timezone, got start="${period.start}" end="${period.end}"`);
  }
  if (periodEnd <= periodStart) throw new Error(`Billing period end (${period.end}) must be after start (${period.start})`);
  const cutoff = periodEnd + meter.lateArrivalGraceSeconds * 1000;
  const metricFrom = meter.metricActiveFrom === undefined ? null : parseTimestamp(meter.metricActiveFrom);
  if (meter.metricActiveFrom !== undefined && metricFrom === null) {
    throw new Error(`metricActiveFrom must be ISO-8601 with a timezone, got "${meter.metricActiveFrom}"`);
  }

  const indexed = events.map((e, i) => {
    const ts = parseTimestamp(e.timestamp);
    const rcv = e.receivedAt === undefined ? ts : parseTimestamp(e.receivedAt);
    return { e, i, ts, rcv };
  });
  const arrivalOrder = [...indexed].sort((a, b) => (a.rcv ?? 0) - (b.rcv ?? 0) || a.i - b.i);

  // Request-level validation runs before anything is ingested (see MeterConfig.batchAtomic).
  const validationError = ({ e, ts, rcv }: (typeof indexed)[number]): [RejectReason, string] | null => arrivalError(meter, e, ts, rcv);
  const failedBatches = new Map<string, string>(); // batch -> first offending event ID
  if (meter.batchAtomic) {
    for (const x of indexed) {
      if (x.e.batch !== undefined && !failedBatches.has(x.e.batch) && validationError(x)) failedBatches.set(x.e.batch, x.e.id);
    }
  }

  const byBatch = new Map<string, typeof indexed>();
  if (meter.batchRefusesRepeats) {
    for (const x of indexed) if (x.e.batch !== undefined) byBatch.set(x.e.batch, [...(byBatch.get(x.e.batch) ?? []), x]);
  }
  const repeatChecked = new Set<string>();
  const repeatBatches = new Map<string, string>(); // batch -> the event that repeats a held identifier

  const outcomes: EventOutcome[] = new Array(events.length);
  // Identifiers are account-wide (Stripe identifier, Metronome transaction_id), not per customer.
  // With identifiersAcrossMeters, an event of another meter takes its identifier too (`meter` says which).
  const seen = new Map<string, { eventId: string; customerId: string; receivedAt: number; meter?: string }>();
  const withinDedupe = (prior: { receivedAt: number }, rcv: number) => meter.dedupeWindowHours === null || (meter.dedupeWindowHours > 0 && rcv - prior.receivedAt <= meter.dedupeWindowHours * HOUR);
  const counted: { customerId: string; quantity: Dec; ts: number; rcv: number; i: number; cancelled?: boolean }[] = [];
  // Events of this period that arrived after its cutoff: a meter with a time window still files them by window.
  const lateArrivals: { customerId: string; ts: number; rcv: number; i: number }[] = [];
  // Latest accepted event per identifier, for corrections: its outcome index, arrival, and counted entry.
  const accepted = new Map<string, { i: number; rcv: number; ts: number; entry?: (typeof counted)[number]; cancelled?: boolean }>();

  for (const { e, i, ts, rcv } of arrivalOrder) {
    const base = { eventId: e.id, customerId: e.customerId };
    const reject = (reason: RejectReason, message: string): void => {
      outcomes[i] = { ...base, status: 'rejected', reason, message };
    };

    const invalid = validationError({ e, i, ts, rcv });
    if (invalid) {
      reject(...invalid);
      continue;
    }
    const culprit = e.batch === undefined ? undefined : failedBatches.get(e.batch);
    if (culprit !== undefined) {
      reject('batch_rejected', `the whole request (batch "${e.batch}") was refused because event ${culprit} failed validation; resend the valid events without it`);
      continue;
    }
    if (ts === null || rcv === null) continue; // unreachable: validationError covers it
    if (meter.batchRefusesRepeats && e.batch !== undefined) {
      // Decided once, when the request arrives: does any of its events repeat an identifier the provider holds?
      if (!repeatChecked.has(e.batch)) {
        repeatChecked.add(e.batch);
        const repeat = (byBatch.get(e.batch) ?? []).find((x) => {
          if (x.e.cancels !== undefined || x.rcv === null) return false;
          const held = seen.get(x.e.idempotencyKey ?? x.e.id);
          return held !== undefined && withinDedupe(held, x.rcv);
        });
        if (repeat) repeatBatches.set(e.batch, repeat.e.id);
      }
      const repeat = repeatBatches.get(e.batch);
      const held = seen.get(e.idempotencyKey ?? e.id);
      // The repeat itself is reported as the duplicate it is (below); the events sent with it are refused with it.
      if (repeat !== undefined && !(held !== undefined && withinDedupe(held, rcv))) {
        reject('batch_rejected', `the whole request (batch "${e.batch}") was refused because event ${repeat} repeats an identifier the provider already has; resend the other events without it`);
        continue;
      }
    }
    if (e.eventName !== meter.eventName) {
      if (meter.identifiersAcrossMeters) {
        // Not this meter's, but its identifier is taken account-wide unless an earlier event already holds it.
        const k = e.idempotencyKey ?? e.id;
        const prior = seen.get(k);
        if (!prior || !withinDedupe(prior, rcv)) seen.set(k, { eventId: e.id, customerId: e.customerId, receivedAt: rcv, meter: e.eventName });
      }
      reject('wrong_event_name', `event name "${e.eventName}" does not match meter "${meter.eventName}"`);
      continue;
    }
    if (e.cancels !== undefined) {
      if (meter.cancelWindowHours === null) {
        reject('cancel_not_supported', 'this provider has no per-event cancellation; correct usage with a negative or offsetting event instead');
        continue;
      }
      const target = accepted.get(e.cancels);
      if (!target || target.cancelled) {
        reject('cancel_target_missing', target ? `the event with identifier "${e.cancels}" was already cancelled` : `no accepted event has identifier "${e.cancels}"`);
        continue;
      }
      if (rcv - target.rcv > meter.cancelWindowHours * HOUR) {
        reject('cancel_too_late', `arrived ${fmtHours(rcv - target.rcv)} after the event it cancels; cancellations are accepted within ${meter.cancelWindowHours}h. The usage stays billed: issue a credit instead`);
        continue;
      }
      const targetOutcome = outcomes[target.i]!;
      if (target.entry && target.ts >= periodStart && target.ts < periodEnd && rcv > cutoff) {
        outcomes[i] = { eventId: e.id, customerId: targetOutcome.customerId, status: 'late', message: `cancellation of ${targetOutcome.eventId} arrived after the period's billing cutoff; it cannot change that invoice` };
        continue;
      }
      target.cancelled = true;
      if (target.entry) target.entry.cancelled = true;
      outcomes[target.i] = { ...targetOutcome, status: 'cancelled', cancelledBy: e.id, message: `cancelled by correction ${e.id}` };
      outcomes[i] = { eventId: e.id, customerId: targetOutcome.customerId, status: 'adjustment', cancelled: targetOutcome.eventId, message: `cancels ${targetOutcome.eventId}` };
      continue;
    }
    const qStr = typeof e.quantity === 'number' ? (Number.isFinite(e.quantity) ? String(e.quantity) : '') : String(e.quantity).trim();
    if (!DECIMAL_RE.test(qStr)) {
      reject('invalid_quantity', `quantity "${String(e.quantity)}" is not a decimal number`);
      continue;
    }
    const quantity = new D(qStr);
    if (quantity.isNegative() && !quantity.isZero() && !meter.allowNegative) {
      reject('negative_quantity', `negative quantity ${quantity.toString()} is not allowed by this meter`);
      continue;
    }
    if (meter.integerOnly && !quantity.isInteger()) {
      reject('non_integer_quantity', `quantity ${quantity.toString()} is not a whole number`);
      continue;
    }

    // Deduplication happens before period assignment: identifiers are global, not per period.
    const key = e.idempotencyKey ?? e.id;
    const prior = seen.get(key);
    let windowExpiredFor: string | undefined;
    if (prior) {
      // Inclusive: neither provider documents the boundary instant, and inclusive is the side that
      // cannot double-bill (with Metronome's 34-day dedupe = 34-day max age, no replay is ever counted twice).
      // A window of 0: the provider does not deduplicate at all (self-hosted OpenMeter's default).
      if (withinDedupe(prior, rcv)) {
        const otherCustomer = prior.customerId !== e.customerId;
        outcomes[i] = {
          ...base,
          status: 'duplicate',
          duplicateOf: prior.eventId,
          ...(otherCustomer ? { duplicateOfCustomer: prior.customerId } : {}),
          message: prior.meter !== undefined
            ? `identifier "${key}" was already used by an event for meter "${prior.meter}"${otherCustomer ? ` of customer ${prior.customerId}` : ''}; identifiers are account-wide, so this event was dropped`
            : otherCustomer
              ? `identifier "${key}" was already used by customer ${prior.customerId} (event ${prior.eventId}); this customer's usage was dropped`
              : `identifier "${key}" was already received (event ${prior.eventId}); dropped`,
        };
        continue;
      }
      windowExpiredFor = prior.eventId;
    }
    seen.set(key, { eventId: e.id, customerId: e.customerId, receivedAt: rcv });
    const acceptedEntry: { i: number; rcv: number; ts: number; entry?: (typeof counted)[number] } = { i, rcv, ts };
    accepted.set(key, acceptedEntry);

    if (metricFrom !== null && rcv < metricFrom) {
      // Stored by the provider (its identifier is now taken) but no billable metric counted it.
      reject('no_billable_metric', `arrived before the billable metric existed (${meter.metricActiveFrom}); it is never counted, and resending it with the same identifier is deduplicated`);
      continue;
    }

    if (ts < periodStart || ts >= periodEnd) {
      const before = ts < periodStart;
      outcomes[i] = {
        ...base,
        status: 'outside_period',
        reason: before ? 'before_period' : 'after_period',
        message: before ? 'timestamp is before the billing period start' : 'timestamp is at or after the billing period end (end is exclusive)',
      };
      continue;
    }
    if (rcv > cutoff) {
      outcomes[i] = {
        ...base,
        status: 'late',
        message: `arrived ${fmtHours(rcv - periodEnd)} after the period ended (grace ${meter.lateArrivalGraceSeconds}s); not billed in this period`,
      };
      lateArrivals.push({ customerId: e.customerId, ts, rcv, i });
      continue;
    }

    outcomes[i] = {
      ...base,
      status: 'counted',
      message: windowExpiredFor
        ? meter.dedupeWindowHours === 0
          ? `counted AGAIN: identifier "${key}" repeats event ${windowExpiredFor}, and this provider is set not to deduplicate (dedupeWindowHours: 0)`
          : `counted AGAIN: identifier "${key}" repeats event ${windowExpiredFor} but arrived after the ${meter.dedupeWindowHours}h dedupe window`
        : 'counted',
      ...(windowExpiredFor ? { dedupeWindowExpiredFor: windowExpiredFor } : {}),
    };
    acceptedEntry.entry = { customerId: e.customerId, quantity, ts, rcv, i };
    counted.push(acceptedEntry.entry);
  }

  // A meter with a time window keeps one event per customer and window: the last to arrive (measured, see MeterConfig).
  const superseded = new Set<(typeof counted)[number]>();
  if (meter.eventTimeWindow) {
    const size = meter.eventTimeWindow === 'hour' ? HOUR : 24 * HOUR;
    const kept = new Map<string, (typeof counted)[number]>();
    const windowOf = (c: { customerId: string; ts: number }) => `${c.customerId}\u0000${Math.floor(c.ts / size)}`;
    for (const c of counted) {
      if (c.cancelled) continue;
      const prev = kept.get(windowOf(c));
      if (!prev || c.rcv > prev.rcv || (c.rcv === prev.rcv && c.i > prev.i)) kept.set(windowOf(c), c);
    }
    for (const c of counted) {
      const keeper = c.cancelled ? undefined : kept.get(windowOf(c));
      if (!keeper || keeper === c) continue;
      superseded.add(c);
      const by = outcomes[keeper.i]!.eventId;
      outcomes[c.i] = { ...outcomes[c.i]!, status: 'superseded', supersededBy: by, message: `not counted: this meter keeps one event for each customer and ${meter.eventTimeWindow}, and ${by} arrived after it for the same ${meter.eventTimeWindow}` };
    }
    // An event that arrives after the cutoff for a window the invoice already counted adds no usage of its own: it
    // replaces that window's value in the meter, and the invoice keeps the value it was cut with. Only a late event
    // for a window with nothing in it is usage the invoice missed, and of several, the last to arrive.
    const lateKept = new Map<string, (typeof lateArrivals)[number]>();
    const replaced = (l: (typeof lateArrivals)[number], by: string, onInvoice: boolean) => {
      outcomes[l.i] = {
        ...outcomes[l.i]!, status: 'superseded', supersededBy: by,
        message: onInvoice
          ? `arrived after the period's billing cutoff for a ${meter.eventTimeWindow} this meter had already counted (${by}): it replaces that value in the meter, and the invoice keeps the value it was cut with`
          : `not counted: this meter keeps one event for each customer and ${meter.eventTimeWindow}, and ${by} arrived after it for the same ${meter.eventTimeWindow}`,
      };
    };
    for (const l of lateArrivals) {
      const onTime = kept.get(windowOf(l));
      if (onTime) { replaced(l, outcomes[onTime.i]!.eventId, true); continue; }
      const prev = lateKept.get(windowOf(l));
      if (!prev) { lateKept.set(windowOf(l), l); continue; }
      const [winner, loser] = l.rcv > prev.rcv || (l.rcv === prev.rcv && l.i > prev.i) ? [l, prev] : [prev, l];
      lateKept.set(windowOf(l), winner);
      replaced(loser, outcomes[winner.i]!.eventId, false);
    }
  }

  const byCustomer = new Map<string, typeof counted>();
  for (const c of counted) {
    if (c.cancelled || superseded.has(c)) continue;
    const list = byCustomer.get(c.customerId) ?? [];
    list.push(c);
    byCustomer.set(c.customerId, list);
  }
  const usageByCustomer: Record<string, string> = {};
  for (const customerId of [...byCustomer.keys()].sort()) {
    const list = byCustomer.get(customerId)!;
    let usage: Dec;
    switch (meter.aggregation) {
      case 'sum':
        usage = list.reduce((acc, c) => acc.plus(c.quantity), new D(0));
        break;
      case 'count':
        usage = new D(list.length);
        break;
      case 'last': {
        // Latest event timestamp wins; ties broken by later arrival, then later input position.
        const last = list.reduce((a, b) => (b.ts > a.ts || (b.ts === a.ts && (b.rcv > a.rcv || (b.rcv === a.rcv && b.i > a.i))) ? b : a));
        usage = last.quantity;
        break;
      }
    }
    usageByCustomer[customerId] = usage.toString();
  }

  return { outcomes, usageByCustomer };
}
