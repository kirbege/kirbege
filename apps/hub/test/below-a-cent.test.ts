/**
 * A finding worth less than a cent on its own has an amount of 0 and is not "no money": the customer's findings together
 * carry it (2026-12-17 review). Beside it, one that does cost nothing: its units fall within the allowance.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { closeWindow, parseLedger, reconcileRevenue } from '@kirbege/core';
import type { Db, Tx } from '../src/db.js';
import { sendWeeklyDigests } from '../src/digest.js';
import { nextStep, urgency } from '../src/views/parts.js';
import { BASE, silentLogger, startHub } from './helpers.js';

const NOW = new Date('2026-02-28T12:00:00Z');
const text = (page: string) => page.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ now: () => NOW }); }, 60_000);

/** February, still open: one event of `quantity` units was never sent, at 0.0005 a unit. */
function report(name: string, quantity: number, includedUnits?: string) {
  const rules = { provider: 'stripe', verified: true, maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
  const r = reconcileRevenue({
    period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, plan: { name: 'p', model: { currency: 'usd', ...(includedUnits ? { includedUnits } : {}), usage: { type: 'per_unit', unitPrice: '0.0005' } } }, aggregation: 'sum', detectedAt: NOW.toISOString(), rules,
    usage: parseLedger(`id,customer,quantity,timestamp\ne1,${name},100,2026-02-10T10:00:00Z\ne2,${name},${quantity},2026-02-26T10:00:00Z\n`, 'ledger.csv'),
    submitted: [{ id: 'e1', customer: name, quantity: '100', timestamp: '2026-02-10T10:00:00Z', status: 'counted', message: 'counted', ref: 'e1', receivedAt: '2026-02-10T10:00:00Z' }], submittedSource: 'send.jsonl',
    providerTotals: { [name]: '100' }, providerSource: 'stripe',
  });
  r.close = closeWindow(r, { rules, submitted: [], now: NOW });
  return r;
}

async function shown(name: string, r: ReturnType<typeof report>) {
  const b = await new hub.Browser().signIn(`owner@${name}.test`);
  const org = await b.setUp(name);
  expect((await hub.app.request(`${BASE}/api/v1/reports`, { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify(r) })).status).toBe(201);
  const [d] = r.discrepancies;
  return { list: text((await b.get(`${org.base}/discrepancies?active=1`)).text), one: text((await b.get(`${org.base}/discrepancies/${d!.id}`)).text) };
}

/** As a Postgres server gives a bigint: as text, where the embedded one gives a number. */
const asPostgres = (db: Db): Db => ({ ...db, system: db.system.bind(db), tenant: (org: string, f: (tx: Tx) => Promise<unknown>) => db.tenant(org, (tx) => f({ ...tx, query: async (sql: string, params?: unknown[]) =>
  (await tx.query<Record<string, unknown>>(sql, params)).map((row) => (typeof row.amount_minor === 'number' ? { ...row, amount_minor: String(row.amount_minor) } : row)) } as Tx)) }) as Db;
const digestTo = async (name: string) => {
  await hub.db.system((tx) => tx.query('update organizations set last_digest_at = null'));
  await sendWeeklyDigests(asPostgres(hub.db), hub.mailer, silentLogger, BASE, NOW);
  return hub.mailer.sent.filter((m) => m.to === `owner@${name}.test`).at(-1)!.text;
};

describe('a finding with an amount of 0', () => {
  it('worth less than a cent: said to be, on every page, and never "no money"', async () => {
    const r = report('acme', 1);
    expect(r.discrepancies.map((d) => [d.impact.amountMinor, d.impact.belowMinorUnit, d.recovery.action])).toEqual([[0, true, 'resend']]);
    const { list, one } = await shown('acme', r);
    for (const page of [list, one]) {
      expect(page).toContain('under 0.01 USD on its own');
      expect(page).not.toMatch(/no money|allowance or minimum/i);
    }
    expect(one).toContain("This customer's issues with this cause add up to the amount together, so do not close it as harmless.");
    expect(one).toContain('Priced with your plan, that is under 0.01 USD on its own');
  });

  it('that costs nothing: said so, as before', async () => {
    const r = report('bolt', 1, '1000');
    expect(r.discrepancies.map((d) => [d.impact.amountMinor, d.impact.belowMinorUnit])).toEqual([[0, undefined]]);
    const { list, one } = await shown('bolt', r);
    expect(one).toContain('No money changes hands here');
    expect(list.toLowerCase()).toContain('no money');
    for (const page of [list, one]) expect(page).not.toContain('on its own');
  });

  it('follows the newest report', async () => {
    const b = await new hub.Browser().signIn('owner@cove.test');
    const org = await b.setUp('cove');
    const [dear, cheap] = [report('cove', 1), report('cove', 1, '1000')];
    cheap.generatedAt = new Date(NOW.getTime() + 60_000).toISOString();
    expect(dear.discrepancies[0]!.id).toBe(cheap.discrepancies[0]!.id);
    for (const r of [dear, cheap]) expect((await hub.app.request(`${BASE}/api/v1/reports`, { method: 'POST', headers: { Authorization: `Bearer ${org.token}` }, body: JSON.stringify(r) })).status).toBe(201);
    expect(text((await b.get(`${org.base}/discrepancies/${dear.discrepancies[0]!.id}`)).text)).toContain('No money changes hands here');
  });

  it('is not "0.00 over-billed" in the weekly email', async () => {
    await shown('dune', report('dune', 10_000));
    const line = (mail: string) => mail.split('\n').find((l) => l.includes('send the usage'))!;
    expect(line(await digestTo('dune'))).toMatch(/send the usage \(5\.00 USD not billed, potential\)$/);
    expect(line(await digestTo('acme'))).toMatch(/send the usage \(under 0\.01 USD on its own\)$/);
    // (Nothing of theirs is worth acting on before a deadline.)
    expect(await digestTo('bolt')).not.toContain('send the usage');
  });

  it('once confirmed and past its invoice, is to settle with the others, not a setup problem', () => {
    const of = (below_minor_unit: boolean, amount_minor: string | null) => urgency({ status: 'open', still_detected: true, counted_in: null, confidence: 'confirmed', recovery_action: 'invoice_item', recovery_deadline: null, count_shown: true, below_minor_unit, period_end: new Date('2026-02-01T00:00:00Z'), amount_minor }, NOW)!.label;
    expect([of(true, '0'), of(false, '0'), of(false, null), of(true, '5')]).toEqual(['Counts together', 'No money', 'No money', 'After invoice close']);
    expect(nextStep({ recovery_action: 'invoice_item', confidence: 'confirmed' })).toBe('Bill by hand');
  });
});
