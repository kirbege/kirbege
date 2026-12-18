/**
 * Every billing provider `assure` reads, in one table: what a plan's link to it is called, what its usage reader
 * can do, and how to read usage and invoices for a run. `assure` picks its source from this table and nothing else,
 * so adding a provider is an ID in core's registry, an entry here and its reader.
 *
 * Stripe has a client of its own (test-mode keys). The other seven are read through @kirbege/providers' read-only
 * client; Metronome's is that client with its read-only POST queries, and its customers are looked up by ingest
 * alias first. The table hides that: each entry opens a reader for the run.
 */
import type { CreditBalance, LedgerRow, ProviderId, SourceSays, TestFile } from '@kirbege/core';
import { COUNT_ONLY, Decimal, formatMinorUnits, PROVIDER_LABELS, readerTried } from '@kirbege/core';
import { fetchMetronomeInvoices, fetchMetronomeMetricKind, fetchMetronomeUsage, fetchMetronomeUsageGrouped, metronomePlanLinks, type MetronomeClient } from '@kirbege/metronome';
import {
  chargebeeClient, chargebeePlanLinks, fetchChargebeeInvoices, fetchChargebeeMeterKind, fetchChargebeeUsage, fetchLagoInvoices, fetchLagoMeterKind, fetchLagoUsage, fetchOpenMeterInvoices,
  fetchOpenMeterMeterKind, fetchOpenMeterUsage, fetchOrbInvoices, fetchOrbUsage, fetchPolarInvoices, fetchPolarMeterKind, fetchPolarUsage, lagoClient, lagoPlanLinks, meterKind, openmeterClient,
  openmeterPlanLinks, orbClient, orbPlanLinks, polarClient, polarPlanLinks, fetchThreescaleInvoices, fetchThreescaleUsage, threescaleClient, threescalePlanLinks, type ClientOptions, type InvoiceRead, type MeterKind, type ReadOnlyClient, type UsageRead,
} from '@kirbege/providers';
import { fetchStripeCredits, fetchStripeInvoices, fetchStripeMeterFormula, fetchStripeMeterUsage, meterOfPlan, resolvePlanLinks, stripeMinorDigits, stripeScaleWarnings, unknownStripeCustomer, type CreditInvoice, type StripeClient } from '@kirbege/stripe';

/** The providers whose client is made from an environment key alone: every provider but Stripe and Metronome. */
export const GENERIC_PROVIDERS = ['lago', 'orb', 'openmeter', 'polar', 'chargebee', 'threescale'] as const satisfies readonly ProviderId[];
export type GenericProvider = (typeof GENERIC_PROVIDERS)[number];

type Env = Record<string, string | undefined>;
type Period = { start: string; end: string };
type Plan = TestFile['plans'][string];
/** A reader's answer, for every provider (@kirbege/providers): who was not read is part of it, so a reader that says nothing about them does not compile. */
export type UsageResult = UsageRead;
/** Whether every row of the records is one unit, or a total of rows that are: adding them up and counting them is then the same. */
export const eachIsOne = (rows: Pick<LedgerRow, 'quantity' | 'count' | 'billable'>[]): boolean => rows.every((r) => r.billable === false || new Decimal(r.quantity).equals(r.count ?? 1));

type Ours = 'sum' | 'count' | 'last';
/**
 * Why a meter's number is not one of the same thing as the records' total, or null where it is. `could`: what to do about
 * it, where the meter says how it counts; with none, it does not say.
 */
export function countsUnlike(counts: MeterKind | undefined, meter: string, ours: Ours, ones: () => boolean): { why: string; could?: string } | null {
  if (!counts) return { why: `${meter} does not say how it counts (a sum, a number of events, a largest value)` };
  if (counts.kind === 'total' && ours !== 'last') return { why: `${meter} ${counts.words}, as a sum does, and as a count of events or of unique values can` };
  if (counts.kind === ours || (ours !== 'last' && (counts.kind === 'sum' || counts.kind === 'count') && ones())) return null;
  const why = `${meter} ${counts.words}, and ${{ sum: 'your records are added up', count: 'your records are counted one by one', last: 'the last of your records is taken' }[ours]}`;
  return { why, could: counts.kind === 'sum' || counts.kind === 'count' || counts.kind === 'last' ? ` If your records hold the same, set meter.aggregation: ${counts.kind}.` : '' };
}

/**
 * What a provider counted, as far as it can be set against the records. A meter that takes a largest value, or counts
 * unique ones, gives a number that the records' total is not comparable with: that customer's count is then not read for
 * this, and every unit "missing" from it is none. Where the provider does not say how its meter counts, the count is
 * compared, and nothing that rests on both sides counting alike is confirmed (`unitUnknown`).
 */
export function asRecorded(read: UsageResult, meter: string, ours: Ours, ones: () => boolean): UsageResult & { unitUnknown: Record<string, string> } {
  const asked = [...new Set([...Object.keys(read.totals), ...Object.values(read.byValue).flatMap((t) => Object.keys(t))])];
  const each = (why: string) => Object.fromEntries(asked.map((c) => [c, why]));
  const unlike = countsUnlike(read.counts, meter, ours, ones);
  if (!unlike) return { ...read, unitUnknown: {} };
  const { why, could } = unlike;
  if (could === undefined) return { ...read, unitUnknown: each(why) };
  const { parts: _, ...rest } = read;
  return { ...rest, totals: {}, byValue: {}, unread: { ...each(why), ...read.unread }, warnings: [...read.warnings, `${why}: the two numbers are not of one thing, so your usage is not compared with this count.${could}`], unitUnknown: {} };
}

export type InvoiceResult = InvoiceRead & { /** When each invoice was finalized (ISO), where the provider says. */ finalized?: Record<string, string> };

/** Prepaid credit read from the provider, per provider customer: what was there for the period's invoices to use. */
export interface CreditResult {
  balances: Record<string, CreditBalance>;
  notChecked: string[];
  warnings: string[];
  /** Said in the report where the balances came from. */
  source: string;
}

/** The clients of one run, each made on first use by the command, which says on stderr what it reads. */
export interface RunClients {
  stripe(): StripeClient;
  /** With the customers resolved: Metronome is asked about its own IDs, found by ingest alias. */
  metronome(): Promise<{ client: MetronomeClient; map: Record<string, string>; unresolved: Record<string, string> }>;
  readOnly(kind: GenericProvider): ReadOnlyClient;
}

/** What a reader works with: the config, the provider's customer IDs the run asks about, and the run's clients. */
export interface ProviderRun {
  file: TestFile;
  customers: string[];
  now?: Date;
  clients: RunClients;
}

/** One provider, opened for one run. Every request it sends is a read. */
export interface ProviderReader {
  /** Where the provider counts a plan's usage (a meter, a billable metric, an item price); undefined when the plan does not say. */
  usageLink(plan: string): Promise<string | undefined>;
  /** What the provider counted for one link: per customer, or per value and customer when grouped by a dimension's key. `customers`: only these, where the run's are counted in several places. */
  usage(link: string, period: Period, opts: { dimensionKey?: string; dimensionValues?: string[]; customers?: string[] }): Promise<UsageResult>;
  /**
   * How the link counts, read without its count: for a run that reads the provider's invoices alone, whose quantities are
   * what it counted. Undefined where the provider does not say, or the key may not see it.
   */
  counts(link: string, period: Period): Promise<MeterKind | undefined>;
  /** The customers' invoices. `split`: the run prices by dimension or across a price change, so usage lines keep what tells them apart. */
  invoices(period: Period, opts: { split?: boolean; dimensionKey?: string }): Promise<InvoiceResult>;
  /**
   * What the link counted for one customer between two times. Only on a provider whose meter goes on counting after
   * billing ended inside the period (Stripe, after a cancellation): the run reads the rest on its own.
   */
  usageFor?(link: string, customer: string, period: Period): Promise<string>;
  /**
   * The prepaid credit the period's invoices could use, read from the provider (Stripe: credit grants). Only on a
   * provider whose reader has one; Metronome's commits and credits come with its contracts. `invoices` is what
   * `invoices()` returned, which may hold other periods' invoices too: only the period's own are compared.
   */
  credits?(invoices: InvoiceResult, period: Period): Promise<CreditResult>;
  /** Said after the source's name in the report: Stripe says which mode was read. */
  suffix(): string;
}

export interface ProviderEntry {
  label: string;
  /**
   * What each reader looks for in every customer it reads, and so can say; or, in words, why it does not. A fact nobody
   * says is not known, and nothing that needs it is confirmed (core's proof.ts). Say `true` only for what the reader's
   * code does look at.
   */
  says: { usage: SourceSays; invoices: SourceSays };
  /** The environment variables it reads, for messages and docs. */
  env: string;
  /** How a plan says where its usage is counted, as written in the config. */
  linkName: string;
  /** What that place is called in the report's source line ("Stripe meter mtr_1"); without one, the link stands alone. */
  linkNoun?: readonly [one: string, many: string];
  /** The option that names one link for the whole run, instead of the plan's. */
  linkOption?: 'meter' | 'metronomeMetric';
  /** What on a plan an invoice line's price reference points at, so a line can be matched to its plan. */
  invoiceRef: (p: Plan) => string | undefined;
  /** Said next to the usage source in the report, when the provider's "usage" is not a plain count of events
   *  (a reader can say it per run instead, with UsageResult.note). */
  usageNote?: string;
  /** The usage reader can group one link by a dimension's key (UsageResult.byValue). Without it, dimension
   *  pricing needs a link of its own per value, read one at a time. */
  groupsUsage: boolean;
  /** A dimension with a single value is read grouped by the key, so only that value is counted, not everything the
   *  link counts. (The others read the value's own link; grouping there depends on how the metric is set up.) */
  groupsLoneValue?: boolean;
  /** Usage and invoices can be read for each part of a period with a price change in it. */
  priceChanges?: boolean;
  /** The read-only client from the environment, for commands that read outside an `assure` run. Not for Stripe and
   *  Metronome, whose clients the command makes (assure.ts: makeStripeClient, makeMetronomeClient). */
  client?: (env: Env, o: ClientOptions) => ReadOnlyClient;
  open(run: ProviderRun): ProviderReader;
}

/** Of invoices that say when a customer was billed by nothing but their usage lines. */
const NOT_THE_TIME = 'its invoices show when a customer was billed only by their usage lines, and they have none';

const url = (v: string | undefined) => (v ? { baseUrl: v } : {});

/** An entry for a provider on the shared read-only client: its facts, its client, and its two readers. */
/** What a key may not see is not known; anything else that goes wrong stops the run, as it does for every read. */
async function ifShown<T>(read: () => Promise<T>): Promise<T | undefined> {
  try { return await read(); } catch (err) {
    if ([401, 403, 404].includes((err as { status?: number }).status ?? 0)) return undefined;
    throw err;
  }
}

function readOnly(kind: GenericProvider, e: Omit<ProviderEntry, 'label' | 'open' | 'client' | 'invoiceRef'> & {
  client: (env: Env, o: ClientOptions) => ReadOnlyClient;
  usageLink: (p: Plan) => string | undefined;
  invoiceRef?: (p: Plan) => string | undefined;
  usage: (c: ReadOnlyClient, link: string, customers: string[], period: Period, opts: { now?: Date; dimensionKey?: string }) => Promise<UsageResult>;
  /** Without one, the usage reader says it: reading usage is what shows it there. */
  counts?: (c: ReadOnlyClient, link: string) => Promise<MeterKind | undefined>;
  invoices: (c: ReadOnlyClient, customers: string[], period: Period, file: TestFile, opts: { dimensionKey?: string }) => Promise<InvoiceResult>;
}): ProviderEntry {
  const { usageLink, usage, counts, invoices, ...facts } = e;
  return {
    label: PROVIDER_LABELS[kind],
    invoiceRef: usageLink,
    ...facts,
    open: (run) => ({
      usageLink: async (plan) => (run.file.plans[plan] ? usageLink(run.file.plans[plan]!) : undefined),
      usage: (link, period, opts) => usage(run.clients.readOnly(kind), link, opts.customers ?? run.customers, period, { ...(run.now ? { now: run.now } : {}), ...(opts.dimensionKey ? { dimensionKey: opts.dimensionKey } : {}) }),
      counts: (link, period) => ifShown(async () => (counts ? counts(run.clients.readOnly(kind), link) : (await usage(run.clients.readOnly(kind), link, run.customers, period, {})).counts)),
      invoices: (period, opts) => invoices(run.clients.readOnly(kind), run.customers, period, run.file, opts.dimensionKey ? { dimensionKey: opts.dimensionKey } : {}),
      suffix: () => '',
    }),
  };
}

export const PROVIDERS: Record<ProviderId, ProviderEntry> = {
  stripe: {
    label: PROVIDER_LABELS.stripe,
    says: {
      usage: { tried: readerTried('stripe'), subscriptions: 'a Stripe meter counts whether or not a subscription is billed', ...COUNT_ONLY },
      // Credit notes and refunds are read, and named where there are some. A balance credit has an endpoint that this
      // code may not name (packages/core/test/safety-rules.test.ts), and a dispute is none of them.
      invoices: { tried: readerTried('stripe'), subscriptions: NOT_THE_TIME, givenBack: 'a balance credit, a credit on a later invoice or a lost dispute would not show', discounts: true, credit: true },
    },
    env: 'STRIPE_SECRET_KEY', linkName: 'stripe: { price: <id> }', linkNoun: ['meter', 'meters'], linkOption: 'meter',
    invoiceRef: (p) => p.stripe?.price,
    // Kirbege reads a Stripe meter as one total per customer, not split by a key: each value needs a price with a meter of its own.
    groupsUsage: false,
    priceChanges: true,
    open: (run) => {
      const client = run.clients.stripe;
      return {
        // Through the plan's price: the meter is the one that price is billed from (GET only). A plan with no price
        // here, or a price billed from no meter, has no link, as with every other provider.
        usageLink: (plan) => meterOfPlan(client(), run.file, plan),
        usage: async (link, period, opts) => {
          const notFound: string[] = [];
          const totals = await fetchStripeMeterUsage(client(), link, opts.customers ?? run.customers, period.start, period.end, notFound);
          const unknown = [...new Set(notFound)];
          // A customer Stripe does not know has no total: unknown, never zero.
          const counts = meterKind(await fetchStripeMeterFormula(client(), link));
          return { totals, byValue: {}, ...(counts ? { counts } : {}), warnings: unknown.length ? [unknownStripeCustomer(unknown)] : [], unread: Object.fromEntries(unknown.map((c) => [c, 'no such Stripe customer'])) };
        },
        counts: async (link) => meterKind(await fetchStripeMeterFormula(client(), link)),
        usageFor: async (link, customer, period) => (await fetchStripeMeterUsage(client(), link, [customer], period.start, period.end))[customer] ?? '0',
        invoices: async (period, opts) => {
          const fetched = await fetchStripeInvoices(client(), run.customers, period, await resolvePlanLinks(client(), run.file), opts.split ? { dimensions: true } : {});
          // Stripe's amounts are compared with the plan's as integers: a plan on another scale would be out by 10 or 100 times.
          return { invoices: fetched.invoices, customerPlans: fetched.customerPlans, priceUnknown: fetched.priceUnknown, warnings: [...fetched.warnings, ...stripeScaleWarnings(run.file.plans)], heldBack: fetched.heldBack, ...(fetched.subscribed ? { subscribed: fetched.subscribed } : {}), finalized: fetched.finalized };
        },
        credits: async (read, period) => {
          // Per customer: the period's invoices as the credit check needs them (billing credit is the invoice's "credit" line).
          // Invoices are listed by when they were made, so a customer who was billed before comes with the invoice
          // made as this period started (the period before) and, read late enough, the one after. The engine counts
          // an invoice's credit line by the invoice's own period, and so does this: the others are not this period's.
          const start = Date.parse(period.start);
          const end = Date.parse(period.end);
          const byCustomer: Record<string, CreditInvoice[]> = {};
          for (const i of read.invoices) {
            if (!(Date.parse(i.period.start) < end && Date.parse(i.period.end) > start)) continue;
            (byCustomer[i.customer] ??= []).push({
              id: i.id, currency: i.currency, ...(i.status ? { status: i.status } : {}), periodEnd: i.period.end,
              ...(read.finalized?.[i.id] ? { finalizedAt: read.finalized[i.id]! } : {}),
              usagePrices: [...new Set(i.lines.filter((l) => l.kind === 'usage' && l.priceRef).map((l) => l.priceRef!))],
              creditMinor: -i.lines.filter((l) => l.kind === 'credit').reduce((s, l) => s + l.amountMinor, 0),
            });
          }
          const got = await fetchStripeCredits(client(), byCustomer);
          const balances: Record<string, CreditBalance> = {};
          for (const [customer, p] of Object.entries(got.positions)) {
            const digits = stripeMinorDigits(p.currency);
            const major = (minor: number) => formatMinorUnits(minor, digits);
            balances[customer] = {
              balance: major(p.availableMinor),
              asOfInvoices: true,
              ...(p.heldMinor > 0 ? { held: major(p.heldMinor) } : {}),
              ...(p.heldOtherCurrencies ? { heldOtherCurrencies: p.heldOtherCurrencies } : {}),
              grants: p.grants.map((g) => {
                // A grant in another currency is written in its own: its minor units are not the invoice's.
                const own = (minor: number) => formatMinorUnits(minor, stripeMinorDigits(g.currency ?? p.currency));
                return {
                  ref: g.id,
                  detail: `credit grant ${g.name ? `"${g.name}" ` : ''}of ${own(g.grantedMinor)} ${(g.currency ?? p.currency).toUpperCase()}: ${own(g.leftMinor)} left when the invoice was finalized, before it used any${g.rule ? `. Not usable on this invoice: ${g.rule}` : ''}`,
                };
              }),
            };
          }
          return { balances, notChecked: got.notChecked, warnings: got.warnings, source: 'Stripe credit grants' };
        },
        suffix: () => ` (${client().mode === 'live-read' ? 'LIVE, read-only' : 'test mode'})`,
      };
    },
  },
  metronome: {
    label: PROVIDER_LABELS.metronome,
    says: {
      usage: { tried: readerTried('metronome'), subscriptions: 'a Metronome metric counts whether or not a contract is billed', ...COUNT_ONLY },
      invoices: { tried: readerTried('metronome'), subscriptions: NOT_THE_TIME, givenBack: 'credit notes on Metronome invoices are not read', discounts: true, credit: true },
    },
    env: 'METRONOME_API_TOKEN', linkName: 'metronome: { billableMetric: <id> }', linkNoun: ['billable metric', 'billable metrics'], linkOption: 'metronomeMetric',
    invoiceRef: (p) => p.metronome?.product,
    groupsUsage: true,
    groupsLoneValue: true,
    priceChanges: true,
    open: (run) => ({
      usageLink: async (plan) => run.file.plans[plan]?.metronome?.billableMetric,
      counts: async (link) => fetchMetronomeMetricKind((await run.clients.metronome()).client, link),
      usage: async (link, period, opts) => {
        const all = await run.clients.metronome();
        const asked = opts.customers ?? run.customers;
        const m = opts.customers ? { ...all, map: Object.fromEntries(Object.entries(all.map).filter(([c]) => asked.includes(c))) } : all;
        const byValue = opts.dimensionKey ? await fetchMetronomeUsageGrouped(m.client, link, m.map, period, opts.dimensionKey, opts.dimensionValues ?? []) : {};
        const totals = opts.dimensionKey ? {} : await fetchMetronomeUsage(m.client, link, m.map, period);
        const counts = await fetchMetronomeMetricKind(m.client, link);
        const answered = new Set([totals, ...Object.values(byValue)].flatMap((t) => Object.keys(t)));
        // (The customers with no Metronome ID are said once, where the IDs are looked up.)
        const silent = asked.filter((c) => Object.hasOwn(m.map, c) && !answered.has(c));
        const unread = Object.fromEntries(asked.filter((c) => !answered.has(c)).map((c) => [c, m.unresolved[c] ?? 'Metronome returned no usage row for them']));
        return { totals, byValue, unread, ...(counts ? { counts } : {}), warnings: silent.length ? [`Metronome returned no usage row for ${silent.slice(0, 5).join(', ')}${silent.length > 5 ? ` and ${silent.length - 5} more` : ''}: their usage is not compared.`] : [] };
      },
      invoices: async (period, opts) => {
        const m = await run.clients.metronome();
        const got = await fetchMetronomeInvoices(m.client, m.map, period, metronomePlanLinks(run.file), opts.dimensionKey ? { dimensionKey: opts.dimensionKey } : {});
        // A customer Metronome could not be asked about has invoices nobody read, not none.
        const heldBack = { ...got.heldBack };
        for (const c of run.customers) if (!Object.hasOwn(m.map, c)) heldBack[c] = `${m.unresolved[c] ?? 'no Metronome customer was found for this ID'}, so no invoice of theirs was read`;
        return { ...got, heldBack };
      },
      suffix: () => '',
    }),
  },
  lago: readOnly('lago', {
    says: { usage: { tried: readerTried('lago'), subscriptions: true, ...COUNT_ONLY }, invoices: { tried: readerTried('lago'), subscriptions: NOT_THE_TIME, givenBack: 'credit notes on Lago invoices are not read', discounts: true, credit: true } },
    groupsUsage: true,
    env: 'LAGO_API_KEY (and LAGO_API_URL for self-hosted)', linkName: 'lago: { billableMetric: <code> }',
    // Lago's past_usage is built from the invoiced charge fees (lago-api PastUsageQuery); current_usage from events.
    // The reader says which it summed (UsageResult.note).
    client: (env, o) => lagoClient(env.LAGO_API_KEY, { ...o, ...url(env.LAGO_API_URL) }),
    usageLink: (p) => p.lago?.billableMetric,
    counts: fetchLagoMeterKind,
    usage: (c, link, customers, period, opts) => fetchLagoUsage(c, link, customers, period, opts),
    invoices: (c, customers, period, file, opts) => fetchLagoInvoices(c, customers, period, lagoPlanLinks(file), opts),
  }),
  orb: readOnly('orb', {
    says: { usage: { tried: readerTried('orb'), subscriptions: true, ...COUNT_ONLY }, invoices: { tried: readerTried('orb'), subscriptions: NOT_THE_TIME, givenBack: true, discounts: true, credit: true } },
    groupsUsage: true,
    env: 'ORB_API_KEY', linkName: 'orb: { billableMetric: <id> }',
    client: (env, o) => orbClient(env.ORB_API_KEY, { ...o, ...url(env.ORB_API_URL) }),
    usageLink: (p) => p.orb?.billableMetric,
    usage: (c, link, customers, period, opts) => fetchOrbUsage(c, link, customers, period, opts.dimensionKey ? { dimensionKey: opts.dimensionKey } : {}),
    invoices: (c, customers, period, file) => fetchOrbInvoices(c, customers, period, orbPlanLinks(file)),
  }),
  openmeter: readOnly('openmeter', {
    says: { usage: { tried: readerTried('openmeter'), subscriptions: 'an OpenMeter meter counts whether or not a subscription is billed', ...COUNT_ONLY }, invoices: { tried: readerTried('openmeter'), subscriptions: NOT_THE_TIME, givenBack: 'credit notes on OpenMeter invoices are not read', discounts: true, credit: true } },
    groupsUsage: true,
    env: 'OPENMETER_API_KEY (and OPENMETER_URL for self-hosted)', linkName: 'openmeter: { meter: <slug> }',
    client: (env, o) => openmeterClient(env.OPENMETER_API_KEY ?? (env.OPENMETER_URL ? 'self-hosted' : undefined), { ...o, ...url(env.OPENMETER_URL) }),
    usageLink: (p) => p.openmeter?.meter,
    invoiceRef: (p) => p.openmeter?.feature ?? p.openmeter?.meter,
    counts: fetchOpenMeterMeterKind,
    usage: (c, link, customers, period, opts) => fetchOpenMeterUsage(c, link, customers, period, opts.dimensionKey ? { dimensionKey: opts.dimensionKey } : {}),
    invoices: (c, customers, period, file) => fetchOpenMeterInvoices(c, customers, period, openmeterPlanLinks(file)),
  }),
  polar: readOnly('polar', {
    says: { usage: { tried: readerTried('polar'), subscriptions: 'a Polar meter counts whether or not a subscription is billed', ...COUNT_ONLY }, invoices: { tried: readerTried('polar'), subscriptions: NOT_THE_TIME, givenBack: true, discounts: true, credit: true } },
    groupsUsage: false,
    env: 'POLAR_ACCESS_TOKEN (POLAR_API_URL=https://sandbox-api.polar.sh for the sandbox)', linkName: 'polar: { meter: <id>, price: <id> }',
    client: (env, o) => polarClient(env.POLAR_ACCESS_TOKEN, { ...o, ...url(env.POLAR_API_URL) }),
    usageLink: (p) => p.polar?.meter,
    invoiceRef: (p) => p.polar?.price,
    counts: fetchPolarMeterKind,
    usage: (c, link, customers, period) => fetchPolarUsage(c, link, customers, period),
    invoices: (c, customers, period, file) => fetchPolarInvoices(c, customers, period, polarPlanLinks(file)),
  }),
  chargebee: readOnly('chargebee', {
    says: { usage: { tried: readerTried('chargebee'), subscriptions: true, ...COUNT_ONLY }, invoices: { tried: readerTried('chargebee'), subscriptions: NOT_THE_TIME, givenBack: true, discounts: true, credit: true } },
    groupsUsage: false,
    env: 'CHARGEBEE_API_KEY and CHARGEBEE_SITE', linkName: 'chargebee: { itemPrice: <id> }',
    client: (env, o) => chargebeeClient(env.CHARGEBEE_API_KEY, env.CHARGEBEE_SITE, { ...o, ...url(env.CHARGEBEE_API_URL) }),
    usageLink: (p) => p.chargebee?.itemPrice,
    counts: fetchChargebeeMeterKind,
    usage: (c, link, customers, period) => fetchChargebeeUsage(c, link, customers, period),
    invoices: (c, customers, period, file) => fetchChargebeeInvoices(c, customers, period, chargebeePlanLinks(file)),
  }),
  threescale: readOnly('threescale', {
    says: { usage: { tried: readerTried('threescale'), subscriptions: true, ...COUNT_ONLY }, invoices: { tried: readerTried('threescale'), subscriptions: true, givenBack: 'credit notes on 3scale invoices are not read', discounts: '3scale does not show discounts on its invoices', credit: '3scale does not show prepaid credit on its invoices' } },
    groupsUsage: false,
    env: 'THREESCALE_ACCESS_TOKEN and THREESCALE_ADMIN_URL', linkName: 'threescale: { metric: <system name> }',
    client: (env, o) => threescaleClient(env.THREESCALE_ACCESS_TOKEN, env.THREESCALE_ADMIN_URL, o),
    usageLink: (p) => p.threescale?.metric,
    counts: async () => meterKind('sum'),
    usage: (c, link, customers, period) => fetchThreescaleUsage(c, link, customers, period),
    invoices: (c, customers, period, file) => fetchThreescaleInvoices(c, customers, period, threescalePlanLinks(file)),
  }),
};

export function isGenericProvider(v: string | undefined): v is GenericProvider {
  return v !== undefined && (GENERIC_PROVIDERS as readonly string[]).includes(v);
}
