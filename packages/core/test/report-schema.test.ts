/**
 * The report schema (version 1), defined once in core: what the engine writes fits it, and the rules for changing a
 * report without a new version hold. The hub reads uploads with this same schema (apps/hub/src/reports.ts).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { closeWindow, coverageOf, findingTotals, METER_PROFILES, parseLedger, reportJsonSchema, reportSchema, type AssuranceReport, type ReportInput } from '../src/index.js';
import { reconcileRevenue, reconcileRevenueByDimension } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T12:00:00Z';
const plan = { name: 'per-unit', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const usage = parseLedger(['id,customer,quantity,timestamp,model', `a1,cus_a,500,${T},small`, `a2,cus_b,40,${T},small`, `a3,cus_b,9,${T},new-model`].join('\n'), 'usage.csv');

function engineReport(): AssuranceReport {
  const r = reconcileRevenue({ period, aggregation: 'sum', detectedAt: '2026-02-02T00:00:00Z', plan, usage, providerTotals: { cus_a: '450', cus_b: '49' }, providerSource: 'provider.csv' });
  const rules = { provider: 'stripe' as const, maxEventAgeDays: METER_PROFILES.stripe.maxEventAgeDays ?? 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
  r.close = closeWindow(r, { rules, now: new Date('2026-02-01T00:30:00Z') });
  r.coverage = coverageOf(r);
  return r;
}
/** A report as it travels: JSON, as the CLI writes it and an upload carries it. */
const wire = (r: unknown) => JSON.parse(JSON.stringify(r)) as ReportInput & Record<string, unknown>;
/** What a reader keeps: everything but the groups, which are rebuilt from each finding's own `group` and `cause`. */
const kept = (r: unknown) => { const { groups: _g, ...rest } = wire(r); return rest; };

describe('reportSchema: what Kirbege writes', () => {
  it('reads a report from the engine back as written, close window and coverage included', () => {
    const r = engineReport();
    expect(r.discrepancies.length).toBeGreaterThan(0);
    expect(r.groups?.length).toBeGreaterThan(0);
    expect(reportSchema.parse(wire(r))).toEqual(kept(r));
  });

  it('reads a report split by a pricing dimension, with a finding for a value that has no plan', () => {
    const r = reconcileRevenueByDimension({ period, aggregation: 'sum', detectedAt: '2026-02-02T00:00:00Z', usage, dimension: { key: 'model', plans: { small: plan } }, providerTotals: { small: { cus_a: '450', cus_b: '40' } } });
    expect(r.discrepancies.map((d) => d.category).sort()).toEqual(['missing_usage', 'unpriced_usage']);
    expect(reportSchema.parse(wire(r))).toEqual(kept(r));
  });
});

describe('reportSchema: what may change within version 1', () => {
  const base = () => wire(engineReport());

  it('takes a new source, category, cause, kind of evidence and recovery action: all are free text', () => {
    const r = base();
    r.sources = { ...r.sources, upstream: 'Anthropic usage report, March 2026' };
    r.discrepancies[0] = { ...r.discrepancies[0]!, category: 'a_category_added_later', cause: 'a_cause_added_later', evidence: [{ kind: 'upstream_total', ref: 'usage report', detail: 'counted 500' }], recovery: { action: 'an_action_added_later', text: 'Do it.' } };
    const read = reportSchema.parse(r);
    expect(read.sources.upstream).toBe('Anthropic usage report, March 2026');
    expect(read.discrepancies[0]).toMatchObject({ category: 'a_category_added_later', cause: 'a_cause_added_later', evidence: [{ kind: 'upstream_total' }], recovery: { action: 'an_action_added_later' } });
  });

  it('keeps a field it does not know on a customer row, and drops one anywhere else without refusing the report', () => {
    const r = base();
    (r.customers[0] as Record<string, unknown>).upstreamUsage = '500';
    r.addedLater = { any: 'thing' };
    (r.discrepancies[0] as Record<string, unknown>).addedLater = true;
    const read = reportSchema.parse(r);
    expect(read.customers[0]).toMatchObject({ upstreamUsage: '500' });
    expect(read).not.toHaveProperty('addedLater');
    expect(read.discrepancies[0]).not.toHaveProperty('addedLater');
  });

  it('refuses a value outside a closed list: readers must know it first', () => {
    const change = (f: (r: ReturnType<typeof base>) => void) => { const r = base(); f(r); return reportSchema.safeParse(r).success; };
    expect(change(() => {})).toBe(true);
    expect(change((r) => { (r.discrepancies[0] as { confidence: string }).confidence = 'likely'; })).toBe(false);
    expect(change((r) => { (r.discrepancies[0] as { measure: string }).measure = 'tokens'; })).toBe(false);
    expect(change((r) => { (r.discrepancies[0]!.impact as { direction: string }).direction = 'sideways'; })).toBe(false);
    expect(change((r) => { (r.coverage!.checks[0] as { key: string }).key = 'upstream'; })).toBe(false);
  });

  it('refuses another version, a missing field and a field of another type', () => {
    expect(reportSchema.safeParse({ ...base(), version: 2 }).success).toBe(false);
    const { warnings: _w, ...without } = base();
    expect(reportSchema.safeParse(without).success).toBe(false);
    expect(reportSchema.safeParse({ ...base(), minorUnitDigits: '2' }).success).toBe(false);
  });

  it('keeps a link only when it points at the Stripe Dashboard', () => {
    const withUrl = (url: string) => { const r = base(); r.discrepancies[0] = { ...r.discrepancies[0]!, evidence: [{ kind: 'invoice', ref: 'in_1', detail: 'billed 10', url }] }; return reportSchema.safeParse(r).success; };
    expect(withUrl('https://dashboard.stripe.com/test/invoices/in_1')).toBe(true);
    expect(withUrl('https://example.com/invoices/in_1')).toBe(false);
  });
});

describe('findingTotals', () => {
  const f = (confidence: 'confirmed' | 'potential' | 'investigate', category: string, amountMinor: number | null) => ({ confidence, category, impact: { amountMinor } });

  it('keeps confirmed, potential and investigate apart, and counts what is not priced in no amount', () => {
    expect(findingTotals([
      f('confirmed', 'missing_usage', 500), f('confirmed', 'duplicate_usage', -200), f('confirmed', 'identifier_mismatch', 0),
      f('potential', 'missing_usage', 70), f('potential', 'pricing', -30),
      f('investigate', 'unexplained_difference', 900), f('investigate', 'unexplained_difference', -100), f('investigate', 'unpriced_usage', null),
    ])).toEqual({
      discrepancies: 8,
      byConfidence: { confirmed: 3, potential: 2, investigate: 3 },
      byCategory: { missing_usage: 2, duplicate_usage: 1, identifier_mismatch: 1, pricing: 1, unexplained_difference: 2, unpriced_usage: 1 },
      confirmedUnderBilledMinor: 500, confirmedOverBilledMinor: 200,
      potentialUnderBilledMinor: 70, potentialOverBilledMinor: 30,
      investigateMinor: 1000,
    });
  });

  it('is what the engine puts in a report\'s summary', () => {
    const r = engineReport();
    expect(r.summary).toMatchObject(findingTotals(r.discrepancies));
  });
});

describe('docs/report.schema.json: the schema for readers not written in TypeScript', () => {
  const FILE = join(__dirname, '../../../docs/report.schema.json');

  it('is the schema as generated (run `npm run provenance` after changing the schema)', () => {
    const want = reportJsonSchema();
    if (process.env.UPDATE_PROVENANCE) writeFileSync(FILE, want);
    expect(readFileSync(FILE, 'utf8')).toBe(want);
  });

  it('says what a report must hold, keeps the closed lists closed, and lets a report carry fields it does not name', () => {
    const doc = JSON.parse(readFileSync(FILE, 'utf8')) as { $schema: string; required: string[]; additionalProperties?: unknown; properties: Record<string, { const?: unknown; items?: { properties: Record<string, { enum?: string[]; pattern?: string }> } }> };
    expect(doc.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(doc.properties.version!.const).toBe(1);
    // What every report holds. The lists with a default (noLongerDetected, newSincePrevious, compared) may be left out.
    expect(doc.required).toEqual(['version', 'generatedAt', 'period', 'plan', 'currency', 'minorUnitDigits', 'sources', 'summary', 'customers', 'discrepancies', 'warnings', 'notChecked']);
    const finding = doc.properties.discrepancies!.items!.properties;
    expect(finding.confidence!.enum).toEqual(['confirmed', 'potential', 'investigate']);
    expect(finding.id!.pattern).toBe('^disc_[0-9a-f]{16}$');
    // Free text, so a new category does not need a new version.
    expect(finding.category!.enum).toBeUndefined();
    // A report file also carries `groups` and `audit`, which no reader needs: the schema must not refuse them.
    expect(doc.additionalProperties).toBeUndefined();
  });
});
