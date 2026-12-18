/**
 * When a finding is confirmed: in this file and nowhere else.
 *
 * A layer that finds a difference says what stands behind it (its proof: an event and a count, two totals, an invoice
 * line against the plan) and never that it is confirmed. Each proof needs some facts. A fact is known, or there is a
 * reason in words why it is not; one that nobody has looked into is not known. The finding is confirmed when its proof
 * stands and every fact it needs is known, and potential otherwise, with the reasons in its evidence.
 *
 * It used to be the other way round: a finding was made confirmed, and lowered where somebody had thought of a reason to
 * doubt it. A reason nobody had thought of lowered nothing, and that was a loss reported as certain.
 */
import type { PricingModel } from '@kirbege/pricing-engine';
import type { Evidence } from './assurance.js';

export const FACTS = ['customer', 'unit', 'time', 'subscribed', 'counted', 'elsewhere', 'charged', 'invoiced', 'final', 'plan', 'discount', 'credit', 'given_back', 'whole', 'reader', 'pricing'] as const;
/**
 * customer:   the records and the other side name one customer (one ID on both, or a customer map).
 * unit:       both sides count the same thing in the same unit, which is the one the plan's price is for.
 * time:       the records have their times, so they are known to be the run's period's.
 * subscribed: the provider billed the customer for the time the usage is from (no free trial, not before or after).
 * counted:    what was counted for the customer was read in full, and its total can be read together with the others.
 * elsewhere:  the missing units are on no other line or invoice: no usage line unplaced, no invoice set aside.
 * charged:    the customer was charged for usage (an invoice with a usage line was read), or is yet to be.
 * invoiced:   their invoices were read in full: none held back, no usage line unplaced, none set aside.
 * final:      the invoice can no longer change, and the period's invoices are made.
 * plan:       which plan prices the customer.
 * discount:   nothing was taken off what they were charged (a discount, a coupon, a trial's allowance in money): what is
 *             missing, or too much, would have been worth that much less.
 * credit:     no prepaid credit would have paid for the usage.
 * given_back: nothing was credited or refunded since for it.
 * whole:      with everything else confirmed for the customer, it comes to no more than they owe in all, or are owed: the
 *             plan's charge for their records less what they were invoiced (engine/whole.ts).
 * reader:     the provider's count and invoices were read by readers that have run against a real account of theirs.
 * pricing:    how the usage is priced is one where a difference is worth what it looks like: not by volume (where more
 *             units can cost less), not in a run split by a property or a price change, and in money (usage charged in
 *             credits or another unit is not, 2026-12-18).
 *
 * The last two are a limit set on purpose (2026-12-17): most amounts that were confirmed and wrong came from a provider
 * nobody had run Kirbege against, or from those ways to price. What is found there is still reported, as potential.
 */
export type Fact = (typeof FACTS)[number];

/** What is known of one customer in one run: null where the fact is known, and why it is not otherwise. */
export type Facts = Record<Fact, string | null>;

/** For findings made where nothing about the customer was worked out: none of them is confirmed. */
export const nothingKnown = (): Facts => Object.fromEntries(FACTS.map((f) => [f, 'it was not looked at'])) as Facts;

/** What stands behind a finding. `under`: not billed, or billed too little; `over`: billed too much. */
export type Proof =
  /** Usage your records hold, which an event or a total shows was not counted. */
  | 'usage_under'
  /** Usage that was counted or billed and is not the customer's to pay. */
  | 'usage_over'
  /** The invoice bills another quantity than was counted. */
  | 'quantity_under' | 'quantity_over'
  /** The invoice charges another price, fee or minimum than the plan. */
  | 'price_under' | 'price_over';

/** Whether more units can cost less under this plan: tiers by volume, more than one. */
export const pricedByVolume = (model: PricingModel): boolean => model.usage?.type === 'volume' && model.usage.tiers.length > 1;

/** What no proof does without. */
const ALWAYS = ['whole', 'reader', 'pricing'] as const;

/** The facts each proof needs. A proof that is not here cannot be used, and a fact left out is a decision to write down. */
export const NEEDS: Record<Proof, readonly Fact[]> = {
  usage_under: ['customer', 'unit', 'time', 'subscribed', 'counted', 'elsewhere', 'discount', 'credit', ...ALWAYS],
  usage_over: ['customer', 'unit', 'time', 'counted', 'charged', 'discount', 'given_back', ...ALWAYS],
  // The count against the invoice: the records are not in it, so neither are their times. Their unit is, as the plan's
  // price is for one of it: a right invoice for 20, of tens of units, was read as 180 too few at that price.
  quantity_under: ['unit', 'subscribed', 'counted', 'invoiced', 'final', 'discount', 'credit', ...ALWAYS],
  quantity_over: ['unit', 'counted', 'final', 'discount', 'given_back', ...ALWAYS],
  price_under: ['unit', 'invoiced', 'final', 'plan', 'discount', 'credit', ...ALWAYS],
  price_over: ['unit', 'final', 'plan', 'discount', 'given_back', ...ALWAYS],
};

/**
 * What is needed to know that the provider's count is wrong, whatever the invoice makes of it. An event that was not
 * counted is right to send again, and one counted twice right to cancel, when these are known: in a free trial it is
 * priced at nothing, and is no loss. Charging or crediting somebody by hand needs the finding confirmed.
 */
const OF_THE_COUNT: readonly Fact[] = ['customer', 'unit', 'time', 'counted', 'reader'];

/** Whether a finding that is not confirmed lacks only what the invoice would show (Discrepancy.notKnown). */
export const countShown = (d: { confidence: string; notKnown?: readonly Fact[] | undefined }): boolean =>
  d.confidence === 'confirmed' || (d.confidence === 'potential' && Boolean(d.notKnown?.length) && !d.notKnown!.some((f) => OF_THE_COUNT.includes(f)));

/** What a missing fact is called in a finding's evidence. */
const NAMED: Record<Fact, string> = {
  customer: 'which customer this is', unit: 'whether both sides count in one unit', time: 'when this usage was',
  subscribed: 'whether they were billed for that time', counted: 'what was counted in all', elsewhere: 'whether the missing units are billed elsewhere', charged: 'whether they were charged for it',
  invoiced: 'what else they were billed', final: 'what the final invoice says',
  plan: 'which plan they are on', discount: 'what a discount takes off it', credit: 'whether prepaid credit paid for it', given_back: 'whether it was given back since', whole: 'whether as much is owed in all',
  reader: 'whether this provider\'s data is read right', pricing: 'what a difference is worth under this pricing',
};

export interface Decision { confidence: 'confirmed' | 'potential'; missing: { fact: Fact; why: string }[] }

/** The one place that makes a finding confirmed. Without a proof it is potential, and the layer has said why. */
export function decide(proof: Proof | undefined, facts: Facts): Decision {
  if (proof === undefined) return { confidence: 'potential', missing: [] };
  const missing = NEEDS[proof].flatMap((fact) => (facts[fact] === null ? [] : [{ fact, why: facts[fact] }]));
  return { confidence: missing.length === 0 ? 'confirmed' : 'potential', missing };
}

/** The missing facts in a few words. */
export const missingWords = (missing: readonly Fact[]): string => `not known: ${missing.map((f) => NAMED[f]).join(', ')}`;

/** The missing facts as evidence, one line each. */
export const missingEvidence = (missing: Decision['missing']): Evidence[] =>
  missing.map(({ fact, why }) => ({ kind: 'not_known', ref: fact, detail: `potential, not confirmed: ${NAMED[fact]} is not known (${why})` }));
