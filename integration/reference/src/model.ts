/**
 * The shared vocabulary of the reference workloads: the canonical usage event every generator emits, the
 * synthetic customers, and the reconciliation period. Everything here is synthetic test data; none of it describes a
 * real customer or real revenue.
 */

/** The open-source applications the workloads stand for. */
export type SourceApp = 'posthog' | 'triggerdev' | 'questdb';

/** The billable meters, one per kind of usage the brief asks for. */
export type MeterId =
  | 'posthog_events' // event ingestion
  | 'posthog_api_requests' // API requests
  | 'trigger_task_runs' // background task execution
  | 'trigger_compute_seconds' // compute duration
  | 'questdb_rows_ingested' // database ingestion
  | 'questdb_storage_gb_hours'; // storage consumption

export const METERS: MeterId[] = ['posthog_events', 'posthog_api_requests', 'trigger_task_runs', 'trigger_compute_seconds', 'questdb_rows_ingested', 'questdb_storage_gb_hours'];

/**
 * One usage event, as the application emits it onto its usage bus. Delivery is at least once: a retried emission has a
 * new `eventId` and the same `idempotencyKey`, and must be billed once.
 */
export interface UsageEvent {
  /** Unique per emission. */
  eventId: string;
  /** The application's account ID (acct_...), not the billing provider's. */
  customerId: string;
  /** The meter it counts towards. */
  eventType: MeterId;
  /** Decimal string; never a float. */
  quantity: string;
  /** When the usage happened (ISO-8601, UTC). */
  timestamp: string;
  /** When the usage bus received it (ISO-8601, UTC). Usually seconds after `timestamp`; late events arrive later. */
  receivedAt: string;
  sourceApp: SourceApp;
  /** Stable across retries of the same usage: the identifier the billing pipeline sends to the provider. */
  idempotencyKey: string;
  /** False for usage the contract does not bill (internal traffic, failed task runs). */
  billable: boolean;
}

export interface Customer {
  /** The application's ID. */
  account: string;
  name: string;
  /** The Stripe test-mode customer ID the billing pipeline maps it to. */
  stripe: string;
  /** Prepaid credit (major units, USD) on the PostHog subscription at the start of the period, if any. */
  credit?: string;
}

export const CUSTOMERS: Customer[] = [
  { account: 'acct_aurora', name: 'Aurora Analytics (synthetic)', stripe: 'cus_RefAurora01', credit: '1.00' },
  { account: 'acct_basalt', name: 'Basalt Labs (synthetic)', stripe: 'cus_RefBasalt02' },
  { account: 'acct_cobalt', name: 'Cobalt Systems (synthetic)', stripe: 'cus_RefCobalt03' },
  { account: 'acct_dune', name: 'Dune Robotics (synthetic)', stripe: 'cus_RefDune04' },
  { account: 'acct_ember', name: 'Ember Health (synthetic)', stripe: 'cus_RefEmber05', credit: '1.50' },
  { account: 'acct_fjord', name: 'Fjord Maps (synthetic)', stripe: 'cus_RefFjord06' },
];

export const customerByAccount = new Map(CUSTOMERS.map((c) => [c.account, c]));
export const customerByStripe = new Map(CUSTOMERS.map((c) => [c.stripe, c]));

/** The reconciled billing period: November 2026, [start, end). */
export const PERIOD = { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' } as const;
/** When the simulated provider finalizes the period's invoices: one hour after the period ends (Stripe's default grace). */
export const FINALIZED_AT = '2026-12-01T01:00:00Z';
/** The clock every run uses, so reports are reproducible. */
export const NOW = '2026-12-08T00:00:00Z';

export const ms = (iso: string): number => Date.parse(iso);
export const iso = (t: number): string => new Date(t).toISOString().replace('.000Z', 'Z');
