/**
 * The reconciliation test report: event counts, simulated leakage (from the oracle), and how Kirbege did against
 * the injected defects. Written as JSON and Markdown. Every number describes synthetic data.
 */
import { type Assessment, distinctFindings } from './assess.js';
import { CONTRACT, CREDIT_APP, SUBSCRIPTION_METERS } from './contract.js';
import type { ScenarioRun } from './harness.js';
import { customerByAccount, FINALIZED_AT, METERS, ms, PERIOD, type SourceApp, type UsageEvent } from './model.js';
import type { OracleResult } from './oracle/oracle.js';
import { Q } from './oracle/rational.js';
import type { Workload } from './workloads.js';

export const SYNTHETIC_NOTICE = 'All data in this report is synthetic: invented customers, usage and prices, in a simulated Stripe test-mode account. Its amounts are not revenue, and its leakage figures are not losses of any real business.';

export interface EventMetrics {
  /** Usage events the applications emitted, retries included. */
  generated: number;
  /** Distinct billable usage in the period (the oracle's truth). */
  billableUsage: number;
  /** Billable usage billed once, to the right customer, with the right quantity, on the period's invoice. */
  processed: number;
  /** Billable usage the pipeline never sent. */
  missingFromBilling: number;
  /** Billable usage sent, but rejected (age or future limits) or dropped under another event's identifier. */
  rejectedOrDropped: number;
  /** Billable usage that reached the provider after the invoice closed. */
  lateNotBilled: number;
  misattributed: number;
  wrongQuantity: number;
  /** Retried emissions the provider deduplicated (correct handling). */
  duplicatesSuppressed: number;
  /** Extra events the provider counted: resends under new identifiers, non-billable usage billed. */
  duplicatesOrExtraBilled: number;
}

export interface MoneyMetrics {
  expectedRevenueMinor: number;
  invoicedRevenueMinor: number;
  /** Under-billing summed over invoices (expected − invoiced, where positive). Simulated leakage. */
  underBilledMinor: number;
  overBilledMinor: number;
  /** Invoice lines (usage, credit, extra charges) whose amount differs from the oracle's. */
  incorrectAmounts: number;
}

export interface ScenarioReport {
  id: string;
  title: string;
  faults: string[];
  events: EventMetrics;
  money: MoneyMetrics;
  kirbege: {
    confirmedUnderMinor: number; confirmedOverMinor: number; potentialUnderMinor: number; potentialOverMinor: number; investigateMinor: number;
    findings: number; reconcileMs: number;
  };
  assessment: Assessment;
  detected: number;
  injected: number;
  /** Detected with the right customer, amount, confidence and evidence. */
  fullyCorrect: number;
}

export function scenarioReport(run: ScenarioRun, w: Workload, truth: OracleResult, assessment: Assessment): ScenarioReport {
  const firsts = new Map<string, UsageEvent>();
  for (const e of w.bus) if (!firsts.has(e.idempotencyKey)) firsts.set(e.idempotencyKey, e);
  // What each accepted event carries: an event dropped under another's identifier is not the one Stripe kept.
  const accepted = new Map(run.fixtures.meterEvents.map((e) => [e.identifier, e]));
  const sent = new Set(run.pipeline.submissions.map((s) => s.usageKey));
  const close = ms(FINALIZED_AT);
  const events: EventMetrics = { generated: w.bus.length, billableUsage: 0, processed: 0, missingFromBilling: 0, rejectedOrDropped: 0, lateNotBilled: 0, misattributed: 0, wrongQuantity: 0, duplicatesSuppressed: run.provider.deduplicated, duplicatesOrExtraBilled: 0 };
  const truthKeys = new Set<string>();
  for (const meters of truth.byCustomer.values()) for (const t of meters.values()) for (const k of t.usageKeys) truthKeys.add(k);
  for (const k of truthKeys) {
    events.billableUsage++;
    const e = firsts.get(k)!;
    const a = accepted.get(k);
    if (!a || a.usageKey !== k) { if (sent.has(k)) events.rejectedOrDropped++; else events.missingFromBilling++; continue; }
    if (a.customer !== customerByAccount.get(e.customerId)!.stripe) { events.misattributed++; continue; }
    if (a.receivedAt > close) { events.lateNotBilled++; continue; }
    if (Q.parse(a.value).cmp(Q.parse(e.quantity)) !== 0) { events.wrongQuantity++; continue; }
    events.processed++;
  }
  const start = Math.floor(ms(PERIOD.start) / 1000);
  const end = Math.floor(ms(PERIOD.end) / 1000);
  for (const a of run.fixtures.meterEvents) if (!truthKeys.has(a.identifier) && a.timestamp >= start && a.timestamp < end) events.duplicatesOrExtraBilled++;

  const money: MoneyMetrics = { expectedRevenueMinor: Number(truth.expectedRevenueMinor), invoicedRevenueMinor: 0, underBilledMinor: 0, overBilledMinor: 0, incorrectAmounts: 0 };
  for (const inv of run.fixtures.invoices) {
    const account = [...customerByAccount.values()].find((c) => c.stripe === inv.customer)!.account;
    const app = (Object.keys(SUBSCRIPTION_METERS) as SourceApp[]).find((a) => inv.id.endsWith(`_${a}`))!;
    const want = truth.invoiceTotals.get(account)!.get(app)!;
    money.invoicedRevenueMinor += inv.total;
    const diff = Number(want.totalMinor) - inv.total;
    if (diff > 0) money.underBilledMinor += diff; else money.overBilledMinor -= diff;
    for (const line of inv.lines.data) {
      const meter = METERS.find((m) => CONTRACT[m].stripePrice === line.pricing.price_details.price);
      if (!meter) { money.incorrectAmounts++; continue; } // a charge no contract has
      if (BigInt(line.amount) !== truth.byCustomer.get(account)!.get(meter)!.chargeMinor) money.incorrectAmounts++;
    }
    const credit = inv.total_pretax_credit_amounts.reduce((s, c) => s + c.amount, 0);
    if (app === CREDIT_APP && BigInt(credit) !== want.creditMinor) money.incorrectAmounts++;
  }

  // From each finding once: a finding seen by two meters' runs (a one-off charge on a shared invoice) has one ID.
  const ds = distinctFindings(run.runs).map((x) => x.d);
  const total = (conf: string, sign: 1 | -1) => ds.filter((d) => d.confidence === conf && sign * (d.impact.amountMinor ?? 0) > 0).reduce((s, d) => s + Math.abs(d.impact.amountMinor ?? 0), 0);
  const fullyCorrect = assessment.defects.filter((d) => d.detected && d.customerOk && d.amountOk && d.confidenceOk && d.evidenceOk).length;
  return {
    id: run.scenario.id, title: run.scenario.title, faults: run.scenario.faults.map((f) => f.kind), events, money,
    kirbege: {
      confirmedUnderMinor: total('confirmed', 1),
      confirmedOverMinor: total('confirmed', -1),
      potentialUnderMinor: total('potential', 1),
      potentialOverMinor: total('potential', -1),
      investigateMinor: ds.filter((d) => d.confidence === 'investigate').reduce((s, d) => s + Math.abs(d.impact.amountMinor ?? 0), 0),
      findings: ds.length,
      reconcileMs: Math.round(run.reconcileMs),
    },
    assessment,
    detected: assessment.defects.filter((d) => d.detected).length,
    injected: assessment.defects.length,
    fullyCorrect,
  };
}

export interface SuiteReport {
  notice: string;
  generatedFor: { seed: number; period: typeof PERIOD; sources: Record<SourceApp, string>; provider: string };
  oracle: OracleResult['stats'] & { expectedRevenueMinor: number };
  totals: {
    injected: number; detected: number;
    /** Detected by at least one confirmed or potential finding: counted as exposure, not only flagged to investigate. */
    detectedActionable: number;
    fullyCorrect: number; falsePositives: number; detectionRate: number; reconcileMs: number;
  };
  /** Requests other than GET that reached the Stripe stub. Must be 0. */
  providerWrites: number;
  scenarios: ScenarioReport[];
}

export function suiteReport(w: Workload, truth: OracleResult, sources: Record<SourceApp, string>, scenarios: ScenarioReport[], providerWrites: number): SuiteReport {
  // Totals over the single-fault scenarios; the combined one repeats the same faults.
  const single = scenarios.filter((s) => s.faults.length === 1);
  const injected = single.reduce((s, x) => s + x.injected, 0);
  const detected = single.reduce((s, x) => s + x.detected, 0);
  return {
    notice: SYNTHETIC_NOTICE,
    generatedFor: { seed: w.seed, period: PERIOD, sources, provider: 'simulated Stripe test-mode account (stripe-sim.ts), read through Kirbege\'s Stripe client from a read-only local stub' },
    oracle: { ...truth.stats, expectedRevenueMinor: Number(truth.expectedRevenueMinor) },
    totals: {
      injected, detected,
      detectedActionable: single.reduce((s, x) => s + x.assessment.defects.filter((d) => d.findings.some((f) => f.confidence !== 'investigate')).length, 0),
      fullyCorrect: single.reduce((s, x) => s + x.fullyCorrect, 0),
      falsePositives: scenarios.reduce((s, x) => s + x.assessment.falsePositives.length, 0),
      detectionRate: injected ? detected / injected : 0,
      reconcileMs: scenarios.reduce((s, x) => s + x.kirbege.reconcileMs, 0),
    },
    providerWrites,
    scenarios,
  };
}

const usd = (minor: number) => `${minor < 0 ? '−' : ''}$${(Math.abs(minor) / 100).toFixed(2)}`;
const yes = (b: boolean) => (b ? '✓' : '✗');
const impacts = (o: Record<string, number>) => Object.entries(o).map(([c, v]) => `${c.slice(5)} ${usd(v)}`).join(', ');

export function reportMarkdown(r: SuiteReport): string {
  const L: string[] = [];
  L.push('# Kirbege reference-workload reconciliation report', '', `> ${r.notice}`, '');
  L.push(`Seed ${r.generatedFor.seed}, period ${r.generatedFor.period.start} – ${r.generatedFor.period.end} (UTC).`, '');
  L.push('| Source | Where its records were read from |', '|---|---|');
  for (const [app, where] of Object.entries(r.generatedFor.sources)) L.push(`| ${app} | ${where} |`);
  L.push(`| billing provider | ${r.generatedFor.provider} |`, '');
  L.push('## Summary', '');
  L.push(`- Defects injected (one per single-fault scenario): **${r.totals.injected}**; detected: **${r.totals.detected}** (detection rate ${(r.totals.detectionRate * 100).toFixed(1)}%); detected with the right customer, amount, confidence and evidence: **${r.totals.fullyCorrect}**; detected by a confirmed or potential finding (the rest only flagged to investigate): **${r.totals.detectedActionable}**.`);
  L.push(`- False positives across all ${r.scenarios.length} scenarios, the fault-free control included: **${r.totals.falsePositives}**.`);
  L.push(`- Kirbege reconciliation runtime, all scenarios × ${METERS.length} meters: **${(r.totals.reconcileMs / 1000).toFixed(1)} s**.`);
  L.push(`- Writes that reached the billing provider: **${r.providerWrites}**.`, '');
  L.push(`Oracle (ground truth): ${r.oracle.emissions} usage emissions, ${r.oracle.duplicatesSuppressed} retried emissions suppressed, ${r.oracle.nonBillable} non-billable, ${r.oracle.outsidePeriod} outside the period, ${r.oracle.lateWithinGrace} arriving after the period but before the invoice closed; expected revenue ${usd(r.oracle.expectedRevenueMinor)}.`, '');
  L.push('## Scenarios', '');
  L.push('| Scenario | Events generated | Processed | Never sent | Rejected or dropped | Late, not billed | Misattributed | Wrong quantity | Duplicates suppressed | Duplicates or extra billed | Incorrect amounts | Simulated leakage (under) | Over-billed | Detected | False positives | Runtime |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of r.scenarios) {
    const e = s.events;
    L.push(`| ${s.id} | ${e.generated} | ${e.processed} | ${e.missingFromBilling} | ${e.rejectedOrDropped} | ${e.lateNotBilled} | ${e.misattributed} | ${e.wrongQuantity} | ${e.duplicatesSuppressed} | ${e.duplicatesOrExtraBilled} | ${s.money.incorrectAmounts} | ${usd(s.money.underBilledMinor)} | ${usd(s.money.overBilledMinor)} | ${s.detected}/${s.injected} | ${s.assessment.falsePositives.length} | ${(s.kirbege.reconcileMs / 1000).toFixed(2)} s |`);
  }
  L.push('', '## Defects', '');
  L.push('Expected impact is the oracle\'s (what should have been billed minus what was, per customer; positive = under-billed). Reported impact is the sum of the matching Kirbege findings.', '');
  L.push('| Fault | Detected | As | Customers | Expected impact | Reported impact | Customer | Amount | Confidence | Evidence |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const s of r.scenarios.filter((x) => x.faults.length === 1)) {
    for (const d of s.assessment.defects) {
      const as = [...new Set(d.findings.map((f) => `${f.category} (${f.confidence})`))].join(', ') || '—';
      L.push(`| ${d.fault} | ${yes(d.detected)} | ${as} | ${Object.keys(d.expectedImpactMinor).join(', ')} | ${impacts(d.expectedImpactMinor)} | ${d.detected ? impacts(d.reportedImpactMinor) : '—'} | ${yes(d.customerOk)} | ${yes(d.amountOk)} | ${yes(d.confidenceOk)} | ${yes(d.evidenceOk)} |`);
    }
  }
  for (const [sid, what] of [['combined', 'All faults at once'], ['combined_requests_only', 'All faults at once, send log of requests only']] as const) {
    const c = r.scenarios.find((s) => s.id === sid);
    if (c) L.push('', `${what} (\`${sid}\`): ${c.detected}/${c.injected} detected, ${c.fullyCorrect} fully correct, ${c.assessment.falsePositives.length} false positives.`);
  }
  const fps = r.scenarios.flatMap((s) => s.assessment.falsePositives.map((f) => ({ s: s.id, f })));
  L.push('', '## False positives', '');
  if (fps.length === 0) L.push('None: every finding in every scenario is explained by an injected defect.');
  else { L.push('| Scenario | Meter | Finding | Confidence | Customer | Impact |', '|---|---|---|---|---|---|'); for (const { s, f } of fps) L.push(`| ${s} | ${f.meter} | ${f.title.replace(/\|/g, '/')} | ${f.confidence} | ${f.customer} | ${usd(f.impactMinor ?? 0)} |`); }
  L.push('', '## Kirbege\'s own totals', '');
  L.push('| Scenario | Findings | Confirmed under | Confirmed over | Potential under | Potential over | Investigate (size, not exposure) |', '|---|---:|---:|---:|---:|---:|---:|');
  for (const s of r.scenarios) { const b = s.kirbege; L.push(`| ${s.id} | ${b.findings} | ${usd(b.confirmedUnderMinor)} | ${usd(b.confirmedOverMinor)} | ${usd(b.potentialUnderMinor)} | ${usd(b.potentialOverMinor)} | ${usd(b.investigateMinor)} |`); }
  L.push('');
  return L.join('\n');
}

