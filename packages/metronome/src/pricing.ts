/**
 * Metronome prices, read (never written) for `kirbege drift --from metronome` and `kirbege import --from
 * metronome`: the rate a rate card charges for a plan's product, translated into Kirbege's pricing.
 *
 * Verified in a Metronome sandbox on 3 December 2026:
 *   - POST /v1/contract-pricing/rate-cards/getRates { rate_card_id, at, selectors: [{ product_id }] } returns the
 *     rates in force at `at`; a usage product's FLAT rate is a price per unit; prices are in the credit type's
 *     units ("USD (cents)": cents, and may be fractional).
 *   - TIERED rates list tiers by width (`size`; the last has none) and are graduated: 2,050 units on tiers of
 *     1,000 at 0 and 9,000 at 20 were invoiced as two lines, 1,000 × 0 and 1,050 × 20.
 *   - POST /v1/contract-pricing/products/get gives the product's billable metric (`current.billable_metric_id`).
 * Not modelled: rates overridden in a customer's contract, commits and credits, and non-fiat credit types.
 */
import { compareUsage, minorToMajor, type DriftResult, type PlanDrift, type TestFile } from '@kirbege/core';
import type { PricingModel, Tier, UsagePrice } from '@kirbege/pricing-engine';
import type { MetronomeClient } from './client.js';

export interface MetronomeRate {
  rate_type: string;
  price?: number;
  tiers?: { price: number; size?: number }[];
  credit_type?: { id: string; name: string };
}
interface RateRow { product_id: string; product_name?: string; starting_at?: string; ending_before?: string | null; rate: MetronomeRate }

/** A number as a plain decimal string (no exponent), exactly as JSON gave it. */
function plain(n: number): string {
  const s = String(n);
  if (!/e/i.test(s)) return s;
  return n.toFixed(20).replace(/\.?0+$/, '');
}

/** "USD (cents)" → usd with 2 digits; anything else is a custom credit type, not money. */
export function fiatOf(creditType: { name: string } | undefined): { currency: string; digits: number } | null {
  const m = /^([A-Z]{3}) \(cents\)$/.exec(creditType?.name ?? '');
  return m ? { currency: m[1]!.toLowerCase(), digits: 2 } : null;
}

/** Translates a Metronome usage rate into Kirbege's usage pricing (major units), or says why it cannot. */
export function metronomeUsagePrice(rate: MetronomeRate): { currency: string; minorUnitDigits: number; usage: UsagePrice } | string {
  const fiat = fiatOf(rate.credit_type);
  if (!fiat) return `the rate is in credit type "${rate.credit_type?.name ?? '?'}", not a currency: Kirbege compares money only`;
  const major = (cents: number) => minorToMajor(plain(cents), fiat.digits);
  if (rate.rate_type === 'FLAT') {
    if (typeof rate.price !== 'number') return 'the FLAT rate has no price';
    return { currency: fiat.currency, minorUnitDigits: fiat.digits, usage: { type: 'per_unit', unitPrice: major(rate.price) } };
  }
  if (rate.rate_type === 'TIERED') {
    if (!rate.tiers?.length) return 'the TIERED rate has no tiers';
    let upTo = 0;
    const tiers: Tier[] = rate.tiers.map((t, i) => {
      const last = i === rate.tiers!.length - 1;
      if (!last && typeof t.size !== 'number') throw new Error('a tier other than the last has no size');
      if (!last) upTo += t.size!;
      return { upTo: last && t.size === undefined ? 'inf' : String(last ? upTo + t.size! : upTo), unitPrice: major(t.price) };
    });
    if (tiers.at(-1)!.upTo !== 'inf') tiers.push({ upTo: 'inf', unitPrice: tiers.at(-1)!.unitPrice });
    return { currency: fiat.currency, minorUnitDigits: fiat.digits, usage: { type: 'graduated', tiers } };
  }
  return `the ${rate.rate_type} rate cannot be compared (Kirbege reads FLAT and TIERED usage rates)`;
}

export async function fetchMetronomeRate(client: MetronomeClient, rateCard: string, product: string, at: string): Promise<RateRow | null> {
  const res = await client.request<{ data: RateRow[] }>('POST', '/v1/contract-pricing/rate-cards/getRates', { body: { rate_card_id: rateCard, at, selectors: [{ product_id: product }] } });
  return res.data.find((r) => r.product_id === product) ?? null;
}

/** A product's tags as they are now (POST /v1/contract-pricing/products/get, `current.tags`; a read). */
export async function fetchMetronomeProductTags(client: MetronomeClient, product: string): Promise<string[]> {
  const p = await client.request<{ data: { current?: { tags?: string[] | null } } }>('POST', '/v1/contract-pricing/products/get', { body: { id: product } });
  return p.data.current?.tags ?? [];
}

/** Compares each plan linked to a Metronome rate card and product with the rate in force at `at`. */
export async function checkMetronomeDrift(client: MetronomeClient, file: TestFile, opts: { at: string; plans?: string[] }): Promise<DriftResult> {
  const names = Object.keys(file.plans).filter((n) => !opts.plans || opts.plans.includes(n));
  const results: PlanDrift[] = [];
  for (const name of names) {
    const { metronome: link, ...rest } = file.plans[name]! as typeof file.plans[string] & { metronome?: { rateCard?: string; product?: string; billableMetric?: string } };
    const plan = rest as PricingModel;
    const r: PlanDrift = { plan: name, findings: [], samples: [] };
    results.push(r);
    if (!link?.rateCard || !link.product) {
      r.findings.push({ level: 'note', message: 'not linked to a Metronome rate card and product (add metronome: { rateCard: <id>, product: <id> } to check it)' });
      continue;
    }
    const product = await client.request<{ data: { type?: string; archived_at?: string | null; current?: { name?: string; billable_metric_id?: string } } }>('POST', '/v1/contract-pricing/products/get', { body: { id: link.product } });
    if (product.data.archived_at) r.findings.push({ level: 'warning', message: `product ${link.product} is archived` });
    const metric = product.data.current?.billable_metric_id;
    if (link.billableMetric && metric && metric !== link.billableMetric) r.findings.push({ level: 'error', message: `product ${link.product} bills billable metric ${metric}; the config says ${link.billableMetric}` });
    const row = await fetchMetronomeRate(client, link.rateCard, link.product, opts.at);
    r.price = `rate card ${link.rateCard}, product ${product.data.current?.name ?? link.product}`;
    if (!row) { r.findings.push({ level: 'error', message: `rate card ${link.rateCard} has no rate for product ${link.product} at ${opts.at}` }); continue; }
    let usage: ReturnType<typeof metronomeUsagePrice>;
    try { usage = metronomeUsagePrice(row.rate); } catch (err) { usage = (err as Error).message; }
    if (typeof usage === 'string') { r.findings.push({ level: 'error', message: usage }); continue; }
    if (usage.currency !== plan.currency.toLowerCase()) { r.findings.push({ level: 'error', message: `currency: file says ${plan.currency.toUpperCase()}, the rate is in ${usage.currency.toUpperCase()}` }); continue; }
    if (plan.baseFee !== undefined && Number(plan.baseFee) !== 0) r.findings.push({ level: 'note', message: 'baseFee is a subscription or recurring commit in Metronome; not checked' });
    if (plan.minimumCharge !== undefined) r.findings.push({ level: 'note', message: 'minimumCharge is not part of a rate; not checked' });
    r.findings.push({ level: 'note', message: 'rates overridden in a customer\'s contract are not read' });
    compareUsage(r, plan, usage);
  }
  if (!results.some((p) => p.price)) throw new Error('No plan is linked to a Metronome rate card. Add metronome: { rateCard: <id>, product: <id> } to a plan.');
  return { plans: results, ok: results.every((p) => !p.findings.some((f) => f.level === 'error')), provider: 'Metronome' };
}

/** The plan a rate card's rate describes, for `kirbege import --from metronome`. */
export async function importMetronomePlan(client: MetronomeClient, rateCard: string, product: string, at: string): Promise<Record<string, unknown>> {
  const row = await fetchMetronomeRate(client, rateCard, product, at);
  if (!row) throw new Error(`rate card ${rateCard} has no rate for product ${product} at ${at}`);
  const usage = metronomeUsagePrice(row.rate);
  if (typeof usage === 'string') throw new Error(usage);
  const p = await client.request<{ data: { current?: { billable_metric_id?: string } } }>('POST', '/v1/contract-pricing/products/get', { body: { id: product } });
  const metric = p.data.current?.billable_metric_id;
  return { currency: usage.currency, usage: usage.usage, metronome: { ...(metric ? { billableMetric: metric } : {}), product, rateCard } };
}
