/**
 * Lago prices, read (never written) for `kirbege drift --from lago` and `kirbege import --from lago`: a Lago plan
 * (GET /plans/{code}) and its charge for the config plan's billable metric, translated into Kirbege's pricing.
 *
 * Verified against a self-hosted Lago (v1.57.0) on 3 December 2026, with 2,500 units on one subscription
 * (GET /customers/{id}/current_usage):
 *   - graduated: ranges [0–1000 at 0], [1001–∞ at 0.002, flat 1] charged 4.00: the first range covers units up to
 *     its to_value, and a range's flat_amount is charged once usage reaches it;
 *   - package: amount 5, package_size 1000, free_units 100 charged 15.00: free units first, then whole packages
 *     rounded up;
 *   - standard: properties.amount per unit; amounts are decimal strings in major units; amount_cents (the
 *     subscription fee) in minor units.
 * Not modelled: percentage, volume with flat fees per range beyond Kirbege's tiers, dynamic and custom charges,
 * charge filters and per-group prices, and plan overrides on a subscription. A minimum is: the plan's minimum commitment
 * is on the fee and the usage together, as minimumCharge is here (Commitments::Minimum::CalculateTrueUpFeeService,
 * v1.57.0, read 2026-12-16), and a charge's own (`min_amount_cents`) is the same thing only where no fee is beside it.
 */
import { compareUsage, fileQuantity, isZero, minorToMajor, sameAmount, type DriftResult, type PlanDrift, type TestFile } from '@kirbege/core';
import type { PricingModel, Tier, UsagePrice } from '@kirbege/pricing-engine';
import { lagoDigits, type ReadOnlyClient } from './http.js';

interface Range { from_value: number; to_value: number | null; per_unit_amount: string; flat_amount: string }
export interface LagoCharge {
  billable_metric_code: string;
  charge_model: string;
  properties?: { amount?: string; graduated_ranges?: Range[]; volume_ranges?: Range[]; package_size?: number; free_units?: number };
  filters?: unknown[];
  min_amount_cents?: number;
}
export interface LagoPlan { code: string; name?: string; amount_cents: number; amount_currency: string; interval?: string; charges: LagoCharge[]; minimum_commitment?: { amount_cents: number } | null }

const nonZero = (v: string | undefined) => v !== undefined && !isZero(v);

/** Translates a Lago charge into Kirbege's usage pricing (and free units), or says why it cannot. */
export function lagoUsagePrice(charge: LagoCharge): { usage: UsagePrice; includedUnits?: string } | string {
  const p = charge.properties ?? {};
  if (charge.filters?.length) return `the ${charge.billable_metric_code} charge has filters (a price per group): not compared`;
  const tiers = (ranges: Range[]): Tier[] => ranges.map((r) => ({
    upTo: r.to_value === null ? 'inf' : String(r.to_value),
    unitPrice: r.per_unit_amount,
    ...(nonZero(r.flat_amount) ? { flatFee: r.flat_amount } : {}),
  }));
  switch (charge.charge_model) {
    case 'standard':
      return p.amount === undefined ? 'the standard charge has no amount' : { usage: { type: 'per_unit', unitPrice: p.amount } };
    case 'graduated':
      return p.graduated_ranges?.length ? { usage: { type: 'graduated', tiers: tiers(p.graduated_ranges) } } : 'the graduated charge has no ranges';
    case 'volume':
      return p.volume_ranges?.length ? { usage: { type: 'volume', tiers: tiers(p.volume_ranges) } } : 'the volume charge has no ranges';
    case 'package':
      if (!p.package_size || p.amount === undefined) return 'the package charge has no package size or amount';
      return { usage: { type: 'package', packageSize: String(p.package_size), packagePrice: p.amount, round: 'up' }, ...(p.free_units ? { includedUnits: String(p.free_units) } : {}) };
    default:
      return `the ${charge.charge_model} charge cannot be compared (Kirbege reads standard, graduated, volume and package charges)`;
  }
}

/** The least a Lago plan charges with this charge on it, in major units ('0' for no minimum), or why that cannot be a plan's minimum here. */
function lagoMinimum(plan: LagoPlan, charge: LagoCharge): { minimum: string } | string {
  const major = (cents: number | undefined) => minorToMajor(String(cents ?? 0), lagoDigits(plan.amount_currency));
  if (!charge.min_amount_cents) return { minimum: major(plan.minimum_commitment?.amount_cents) };
  if (plan.amount_cents || plan.minimum_commitment?.amount_cents) return `the ${charge.billable_metric_code} charge has a minimum of its own (${major(charge.min_amount_cents)}), beside ${plan.amount_cents ? 'a fee' : 'a commitment'} that does not count towards it: a plan's minimumCharge here is on the fee and the usage together, so it cannot be compared`;
  return { minimum: major(charge.min_amount_cents) };
}

export async function fetchLagoPlan(client: ReadOnlyClient, code: string): Promise<LagoPlan | null> {
  try {
    return (await client.get<{ plan: LagoPlan }>(`/plans/${encodeURIComponent(code)}`)).plan;
  } catch (err) {
    if ((err as { status?: number }).status === 404) return null;
    throw err;
  }
}

/** Compares each plan linked to a Lago plan code and billable metric with that plan's charge. */
export async function checkLagoDrift(client: ReadOnlyClient, file: TestFile, opts: { plans?: string[] } = {}): Promise<DriftResult> {
  const results: PlanDrift[] = [];
  for (const name of Object.keys(file.plans).filter((n) => !opts.plans || opts.plans.includes(n))) {
    const { lago: link, ...rest } = file.plans[name]!;
    const plan = rest as PricingModel;
    const r: PlanDrift = { plan: name, findings: [], samples: [] };
    results.push(r);
    if (!link?.plan || !link.billableMetric) {
      r.findings.push({ level: 'note', message: 'not linked to a Lago plan and billable metric (add lago: { plan: <code>, billableMetric: <code> } to check it)' });
      continue;
    }
    const lp = await fetchLagoPlan(client, link.plan);
    r.price = `Lago plan ${link.plan}, ${link.billableMetric}`;
    if (!lp) { r.findings.push({ level: 'error', message: `Lago has no plan ${link.plan}` }); continue; }
    const currency = lp.amount_currency.toLowerCase();
    if (currency !== plan.currency.toLowerCase()) { r.findings.push({ level: 'error', message: `currency: file says ${plan.currency.toUpperCase()}, Lago plan ${link.plan} is in ${lp.amount_currency}` }); continue; }
    const digits = lagoDigits(currency);
    const fee = minorToMajor(String(lp.amount_cents), digits);
    if (!sameAmount(fee, String(plan.baseFee ?? 0))) r.findings.push({ level: 'error', message: `base fee: file says ${String(plan.baseFee ?? '0')} ${currency.toUpperCase()}, Lago plan ${link.plan} charges ${fee}` });
    const charges = lp.charges.filter((c) => c.billable_metric_code === link.billableMetric);
    if (charges.length === 0) { r.findings.push({ level: 'error', message: `Lago plan ${link.plan} has no charge for ${link.billableMetric}: usage is counted and billed nothing` }); continue; }
    if (charges.length > 1) r.findings.push({ level: 'warning', message: `Lago plan ${link.plan} has ${charges.length} charges for ${link.billableMetric}; only the first is compared, and usage is billed by all of them` });
    const least = lagoMinimum(lp, charges[0]!);
    if (typeof least === 'string') r.findings.push({ level: 'error', message: least });
    else if (!sameAmount(least.minimum, String(plan.minimumCharge ?? 0))) r.findings.push({ level: 'error', message: `minimum charge: file says ${String(plan.minimumCharge ?? '0')} ${currency.toUpperCase()}, Lago plan ${link.plan} charges at least ${least.minimum}` });
    const usage = lagoUsagePrice(charges[0]!);
    if (typeof usage === 'string') { r.findings.push({ level: 'error', message: usage }); continue; }
    compareUsage(r, plan, { currency, minorUnitDigits: digits, ...usage });
  }
  if (!results.some((p) => p.price)) throw new Error('No plan is linked to a Lago plan. Add lago: { plan: <code>, billableMetric: <code> } to a plan.');
  return { plans: results, ok: results.every((p) => !p.findings.some((f) => f.level === 'error')), provider: 'Lago' };
}

/** The config plan a Lago plan's charge describes, for `kirbege import --from lago`. */
export async function importLagoPlan(client: ReadOnlyClient, code: string, billableMetric?: string): Promise<Record<string, unknown>> {
  const lp = await fetchLagoPlan(client, code);
  if (!lp) throw new Error(`Lago has no plan ${code}`);
  const charges = billableMetric ? lp.charges.filter((c) => c.billable_metric_code === billableMetric) : lp.charges;
  if (charges.length !== 1) throw new Error(billableMetric ? `Lago plan ${code} has ${charges.length} charges for ${billableMetric}` : `Lago plan ${code} has ${charges.length} charges: name the billable metric (plan=${code}:<metric>)`);
  const usage = lagoUsagePrice(charges[0]!);
  if (typeof usage === 'string') throw new Error(usage);
  const least = lagoMinimum(lp, charges[0]!);
  if (typeof least === 'string') throw new Error(least);
  const currency = lp.amount_currency.toLowerCase();
  const fee = minorToMajor(String(lp.amount_cents), lagoDigits(currency));
  return {
    currency,
    ...(isZero(fee) ? {} : { baseFee: fee }),
    ...(isZero(least.minimum) ? {} : { minimumCharge: least.minimum }),
    ...(usage.includedUnits ? { includedUnits: fileQuantity(usage.includedUnits) } : {}),
    usage: usage.usage,
    lago: { plan: code, billableMetric: charges[0]!.billable_metric_code },
  };
}
