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
import { defaultMinorUnitDigits } from '@kirbege/pricing-engine';
import { Decimal } from './decimal.js';
import type { AssuranceReport, NormalizedInvoice, SubmittedEvent } from './assurance.js';
import type { LedgerRow } from './reconcile.js';
import { formatMinor } from './migration.js';
import { csvCell } from './corrections.js';
import { invoicesInDigits } from './invoice-digits.js';
import { ledgerTime } from './meter.js';
import { addMinor } from './minor.js';
import { isoTime } from './time.js';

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
  /** How the meter makes one number of the rows (sum when not given): on one that keeps the last value, each row is a total so far. */
  aggregation?: 'sum' | 'count' | 'last';
}

const inPeriod = (t: string | undefined, p: { start: string; end: string }) => {
  if (!t) return false;
  const ms = ledgerTime(t);
  return ms !== null && ms >= Date.parse(p.start) && ms < Date.parse(p.end);
};
/** When a row happened; one with no time sorts after the rest. */
const at = (r: { timestamp?: string }) => (r.timestamp === undefined ? Number.MAX_SAFE_INTEGER : ledgerTime(r.timestamp)!);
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
  // An invoice in another currency is shown in its own.
  const on = (i: NormalizedInvoice, minor: number) => (i.currency.toLowerCase() === report.currency.toLowerCase() ? money(minor) : `${formatMinor(minor, i.minorUnitDigits ?? defaultMinorUnitDigits(i.currency))} ${i.currency.toUpperCase()}`);
  const summary = report.customers.filter((c) => c.customer === customer);
  const findings = report.discrepancies.filter((d) => d.customer === customer);
  const rows = input.usage
    // A row with no time is taken as inside the period by the run, so it is in the pack too.
    .filter((r) => r.customer === customer && (r.timestamp === undefined || inPeriod(r.timestamp, period)))
    // (On a meter that keeps the last value, of two rows at one time the later in the file is the one that holds, as in the engine.)
    .sort((a, b) => at(a) - at(b) || (input.aggregation === 'last' || (a.id ?? '') === (b.id ?? '') ? 0 : (a.id ?? '') < (b.id ?? '') ? -1 : 1));
  const billable = rows.filter((r) => r.billable !== false);
  const notBillable = rows.length - billable.length;

  // Events CSV: this customer's rows only, oldest first.
  const csvLines = ['id,timestamp,quantity,billable', ...rows.map((r) => [r.id ?? '', /^\d+$/.test(r.timestamp ?? '') ? isoTime(at(r)) : r.timestamp ?? '', r.quantity, r.billable === false ? 'false' : 'true'].map(csvCell).join(','))];
  const eventsCsv = `${csvLines.join('\n')}\n`;
  const eventsSha256 = createHash('sha256').update(eventsCsv).digest('hex');

  // Usage by day.
  const days = new Map<string, { events: number; units: Decimal }>();
  for (const r of billable) {
    const d = r.timestamp === undefined ? 'no time recorded' : isoTime(at(r)).slice(0, 10);
    const cur = days.get(d) ?? { events: 0, units: new Decimal(0) };
    cur.events += r.count ?? 1;
    // The day's last row holds the ones before it, where each is a total so far.
    cur.units = input.aggregation === 'last' ? new Decimal(r.quantity) : cur.units.plus(input.aggregation === 'count' ? r.count ?? 1 : r.quantity);
    days.set(d, cur);
  }

  const sent = input.submitted?.filter((e) => e.customer === customer && inPeriod(e.timestamp, period));
  const sentCounted = sent?.filter((e) => e.status === 'counted');
  const invoices = invoicesInDigits((input.invoices ?? []).filter((i) => i.customer === customer), report.currency, digits).filter((i) => overlaps(i.period, period) || i.lines.some((l) => l.period && overlaps(l.period, period)));
  const name = summary[0]?.customerName;
  const expectedMinor = summary.reduce((s, c) => addMinor(s, c.expectedChargeMinor), 0);
  const invoicedMinor = summary.every((c) => c.invoicedTotalMinor === null) ? null : summary.reduce((s, c) => addMinor(s, (c.invoicedTotalMinor ?? 0)), 0);
  // One row for each value, where the customer's usage is priced by one: together they are what was counted.
  // (Against the invoices alone, what was billed is the invoiced quantity, which has its own line.)
  const billed = summary.filter((c) => c.billedUsage !== null && c.billedSource !== 'invoice');
  const counter = billed.some((c) => c.billedSource === 'model') ? 'Counted, as predicted from what was sent' : 'Counted by the provider';
  const open = findings.filter((d) => d.status === 'open' || d.status === 'investigating');
  // Usage under a value with no plan (pricing by model or tier) is recorded and never priced: the plan's charge
  // below is for the rest, and the pack says so. A customer may have nothing else.
  const unpricedUnits = findings.filter((d) => d.category === 'unpriced_usage').reduce((s, d) => s.plus(d.units ?? 0), new Decimal(0));
  // What the run compared, as the meter makes it of the rows. (A customer none of whose usage has a plan is in no row.)
  const pricedUnits = summary.reduce((s, c) => s.plus(c.ledgerUsage), new Decimal(0));
  const billableUnits = pricedUnits.plus(unpricedUnits);

  // What was not compared is never a match: the pack is read by people who do not have the full report.
  const unread = report.partlyChecked?.includes(customer)
    ? 'some of what was counted, charged or priced for them could not be read in full (an invoice that is not final or could not be read, a price or count that is not known, or usage on a line matched to no plan)'
    : summary.length === 0 || summary.some((c) => c.billedUsage === null && c.invoicedUsage === null) ? 'nothing read says what they were billed for all of this usage'
      : report.sources.invoices && expectedMinor > 0 && !invoices.some((i) => i.lines.some((l) => l.kind === 'usage')) ? 'no invoice read bills this usage yet' : undefined;
  const verdict = findings.length === 0
    ? unread ? `**The comparison is not complete.** No difference was found for ${customer} in this period, but ${unread}. This is not a statement that the billing is right.`
    : `**Billing matches the usage recorded.** Every check Kirbege could make for ${customer} in this period agrees.`
    : `**${open.length || findings.length} difference${(open.length || findings.length) === 1 ? '' : 's'} found** between the usage recorded and what was billed. See "Differences" below.${unread ? ` The comparison is not complete either: ${unread}.` : ''}`;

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
    ...(billed.length ? [`| ${counter} | ${units(billed.reduce((s, c) => s.plus(c.billedUsage!), new Decimal(0)))} units${billed.length < summary.length ? ' (not read for every value)' : ''} |`] : []),
    ...(summary.some((c) => c.invoicedUsage !== null) ? [`| Invoiced | ${units(summary.reduce((s, c) => s.plus(c.invoicedUsage ?? 0), new Decimal(0)))} units |`] : []),
    ...(unpricedUnits.isZero()
      ? [`| The plan's charge for the usage recorded | ${money(expectedMinor)} |`]
      : [
        `| Recorded with no plan | ${units(unpricedUnits)} units: not priced, and not compared with what was billed (see "Differences") |`,
        `| The plan's charge for ${pricedUnits.isZero() ? 'the usage with a plan' : `the other ${units(pricedUnits)} units`} | ${summary.length ? money(expectedMinor) : 'none: no usage has a plan'} |`,
      ]),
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
      out.push(`**${i.id}**, ${i.period.start.slice(0, 10)} to ${i.period.end.slice(0, 10)}${i.status ? `, ${i.status.toLowerCase()}` : ''}: total ${on(i, i.totalMinor)}`, '');
      out.push('| Line | Kind | Quantity | Amount | Service period |', '|---|---|---|---|---|');
      for (const l of i.lines) out.push(`| ${(l.description ?? l.id).replace(/\|/g, '\\|')} | ${l.kind.replace('_', ' ')} | ${l.quantity !== undefined ? units(l.quantity) : ''} | ${on(i, l.amountMinor)} | ${l.period ? `${l.period.start.slice(0, 10)} to ${l.period.end.slice(0, 10)}` : ''} |`);
      out.push('');
    }
  }
  out.push('## Usage by day', '');
  if (days.size) {
    out.push(`| Day (UTC) | Events | ${input.aggregation === 'last' ? 'Total so far' : 'Units'} |`, '|---|---|---|');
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
