/**
 * Deterministic fault injection. A scenario is a set of faults; each fault names the customer and meter it breaks,
 * and the events it touches are chosen by a seeded generator, so a scenario is the same on every run.
 *
 * Faults act on the billing side only (the pipeline that sends usage, or the provider's invoice). The application's
 * own records, which Kirbege reads, are never changed: that is what makes them the reference.
 */
import type { MeterId, SourceApp } from './model.js';

export type Fault =
  /** The pipeline never sends these events. */
  | { kind: 'missing_events'; customer: string; meter: MeterId; count: number }
  /** The pipeline resends these events under a new identifier, so the provider counts them twice. */
  | { kind: 'duplicate_events'; customer: string; meter: MeterId; count: number }
  /** The pipeline sends these events with another customer's billing ID. */
  | { kind: 'wrong_customer'; customer: string; meter: MeterId; count: number; to: string }
  /** The provider invoices this meter at a stale unit price. */
  | { kind: 'wrong_price'; customer: string; meter: MeterId; unitPrice: string }
  /** The pipeline sends these events with their quantity multiplied (a unit conversion bug). */
  | { kind: 'wrong_quantity'; customer: string; meter: MeterId; count: number; factor: number }
  /** The provider's invoice does not use the customer's prepaid credit. */
  | { kind: 'missing_credit'; customer: string }
  /** The pipeline sends these events after the invoice has closed. */
  | { kind: 'late_events'; customer: string; meter: MeterId; count: number; sentAt: string }
  /** The provider's invoice carries a one-off charge no contract calls for. */
  | { kind: 'unexpected_charge'; customer: string; app: SourceApp; amountMinor: number; description: string }
  /** The pipeline bills task runs that failed (the contract bills completed runs only). */
  | { kind: 'failed_job_billed'; customer: string; count: number }
  /**
   * After an outage, a backfill replays usage from before `before` at `sentAt`, more than 35 days after it happened:
   * Stripe rejects every event as too old.
   */
  | { kind: 'too_old_backfill'; customer: string; meter: MeterId; count: number; before: string; sentAt: string }
  /** The pipeline host's clock runs fast: events are dated `aheadMinutes` after they are sent, and Stripe rejects them. */
  | { kind: 'clock_skew'; customer: string; meter: MeterId; count: number; aheadMinutes: number }
  /**
   * A run's compute seconds go out under the run event's identifier (a copy-paste bug). Stripe keeps one event per
   * identifier across the whole account, so the compute usage is dropped as a duplicate.
   */
  | { kind: 'shared_identifier'; customer: string; count: number }
  /** The provider's tiered price uses the wrong tiers mode (graduated where the contract says volume, or the reverse). */
  | { kind: 'wrong_tier_mode'; customer: string; meter: MeterId; mode: 'graduated' | 'volume' };

export type FaultKind = Fault['kind'];

/** One fault of each kind, on distinct customers and meters so they can also be injected all at once. */
export const FAULTS: Record<FaultKind, Fault> = {
  missing_events: { kind: 'missing_events', customer: 'acct_basalt', meter: 'posthog_api_requests', count: 12 },
  duplicate_events: { kind: 'duplicate_events', customer: 'acct_cobalt', meter: 'posthog_events', count: 8 },
  wrong_customer: { kind: 'wrong_customer', customer: 'acct_dune', meter: 'questdb_rows_ingested', count: 5, to: 'acct_fjord' },
  wrong_price: { kind: 'wrong_price', customer: 'acct_aurora', meter: 'trigger_compute_seconds', unitPrice: '0.0005' },
  wrong_quantity: { kind: 'wrong_quantity', customer: 'acct_basalt', meter: 'trigger_compute_seconds', count: 3, factor: 1000 },
  missing_credit: { kind: 'missing_credit', customer: 'acct_ember' },
  late_events: { kind: 'late_events', customer: 'acct_cobalt', meter: 'trigger_task_runs', count: 6, sentAt: '2026-12-03T09:00:00Z' },
  unexpected_charge: { kind: 'unexpected_charge', customer: 'acct_dune', app: 'posthog', amountMinor: 2500, description: 'Priority support (one-off)' },
  failed_job_billed: { kind: 'failed_job_billed', customer: 'acct_aurora', count: 5 },
  too_old_backfill: { kind: 'too_old_backfill', customer: 'acct_fjord', meter: 'questdb_storage_gb_hours', count: 4, before: '2026-11-02T00:00:00Z', sentAt: '2026-12-07T06:00:00Z' },
  clock_skew: { kind: 'clock_skew', customer: 'acct_ember', meter: 'questdb_rows_ingested', count: 6, aheadMinutes: 10 },
  shared_identifier: { kind: 'shared_identifier', customer: 'acct_fjord', count: 4 },
  wrong_tier_mode: { kind: 'wrong_tier_mode', customer: 'acct_dune', meter: 'trigger_task_runs', mode: 'graduated' },
};

export interface Scenario {
  id: string;
  title: string;
  faults: Fault[];
  /**
   * What the send log holds. `with_answers` (the default): each request with Stripe's answer, as `kirbege record`
   * writes it (outcome and HTTP status: Stripe answers 400 to a repeated identifier and to an event outside its age
   * limits). `requests_only`: the requests alone, as a pipeline's own log may have them; what the provider did with
   * each one is then predicted by Kirbege's meter model.
   */
  sendLog?: 'with_answers' | 'requests_only';
}

export const SCENARIOS: Scenario[] = [
  { id: 'clean', title: 'Control: no fault injected', faults: [] },
  ...(Object.values(FAULTS).map((f) => ({ id: f.kind, title: `One fault: ${f.kind.replace(/_/g, ' ')}`, faults: [f] }))),
  { id: 'combined', title: 'Every fault at once, on different customers and meters', faults: Object.values(FAULTS) },
  { id: 'clean_requests_only', title: 'Control, with a send log of requests only (no answers from Stripe)', faults: [], sendLog: 'requests_only' },
  { id: 'combined_requests_only', title: 'Every fault at once, with a send log of requests only (no answers from Stripe)', faults: Object.values(FAULTS), sendLog: 'requests_only' },
];
