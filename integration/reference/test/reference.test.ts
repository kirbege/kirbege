/**
 * End to end: every scenario through the applications, the billing pipeline, the simulated Stripe account and
 * `kirbege assure`, scored against the oracle.
 *
 * Without REF_QUESTDB_URL the QuestDB workload goes to the in-memory stand-in (this runs in `npm test`); with it
 * (`npm run test:reference` sets it), to the real QuestDB container. The outcomes must be the same either way.
 *
 * Hard rules hold for every scenario (no false positive, nothing but GET reaching the provider, every detection with
 * the right customer, amount and evidence). What each fault is detected as is pinned in expected-outcomes.json, so a
 * change in Kirbege's detection, better or worse, fails here until the baseline is updated on purpose:
 *   UPDATE_REFERENCE=1 npm run test:reference
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { CONTRACT } from '../src/contract.js';
import { SCENARIOS } from '../src/faults.js';
import { METERS } from '../src/model.js';
import { Q, sumQ } from '../src/oracle/rational.js';
import { runSuite, type SuiteResult } from '../src/suite.js';
import { generateWorkload } from '../src/workloads.js';

const QUESTDB = process.env.REF_QUESTDB_URL;
const OUT = process.env.REF_REPORT_DIR ?? mkdtempSync(join(tmpdir(), 'bc-reference-'));
const BASELINE = join(import.meta.dirname, '..', 'expected-outcomes.json');

let r: SuiteResult;
beforeAll(async () => { r = await runSuite({ outDir: OUT, ...(QUESTDB ? { questdbUrl: QUESTDB } : {}) }); }, 300_000);

const scenario = (id: string) => r.report.scenarios.find((s) => s.id === id)!;

describe(`reference workloads (QuestDB: ${QUESTDB ? 'container' : 'in-memory stand-in'})`, () => {
  it('generates the same workload from the same seed', () => {
    const a = JSON.stringify(generateWorkload(r.workload.seed));
    expect(a).toBe(JSON.stringify(r.workload));
    expect(JSON.stringify(generateWorkload(r.workload.seed + 1))).not.toBe(a);
  });

  it('gives every usage event the required fields', () => {
    for (const e of r.workload.bus) {
      expect(e.eventId).toMatch(/^evt_(ph|tr|qd)_[0-9a-f]{16}$/);
      expect(e.customerId).toMatch(/^acct_/);
      expect(METERS).toContain(e.eventType);
      expect(e.quantity).toMatch(/^\d+(\.\d+)?$/);
      expect(Date.parse(e.timestamp)).not.toBeNaN();
      expect(['posthog', 'triggerdev', 'questdb']).toContain(e.sourceApp);
      expect(e.idempotencyKey.length).toBeGreaterThan(0);
    }
    expect(new Set(r.workload.bus.map((e) => e.eventId)).size).toBe(r.workload.bus.length);
  });

  it('reads back from the applications exactly the billable usage the oracle counts', () => {
    // The source adapters and the oracle read different copies; they must agree per customer and meter.
    for (const [customer, meters] of r.truth.byCustomer) {
      for (const [meter, t] of meters) {
        const rows = r.stack.exports[CONTRACT[meter].source].rows.filter((x) => x.customer === customer && x.event_type === meter && x.billable && x.timestamp >= '2026-11-01' && x.timestamp < '2026-12-01');
        expect(sumQ(rows.map((x) => Q.parse(x.quantity))).toDecimal(), `${customer} ${meter}`).toBe(t.units.toDecimal());
      }
    }
    expect(r.stack.exports.posthog.duplicatesSuppressed).toBeGreaterThan(0);
    expect(r.stack.exports.questdb.notes).toEqual([]);
    expect(r.stack.questdbLoad.rows).toBe(r.workload.questdb.batches.reduce((s, b) => s + b.rows, 0));
  });

  it('the fault-free control bills exactly what the oracle expects, and Kirbege finds nothing', () => {
    const clean = scenario('clean');
    expect(clean.money.invoicedRevenueMinor).toBe(clean.money.expectedRevenueMinor);
    expect(clean.money).toMatchObject({ underBilledMinor: 0, overBilledMinor: 0, incorrectAmounts: 0 });
    expect(clean.events.processed).toBe(clean.events.billableUsage);
    expect(clean.kirbege.findings).toBe(0);
  });

  it('every fault scenario actually breaks the billing (the fault took effect)', () => {
    for (const s of r.report.scenarios.filter((x) => x.faults.length > 0)) {
      expect(s.money.underBilledMinor + s.money.overBilledMinor, s.id).toBeGreaterThan(0);
    }
  });

  it('reports no false positives in any scenario', () => {
    const fps = r.report.scenarios.flatMap((s) => s.assessment.falsePositives.map((f) => `${s.id}: ${f.meter} ${f.category} ${f.customer} ${f.title}`));
    expect(fps).toEqual([]);
  });

  it.each(SCENARIOS.filter((s) => s.faults.length > 0).map((s) => s.id))('%s: every detection names the right customer, amount and evidence', (id) => {
    for (const d of scenario(id).assessment.defects.filter((x) => x.detected)) {
      expect(d.customerOk, `${id}/${d.fault} customer`).toBe(true);
      expect(d.amountOk, `${id}/${d.fault} amount: expected ${JSON.stringify(d.expectedImpactMinor)}, reported ${JSON.stringify(d.reportedImpactMinor)}`).toBe(true);
      expect(d.evidenceOk, `${id}/${d.fault} evidence`).toBe(true);
    }
  });

  it('the combined scenario detects what the single-fault scenarios detect', () => {
    const single = Object.fromEntries(r.report.scenarios.filter((s) => s.faults.length === 1).map((s) => [s.id, s.assessment.defects[0]!.detected]));
    const combined = Object.fromEntries(scenario('combined').assessment.defects.map((d) => [d.fault, d.detected]));
    expect(combined).toEqual(single);
  });

  it('sends nothing but GET to the billing provider', () => {
    expect(r.report.providerWrites).toBe(0);
  });

  it('matches the recorded outcomes (expected-outcomes.json)', () => {
    const outcomes = {
      note: 'What Kirbege detects for each injected fault, pinned. Regenerate on purpose: UPDATE_REFERENCE=1 npm run test:reference.',
      seed: r.workload.seed,
      expectedRevenueMinor: r.report.oracle.expectedRevenueMinor,
      events: r.report.oracle.emissions,
      scenarios: Object.fromEntries(r.report.scenarios.map((s) => [s.id, {
        findings: s.kirbege.findings,
        falsePositives: s.assessment.falsePositives.length,
        simulatedUnderBilledMinor: s.money.underBilledMinor,
        simulatedOverBilledMinor: s.money.overBilledMinor,
        defects: Object.fromEntries(s.assessment.defects.map((d) => [d.fault, {
          detected: d.detected, as: [...new Set(d.findings.map((f) => `${f.category} (${f.confidence})`))].sort(),
          customer: d.customerOk, amount: d.amountOk, confidence: d.confidenceOk, evidence: d.evidenceOk,
          expectedImpactMinor: d.expectedImpactMinor,
        }])),
      }])),
    };
    if (process.env.UPDATE_REFERENCE) writeFileSync(BASELINE, JSON.stringify(outcomes, null, 2) + '\n');
    expect(outcomes).toEqual(JSON.parse(readFileSync(BASELINE, 'utf8')));
  });
});
