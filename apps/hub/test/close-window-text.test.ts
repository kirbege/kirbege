/**
 * What can still be put right before an invoice closes, said both ways: 50.00 not billed and 500.00 over-billed read as
 * "2 issues (50.00 USD not billed, confirmed)" on Home and on the reconciliation's page (2026-12-16 review).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

const NOW = new Date('2026-01-20T00:00:00Z');
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const closesAt = '2026-02-01T01:00:00Z';
const text = (page: string) => page.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ now: () => NOW }); }, 60_000);

async function pages(name: string, amounts: number[]) {
  const b = await new hub.Browser().signIn(`owner@${name}.test`);
  const org = await b.setUp(name);
  const found = amounts.map((amountMinor, i) => ({
    id: `disc_000000000000000${i}`, category: amountMinor > 0 ? 'missing_usage' : 'duplicate_usage', confidence: 'confirmed', severity: 'high', customer: `cus_${i}`, period, title: `t${i}`, expected: '10', actual: '0', measure: 'units', units: '10',
    impact: { amountMinor, amount: String(amountMinor / 100), currency: 'usd', direction: amountMinor > 0 ? 'under_billed' : 'over_billed', method: 'm' }, evidence: [], detectedAt: NOW.toISOString(), status: 'open',
    recovery: { action: amountMinor > 0 ? 'resend' : 'cancel', text: 's', deadline: closesAt },
  }));
  const sum = (sign: number) => amounts.filter((a) => a * sign > 0).reduce((s, a) => s + Math.abs(a), 0);
  const r = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify({
    version: 1, generatedAt: NOW.toISOString(), period, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: {}, customers: [], discrepancies: found, warnings: [], notChecked: [],
    close: { provider: 'stripe', closesAt, graceSeconds: 3600, state: 'period_open', notYetSent: { events: 0, units: '0', amountMinor: 0 }, notes: [], fixableUnderMinor: sum(1), fixableOverMinor: sum(-1),
      fixable: found.map((d) => ({ id: d.id, customer: d.customer, action: d.recovery.action, deadline: closesAt, confidence: 'confirmed', amountMinor: d.impact.amountMinor })) },
    summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '10', billedUnits: '0', discrepancies: 0, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  }) });
  expect(r.status, await r.clone().text()).toBe(201);
  const { runId } = (await r.json()) as { runId: string };
  return Promise.all(['', `/runs/${runId}`, '/reports'].map(async (path) => text((await b.get(`${org.base}${path}`)).text)));
}

describe('the invoice close, while it is open', () => {
  it('names what is not billed and what is over-billed, apart, wherever it gives an amount', async () => {
    const [home, run, reports] = await pages('bothways', [5_000, -50_000]);
    const both = '(50.00 USD not billed and 500.00 USD over-billed, confirmed)';
    expect(home).toContain(`2 issues ${both} can still be fixed the normal way until then`);
    expect(run).toContain(`2 issues could be fixed the normal way before then ${both}`);
    expect(reports).toContain(`2 issues can still be fixed the normal way ${both}.`);
  });

  it('one way only: that one', async () => {
    const [, run] = await pages('overonly', [-50_000]);
    expect(run).toContain('1 issue could be fixed the normal way before then (500.00 USD over-billed, confirmed)');
    const [, under] = await pages('underonly', [5_000]);
    expect(under).toContain('before then (50.00 USD not billed, confirmed)');
  });
});
