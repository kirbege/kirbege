/**
 * Usage revenue watched: what hosted plans are priced by. For each calendar month, the expected usage charges of every
 * project (the latest run of each billing period that starts in that month; sample data left out), per currency.
 * A plan's band is compared with the average of the last three complete months, in USD only: other currencies are
 * shown as measured and compared by hand, never converted with a guessed rate. Exact integer minor units throughout.
 */
import type { Tx } from './db.js';
import { limitsFor, NEXT_PLAN } from './orgs.js';

export interface MonthTotal { month: string; currency: string; minorUnitDigits: number; expectedMinor: bigint }

export interface UsageRevenue {
  /** The last three complete months, oldest first, per currency. */
  months: MonthTotal[];
  /** Average of those months in USD minor units (cents), or null without USD runs. */
  averageUsdMinor: bigint | null;
  /** Currencies measured but not compared with a USD band. */
  otherCurrencies: string[];
  /** The plan's band top in USD, or null when the plan has none. */
  bandUsd: number | null;
  /** How many of the last months, counting back from the latest, were above the band (USD). */
  monthsAbove: number;
  /** Set after two complete months in a row above the band: the plan to move to. */
  upgradeTo: string | null;
}

const monthOf = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

export async function usageRevenueWatched(tx: Tx, plan: string, now: Date): Promise<UsageRevenue> {
  // The three complete calendar months before this one.
  const months = [3, 2, 1].map((back) => monthOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))));
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const rows = await tx.query<{ month: string; currency: string; digits: number; expected: string }>(
    `with latest as (
       select distinct on (project_id, period_start, period_end, lower(currency)) period_start, currency, minor_unit_digits, customers
       from runs where not sample and period_start >= $1 and period_start < $2
       order by project_id, period_start, period_end, lower(currency), generated_at desc)
     select to_char(period_start at time zone 'UTC', 'YYYY-MM') as month, lower(currency) as currency, minor_unit_digits as digits,
            -- A customer whose plan the run could not tell is priced at one that may not be theirs: left out.
            coalesce(sum((c->>'expectedChargeMinor')::bigint) filter (where not coalesce((c->>'priceUnknown')::boolean, false)), 0)::text as expected
     from latest, jsonb_array_elements(customers) c
     group by 1, 2, 3 order by 1, 2, 3 desc`,
    [from, to],
  );
  // Two projects can write one currency with different decimals: added in the most any of them has.
  const digitsOf = new Map<string, number>();
  for (const r of rows) digitsOf.set(r.currency, Math.max(digitsOf.get(r.currency) ?? 0, Number(r.digits)));
  const totals: MonthTotal[] = [];
  for (const r of rows) {
    const minorUnitDigits = digitsOf.get(r.currency)!;
    const expectedMinor = BigInt(r.expected) * 10n ** BigInt(minorUnitDigits - Number(r.digits));
    const same = totals.find((t) => t.month === r.month && t.currency === r.currency);
    if (same) same.expectedMinor += expectedMinor; else totals.push({ month: r.month, currency: r.currency, minorUnitDigits, expectedMinor });
  }
  // Cents, as the bands are: what is finer than that is dropped, below a band's own precision.
  const usdDigits = digitsOf.get('usd') ?? 2;
  const cents = (minor: bigint) => (usdDigits >= 2 ? minor / 10n ** BigInt(usdDigits - 2) : minor * 10n ** BigInt(2 - usdDigits));
  const usd = months.map((m) => cents(totals.find((t) => t.month === m && t.currency === 'usd')?.expectedMinor ?? 0n));
  const hasUsd = totals.some((t) => t.currency === 'usd');
  const bandUsd = limitsFor(plan).usageRevenueUsd;
  const bandMinor = bandUsd === null ? null : BigInt(bandUsd) * 100n;
  let monthsAbove = 0;
  if (bandMinor !== null) for (let i = usd.length - 1; i >= 0 && usd[i]! > bandMinor; i--) monthsAbove++;
  return {
    months: totals,
    averageUsdMinor: hasUsd ? usd.reduce((a, b) => a + b, 0n) / 3n : null,
    otherCurrencies: [...new Set(totals.filter((t) => t.currency !== 'usd').map((t) => t.currency))],
    bandUsd,
    monthsAbove,
    upgradeTo: monthsAbove >= 2 ? (NEXT_PLAN[plan] ?? null) : null,
  };
}
