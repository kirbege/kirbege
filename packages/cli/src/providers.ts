/**
 * The billing providers read through @kirbege/providers, in one table: how to make the client from the
 * environment, which plan field links a plan to the provider, and the two readers. Adding a provider here (and
 * its reader) is all `assure` needs. Stripe and Metronome keep their own paths: they predate this table and
 * have extra features (test-mode keys, customer lookup by ingest alias).
 */
import type { NormalizedInvoice, TestFile } from '@kirbege/core';
import { ConfigError } from '@kirbege/core';
import {
  chargebeeClient, chargebeePlanLinks, fetchChargebeeInvoices, fetchChargebeeUsage, fetchLagoInvoices, fetchLagoUsage, fetchOpenMeterInvoices,
  fetchOpenMeterUsage, fetchOrbInvoices, fetchOrbUsage, fetchPolarInvoices, fetchPolarUsage, lagoClient, lagoPlanLinks, openmeterClient,
  openmeterPlanLinks, orbClient, orbPlanLinks, polarClient, polarPlanLinks, fetchThreescaleInvoices, fetchThreescaleUsage, threescaleClient, threescalePlanLinks, type ClientOptions, type ReadOnlyClient,
} from '@kirbege/providers';

export const GENERIC_PROVIDERS = ['lago', 'orb', 'openmeter', 'polar', 'chargebee', 'threescale'] as const;
export type GenericProvider = (typeof GENERIC_PROVIDERS)[number];

type Env = Record<string, string | undefined>;
type Period = { start: string; end: string };
type UsageResult = { totals: Record<string, string>; byValue: Record<string, Record<string, string>>; warnings: string[]; note?: string; unread?: Record<string, string> };
type InvoiceResult = { invoices: NormalizedInvoice[]; customerPlans: Record<string, string>; warnings: string[] };

interface ProviderEntry {
  label: string;
  /** The environment variables it reads, for messages and docs. */
  env: string;
  client: (env: Env, o: ClientOptions) => ReadOnlyClient;
  /** What on a plan says where its usage is counted (metric, meter or item price). */
  usageLink: (p: TestFile['plans'][string]) => string | undefined;
  linkName: string;
  /** Said next to the usage source in the report, when the provider's "usage" is not a plain count of events
   *  (a reader can say it per run instead, with UsageResult.note). */
  usageNote?: string;
  /** The usage reader can group one metric by a dimension's key (UsageResult.byValue). Without it, dimension
   *  pricing needs a metric, meter or item price of its own per value, read one at a time. */
  groupsUsage: boolean;
  usage: (c: ReadOnlyClient, link: string, customers: string[], period: Period, opts: { now?: Date; dimensionKey?: string }) => Promise<UsageResult>;
  invoices: (c: ReadOnlyClient, customers: string[], period: Period, file: TestFile, opts: { dimensionKey?: string }) => Promise<InvoiceResult>;
}

const url = (v: string | undefined) => (v ? { baseUrl: v } : {});

export const PROVIDERS: Record<GenericProvider, ProviderEntry> = {
  lago: {
    groupsUsage: true,
    label: 'Lago', env: 'LAGO_API_KEY (and LAGO_API_URL for self-hosted)', linkName: 'lago: { billableMetric: <code> }',
    // Lago's past_usage is built from the invoiced charge fees (lago-api PastUsageQuery); current_usage from events.
    // The reader says which it summed (UsageResult.note).
    client: (env, o) => lagoClient(env.LAGO_API_KEY, { ...o, ...url(env.LAGO_API_URL) }),
    usageLink: (p) => p.lago?.billableMetric,
    usage: (c, link, customers, period, opts) => fetchLagoUsage(c, link, customers, period, opts),
    invoices: (c, customers, period, file, opts) => fetchLagoInvoices(c, customers, period, lagoPlanLinks(file), opts),
  },
  orb: {
    groupsUsage: true,
    label: 'Orb', env: 'ORB_API_KEY', linkName: 'orb: { billableMetric: <id> }',
    client: (env, o) => orbClient(env.ORB_API_KEY, { ...o, ...url(env.ORB_API_URL) }),
    usageLink: (p) => p.orb?.billableMetric,
    usage: (c, link, customers, period, opts) => fetchOrbUsage(c, link, customers, period, opts.dimensionKey ? { dimensionKey: opts.dimensionKey } : {}),
    invoices: (c, customers, period, file) => fetchOrbInvoices(c, customers, period, orbPlanLinks(file)),
  },
  openmeter: {
    groupsUsage: true,
    label: 'OpenMeter', env: 'OPENMETER_API_KEY (and OPENMETER_URL for self-hosted)', linkName: 'openmeter: { meter: <slug> }',
    client: (env, o) => openmeterClient(env.OPENMETER_API_KEY ?? (env.OPENMETER_URL ? 'self-hosted' : undefined), { ...o, ...url(env.OPENMETER_URL) }),
    usageLink: (p) => p.openmeter?.meter,
    usage: (c, link, customers, period, opts) => fetchOpenMeterUsage(c, link, customers, period, opts.dimensionKey ? { dimensionKey: opts.dimensionKey } : {}),
    invoices: (c, customers, period, file) => fetchOpenMeterInvoices(c, customers, period, openmeterPlanLinks(file)),
  },
  polar: {
    groupsUsage: false,
    label: 'Polar', env: 'POLAR_ACCESS_TOKEN (POLAR_API_URL=https://sandbox-api.polar.sh for the sandbox)', linkName: 'polar: { meter: <id>, price: <id> }',
    client: (env, o) => polarClient(env.POLAR_ACCESS_TOKEN, { ...o, ...url(env.POLAR_API_URL) }),
    usageLink: (p) => p.polar?.meter,
    usage: (c, link, customers, period) => fetchPolarUsage(c, link, customers, period),
    invoices: (c, customers, period, file) => fetchPolarInvoices(c, customers, period, polarPlanLinks(file)),
  },
  chargebee: {
    groupsUsage: false,
    label: 'Chargebee', env: 'CHARGEBEE_API_KEY and CHARGEBEE_SITE', linkName: 'chargebee: { itemPrice: <id> }',
    client: (env, o) => chargebeeClient(env.CHARGEBEE_API_KEY, env.CHARGEBEE_SITE, { ...o, ...url(env.CHARGEBEE_API_URL) }),
    usageLink: (p) => p.chargebee?.itemPrice,
    usage: (c, link, customers, period) => fetchChargebeeUsage(c, link, customers, period),
    invoices: (c, customers, period, file) => fetchChargebeeInvoices(c, customers, period, chargebeePlanLinks(file)),
  },
  threescale: {
    groupsUsage: false,
    label: '3scale', env: 'THREESCALE_ACCESS_TOKEN and THREESCALE_ADMIN_URL', linkName: 'threescale: { metric: <system name> }',
    client: (env, o) => threescaleClient(env.THREESCALE_ACCESS_TOKEN, env.THREESCALE_ADMIN_URL, o),
    usageLink: (p) => p.threescale?.metric,
    usage: (c, link, customers, period) => fetchThreescaleUsage(c, link, customers, period),
    invoices: (c, customers, period, file) => fetchThreescaleInvoices(c, customers, period, threescalePlanLinks(file)),
  },
};

export function isGenericProvider(v: string | undefined): v is GenericProvider {
  return v !== undefined && (GENERIC_PROVIDERS as readonly string[]).includes(v);
}

/** The usage link for the run's plan (or, with a dimension, any of its plans). */
export function usageLinkFor(provider: GenericProvider, file: TestFile, plans: string[]): string {
  const p = PROVIDERS[provider];
  const link = plans.map((name) => (file.plans[name] ? p.usageLink(file.plans[name]!) : undefined)).find(Boolean);
  if (!link) throw new ConfigError(`Reading usage from ${p.label} needs the plan to say where it is counted: ${p.linkName}`);
  return link;
}
