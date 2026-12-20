/**
 * Customer mapping: applications record usage under their own IDs (user, account, workspace), while Stripe knows
 * `cus_...` and Metronome its own IDs or ingest aliases. A map translates the provider's side into the
 * application's IDs, so every finding speaks the team's language. It is a CSV (app ID, provider ID) or, for Stripe,
 * a metadata key on the Stripe customer (see packages/stripe).
 */
import { ConfigError } from './config.js';
import { parseCustomerCsv } from './customer-csv.js';

export interface CustomerMap {
  /** application ID → provider customer ID */
  toProvider: Map<string, string>;
  /** provider customer ID → application ID */
  toApp: Map<string, string>;
  /** Display names by application ID, when the map has a name column. Never sent anywhere. */
  names?: Map<string, string>;
  /**
   * Your customers the map lists with no provider ID (an account never set up for billing): they are mapped to
   * nothing, so their usage is reported as having no billing customer.
   */
  withoutProvider?: string[];
  source: string;
}

/** Your own ID's column: the names a usage export's customer column goes by (reconcile.ts), less the provider's own. */
const APP_KEYS = ['customer', 'app_customer', 'app_customer_id', 'customer_id', 'account_id', 'user_id', 'workspace_id', 'org_id', 'team_id', 'tenant', 'tenant_id'];
/**
 * An accounts table exported as it is names your ID `id`. It is read as yours only when no column has one of the names
 * above, and never as the provider's: which of two bare IDs is whose cannot be told from the header.
 */
const BARE_ID = 'id';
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
  const { header, rows } = parseCustomerCsv(text, source);
  const named = header.findIndex((h) => APP_KEYS.includes(h));
  const ai = named >= 0 ? named : header.indexOf(BARE_ID);
  const pi = header.findIndex((h) => PROVIDER_KEYS.includes(h));
  if (ai < 0 || pi < 0) {
    throw new ConfigError(`${source}: needs a header with your ID (one of ${APP_KEYS.join(', ')}, or ${BARE_ID}) and the provider's (one of ${PROVIDER_KEYS.join(', ')}). Its header is: ${header.join(', ')}`);
  }
  const ni = header.findIndex((h) => ['name', 'customer_name', 'account_name'].includes(h));
  const names = new Map<string, string>();
  const withoutProvider: string[] = [];
  const pairs: [string, string][] = rows.flatMap((cells, i): [string, string][] => {
    // A provider ID with no ID of yours cannot be placed, and is refused. Your ID with no provider ID is an account
    // that is not billed there: a database export of the pairs holds such rows, and they are no reason to stop.
    if (!cells[ai]) throw new ConfigError(`${source}: row ${i + 1} has no ${header[ai]}`);
    if (ni >= 0 && cells[ni]) names.set(cells[ai]!, cells[ni]!);
    if (!cells[pi]) { withoutProvider.push(cells[ai]!); return []; }
    return [[cells[ai]!, cells[pi]!]];
  });
  const map = customerMapFrom(pairs, source);
  for (const app of withoutProvider) {
    if (map.toProvider.has(app)) throw new ConfigError(`${source}: ${app} is mapped to ${map.toProvider.get(app)} on one row and to nothing on another`);
  }
  return { ...map, ...(names.size ? { names } : {}), ...(withoutProvider.length ? { withoutProvider: [...new Set(withoutProvider)] } : {}) };
}

/** Translates a provider customer ID to the application's, leaving unknown ones as they are. */
export const appCustomer = (map: CustomerMap | undefined, providerId: string): string => map?.toApp.get(providerId) ?? providerId;
