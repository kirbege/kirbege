import { isZero } from './decimal.js';

/** A plan as its link in the config names it: what its usage is billed under, its fee, and the provider's own code for it. */
export interface PlanRef { plan: string; usage: string; fee?: string; code?: string }

/**
 * The plan each customer is on, read from what their invoices bill for the period. Only where that says one: several
 * plans of the config can be billed under the same metric, product or price, and a customer priced with another's plan
 * has a confirmed difference on a right invoice (2026-12-16 review: every reader took one of them, the same for every
 * customer). What else the invoice says narrows it down: the provider's code for the plan, or the fee billed beside
 * the usage. What is left open leaves the price unknown (AssuranceInput.priceUnknown).
 */
export function plansBilled(provider: string, links: PlanRef[]) {
  const all = new Map<string, PlanRef[]>();
  for (const l of links) all.set(l.usage, [...(all.get(l.usage) ?? []), l]);
  interface Seen { usage: string; codes: string[]; units: boolean }
  const seen = new Map<string, Seen[]>();
  const fees = new Map<string, Set<string>>();
  return {
    /** Whether a plan's usage is billed under this. */
    has: (usage: string | null | undefined): boolean => usage !== null && usage !== undefined && all.has(usage),
    /** A usage line for the period. `codes`: the provider's code for the plan it is billed on, where it says (several: one of them). */
    bills(customer: string, usage: string, line: { quantity?: string | number | null; codes?: (string | null | undefined)[] } = {}) {
      const units = line.quantity === null || line.quantity === undefined || !isZero(line.quantity);
      const entry = { usage, codes: (line.codes ?? []).filter((c): c is string => Boolean(c)), units };
      const list = seen.get(customer);
      if (list) list.push(entry); else seen.set(customer, [entry]);
    },
    /** A fixed fee billed for the period, by what the plans' links call it. */
    billsFee(customer: string, fee: string) { fees.set(customer, (fees.get(customer) ?? new Set()).add(fee)); },
    /**
     * `invoiced`: everyone with an invoice for the period, also one that bills no usage (a provider may write no line
     * for usage that costs nothing). Such an invoice names a plan only by its fee.
     */
    settle(invoiced: Iterable<string> = []): { customerPlans: Record<string, string>; priceUnknown: Record<string, string> } {
      const customerPlans: Record<string, string> = {};
      const priceUnknown: Record<string, string> = {};
      const named = new Set(links.map((l) => l.plan));
      for (const customer of new Set(invoiced)) {
        if (seen.has(customer)) continue;
        const byFee = [...new Set(links.filter((l) => l.fee !== undefined && fees.get(customer)?.has(l.fee)).map((l) => l.plan))];
        if (byFee.length === 1) customerPlans[customer] = byFee[0]!;
        else if (named.size > 1) priceUnknown[customer] = `their ${provider} invoice bills no usage, so it does not say which of the plans (${[...named].join(', ')}) is theirs: name it with --customer-plans`;
      }
      for (const [customer, every] of seen) {
        // A line of 0 units (a plan left, or not started) says nothing while another bills something.
        const lines = every.some((l) => l.units) ? every.filter((l) => l.units) : every;
        const plans = new Set<string>();
        for (const l of lines) {
          let fits = all.get(l.usage) ?? [];
          if (l.codes.length > 0 && fits.some((k) => k.code !== undefined)) {
            const named = fits.filter((k) => k.code !== undefined && l.codes.includes(k.code));
            fits = named.length > 0 ? named : fits.filter((k) => k.code === undefined);
            if (fits.length === 0) priceUnknown[customer] = `${provider} bills them on plan ${[...new Set(l.codes)].join(', ')}, which no plan in the config is linked to`;
          }
          const billed = fees.get(customer);
          const byFee = fits.filter((k) => k.fee !== undefined && billed?.has(k.fee));
          for (const k of byFee.length > 0 ? byFee : fits) plans.add(k.plan);
        }
        if (priceUnknown[customer]) continue;
        const names = [...plans];
        if (names.length === 1) customerPlans[customer] = names[0]!;
        else if (names.length > 1) {
          priceUnknown[customer] = new Set(lines.map((l) => l.usage)).size === 1
            ? `plans ${names.join(', ')} are billed under the same ${provider} reference (${lines[0]!.usage}), and the invoice does not say which is theirs: name it with --customer-plans`
            : `their invoices bill several plans for the period (${names.join(', ')}): name one with --customer-plans`;
        }
      }
      return { customerPlans, priceUnknown };
    },
  };
}
