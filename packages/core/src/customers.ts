/**
 * Customer mapping: applications record usage under their own IDs (user, account, workspace), while Stripe knows
 * `cus_...` and Metronome its own IDs or ingest aliases. A map translates the provider's side into the
 * application's IDs, so every finding speaks the team's language. It is a CSV (app ID, provider ID) or, for Stripe,
 * a metadata key on the Stripe customer (see packages/stripe).
 */
import { ConfigError } from './config.js';

export interface CustomerMap {
  /** application ID → provider customer ID */
  toProvider: Map<string, string>;
  /** provider customer ID → application ID */
  toApp: Map<string, string>;
  /** Display names by application ID, when the map has a name column. Never sent anywhere. */
  names?: Map<string, string>;
  source: string;
}

const APP_KEYS = ['customer', 'app_customer', 'app_customer_id', 'account_id', 'user_id', 'workspace_id', 'tenant'];
const PROVIDER_KEYS = ['provider_customer', 'provider_customer_id', 'stripe_customer_id', 'stripe_customer', 'metronome_customer_id', 'metronome_customer', 'provider_id'];

/** Builds a map from pairs; an application ID mapped twice, or two application IDs on one provider ID, is an error. */
export function customerMapFrom(pairs: [string, string][], source: string): CustomerMap {
  const toProvider = new Map<string, string>();
  const toApp = new Map<string, string>();
  for (const [app, provider] of pairs) {
    if (toProvider.has(app) && toProvider.get(app) !== provider) throw new ConfigError(`${source}: ${app} is mapped to both ${toProvider.get(app)} and ${provider}`);
    if (toApp.has(provider) && toApp.get(provider) !== app) throw new ConfigError(`${source}: ${provider} is mapped from both ${toApp.get(provider)} and ${app}; findings could not say whose usage it is`);
    toProvider.set(app, provider);
    toApp.set(provider, app);
  }
  return { toProvider, toApp, source };
}

export function parseCustomerMap(text: string, source: string): CustomerMap {
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const header = (rows.shift() ?? '').split(',').map((h) => h.trim().replace(/^"|"$/g, ''));
  const ai = header.findIndex((h) => APP_KEYS.includes(h));
  const pi = header.findIndex((h) => PROVIDER_KEYS.includes(h));
  if (ai < 0 || pi < 0) {
    throw new ConfigError(`${source}: needs a header with your ID (one of ${APP_KEYS.join(', ')}) and the provider's (one of ${PROVIDER_KEYS.join(', ')})`);
  }
  const ni = header.findIndex((h) => ['name', 'customer_name', 'account_name'].includes(h));
  const names = new Map<string, string>();
  const pairs: [string, string][] = rows.map((r, i) => {
    const cells = r.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    if (!cells[ai] || !cells[pi]) throw new ConfigError(`${source}: row ${i + 1} has no ${header[ai]} or ${header[pi]}`);
    if (ni >= 0 && cells[ni]) names.set(cells[ai]!, cells[ni]!);
    return [cells[ai]!, cells[pi]!];
  });
  return { ...customerMapFrom(pairs, source), ...(names.size ? { names } : {}) };
}

/** Translates a provider customer ID to the application's, leaving unknown ones as they are. */
export const appCustomer = (map: CustomerMap | undefined, providerId: string): string => map?.toApp.get(providerId) ?? providerId;
