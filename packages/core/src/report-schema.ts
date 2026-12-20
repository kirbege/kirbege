/**
 * The Kirbege report as data: the one schema for report version 1.
 *
 * Everything that writes a report (`assure`, the Stripe scan, the hub's sample) builds this shape, and everything that
 * reads one back (the hub's upload, `--previous`) can check it here. It was once written in the hub only, so a new
 * source of reports had to be kept in step by hand.
 *
 * What may change without a new version. A hub is often older than the CLI that uploads to it, so a version 1 report
 * may only change in ways an older reader takes:
 *   - a new key in `sources`, a new `category`, `cause`, evidence `kind` or recovery `action`: all free text here.
 *     Readers show a value they do not know by its name (core `categoryLabel`, `evidenceLabel`);
 *   - a new field on a customer row: kept as it is (`customers` is a loose object);
 *   - a new optional field at the top level or on a finding: an older reader drops it, and nothing else changes.
 * What needs the readers released first: a new value of a closed list (`confidence`, `severity`, `measure`,
 * `status`, `direction`, a coverage `key`, a close `state` or `action`, a resolution `kind`). An older hub refuses the
 * whole report for one.
 * What needs version 2: removing or renaming a field, changing a field's type or meaning, or a new required field.
 * The hub then accepts both versions for at least one release.
 *
 * Limits (lengths, array sizes) are part of the schema: a report past them is refused whole, never cut.
 *
 * Two sections a report file carries are not read back: `groups` (rebuilt from each finding's `group` and `cause`)
 * and `audit` (the CLI's record of its inputs, which stays with the file).
 */
import { Decimal } from './decimal.js';
import { z } from 'zod';
import type { AssuranceReport } from './assurance.js';
import { isStripeDashboardUrl } from './labels.js';
import { parseTimestamp } from './meter.js';
import { exactMinor, minorInDigits } from './minor.js';
import { FACTS } from './proof.js';

// ISO-8601 with a zone, read as the engine reads it: Date.parse also takes "January 1, 2026" or a zoneless time, which
// Postgres would then read in its own time zone, so a period could be stored hours off and never match its earlier runs.
const iso = z.string().max(64).refine((v) => parseTimestamp(v) !== null, 'must be an ISO-8601 time with a time zone');
const text = (max: number) => z.string().max(max);
// A link is kept only when it points at the Stripe Dashboard: a report cannot send a reader anywhere else.
const evidence = z.object({ kind: text(40), ref: text(500), detail: text(2000), url: z.string().max(300).refine(isStripeDashboardUrl, 'must be a Stripe Dashboard link').optional() });
const discrepancy = z.object({
  id: z.string().regex(/^disc_[0-9a-f]{16}$/),
  category: text(40),
  confidence: z.enum(['confirmed', 'potential', 'investigate']),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  customer: text(200),
  period: z.object({ start: iso, end: iso }),
  title: text(1000),
  expected: text(100),
  actual: text(100),
  measure: z.enum(['units', 'amount_minor']),
  units: text(100).optional(),
  impact: z.object({
    amountMinor: z.number().int().nullable(),
    amount: z.string().max(100).nullable(),
    currency: text(10),
    direction: z.enum(['under_billed', 'over_billed', 'none', 'unknown']),
    method: text(2000),
    belowMinorUnit: z.boolean().optional(),
  }),
  evidence: z.array(evidence).max(50),
  notKnown: z.array(z.enum(FACTS)).max(FACTS.length).optional(),
  detectedAt: iso,
  status: z.enum(['open', 'investigating', 'resolved', 'ignored']),
  note: text(2000).optional(),
  dimension: z.object({ key: text(80), value: text(100) }).optional(),
  cause: text(120).optional(),
  group: z.string().regex(/^grp_[0-9a-f]{16}$/).optional(),
  customerName: text(200).optional(),
  recovery: z.object({ action: text(40), text: text(1000), deadline: iso.optional() }).optional(),
  resolution: z.object({
    kind: z.enum(['invoiced', 'credited', 'usage_corrected', 'written_off', 'not_an_issue']),
    recoveredMinor: z.number().int().min(0).optional(),
    settledMinor: z.number().int().optional(),
    reference: z.string().min(3).max(200).regex(/^[A-Za-z0-9_.:/-]+$/).optional(),
  }).optional(),
  reopened: z.object({ resolution: z.enum(['invoiced', 'credited', 'usage_corrected', 'written_off', 'not_an_issue']), reason: text(1000) }).optional(),
});
/**
 * A quantity as the hub will read it: a decimal string decimal.js parses to a finite number, no larger than 10^100
 * and no finer than 10^-100. The length alone does not bound it: `1e900000000` is eleven characters, and writing that
 * number out takes hundreds of millions, which is the memory of the whole process. Every number written out in full
 * within the 100 characters is inside the bound, and so is every exponent the engine writes for real usage.
 */
const quantity = z.string().max(100).refine((v) => { try { const d = new Decimal(v); return d.isFinite() && Math.abs(d.e) <= 100; } catch { return false; } }, 'must be a decimal number of at most 100 digits');
/**
 * A customer's totals for the period. The hub adds these up (the close, usage revenue, unusual usage) long after the
 * upload, in SQL and in code, so a value of the wrong kind stored here would break those pages and every later upload,
 * not only this one: each field the hub computes with is checked. Fields it does not know are kept as they are.
 */
const customerTotals = z.looseObject({
  customer: text(500),
  customerName: text(500).optional(),
  dimension: z.object({ key: text(80), value: text(100) }).optional(),
  plan: text(200).optional(),
  ledgerUsage: quantity,
  billedUsage: quantity.nullable(),
  billedSource: text(40).nullable().optional(),
  invoicedUsage: quantity.nullable(),
  expectedChargeMinor: z.number().int(),
  priceUnknown: z.boolean().optional(),
  invoicedTotalMinor: z.number().int().nullable(),
  otherInvoiceCurrencies: z.array(z.string().regex(/^[A-Za-z]{3}$/)).max(50).optional(),
  discrepancies: z.number().int().min(0).optional(),
});
const closeSchema = z.object({
  provider: text(40).optional(),
  closesAt: iso,
  graceSeconds: z.number().int().min(0).max(10 * 365 * 86_400),
  state: z.enum(['period_open', 'grace', 'closed']),
  fixable: z.array(z.object({
    id: z.string().regex(/^disc_[0-9a-f]{16}$/),
    customer: text(500),
    action: z.enum(['resend', 'cancel']),
    deadline: iso,
    confidence: z.enum(['confirmed', 'potential']),
    amountMinor: z.number().int().nullable(),
    cause: text(100).optional(),
  })).max(50_000),
  fixableUnderMinor: z.number().int().min(0),
  fixableOverMinor: z.number().int().min(0),
  notYetSent: z.object({ events: z.number().int().min(0), amountMinor: z.number().int() }),
  delivery: z.object({
    events: z.number().int().min(0),
    p50Seconds: z.number().int().min(0),
    p95Seconds: z.number().int().min(0),
    maxSeconds: z.number().int().min(0),
    slowest: z.array(z.object({ id: text(500), customer: text(500), seconds: z.number().int().min(0) })).max(10),
    afterClose: z.number().int().min(0),
  }).optional(),
  notes: z.array(text(2000)).max(20),
});
/** The close-window section of a report, as read. */
export type ReportCloseData = z.infer<typeof closeSchema>;

export const reportSchema = z.object({
  version: z.literal(1),
  generatedAt: iso,
  period: z.object({ start: iso, end: iso }),
  plan: text(200),
  currency: z.string().regex(/^[a-z]{3}$/),
  minorUnitDigits: z.number().int().min(0).max(6),
  sources: z.record(z.string(), text(500)),
  summary: z.object({
    customers: z.number().int(),
    ledgerRecords: z.number().int(),
    ledgerUnits: text(100),
    billedUnits: text(100).nullable(),
    discrepancies: z.number().int(),
    byConfidence: z.record(z.string(), z.number().int()),
    byCategory: z.record(z.string(), z.number().int()),
    confirmedUnderBilledMinor: z.number().int(),
    confirmedOverBilledMinor: z.number().int(),
    potentialUnderBilledMinor: z.number().int(),
    potentialOverBilledMinor: z.number().int(),
    investigateMinor: z.number().int(),
  }),
  customers: z.array(customerTotals).max(100_000),
  discrepancies: z.array(discrepancy).max(50_000),
  noLongerDetected: z.array(z.string()).max(50_000).default([]),
  newSincePrevious: z.array(z.string()).max(50_000).default([]),
  reopened: z.array(z.string()).max(50_000).optional(),
  warnings: z.array(text(2000)).max(1000),
  notChecked: z.array(text(2000)).max(100),
  /** Customers the run could not read or price in full: a finding of theirs missing from this report is not fixed. */
  partlyChecked: z.array(text(500)).max(100_000).optional(),
  /** Invoice lines the run read and did not compare, by the findings each would have: one missing here is not fixed. */
  notLookedAt: z.array(z.object({ customer: text(500), findings: z.array(z.string().regex(/^disc_[0-9a-f]{16}$/)).max(10) })).max(100_000).optional(),
  /**
   * Findings of a kind a run cannot always tell about (a scan's, of a meter that went silent or that no line bills) which
   * this one did look at, and does not find. One that is missing here and not found is not fixed.
   */
  lookedAtAgain: z.array(z.string().regex(/^disc_[0-9a-f]{16}$/)).max(200_000).optional(),
  compared: z.array(text(300)).max(20).default([]),
  unit: text(40).optional(),
  close: closeSchema.optional(),
  coverage: z.object({
    checks: z.array(z.object({ key: z.enum(['sent', 'counted', 'invoiced', 'close']), label: text(100), state: z.enum(['checked', 'partial', 'not_checked']), detail: text(1000) })).max(10),
    checked: z.number().int().min(0).max(10),
    partial: z.number().int().min(0).max(10),
    of: z.number().int().min(0).max(10),
  }).optional(),
});
/**
 * The same schema as JSON Schema (draft 2020-12), for a reader not written in TypeScript: `docs/report.schema.json`,
 * which a test keeps in step with this file (`npm run provenance`). It is the schema as a reader takes a report: a
 * field with a default is optional, and keys it does not name (`groups`, `audit`) are allowed. Three rules it cannot
 * say are left to this schema: a time must be ISO-8601 with a zone, an evidence link must be a Stripe Dashboard
 * address, and a customer's usage must be a decimal number of at most 100 digits.
 */
export function reportJsonSchema(): string {
  const { $schema, ...rest } = z.toJSONSchema(reportSchema, { io: 'input' }) as Record<string, unknown>;
  return `${JSON.stringify({
    $schema,
    title: 'Kirbege report, version 1',
    description: 'What `kirbege assure -o`, `--json` and `kirbege scan --json` write, and what the hub accepts. Generated from packages/core/src/report-schema.ts, which also says what a version 1 report may gain without a new version: read a value you do not know (a category, a cause, an evidence kind, a recovery action) by its name, and ignore a field you do not know.',
    ...rest,
  }, null, 2)}\n`;
}

/** A report as read: what `reportSchema` gives back, with unknown keys dropped and defaults filled in. */
export type ReportData = z.infer<typeof reportSchema>;
/** A report as written: what anything that produces one must build. */
export type ReportInput = z.input<typeof reportSchema>;

/**
 * The report's shape is written twice: as types (assurance.ts), which the engine builds, and as the schema above,
 * which checks what is read back. This line fails to compile when the engine's report stops fitting the schema (a
 * field the schema types differently, or a value it does not list), so the two cannot drift apart unnoticed.
 */
export const engineReportFitsSchema = (report: EngineReport): ReportInput => report;
/** The engine's report, with customer rows open to further fields as the schema's are (an interface has no index signature). */
type EngineReport = Omit<AssuranceReport, 'customers'> & { customers: (AssuranceReport['customers'][number] & Record<string, unknown>)[] };

/**
 * A report with its amounts in `digits` decimals of its currency. Null when one of them would have to be rounded.
 * The summary's totals are of the findings, so they are worked out again by whoever asks (findingTotals).
 */
export function reportInDigits(report: ReportData, digits: number): ReportData | null {
  const from = report.minorUnitDigits;
  if (from === digits) return report;
  let exact = true;
  const to = <T extends number | null | undefined>(minor: T): T => {
    if (minor === null || minor === undefined) return minor;
    const v = minorInDigits(minor, from, digits);
    if (v === null) exact = false;
    return (v ?? 0) as T;
  };
  // Where what is measured is an amount, what was expected and found are minor units too (or a currency's code).
  const measured = (v: string) => (/^-?\d+$/.test(v) ? String(to(exactMinor(v))) : v);
  const out: ReportData = {
    ...report,
    minorUnitDigits: digits,
    customers: report.customers.map((c) => ({ ...c, expectedChargeMinor: to(c.expectedChargeMinor), invoicedTotalMinor: to(c.invoicedTotalMinor) })),
    discrepancies: report.discrepancies.map((d) => ({
      ...d, impact: { ...d.impact, amountMinor: to(d.impact.amountMinor) },
      ...(d.measure === 'amount_minor' ? { expected: measured(d.expected), actual: measured(d.actual) } : {}),
      ...(d.resolution ? { resolution: { ...d.resolution, recoveredMinor: to(d.resolution.recoveredMinor), settledMinor: to(d.resolution.settledMinor) } } : {}),
    })),
    ...(report.close ? { close: {
      ...report.close, fixable: report.close.fixable.map((f) => ({ ...f, amountMinor: to(f.amountMinor) })),
      fixableUnderMinor: to(report.close.fixableUnderMinor), fixableOverMinor: to(report.close.fixableOverMinor),
      notYetSent: { ...report.close.notYetSent, amountMinor: to(report.close.notYetSent.amountMinor) },
    } } : {}),
  };
  return exact ? out : null;
}
