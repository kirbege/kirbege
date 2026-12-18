/**
 * A run that could not read a customer did not look at their findings again. They are not fixed: they stay open, in
 * every total, and Home does not call billing accounted for. Checked through the hosted scan, with Stripe refusing a
 * price or a meter, and through an uploaded reconciliation.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { applyPreviousReport, type AssuranceReport } from '@kirbege/core';
import type { FetchLike } from '@kirbege/stripe';
import { overview } from '../src/queries.js';
import { startHub } from './helpers.js';

const RK = 'rk_test_51FakeRestrictedKeyForHubTests0000000000abcd';
const JAN = 1767225600, FEB = 1769904000;
const text = (page: string) => page.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('the hosted scan', () => {
  /** One customer billed 1,000 units at 0.20; `counted` is what the meter says, `broken` the path Stripe refuses. */
  async function setUp(name: string) {
    const state = { broken: '', counted: 1500, at: new Date('2026-02-10T00:00:00Z') };
    const stripeFetch: FetchLike = async (url) => {
      const u = new URL(url);
      const reply = (body: unknown, status = 200) => ({ status, text: async () => JSON.stringify(body) }) as never;
      if (state.broken && u.pathname === state.broken) return reply({ error: { type: 'invalid_request_error', message: 'no permission' } }, 403);
      if (u.pathname === '/v1/invoices') return reply({ data: [{ id: 'in_a', customer: 'cus_a', currency: 'usd', status: 'paid', created: FEB + 3600, livemode: false, status_transitions: { finalized_at: FEB + 3600 },
        lines: { data: [{ id: 'il_a', amount: 20_000, quantity: 1000, period: { start: JAN, end: FEB }, pricing: { price_details: { price: 'price_1' } }, parent: { subscription_item_details: { proration: false } } }], has_more: false } }], has_more: false });
      if (u.pathname === '/v1/prices/price_1') return reply({ id: 'price_1', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '20', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } });
      if (u.pathname === '/v1/billing/meters/mtr_1') return reply({ id: 'mtr_1', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
      if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: state.counted }], has_more: false });
      return reply({ error: { message: 'not found' } }, 404);
    };
    const hub = await startHub({ encryptionKey: randomBytes(32), hostedScan: true, stripeFetch, now: () => state.at });
    const b = await new hub.Browser().signIn(`owner@${name}.test`);
    const org = await b.setUp(name);
    const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    const settings = `/o/${org.orgId}/settings/projects/${p!.id}`;
    expect((await b.post(`${settings}/stripe-key`, { key: RK })).res.status).toBe(303);
    const scan = async (day: string, broken = '') => {
      state.broken = broken;
      state.at = new Date(`2026-02-${day}T00:00:00Z`);
      await b.post(`${settings}/scan`, {});
      const o = await hub.db.tenant(org.orgId, (tx) => overview(tx, p!.id));
      return { open: o.open, confirmed: o.confirmedUnderMinor, home: text((await b.get(org.base)).text) };
    };
    return { state, scan };
  }

  it.each(['/v1/prices/price_1', '/v1/billing/meters/mtr_1'])('keeps a finding open while Stripe refuses %s, and closes it once the line is read and agrees', async (path) => {
    const { state, scan } = await setUp(`kept${path.length}`);
    expect(await scan('10')).toMatchObject({ open: 1, confirmed: 10_000 });
    const refused = await scan('11', path);
    expect(refused).toMatchObject({ open: 1, confirmed: 10_000 });
    expect(refused.home).not.toContain('Billing is accounted for');
    state.counted = 1000;
    const read = await scan('12');
    expect(read).toMatchObject({ open: 0, confirmed: 0 });
    expect(read.home).toContain('Billing is accounted for');
  });

  it('with no finding open, Home says that a customer could not be checked', async () => {
    const { state, scan } = await setUp('nothing');
    state.counted = 1000;
    expect((await scan('10')).home).toContain('Billing is accounted for');
    const { open, home } = await scan('11', '/v1/prices/price_1');
    expect(open).toBe(0);
    expect(home).not.toContain('Billing is accounted for');
    expect(home).toContain('No open issue was found, but 1 customer could not be checked in full.');
  });
});

describe('an uploaded reconciliation', () => {
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const disc = (n: number, customer: string) => ({
    id: `disc_00000000000000f${n}`, category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer, period, title: `t${n}`, expected: '10', actual: '0', measure: 'units', units: '10',
    impact: { amountMinor: 100, amount: '1.00', currency: 'usd', direction: 'under_billed', method: 'm' }, evidence: [], detectedAt: '2026-02-02T00:00:00Z', status: 'open',
  });
  const report = (day: string, discrepancies: unknown[], partlyChecked?: string[]) => ({
    version: 1, generatedAt: `2026-02-${day}T00:00:00Z`, period, plan: 'p', currency: 'usd', minorUnitDigits: 2, sources: {}, customers: [], discrepancies, warnings: [], notChecked: [], ...(partlyChecked ? { partlyChecked } : {}),
    summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '10', billedUnits: '0', discrepancies: 0, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  });
  async function company(name: string) {
    const hub = await startHub({ now: () => new Date('2026-02-10T00:00:00Z') });
    const b = await new hub.Browser().signIn(`owner@${name}.test`);
    const org = await b.setUp(name);
    const upload = async (day: string, discrepancies: unknown[], partlyChecked?: string[]) => {
      const r = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify(report(day, discrepancies, partlyChecked)) });
      expect(r.status).toBe(201);
      return (await r.json()) as { noLongerDetected: number };
    };
    const open = async () => (await hub.db.tenant(org.orgId, (tx) => tx.query<{ customer: string }>('select customer from discrepancies where still_detected order by customer'))).map((x) => x.customer);
    return { hub, org, upload, open };
  }

  it('keeps the findings of the customers it names, in their currency and period, and retires the others', async () => {
    const { upload, open } = await company('uploaded');
    await upload('02', [disc(1, 'acme'), disc(2, 'bolt')]);
    expect(await open()).toEqual(['acme', 'bolt']);
    expect((await upload('03', [], ['acme'])).noLongerDetected).toBe(1);
    expect(await open()).toEqual(['acme']);
    expect((await upload('04', [])).noLongerDetected).toBe(1);
    expect(await open()).toEqual([]);
  });

  it('the command line is told whose each finding is, so its own report says the same: not looked at again, not gone', async () => {
    // Before: the statuses named no customer, and a run that uploads wrote "no longer detected" for a finding the hub
    // kept open (2026-12-16 code review).
    const { hub, org, upload, open } = await company('told');
    await upload('02', [disc(1, 'acme'), disc(2, 'bolt')]);
    const statuses = (await (await hub.api(org.token, `/api/v1/statuses?start=${period.start}&end=${period.end}`)).json()) as AssuranceReport;
    expect(statuses.discrepancies.map((d) => [d.id, d.customer]).sort()).toEqual([[disc(1, 'acme').id, 'acme'], [disc(2, 'bolt').id, 'bolt']]);
    // The next run could not read acme in full, and finds nothing.
    const told = applyPreviousReport(report('03', [], ['acme']) as unknown as AssuranceReport, statuses);
    expect(told.noLongerDetected).toEqual([disc(2, 'bolt').id]);
    expect(told.warnings.join('\n')).toContain(`1 earlier finding was not looked at again, because this run could not read or price the customer in full: ${disc(1, 'acme').id} (acme)`);
    await upload('03', [], ['acme']);
    expect(await open()).toEqual(['acme']);
  });
});
