/**
 * What each injected fault should look like to a correct reconciler, computed by the oracle alone: the affected
 * customers, the money per customer (expected minus billed, in cents: positive means under-billed), the finding
 * categories a correct detection would carry, the confidences that are acceptable, and the references the evidence
 * should point at. Nothing here reads Kirbege's output or uses its code.
 */
import { CONTRACT, CREDIT_APP, SUBSCRIPTION_METERS } from './contract.js';
import type { FaultKind } from './faults.js';
import { customerByAccount, type MeterId, type UsageEvent } from './model.js';
import type { OracleResult } from './oracle/oracle.js';
import { creditAppliedMinor, priceMinor } from './oracle/pricing.js';
import { Q, sumQ } from './oracle/rational.js';
import type { Injection } from './pipeline.js';

export type Category = 'missing_usage' | 'duplicate_usage' | 'quantity_mismatch' | 'customer_attribution' | 'delayed_usage' | 'not_in_ledger' | 'unexplained_difference' | 'invoice_quantity' | 'pricing' | 'unbilled_overage' | 'missing_invoice' | 'identifier_mismatch' | 'unmapped_customer' | 'duplicate_invoice' | 'non_billable_usage' | 'unexpected_charge' | 'unpriced_usage';
export type Confidence = 'confirmed' | 'potential' | 'investigate';

export interface ExpectedDefect {
  fault: FaultKind;
  /** The meters whose reconciliation should show it. */
  meters: MeterId[];
  /** Expected minus billed, per affected customer, in cents. */
  impactMinor: Record<string, number>;
  categories: Category[];
  /** Confidences a correct detection may carry. */
  confidence: Confidence[];
  /**
   * For event faults, the usage keys the fault touched: a finding belongs to the defect only if it names one of
   * them. For invoice faults, the invoice ID.
   */
  refs: string[];
  /** Event faults are matched by their keys; invoice faults by customer, meter and category. */
  matchBy: 'keys' | 'invoice';
}

/**
 * The categories and confidences a correct detection would have. Chosen from what each fault is, not from what
 * Kirbege reports; where Kirbege's own rules make a weaker confidence the honest one, the reason is given.
 */
const SPEC: Record<FaultKind, { categories: Category[]; confidence: Confidence[] }> = {
  missing_events: { categories: ['missing_usage'], confidence: ['confirmed'] },
  // A retry under a new identifier is recognised by customer, quantity and time only, so potential is honest.
  duplicate_events: { categories: ['duplicate_usage'], confidence: ['confirmed', 'potential'] },
  wrong_customer: { categories: ['customer_attribution'], confidence: ['confirmed'] },
  wrong_price: { categories: ['pricing'], confidence: ['confirmed'] },
  wrong_quantity: { categories: ['quantity_mismatch'], confidence: ['confirmed'] },
  // Credit granted during the period could explain a difference, which the balance file cannot rule out.
  missing_credit: { categories: ['pricing'], confidence: ['confirmed', 'potential'] },
  late_events: { categories: ['delayed_usage'], confidence: ['confirmed'] },
  // A one-off charge may have been agreed (a setup fee, services); nothing in the inputs says it was not, so
  // investigate is the honest confidence.
  unexpected_charge: { categories: ['unexpected_charge'], confidence: ['investigate'] },
  // The ledger holds the run and marks it non-billable, and the provider counted it: provable from the inputs.
  failed_job_billed: { categories: ['non_billable_usage'], confidence: ['confirmed'] },
  // Sent, but rejected or dropped by the provider's documented rules, which the send log and the meter model prove:
  // the usage was never billed.
  // Too old is a timing fault: Kirbege files it with usage that arrived outside the billed window. Either name is
  // right, as long as the money is counted.
  too_old_backfill: { categories: ['missing_usage', 'delayed_usage'], confidence: ['confirmed'] },
  // This customer's prepaid credit paid for part of their invoices, and a run on this meter is not given the balance: credit
  // may have been left for the usage that was lost.
  clock_skew: { categories: ['missing_usage'], confidence: ['confirmed', 'potential'] },
  shared_identifier: { categories: ['missing_usage'], confidence: ['confirmed'] },
  wrong_tier_mode: { categories: ['pricing'], confidence: ['confirmed'] },
};

const inv = (account: string, app: string) => `in_ref_${account.slice(5)}_${app}`;

export function expectedDefects(injected: readonly Injection[], truth: OracleResult, events: readonly UsageEvent[]): ExpectedDefect[] {
  const qty = new Map<string, Q>();
  for (const e of events) if (!qty.has(e.idempotencyKey)) qty.set(e.idempotencyKey, Q.parse(e.quantity));
  const units = (c: string, m: MeterId) => truth.byCustomer.get(c)!.get(m)!.units;
  const price = (m: MeterId, u: Q) => priceMinor(CONTRACT[m].price, u);
  const moved = (keys: string[]) => sumQ(keys.map((k) => qty.get(k)!));
  const delta = (c: string, m: MeterId, change: Q) => Number(price(m, units(c, m)) - price(m, units(c, m).add(change)));

  const built = injected.map(({ fault: f, keys }): ExpectedDefect => {
    const base = { fault: f.kind, ...SPEC[f.kind], refs: keys, matchBy: 'keys' as const };
    switch (f.kind) {
      case 'missing_events':
      case 'late_events':
      case 'too_old_backfill':
      case 'clock_skew':
        return { ...base, meters: [f.meter], impactMinor: { [f.customer]: delta(f.customer, f.meter, Q.zero.sub(moved(keys))) } };
      case 'duplicate_events':
        return { ...base, meters: [f.meter], impactMinor: { [f.customer]: delta(f.customer, f.meter, moved(keys)) } };
      case 'wrong_customer':
        return { ...base, meters: [f.meter], impactMinor: { [f.customer]: delta(f.customer, f.meter, Q.zero.sub(moved(keys))), [f.to]: delta(f.to, f.meter, moved(keys)) } };
      case 'wrong_quantity': {
        const extra = moved(keys).mul(Q.of(BigInt(f.factor - 1)));
        return { ...base, meters: [f.meter], impactMinor: { [f.customer]: delta(f.customer, f.meter, extra) } };
      }
      case 'failed_job_billed':
        // Failed runs are not in the truth's billable units; billing them adds their quantity.
        return { ...base, meters: ['trigger_task_runs'], impactMinor: { [f.customer]: delta(f.customer, 'trigger_task_runs', moved(keys)) } };
      case 'wrong_price': {
        const u = units(f.customer, f.meter);
        return { ...base, matchBy: 'invoice', refs: [inv(f.customer, CONTRACT[f.meter].source)], meters: [f.meter], impactMinor: { [f.customer]: Number(price(f.meter, u) - priceMinor({ model: 'per_unit', unitPrice: f.unitPrice }, u)) } };
      }
      case 'missing_credit': {
        const charges = truth.invoiceTotals.get(f.customer)!.get(CREDIT_APP)!.chargesMinor;
        const credit = creditAppliedMinor(customerByAccount.get(f.customer)!.credit, charges);
        return { ...base, matchBy: 'invoice', refs: [inv(f.customer, CREDIT_APP)], meters: SUBSCRIPTION_METERS[CREDIT_APP], impactMinor: { [f.customer]: -Number(credit) } };
      }
      case 'unexpected_charge':
        return { ...base, matchBy: 'invoice', refs: [inv(f.customer, f.app)], meters: SUBSCRIPTION_METERS[f.app], impactMinor: { [f.customer]: -f.amountMinor } };
      case 'shared_identifier':
        return { ...base, meters: ['trigger_compute_seconds'], impactMinor: { [f.customer]: delta(f.customer, 'trigger_compute_seconds', Q.zero.sub(moved(keys))) } };
      case 'wrong_tier_mode': {
        const spec = CONTRACT[f.meter].price;
        if (spec.model === 'per_unit') throw new Error(`wrong_tier_mode needs a tiered price; ${f.meter} is per unit`);
        const u = units(f.customer, f.meter);
        return { ...base, matchBy: 'invoice', refs: [inv(f.customer, CONTRACT[f.meter].source)], meters: [f.meter], impactMinor: { [f.customer]: Number(price(f.meter, u) - priceMinor({ model: f.mode, tiers: spec.tiers }, u)) } };
      }
    }
  });
  // Money can go back on a Stripe invoice in ways Kirbege does not read (a balance credit, a dispute), so over-billing is
  // potential there and never confirmed (2026-12-17). A fault that moves usage has a side of each.
  const honest = built.map((d): ExpectedDefect => {
    const impacts = Object.values(d.impactMinor);
    if (!impacts.some((x) => x < 0) || !d.confidence.includes('confirmed')) return d;
    return { ...d, confidence: impacts.some((x) => x > 0) ? [...new Set<Confidence>([...d.confidence, 'potential'])] : ['potential'] };
  });
  // Where the contract prices by volume, more units can cost less, and Kirbege confirms nothing there (2026-12-17).
  return honest.map((d) => (d.meters.some((m) => CONTRACT[m].price.model === 'volume') && d.confidence.includes('confirmed') ? { ...d, confidence: d.meters.length > 1 ? [...new Set<Confidence>([...d.confidence, 'potential'])] : ['potential'] } : d));
}

