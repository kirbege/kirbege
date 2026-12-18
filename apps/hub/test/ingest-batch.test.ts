/** Set-based ingest: thousands of findings in one upload, across the 1,000-row chunks, stored exactly. */
import { beforeAll, describe, expect, it } from 'vitest';
import { parseLedger } from '@kirbege/core';
import { reconcileRevenue } from '../../../packages/core/test/known.js';
import { ingestReport } from '../src/reports.js';
import { startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub(); }, 60_000);

const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const N = 2500;
const report = (billed: number, generatedAt: string) => {
  const r = reconcileRevenue({
    period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan, aggregation: 'sum', detectedAt: '2026-02-03T00:00:00Z',
    usage: parseLedger(`customer,quantity,timestamp\n${Array.from({ length: N }, (_, i) => `cus_${i},100,2026-01-05T00:00:00Z`).join('\n')}\n`),
    providerTotals: Object.fromEntries(Array.from({ length: N }, (_, i) => [`cus_${i}`, String(billed)])),
  });
  return { ...r, generatedAt };
};

describe('ingest in sets', () => {
  it('stores 2,500 findings, then updates them all from a newer run, exactly', async () => {
    const org = await (await new hub.Browser().signIn('owner@batch.test')).setUp('Batch Co');
    const [{ id: projectId }] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects')) as [{ id: string }];
    const auth = { orgId: org.orgId, projectId, actor: { type: 'system' as const } };
    const first = report(40, '2026-02-03T00:00:00Z');
    expect(first.discrepancies).toHaveLength(N);
    const started = Date.now();
    const r1 = await ingestReport(hub.db, auth, JSON.stringify(first));
    expect(r1.newIds).toHaveLength(N);
    const stored = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; impact_minor: string | number; customer: string; evidence: unknown; recovery_text: string | null }>('select id, impact_minor, customer, evidence, recovery_text from discrepancies order by id'));
    expect(stored).toHaveLength(N);
    const byId = new Map(first.discrepancies.map((d) => [d.id, d]));
    for (const s of stored) {
      const d = byId.get(s.id)!;
      expect([Number(s.impact_minor), s.customer, s.evidence, s.recovery_text]).toEqual([d.impact.amountMinor, d.customer, d.evidence, d.recovery?.text ?? null]);
    }
    expect((await hub.db.tenant(org.orgId, (tx) => tx.query('select 1 from run_findings where run_id = $1', [r1.runId]))).length).toBe(N);

    const second = report(70, '2026-02-04T00:00:00Z');
    const r2 = await ingestReport(hub.db, auth, JSON.stringify(second));
    expect(r2.newIds).toEqual([]);
    const updated = await hub.db.tenant(org.orgId, (tx) => tx.query<{ impact_minor: string | number; last_run_id: string; still_detected: boolean }>('select impact_minor, last_run_id, still_detected from discrepancies'));
    expect(new Set(updated.map((u) => `${Number(u.impact_minor)}|${u.last_run_id}|${u.still_detected}`))).toEqual(new Set([`${second.discrepancies[0]!.impact.amountMinor}|${r2.runId}|true`]));
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);
});
