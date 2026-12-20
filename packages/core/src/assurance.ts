/**
 * Revenue assurance: deterministic reconciliation of four layers of the same usage.
 *
 *   1. usage     what the application recorded (its ledger)          → what should be billed
 *   2. submitted what it sent to the provider (a recording), with the  → why usage was or was not counted
 *                provider's rules applied by the meter model
 *   3. billed    what the provider counted (its own totals), or the     → what will be billed
 *                meter model's prediction when no totals are given
 *   4. invoices  what the provider invoiced                             → what was billed
 *
 * Every difference becomes a Discrepancy with a stable ID, its evidence, a confidence and a priced impact.
 * Nothing here talks to a provider: adapters (packages/stripe, ...) produce these normalized inputs.
 *
 * This file holds the model, the report and its formatting; reconcileRevenue outlines the layers, each in
 * ./engine/: ledger.ts, events.ts, totals.ts, invoices.ts, then pricing.ts (the waterfall and recovery advice).
 *
 * Confidence rules (conservative on purpose: a false "confirmed loss" is worse than a missed one):
 *   confirmed    provable from the inputs alone (an event that was never sent, an ID sent with another quantity or
 *                customer, a provider total or an invoice that differs), and everything a confirmed amount needs is
 *                known (proof.ts). Every finding starts as potential; engine/certify.ts alone raises one.
 *   potential    depends on Kirbege's model of the provider's rules or on a heuristic match, or something the proof
 *                needs is not known: "notKnown" names it, and the evidence says why.
 *   investigate  a difference nothing explains. Priced so its size is visible, never counted as exposure.
 */
import { DIAGNOSTIC_NOTICE } from './notice.js';
import { Decimal } from './decimal.js';
import { z } from 'zod';
import { defaultMinorUnitDigits, type PricingModel } from '@kirbege/pricing-engine';
import { ConfigError, resolveMeter, type TestFile } from './config.js';
import { parseTimestamp, processEvents, type EventStatus, type MeterConfig, type UsageEvent } from './meter.js';
import { recordingProvider, type RecordedEvent } from './recorded.js';
import type { LedgerRow } from './reconcile.js';
import { formatAuditMarkdown } from './audit.js';
import { causeInfo, isEventLevelCause } from './causes.js';
import { categoryLabel, type Recovery, type RecoveryRules } from './recovery.js';
import { isStripeDashboardUrl, providerName } from './labels.js';
import { closedInvoiceNote } from './native-fixes.js';
import { createContext, D, pushTo, type Draft, type EngineContext } from './engine/context.js';
import { readLedger } from './engine/ledger.js';
import { matchEvents, reportOtherIds } from './engine/events.js';
import { factsOf } from './engine/facts.js';
import { checkInvoices, checkInvoiceTerms, checkMinimum, collectInvoices, linesOfPlan, reportDuplicates, sayUnplannedMinimums, type MinimumReading } from './engine/invoices.js';
import { compareTotals, ratioOfRecords } from './engine/totals.js';
import { holdOutsideBilledTime, holdUnshown, noteCounts, settleCounts } from './engine/settle.js';
import { priceFindings } from './engine/pricing.js';
import { wholeOf } from './engine/whole.js';
import { invoicesOnce, pricedElsewhere, type InvoiceRepeat } from './engine/repeats.js';
import { settledApart, SETTLES_AN_AMOUNT } from './settled.js';
import { formatClose, formatCloseMarkdown, type CloseWindow } from './close.js';
import type { Exposure, Outcomes, RecoveryPath } from './exposure.js';
import { formatCoverage, type Coverage } from './coverage.js';
import { invoicesInDigits } from './invoice-digits.js';
import { addMinor, minorInDigits } from './minor.js';
import type { Fact } from './proof.js';

export { discrepancyId, groupId } from './engine/ids.js';


// ---------------------------------------------------------------------------------------------------------
// Normalized model
// ---------------------------------------------------------------------------------------------------------

export { LEDGER_NAME_COLUMNS } from './engine/context.js';

export interface Period {
  /** Inclusive. */
  start: string;
  /** Exclusive. */
  end: string;
}

/** Layer 1: a usage record from the application's own ledger. */
export type AppUsageRecord = LedgerRow;

/** Layer 2: one usage event as sent to the provider, with what the provider (model) did with it. */
export interface SubmittedEvent {
  /** The identifier sent to the provider (Stripe `identifier`, Metronome `transaction_id`). */
  id: string;
  customer: string;
  quantity: string;
  timestamp: string;
  status: EventStatus;
  reason?: string;
  message: string;
  /** Where the event came from, e.g. "recording.jsonl:12". */
  ref?: string;
  /** The event's value of the pricing dimension, when one is configured. */
  dimension?: string;
  /** When the provider received it (deadlines for cancelling duplicates). */
  receivedAt?: string;
  /** The recording had no arrival time, so receivedAt is the event's own time: not a delivery measurement. */
  arrivalAssumed?: boolean;
  /** The event was sent with no time, so its time is its arrival (the provider dates it): not a delivery measurement either. */
  timeAssumed?: boolean;
  /** Set when the status comes from the provider (its error report, or its response recorded in the send log), not Kirbege's model. */
  reportedBy?: string;
  /** The provider refused the request when it was sent (the send log recorded the response). */
  refusedOnSend?: boolean;
  /**
   * Its answer does not say whether the event was counted: a 5xx or a timeout can come after the event was taken, and a
   * conflict (409) may say that the identifier is held already.
   */
  outcomeUnknown?: boolean;
}

/** The send of an event of one value's records, made with another value (dimensions.ts). */
export interface SentAs {
  event: SubmittedEvent;
  title: string;
  /** Sent under the event's own identifier. Without it, the customer, quantity and time are the same. */
  certain: boolean;
  /** The value it was sent with has a plan, so what it was billed at is known. */
  priced: boolean;
}
/** That send, seen from the value it was made with. */
export interface SentFor { row: AppUsageRecord; title: string; certain: boolean }

export interface NormalizedInvoiceLine {
  id: string;
  /** `minimum`: a true-up to the plan's minimum charge (Lago commitment fee, Orb minimum). */
  kind: 'usage' | 'base_fee' | 'minimum' | 'credit' | 'discount' | 'tax' | 'other';
  description?: string;
  /** Usage lines: the quantity invoiced. Base fee lines: how many of the fee are billed (seats), when the provider says. */
  quantity?: string;
  /** Signed, in minor units of the invoice currency. */
  amountMinor: number;
  /**
   * The line is charged in this unit and not in the invoice's currency (a Metronome custom pricing unit): its
   * quantity is compared, its amount is not money and is left at 0.
   */
  amountUnit?: string;
  /** The pricing dimension value this line charges for (by price, product or pricing group), when known. */
  dimension?: string;
  /** The service period this line charges for, when it differs per line (Stripe line `period`). */
  period?: Period;
  /** Provider price reference, e.g. a Stripe price ID. */
  priceRef?: string;
  /**
   * Where the line comes from, when the provider says: a subscription (its plan's prices) or a one-off charge added to
   * the invoice by hand or by API (a Stripe invoice item, an OpenMeter manual line). Unknown when not set.
   */
  origin?: 'subscription' | 'one_off';
  /**
   * Set by a reader on a line it could not match to a plan (kind `other`) that charges for metered usage: its price,
   * metric or product is linked to none. The invoice then bills usage this run cannot place, which is not the same as
   * billing none. `same_meter`: the provider says it bills the usage this run counts. `other_meter`: it bills another
   * metric. `unknown`: the provider does not say which.
   */
  unmatchedUsage?: 'same_meter' | 'other_meter' | 'unknown';
  /**
   * On a discount or credit line: what it was taken off, usage (the invoice's `usage` lines) or anything else, when the
   * provider says. Prepaid credit is compared with the usage it can pay for, after the usage's own discounts. Not set: a
   * discount's is told from the invoice's lines, where they are all usage; a credit is read as spent on usage.
   */
  discountOn?: 'usage' | 'other' | 'unknown';
  /**
   * On a `minimum` line: it tops up the usage charge alone (a minimum of one charge, in Lago), where a plan's minimum
   * charge is on the fee and the usage together.
   */
  minimumOn?: 'usage';
  /**
   * The subscription (or application) a usage line bills, where the provider counts and prices each on its own: a tier
   * or an allowance then starts again on every one (AssuranceInput.billedApart). On a fee or a top-up to a minimum: the
   * one it is for, where the line says. One that bills none of the plan's usage is another plan's, and is not compared.
   */
  subscription?: string;
}

/** Prepaid credit a customer holds, in major units: from a file (at the start of the period) or read from the provider. */
export interface CreditBalance {
  balance: string;
  expiresAt?: string;
  /**
   * Read from the provider as of the period's invoices: what was there for them to use when they were finalized,
   * by the provider's own rules. Without it the balance is the one at the start of the period.
   */
  asOfInvoices?: true;
  /** With asOfInvoices: credit in the invoices' currency that the customer held and the provider's rules kept from these invoices. */
  held?: string;
  /** With asOfInvoices: the currencies of credit the customer held in another currency than the invoices'. Named, and added to no amount. */
  heldOtherCurrencies?: string[];
  /** With asOfInvoices: what the provider's records say about each grant, for a finding's evidence. */
  grants?: { ref: string; detail: string }[];
}

/** Layer 4: an invoice, normalized from any provider. */
export interface NormalizedInvoice {
  id: string;
  customer: string;
  period: Period;
  /** Lowercase ISO code. */
  currency: string;
  status?: string;
  /** The provider's subscription (or contract) this invoice bills, when it bills one: two invoices of different subscriptions are never duplicates of each other. */
  subscription?: string;
  lines: NormalizedInvoiceLine[];
  totalMinor: number;
  /**
   * Credited back on credit notes after the invoice was issued (Stripe's pre- and post-payment credit notes; those on an
   * Orb or Chargebee invoice), in minor units. Not one of the lines: a credit note does not change the invoice's total.
   * 0 says that nothing was given back, in any way: a reader that cannot tell leaves it out.
   */
  creditNotesMinor?: number;
  /** Credit notes and refunds made on this invoice were not read: there may be some (the reader does not look, or the provider does not say). */
  creditNotesUnread?: boolean;
  /** Refunded on its payments since, in minor units, with a credit note or without one (Stripe). */
  refundedMinor?: number;
  /** Why it is not known whether its payments were refunded, where the reader can say. */
  refundsUnread?: string;
  /**
   * What came off the whole invoice, where `lines` holds only a part of it (dimensions.ts): what its discount and credit
   * lines add up to, in minor units, below zero. Such a line is on no single value, and is off all of them.
   */
  offWhole?: { discountMinor: number; creditMinor: number };
  /**
   * Why the invoice does not say how much prepaid credit paid for its usage, where it does not: the provider shows no
   * credit on it, or takes it off the whole invoice, with other charges on it. It is then not compared with a balance.
   */
  creditUnknown?: string;
  /**
   * How many decimals the amounts here are written with, where the reader knows what its provider writes: they are
   * converted to the plan's before anything is compared (invoice-digits.ts). Not given: the plan's own.
   */
  minorUnitDigits?: number;
  /** e.g. "stripe" or a file name. */
  source: string;
}

// ---------------------------------------------------------------------------------------------------------
// Discrepancies
// ---------------------------------------------------------------------------------------------------------

export type DiscrepancyCategory =
  | 'missing_usage'
  | 'duplicate_usage'
  | 'quantity_mismatch'
  | 'customer_attribution'
  | 'delayed_usage'
  | 'not_in_ledger'
  /** Billed usage your records hold but mark as not billable (billable = false: a failed job, internal traffic). */
  | 'non_billable_usage'
  | 'unexplained_difference'
  | 'invoice_quantity'
  | 'pricing'
  | 'unbilled_overage'
  | 'missing_invoice'
  | 'identifier_mismatch'
  | 'unmapped_customer'
  | 'duplicate_invoice'
  /** A one-off charge on an invoice that no plan describes. */
  | 'unexpected_charge'
  /** Usage under a pricing dimension value (a model, a tier) that has no plan: not priced, not compared. */
  | 'unpriced_usage';

export type Confidence = 'confirmed' | 'potential' | 'investigate';
export type Severity = 'critical' | 'high' | 'medium' | 'low';
export type ResolutionStatus = 'open' | 'investigating' | 'resolved' | 'ignored';

/** How a resolved finding was settled, and the money it brought back (minor units, ≥ 0). */
export type ResolutionKind = 'invoiced' | 'credited' | 'usage_corrected' | 'written_off' | 'not_an_issue';
export const RESOLUTION_KINDS: ResolutionKind[] = ['invoiced', 'credited', 'usage_corrected', 'written_off', 'not_an_issue'];
export interface Resolution {
  kind: ResolutionKind;
  /** Revenue billed after all (invoiced, usage_corrected) or over-billing returned (credited). */
  recoveredMinor?: number;
  /** What the finding was worth when it was settled, signed as its impact. What it is worth beyond that since is a finding of its own (settled.ts). */
  settledMinor?: number;
  /** The decimals the amounts here are written with, where they may not be the report's (a status read from the hub). */
  minorUnitDigits?: number;
  /** The provider document that shows it (invoice, invoice item or credit note ID). Invoiced and credited count as recovered only with one. */
  reference?: string;
}

/** Findings with one root cause. */
export interface CauseGroup {
  id: string;
  cause: string;
  title: string;
  advice: string;
  findings: number;
  customers: number;
  /** Signed totals of the group's findings, by confidence (investigate: size, never exposure). */
  confirmedMinor: number;
  potentialMinor: number;
  investigateMinor: number;
  severity: Severity;
  dimension?: { key: string; value: string };
}

export interface Evidence {
  /** ledger | submitted | provider_total | invoice | model */
  kind: string;
  /** Event ID, invoice ID or line ID. */
  ref: string;
  detail: string;
  /** Where to see it in the provider's own dashboard (Stripe invoices only, https://dashboard.stripe.com/...). */
  url?: string;
}

export interface FinancialImpact {
  /** Positive: revenue not billed (under-billing). Negative: billed too much (over-billing). Null when not calculable. */
  amountMinor: number | null;
  amount: string | null;
  currency: string;
  direction: 'under_billed' | 'over_billed' | 'none' | 'unknown';
  /** How the amount was calculated, in words, so it can be reproduced by hand. */
  method: string;
  /** The units are priced, but this finding alone is worth less than the smallest unit of the currency (amountMinor 0). */
  belowMinorUnit?: boolean;
}

export interface Discrepancy {
  id: string;
  category: DiscrepancyCategory;
  confidence: Confidence;
  severity: Severity;
  customer: string;
  period: Period;
  /** One line: what is wrong. */
  title: string;
  /** Expected and actual value of the compared quantity (units, or minor units for amounts). */
  expected: string;
  actual: string;
  measure: 'units' | 'amount_minor';
  /** Usage effect in units: positive = units not billed, negative = units billed in excess. */
  units?: string;
  impact: FinancialImpact;
  evidence: Evidence[];
  /** On a potential finding: the facts that keep it from being confirmed (proof.ts). The evidence says why each is not known. */
  notKnown?: Fact[];
  detectedAt: string;
  status: ResolutionStatus;
  /** Carried over from a previous report for the same ID. */
  note?: string;
  /** The pricing dimension value this finding belongs to, when reconciling by dimension. */
  dimension?: { key: string; value: string };
  /** What produced it (see causes.ts) and the group of findings with the same cause. */
  cause: string;
  group: string;
  /** Set when resolved: how, and what it recovered. */
  resolution?: Resolution;
  /**
   * Set when a finding marked resolved by correcting the usage is still found, and the provider's own count still
   * disagrees with the ledger: the correction did not reach the bill, so the finding is open again.
   */
  reopened?: { resolution: ResolutionKind; reason: string };
  /** How to get the money back, and by when. */
  recovery: Recovery;
  /** The customer's name, when your export or map gives one (display only). */
  customerName?: string;
}

export interface CustomerSummary {
  customer: string;
  customerName?: string;
  /** When reconciling by dimension: one row per customer and value. */
  dimension?: { key: string; value: string };
  /** The plan this customer was priced with. */
  plan: string;
  /** Layer 1, billable rows in the period. */
  ledgerUsage: string;
  /** Layer 3, or null when no source gave it. */
  billedUsage: string | null;
  billedSource: 'provider' | 'model' | 'invoice' | null;
  invoicedUsage: string | null;
  /** Its usage for the period is on a finalized invoice: usage sent now is not billed on it. */
  invoiceFinalized?: boolean;
  /** The plan's price of the ledger usage, in minor units. */
  expectedChargeMinor: number;
  /** The plan may not be this customer's price, or they are billed on several subscriptions and what each used is not known: the expected charge is then no measure of what the invoices should say. */
  priceUnknown?: boolean;
  /** What the invoices charged for this period: the sum of their lines that fall in it. Null when none was read in the run's currency. */
  invoicedTotalMinor: number | null;
  /** Other currencies the customer was invoiced in for the period: not in invoicedTotalMinor, which is then no measure of what they were charged. */
  otherInvoiceCurrencies?: string[];
  discrepancies: number;
}

export interface AssuranceSummary {
  customers: number;
  ledgerRecords: number;
  ledgerUnits: string;
  billedUnits: string | null;
  discrepancies: number;
  byConfidence: Record<Confidence, number>;
  byCategory: Partial<Record<DiscrepancyCategory, number>>;
  /** Sum of confirmed under-billing, minor units (≥ 0). */
  confirmedUnderBilledMinor: number;
  /** Sum of confirmed over-billing, minor units (≥ 0). */
  confirmedOverBilledMinor: number;
  potentialUnderBilledMinor: number;
  potentialOverBilledMinor: number;
  /** Size of unexplained differences. Never counted as exposure. */
  investigateMinor: number;
}

export interface AssuranceReport {
  version: 1;
  generatedAt: string;
  period: Period;
  plan: string;
  currency: string;
  minorUnitDigits: number;
  sources: { usage: string; submitted?: string; billed?: string; invoices?: string };
  summary: AssuranceSummary;
  customers: CustomerSummary[];
  discrepancies: Discrepancy[];
  /** The findings by root cause, largest money first. */
  groups: CauseGroup[];
  /** IDs open in the previous report that this run no longer finds. */
  noLongerDetected: string[];
  /** IDs this run found that the previous report did not have (empty without a previous report). */
  newSincePrevious: string[];
  /** IDs marked resolved (usage corrected) that this run reopened: the provider still counts another amount than your records. */
  reopened?: string[];
  warnings: string[];
  /** What this run did not check, so a clean report is not read as more than it is. */
  notChecked: string[];
  /**
   * Customers this run could not read or price in full: no usage or no price was read for them, or an invoice was held
   * back (a draft, one that could not be read, usage on a line matched to no plan). A finding of theirs that is missing
   * here was not looked at again: it is not fixed, and a reader that keeps findings from run to run keeps it open.
   */
  partlyChecked?: string[];
  /** What this run did compare, stated next to the summary. */
  compared: string[];
  /** What the meter counts, for display. */
  unit?: string;
  /** Inputs (fingerprinted), parameters, control totals and ties, so the report can be re-performed (see audit.ts). */
  audit?: import('./audit.js').ReportAudit;
  /** When the period's invoice closes, what can still be fixed before then, and how fast events arrive (see close.ts). */
  close?: CloseWindow;
  /** Revenue at risk and how each open finding can be recovered (see exposure.ts). */
  exposure?: Exposure;
  /** Which links of the billing chain this run checked (see coverage.ts). */
  coverage?: Coverage;
}

/** What a provider counted for one customer after their last billed usage line ended, inside the period. */
export interface AfterBillingEnded {
  /** When that line ended. */
  from: string;
  units: string;
  /** The stretch that was counted, when it is not all of `from` to the period's end: one part of a period whose price changed. */
  counted?: Period;
}

/**
 * What a source of this run looked for, and so can say of every customer it was read for: true, or why it does not. What
 * nobody says is not known, and no finding that needs it is confirmed (proof.ts). Every field is asked for, so a reader
 * cannot leave one out.
 */
export interface SourceSays {
  /** The reader has run against a real account of the provider's, if only a sandbox. A file is read as it is. */
  tried: true | string;
  /** When subscriptions were billed: those who were not billed for all of the period are in `providerSubscribedFor`. */
  subscriptions: true | string;
  /** What was given back after an invoice was issued, in any way: credit notes, refunds, a balance credit, a credit on a later invoice, a dispute. */
  givenBack: true | string;
  /** What discounts and coupons took off. */
  discounts: true | string;
  /** What prepaid credit paid for usage. */
  credit: true | string;
}

/** A count of usage says nothing of what was billed for it. */
export const COUNT_ONLY = { givenBack: 'no invoices were read', discounts: 'no invoices were read', credit: 'no invoices were read' } as const;

/** What files say: the user's own, read as they are (docs/revenue-assurance.md, "What a confirmed finding needs"). */
export const FILES_SAY: { usage: SourceSays; invoices: SourceSays } = {
  usage: { tried: true, subscriptions: 'a file of counts does not say when subscriptions were billed', ...COUNT_ONLY },
  // Credit that paid for usage is a line of kind "credit" there. Credit notes are said invoice by invoice (creditNotesMinor).
  invoices: { tried: true, subscriptions: 'the invoices show when a customer was billed only by their usage lines, and they have none', givenBack: 'the invoice file does not say whether anything was credited or refunded since (creditNotesMinor)', discounts: true, credit: true },
};

export interface AssuranceInput {
  /** What the sources of the count and of the invoices can say; nothing is taken as said where this is not given. */
  says?: { usage?: SourceSays; invoices?: SourceSays };
  /**
   * Another part of this run (another value of the dimension, read from the same place) shows that both sides count in one
   * unit: a part on its own may be too small to.
   */
  unitShown?: boolean;
  /**
   * Amounts under volume pricing and in a split run are known to be right. Nothing sets this but the tests of what the
   * engine makes of such runs (proof.ts, `pricing`): a command or a reader that does lifts the limit.
   */
  pricingShown?: boolean;
  period: Period;
  /** Default plan: prices every customer not in customerPlans. */
  plan: { name: string; model: PricingModel };
  /** Each customer's own plan, when known (from a mapping file or the prices on their invoices). */
  customerPlans?: Record<string, { name: string; model: PricingModel }>;
  /** Each customer's agreed discount, in percent of the invoice's charges (usage, base fee, minimum): checked
   *  against the invoice's discount lines (`--customer-terms`). */
  customerTerms?: Record<string, { discountPercent: string }>;
  customerTermsSource?: string;
  /**
   * Each customer's prepaid credit balance at the start of the period, in major units (`--credits`), and when it
   * expires: checked against the credit lines on their invoices.
   */
  creditBalances?: Record<string, CreditBalance>;
  creditBalancesSource?: string;
  /**
   * Customers whose price the plan may not describe, and why (a Metronome contract override Kirbege cannot
   * model, say). Their amounts priced with the plan are not proven: findings that compare prices are only to
   * investigate, and other findings keep their confidence but carry no amount.
   */
  priceUnknown?: Record<string, string>;
  /**
   * Customers the provider bills on subscriptions (or applications) of their own, each with its own count and price: all
   * of theirs, also one no invoice line names (usage that costs nothing on its own may have no line), and what each
   * counted, where the provider's usage was read by them. The usage lines' own `subscription` adds to these.
   */
  billedApart?: Record<string, { parts: string[]; counted?: Record<string, string> }>;
  /**
   * Postpaid commitments (minimum spend) whose term ends in the period, per customer, from the billing provider's
   * contracts: the true-up billed at the term's end is checked against the commitment less what was used.
   * `priceRef`: the one product the commitment counts spend on (invoice lines' `priceRef`), when it names one.
   */
  commitments?: Record<string, { id: string; name: string; amountMinor: number; termEnd: string; usedBeforeMinor: number; trueUpMinor: number | null; trueUpInvoice?: string; source: string; priceRef?: string }[]>;
  /**
   * Usage per customer in an earlier report (`--previous`): a customer who had usage then, has none now and is still
   * invoiced may have a meter that went quiet (a broken export, a pipeline that stopped sending).
   */
  previousUsage?: { period: Period; source: string; usage: Record<string, string> };
  aggregation: MeterConfig['aggregation'];
  /** Layer 1. */
  usage: AppUsageRecord[];
  usageSource?: string;
  /**
   * Rows a compact read found repeating another exactly (same ID, customer, quantity and time), per customer: summing
   * loses the IDs, so the reader counts them. The units they add are never confirmed (see engine/ledger.ts).
   */
  ledgerDuplicates?: Record<string, { rows: number; units: string }>;
  /**
   * Which invoices repeat another, per customer, where that was decided on the whole invoices already: a run split by
   * value sees a part of each, and two different invoices can look alike in it (engine/repeats.ts).
   */
  invoiceRepeats?: Record<string, InvoiceRepeat[]>;
  /** The time each customer's invoices charge them for, over every value of a run split by value (engine/invoices.ts). */
  subscribedFor?: Record<string, Period[]>;
  /**
   * When each customer had a subscription the provider bills usage of, by the provider's own dates, where that is not all
   * of the period. What they used outside it may be nobody's to pay, so it is never a loss for certain.
   */
  providerSubscribedFor?: Record<string, Period[]>;
  /** Layer 2. */
  submitted?: SubmittedEvent[];
  submittedSource?: string;
  /**
   * Every request in the recording was answered by Kirbege's recorder, as the provider, in a test (its lines say
   * "by": "kirbege record"). What it predicts was counted is then the count, so an excess over the ledger is potential
   * over-billing, as it is against the provider's own count. Never set for a production send log.
   */
  submittedByRecorder?: boolean;
  /**
   * Layer 3, reported by the provider: units per customer for the period. A customer with ledger usage and no entry
   * here is unknown, not zero: their difference is reported to investigate, never as confirmed loss.
   */
  providerTotals?: Record<string, string>;
  /** Customers whose provider usage could not be read (no such customer, no subscription, periods that do not line
   *  up), with the reason. Their totals are not compared; each gets a finding to investigate. */
  providerUnread?: Record<string, string>;
  /**
   * The meter each customer is counted by, where the run's customers are counted by several: one customer whose totals
   * agree shows the unit of their own meter, and of no other.
   */
  countedBy?: Record<string, string>;
  /**
   * Customers whose count is of a meter that nothing read says how it counts (a sum, a number of events, a largest
   * value), and why: that it equals some customer's records does not show that both sides count alike.
   */
  unitUnknown?: Record<string, string>;
  providerSource?: string;
  /**
   * Customers whose billing ended inside the period (a cancelled subscription: their last usage line ends before the
   * period does), with what the provider counted from that line's end to the period's end. Those units are in
   * `providerTotals` but on no bill anyone agreed to: the invoice is compared with the count before `from`, and they are
   * reported on their own, to investigate (measured in Stripe test mode, docs/stripe-verification.md, W6).
   */
  providerAfterBillingEnded?: Record<string, AfterBillingEnded>;
  /** Layer 4. */
  invoices?: NormalizedInvoice[];
  invoicesSource?: string;
  /**
   * Customers with an invoice for the period that is not in `invoices`, and why: a draft or pending one a reader leaves
   * out, or one it could not read. What the others do not bill may be on it, so usage missing from them is said as not
   * compared, never as unbilled.
   */
  invoicesHeldBack?: Record<string, string>;
  /**
   * The time each customer's usage is billed for, over all their usage lines, where this run holds only some of them
   * (one value of a pricing dimension, one part of a price change). Read from `invoices` when not given.
   */
  usageBilledFor?: Record<string, Period[]>;
  /**
   * The customers your records hold usage for, where this run holds only some of it (one value of a pricing dimension):
   * one of them with no row here used none of this value, and is not a customer the records do not know.
   */
  customersInRecords?: string[];
  /** The customers the send log names, where this run holds only some of its sends. */
  customersSent?: string[];
  /**
   * A customer map was applied to what was sent, counted and invoiced: two customer IDs are two customers. Without it, an
   * ID the records do not have may be one of their customers under the provider's name for them (engine/events.ts).
   */
  customersMapped?: boolean;
  /**
   * What a finding changes in a customer's total, by its ID, where this run holds only some of their charges (one value
   * of a pricing dimension) and the plan has a minimum charge, which is due on all of them together. In minor units.
   */
  amountsInTotal?: Record<string, { amountMinor: number | null; note: string; /** Why the amount is not confirmed, where it is not. */ unsure?: string }>;
  /**
   * Events of these records, by ID, that were sent with another value of the pricing dimension than the one this run
   * holds, and the sends here of events the records hold under another value.
   */
  sentAs?: ReadonlyMap<string, SentAs>;
  sentFor?: ReadonlyMap<SubmittedEvent, SentFor>;
  /** Per-customer difference in units below which totals are treated as equal. Default 0. */
  tolerance?: string;
  /** Confirmed impact at or above this many MAJOR units is critical. Default 100. */
  criticalAmount?: string;
  /** ISO timestamp stamped on new discrepancies. */
  detectedAt: string;
  /**
   * Ledger customers the customer map has no provider customer for. Their usage cannot be compared: each gets an
   * `unmapped_customer` finding to investigate (a missing mapping, or a customer never set up for billing).
   */
  unmapped?: { customers: string[]; provider: string; source: string };
  /** The provider's rules, for recovery deadlines and to say what a predicted drop is based on. */
  rules?: RecoveryRules & { verified?: boolean; /** The meter keeps one value per customer in each hour or day (meter.eventTimeWindow). */ eventTimeWindow?: 'hour' | 'day' };
  /** What the meter counts ("tokens", "GPU-hours"), for every sentence that says units. */
  unit?: string;
  /** Display names by customer ID (also read from a name column in the ledger). */
  customerNames?: Record<string, string>;
  /** Reconciling one value of a pricing dimension: it is part of every finding's ID and shown on it. */
  scope?: { key: string; value: string };
}

// ---------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------



const SEVERITY_RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/**
 * A cause's money by confidence and direction, from its findings. A group's own totals are signed, so units billed to
 * the wrong customer net to nothing there; here what was not billed and what was over-billed stay two amounts. Only of
 * findings still to decide: beside "10.00 not billed", a cause at 50.00 with 40.00 of it billed since reads as 50.00 to bill.
 */
export function groupMoney(discrepancies: readonly Discrepancy[], group: string) {
  const sum = (c: Confidence, sign: 1 | -1) => discrepancies
    .filter((d) => d.group === group && stillOpen(d) && d.confidence === c && Math.sign(d.impact.amountMinor ?? 0) === sign)
    .reduce((s, d) => addMinor(s, Math.abs(d.impact.amountMinor!)), 0);
  return { confirmedUnder: sum('confirmed', 1), confirmedOver: sum('confirmed', -1), potentialUnder: sum('potential', 1), potentialOver: sum('potential', -1) };
}

/** Nobody has settled or ignored it. */
const stillOpen = (d: Pick<Discrepancy, 'status'>) => d.status === 'open' || d.status === 'investigating';

/** The causes of what is still to decide, as a report shows them: its own groups count settled findings as well. */
const openGroups = (r: AssuranceReport, open: Discrepancy[]): CauseGroup[] =>
  (!r.groups ? [] : open.length === r.discrepancies.length ? r.groups : buildGroups(open, r.groups.find((g) => g.dimension)?.dimension));

/** Groups findings by cause: one title, totals and advice per group, largest confirmed money first. */
export function buildGroups(discrepancies: Discrepancy[], scope?: { key: string; value: string }): CauseGroup[] {
  const by = new Map<string, Discrepancy[]>();
  for (const d of discrepancies) pushTo(by, d.group, d);
  const groups = [...by.entries()].map(([id, ds]) => {
    const info = causeInfo(ds[0]!.cause);
    const customers = [...new Set(ds.map((d) => d.customer))];
    const total = (c: Confidence) => ds.filter((d) => d.confidence === c).reduce((s, d) => addMinor(s, (d.impact.amountMinor ?? 0)), 0);
    const perEvent = isEventLevelCause(ds[0]!.cause);
    const n = perEvent ? ds.length : customers.length;
    // Counting customers already says how many: "2 customers have …", not "… across 2 customers".
    const who = customers.length === 1 ? ` (${customers[0]})` : perEvent ? ` across ${customers.length} customers` : '';
    const g: CauseGroup = {
      id,
      cause: ds[0]!.cause,
      title: `${n} ${n === 1 && info.one ? info.one : info.label}${who}${scope ? ` · ${scope.key}=${scope.value}` : ''}`,
      advice: info.advice,
      findings: ds.length,
      customers: customers.length,
      confirmedMinor: total('confirmed'),
      potentialMinor: total('potential'),
      investigateMinor: ds.filter((d) => d.confidence === 'investigate').reduce((s, d) => addMinor(s, Math.abs(d.impact.amountMinor ?? 0)), 0),
      severity: ds.reduce<Severity>((m, d) => (SEVERITY_RANK[d.severity] > SEVERITY_RANK[m] ? d.severity : m), 'low'),
      ...(scope ? { dimension: { ...scope } } : {}),
    };
    return g;
  });
  // By the amount each group shows: confirmed, then potential, then the size of what is to investigate. A group with
  // nothing but a large difference to investigate comes before one with many small ones.
  // Under- and over-billing in one group are added for this, not netted: a cause that moves money between two customers is not a small one.
  const size = new Map(groups.map((g) => { const x = groupMoney(by.get(g.id)!, g.id); return [g.id, { confirmed: x.confirmedUnder + x.confirmedOver, potential: x.potentialUnder + x.potentialOver }]; }));
  return groups.sort((a, b) => size.get(b.id)!.confirmed - size.get(a.id)!.confirmed || size.get(b.id)!.potential - size.get(a.id)!.potential || b.investigateMinor - a.investigateMinor || b.findings - a.findings || a.id.localeCompare(b.id));
}




// ---------------------------------------------------------------------------------------------------------
// Layer 2 from a recording
// ---------------------------------------------------------------------------------------------------------

/**
 * Applies the provider's rules (the file's meter) to recorded requests, so each sent event carries what the
 * provider would have done with it. Corrections are included with status `adjustment`.
 */
export function submittedFromRecording(file: TestFile, recorded: RecordedEvent[], period: Period, source = 'recording', opts: { dimensionKey?: string; dimensionValues?: string[] } = {}): SubmittedEvent[] {
  // A send log of one provider's requests read with another's rules explains nothing: refused, the unset default included.
  try {
    recordingProvider(recorded, file.meter.profile ?? 'stripe', source);
  } catch (err) {
    throw new ConfigError((err as Error).message);
  }
  const meter = resolveMeter(file);
  const key = opts.dimensionKey;
  // Several meters (key event_name): one meter per value, for any provider. Each value's event name is a valid
  // meter here, other names are still refused; deduplication is applied across all of them, the conservative
  // assumption (whether a provider deduplicates per meter or per account is not verified).
  const byEventName = key === 'event_name';
  const known = opts.dimensionValues ? new Set(opts.dimensionValues) : null;
  const events: UsageEvent[] = recorded.map((e) => ({
    id: e.id,
    eventName: byEventName && (!known || known.has(e.eventName)) ? meter.eventName : e.eventName,
    customerId: e.customer,
    quantity: e.quantity,
    timestamp: e.timestamp,
    ...(e.receivedAt !== undefined ? { receivedAt: e.receivedAt } : {}),
    ...(e.idempotencyKey !== undefined ? { idempotencyKey: e.idempotencyKey } : {}),
    ...(e.batch !== undefined ? { batch: e.batch } : {}),
    ...(e.cancels !== undefined ? { cancels: e.cancels } : {}),
  }));
  // Requests the send log says the provider refused never reach the model: their outcome is known, not predicted.
  const live = events.filter((_, i) => !recorded[i]!.refused);
  const modelled = processEvents(meter, live, period).outcomes;
  let next = 0;
  const unsettled = (r: NonNullable<RecordedEvent['refused']>) => (r.status === undefined ? r.outcome === 'failed' : r.status >= 500 || r.status === 408 || r.status === 409);
  const outcomes = recorded.map((e) => {
    if (!e.refused) return modelled[next++]!;
    const failed = e.refused.outcome === 'failed';
    return {
      status: 'rejected' as const,
      reason: e.refused.status !== undefined ? `http:${e.refused.status}` : `send:${e.refused.outcome}`,
      // A failed send with no status is one that got no answer (a timeout, a dropped connection).
      message: failed && e.refused.status === undefined ? 'sent, and no answer came, as your send log records'
        : `sent, and the provider ${failed ? 'failed it' : 'refused it'} (${e.refused.status !== undefined ? `HTTP ${e.refused.status}` : 'refused'}), as your send log records`,
    };
  });
  // Lago deduplicates a transaction_id within a subscription and OpenMeter an id within a source, so the model's key
  // holds both. Your records hold the identifier alone: a send is matched under it, unless this recording uses one
  // identifier in two scopes, where only the pair tells the sends apart.
  const scopes = new Map<string, Set<string>>();
  for (const e of recorded) if (e.scope !== undefined) (scopes.get(e.id) ?? scopes.set(e.id, new Set<string>()).get(e.id)!).add(e.scope);
  const sentId = (e: RecordedEvent) => (e.scope !== undefined && scopes.get(e.id)!.size === 1 ? e.id : e.idempotencyKey ?? e.id);
  return outcomes.map((o, i) => ({
    id: sentId(recorded[i]!),
    customer: recorded[i]!.customer,
    quantity: recorded[i]!.quantity,
    timestamp: recorded[i]!.timestamp,
    // A cancellation that came after the invoice changes nothing and is no usage: not a late event, to be counted as one.
    status: o.status === 'late' && recorded[i]!.cancels !== undefined ? 'adjustment' as const : o.status,
    ...(o.reason !== undefined ? { reason: o.reason } : {}),
    message: o.message,
    ref: `${source} #${i + 1}`,
    receivedAt: recorded[i]!.receivedAt ?? recorded[i]!.timestamp,
    ...(recorded[i]!.receivedAt === undefined ? { arrivalAssumed: true } : {}),
    ...(recorded[i]!.timeAssumed ? { timeAssumed: true } : {}),
    ...(recorded[i]!.refused ? { reportedBy: `${source} (${recorded[i]!.refused!.ref.replace(/^.*:/, 'line ')})`, refusedOnSend: true, ...(unsettled(recorded[i]!.refused!) ? { outcomeUnknown: true } : {}) } : {}),
    ...(key ? { dimension: byEventName ? recorded[i]!.eventName : (recorded[i]!.metadata?.[key] ?? '') } : {}),
  }));
}

// ---------------------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------------------

/**
 * The part of a report's summary that is a function of its findings: counts by confidence and category, and the
 * money on each side. Confirmed and potential amounts are kept apart, and what is only to investigate is in neither.
 * The one place it is computed: the engine, the Stripe scan and the hub (which recomputes it on upload) all call this.
 */
export function findingTotals(discrepancies: readonly { confidence: Confidence; category: string; impact: { amountMinor: number | null } }[]) {
  const byConfidence: Record<Confidence, number> = { confirmed: 0, potential: 0, investigate: 0 };
  const byCategory: Record<string, number> = {};
  const sums = { cu: 0, co: 0, pu: 0, po: 0, inv: 0 };
  for (const d of discrepancies) {
    byConfidence[d.confidence]++;
    byCategory[d.category] = (byCategory[d.category] ?? 0) + 1;
    const a = d.impact.amountMinor ?? 0;
    if (d.confidence === 'confirmed') { if (a > 0) sums.cu = addMinor(sums.cu, a); else sums.co = addMinor(sums.co, -a); }
    else if (d.confidence === 'potential') { if (a > 0) sums.pu = addMinor(sums.pu, a); else sums.po = addMinor(sums.po, -a); }
    else sums.inv = addMinor(sums.inv, Math.abs(a));
  }
  return {
    discrepancies: discrepancies.length,
    byConfidence,
    byCategory,
    confirmedUnderBilledMinor: sums.cu,
    confirmedOverBilledMinor: sums.co,
    potentialUnderBilledMinor: sums.pu,
    potentialOverBilledMinor: sums.po,
    investigateMinor: sums.inv,
  };
}

/** What plans for the values of one meter charge beside the usage (dimensions.ts). In minor units. */
export interface FixedCharges {
  /** The one minimum charge and the one base fee the plans have (0: none); null where they have several. */
  minimum: number | null;
  fee: number | null;
  /** Named in the findings: the plans. */
  plan: string;
  /** By customer: each value's own minimum, its usage charge on the invoices (null: none), and, with no invoice, what is on none. */
  values: Map<string, { minimum: number; invoiced: number | null; missing: number }[]>;
}

/**
 * The minimum charge on the invoices, and, for a customer with none, the fixed charges the values' own findings do not
 * count. Returns how each customer's invoices apply the minimum.
 */
function checkFixedCharges(ctx: ReturnType<typeof createContext>, layer: ReturnType<typeof collectInvoices>, customers: string[], fixed: FixedCharges): Map<string, MinimumReading> {
  const { plan } = fixed;
  const fee = fixed.fee ?? 0;
  const readings = new Map<string, MinimumReading>();
  const unplanned = new Map<string, number>();
  for (const c of customers) {
    const values = fixed.values.get(c) ?? [];
    const invoices = layer.invoicesFor.get(c) ?? [];
    const lines = linesOfPlan(invoices.flatMap((i) => i.lines.map((l) => ({ ...l, invoice: i }))));
    const usage = lines.filter((l) => l.kind === 'usage');
    // An invoice with no usage line does not say that these plans are the customer's; one in another currency, or with
    // usage charged in a unit that is not money, gives nothing to work the top-up out from.
    if (usage.length === 0 || usage.some((l) => l.amountUnit) || invoices.some((i) => i.currency !== ctx.currency)) continue;
    if (values.every((v) => v.minimum === 0)) {
      const toppedUp = lines.filter((l) => l.kind === 'minimum').reduce((s, l) => addMinor(s, l.amountMinor), 0);
      if (toppedUp !== 0) unplanned.set(c, toppedUp);
      continue;
    }
    readings.set(c, checkMinimum(ctx, c, {
      lines, minimum: fixed.minimum, values, fee, plan, severalInvoices: new Set(usage.map((l) => l.invoice.id)).size > 1, awaited: layer.awaiting(c) !== null,
      fallback: usage.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'usage'}: quantity ${l.quantity ?? '?'}, ${ctx.toMajor(l.amountMinor)}` })),
    }));
  }
  sayUnplannedMinimums(ctx, unplanned);
  for (const [c, values] of fixed.values) {
    const missing = values.filter((v) => v.missing > 0);
    if (missing.length === 0) continue;
    const usage = missing.reduce((s, v) => addMinor(s, v.missing), 0);
    // Once for the customer, which claims the least; value by value only where the plans' minimums differ.
    const due = fixed.minimum === null
      ? addMinor(missing.reduce((s, v) => addMinor(s, Math.max(v.missing, v.minimum)), 0), fee)
      : Math.max(addMinor(usage, fee), fixed.minimum);
    const amount = addMinor(due, -usage);
    if (amount <= 0) continue;
    const toMinimum = due > addMinor(usage, fee);
    const what = [...(fee > 0 ? [`base fee of ${ctx.toMajor(fee)}`] : []), ...(toMinimum ? [fixed.minimum === null ? 'minimum charges' : `minimum charge of ${ctx.toMajor(fixed.minimum)}`] : [])].join(' and ');
    ctx.drafts.push({
      category: 'missing_invoice', confidence: 'potential', customer: c, key: 'invoice:fixed',
      cause: 'missing_invoice',
      title: `No invoice for ${c} covers the period, so the ${what} of plan ${plan} ${(fee > 0 && toMinimum) || fixed.minimum === null ? 'are' : 'is'} on none`,
      expected: String(amount), actual: '0', measure: 'amount_minor', amountMinor: amount,
      method: `what the plan charges ${c} beside the usage that is on no invoice either (${ctx.toMajor(usage)}, its own finding for each value): counted once. Potential: the invoice may not be issued yet.`,
      evidence: [{ kind: 'model', ref: plan, detail: what }],
    });
  }
  return readings;
}

/**
 * The whole-invoice checks on their own (duplicates, agreed discounts, prepaid credit, credit notes, commitments), for a
 * run split by value: each value's part holds only its own usage lines, so these are made once, here, over the
 * invoices as issued. `input.plan` only gives the currency. Findings carry no value: they are about the invoice.
 * So is usage that stopped: `used` are the customers with any in the period, under whatever value.
 */
export function reconcileInvoiceTerms(input: AssuranceInput, fixed?: FixedCharges, used?: ReadonlySet<string>): { discrepancies: Discrepancy[]; notChecked: string[]; warnings: string[]; minimums: Map<string, MinimumReading> } {
  const ctx = createContext(withPlanDigits(input));
  const layer = collectInvoices(ctx, null);
  const customers = [...layer.invoicesFor.keys()].sort();
  const before = ctx.notChecked.length;
  reportDuplicates(ctx, customers, layer);
  checkInvoiceTerms(ctx, customers, layer.invoicesFor, layer.awaiting);
  const minimums = fixed ? checkFixedCharges(ctx, layer, customers, fixed) : new Map<string, MinimumReading>();
  const told = ctx.warnings.length;
  // `customers` are the invoiced ones only: whether anybody used anything is asked of `used`, which holds them all.
  if (used) wentQuiet(ctx, customers, (c) => used.has(c), used.size === 0, layer.invoicesFor);
  const facts = factsOf(ctx, { split: true, ledger: new Map(), billedSource: null, billed: new Map(), inv: layer, unread: new Map(), undated: new Set(), sentAsRecorded: new Set(), unclear: new Map() });
  const { discrepancies } = priceFindings(ctx, facts, customers, new Map(), null, new Map(), layer.invoiceClosed);
  return { discrepancies, notChecked: ctx.notChecked.slice(before), warnings: ctx.warnings.slice(told), minimums };
}

/**
 * Usage that went quiet: customers still invoiced who had usage in the previous report and have none now; and no usage at
 * all (`none`: of any customer, invoiced or not) while customers are invoiced, which is an export or a pipeline that
 * stopped, not a quiet month.
 */
function wentQuiet(ctx: EngineContext, customers: string[], used: (customer: string) => boolean, none: boolean, invoicesFor: Map<string, NormalizedInvoice[]>): void {
  const { input, fmt } = ctx;
  if (input.invoices && invoicesFor.size > 0 && none) {
    ctx.warnings.push(`No billable usage is recorded for the period, yet ${invoicesFor.size} customer${invoicesFor.size === 1 ? ' is' : 's are'} invoiced: check that the usage export (and whatever sends usage to the provider) still works before trusting this report.`);
  }
  const prev = input.previousUsage;
  if (!prev) return;
  for (const c of customers) {
    const before = new D(prev.usage[c] ?? 0);
    // More than 0, not isPositive(): decimal.js calls 0 positive, and a customer who never had usage did not stop.
    if (!before.greaterThan(0) || used(c) || !invoicesFor.has(c)) continue;
    ctx.drafts.push({
      category: 'missing_usage', confidence: 'investigate', customer: c, key: 'stopped',
      cause: 'usage_stopped',
      title: `${c} has no usage recorded for this period, but had ${fmt(before)} in the previous report (${prev.period.start.slice(0, 10)} to ${prev.period.end.slice(0, 10)}) and is still invoiced`,
      expected: fmt(before), actual: '0', measure: 'units', amountMinor: null,
      method: 'Not priced: no usage is recorded, so there is nothing to price. Check whether the customer stopped using the product, or their usage stopped being recorded or sent.',
      evidence: [
        { kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: no billable usage in the period` },
        { kind: 'model', ref: prev.source, detail: `${c}: ${fmt(before)} units in ${prev.period.start.slice(0, 10)} to ${prev.period.end.slice(0, 10)}` },
        ...(invoicesFor.get(c) ?? []).slice(0, 3).map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `invoiced for the period: the subscription is still active` })),
      ],
    });
  }
}

/** What each customer used in an earlier report, for `previousUsage`: over every value, where it has a row for each. */
export function usageOfReport(report: Pick<AssuranceReport, 'customers'>): Record<string, string> {
  const of = new Map<string, Decimal>();
  for (const c of report.customers ?? []) of.set(c.customer, (of.get(c.customer) ?? new D(0)).plus(c.ledgerUsage));
  return Object.fromEntries([...of].map(([c, u]) => [c, u.toString()]));
}

/** The input with its invoices in the plan's decimals: providers do not all write a currency with the same ones. */
const withPlanDigits = (input: AssuranceInput): AssuranceInput => (input.invoices
  ? { ...input, invoices: invoicesInDigits(input.invoices, input.plan.model.currency, input.plan.model.minorUnitDigits ?? defaultMinorUnitDigits(input.plan.model.currency)) }
  : input);

export function reconcileRevenue(given: AssuranceInput): AssuranceReport {
  const once = given.invoices ? invoicesOnce(given.invoices) : undefined;
  const read = withPlanDigits(once ? { ...given, invoices: once.invoices } : given);
  const input = { ...read, priceUnknown: pricedElsewhere(read, read.plan.model.currency) };
  const ctx = createContext(input);
  ctx.warnings.push(...(once?.warnings ?? []));
  const { period, digits, currency, warnings, notChecked, fmt, planFor } = ctx;

  // A meter that keeps one value an hour or a day, and a period that starts or ends inside such a window: the value
  // sent for that window covers usage on both sides of the boundary, and the provider counts all of it on one side.
  const windowMs = input.rules?.eventTimeWindow === 'day' ? 86_400_000 : input.rules?.eventTimeWindow === 'hour' ? 3_600_000 : 0;
  if (windowMs && input.submitted) {
    const cut = [['starts', ctx.start, period.start] as const, ['ends', ctx.end, period.end] as const].filter(([, t]) => t % windowMs !== 0);
    if (cut.length) {
      const unit = input.rules!.eventTimeWindow!;
      warnings.push(`The meter keeps one value for each customer and ${unit} (UTC), and this period ${cut.map(([w, , at]) => `${w} at ${at}`).join(' and ')}, inside ${unit === 'day' ? 'a day' : 'an hour'}. A value sent for that ${unit} covers usage on both sides of the period's boundary, and ${providerName(input.rules?.provider)} counts all of it in the period its timestamp falls in. Differences in totals at the ${cut.length === 2 ? 'start and end' : cut[0]![0] === 'starts' ? 'start' : 'end'} of this period can come from that alone: compare with a ledger cut the same way, or look at the two periods together.`);
    }
  }

  // ---- Layer 1: ledger, billable rows in the period ----
  const { ledgerRows, unmappedRows, ledger, undated, repeated, usageSpan } = readLedger(ctx);

  // ---- Layer 2: event-level matching ----
  const { explained, modelTotals, modelDropped, lateNotInvoiced, afterLog, absentFromLog, modelExcess, sentWrong, eventLevel, resets, grown, otherIds, unitsDiffer, sentAsRecorded } = matchEvents(ctx, ledgerRows);

  // Compared in totals only, events that reached the provider after the invoice was finalized have no finding of
  // their own: the provider counts them, so the totals agree, and bills them on no invoice. One finding a customer
  // says so. As with the per-event finding, the counted total keeps them and an invoice confirms them.
  const lateUnits = new Map<string, Decimal>();
  if (!eventLevel && input.submitted && ctx.aggregation === 'sum' && (input.rules?.lateEvents ?? 'not_counted') === 'counted_not_billed') {
    const late = new Map<string, SubmittedEvent[]>();
    for (const e of input.submitted) if (e.status === 'late') late.set(e.customer, [...(late.get(e.customer) ?? []), e]);
    const provider = providerName(input.rules?.provider);
    for (const [c, events] of late) {
      const u = events.reduce((s, e) => s.plus(ctx.units(e.quantity)), new D(0));
      if (!u.greaterThan(0)) continue;
      lateUnits.set(c, u);
      const d: Draft = {
        category: 'delayed_usage', confidence: 'potential', customer: c, key: 'late',
        cause: 'late_units_not_invoiced',
        title: `${fmt(u)} units for ${c}, in ${events.length} ${events.length === 1 ? 'send' : 'sends'}, reached ${provider} after this period's invoice was finalized: counted, but not billed`,
        expected: fmt(u), actual: '0', measure: 'units', units: u,
        evidence: [
          ...events.slice(0, 5).map((e): Evidence => ({ kind: 'submitted', ref: e.ref ?? input.submittedSource ?? 'send log', detail: `${c}: ${e.quantity} dated ${e.timestamp}${e.receivedAt ? `, received ${e.receivedAt}` : ''} → late: ${e.message}` })),
          ...(events.length > 5 ? [{ kind: 'submitted', ref: input.submittedSource ?? 'send log', detail: `and ${events.length - 5} more` } satisfies Evidence] : []),
          { kind: 'model', ref: 'meter model', detail: `${provider} counts events that arrive after the invoice is finalized in its usage totals, but bills them on no invoice` },
        ],
      };
      ctx.drafts.push(d);
      lateNotInvoiced.set(c, [...(lateNotInvoiced.get(c) ?? []), d]);
    }
  }

  // ---- Layer 3: what was billed ----
  let billedSource: CustomerSummary['billedSource'] = null;
  let billed = new Map<string, Decimal>();
  if (input.providerTotals) {
    billedSource = 'provider';
    billed = new Map(Object.entries(input.providerTotals).map(([c, v]) => [c, new D(v)]));
  } else if (input.submitted) {
    billedSource = 'model';
    billed = modelTotals;
  }

  // Customers the provider gave no usage for: unknown, never zero (a wrong ID map would otherwise read as total loss).
  const unread = new Map<string, string>(Object.entries(input.providerUnread ?? {}));
  if (billedSource === 'provider') {
    for (const [c, u] of ledger) if (u.isPositive() && !Object.hasOwn(input.providerTotals!, c) && !unread.has(c)) unread.set(c, 'the provider reported no usage total for this customer');
    for (const c of unread.keys()) billed.delete(c);
  }

  // Customers the send log names by an ID the records do not have: nothing about them is compared, or claimed.
  reportOtherIds(ctx, otherIds, explained);

  // ---- Layer 4: invoices ----
  // The most a customer can have used, as far as anything says: what the records hold or what was counted, if more.
  const usedAtMost = (c: string) => D.max(ledger.get(c) ?? 0, unread.has(c) ? 0 : billed.get(c) ?? 0);
  const invoiceLayer = collectInvoices(ctx, billedSource, usageSpan, usedAtMost);
  const { invoicesFor, invoiceClosed, invoicedUsage, invoicedUsageExact, invoicedOutside, awaiting, awaited, unsure, partBilled, billedTime, quantityUnknown } = invoiceLayer;
  // An invoiced customer the provider gave no total for is as unknown as one with usage in the ledger: an export of
  // what it counted may not cover them, and reading that as 0 made their whole usage charge an over-billing.
  if (billedSource === 'provider') {
    for (const c of invoicesFor.keys()) if (!billed.has(c) && !unread.has(c) && (quantityUnknown.has(c) || !invoicedUsage.get(c)?.isZero())) unread.set(c, 'the provider reported no usage total for this customer');
  }
  if (!billedSource && input.invoices) {
    billedSource = 'invoice';
    billed = invoicedUsage;
  }

  // ---- What each customer is judged on, where the count and the invoice part ----
  const ratios = billedSource === 'provider' ? ratioOfRecords(ledger, billed, explained, ctx.tol, (c) => undated.has(c) || unread.has(c)) : undefined;
  const common = ratios?.common;
  const settlement = settleCounts(ctx, { ledger, billedSource, billed, inv: invoiceLayer, unread, undated, repeated, common: common ?? null, explained, eventFindings: [modelDropped, afterLog, absentFromLog, modelExcess, sentWrong], lateNotInvoiced });

  // ---- Totals: ledger against what was billed ----
  const customers = compareTotals(ctx, { ...(input.submitted ? { predicted: modelTotals } : {}), settled: settlement.counts, ...(ratios ? { ratios } : {}), unitsDiffer, ledger, unmappedRows, billedSource, billed: settlement.billed, invoicesFor, modelDropped, explained, eventLevel, resets, grown, afterLog, absentFromLog, modelExcess, sentWrong, invoicedUsage, invoicedUsageExact, invoicedOutside, undated, repeated, unread, lateUnits, awaiting, awaited, unsure, partBilled, billedTime, uncharged: settlement.uncharged });

  holdUnshown(ctx, settlement, invoiceLayer);

  // ---- Invoice checks ----
  const { invoiceTotals, otherCurrencies } = input.invoices ? checkInvoices(ctx, customers, ledger, billedSource, settlement.billed, invoiceLayer, lateNotInvoiced, unread, settlement) : { invoiceTotals: new Map<string, number>(), otherCurrencies: new Map<string, string[]>() };
  holdOutsideBilledTime(ctx, invoiceLayer);
  noteCounts(ctx, settlement, invoiceLayer, billedSource);
  if (!input.invoices) notChecked.push('Invoices: none were given.');
  const unknown = Object.entries(input.priceUnknown ?? {});
  // A customer whose invoice was held back, or bills usage on a line nobody could place, had no invoice checked in full.
  const partlyChecked = [...new Set([...unread.keys(), ...unknown.map(([c]) => c), ...invoiceLayer.held.keys(), ...invoiceLayer.unplaced.keys(), ...ctx.underOtherId])].sort();
  if (ctx.apart.size > 0) {
    const list = [...ctx.apart].map(([c, a]) => `${c}: ${a.parts.length}`);
    notChecked.push(`What single units are worth for ${ctx.apart.size} ${ctx.apart.size === 1 ? 'customer' : 'customers'} billed on several subscriptions (${list.slice(0, 5).join(', ')}${list.length > 5 ? ', …' : ''}): the plan's tiers, allowance or minimum start again on each, and which of them a difference falls on is not known. Their usage is compared, findings on it carry no amount, and what the invoices charge is compared with the price of each subscription's own usage.`);
  }
  // By reason: one config can leave every customer's plan open, for the same one.
  const byReason = new Map<string, string[]>();
  for (const [c, why] of unknown) byReason.set(why, [...(byReason.get(why) ?? []), c]);
  if (unknown.length) notChecked.push(`Prices for ${unknown.length} customer${unknown.length === 1 ? '' : 's'}, which the plan may not describe (${[...byReason].slice(0, 5).map(([why, cs]) => `${cs.slice(0, 5).join(', ')}${cs.length > 5 ? ` and ${cs.length - 5} more` : ''}: ${why}`).join('; ')}${byReason.size > 5 ? '; …' : ''}): their price comparisons are only to investigate and amounts priced with the plan are left out.`);

  // ---- Usage that went quiet ----
  // (A run split by value asks this once, over every value: usage that moved to another one did not stop.)
  if (!input.scope) wentQuiet(ctx, customers, (c) => !(ledger.get(c) ?? new D(0)).isZero(), [...ledger.values()].every((u) => u.isZero()), invoiceLayer.invoicesFor);

  // ---- Price each finding, with how to recover it ----
  const { discrepancies, names, providerWord } = priceFindings(ctx, factsOf(ctx, { split: Boolean(input.scope), ledger, billedSource, billed, inv: invoiceLayer, unread, undated, sentAsRecorded, unclear: settlement.unclear }), customers, ledger, billedSource, settlement.billed, invoiceClosed, settlement.counts, settlement.uncharged, wholeOf(ctx, ledger, ledgerRows, invoiceLayer, billedSource === 'provider' ? billed : new Map()));

  // ---- Summary ----
  const perCustomer = new Map<string, number>();
  for (const d of discrepancies) perCustomer.set(d.customer, (perCustomer.get(d.customer) ?? 0) + 1);
  const ledgerUnits = [...ledger.values()].reduce((s, v) => s.plus(v), new D(0));
  const billedUnits = billedSource ? [...billed.values()].reduce((s, v) => s.plus(v), new D(0)) : null;

  return {
    version: 1,
    generatedAt: input.detectedAt,
    period: { ...period },
    plan: input.plan.name,
    currency,
    minorUnitDigits: digits,
    sources: {
      usage: input.usageSource ?? 'ledger',
      ...(input.submitted ? { submitted: input.submittedSource ?? 'recording' } : {}),
      ...(billedSource === 'provider' ? { billed: input.providerSource ?? 'provider' } : billedSource === 'model' ? { billed: 'Kirbege meter model applied to the recording' } : billedSource === 'invoice' ? { billed: 'invoice usage lines' } : {}),
      ...(input.invoices ? { invoices: input.invoicesSource ?? 'invoices' } : {}),
    },
    summary: {
      customers: customers.length,
      ledgerRecords: ledgerRows.reduce((n, r) => n + (r.count ?? 1), 0),
      ledgerUnits: fmt(ledgerUnits),
      billedUnits: billedUnits === null ? null : fmt(billedUnits),
      ...findingTotals(discrepancies),
    },
    customers: customers.map((c) => ({
      customer: c,
      ...(names.get(c) ? { customerName: names.get(c)! } : {}),
      ...(input.scope ? { dimension: { ...input.scope } } : {}),
      ledgerUsage: fmt(ledger.get(c) ?? new D(0)),
      billedUsage: billedSource && !unread.has(c) ? fmt(billed.get(c) ?? new D(0)) : null,
      billedSource,
      invoicedUsage: invoicedUsage.has(c) ? fmt(invoicedUsage.get(c)!) : null,
      ...(invoiceClosed.has(c) ? { invoiceFinalized: true } : {}),
      plan: planFor(c).name,
      expectedChargeMinor: ctx.chargeOf(c, ledger.get(c) ?? new D(0)),
      // (One invoiced in another currency is named by that, beside what the plan charges for their usage.)
      ...(read.priceUnknown?.[c] || (ctx.apart.has(c) && !ctx.byPart(c, ledger.get(c) ?? new D(0))) ? { priceUnknown: true } : {}),
      invoicedTotalMinor: invoiceTotals.get(c) ?? null,
      ...(otherCurrencies.has(c) ? { otherInvoiceCurrencies: otherCurrencies.get(c)! } : {}),
      discrepancies: perCustomer.get(c) ?? 0,
    })),
    discrepancies,
    groups: buildGroups(discrepancies, input.scope),
    compared: [
      ...(eventLevel ? ['your records against what was sent, event by event'] : input.submitted ? ['your records against what was sent, in totals (no matching IDs)'] : []),
      ...(input.providerTotals ? [`what ${providerWord} counted`] : input.submitted ? ['what the provider would count (predicted from what was sent)'] : []),
      ...(input.invoices ? ['invoices: quantities, usage prices and base fees'] : []),
    ],
    ...(input.unit ? { unit: input.unit } : {}),
    ...(partlyChecked.length ? { partlyChecked } : {}),
    noLongerDetected: [],
    newSincePrevious: [],
    warnings,
    notChecked: [
      ...notChecked,
      ...(input.providerTotals ? [] : input.submitted ? ['The provider\'s own totals: billed usage is Kirbege\'s prediction from the requests sent, so drops are "potential" until checked against the provider.'] : []),
      ...(() => {
        const unmapped = customers.filter((c) => !input.customerPlans?.[c]);
        if (!input.customerPlans) return [`Plans per customer: every customer is priced with plan "${input.plan.name}".`];
        return unmapped.length === 0 ? [] : [`Plans per customer: ${unmapped.length} ${unmapped.length === 1 ? 'customer has no known plan and is' : 'customers have no known plan and are'} priced with "${input.plan.name}" (${unmapped.slice(0, 5).join(', ')}${unmapped.length > 5 ? ', ...' : ''}).`];
      })(),
    ],
  };
}

/**
 * Carries investigation status from a previous report: same ID → same finding, so a resolved or ignored
 * discrepancy stays that way, and open findings that are gone are listed as no longer detected: except those of a
 * customer this run could not read or price in full, which it did not look at again. A finding settled at one amount and
 * worth more now stays settled at that amount, and the rest is an open finding of its own (settled.ts).
 */
export function applyPreviousReport(report: AssuranceReport, previous: AssuranceReport): AssuranceReport {
  const prev = new Map(previous.discrepancies.map((d) => [d.id, d]));
  const warnings = [...report.warnings];
  const reopened: string[] = [];
  // What was recovered, and settled, is in the decimals of the report, or the hub, it was written in.
  const here = (minor: number | null | undefined, from: number | undefined, what: string) =>
    (minor === undefined || minor === null ? null : minorInDigits(minor, from ?? previous.minorUnitDigits ?? report.minorUnitDigits, report.minorUnitDigits, what));
  /** What a finding was worth when it was settled: kept with the decision or, the first time, what that report found. */
  const settledAt = (p: Discrepancy): number | null => (p.status !== 'resolved' || !p.resolution || !SETTLES_AN_AMOUNT.has(p.resolution.kind) ? null
    : here(p.resolution.settledMinor, p.resolution.minorUnitDigits, 'settled amount') ?? here(p.impact?.amountMinor, undefined, 'settled amount'));
  const inDigits = (p: Discrepancy): Resolution => {
    const { minorUnitDigits, recoveredMinor, settledMinor: _s, ...rest } = p.resolution!;
    const recovered = here(recoveredMinor, minorUnitDigits, 'recovered amount');
    const settled = settledAt(p);
    return { ...rest, ...(recovered === null ? {} : { recoveredMinor: recovered }), ...(settled === null ? {} : { settledMinor: settled }) };
  };
  // One settled for less than it is worth now is two: what was settled, and the rest, which nobody has decided about.
  const found = settledApart(report.discrepancies, (id) => { const p = prev.get(id); return p && { settledMinor: settledAt(p) }; }, report.minorUnitDigits);
  const discrepancies = found.map((d) => {
    const p = prev.get(d.id);
    if (!p) return d;
    const carried: Discrepancy = { ...d, status: p.status, detectedAt: p.detectedAt, ...(p.note !== undefined ? { note: p.note } : {}), ...(p.resolution ? { resolution: inDigits(p) } : {}) };
    if (p.status !== 'resolved' || p.resolution?.kind !== 'usage_corrected') return carried;
    // Marked fixed by correcting the usage, yet found again. The event-level layer alone can't tell: a resend made
    // outside the send log never shows in the recording. The provider's own count can.
    const verdict = correctionVerdict(report, d);
    if (verdict.kind === 'unknown') {
      warnings.push(`${d.id} (${d.customer}) is marked resolved (usage corrected) but is still found, and this run has no usage from the provider to confirm the correction was billed. Read the provider's usage (assure.usage) to check it.`);
      return carried;
    }
    if (verdict.kind === 'landed') return carried;
    reopened.push(d.id);
    const { resolution: _r, ...rest } = carried;
    return { ...rest, status: 'open' as const, reopened: { resolution: 'usage_corrected' as const, reason: verdict.reason } };
  });
  const now = new Set(found.map((d) => d.id));
  const partly = new Set(report.partlyChecked ?? []);
  const missing = previous.discrepancies.filter((d) => !now.has(d.id) && (d.status === 'open' || d.status === 'investigating'));
  const gone = missing.filter((d) => !partly.has(d.customer)).map((d) => d.id);
  const unknown = missing.filter((d) => partly.has(d.customer)).map((d) => `${d.id} (${d.customer})`);
  if (unknown.length) warnings.push(`${unknown.length} earlier ${unknown.length === 1 ? 'finding was' : 'findings were'} not looked at again, because this run could not read or price the customer in full: ${unknown.slice(0, 10).join(', ')}${unknown.length > 10 ? ', ...' : ''}. ${unknown.length === 1 ? 'It is' : 'They are'} not shown to be fixed.`);
  const fresh = found.filter((d) => !prev.has(d.id)).map((d) => d.id);
  const summary = found.length === report.discrepancies.length ? report.summary : { ...report.summary, ...findingTotals(found) };
  return { ...report, summary, discrepancies, noLongerDetected: gone, newSincePrevious: fresh, warnings, ...(reopened.length ? { reopened } : {}) };
}

/** Whether the provider's count for the finding's customer now matches the ledger, in the finding's direction. */
function correctionVerdict(report: AssuranceReport, d: Discrepancy): { kind: 'unknown' } | { kind: 'landed' } | { kind: 'still_wrong'; reason: string } {
  const c = report.customers.find((x) => x.customer === d.customer && (x.dimension?.value ?? null) === (d.dimension?.value ?? null));
  if (!c || c.billedUsage === null || (c.billedSource !== 'provider' && c.billedSource !== 'invoice')) return { kind: 'unknown' };
  const gap = new D(c.ledgerUsage).minus(c.billedUsage);
  const still = d.impact.direction === 'under_billed' ? gap.greaterThan(0) : d.impact.direction === 'over_billed' ? gap.lessThan(0) : false;
  if (!still) return { kind: 'landed' };
  const source = c.billedSource === 'invoice' ? 'the invoice' : 'the provider';
  const unit = report.unit ?? 'units';
  return { kind: 'still_wrong', reason: `Marked resolved (usage corrected), but ${source} still counts ${c.billedUsage} ${unit} against ${c.ledgerUsage} in your records: the correction has not reached the bill.` };
}

// ---------------------------------------------------------------------------------------------------------
// Text report
// ---------------------------------------------------------------------------------------------------------

/** "40.00 USD over-billed, potential": an amount with which way it is wrong, and how sure it is where it is not confirmed. */
const amountAndWay = (d: Discrepancy, m: (minor: number) => string) =>
  `${m(Math.abs(d.impact.amountMinor!))} ${d.impact.amountMinor! > 0 ? 'not billed' : 'over-billed'}${d.confidence === 'confirmed' ? '' : d.confidence === 'potential' ? ', potential' : ', to investigate'}`;

/**
 * The plan customers were priced with: "plan pro", or with customers on several plans (customerPlans, or plans read
 * from the invoices) each plan with how many customers it prices. The run's own plan is the one for customers no list
 * names: "plan starter" alone read as if it priced everyone, and where it priced nobody it is not named at all. A run
 * split by a property of its usage (dimensions.ts) names its plans itself, "by model: a → pro, b → basic", and has a
 * row for each customer and value: that name is kept.
 */
function planLabel(r: AssuranceReport): string {
  const priced = new Map<string, number>();
  for (const c of r.customers) if (c.plan) priced.set(c.plan, (priced.get(c.plan) ?? 0) + 1);
  if (priced.size === 0 || r.customers.some((c) => c.dimension)) return `plan ${r.plan}`;
  if (priced.size === 1) return `plan ${[...priced.keys()][0]}`;
  return `plans by customer: ${[...priced].sort(([a], [b]) => a.localeCompare(b)).map(([plan, n]) => `${plan} (${n})`).join(', ')}`;
}

const PATH_LABEL: Record<RecoveryPath, string> = {
  before_close: 'Before the invoice closes, the normal way',
  investigate: 'Not confirmed: check first',
  manual: 'By hand: invoice items, one-off charges',
  credit: 'Credits to issue',
  other: 'Setup fixes, no money',
};

/** Settled findings by outcome, or nothing when none are settled. */
export function outcomeLine(o: Outcomes, m: (minor: number) => string): string | null {
  const n = (k: number) => `${k} ${k === 1 ? 'finding' : 'findings'}`;
  const parts = [
    o.prevented.count ? `${m(o.prevented.minor)} prevented before the invoice (${n(o.prevented.count)})` : '',
    o.overPrevented.count ? `${m(o.overPrevented.minor)} of over-billing stopped before the invoice (${n(o.overPrevented.count)})` : '',
    o.billedAfter.count ? `${m(o.billedAfter.minor)} billed after the invoice (${n(o.billedAfter.count)})` : '',
    o.credited.count ? `${m(o.credited.minor)} credited back (${n(o.credited.count)})` : '',
    o.writtenOff.count ? `${m(o.writtenOff.minor)} written off (${n(o.writtenOff.count)})` : '',
    o.falsePositive ? `${o.falsePositive} not an issue` : '',
    o.ignored ? `${o.ignored} ignored` : '',
  ].filter(Boolean);
  return parts.length ? `Settled: ${parts.join('; ')}.` : null;
}

/**
 * What the open findings are worth in each direction, over-billing first, confirmed and potential kept apart; then
 * each recovery path with its money. The same numbers the hub shows.
 */
function exposureLines(e: Exposure, m: (minor: number) => string, md: boolean): string[] {
  const has = (['before_close', 'investigate', 'manual', 'credit'] as const).filter((p) => e.paths[p].count > 0);
  const settled = e.outcomes ? outcomeLine(e.outcomes, m) : null;
  if (has.length === 0) return settled ? [settled, ...(md ? [''] : [])] : [];
  const money = (x: { underMinor: number; overMinor: number }) => [x.underMinor ? `${m(x.underMinor)} not billed` : '', x.overMinor ? `${m(x.overMinor)} over-billed` : ''].filter(Boolean).join(', ') || 'no money';
  const n = (k: number) => `${k} ${k === 1 ? 'finding' : 'findings'}`;
  const day = (iso: string) => iso.slice(0, 16).replace('T', ' ') + ' UTC';
  const worth = (confirmed: number, potential: number) => [confirmed ? `${m(confirmed)} confirmed` : '', potential ? `${m(potential)} potential (${confirmed ? 'not confirmed, not added in' : 'not confirmed'})` : ''].filter(Boolean).join(', and ');
  const open = [
    e.confirmed.overMinor || e.potential.overMinor ? `Over-billed: ${worth(e.confirmed.overMinor, e.potential.overMinor)}.` : '',
    e.confirmed.underMinor || e.potential.underMinor ? `Not billed: ${worth(e.confirmed.underMinor, e.potential.underMinor)}.` : '',
  ].filter(Boolean);
  if (open.length === 0) open.push('No amount is confirmed or potential: the open findings are to investigate.');
  if (md) {
    return [...open.map((l) => `**${l}**`).flatMap((l) => [l, '']), '| What to do | Money | Findings | By |', '|---|---|---:|---|',
      ...has.map((p) => `| ${PATH_LABEL[p]} | ${money(e.paths[p])} | ${e.paths[p].count} | ${e.paths[p].nextDeadline ? day(e.paths[p].nextDeadline!) : ''} |`), '', ...(settled ? [settled, ''] : [])];
  }
  const w = Math.max(...has.map((p) => PATH_LABEL[p].length));
  // "Check first" holds the potential findings and those to investigate, and only the potential ones' money (a finding
  // to investigate is never part of a total): said, or "24.00 over-billed · 3 findings" reads as a third over-charge.
  const apart = (p: RecoveryPath) => (p === 'investigate' && e.investigateCount && e.investigateCount < e.paths[p].count ? ` (${e.investigateCount} to investigate, not in the amount)` : '');
  return [...open, 'What to do:', ...has.map((p) => `  ${PATH_LABEL[p].padEnd(w)}  ${money(e.paths[p])} · ${n(e.paths[p].count)}${apart(p)}${e.paths[p].nextDeadline ? ` · first deadline ${day(e.paths[p].nextDeadline!)}` : ''}`), ...(settled ? [settled] : [])];
}

/** How much of a report the terminal shows. Files, uploads and the exit code always cover the whole report. */
export interface AssuranceView {
  /** Only these customers' findings (their IDs or names); the totals stay those of the whole run. */
  customers?: readonly string[];
  /** Totals and causes only, no finding one by one. */
  summaryOnly?: boolean;
  /** Findings printed per cause (default 20; 0 for every one). The first three of each also show their evidence. */
  perCause?: number;
  /** What to run next, one line each: printed at the end under "Next:". */
  next?: readonly string[];
}

export function formatAssurance(r: AssuranceReport, view: AssuranceView = {}): string {
  const cur = r.currency.toUpperCase();
  const m = (minor: number) => `${new D(minor).div(new D(10).pow(r.minorUnitDigits)).toFixed(r.minorUnitDigits)} ${cur}`;
  const unit = r.unit ?? 'units';
  const who = (d: { customer: string; customerName?: string }) => (d.customerName ? `${d.customerName} (${d.customer})` : d.customer);
  const day = (iso: string) => iso.slice(0, 16).replace('T', ' ') + ' UTC';
  const s = r.summary;
  const out: string[] = [];
  out.push(`Revenue assurance · ${r.period.start.slice(0, 10)} to ${r.period.end.slice(0, 10)} · ${planLabel(r)}`);
  if (r.compared?.length) out.push(`Compared: ${r.compared.join('; ')}.`);
  if (r.notChecked.length) out.push('Not compared:', ...r.notChecked.map((n) => `  - ${n}`));
  if (r.coverage) out.push(...formatCoverage(r.coverage));
  out.push('');
  out.push(`${s.customers} ${s.customers === 1 ? 'customer' : 'customers'} · ${s.ledgerRecords} ${s.ledgerRecords === 1 ? 'record' : 'records'} · ${s.ledgerUnits} ${unit} recorded${s.billedUnits === null ? '' : ` · ${s.billedUnits} billed`}`);
  // A customer with no billing customer is in none of these totals, while a check of the export counts them: said
  // here, so that the two counts are not read as a loss of records.
  const unmapped = r.discrepancies.filter((d) => d.category === 'unmapped_customer');
  const apart = new Set(unmapped.map((d) => d.customer)).size;
  // Their records too, where every such finding states them (its ledger evidence, "39 rows, …"): the count above is
  // lower than a check of the export by exactly these.
  const rowsOf = unmapped.map((d) => /^(\d+) rows?,/.exec(d.evidence.find((e) => e.kind === 'ledger')?.detail ?? '')?.[1]);
  const apartRows = rowsOf.every((n) => n !== undefined) ? rowsOf.reduce((n, x) => n + Number(x), 0) : 0;
  if (apart) out.push(`  Not in these totals: ${apart} ${apart === 1 ? 'customer' : 'customers'} with no billing customer${apartRows ? `, and their ${apartRows} ${apartRows === 1 ? 'record' : 'records'}` : ''} (to investigate, below).`);
  const open = r.discrepancies.filter((d) => d.status === 'open' || d.status === 'investigating');
  if (s.discrepancies === 0) {
    out.push('No discrepancies found.');
  } else {
    // The amounts are of what is still to decide: what was billed or credited since would be read as still to bill.
    const t = findingTotals(open);
    const settled = r.discrepancies.length - open.length;
    out.push(`${s.discrepancies} ${s.discrepancies === 1 ? 'discrepancy' : 'discrepancies'}: ${s.byConfidence.confirmed} confirmed, ${s.byConfidence.potential} potential, ${s.byConfidence.investigate} to investigate.${settled ? ` ${settled} settled or ignored, not in the amounts below.` : ''}`);
    if (t.confirmedOverBilledMinor) out.push(`  Confirmed, over-billed    ${m(t.confirmedOverBilledMinor)}`);
    if (t.confirmedUnderBilledMinor) out.push(`  Confirmed, not billed     ${m(t.confirmedUnderBilledMinor)}`);
    if (t.potentialOverBilledMinor) out.push(`  Potential, over-billed    ${m(t.potentialOverBilledMinor)} (not confirmed: each finding says what it rests on)`);
    if (t.potentialUnderBilledMinor) out.push(`  Potential, not billed     ${m(t.potentialUnderBilledMinor)} (not confirmed: each finding says what it rests on)`);
    if (t.investigateMinor) out.push(`  To investigate            ${m(t.investigateMinor)} (not counted above)`);
  }
  // A fix that did not take comes before everything else: someone believes this money is already recovered.
  const reopened = r.discrepancies.filter((d) => d.reopened);
  if (reopened.length) {
    out.push('', `Marked fixed, but the bill is still wrong (${reopened.length}):`);
    for (const d of reopened) out.push(`  ${who(d)}${d.impact.amountMinor ? ` · ${amountAndWay(d, m)}` : ''} · ${d.reopened!.reason} ${d.id}`);
  }
  if (r.exposure) { const lines = exposureLines(r.exposure, m, false); if (lines.length) out.push('', ...lines); }
  // The invoice's close, and what can still be fixed the normal way before it.
  if (r.close) out.push('', ...formatClose(r, m));
  // Deadlines first: what can still be recovered the cheap way, soonest first.
  const due = r.close ? [] : open.filter((d) => d.recovery?.deadline).sort((a, b) => a.recovery.deadline!.localeCompare(b.recovery.deadline!));
  if (due.length) {
    out.push('', 'Act before:');
    for (const d of due.slice(0, 5)) {
      const amount = d.impact.amountMinor ? ` (${m(Math.abs(d.impact.amountMinor))} ${d.impact.amountMinor > 0 ? 'not billed' : 'over-billed'}${d.confidence === 'confirmed' ? '' : d.confidence === 'potential' ? ', potential' : ', to investigate'})` : '';
      out.push(`  ${day(d.recovery.deadline!)} · ${who(d)} · ${d.recovery.action === 'cancel' ? 'cancel the duplicate' : 'send the usage'}${amount}`);
    }
    if (due.length > 5) out.push(`  …and ${due.length - 5} more`);
  }
  // The same money by customer and by way: the question finance asks first ("who was billed too much, who too
  // little, and how sure is each"), which the totals above and the causes below answer only between them.
  const byCustomer = new Map<string, { who: string; confirmedUnder: number; confirmedOver: number; potentialUnder: number; potentialOver: number; investigate: number }>();
  for (const d of open) {
    const minor = d.impact.amountMinor;
    if (!minor) continue;
    const c = byCustomer.get(d.customer) ?? { who: who(d), confirmedUnder: 0, confirmedOver: 0, potentialUnder: 0, potentialOver: 0, investigate: 0 };
    if (d.confidence === 'investigate') c.investigate = addMinor(c.investigate, Math.abs(minor));
    else if (d.confidence === 'confirmed') { if (minor > 0) c.confirmedUnder = addMinor(c.confirmedUnder, minor); else c.confirmedOver = addMinor(c.confirmedOver, -minor); }
    else if (minor > 0) c.potentialUnder = addMinor(c.potentialUnder, minor);
    else c.potentialOver = addMinor(c.potentialOver, -minor);
    byCustomer.set(d.customer, c);
  }
  if (byCustomer.size > 1) {
    const size = (c: { confirmedUnder: number; confirmedOver: number; potentialUnder: number; potentialOver: number; investigate: number }) => c.confirmedUnder + c.confirmedOver + c.potentialUnder + c.potentialOver + c.investigate;
    const rows = [...byCustomer.values()].sort((x, y) => size(y) - size(x) || (x.who < y.who ? -1 : 1));
    const width = Math.min(40, Math.max(...rows.slice(0, 10).map((c) => c.who.length)));
    out.push('', 'By customer, largest first:');
    for (const c of rows.slice(0, 10)) {
      const parts = [c.confirmedOver ? `confirmed ${m(c.confirmedOver)} over-billed` : '', c.confirmedUnder ? `confirmed ${m(c.confirmedUnder)} not billed` : '', c.potentialOver ? `potential ${m(c.potentialOver)} over-billed` : '', c.potentialUnder ? `potential ${m(c.potentialUnder)} not billed` : '', c.investigate ? `to investigate ${m(c.investigate)}` : ''].filter(Boolean);
      out.push(`  ${c.who.padEnd(width)}  ${parts.join(', ')}`);
    }
    if (rows.length > 10) out.push(`  …and ${rows.length - 10} more: --markdown <file> lists every finding in a table`);
  }
  const groups = openGroups(r, open);
  if (groups.length > 0) {
    out.push('', 'Causes, largest first:');
    groups.forEach((g, i) => {
      const x = groupMoney(r.discrepancies, g.id);
      // The way in words, as the totals and each finding have it: a sign here read as a third convention.
      const money = [x.confirmedUnder ? `confirmed ${m(x.confirmedUnder)} not billed` : '', x.confirmedOver ? `confirmed ${m(x.confirmedOver)} over-billed` : '', x.potentialUnder ? `potential ${m(x.potentialUnder)} not billed` : '', x.potentialOver ? `potential ${m(x.potentialOver)} over-billed` : '', g.investigateMinor ? `to investigate ${m(g.investigateMinor)}` : '']
        .filter(Boolean).join(', ') || 'no money impact';
      out.push(`  ${i + 1}. [${g.severity}] ${g.title}: ${money}`);
      if (g.advice) out.push(`     → ${g.advice}`);
    });
  }
  // A provider's way to correct a finalized invoice is the same sentence on every finding it applies to: said once, below.
  const sharedNotes = [closedInvoiceNote('stripe', 'under'), closedInvoiceNote('metronome', 'under')].filter((n): n is string => Boolean(n));
  const noteUses = new Map<string, number>();
  const recoveryText = (text: string) => {
    let t = text;
    for (const n of sharedNotes) if (t.includes(n)) { t = t.replace(` ${n}`, '').replace(n, ''); noteUses.set(n, (noteUses.get(n) ?? 0) + 1); }
    return t.trim();
  };
  const wanted = view.customers?.length ? new Set(view.customers) : null;
  const shown = (d: Discrepancy) => !wanted || wanted.has(d.customer) || (d.customerName !== undefined && wanted.has(d.customerName));
  const perCause = view.perCause ?? 20;
  if (wanted) out.push('', `Showing the findings for ${[...wanted].join(', ')} only (${open.filter(shown).length} of ${open.length}); the totals above cover every customer.`);
  for (const g of view.summaryOnly ? [] : groups.length ? groups : [undefined]) {
    const inGroupAll = (g ? open.filter((d) => d.group === g.id) : open).filter(shown);
    if (inGroupAll.length === 0) continue;
    const inGroup = perCause > 0 ? inGroupAll.slice(0, perCause) : inGroupAll;
    if (g) out.push('', `── ${g.title} ──`);
    inGroup.forEach((d, i) => {
      const amount = d.impact.amountMinor === null ? 'not priced' : d.impact.amountMinor === 0 ? (d.impact.belowMinorUnit ? `under ${m(1)} on its own` : 'no money impact') : `${d.impact.amountMinor > 0 ? 'not billed' : 'over-billed'} ${m(Math.abs(d.impact.amountMinor))}`;
      const conf = d.confidence[0]!.toUpperCase() + d.confidence.slice(1);
      out.push(`[${d.severity}] ${conf} · ${categoryLabel(d.category)} · ${who(d)}${d.dimension ? ` · ${d.dimension.key}=${d.dimension.value}` : ''} · ${amount}${d.status === 'investigating' ? ' · investigating' : ''}${d.reopened ? ' · REOPENED' : r.newSincePrevious.includes(d.id) ? ' · NEW' : ''}`);
      out.push(`  ${d.title}`);
      // The first findings of a large group show their evidence; the rest are one line each.
      if (i < 3) for (const e of d.evidence) out.push(`  - ${e.kind} ${e.ref}: ${e.detail}${e.url ? ` (${e.url})` : ''}`);
      if (d.recovery && i < 3) out.push(`  → How to recover: ${recoveryText(d.recovery.text)}`);
      out.push(`  ${d.id}`);
      if (i < inGroup.length - 1 && i < 3) out.push('');
    });
    const hidden = inGroupAll.length - inGroup.length;
    if (hidden > 0) out.push('', `  …and ${hidden} more in this cause. Every finding is in the JSON (-o report.json) and Markdown (--markdown) reports; --limit 0 prints them all here.`);
  }
  if (view.summaryOnly && open.length) out.push('', `${open.length} open finding${open.length === 1 ? '' : 's'} not listed (--summary). Every finding is in the JSON (-o) and Markdown (--markdown) reports.`);
  for (const [n, uses] of noteUses) out.push('', `For ${uses === 1 ? 'the finding' : `the ${uses} findings`} above whose invoice is finalized: ${n}`);
  const closed = r.discrepancies.length - open.length;
  if (closed > 0) out.push('', `${closed} ${closed === 1 ? 'discrepancy' : 'discrepancies'} marked resolved or ignored ${closed === 1 ? 'is' : 'are'} not shown.`);
  if (r.noLongerDetected.length > 0) out.push('', `No longer detected since the previous report: ${r.noLongerDetected.join(', ')}`);
  if (r.warnings.length > 0) out.push('', 'Warnings:', ...r.warnings.map((w) => `  - ${w}`));
  if (view.next?.length) out.push('', 'Next:', ...view.next.map((l) => `  ${l}`));
  if (r.audit) { const bad = r.audit.ties.filter((t) => !t.ok); out.push(`Audit: ${r.audit.inputs.length} input${r.audit.inputs.length === 1 ? '' : 's'} fingerprinted (SHA-256); ${bad.length ? `✗ ${bad.length} control total${bad.length === 1 ? ' does' : 's do'} not tie: ${bad.map((t) => t.check).join('; ')}` : `control totals tie (${r.audit.ties.length} checks)`}. Details in the JSON or Markdown report.`); }
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------------
// Invoice files
// ---------------------------------------------------------------------------------------------------------

const invoiceSchema = z.strictObject({
  id: z.string().min(1),
  customer: z.string().min(1),
  period: z.strictObject({ start: z.string(), end: z.string() }),
  currency: z.string().regex(/^[a-z]{3}$/, 'lowercase ISO code, e.g. usd'),
  status: z.string().optional(),
  subscription: z.string().min(1).optional(),
  minorUnitDigits: z.number().int().min(0).max(6).optional(),
  lines: z.array(z.strictObject({
    id: z.string().min(1),
    kind: z.enum(['usage', 'base_fee', 'minimum', 'credit', 'discount', 'tax', 'other']),
    description: z.string().optional(),
    quantity: z.union([z.string(), z.number()]).transform(String).optional(),
    amountMinor: z.number().int(),
    period: z.strictObject({ start: z.string(), end: z.string() }).optional(),
    priceRef: z.string().optional(),
    dimension: z.string().optional(),
    amountUnit: z.string().optional(),
    origin: z.enum(['subscription', 'one_off']).optional(),
    unmatchedUsage: z.enum(['same_meter', 'other_meter', 'unknown']).optional(),
    discountOn: z.enum(['usage', 'other', 'unknown']).optional(),
    minimumOn: z.literal('usage').optional(),
    subscription: z.string().min(1).optional(),
  })),
  totalMinor: z.number().int(),
  creditNotesMinor: z.number().int().nonnegative().optional(),
  creditNotesUnread: z.boolean().optional(),
  creditUnknown: z.string().min(1).optional(),
  source: z.string().optional(),
});

/**
 * Reads normalized invoices: a JSON array, or JSON Lines with one invoice per line. Amounts are integers in
 * minor units (cents), so no amount ever passes through a float.
 */
export function parseInvoices(text: string, source: string): NormalizedInvoice[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  let raw: unknown[];
  try {
    raw = trimmed.startsWith('[') ? (JSON.parse(trimmed) as unknown[]) : trimmed.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as unknown);
  } catch (err) {
    throw new ConfigError(`${source}: not valid JSON (${(err as Error).message})`);
  }
  return raw.map((r, i) => {
    const parsed = invoiceSchema.safeParse(r);
    if (!parsed.success) throw new ConfigError(`${source}: invoice ${i + 1}: ${z.prettifyError(parsed.error)}`);
    for (const t of [parsed.data.period.start, parsed.data.period.end, ...parsed.data.lines.flatMap((l) => (l.period ? [l.period.start, l.period.end] : []))]) {
      if (parseTimestamp(t) === null) throw new ConfigError(`${source}: invoice ${parsed.data.id}: period time "${t}" is not ISO-8601 with a timezone`);
    }
    const { source: s, ...inv } = parsed.data;
    return { ...inv, source: s ?? source } as NormalizedInvoice;
  });
}

export function formatAssuranceMarkdown(r: AssuranceReport, opts: { maxRows?: number } = {}): string {
  const cur = r.currency.toUpperCase();
  const m = (minor: number) => `${new D(minor).div(new D(10).pow(r.minorUnitDigits)).toFixed(r.minorUnitDigits)} ${cur}`;
  const cell = (t: string) => t.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const s = r.summary;
  const fresh = new Set(r.newSincePrevious);
  const open = r.discrepancies.filter(stillOpen);
  // The amounts are of what is still to decide, as the count under them is.
  const t = findingTotals(open);
  const out: string[] = [];
  out.push(`## Revenue assurance: ${r.period.start.slice(0, 10)} to ${r.period.end.slice(0, 10)}`);
  out.push('');
  if (open.length === 0) {
    out.push(`No open discrepancies across ${s.customers} ${s.customers === 1 ? 'customer' : 'customers'} (${s.ledgerUnits} units in the ledger).`);
  } else {
    out.push('| | Over-billed | Not billed |');
    out.push('|---|---:|---:|');
    out.push(`| **Confirmed** | **${m(t.confirmedOverBilledMinor)}** | **${m(t.confirmedUnderBilledMinor)}** |`);
    out.push(`| Potential | ${m(t.potentialOverBilledMinor)} | ${m(t.potentialUnderBilledMinor)} |`);
    out.push('');
    out.push(`${open.length} open of ${s.discrepancies} ${s.discrepancies === 1 ? 'discrepancy' : 'discrepancies'} across ${s.customers} ${s.customers === 1 ? 'customer' : 'customers'}${r.newSincePrevious.length ? `; **${r.newSincePrevious.length} new since the last run**` : ''}.${t.investigateMinor ? ` Unexplained differences worth ${m(t.investigateMinor)} need investigating (not counted above).` : ''}`);
    out.push('');
    if (r.exposure) out.push(...exposureLines(r.exposure, m, true));
    if (r.close) out.push(...formatCloseMarkdown(r, m), '');
    const reopenedMd = open.filter((d) => d.reopened);
    if (reopenedMd.length) {
      out.push(`**${reopenedMd.length} marked fixed, but the bill is still wrong:**`, '');
      for (const d of reopenedMd) out.push(`- ${cell(d.customerName ? `${d.customerName} (${d.customer})` : d.customer)}${d.impact.amountMinor ? ` (${amountAndWay(d, m)})` : ''}: ${cell(d.reopened!.reason)} \`${d.id}\``);
      out.push('');
    }
    const groups = openGroups(r, open);
    if (groups.length > 0) {
      out.push('**Causes**', '');
      out.push('| Cause | Findings | Confirmed | Potential |');
      out.push('|---|---:|---:|---:|');
      const both = (under: number, over: number) => [under ? `${m(under)} not billed` : '', over ? `${m(over)} over-billed` : ''].filter(Boolean).join(', ');
      for (const g of groups) {
        const x = groupMoney(r.discrepancies, g.id);
        out.push(`| ${cell(g.title)}<br><sub>${cell(g.advice)}</sub> | ${g.findings} | ${both(x.confirmedUnder, x.confirmedOver)} | ${both(x.potentialUnder, x.potentialOver)} |`);
      }
      out.push('', '**Findings**', '');
    }
    out.push('| Severity | Confidence | What | Customer | Impact | Finding | Next step | ID |');
    out.push('|---|---|---|---|---:|---|---|---|');
    const rows = [...open].sort((a, b) => Math.abs(b.impact.amountMinor ?? 0) - Math.abs(a.impact.amountMinor ?? 0));
    for (const d of rows.slice(0, opts.maxRows ?? 50)) {
      // The direction in words, as everywhere else in the report: a sign is easy to read the wrong way round.
      const impact = d.impact.amountMinor === null ? 'n/a' : d.impact.amountMinor === 0 ? '0' : `${m(Math.abs(d.impact.amountMinor))} ${d.impact.amountMinor > 0 ? 'not billed' : 'over-billed'}`;
      const next = d.recovery ? `${({ resend: 'Send again', cancel: 'Cancel duplicate', invoice_item: 'Bill by hand', credit: 'Credit', fix_setup: 'Fix setup', investigate: 'Investigate', none: '—' } as Record<string, string>)[d.recovery.action] ?? d.recovery.action}${d.recovery.deadline ? ` by ${d.recovery.deadline.slice(0, 10)}` : ''}` : '';
      const link = d.evidence.find((e) => isStripeDashboardUrl(e.url))?.url;
      out.push(`| ${d.severity} | ${d.confidence} | ${categoryLabel(d.category)} | ${cell(d.customerName ? `${d.customerName} (${d.customer})` : d.customer)}${d.dimension ? ` (${cell(`${d.dimension.key}=${d.dimension.value}`)})` : ''} | ${impact} | ${d.reopened ? '🔁 ' : fresh.has(d.id) ? '🆕 ' : ''}${cell(d.title)} | ${next}${link ? `${next ? ' · ' : ''}[invoice](${link})` : ''} | \`${d.id}\` |`);
    }
    if (rows.length > (opts.maxRows ?? 50)) out.push('', `…and ${rows.length - (opts.maxRows ?? 50)} more in the JSON report.`);
  }
  if (r.noLongerDetected.length) out.push('', `No longer detected: ${r.noLongerDetected.map((id) => `\`${id}\``).join(', ')}`);
  if (r.warnings.length) out.push('', '<details><summary>Warnings</summary>', '', ...r.warnings.map((w) => `- ${cell(w)}`), '', '</details>');
  if (r.coverage) out.push('', ...formatCoverage(r.coverage, true));
  out.push('', '<details><summary>Not checked</summary>', '', ...r.notChecked.map((n) => `- ${cell(n)}`), '', '</details>');
  if (r.audit) out.push('', formatAuditMarkdown(r.audit));
  out.push('', `<sub>${DIAGNOSTIC_NOTICE}</sub>`);
  return `${out.join('\n')}\n`;
}
