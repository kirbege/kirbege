/**
 * The independent billing oracle: from the raw usage events alone, what each customer should be charged.
 *
 * It is the test's ground truth, so it is written separately from everything it checks: no import from
 * @kirbege/* (test/independence.test.ts fails on one), its own exact arithmetic (rational.ts), its own pricing
 * (pricing.ts). It reads the generator's events, not the copy the billing pipeline reads or the copy Kirbege reads.
 *
 * Rules (the synthetic contract):
 *   duplicate suppression  one charge per idempotency key; the first emission received wins
 *   billable               usage marked billable=false (internal traffic, failed task runs) is never charged
 *   attribution            the event's own account ID; events for an unknown account are counted as unattributed
 *   period                 usage belongs to the period of its timestamp, [start, end)
 *   late arrival           usage is owed whenever it arrives; arrivals after the period end and after the invoice
 *                          closes are counted, so a pipeline that cannot bill them shows up as leakage
 *   pricing                per meter (contract.ts), each line rounded once, half up, to cents
 *   credits                prepaid credit is used against the credited subscription's charges, never below zero
 */
import { CONTRACT, CREDIT_APP, SUBSCRIPTION_METERS } from '../contract.js';
import { CUSTOMERS, FINALIZED_AT, METERS, PERIOD, type MeterId, type SourceApp, type UsageEvent } from '../model.js';
import { creditAppliedMinor, priceMinor } from './pricing.js';
import { Q, sumQ } from './rational.js';

export interface MeterTruth {
  /** Distinct billable usage keys in the period. */
  usageKeys: string[];
  units: Q;
  chargeMinor: bigint;
}

export interface OracleResult {
  /** customer → meter → truth. */
  byCustomer: Map<string, Map<MeterId, MeterTruth>>;
  /** customer → app → invoice total after credit. */
  invoiceTotals: Map<string, Map<SourceApp, { chargesMinor: bigint; creditMinor: bigint; totalMinor: bigint }>>;
  stats: {
    emissions: number;
    duplicatesSuppressed: number;
    /** Duplicates whose quantity or customer differs from the first emission: a sign of a broken producer. */
    conflictingDuplicates: number;
    nonBillable: number;
    outsidePeriod: number;
    unattributed: number;
    lateWithinGrace: number;
    lateAfterClose: number;
  };
  expectedRevenueMinor: bigint;
}

const known = new Set(CUSTOMERS.map((c) => c.account));

export function runOracle(events: readonly UsageEvent[]): OracleResult {
  const start = Date.parse(PERIOD.start);
  const end = Date.parse(PERIOD.end);
  const close = Date.parse(FINALIZED_AT);
  const stats = { emissions: events.length, duplicatesSuppressed: 0, conflictingDuplicates: 0, nonBillable: 0, outsidePeriod: 0, unattributed: 0, lateWithinGrace: 0, lateAfterClose: 0 };

  // Duplicate suppression: the first emission received of each key.
  const ordered = [...events].sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt) || a.eventId.localeCompare(b.eventId));
  const first = new Map<string, UsageEvent>();
  for (const e of ordered) {
    const seen = first.get(e.idempotencyKey);
    if (!seen) { first.set(e.idempotencyKey, e); continue; }
    stats.duplicatesSuppressed++;
    if (seen.quantity !== e.quantity || seen.customerId !== e.customerId) stats.conflictingDuplicates++;
  }

  const units = new Map<string, Map<MeterId, { keys: string[]; qty: Q[] }>>();
  for (const c of CUSTOMERS) units.set(c.account, new Map(METERS.map((m) => [m, { keys: [], qty: [] }])));
  for (const e of first.values()) {
    const t = Date.parse(e.timestamp);
    if (t < start || t >= end) { stats.outsidePeriod++; continue; }
    if (!e.billable) { stats.nonBillable++; continue; }
    if (!known.has(e.customerId)) { stats.unattributed++; continue; }
    const r = Date.parse(e.receivedAt);
    if (r > close) stats.lateAfterClose++;
    else if (r >= end) stats.lateWithinGrace++;
    const slot = units.get(e.customerId)!.get(e.eventType)!;
    slot.keys.push(e.idempotencyKey);
    slot.qty.push(Q.parse(e.quantity));
  }

  const byCustomer = new Map<string, Map<MeterId, MeterTruth>>();
  const invoiceTotals: OracleResult['invoiceTotals'] = new Map();
  let expectedRevenueMinor = 0n;
  for (const c of CUSTOMERS) {
    const meters = new Map<MeterId, MeterTruth>();
    for (const m of METERS) {
      const slot = units.get(c.account)!.get(m)!;
      const u = sumQ(slot.qty);
      meters.set(m, { usageKeys: slot.keys.sort(), units: u, chargeMinor: priceMinor(CONTRACT[m].price, u) });
    }
    byCustomer.set(c.account, meters);
    const apps = new Map<SourceApp, { chargesMinor: bigint; creditMinor: bigint; totalMinor: bigint }>();
    for (const [app, ms] of Object.entries(SUBSCRIPTION_METERS) as [SourceApp, MeterId[]][]) {
      const charges = ms.reduce((s, m) => s + meters.get(m)!.chargeMinor, 0n);
      const credit = app === CREDIT_APP ? creditAppliedMinor(c.credit, charges) : 0n;
      apps.set(app, { chargesMinor: charges, creditMinor: credit, totalMinor: charges - credit });
      expectedRevenueMinor += charges - credit;
    }
    invoiceTotals.set(c.account, apps);
  }
  return { byCustomer, invoiceTotals, stats, expectedRevenueMinor };
}

/** The charge for a meter at a given number of units: what the oracle says a quantity should cost. */
export const oraclePrice = (meter: MeterId, units: Q): bigint => priceMinor(CONTRACT[meter].price, units);
