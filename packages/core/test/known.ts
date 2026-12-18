/**
 * The engine with every fact about the sources stated (proof.ts): for tests of what the engine makes of a difference, in
 * which the sources are not the subject. What happens where one is not stated is in confirmed-only-when-proven.test.ts.
 */
import { certify, type Certified } from '../src/engine/certify.js';
import type { Draft } from '../src/engine/context.js';
import type { FactsOf } from '../src/engine/facts.js';
import { FACTS, type Facts } from '../src/proof.js';
import { calculateInvoice, type PricingModel } from '@kirbege/pricing-engine';
import { reconcileRevenue as reconcile, reconcileRevenueByDimension as reconcileByDimension, type AssuranceInput, type DimensionAssuranceInput, type NormalizedInvoice, type SourceSays } from '../src/index.js';

export const SAYS_ALL: SourceSays = { tried: true, subscriptions: true, givenBack: true, discounts: true, credit: true };
export const KNOWN = { says: { usage: SAYS_ALL, invoices: SAYS_ALL }, unitShown: true, pricingShown: true } as const;

/** For one layer called on its own: what its findings come to when everything they need is known. */
export const allKnown: FactsOf = () => Object.fromEntries(FACTS.map((f) => [f, null])) as Facts;
export const decided = (d: Draft): Certified => certify([d], allKnown)[0]!;

/**
 * January's invoices for these units, at the plan's price: what shows that a customer was charged for what was counted.
 * A count above the records is a count; with no invoice read, nothing shows that anybody paid for it.
 */
export const charged = (model: PricingModel, units: Record<string, string>, dimension?: string): NormalizedInvoice[] => Object.entries(units).map(([customer, quantity]) => {
  const amountMinor = calculateInvoice(model, { usage: quantity }).totalMinor;
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  return { id: `in_${customer}`, customer, period, currency: model.currency, status: 'paid', lines: [{ id: 'u', kind: 'usage', quantity, amountMinor, ...(dimension ? { dimension } : {}) }], totalMinor: amountMinor, source: 'invoices.json' };
});

export const reconcileRevenue = (input: AssuranceInput) => reconcile({ ...KNOWN, ...input });
export const reconcileRevenueByDimension = (input: DimensionAssuranceInput) => reconcileByDimension({ ...KNOWN, ...input });
