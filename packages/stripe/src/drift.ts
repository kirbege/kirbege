/**
 * Pricing drift check: does the Stripe catalog still match what the scenario file says customers pay?
 *
 * Scenario files describe plans by hand. If someone edits the price in the Stripe dashboard, every scenario
 * keeps passing against the old numbers. This reads (GET only) the Stripe price and meter each plan links to
 * with `stripe: { price | lookupKey, basePrice? }` and reports:
 *
 *   - structure: metered, linked to a meter, active, same currency; the meter's event name, aggregation and
 *     payload keys match the file (the keys a recorded app sends must be the ones the meter reads);
 *   - behaviour: the usage charge at every tier boundary (and around it), computed for the file's plan and for
 *     the Stripe price translated into the same pricing model. Equivalent shapes agree (includedUnits: 1000 vs
 *     a $0 first tier up to 1000); any quantity where they disagree is listed.
 *
 * Both sides are priced by Kirbege's engine, so this finds CONFIGURATION drift. Whether Stripe's own
 * invoice arithmetic (rounding, flat fees at zero usage) matches the engine is a separate question.
 */
import { compareUsage, formatDrift as formatDriftFor, minorToMajor, sampleQuantities, sameAmount, type DriftResult, type PlanDrift, type TestFile } from '@kirbege/core';
export { minorToMajor, sampleQuantities };
import { defaultMinorUnitDigits, type PricingModel, type Tier, type UsagePrice } from '@kirbege/pricing-engine';
import type { StripeClient } from './client.js';

export type { FindingLevel, DriftFinding as Finding, DriftSample as Sample, PlanDrift, DriftResult } from '@kirbege/core';

/** Keys the recorded app sends, per scenario eventsFile (defaults applied). */
export interface PayloadKeys { customerKey: string; valueKey: string; source: string }

export interface StripeTier { up_to: number | null; unit_amount_decimal: string | null; flat_amount_decimal: string | null }
export interface StripePrice {
  id: string;
  active: boolean;
  currency: string;
  type: 'recurring' | 'one_time';
  lookup_key?: string | null;
  billing_scheme: 'per_unit' | 'tiered';
  tiers_mode?: 'graduated' | 'volume' | null;
  tiers?: StripeTier[] | null;
  unit_amount_decimal?: string | null;
  transform_quantity?: { divide_by: number; round: 'up' | 'down' } | null;
  recurring?: { interval: string; interval_count?: number; usage_type: 'metered' | 'licensed'; meter?: string | null } | null;
  /** The price's amounts in each currency it is sold in, its own included. Left out unless asked for, and so are the tiers in them. */
  currency_options?: Record<string, { unit_amount_decimal?: string | null; tiers?: StripeTier[] | null }> | null;
}
export interface StripeMeter {
  id: string;
  event_name: string;
  status: 'active' | 'inactive';
  default_aggregation?: { formula: string };
  /** One event per customer is kept in each hour or day; null or absent: every event counts. */
  event_time_window?: 'hour' | 'day' | null;
  customer_mapping?: { event_payload_key: string };
  value_settings?: { event_payload_key: string };
}

/**
 * How many decimals a Stripe amount carries, by currency. This is Stripe's own convention, not ISO 4217:
 *
 * - Zero-decimal: the amount is already in major units (10 is 10 JPY). Verified in test mode.
 * - UGX and ISK have no minor unit in ISO 4217, but Stripe amounts in them carry two decimals: 100 is 1.00 UGX, and
 *   amounts must divide by 100. Verified in test mode, 2026-12-06 (docs/stripe-verification.md, "Amount scale").
 *   So neither is in the zero-decimal list.
 * - Three-decimal: BHD, JOD, KWD, OMR and TND are in thousandths (5120 is 5.120 KWD). Basis: Stripe's documentation
 *   (amounts are in the currency's minor unit; Stripe names these five as its three-decimal currencies). Not
 *   measured: the test account cannot use them.
 */
export const stripeMinorDigits = defaultMinorUnitDigits;

/**
 * Plans whose minorUnitDigits is not the scale Stripe uses for their currency. Stripe's amounts (invoice lines,
 * prices) are compared with the plan's as integers, so a different scale puts every amount out by 10 or 100 times.
 */
export function stripeScaleWarnings(plans: Record<string, { currency: string; minorUnitDigits?: number | undefined }>): string[] {
  const out: string[] = [];
  for (const [name, plan] of Object.entries(plans)) {
    const stripe = stripeMinorDigits(plan.currency);
    // A plan without minorUnitDigits uses the engine's default, which is Stripe's scale.
    const own = plan.minorUnitDigits ?? defaultMinorUnitDigits(plan.currency);
    if (own !== stripe) {
      out.push(`Plan ${name}: Stripe counts ${plan.currency.toUpperCase()} amounts with ${stripe} decimal${stripe === 1 ? '' : 's'}, the plan says ${own} (minorUnitDigits). Amounts read from Stripe would be out by a factor of ${10 ** Math.abs(own - stripe)}: set minorUnitDigits: ${stripe}.`);
    }
  }
  return out;
}

const money = (v: string, currency: string) => `${v} ${currency.toUpperCase()}`;

/**
 * A price as an invoice in `currency` charges it. A price has one default currency and can hold amounts of its own in
 * others (currency_options), which are no conversion of the default ones: 20 cents can be 30 yen. Null when it has none
 * for the currency: what it charges there is then not known from the price.
 */
export function priceInCurrency(price: StripePrice, currency: string): StripePrice | null {
  const wanted = currency.toLowerCase();
  if (price.currency.toLowerCase() === wanted) return price;
  const option = price.currency_options?.[wanted];
  return option ? { ...price, currency: wanted, unit_amount_decimal: option.unit_amount_decimal ?? null, tiers: option.tiers ?? null } : null;
}

/** Translates a Stripe metered price into Kirbege's usage pricing, or explains why it cannot. */
export function stripeUsagePrice(price: StripePrice): UsagePrice | string {
  const digits = stripeMinorDigits(price.currency);
  const major = (v: string | null | undefined) => minorToMajor(v ?? '0', digits);
  if (price.billing_scheme === 'tiered') {
    if (!price.tiers || price.tiers.length === 0) return 'the price is tiered but Stripe returned no tiers';
    const tiers: Tier[] = price.tiers.map((t) => ({
      upTo: t.up_to === null ? 'inf' : String(t.up_to),
      unitPrice: major(t.unit_amount_decimal),
      ...(t.flat_amount_decimal && Number(t.flat_amount_decimal) !== 0 ? { flatFee: major(t.flat_amount_decimal) } : {}),
    }));
    return { type: price.tiers_mode === 'volume' ? 'volume' : 'graduated', tiers };
  }
  if (price.unit_amount_decimal === null || price.unit_amount_decimal === undefined) return 'the price has no fixed unit amount (customer-chosen amounts cannot be compared)';
  if (price.transform_quantity) {
    return { type: 'package', packageSize: String(price.transform_quantity.divide_by), packagePrice: major(price.unit_amount_decimal), round: price.transform_quantity.round };
  }
  return { type: 'per_unit', unitPrice: major(price.unit_amount_decimal) };
}

export async function fetchPrice(client: StripeClient, ref: { price?: string; lookupKey?: string }): Promise<StripePrice | string> {
  if (ref.price) {
    try {
      return await client.request<StripePrice>('GET', `/v1/prices/${encodeURIComponent(ref.price)}`, { expand: { 0: 'tiers' } });
    } catch (err) {
      if ((err as { status?: number }).status === 404) return `price ${ref.price} does not exist in this Stripe account (test mode)`;
      throw err;
    }
  }
  const list = await client.request<{ data: StripePrice[] }>('GET', '/v1/prices', { lookup_keys: { 0: ref.lookupKey! }, expand: { 0: 'data.tiers' } });
  if (list.data.length === 0) return `no price has lookup key "${ref.lookupKey}" in this Stripe account (test mode)`;
  return list.data[0]!;
}

export interface DriftOptions {
  /** Payload keys each recorded app sends (from scenario eventsFile settings), checked against the meter. */
  payloadKeys?: PayloadKeys[];
  /** Restrict to these plan names. */
  plans?: string[];
}

export async function checkStripeDrift(client: StripeClient, file: TestFile, opts: DriftOptions = {}): Promise<DriftResult> {
  const names = Object.keys(file.plans).filter((n) => !opts.plans || opts.plans.includes(n));
  const results: PlanDrift[] = [];

  for (const name of names) {
    const { stripe: link, ...rest } = file.plans[name]!;
    const plan = rest as PricingModel;
    const r: PlanDrift = { plan: name, findings: [], samples: [] };
    results.push(r);
    const error = (message: string) => r.findings.push({ level: 'error', message });
    const warn = (message: string) => r.findings.push({ level: 'warning', message });
    const note = (message: string) => r.findings.push({ level: 'note', message });

    if (!link) {
      note('not linked to a Stripe price (add stripe: { price: price_... } or { lookupKey: ... } to check it)');
      continue;
    }
    const price = await fetchPrice(client, link);
    if (typeof price === 'string') {
      error(price);
      continue;
    }
    r.price = price.id;
    if (!price.active) warn(`price ${price.id} is archived (inactive): new subscriptions cannot use it`);
    if (price.currency !== plan.currency.toLowerCase()) error(`currency: file says ${plan.currency.toUpperCase()}, Stripe price is ${price.currency.toUpperCase()}`);
    if (price.type !== 'recurring' || price.recurring?.usage_type !== 'metered') {
      error(`price ${price.id} is not a metered recurring price (${price.type}${price.recurring ? `, ${price.recurring.usage_type}` : ''}), so meter events never reach it`);
    }

    // The meter the price bills from.
    const meterId = price.recurring?.meter ?? undefined;
    if (price.recurring?.usage_type === 'metered' && !meterId) error(`price ${price.id} is not linked to a billing meter`);
    if (meterId) {
      r.meter = meterId;
      const meter = await client.request<StripeMeter>('GET', `/v1/billing/meters/${encodeURIComponent(meterId)}`);
      if (meter.status !== 'active') error(`meter ${meter.id} is ${meter.status}: Stripe rejects events sent to it`);
      if (meter.event_name !== file.meter.eventName) {
        error(`event name: file says "${file.meter.eventName}", the meter counts "${meter.event_name}"; events the app sends under the file's name are not billed`);
      }
      const formula = meter.default_aggregation?.formula;
      const aggregation = file.meter.aggregation ?? 'sum';
      if (formula && formula !== aggregation) error(`aggregation: file says ${aggregation}, the meter uses ${formula}`);
      const window = meter.event_time_window ?? undefined;
      if (window !== file.meter.eventTimeWindow) {
        error(window
          ? `time window: the meter keeps one event per customer and ${window} (event_time_window), and the file ${file.meter.eventTimeWindow ? `says ${file.meter.eventTimeWindow}` : 'has none'}; set meter.eventTimeWindow: ${window}, or every event in a ${window} is modelled as counted`
          : `time window: the file says the meter keeps one event per ${file.meter.eventTimeWindow}, and the meter has no event_time_window: it counts every event`);
      }
      for (const keys of opts.payloadKeys ?? []) {
        const c = meter.customer_mapping?.event_payload_key;
        const v = meter.value_settings?.event_payload_key;
        if (c && c !== keys.customerKey) error(`${keys.source}: the app's customer is read from payload "${keys.customerKey}", the meter reads "${c}"`);
        if (v && v !== keys.valueKey && aggregation !== 'count') error(`${keys.source}: the app's value is read from payload "${keys.valueKey}", the meter reads "${v}"`);
      }
    }

    // Base fee against its licensed price.
    if (link.basePrice) {
      const base = await fetchPrice(client, { price: link.basePrice });
      if (typeof base === 'string') error(base);
      else {
        const amount = base.unit_amount_decimal ? minorToMajor(base.unit_amount_decimal, stripeMinorDigits(base.currency)) : undefined;
        if (base.recurring?.usage_type !== 'licensed') error(`base price ${base.id} is not a licensed (flat) recurring price`);
        if (!base.active) warn(`base price ${base.id} is archived (inactive)`);
        if (amount === undefined || !sameAmount(amount, String(plan.baseFee ?? '0')) || base.currency !== plan.currency.toLowerCase()) {
          error(`base fee: file says ${money(String(plan.baseFee ?? '0'), plan.currency)}, Stripe price ${base.id} charges ${money(amount ?? '?', base.currency)}`);
        }
      }
    } else if (plan.baseFee !== undefined && Number(plan.baseFee) !== 0) {
      note(`baseFee ${money(String(plan.baseFee), plan.currency)} not checked (add stripe.basePrice)`);
    }
    if (plan.minimumCharge !== undefined) note('minimumCharge is not part of a Stripe price; not checked');
    if (plan.maxBillableUnits !== undefined) note('maxBillableUnits is not part of a Stripe price; not checked (usage above it is compared as billed)');

    // Behaviour: the usage charge at each sample quantity.
    const usage = stripeUsagePrice(price);
    if (typeof usage === 'string') {
      error(usage);
      continue;
    }
    if (price.currency !== plan.currency.toLowerCase()) continue; // amounts in different currencies are not comparable
    // A plan on another scale than Stripe's for the currency (JPY without minorUnitDigits: 0, KWD without 3) rounds
    // differently from Stripe and is out by 10 or 100 times against Stripe's invoices: say so plainly.
    for (const w of stripeScaleWarnings({ [name]: plan })) warn(w.replace(`Plan ${name}: `, ''));
    compareUsage(r, plan, { currency: price.currency, minorUnitDigits: stripeMinorDigits(price.currency), usage });
  }

  if (!results.some((p) => p.price || p.findings.some((f) => f.level === 'error'))) {
    throw new Error('No plan is linked to a Stripe price. Add stripe: { price: price_... } (or { lookupKey: ... }) to a plan.');
  }
  return { plans: results, ok: results.every((p) => !p.findings.some((f) => f.level === 'error')) };
}

export function formatDrift(result: DriftResult): string {
  return formatDriftFor(result, 'Stripe');
}
