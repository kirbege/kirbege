/**
 * Dimensional pricing: one meter priced differently per value of a field (per model, per image type, per
 * region). Each value is reconciled on its own with its own plan, provider totals and invoice lines, and the
 * results are merged into one report. Findings carry the value, and it is part of their IDs.
 *
 * Each value's plan is applied independently: allowances, tiers and minimums do not carry across values, and
 * base fees are not compared per value (put a base fee on one plan only, or leave it out).
 */
import { Decimal } from 'decimal.js';
import { defaultMinorUnitDigits, type PricingModel } from '@kirbege/pricing-engine';
import { ConfigError } from './config.js';
import { addMinor } from './minor.js';
import {
  buildGroups, reconcileInvoiceTerms, reconcileRevenue, tallyDiscrepancies,
  type AppUsageRecord, type AssuranceInput, type AssuranceReport, type Discrepancy, type NormalizedInvoice, type SubmittedEvent,
} from './assurance.js';

export interface DimensionAssuranceInput extends Omit<AssuranceInput, 'plan' | 'customerPlans' | 'usage' | 'submitted' | 'providerTotals' | 'invoices' | 'scope'> {
  dimension: { key: string; plans: Record<string, { name: string; model: PricingModel }> };
  usage: AppUsageRecord[];
  /** With `dimension` set on each event (submittedFromRecording with dimensionKey). */
  submitted?: SubmittedEvent[];
  /** What the provider counted: per value, per customer. */
  providerTotals?: Record<string, Record<string, string>>;
  /** Usage lines carry `dimension`; other lines are not compared per value. */
  invoices?: NormalizedInvoice[];
}

const NONE = '(none)';

/** The digits each value's run counts in (engine/context.ts): the plan's own, or its currency's default. */
const digitsOf = (m: PricingModel) => m.minorUnitDigits ?? defaultMinorUnitDigits(m.currency);

export function ledgerDimension(r: AppUsageRecord, key: string): string {
  return r.fields?.[key]?.trim() || NONE;
}

export function reconcileRevenueByDimension(input: DimensionAssuranceInput): AssuranceReport {
  const { key, plans } = input.dimension;
  if (input.usage.length > 0 && input.usage.every((r) => r.fields?.[key] === undefined)) {
    throw new ConfigError(`The ledger has no "${key}" column, so usage cannot be split by ${key}`);
  }
  const values = new Set<string>();
  for (const r of input.usage) if (r.billable !== false) values.add(ledgerDimension(r, key));
  for (const e of input.submitted ?? []) values.add(e.dimension?.trim() || NONE);
  for (const v of Object.keys(input.providerTotals ?? {})) values.add(v);
  for (const inv of input.invoices ?? []) for (const l of inv.lines) if (l.kind === 'usage' && l.dimension) values.add(l.dimension);

  const unmapped = [...values].filter((v) => !plans[v]);
  if (unmapped.length > 0) {
    throw new ConfigError(`No plan for ${key} ${unmapped.map((v) => `"${v}"`).join(', ')}: add ${unmapped.length === 1 ? 'it' : 'them'} to dimension.plans so the usage is priced with the right plan`);
  }
  const currencies = new Set(Object.values(plans).map((p) => `${p.model.currency}/${digitsOf(p.model)}`));
  if (currencies.size > 1) throw new ConfigError('Every plan in dimension.plans must use the same currency');

  const unlabeled = (input.invoices ?? []).flatMap((i) => i.lines.filter((l) => l.kind === 'usage' && !l.dimension).map((l) => `${i.id}/${l.id}`));
  const reports = [...values].sort().map((value, i) => {
    const plan = plans[value]!;
    const { dimension: _d, usage: _u, submitted: _s, providerTotals: _p, invoices: _i, ledgerDuplicates: _l, ...common } = input;
    const part: AssuranceInput = {
      ...common,
      // Repeats counted by a compact read are per customer, not per value: reported once, with the first value.
      ...(i === 0 && input.ledgerDuplicates ? { ledgerDuplicates: input.ledgerDuplicates } : {}),
      plan,
      scope: { key, value },
      usage: input.usage.filter((r) => ledgerDimension(r, key) === value),
      ...(input.submitted ? { submitted: input.submitted.filter((e) => (e.dimension?.trim() || NONE) === value) } : {}),
      // Grouped totals list only the values a customer used: a read customer missing from a value used none of it.
      // (Customers the provider could not be read for are in providerUnread and stay unknown.)
      ...(input.providerTotals ? { providerTotals: {
        ...Object.fromEntries(input.usage.filter((r) => ledgerDimension(r, key) === value && !input.providerUnread?.[r.customer]).map((r) => [r.customer, '0'])),
        ...(input.providerTotals[value] ?? {}),
      } } : {}),
      ...(input.invoices ? { invoices: input.invoices.map((inv) => ({ ...inv, lines: inv.lines.filter((l) => l.kind === 'usage' && l.dimension === value) })) } : {}),
    };
    return { value, report: reconcileRevenue(part) };
  });
  // The invoices as issued, once: discounts, credits, credit notes and commitments belong to no single value, and a
  // value's part (usage lines only) cannot check them. Without this, each part would repeat them or get them wrong.
  let terms: ReturnType<typeof reconcileInvoiceTerms> | undefined;
  if (input.invoices) {
    const { dimension: _d, usage: _u, submitted: _s, providerTotals: _p, invoices: _i, ledgerDuplicates: _l, ...common } = input;
    terms = reconcileInvoiceTerms({ ...common, plan: Object.values(plans)[0]!, usage: [], invoices: input.invoices });
  }
  return mergeReports(reports, input, unlabeled, terms);
}

function mergeReports(parts: { value: string; report: AssuranceReport }[], input: DimensionAssuranceInput, unlabeled: string[], terms?: { discrepancies: Discrepancy[]; notChecked: string[] }): AssuranceReport {
  const { key, plans } = input.dimension;
  const first = parts[0]?.report;
  const sum = (f: (r: AssuranceReport) => number) => parts.reduce((s, p) => addMinor(s, f(p.report)), 0);
  const dsum = (f: (r: AssuranceReport) => string | null) => parts.reduce((s, p) => s.plus(f(p.report) ?? '0'), new Decimal(0)).toString();
  const discrepancies = [...parts.flatMap((p) => p.report.discrepancies), ...(terms?.discrepancies ?? [])];
  const { byConfidence, byCategory, sums } = tallyDiscrepancies(discrepancies);
  const anyModel = Object.values(plans)[0]!.model;
  const notChecked = [...new Set([...parts.flatMap((p) => p.report.notChecked), ...(terms?.notChecked ?? [])].filter((n) => !n.startsWith('Plans per customer')))];
  notChecked.push(`Pricing by ${key}: each value's plan is applied on its own (allowances and tiers do not carry across values), and base fees are not compared per value.`);
  if (unlabeled.length) notChecked.push(`Invoice usage lines that name no ${key} (${unlabeled.slice(0, 5).join(', ')}${unlabeled.length > 5 ? ', ...' : ''}) are not compared.`);
  return {
    version: 1,
    generatedAt: input.detectedAt,
    period: { ...input.period },
    plan: `by ${key}: ${parts.map((p) => `${p.value} → ${plans[p.value]!.name}`).join(', ')}`,
    currency: anyModel.currency,
    minorUnitDigits: digitsOf(anyModel),
    sources: first?.sources ?? { usage: input.usageSource ?? 'ledger' },
    summary: {
      customers: new Set(parts.flatMap((p) => p.report.customers.map((c) => c.customer))).size,
      ledgerRecords: sum((r) => r.summary.ledgerRecords),
      ledgerUnits: dsum((r) => r.summary.ledgerUnits),
      billedUnits: parts.some((p) => p.report.summary.billedUnits !== null) ? dsum((r) => r.summary.billedUnits) : null,
      discrepancies: discrepancies.length,
      byConfidence,
      byCategory,
      confirmedUnderBilledMinor: sums.cu,
      confirmedOverBilledMinor: sums.co,
      potentialUnderBilledMinor: sums.pu,
      potentialOverBilledMinor: sums.po,
      investigateMinor: sums.inv,
    },
    customers: parts.flatMap((p) => p.report.customers),
    discrepancies,
    groups: buildGroups(discrepancies),
    compared: [...new Set(parts.flatMap((p) => p.report.compared))],
    ...(input.unit ? { unit: input.unit } : {}),
    noLongerDetected: [],
    newSincePrevious: [],
    warnings: parts.flatMap((p) => p.report.warnings.map((w) => `${key}=${p.value}: ${w}`)),
    notChecked,
  };
}
