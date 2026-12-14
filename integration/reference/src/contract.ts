/**
 * The synthetic commercial contract: what each meter counts, what it costs, and which Stripe test-mode objects stand
 * for it. This is input data, written once. The oracle prices it with its own arithmetic (oracle/pricing.ts),
 * Kirbege reads it as a plan in its config (kirbege-run.ts renders that YAML), and the simulated provider
 * builds its test-mode prices from it.
 */
import type { MeterId, SourceApp } from './model.js';

export interface Tier {
  /** Inclusive upper bound in units, or null for the last tier. */
  upTo: number | null;
  unitPrice: string;
}

export type PriceSpec =
  | { model: 'per_unit'; unitPrice: string }
  /** Each tier prices the units that fall in it (Stripe tiers_mode=graduated). */
  | { model: 'graduated'; tiers: Tier[] }
  /** The tier holding the total prices every unit (Stripe tiers_mode=volume). */
  | { model: 'volume'; tiers: Tier[] };

export interface MeterContract {
  id: MeterId;
  source: SourceApp;
  unit: string;
  /** The Stripe meter's event_name. */
  eventName: string;
  stripeMeter: string;
  stripePrice: string;
  price: PriceSpec;
}

export const CURRENCY = 'usd';

export const CONTRACT: Record<MeterId, MeterContract> = {
  posthog_events: {
    id: 'posthog_events', source: 'posthog', unit: 'events', eventName: 'ref_posthog_events',
    stripeMeter: 'mtr_ref_posthog_events', stripePrice: 'price_ref_posthog_events',
    price: { model: 'per_unit', unitPrice: '0.01' },
  },
  posthog_api_requests: {
    id: 'posthog_api_requests', source: 'posthog', unit: 'API requests', eventName: 'ref_posthog_api_requests',
    stripeMeter: 'mtr_ref_posthog_api', stripePrice: 'price_ref_posthog_api',
    price: { model: 'graduated', tiers: [{ upTo: 100, unitPrice: '0' }, { upTo: 500, unitPrice: '0.02' }, { upTo: null, unitPrice: '0.01' }] },
  },
  trigger_task_runs: {
    id: 'trigger_task_runs', source: 'triggerdev', unit: 'task runs', eventName: 'ref_trigger_task_runs',
    stripeMeter: 'mtr_ref_trigger_runs', stripePrice: 'price_ref_trigger_runs',
    price: { model: 'volume', tiers: [{ upTo: 100, unitPrice: '0.10' }, { upTo: 250, unitPrice: '0.08' }, { upTo: null, unitPrice: '0.05' }] },
  },
  trigger_compute_seconds: {
    id: 'trigger_compute_seconds', source: 'triggerdev', unit: 'compute seconds', eventName: 'ref_trigger_compute_seconds',
    stripeMeter: 'mtr_ref_trigger_compute', stripePrice: 'price_ref_trigger_compute',
    price: { model: 'per_unit', unitPrice: '0.0004' },
  },
  questdb_rows_ingested: {
    id: 'questdb_rows_ingested', source: 'questdb', unit: 'rows', eventName: 'ref_questdb_rows',
    stripeMeter: 'mtr_ref_questdb_rows', stripePrice: 'price_ref_questdb_rows',
    price: { model: 'graduated', tiers: [{ upTo: 10000, unitPrice: '0.001' }, { upTo: null, unitPrice: '0.0005' }] },
  },
  questdb_storage_gb_hours: {
    id: 'questdb_storage_gb_hours', source: 'questdb', unit: 'GB-hours', eventName: 'ref_questdb_storage',
    stripeMeter: 'mtr_ref_questdb_storage', stripePrice: 'price_ref_questdb_storage',
    price: { model: 'per_unit', unitPrice: '0.002' },
  },
};

/** One Stripe subscription per customer and application; its invoice carries one usage line per meter of the app. */
export const SUBSCRIPTION_METERS: Record<SourceApp, MeterId[]> = {
  posthog: ['posthog_events', 'posthog_api_requests'],
  triggerdev: ['trigger_task_runs', 'trigger_compute_seconds'],
  questdb: ['questdb_rows_ingested', 'questdb_storage_gb_hours'],
};

/** Prepaid credit applies to the PostHog subscription's invoice (Stripe customer credit balance). */
export const CREDIT_APP: SourceApp = 'posthog';
