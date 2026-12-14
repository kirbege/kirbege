/**
 * Evidence packs: for one customer and one period, everything that shows what they used and what they were billed.
 * It covers the usage your app recorded (by day, plus every event as CSV), what reached the provider, what the provider
 * counted, each invoice line, and whether it all agrees. For a customer who disputes a charge, an auditor, or your own
 * finance team.
 *
 * A pack holds one customer's data only, so it can be sent to that customer. Built from the run's own inputs; nothing
 * is fetched or sent. The events CSV has a SHA-256 in the pack, so the pack and the CSV can be checked against each
 * other later.
 */
import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { AssuranceReport, NormalizedInvoice, SubmittedEvent } from './assurance.js';
import type { LedgerRow } from './reconcile.js';
import { formatMinor } from './migration.js';
import { csvCell } from './corrections.js';
import { addMinor } from './minor.js';

export interface EvidencePack {
  customer: string;
  /** File-name-safe version of the customer ID. */
  slug: string;
  markdown: string;
  eventsCsv: string;
  eventsSha256: string;
}

export interface EvidenceInput {
  report: AssuranceReport;
  customer: string;
  /** The ledger rows of the run (every customer: the pack keeps this customer's only). */
  usage: LedgerRow[];
  /** Invoices in your customer IDs. */
  invoices?: NormalizedInvoice[];
  /** The send log, in your customer IDs. */
  submitted?: SubmittedEvent[];
  generatedAt: string;
  version: string;
  minorUnitDigits?: number;
}

const inPeriod = (t: string | undefined, p: { start: string; end: string }) => {
  if (!t) return false;
  const ms = Date.parse(t);
  return ms >= Date.parse(p.start) && ms < Date.parse(p.end);
};
const overlaps = (a: { start: string; end: string }, b: { start: string; end: string }) => Date.parse(a.start) < Date.parse(b.end) && Date.parse(a.end) > Date.parse(b.start);
const units = (d: Decimal | string) => new Decimal(d).toFixed().replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export function evidenceSlug(customer: string): string {
  return customer.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'customer';
}

export function buildEvidencePack(input: EvidenceInput): EvidencePack {
  const { report, customer } = input;
  const period = report.period;
  const currency = report.currency.toUpperCase();
  const digits = input.minorUnitDigits ?? report.minorUnitDigits;
  const money = (minor: number | null) => (minor === null ? 'not priced' : `${formatMinor(minor, digits)} ${currency}`);
  const summary = report.customers.filter((c) => c.customer === customer);
  const findings = report.discrepancies.filter((d) => d.customer === customer);
  const rows = input.usage
    .filter((r) => r.customer === customer && inPeriod(r.timestamp, period))
    .sort((a, b) => (a.timestamp! < b.timestamp! ? -1 : a.timestamp! > b.timestamp! ? 1 : (a.id ?? '') < (b.id ?? '') ? -1 : 1));
  const billable = rows.filter((r) => r.billable !== false);
  const notBillable = rows.length - billable.length;
  const billableUnits = billable.reduce((s, r) => s.plus(r.quantity), new Decimal(0));

  // Events CSV: this customer's rows only, oldest first.
  const csvLines = ['id,timestamp,quantity,billable', ...rows.map((r) => [r.id ?? '', r.timestamp ?? '', r.quantity, r.billable === false ? 'false' : 'true'].map(csvCell).join(','))];
  const eventsCsv = `${csvLines.join('\n')}\n`;
  const eventsSha256 = createHash('sha256').update(eventsCsv).digest('hex');

  // Usage by day.
  const days = new Map<string, { events: number; units: Decimal }>();
  for (const r of billable) {
    const d = r.timestamp!.slice(0, 10);
    const cur = days.get(d) ?? { events: 0, units: new Decimal(0) };
    cur.events += r.count ?? 1;
    cur.units = cur.units.plus(r.quantity);
    days.set(d, cur);
  }

  const sent = input.submitted?.filter((e) => e.customer === customer && inPeriod(e.timestamp, period));
  const sentCounted = sent?.filter((e) => e.status === 'counted');
  const invoices = (input.invoices ?? []).filter((i) => i.customer === customer && (overlaps(i.period, period) || i.lines.some((l) => l.period && overlaps(l.period, period))));
  const name = summary[0]?.customerName;
  const expectedMinor = summary.reduce((s, c) => addMinor(s, c.expectedChargeMinor), 0);
  const invoicedMinor = summary.every((c) => c.invoicedTotalMinor === null) ? null : summary.reduce((s, c) => addMinor(s, (c.invoicedTotalMinor ?? 0)), 0);
  const billed = summary.find((c) => c.billedUsage !== null);
  const open = findings.filter((d) => d.status === 'open' || d.status === 'investigating');

  const verdict = findings.length === 0
    ? `**Billing matches the usage recorded.** Every check Kirbege could make for ${customer} in this period agrees.`
    : `**${open.length || findings.length} difference${(open.length || findings.length) === 1 ? '' : 's'} found** between the usage recorded and what was billed. See "Differences" below.`;

  const out: string[] = [
    `# Usage and billing evidence: ${customer}${name ? ` (${name})` : ''}`,
    '',
    `Period: ${period.start.slice(0, 10)} to ${period.end.slice(0, 10)} (end exclusive). Generated ${input.generatedAt} by Kirbege ${input.version}.`,
    '',
    verdict,
    '',
    '## Summary',
    '',
    '| | |',
    '|---|---|',
    `| Plan | ${[...new Set(summary.map((c) => c.plan))].join(', ') || '—'} |`,
    `| Usage recorded (billable) | ${units(billableUnits)} units in ${billable.reduce((s, r) => s + (r.count ?? 1), 0).toLocaleString('en-US')} events |`,
    ...(notBillable ? [`| Recorded, not billable | ${notBillable} event${notBillable === 1 ? '' : 's'} (internal, free or test usage) |`] : []),
    ...(sent ? [`| Sent to the provider | ${sent.length} events${sentCounted && sentCounted.length !== sent.length ? `, ${sentCounted.length} counted` : ''} |`] : []),
    ...(billed ? [`| Counted by the provider | ${units(billed.billedUsage!)} units |`] : []),
    ...(summary.some((c) => c.invoicedUsage !== null) ? [`| Invoiced | ${units(summary.reduce((s, c) => s.plus(c.invoicedUsage ?? 0), new Decimal(0)))} units |`] : []),
    `| The plan's charge for the usage recorded | ${money(expectedMinor)} |`,
    ...(invoicedMinor !== null ? [`| Charged on the invoices for this period | ${money(invoicedMinor)} |`] : []),
    '',
  ];
  if (findings.length) {
    out.push('## Differences', '', '| Confidence | What | Amount | Status |', '|---|---|---|---|');
    // A finding's title can name another customer (usage sent under the wrong one): never in this customer's pack.
    const others = report.customers.map((c) => c.customer).filter((c) => c !== customer).sort((a, b) => b.length - a.length);
    const re = (o: string) => new RegExp(`(?<![A-Za-z0-9_.-])${o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, 'g');
    const mask = (t: string) => others.reduce((x, o) => x.replace(re(o), 'another customer'), t);
    for (const d of findings) out.push(`| ${d.confidence} | ${mask(d.title).replace(/\|/g, '\\|')} | ${d.impact.amountMinor === null ? '—' : money(Math.abs(d.impact.amountMinor))} ${d.impact.direction === 'under_billed' ? 'not billed' : d.impact.direction === 'over_billed' ? 'billed too much' : ''} | ${d.status} |`);
    out.push('', 'Confirmed: the records prove it. Potential: likely, and what would confirm it is in the full report.', '');
  }
  if (invoices.length) {
    out.push('## Invoices', '');
    for (const i of invoices) {
      out.push(`**${i.id}**, ${i.period.start.slice(0, 10)} to ${i.period.end.slice(0, 10)}${i.status ? `, ${i.status.toLowerCase()}` : ''}: total ${money(i.totalMinor)}`, '');
      out.push('| Line | Kind | Quantity | Amount | Service period |', '|---|---|---|---|---|');
      for (const l of i.lines) out.push(`| ${(l.description ?? l.id).replace(/\|/g, '\\|')} | ${l.kind.replace('_', ' ')} | ${l.quantity !== undefined ? units(l.quantity) : ''} | ${money(l.amountMinor)} | ${l.period ? `${l.period.start.slice(0, 10)} to ${l.period.end.slice(0, 10)}` : ''} |`);
      out.push('');
    }
  }
  out.push('## Usage by day', '');
  if (days.size) {
    out.push('| Day (UTC) | Events | Units |', '|---|---|---|');
    for (const [d, v] of [...days].sort(([a], [b]) => (a < b ? -1 : 1))) out.push(`| ${d} | ${v.events.toLocaleString('en-US')} | ${units(v.units)} |`);
  } else out.push('No billable usage was recorded in the period.');
  out.push(
    '',
    '## How this was produced',
    '',
    '- Usage comes from your own records (the usage export Kirbege was given), for this customer only. Every event is in the CSV next to this file.',
    `- Events CSV: ${rows.length} rows, SHA-256 \`${eventsSha256}\`.`,
    `- Compared with: ${[report.sources.submitted ? `what was sent (${report.sources.submitted})` : '', report.sources.billed ? `what the provider counted (${report.sources.billed})` : '', report.sources.invoices ? `the invoices (${report.sources.invoices})` : ''].filter(Boolean).join(', ') || 'the plan\'s price only'}.`,
    '- Amounts are exact, in minor units, at the plan\'s price. Kirbege only read the billing provider; it changed nothing.',
    '',
  );
  return { customer, slug: evidenceSlug(customer), markdown: out.join('\n'), eventsCsv, eventsSha256 };
}
