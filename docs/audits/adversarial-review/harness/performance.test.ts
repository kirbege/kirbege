/**
 * Scale measurements (audit, 2026-12-06). Numbers are printed as PERF lines for PERFORMANCE_RELIABILITY.md; the
 * assertions are only sanity bounds on a developer laptop.
 */
import { describe, expect, it } from 'vitest';
import { reconcileRevenue, submittedFromRecording, parseTestFile, type RecordedEvent } from '@kirbege/core';
import { startHub } from '../../../../apps/hub/test/helpers.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe' }, plans: { flat: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } } });
const plan = { name: 'flat', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const ts = (i: number) => new Date(Date.UTC(2026, 0, 1) + (i % (30 * 86400)) * 1000).toISOString().replace('.000Z', 'Z');

describe('PERF', () => {
  for (const n of [100_000, 500_000]) {
    it(`engine: ${n} ledger events, 2,000 customers, recording with 1% dropped`, () => {
      const usage = Array.from({ length: n }, (_, i) => ({ id: `e${i}`, customer: `cus_${i % 2000}`, quantity: '1', timestamp: ts(i) }));
      const rec: RecordedEvent[] = usage.filter((_, i) => i % 100 !== 0).map((r) => ({ id: r.id, customer: r.customer, eventName: 'api', quantity: r.quantity, timestamp: r.timestamp, receivedAt: r.timestamp }));
      const heap0 = process.memoryUsage().heapUsed;
      const t0 = performance.now();
      const submitted = submittedFromRecording(file, rec, period, 'rec');
      const t1 = performance.now();
      const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage, submitted, detectedAt: '2026-02-10T00:00:00Z' });
      const t2 = performance.now();
      const heap = (process.memoryUsage().heapUsed - heap0) / 1024 / 1024;
      console.log(`PERF engine n=${n}: model ${Math.round(t1 - t0)} ms, reconcile ${Math.round(t2 - t1)} ms, findings ${r.discrepancies.length}, heap +${Math.round(heap)} MB`);
      expect(r.discrepancies.length).toBe(n / 100);
    }, 600_000);
  }

  it('hub: ingest a report with 20,000 findings, then the same project with 20,000 updated', async () => {
    const hub = await startHub();
    const b = await new hub.Browser().signIn('perf@p.example');
    const s = await b.setUp('Perf');
    const discs = (k: number, conf: string) => Array.from({ length: 20_000 }, (_, i) => ({
      id: `disc_${i.toString(16).padStart(16, '0')}`, category: 'missing_usage', confidence: conf, severity: 'high', customer: `cus_${i % 2000}`, period,
      title: `finding ${i} run ${k}`, expected: '1', actual: '0', measure: 'units', units: '1', impact: { amountMinor: 10, amount: '0.10', currency: 'usd', direction: 'under_billed', method: 'm' },
      evidence: [{ kind: 'ledger', ref: `e${i}`, detail: 'x'.repeat(20) }], detectedAt: '2026-02-02T00:00:00Z', status: 'open',
    }));
    const body = (k: number, conf: string) => JSON.stringify({ version: 1, generatedAt: `2026-02-0${k}T00:00:00Z`, period, plan: 'flat', currency: 'usd', minorUnitDigits: 2, sources: {}, summary: { customers: 2000, ledgerRecords: 1, ledgerUnits: '1', billedUnits: null, discrepancies: 20_000, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 }, customers: [], discrepancies: discs(k, conf), warnings: [], notChecked: [] });
    for (const [k, conf] of [[2, 'confirmed'], [3, 'potential']] as const) {
      const payload = body(k, conf);
      const t0 = performance.now();
      const res = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body: payload, headers: { Authorization: `Bearer ${s.token}` } });
      console.log(`PERF hub ingest run ${k}: HTTP ${res.status}, ${(payload.length / 1024 / 1024).toFixed(1)} MB, ${Math.round(performance.now() - t0)} ms (PGlite)`);
      expect(res.status).toBe(201);
    }
    const t0 = performance.now();
    const page = await b.get(`${s.base}/discrepancies`);
    console.log(`PERF hub findings page: HTTP ${page.res.status}, ${Math.round(performance.now() - t0)} ms, ${(page.text.length / 1024).toFixed(0)} KB`);
  }, 600_000);
});
