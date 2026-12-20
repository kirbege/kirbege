/**
 * Scores one scenario: each injected defect against Kirbege's findings, and every finding no defect explains as a
 * false positive. The expectations come from the oracle (expectations.ts); this file only compares.
 */
import type { Discrepancy } from '@kirbege/core';
import type { MeterRun } from './kirbege-run.js';
import type { ExpectedDefect } from './expectations.js';
import type { MeterId } from './model.js';

export interface MatchedFinding {
  meter: MeterId;
  id: string;
  category: string;
  confidence: string;
  customer: string;
  impactMinor: number | null;
  cause: string;
  title: string;
  evidence: number;
}

export interface DefectResult {
  fault: string;
  detected: boolean;
  /** Every affected customer with a non-zero expected impact has a matching finding. */
  customerOk: boolean;
  /** Per customer, the findings' impacts add up to the oracle's, within one cent per finding (each is rounded). */
  amountOk: boolean;
  /** Every matching finding carries an acceptable confidence. */
  confidenceOk: boolean;
  /** Every matching finding has evidence, and the evidence names what the fault touched. */
  evidenceOk: boolean;
  expectedImpactMinor: Record<string, number>;
  reportedImpactMinor: Record<string, number>;
  confidences: string[];
  findings: MatchedFinding[];
}

export interface Assessment {
  defects: DefectResult[];
  falsePositives: MatchedFinding[];
}

const text = (d: Discrepancy) => [d.title, ...d.evidence.map((e) => `${e.ref} ${e.detail}`)].join('\n');

function belongs(d: Discrepancy, meter: MeterId, x: ExpectedDefect): boolean {
  if (!x.meters.includes(meter) || !x.categories.includes(d.category) || !(d.customer in x.impactMinor)) return false;
  const t = text(d);
  return x.refs.some((r) => t.includes(r));
}

const summary = (meter: MeterId, d: Discrepancy): MatchedFinding => ({
  meter, id: d.id, category: d.category, confidence: d.confidence, customer: d.customer, impactMinor: d.impact.amountMinor, cause: d.cause, title: d.title, evidence: d.evidence.length,
});

/**
 * Every finding once, across the meter runs. Kirbege gives a finding the same ID in every run that sees it (an
 * invoice line, such as a one-off charge on an invoice that bills two meters, is seen by each meter's run), and the hub
 * stores one finding per ID. Counting it per run would count the same money twice.
 */
export function distinctFindings(runs: readonly MeterRun[]): { meter: MeterId; d: Discrepancy }[] {
  const seen = new Set<string>();
  const out: { meter: MeterId; d: Discrepancy }[] = [];
  for (const run of runs) {
    for (const d of run.report.discrepancies) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      out.push({ meter: run.meter, d });
    }
  }
  return out;
}

export function assess(runs: readonly MeterRun[], expected: readonly ExpectedDefect[]): Assessment {
  const matched = new Map<ExpectedDefect, MatchedFinding[]>(expected.map((x) => [x, []]));
  const evidenceNames = new Map<ExpectedDefect, boolean>(expected.map((x) => [x, false]));
  const falsePositives: MatchedFinding[] = [];
  for (const { meter, d } of distinctFindings(runs)) {
    const x = expected.find((e) => belongs(d, meter, e));
    if (!x) { falsePositives.push(summary(meter, d)); continue; }
    matched.get(x)!.push(summary(meter, d));
    if (d.evidence.some((e) => x.refs.some((r) => `${e.ref} ${e.detail}`.includes(r)))) evidenceNames.set(x, true);
  }
  const defects = expected.map((x): DefectResult => {
    const fs = matched.get(x)!;
    const reported: Record<string, number> = {};
    for (const f of fs) reported[f.customer] = (reported[f.customer] ?? 0) + (f.impactMinor ?? 0);
    const customers = Object.entries(x.impactMinor).filter(([, v]) => v !== 0).map(([c]) => c);
    return {
      fault: x.fault,
      detected: fs.length > 0,
      customerOk: customers.every((c) => fs.some((f) => f.customer === c)),
      // To the minor unit: a customer's findings add up to the difference exactly, however many they are.
      amountOk: fs.length > 0 && Object.entries(x.impactMinor).every(([c, v]) => (reported[c] ?? 0) === v),
      confidenceOk: fs.length > 0 && fs.every((f) => x.confidence.includes(f.confidence as never)),
      evidenceOk: fs.length > 0 && fs.every((f) => f.evidence > 0) && evidenceNames.get(x)!,
      expectedImpactMinor: x.impactMinor,
      reportedImpactMinor: reported,
      confidences: [...new Set(fs.map((f) => f.confidence))].sort(),
      findings: fs,
    };
  });
  return { defects, falsePositives };
}
