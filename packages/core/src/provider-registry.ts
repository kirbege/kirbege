/**
 * The billing providers Kirbege reads, named once. Every other list of providers is this one or says how it
 * differs: the config's `assure.usage` and `assure.invoices`, the key on a plan that links it to a provider, the
 * provider behaviour matrix, and the CLI's provider table (packages/cli/src/providers.ts), which must have an entry
 * for each. Meter profiles (meter.ts) are the six of these whose ingest rules are modelled.
 *
 * Adding a provider starts here; the compiler then points at each table that needs its entry.
 */
export const PROVIDER_IDS = ['stripe', 'metronome', 'lago', 'orb', 'openmeter', 'polar', 'chargebee'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** A provider's name as people write it. Also the key order of provider links on a plan. */
export const PROVIDER_LABELS: Readonly<Record<ProviderId, string>> = {
  stripe: 'Stripe', metronome: 'Metronome', lago: 'Lago', orb: 'Orb', openmeter: 'OpenMeter', polar: 'Polar', chargebee: 'Chargebee',
};

export const isProviderId = (v: unknown): v is ProviderId => typeof v === 'string' && (PROVIDER_IDS as readonly string[]).includes(v);

/**
 * Providers Kirbege read once and no longer does. A config or a flag that still names one is told so, in place of a
 * list of names that would leave its author looking for a spelling mistake.
 */
const REMOVED_PROVIDERS: Readonly<Record<string, string>> = {
  threescale: 'Kirbege no longer reads 3scale: Red Hat ends its maintenance in 2027, and the reader had never run against a real 3scale account. The changelog says which version removed it',
};
/** The sentence for a provider that was removed, or undefined for any other name. */
export const removedProvider = (name: unknown): string | undefined => (typeof name === 'string' && Object.hasOwn(REMOVED_PROVIDERS, name) ? REMOVED_PROVIDERS[name] : undefined);

/**
 * The providers whose readers have run against a real account, if only a test one (docs/providers.md, "Verified against a
 * real account"). The others are written from the provider's documentation and source: what they read is compared and
 * reported, and nothing found in it is confirmed (proof.ts, `reader`). A provider moves here with a run on an account of
 * theirs, written down as the others' are.
 */
export const RUN_FOR_REAL: readonly ProviderId[] = ['stripe', 'metronome', 'lago'];
export const readerTried = (id: ProviderId): true | string =>
  RUN_FOR_REAL.includes(id) || `Kirbege's ${PROVIDER_LABELS[id]} reader is written from ${PROVIDER_LABELS[id]}'s documentation and has not run against a real account`;
