/**
 * A finding that is not confirmed, while the provider's count is known to be wrong: the command line writes its usage to
 * resend.jsonl, so the hub does not say to confirm it first (2026-12-16). What it is worth stays potential.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { closeWindow, FILES_SAY, parseLedger, reconcileRevenue, type AssuranceInput } from '@kirbege/core';
import { BASE, startHub } from './helpers.js';

const NOW = new Date('2026-02-28T12:00:00Z');
const text = (page: string) => page.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ now: () => NOW }); }, 60_000);

/** February, still open: e2 was never sent. `unit`: whether the send log shows that both sides count alike. */
function report(name: string, over: Partial<AssuranceInput> = {}) {
  const rules = { provider: 'stripe', verified: true, maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
  const sent = (id: string, timestamp: string) => ({ id, customer: name, quantity: '100', timestamp, status: 'counted' as const, message: 'counted', ref: id, receivedAt: timestamp });
  const submitted = [sent('e1', '2026-02-10T10:00:00Z'), sent('e3', '2026-02-27T10:00:00Z')];
  const r = reconcileRevenue({
    period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, aggregation: 'sum', detectedAt: NOW.toISOString(), rules, says: { usage: FILES_SAY.usage },
    usage: parseLedger(`id,customer,quantity,timestamp\ne1,${name},100,2026-02-10T10:00:00Z\ne2,${name},300,2026-02-11T10:00:00Z\ne3,${name},100,2026-02-27T10:00:00Z\n`, 'ledger.csv'),
    submitted, submittedSource: 'send.jsonl', providerTotals: { [name]: '200' }, providerSource: 'stripe', ...over,
  });
  r.close = closeWindow(r, { rules, submitted: [], now: NOW });
  return r;
}

describe('an event that was never sent, before any invoice', () => {
  const page = async (name: string, r: ReturnType<typeof report>, ...earlier: ReturnType<typeof report>[]) => {
    const b = await new hub.Browser().signIn(`owner@${name}.test`);
    const org = await b.setUp(name);
    for (const x of earlier) expect((await hub.app.request(`${BASE}/api/v1/reports`, { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify(x) })).status).toBe(201);
    const res = await hub.app.request(`${BASE}/api/v1/reports`, { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify(r) });
    expect(res.status).toBe(201);
    return { list: text((await b.get(`${org.base}/discrepancies?active=1`)).text), one: text((await b.get(`${org.base}/discrepancies/${r.discrepancies[0]!.id}`)).text), home: text((await b.get(org.base)).text) };
  };

  it('is potential, and to send now', async () => {
    const r = report('acme');
    expect(r.discrepancies.map((d) => [d.confidence, d.recovery.action, d.notKnown])).toEqual([['potential', 'resend', ['subscribed', 'discount', 'credit']]]);
    const { list, one, home } = await page('acme', r);
    expect(list).not.toContain('Confirm, then fix');
    expect(home).toContain('Send the usage');
    expect(one).toContain('not everything a confirmed amount needs is known');
    expect(one).toContain('Not known credit potential, not confirmed');
    expect(one).toContain('Estimated impact (potential)');
  });

  it('follows the newest report: one that can no longer show the count is wrong is to confirm first again', async () => {
    const doubted = report('cove');
    doubted.generatedAt = new Date(NOW.getTime() + 60_000).toISOString();
    for (const d of doubted.discrepancies) d.notKnown = ['unit', ...d.notKnown!];
    const { list, home } = await page('cove', doubted, report('cove'));
    expect(list).toContain('Confirm, then fix');
    expect(home).not.toContain('Send the usage');
  });

  it('one whose count may itself be read wrong is to confirm first', async () => {
    // Another customer's total in the records, with no time: which month it is from is not known.
    const r = report('bolt', { usage: parseLedger('id,customer,quantity,timestamp\ne1,bolt,100,\ne2,bolt,300,\n', 'ledger.csv') });
    expect(r.discrepancies.every((d) => d.confidence !== 'confirmed')).toBe(true);
    const { home } = await page('bolt', r);
    expect(home).not.toContain('Send the usage');
  });
});
