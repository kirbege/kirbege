/**
 * Audit metadata for a report: enough for someone else (a controller, an external auditor) to re-perform it.
 *
 * When finance uses a report as evidence, auditors treat it as information produced by the entity (IPE). They test
 * completeness by tracing source to report, accuracy by tracing report back to source, and recalculate. So each report
 * records:
 *   - every input, with a SHA-256 fingerprint and its size, so the exact files can be identified later;
 *   - the parameters that shape the result (period, plan, provider rules, tolerance, Kirbege version);
 *   - control totals, and ties: checks that the per-customer rows add up to the report's totals.
 * A failing tie is reported, never hidden; it means the report should not be relied on until explained.
 */
import { createHash } from 'node:crypto';
import { Decimal } from './decimal.js';
import type { AssuranceReport } from './assurance.js';
import { addMinor } from './minor.js';

export interface AuditInput {
  /** What the input is: usage export, send log, provider usage, invoices, customer map, config, ... */
  role: string;
  /** A file name, or the API it was read from ("Stripe API, test mode"). Never a local path. */
  source: string;
  sha256: string;
  bytes?: number;
  /** Rows or records, when known. */
  records?: number;
}

export interface ReportAudit {
  kirbegeVersion: string;
  parameters: Record<string, string | number | boolean>;
  inputs: AuditInput[];
  controlTotals: {
    customers: number;
    ledgerRecords: number;
    ledgerUnits: string;
    billedUnits: string | null;
    invoicedUnits: string | null;
    expectedChargeMinor: number;
    invoicedTotalMinor: number | null;
    findings: number;
    confirmedUnderBilledMinor: number;
    confirmedOverBilledMinor: number;
    potentialUnderBilledMinor: number;
    potentialOverBilledMinor: number;
  };
  ties: { check: string; ok: boolean; detail: string }[];
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** A fingerprint of data read from an API: its JSON, so the same data always gives the same hash. */
export function auditInputFromData(role: string, source: string, data: unknown, records?: number): AuditInput {
  const json = JSON.stringify(data);
  return { role, source, sha256: sha256Text(json), bytes: Buffer.byteLength(json), ...(records !== undefined ? { records } : {}) };
}

export function buildAudit(report: AssuranceReport, opts: { version: string; inputs: AuditInput[]; parameters: Record<string, string | number | boolean | undefined> }): ReportAudit {
  const cs = report.customers;
  const sum = (f: (c: (typeof cs)[number]) => string | null) => cs.reduce((s, c) => s.plus(f(c) ?? 0), new Decimal(0));
  const any = (f: (c: (typeof cs)[number]) => unknown) => cs.some((c) => f(c) !== null && f(c) !== undefined);
  const s = report.summary;
  const ledgerSum = sum((c) => c.ledgerUsage);
  const billedSum = any((c) => c.billedUsage) ? sum((c) => c.billedUsage) : null;
  const invoicedSum = any((c) => c.invoicedUsage) ? sum((c) => c.invoicedUsage) : null;
  const invoicedTotal = any((c) => c.invoicedTotalMinor) ? cs.reduce((t, c) => addMinor(t, (c.invoicedTotalMinor ?? 0)), 0) : null;
  const ties: ReportAudit['ties'] = [
    { check: 'Customers\' recorded usage adds up to the total', ok: ledgerSum.eq(s.ledgerUnits), detail: `${ledgerSum.toFixed()} = ${s.ledgerUnits}` },
  ];
  if (s.billedUnits !== null && billedSum !== null) ties.push({ check: 'Customers\' billed usage adds up to the total', ok: billedSum.eq(s.billedUnits), detail: `${billedSum.toFixed()} = ${s.billedUnits}` });
  // The same rule as the summary: every confirmed finding with a positive amount.
  const confirmedUnder = report.discrepancies.filter((d) => d.confidence === 'confirmed' && (d.impact.amountMinor ?? 0) > 0).reduce((t, d) => addMinor(t, d.impact.amountMinor!), 0);
  ties.push({ check: 'Confirmed under-billing adds up from the findings', ok: confirmedUnder === s.confirmedUnderBilledMinor, detail: `${confirmedUnder} = ${s.confirmedUnderBilledMinor} (minor units)` });
  const parameters: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(opts.parameters)) if (v !== undefined) parameters[k] = v;
  return {
    kirbegeVersion: opts.version,
    parameters,
    inputs: opts.inputs,
    controlTotals: {
      customers: s.customers, ledgerRecords: s.ledgerRecords, ledgerUnits: s.ledgerUnits, billedUnits: s.billedUnits,
      invoicedUnits: invoicedSum === null ? null : invoicedSum.toFixed(),
      expectedChargeMinor: cs.reduce((t, c) => addMinor(t, c.expectedChargeMinor), 0), invoicedTotalMinor: invoicedTotal,
      findings: report.discrepancies.length,
      confirmedUnderBilledMinor: s.confirmedUnderBilledMinor, confirmedOverBilledMinor: s.confirmedOverBilledMinor,
      potentialUnderBilledMinor: s.potentialUnderBilledMinor, potentialOverBilledMinor: s.potentialOverBilledMinor,
    },
    ties,
  };
}

/** The audit section of the Markdown report. */
export function formatAuditMarkdown(a: ReportAudit): string {
  const t = a.controlTotals;
  const out = [
    '## Audit',
    '',
    `Produced by Kirbege ${a.kirbegeVersion}. Every input is fingerprinted, so this report can be re-performed from the same files.`,
    '',
    '| Input | Source | Records | SHA-256 |',
    '|---|---|---|---|',
    ...a.inputs.map((i) => `| ${i.role} | ${i.source.replace(/\|/g, '\\|')} | ${i.records ?? ''} | \`${i.sha256}\` |`),
    '',
    `Parameters: ${Object.entries(a.parameters).map(([k, v]) => `${k} ${v}`).join('; ')}.`,
    '',
    '| Control total | Value |',
    '|---|---|',
    `| Customers | ${t.customers} |`,
    `| Usage records | ${t.ledgerRecords} |`,
    `| Units recorded | ${t.ledgerUnits} |`,
    ...(t.billedUnits !== null ? [`| Units billed | ${t.billedUnits} |`] : []),
    ...(t.invoicedUnits !== null ? [`| Units invoiced | ${t.invoicedUnits} |`] : []),
    `| Expected charge (minor units) | ${t.expectedChargeMinor} |`,
    ...(t.invoicedTotalMinor !== null ? [`| Invoiced for the period (minor units) | ${t.invoicedTotalMinor} |`] : []),
    `| Findings | ${t.findings} |`,
    '',
    ...a.ties.map((x) => `- ${x.ok ? '✓' : '✗'} ${x.check}: ${x.detail}`),
    '',
  ];
  return out.join('\n');
}
