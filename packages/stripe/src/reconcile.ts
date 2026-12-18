import { Decimal } from '@kirbege/core';
/**
 * Stripe side of reconciliation: what a Stripe meter counted per customer over a period, from its event
 * summaries (GET only; test mode, as every Kirbege Stripe command).
 */
import type { TestFile } from '@kirbege/core';
import { StripeApiError, type StripeClient } from './client.js';
import { fetchPrice } from './drift.js';

export class StripeReconcileError extends Error {
  override name = 'StripeReconcileError';
}

/** Finds the meter a plan bills from, through its `stripe` price link. */
export async function meterForPlan(client: StripeClient, file: TestFile, plan?: string): Promise<string> {
  const linked = Object.entries(file.plans).filter(([name, p]) => p.stripe && (!plan || name === plan));
  if (linked.length === 0) throw new StripeReconcileError(plan ? `plan "${plan}" has no stripe link` : 'no plan has a stripe link; pass --meter mtr_... or link a plan with stripe: { price: ... }');
  if (linked.length > 1 && !plan) throw new StripeReconcileError(`several plans are linked to Stripe (${linked.map(([n]) => n).join(', ')}); choose one with --plan`);
  const price = await fetchPrice(client, linked[0]![1].stripe!);
  if (typeof price === 'string') throw new StripeReconcileError(price);
  if (!price.recurring?.meter) throw new StripeReconcileError(`price ${price.id} is not linked to a billing meter`);
  return price.recurring.meter;
}

/**
 * The meter one plan's usage is counted by, or undefined where no Stripe meter counts it: the plan has no `stripe` link,
 * or its price is billed from no meter (a flat fee). For a caller that asks about every plan in the file, not only the
 * one a run is for. A price Stripe does not have is still an error: where that plan is counted is not known.
 */
export async function meterOfPlan(client: StripeClient, file: TestFile, plan: string): Promise<string | undefined> {
  const link = file.plans[plan]?.stripe;
  if (!link) return undefined;
  const price = await fetchPrice(client, link);
  if (typeof price === 'string') throw new StripeReconcileError(price);
  return price.recurring?.meter ?? undefined;
}

const toUnix = (iso: string, flag: string): number => {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms) || !/(Z|[+-]\d{2}:\d{2})$/i.test(iso)) throw new StripeReconcileError(`${flag} must be ISO-8601 with a timezone (got "${iso}")`);
  if (ms % 60_000 !== 0) throw new StripeReconcileError(`${flag} must be on a whole minute: Stripe aggregates meter summaries by minute (got "${iso}")`);
  return ms / 1000;
};

/** Total counted by the meter for each customer in [start, end). */
/** How a meter makes one number of its events ("sum", "count" or "last"). Undefined where Stripe does not show the meter. */
export async function fetchStripeMeterFormula(client: StripeClient, meterId: string): Promise<string | undefined> {
  try {
    return (await client.request<{ default_aggregation?: { formula?: string } }>('GET', `/v1/billing/meters/${encodeURIComponent(meterId)}`)).default_aggregation?.formula;
  } catch (err) {
    if (err instanceof StripeApiError && err.status >= 400 && err.status < 500) return undefined;
    throw err;
  }
}

/**
 * What the meter counted per customer over [start, end). A customer Stripe doesn't know (a wrong ID in the send log:
 * Stripe answers 400 resource_missing "No such customer") counted nothing: it gets "0" and is listed in `notFound`, instead of failing
 * the whole read. Values are summed exactly (meter values may be decimals).
 */
export async function fetchStripeMeterUsage(client: StripeClient, meterId: string, customers: string[], start: string, end: string, notFound: string[] = []): Promise<Record<string, string>> {
  const startTime = toUnix(start, '--start');
  const endTime = toUnix(end, '--end');
  if (endTime <= startTime) throw new StripeReconcileError('--end must be after --start');
  const out: Record<string, string> = {};
  for (const customer of customers) {
    let total = new Decimal(0);
    let startingAfter: string | undefined;
    try {
      for (;;) {
        const page = await client.request<{ data: { id: string; aggregated_value: number | string }[]; has_more?: boolean }>(
          'GET', `/v1/billing/meters/${encodeURIComponent(meterId)}/event_summaries`,
          { customer, start_time: startTime, end_time: endTime, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) },
        );
        for (const d of page.data) total = total.plus(String(d.aggregated_value));
        if (!page.has_more || page.data.length === 0) break;
        startingAfter = page.data.at(-1)!.id;
      }
    } catch (err) {
      // Unknown, not zero: the run reports it to investigate (a wrong customer ID would otherwise read as total loss).
      if (err instanceof StripeApiError && err.code === 'resource_missing' && /no such customer/i.test(err.message)) { notFound.push(customer); continue; }
      throw err;
    }
    out[customer] = total.toString();
  }
  return out;
}
