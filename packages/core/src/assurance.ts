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
 *   confirmed    provable from the inputs alone: an event that was never sent, an ID sent with another
 *                quantity or customer, a provider total or an invoice that differs.
 *   potential    depends on Kirbege's model of the provider's rules or on a heuristic match, and the
 *                provider's own totals do not (yet) confirm it.
 *   investigate  a difference nothing explains. Priced so its size is visible, never counted as exposure.
 */
import { DIAGNOSTIC_NOTICE } from './notice.js';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { PricingModel } from '@kirbege/pricing-engine';
import { ConfigError, resolveMeter, type TestFile } from './config.js';
import { parseTimestamp, processEvents, type EventStatus, type MeterConfig, type UsageEvent } from './meter.js';
import { recordingProvider, type RecordedEvent } from './recorded.js';
import type { LedgerRow } from './reconcile.js';
import { formatAuditMarkdown } from './audit.js';
import { causeInfo, isEventLevelCause } from './causes.js';
import { categoryLabel, type Recovery, type RecoveryRules } from './recovery.js';
import { isStripeDashboardUrl, providerName } from './labels.js';
import { closedInvoiceNote } from './native-fixes.js';
import { createContext, D, pushTo, type Draft } from './engine/context.js';
import { readLedger } from './engine/ledger.js';
import { matchEvents } from './engine/events.js';
import { checkInvoices, checkInvoiceTerms, collectInvoices } from './engine/invoices.js';
import { compareTotals } from './engine/totals.js';
import { priceFindings } from './engine/pricing.js';
import { formatClose, formatCloseMarkdown, type CloseWindow } from './close.js';
import type { Exposure, Outcomes, RecoveryPath } from './exposure.js';
import { formatCoverage, type Coverage } from './coverage.js';
import { addMinor } from './minor.js';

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
}

export interface NormalizedInvoiceLine {
  id: string;
  /** `minimum`: a true-up to the plan's minimum charge (Lago commitment fee, Orb minimum). */
  kind: 'usage' | 'base_fee' | 'minimum' | 'credit' | 'discount' | 'tax' | 'other';
  description?: string;
  /** Usage lines: the quantity invoiced. */
  quantity?: string;
  /** Signed, in minor units of the invoice currency. */
  amountMinor: number;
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
   * Credited back on credit notes after the invoice was issued (Stripe: pre- and post-payment credit notes), in
   * minor units. Not one of the lines: a credit note does not change the invoice's total.
   */
  creditNotesMinor?: number;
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
  | 'unexpected_charge';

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
  /** What the invoices charged for this period: the sum of their lines that fall in it. */
  invoicedTotalMinor: number | null;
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
  /** IDs marked resolved (usage corrected) that this run reopened: the provider still bills the old amount. */
  reopened?: string[];
  warnings: string[];
  /** What this run did not check, so a clean report is not read as more than it is. */
  notChecked: string[];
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

export interface AssuranceInput {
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
  creditBalances?: Record<string, { balance: string; expiresAt?: string }>;
  creditBalancesSource?: string;
  /**
   * Customers whose price the plan may not describe, and why (a Metronome contract override Kirbege cannot
   * model, say). Their amounts priced with the plan are not proven: findings that compare prices are only to
   * investigate, and other findings keep their confidence but carry no amount.
   */
  priceUnknown?: Record<string, string>;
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
  /** Layer 2. */
  submitted?: SubmittedEvent[];
  submittedSource?: string;
  /**
   * Layer 3, reported by the provider: units per customer for the period. A customer with ledger usage and no entry
   * here is unknown, not zero: their difference is reported to investigate, never as confirmed loss.
   */
  providerTotals?: Record<string, string>;
  /** Customers whose provider usage could not be read (no such customer, no subscription, periods that do not line
   *  up), with the reason. Their totals are not compared; each gets a finding to investigate. */
  providerUnread?: Record<string, string>;
  providerSource?: string;
  /** Layer 4. */
  invoices?: NormalizedInvoice[];
  invoicesSource?: string;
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
  return groups.sort((a, b) => Math.abs(b.confirmedMinor) - Math.abs(a.confirmedMinor) || Math.abs(b.potentialMinor) - Math.abs(a.potentialMinor) || b.findings - a.findings || a.id.localeCompare(b.id));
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
  const outcomes = recorded.map((e) => {
    if (!e.refused) return modelled[next++]!;
    const code = e.refused.status !== undefined ? `HTTP ${e.refused.status}` : e.refused.outcome === 'failed' ? 'a failed request' : 'refused';
    return {
      status: 'rejected' as const,
      reason: e.refused.status !== undefined ? `http:${e.refused.status}` : `send:${e.refused.outcome}`,
      message: `sent, and the provider ${e.refused.outcome === 'failed' ? 'failed it' : 'refused it'} (${code}), as your send log records`,
    };
  });
  return outcomes.map((o, i) => ({
    id: recorded[i]!.idempotencyKey ?? recorded[i]!.id,
    customer: recorded[i]!.customer,
    quantity: recorded[i]!.quantity,
    timestamp: recorded[i]!.timestamp,
    status: o.status,
    ...(o.reason !== undefined ? { reason: o.reason } : {}),
    message: o.message,
    ref: `${source} #${i + 1}`,
    receivedAt: recorded[i]!.receivedAt ?? recorded[i]!.timestamp,
    ...(recorded[i]!.receivedAt === undefined ? { arrivalAssumed: true } : {}),
    ...(recorded[i]!.timeAssumed ? { timeAssumed: true } : {}),
    ...(recorded[i]!.refused ? { reportedBy: `${source} (${recorded[i]!.refused!.ref.replace(/^.*:/, 'line ')})`, refusedOnSend: true } : {}),
    ...(key ? { dimension: byEventName ? recorded[i]!.eventName : (recorded[i]!.metadata?.[key] ?? '') } : {}),
  }));
}

// ---------------------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------------------

/** The summary's counts and amounts for a list of findings: by confidence, by category, and the money on each side. */
export function tallyDiscrepancies(discrepancies: Discrepancy[]) {
  const byConfidence: Record<Confidence, number> = { confirmed: 0, potential: 0, investigate: 0 };
  const byCategory: AssuranceSummary['byCategory'] = {};
  const sums = { cu: 0, co: 0, pu: 0, po: 0, inv: 0 };
  for (const d of discrepancies) {
    byConfidence[d.confidence]++;
    byCategory[d.category] = (byCategory[d.category] ?? 0) + 1;
    const a = d.impact.amountMinor ?? 0;
    if (d.confidence === 'confirmed') { if (a > 0) sums.cu = addMinor(sums.cu, a); else sums.co = addMinor(sums.co, -a); }
    else if (d.confidence === 'potential') { if (a > 0) sums.pu = addMinor(sums.pu, a); else sums.po = addMinor(sums.po, -a); }
    else sums.inv = addMinor(sums.inv, Math.abs(a));
  }
  return { byConfidence, byCategory, sums };
}

/**
 * The whole-invoice checks on their own (agreed discounts, prepaid credit, credit notes, postpaid commitments), for a
 * run split by value: each value's part holds only its own usage lines, so these are made once, here, over the
 * invoices as issued. `input.plan` only gives the currency. Findings carry no value: they are about the invoice.
 */
export function reconcileInvoiceTerms(input: AssuranceInput): { discrepancies: Discrepancy[]; notChecked: string[] } {
  const ctx = createContext(input);
  const layer = collectInvoices(ctx, null);
  const customers = [...layer.invoicesFor.keys()].sort();
  const before = ctx.notChecked.length;
  checkInvoiceTerms(ctx, customers, layer.invoicesFor);
  const { discrepancies } = priceFindings(ctx, customers, new Map(), null, new Map(), layer.invoiceClosed);
  return { discrepancies, notChecked: ctx.notChecked.slice(before) };
}

export function reconcileRevenue(input: AssuranceInput): AssuranceReport {
  const ctx = createContext(input);
  const { period, digits, currency, warnings, notChecked, fmt, planFor, price } = ctx;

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
  const { ledgerRows, unmappedRows, ledger, undated, repeated } = readLedger(ctx);

  // ---- Layer 2: event-level matching ----
  const { explained, modelTotals, modelDropped, lateNotInvoiced, afterLog, absentFromLog, eventLevel, resets, grown } = matchEvents(ctx, ledgerRows);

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
      if (!u.isPositive()) continue;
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

  // ---- Layer 4: invoices ----
  const invoiceLayer = collectInvoices(ctx, billedSource);
  const { invoicesFor, invoiceClosed, invoicedUsage, invoicedUsageExact } = invoiceLayer;
  if (!billedSource && input.invoices) {
    billedSource = 'invoice';
    billed = invoicedUsage;
  }

  // ---- Totals: ledger against what was billed ----
  const customers = compareTotals(ctx, { ledger, unmappedRows, billedSource, billed, invoicesFor, modelDropped, explained, eventLevel, resets, grown, afterLog, absentFromLog, invoicedUsage, invoicedUsageExact, undated, repeated, unread, lateUnits });

  // ---- Invoice checks ----
  const invoiceTotals = input.invoices ? checkInvoices(ctx, customers, ledger, billedSource, billed, invoiceLayer, lateNotInvoiced, unread) : new Map<string, number>();
  if (!input.invoices) notChecked.push('Invoices: none were given.');
  const unknown = Object.entries(input.priceUnknown ?? {});
  if (unknown.length) notChecked.push(`Prices for ${unknown.length} customer${unknown.length === 1 ? '' : 's'}, which the plan may not describe (${unknown.map(([c, why]) => `${c}: ${why}`).join('; ')}): their price comparisons are only to investigate and amounts priced with the plan are left out.`);

  // ---- Usage that went quiet ----
  // No usage at all while customers are still invoiced: an export or pipeline that stopped, not a quiet month.
  const totalLedger = [...ledger.values()].reduce((s, v) => s.plus(v), new D(0));
  if (totalLedger.isZero() && input.invoices && invoiceLayer.invoicesFor.size > 0) {
    warnings.push(`No billable usage is recorded for the period, yet ${invoiceLayer.invoicesFor.size} customer${invoiceLayer.invoicesFor.size === 1 ? ' is' : 's are'} invoiced: check that the usage export (and whatever sends usage to the provider) still works before trusting this report.`);
  }
  if (input.previousUsage) {
    const prev = input.previousUsage;
    for (const c of customers) {
      const before = new D(prev.usage[c] ?? 0);
      const now = ledger.get(c) ?? new D(0);
      if (!before.isPositive() || !now.isZero() || !invoiceLayer.invoicesFor.has(c)) continue;
      ctx.drafts.push({
        category: 'missing_usage', confidence: 'investigate', customer: c, key: 'stopped',
        cause: 'usage_stopped',
        title: `${c} has no usage recorded for this period, but had ${fmt(before)} in the previous report (${prev.period.start.slice(0, 10)} to ${prev.period.end.slice(0, 10)}) and is still invoiced`,
        expected: fmt(before), actual: '0', measure: 'units', amountMinor: null,
        method: 'Not priced: no usage is recorded, so there is nothing to price. Check whether the customer stopped using the product, or their usage stopped being recorded or sent.',
        evidence: [
          { kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: no billable usage in the period` },
          { kind: 'model', ref: prev.source, detail: `${c}: ${fmt(before)} units in ${prev.period.start.slice(0, 10)} to ${prev.period.end.slice(0, 10)}` },
          ...(invoiceLayer.invoicesFor.get(c) ?? []).slice(0, 3).map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `invoiced for the period: the subscription is still active` })),
        ],
      });
    }
  }

  // ---- Price each finding, with how to recover it ----
  const { discrepancies, names, providerWord } = priceFindings(ctx, customers, ledger, billedSource, billed, invoiceClosed);

  // ---- Summary ----
  const { byConfidence, byCategory, sums } = tallyDiscrepancies(discrepancies);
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
      discrepancies: discrepancies.length,
      byConfidence,
      byCategory,
      confirmedUnderBilledMinor: sums.cu,
      confirmedOverBilledMinor: sums.co,
      potentialUnderBilledMinor: sums.pu,
      potentialOverBilledMinor: sums.po,
      investigateMinor: sums.inv,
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
      expectedChargeMinor: price(c, ledger.get(c) ?? new D(0)),
      invoicedTotalMinor: invoiceTotals.get(c) ?? null,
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
 * discrepancy stays that way, and open findings that are gone are listed as no longer detected.
 */
export function applyPreviousReport(report: AssuranceReport, previous: AssuranceReport): AssuranceReport {
  const prev = new Map(previous.discrepancies.map((d) => [d.id, d]));
  const warnings = [...report.warnings];
  const reopened: string[] = [];
  const discrepancies = report.discrepancies.map((d) => {
    const p = prev.get(d.id);
    if (!p) return d;
    const carried: Discrepancy = { ...d, status: p.status, detectedAt: p.detectedAt, ...(p.note !== undefined ? { note: p.note } : {}), ...(p.resolution ? { resolution: p.resolution } : {}) };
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
  const now = new Set(report.discrepancies.map((d) => d.id));
  const gone = previous.discrepancies.filter((d) => !now.has(d.id) && (d.status === 'open' || d.status === 'investigating')).map((d) => d.id);
  const fresh = report.discrepancies.filter((d) => !prev.has(d.id)).map((d) => d.id);
  return { ...report, discrepancies, noLongerDetected: gone, newSincePrevious: fresh, warnings, ...(reopened.length ? { reopened } : {}) };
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

const PATH_LABEL: Record<RecoveryPath, string> = {
  before_close: 'Before the invoice closes, the normal way',
  investigate: 'Confirm first (potential)',
  manual: 'By hand: invoice items, one-off charges',
  credit: 'Credits to issue',
  other: 'Setup fixes, no money',
};

/** Settled findings by outcome, or nothing when none are settled. */
export function outcomeLine(o: Outcomes, m: (minor: number) => string): string | null {
  const n = (k: number) => `${k} ${k === 1 ? 'finding' : 'findings'}`;
  const parts = [
    o.prevented.count ? `${m(o.prevented.minor)} prevented before the invoice (${n(o.prevented.count)})` : '',
    o.billedAfter.count ? `${m(o.billedAfter.minor)} billed after the invoice (${n(o.billedAfter.count)})` : '',
    o.credited.count ? `${m(o.credited.minor)} credited back (${n(o.credited.count)})` : '',
    o.writtenOff.count ? `${m(o.writtenOff.minor)} written off (${n(o.writtenOff.count)})` : '',
    o.falsePositive ? `${o.falsePositive} not an issue` : '',
    o.ignored ? `${o.ignored} ignored` : '',
  ].filter(Boolean);
  return parts.length ? `Settled: ${parts.join('; ')}.` : null;
}

/** Revenue at risk, then each recovery path with its money: the same numbers the hub shows. */
function exposureLines(e: Exposure, m: (minor: number) => string, md: boolean): string[] {
  const has = (['before_close', 'investigate', 'manual', 'credit'] as const).filter((p) => e.paths[p].count > 0);
  const settled = e.outcomes ? outcomeLine(e.outcomes, m) : null;
  if (has.length === 0) return settled ? [settled, ...(md ? [''] : [])] : [];
  const money = (x: { underMinor: number; overMinor: number }) => [x.underMinor ? `${m(x.underMinor)} not billed` : '', x.overMinor ? `${m(x.overMinor)} over-billed` : ''].filter(Boolean).join(', ') || 'no money';
  const n = (k: number) => `${k} ${k === 1 ? 'finding' : 'findings'}`;
  const day = (iso: string) => iso.slice(0, 16).replace('T', ' ') + ' UTC';
  const risk = `Revenue at risk: ${m(e.revenueAtRisk.confirmedMinor)} confirmed not billed${e.revenueAtRisk.potentialMinor ? `, and ${m(e.revenueAtRisk.potentialMinor)} potential (not yet confirmed, not added in)` : ''}.`;
  if (md) {
    return [`**${risk}**`, '', '| How to recover | Money | Findings | By |', '|---|---|---:|---|',
      ...has.map((p) => `| ${PATH_LABEL[p]} | ${money(e.paths[p])} | ${e.paths[p].count} | ${e.paths[p].nextDeadline ? day(e.paths[p].nextDeadline!) : ''} |`), '', ...(settled ? [settled, ''] : [])];
  }
  const w = Math.max(...has.map((p) => PATH_LABEL[p].length));
  return [risk, 'How to recover it:', ...has.map((p) => `  ${PATH_LABEL[p].padEnd(w)}  ${money(e.paths[p])} · ${n(e.paths[p].count)}${e.paths[p].nextDeadline ? ` · first deadline ${day(e.paths[p].nextDeadline!)}` : ''}`), ...(settled ? [settled] : [])];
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
  out.push(`Revenue assurance · ${r.period.start.slice(0, 10)} to ${r.period.end.slice(0, 10)} · plan ${r.plan}`);
  if (r.compared?.length) out.push(`Compared: ${r.compared.join('; ')}.`);
  if (r.notChecked.length) out.push('Not compared:', ...r.notChecked.map((n) => `  - ${n}`));
  if (r.coverage) out.push(...formatCoverage(r.coverage));
  out.push('');
  out.push(`${s.customers} ${s.customers === 1 ? 'customer' : 'customers'} · ${s.ledgerRecords} ${s.ledgerRecords === 1 ? 'record' : 'records'} · ${s.ledgerUnits} ${unit} recorded${s.billedUnits === null ? '' : ` · ${s.billedUnits} billed`}`);
  const open = r.discrepancies.filter((d) => d.status === 'open' || d.status === 'investigating');
  if (s.discrepancies === 0) {
    out.push('No discrepancies found.');
  } else {
    out.push(`${s.discrepancies} ${s.discrepancies === 1 ? 'discrepancy' : 'discrepancies'}: ${s.byConfidence.confirmed} confirmed, ${s.byConfidence.potential} potential, ${s.byConfidence.investigate} to investigate.`);
    if (s.confirmedUnderBilledMinor) out.push(`  Confirmed, not billed     ${m(s.confirmedUnderBilledMinor)}`);
    if (s.confirmedOverBilledMinor) out.push(`  Confirmed, over-billed    ${m(s.confirmedOverBilledMinor)}`);
    if (s.potentialUnderBilledMinor) out.push(`  Potential, not billed     ${m(s.potentialUnderBilledMinor)} (not yet confirmed by the provider)`);
    if (s.potentialOverBilledMinor) out.push(`  Potential, over-billed    ${m(s.potentialOverBilledMinor)} (not yet confirmed by the provider)`);
    if (s.investigateMinor) out.push(`  To investigate            ${m(s.investigateMinor)} (not counted above)`);
  }
  // A fix that did not take comes before everything else: someone believes this money is already recovered.
  const reopened = r.discrepancies.filter((d) => d.reopened);
  if (reopened.length) {
    out.push('', `Marked fixed, but still not billed (${reopened.length}):`);
    for (const d of reopened) out.push(`  ${who(d)}${d.impact.amountMinor !== null ? ` · ${m(Math.abs(d.impact.amountMinor))}` : ''} · ${d.reopened!.reason} ${d.id}`);
  }
  if (r.exposure) { const lines = exposureLines(r.exposure, m, false); if (lines.length) out.push('', ...lines); }
  // The invoice's close, and what can still be fixed the normal way before it.
  if (r.close) out.push('', ...formatClose(r, m));
  // Deadlines first: what can still be recovered the cheap way, soonest first.
  const due = r.close ? [] : open.filter((d) => d.recovery?.deadline).sort((a, b) => a.recovery.deadline!.localeCompare(b.recovery.deadline!));
  if (due.length) {
    out.push('', 'Act before:');
    for (const d of due.slice(0, 5)) {
      const amount = d.impact.amountMinor ? ` (${d.impact.amountMinor > 0 ? '' : '−'}${m(Math.abs(d.impact.amountMinor))})` : '';
      out.push(`  ${day(d.recovery.deadline!)} · ${who(d)} · ${d.recovery.action === 'cancel' ? 'cancel the duplicate' : 'send the usage'}${amount}`);
    }
    if (due.length > 5) out.push(`  …and ${due.length - 5} more`);
  }
  const signed = (minor: number) => `${minor > 0 ? '+' : minor < 0 ? '−' : ''}${m(Math.abs(minor))}`;
  const groups = (r.groups ?? []).filter((g) => open.some((d) => d.group === g.id));
  if (groups.length > 0) {
    out.push('', 'Causes, largest first:');
    groups.forEach((g, i) => {
      const money = [g.confirmedMinor ? `confirmed ${signed(g.confirmedMinor)}` : '', g.potentialMinor ? `potential ${signed(g.potentialMinor)}` : '', g.investigateMinor ? `to investigate ${m(g.investigateMinor)}` : '']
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
  lines: z.array(z.strictObject({
    id: z.string().min(1),
    kind: z.enum(['usage', 'base_fee', 'minimum', 'credit', 'discount', 'tax', 'other']),
    description: z.string().optional(),
    quantity: z.union([z.string(), z.number()]).transform(String).optional(),
    amountMinor: z.number().int(),
    period: z.strictObject({ start: z.string(), end: z.string() }).optional(),
    priceRef: z.string().optional(),
    dimension: z.string().optional(),
  })),
  totalMinor: z.number().int(),
  creditNotesMinor: z.number().int().nonnegative().optional(),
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
  const open = r.discrepancies.filter((d) => d.status === 'open' || d.status === 'investigating');
  const out: string[] = [];
  out.push(`## Revenue assurance: ${r.period.start.slice(0, 10)} to ${r.period.end.slice(0, 10)}`);
  out.push('');
  if (open.length === 0) {
    out.push(`No open discrepancies across ${s.customers} ${s.customers === 1 ? 'customer' : 'customers'} (${s.ledgerUnits} units in the ledger).`);
  } else {
    out.push('| | Under-billed | Over-billed |');
    out.push('|---|---:|---:|');
    out.push(`| **Confirmed** | **${m(s.confirmedUnderBilledMinor)}** | **${m(s.confirmedOverBilledMinor)}** |`);
    out.push(`| Potential | ${m(s.potentialUnderBilledMinor)} | ${m(s.potentialOverBilledMinor)} |`);
    out.push('');
    out.push(`${open.length} open of ${s.discrepancies} ${s.discrepancies === 1 ? 'discrepancy' : 'discrepancies'} across ${s.customers} ${s.customers === 1 ? 'customer' : 'customers'}${r.newSincePrevious.length ? `; **${r.newSincePrevious.length} new since the last run**` : ''}.${s.investigateMinor ? ` Unexplained differences worth ${m(s.investigateMinor)} need investigating (not counted above).` : ''}`);
    out.push('');
    if (r.exposure) out.push(...exposureLines(r.exposure, m, true));
    if (r.close) out.push(...formatCloseMarkdown(r, m), '');
    const reopenedMd = open.filter((d) => d.reopened);
    if (reopenedMd.length) {
      out.push(`**${reopenedMd.length} marked fixed ${reopenedMd.length === 1 ? 'is' : 'are'} still not billed:**`, '');
      for (const d of reopenedMd) out.push(`- ${cell(d.customerName ? `${d.customerName} (${d.customer})` : d.customer)}: ${cell(d.reopened!.reason)} \`${d.id}\``);
      out.push('');
    }
    const groups = (r.groups ?? []).filter((g) => open.some((d) => d.group === g.id));
    if (groups.length > 0) {
      out.push('**Causes**', '');
      out.push('| Cause | Findings | Confirmed | Potential |');
      out.push('|---|---:|---:|---:|');
      const sm = (minor: number) => (minor === 0 ? '' : `${minor > 0 ? '+' : '−'}${m(Math.abs(minor))}`);
      for (const g of groups) out.push(`| ${cell(g.title)}<br><sub>${cell(g.advice)}</sub> | ${g.findings} | ${sm(g.confirmedMinor)} | ${sm(g.potentialMinor)} |`);
      out.push('', '**Findings**', '');
    }
    out.push('| Severity | Confidence | What | Customer | Impact | Finding | Next step | ID |');
    out.push('|---|---|---|---|---:|---|---|---|');
    const rows = [...open].sort((a, b) => Math.abs(b.impact.amountMinor ?? 0) - Math.abs(a.impact.amountMinor ?? 0));
    for (const d of rows.slice(0, opts.maxRows ?? 50)) {
      const impact = d.impact.amountMinor === null ? 'n/a' : d.impact.amountMinor === 0 ? '0' : `${d.impact.amountMinor > 0 ? '+' : '−'}${m(Math.abs(d.impact.amountMinor))}`;
      const next = d.recovery ? `${({ resend: 'Send again', cancel: 'Cancel duplicate', invoice_item: 'Bill by hand', credit: 'Credit', fix_setup: 'Fix setup', investigate: 'Investigate', none: '—' } as Record<string, string>)[d.recovery.action] ?? d.recovery.action}${d.recovery.deadline ? ` by ${d.recovery.deadline.slice(0, 10)}` : ''}` : '';
      const link = d.evidence.find((e) => isStripeDashboardUrl(e.url))?.url;
      out.push(`| ${d.severity} | ${d.confidence} | ${categoryLabel(d.category)} | ${cell(d.customerName ? `${d.customerName} (${d.customer})` : d.customer)}${d.dimension ? ` (${cell(`${d.dimension.key}=${d.dimension.value}`)})` : ''} | ${impact} | ${d.reopened ? '🔁 ' : fresh.has(d.id) ? '🆕 ' : ''}${cell(d.title)} | ${next}${link ? `${next ? ' · ' : ''}[invoice](${link})` : ''} | \`${d.id}\` |`);
    }
    if (rows.length > (opts.maxRows ?? 50)) out.push('', `…and ${rows.length - (opts.maxRows ?? 50)} more in the JSON report.`);
    out.push('', '+ is revenue not billed; − is billed in excess.');
  }
  if (r.noLongerDetected.length) out.push('', `No longer detected: ${r.noLongerDetected.map((id) => `\`${id}\``).join(', ')}`);
  if (r.warnings.length) out.push('', '<details><summary>Warnings</summary>', '', ...r.warnings.map((w) => `- ${cell(w)}`), '', '</details>');
  if (r.coverage) out.push('', ...formatCoverage(r.coverage, true));
  out.push('', '<details><summary>Not checked</summary>', '', ...r.notChecked.map((n) => `- ${cell(n)}`), '', '</details>');
  if (r.audit) out.push('', formatAuditMarkdown(r.audit));
  out.push('', `<sub>${DIAGNOSTIC_NOTICE}</sub>`);
  return `${out.join('\n')}\n`;
}
