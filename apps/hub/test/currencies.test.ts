/**
 * A project can hold findings in several currencies: a Stripe scan uploads a report for each, and a company can have a
 * plan in each. No total may add two together, an amount is written with its own currency's decimals, and a report in
 * one says nothing about findings in another. (2026-12-15 review: an empty report in dollars marked every euro finding
 * as fixed, and 1,234 yen in a project in dollars was written as 12.34.)
 */
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { StripeClient, scanStripe, scanToReports, type FetchLike } from '../../../packages/stripe/src/index.js';
import { sendWeeklyDigests } from '../src/digest.js';
import { sinceLastRun } from '../src/workspace.js';
import { silentLogger } from '../src/log.js';
import { causes, customerDetail, customers, overview, trend } from '../src/queries.js';
import { closeSummary } from '../src/close.js';
import { usageRevenueWatched } from '../src/usage-revenue.js';
import { applyPreviousReport, type AssuranceReport } from '../../../packages/core/src/index.js';
import { reconcileRevenue } from '../../../packages/core/test/known.js';
import { NO_THRESHOLD } from '../src/totals.js';
import { setMateriality } from '../src/orgs.js';
import { startHub } from './helpers.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const NOW = new Date('2026-02-10T00:00:00Z');
interface D { id: string; customer?: string; confidence?: string; minor: number }
const DIGITS: Record<string, number> = { usd: 2, eur: 2, jpy: 0 };
const disc = (currency: string, { id, customer = 'cus_x', confidence = 'confirmed', minor }: D) => ({
  id: `disc_${id.padStart(16, '0')}`, category: minor > 0 ? 'missing_usage' : 'duplicate_usage', cause: minor > 0 ? 'never_sent' : 'counted_twice', group: minor > 0 ? 'grp_0000000000000001' : 'grp_0000000000000002', confidence, severity: 'high', customer, period,
  title: `Finding ${id}`, expected: '10', actual: '0', measure: 'units', units: '10',
  impact: { amountMinor: minor, amount: String(minor / 10 ** DIGITS[currency]!), currency, direction: minor > 0 ? 'under_billed' : 'over_billed', method: 'm' },
  evidence: [], detectedAt: '2026-02-08T00:00:00Z', status: 'open', recovery: { action: minor > 0 ? 'invoice_item' : 'credit', text: 's', ...(minor > 0 ? { deadline: '2026-02-14T00:00:00Z' } : {}) },
});
const report = (currency: string, findings: D[], over: Record<string, unknown> = {}) => JSON.stringify({
  version: 1, generatedAt: '2026-02-09T00:00:00Z', period, plan: 'p', currency, minorUnitDigits: DIGITS[currency], sources: {},
  summary: { customers: 1, ledgerRecords: 1, ledgerUnits: '10', billedUnits: '0', discrepancies: findings.length, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  customers: [], discrepancies: findings.map((f) => disc(currency, f)), noLongerDetected: [], newSincePrevious: [], warnings: [], notChecked: [], compared: [], ...over,
});
// Dollars, euros and yen: any sum across them is a number that is in no single one.
const USD: D[] = [{ id: 'a1', minor: 10_000 }, { id: 'a2', minor: -3_000 }, { id: 'a3', minor: 700, confidence: 'potential' }, { id: 'a4', minor: 200 }];
const EUR: D[] = [{ id: 'e1', minor: 4_100 }, { id: 'e2', minor: -1_300 }, { id: 'e3', minor: 500, confidence: 'potential', customer: 'cus_eu' }];
const JPY: D[] = [{ id: 'b1', minor: 1_234 }];

let hub: Awaited<ReturnType<typeof startHub>>;
beforeAll(async () => { hub = await startHub({ now: () => NOW }); }, 60_000);
const upload = async (token: string, body: string) => {
  const r = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body, headers: { Authorization: `Bearer ${token}` } });
  expect(r.status, await r.clone().text()).toBe(201);
};
const text = (page: string) => page.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');

async function company(name: string, order = [USD, EUR, JPY]) {
  const b = await new hub.Browser().signIn(`owner@${name}.test`);
  const org = await b.setUp(name);
  for (const set of order) await upload(org.token, report(set === USD ? 'usd' : set === EUR ? 'eur' : 'jpy', set));
  const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
  return { b, org, projectId: p!.id, read: <T>(f: (tx: Parameters<Parameters<typeof hub.db.tenant>[1]>[0]) => Promise<T>) => hub.db.tenant(org.orgId, f) };
}

describe('a project with findings in dollars, euros and yen', () => {
  let c: Awaited<ReturnType<typeof company>>;
  beforeAll(async () => { c = await company('three'); });
  const eur = { currency: 'eur', digits: 2, open: 3, recoveredMinor: 0, confirmedUnderMinor: 4_100, confirmedOverMinor: 1_300, potentialUnderMinor: 500, potentialOverMinor: 0 };
  const jpy = { currency: 'jpy', digits: 0, open: 1, recoveredMinor: 0, confirmedUnderMinor: 1_234, confirmedOverMinor: 0, potentialUnderMinor: 0, potentialOverMinor: 0 };
  const usd = { confirmedUnderMinor: 10_200, confirmedOverMinor: 3_000, potentialUnderMinor: 700, potentialOverMinor: 0 };

  it('adds up only the project\'s currency, and gives the others apart', async () => {
    const o = await c.read((tx) => overview(tx, c.projectId));
    expect(o).toMatchObject({ currency: 'usd', minorUnitDigits: 2, open: 8, ...usd });
    expect(o.others).toEqual([eur, jpy]);
  });

  it('shows the same totals whichever currency was uploaded last in a scan', async () => {
    const other = await company('order', [USD, JPY, EUR]);
    expect(await other.read((tx) => overview(tx, other.projectId))).toMatchObject({ currency: 'usd', ...usd });
  });

  it('keeps causes, customers, periods and the close page apart the same way', async () => {
    const byCause = await c.read((tx) => causes(tx, c.projectId, { active: true }));
    const sent = byCause.find((g) => g.cause === 'never_sent')!;
    expect(sent.amounts.map((a) => [a.currency, a.digits, a.confirmed_under, a.potential_under])).toEqual([['usd', 2, 10_200, 700], ['eur', 2, 4_100, 500], ['jpy', 0, 1_234, 0]]);
    const list = await c.read((tx) => customers(tx, c.projectId));
    expect(list.others).toEqual([eur, jpy]);
    const x = await c.read((tx) => customerDetail(tx, c.projectId, 'cus_x'));
    expect(x).toMatchObject({ currency: 'usd', ...usd });
    expect(x.others.map((o) => [o.currency, o.confirmedUnderMinor, o.confirmedOverMinor])).toEqual([['eur', 4_100, 1_300], ['jpy', 1_234, 0]]);
    expect(await c.read((tx) => customerDetail(tx, c.projectId, 'cus_eu'))).toMatchObject({ currency: 'eur', potentialUnderMinor: 500, others: [] });
    expect((await c.read((tx) => trend(tx, c.projectId))).map((t) => [Number(t.found), Number(t.over)])).toEqual([[10_200, 3_000]]);
    const s = (await c.read((tx) => closeSummary(tx, c.projectId, { start: new Date(period.start), end: new Date(period.end) }, NOW, NO_THRESHOLD)))!;
    expect(s).toMatchObject({ currency: 'usd', others: [eur, jpy], found: { underMinor: 10_200, overMinor: 3_000 }, open: { count: 8, confirmedCount: 6, ...usd } });
    expect(s.ageing.reduce((t, a) => t + a.count, 0)).toBe(8);
    expect(s.ageing.reduce((t, a) => t + a.confirmedUnderMinor, 0)).toBe(10_200);
    expect(s.byCustomer.find((r) => r.customer === 'cus_x')).toMatchObject({ open: 7, confirmedUnderMinor: 10_200, confirmedOverMinor: 3_000 });
  });

  it('writes every amount on every page with its own currency and decimals, and says what is open beside the totals', async () => {
    const note = /Also open in EUR, JPY, and not in the amounts here: 41\.00 EUR not billed and 13\.00 EUR over-billed, confirmed; 5\.00 EUR not billed, potential \(3 open issues\)\. 1,?234 JPY not billed, confirmed \(1 open issue\)\./;
    for (const [path, noted] of [['', true], ['/reports', true], ['/customers', true], ['/close', true], ['/discrepancies?active=1', false], ['/discrepancies?active=1&view=causes', false]] as const) {
      const t = text((await c.b.get(`${c.org.base}${path}`)).text);
      // 102 + 41 (+ 12.34), 30 + 13; yen with two decimals, or called dollars or euros.
      expect(t, path).not.toMatch(/143\.00|155\.34|43\.00|12\.34|1,?234 (USD|EUR)|41\.00 USD|13\.00 USD/);
      if (noted) expect(t, path).toMatch(note);
    }
    const customer = text((await c.b.get(`${c.org.base}/customers/cus_x`)).text);
    expect(customer).toContain('Also open in EUR, JPY');
    expect(customer).not.toMatch(/143\.00|43\.00|12\.34/);
    const list = text((await c.b.get(`${c.org.base}/discrepancies?active=1`)).text);
    expect(list).toContain('41.00 EUR');
    expect(list).toMatch(/1,?234 JPY/);
    expect(text((await c.b.get(`${c.org.base}/discrepancies/disc_00000000000000b1`)).text)).toMatch(/1,?234 JPY/);
  });

  it('Home gives what each issue to act on first is worth, with its own currency\'s decimals', async () => {
    const page = (await c.b.get(c.org.base)).text;
    const worth = [...page.matchAll(/<div class="pr-money">([\s\S]*?)<\/div>/g)].map((m) => text(m[1]!).trim());
    expect(worth).toHaveLength(6);
    for (const w of worth) expect(w).toMatch(/^[\d,]+(\.\d\d)? (USD|EUR|JPY) (not billed|over-billed)$/);
    expect(worth).toContain('100.00 USD not billed');
    expect(worth).toContain('41.00 EUR not billed');
    expect(worth.filter((w) => /^1,?234 JPY not billed$/.test(w))).toHaveLength(1);
  });

  it('says what was recovered in another currency, with nothing open in it too', async () => {
    const o = await company('recovered');
    const settle = (id: string) => o.b.post(`${o.org.base}/discrepancies/disc_${id.padStart(16, '0')}/status`, { status: 'recovered', resolution: 'invoiced', reference: 'in_fix', recovered: '', note: '' });
    expect((await settle('e1')).res.status).toBe(303);
    expect((await settle('b1')).res.status).toBe(303);
    const home = text((await o.b.get(o.org.base)).text);
    expect(home).toContain('None yet'); // in dollars
    expect(home).toMatch(/Also open in EUR, JPY, and not in the amounts here: 13\.00 EUR over-billed, confirmed; 5\.00 EUR not billed, potential \(2 open issues\); 41\.00 EUR recovered\. 1,?234 JPY recovered\./);
    expect(text((await o.b.get(`${o.org.base}/customers/cus_x`)).text)).toMatch(/41\.00 EUR recovered/);
  });

  it('Home links each confirmed amount to exactly the issues that add up to it', async () => {
    const o = await company('links', []);
    // 70.00 to credit, 50.00 that can still be cancelled before the invoice closes, and 30.00 not billed.
    const body = JSON.parse(report('usd', [{ id: 'c1', minor: -7_000 }, { id: 'c2', minor: -5_000 }, { id: 'c3', minor: 3_000 }])) as { discrepancies: { id: string; recovery: Record<string, string> }[] };
    body.discrepancies[1]!.recovery = { action: 'cancel', text: 's', deadline: '2026-02-14T00:00:00Z' };
    await upload(o.org.token, JSON.stringify(body));
    const home = (await o.b.get(o.org.base)).text;
    for (const [label, amount, ids] of [['over-billed', '120.00 USD', ['c1', 'c2']], ['not billed', '30.00 USD', ['c3']]] as const) {
      const [, href, shown] = new RegExp(`Confirmed, ${label}</dt><dd><a class="figure-value[^"]*" href="([^"]+)">([^<]+)<`).exec(home)!;
      expect(shown).toBe(amount);
      const list = (await o.b.get(href!.replace(/&amp;/g, '&'))).text;
      expect([...new Set([...list.matchAll(/\/discrepancies\/(disc_[0-9a-f]{16})"/g)].map((m) => m[1]))].sort()).toEqual(ids.map((i) => `disc_${i.padStart(16, '0')}`));
    }
  });

  it('exports and the API do too', async () => {
    const csv = (await c.b.get(`${c.org.base}/discrepancies.csv`)).text;
    expect(csv).toMatch(/disc_00000000000000b1,.*,1234,jpy,/);
    expect(csv).toMatch(/disc_00000000000000e1,.*,41\.00,eur,/);
    const charges = (await c.b.get(`${c.org.base}/charges.csv`)).text;
    expect(charges).toMatch(/,1234,JPY,/);
    expect(charges).not.toContain('12.34');
    expect((await c.b.get(`${c.org.base}/close.csv?period=${encodeURIComponent(`${new Date(period.start).toISOString()}/${new Date(period.end).toISOString()}`)}`)).text).toContain('Open in other currencies');
    const { data } = (await (await hub.api(c.org.token, '/api/v1/discrepancies?limit=100')).json()) as { data: { id: string; impactMinor: number; currency: string; minorUnitDigits: number }[] };
    expect(data.find((d) => d.id === 'disc_00000000000000b1')).toMatchObject({ impactMinor: 1_234, currency: 'jpy', minorUnitDigits: 0 });
    expect(data.find((d) => d.id === 'disc_00000000000000a1')).toMatchObject({ currency: 'usd', minorUnitDigits: 2 });
    expect(await (await hub.api(c.org.token, '/api/v1/discrepancies/disc_00000000000000b1')).json()).toMatchObject({ minorUnitDigits: 0 });
    const grouped = (await (await hub.api(c.org.token, '/api/v1/causes')).json()) as { data: { cause: string; currency: string; minorUnitDigits: number; confirmedUnderMinor: number }[] };
    expect(grouped.data.filter((g) => g.cause === 'never_sent').map((g) => [g.currency, g.minorUnitDigits, g.confirmedUnderMinor])).toEqual([['usd', 2, 10_200], ['eur', 2, 4_100], ['jpy', 0, 1_234]]);
  });

  it('the weekly digest lists each currency, over-billing with under-billing', async () => {
    hub.mailer.sent.length = 0;
    await hub.db.system((tx) => tx.query('update organizations set last_digest_at = null'));
    await sendWeeklyDigests(hub.db, hub.mailer, silentLogger, 'http://hub.test', new Date('2026-02-09T09:00:00Z'));
    const mail = hub.mailer.sent.find((m) => m.subject === 'Kirbege weekly: three')!.text;
    expect(mail).toMatch(/New confirmed issues this week: 6 \(102\.00 USD not billed, 30\.00 USD over-billed; 41\.00 EUR not billed, 13\.00 EUR over-billed; 1,?234 JPY not billed\)/);
    expect(mail).toMatch(/Still open, confirmed: 102\.00 USD not billed, 30\.00 USD over-billed; 41\.00 EUR not billed, 13\.00 EUR over-billed; 1,?234 JPY not billed/);
    expect(mail).not.toMatch(/143\.00|43\.00|12\.34/);
    expect(mail).toMatch(/2026-02-14: .*\(100\.00 USD not billed\)/);
    expect(mail).toMatch(/2026-02-14: .*\(41\.00 EUR not billed\)/);
  });

  it('a recovered amount is typed in the finding\'s own currency', async () => {
    const own = await company('typed');
    const post = (id: string, recovered: string) => own.b.post(`${own.org.base}/discrepancies/${id}/status`, { status: 'resolved', resolution: 'invoiced', reference: 'in_1', recovered, note: '' });
    expect((await post('disc_00000000000000b1', '1234')).res.status).toBe(303);
    const [row] = await own.read((tx) => tx.query<{ status: string; recovered_minor: string }>("select status, recovered_minor from discrepancies where id = 'disc_00000000000000b1'"));
    expect([row!.status, Number(row!.recovered_minor)]).toEqual(['resolved', 1_234]);
    expect((await own.read((tx) => overview(tx, own.projectId))).recoveredMinor).toBe(0);
  });
});

describe('the materiality threshold is an amount in one currency', () => {
  it('folds and accepts issues in that one only, and keeps it when another is uploaded last', async () => {
    const c = await company('threshold');
    const settings = `/o/${c.org.orgId}/settings`;
    expect((await c.b.post(`${settings}/projects/${c.projectId}/materiality`, { amount: '50' })).res.status).toBe(303);
    const rule = () => c.read((tx) => tx.query<{ materiality_minor: string; materiality_currency: string }>('select materiality_minor, materiality_currency from projects'));
    expect((await rule())[0]).toMatchObject({ materiality_currency: 'usd' });
    const list = text((await c.b.get(`${c.org.base}/discrepancies?active=1`)).text);
    expect(list).toContain('under 50.00 USD each');
    // 2.00, 7.00 and 30.00 dollars fold; 41.00 euros and 1,234 yen are not under 50.00 dollars.
    for (const id of ['a2', 'a3', 'a4']) expect(list).not.toContain(`Finding ${id}`);
    for (const id of ['a1', 'e1', 'e2', 'b1']) expect(list).toContain(`Finding ${id}`);
    expect((await c.b.post(`${settings}/projects/${c.projectId}/auto-accept`, { on: '1' })).res.status).toBe(303);
    const accepted = () => c.read((tx) => tx.query<{ id: string }>("select id from discrepancies where accepted_by_rule order by id"));
    // Not 2.00 dollars from a cause that adds up to 102.00 of them, nor anything in euros or yen.
    const first = (await accepted()).map((r) => r.id.slice(-2));
    expect(first).toEqual(['a2']);
    // The project's newest upload is now in yen: nothing is accepted or reopened by it.
    await upload(c.org.token, report('jpy', JPY, { generatedAt: '2026-02-09T12:00:00Z' }));
    expect((await accepted()).map((r) => r.id.slice(-2))).toEqual(first);
    expect((await rule()).map((r) => [Number(r.materiality_minor), r.materiality_currency])).toEqual([[5_000, 'usd']]);
    expect(text((await c.b.get(`${settings}/rules`)).text)).toContain('Only issues in USD');
  });

  it('set before the first run, it is the amount that was typed, in that run\'s currency (2026-12-16 review)', async () => {
    const CURRENCIES: [cur: string, digits: number, typed: string, stored: number, below: number][] = [
      ['jpy', 0, '2500', 2_500, 2_499], ['jpy', 0, '25.50', 26, 25], ['kwd', 3, '25', 25_000, 24_999], ['usd', 2, '25.50', 2_550, 2_549],
    ];
    for (const [i, [cur, digits, typed, stored, below]] of CURRENCIES.entries()) {
      const c = await company(`early-${i}`, []);
      const post = (path: string, form: Record<string, string>) => c.b.post(`/o/${c.org.orgId}/settings/projects/${c.projectId}/${path}`, form);
      expect((await post('materiality', { amount: typed })).res.status).toBe(303);
      expect((await post('auto-accept', { on: '1' })).res.status).toBe(303);
      const found = [['f1', below], ['f2', stored]] as const;
      await upload(c.org.token, report(cur, [], { minorUnitDigits: digits, customers: [], discrepancies: found.map(([id, minor]) => ({ ...disc(cur, { id, minor }), group: `grp_00000000000000${id}` })) }));
      const rows = await c.read((tx) => tx.query<{ id: string; accepted_by_rule: boolean; status_note: string | null }>('select id, accepted_by_rule, status_note from discrepancies order by id'));
      expect(rows.map((r) => r.accepted_by_rule), `${typed} ${cur}`).toEqual([true, false]);
      const [p] = await c.read((tx) => tx.query<{ m: string; cur: string }>('select materiality_minor::text as m, materiality_currency as cur from projects'));
      expect([Number(p!.m), p!.cur]).toEqual([stored, cur]);
    }
  });

  it('typed on a page from before the first run, and sent after it: still the amount that was typed', async () => {
    const c = await company('early-race', [JPY]);
    const [m] = await c.read((tx) => tx.query<{ user_id: string }>('select user_id from memberships limit 1'));
    await setMateriality(hub.db, c.org.orgId, m!.user_id, c.projectId, 250_000n, 2);
    expect(await c.read((tx) => tx.query('select materiality_minor::int as minor, materiality_currency as currency from projects'))).toEqual([{ minor: 2_500, currency: 'jpy' }]);
  });

  it('a sign-off with a confirmed issue open in another currency needs a note, whatever the threshold', async () => {
    const c = await company('signoff', [USD, EUR]);
    await c.b.post(`/o/${c.org.orgId}/settings/projects/${c.projectId}/materiality`, { amount: '5000' });
    const key = `${new Date(period.start).toISOString()}/${new Date(period.end).toISOString()}`;
    const r = await c.b.post(`${c.org.base}/close/sign-off`, { period: key, note: '' });
    expect(r.res.status).toBe(400);
  });
});

describe('a report says nothing about findings in another currency', () => {
  const detected = async (c: Awaited<ReturnType<typeof company>>) => Object.fromEntries((await c.read((tx) => tx.query<{ id: string; still_detected: boolean }>('select id, still_detected from discrepancies'))).map((r) => [r.id.slice(-2), r.still_detected]));

  it('an upload retires only what is in its own', async () => {
    const c = await company('retire');
    await upload(c.org.token, report('usd', [USD[0]!], { generatedAt: '2026-02-09T06:00:00Z' }));
    expect(await detected(c)).toEqual({ a1: true, a2: false, a3: false, a4: false, e1: true, e2: true, e3: true, b1: true });
    await upload(c.org.token, report('eur', [], { generatedAt: '2026-02-09T07:00:00Z' }));
    expect(await detected(c)).toMatchObject({ a1: true, e1: false, e2: false, e3: false, b1: true });
  });

  it('a run in one is compared with the run before it in the same one', async () => {
    const c = await company('since');
    const since = () => c.read(async (tx) => sinceLastRun(tx, c.projectId, (await overview(tx, c.projectId)).lastRun!));
    // Three uploads, one for each currency: one reconciliation, and the first.
    expect(await since()).toEqual({ previousAt: null, gone: 0 });
    await upload(c.org.token, report('eur', [], { generatedAt: '2026-02-09T06:00:00Z' }));
    await upload(c.org.token, report('usd', USD.slice(0, 2), { generatedAt: '2026-02-09T06:00:00Z' }));
    // Two dollar findings are gone since the dollar run before, not five with the euro ones.
    expect((await since()).gone).toBe(2);
  });
});

describe('a hosted scan of an account billing in two currencies', () => {
  const JAN = 1767225600, FEB = 1769904000;
  /** USD and EUR customers, each metered at 20 a unit; the meter counted 1,300 for both. */
  const stripe = (state: { usd: number; eur: number; eurStatus?: string; max?: number }): FetchLike => async (url) => {
    const u = new URL(url);
    const reply = (b: unknown, status = 200) => ({ status, text: async () => JSON.stringify(b) }) as never;
    const inv = (id: string, currency: 'usd' | 'eur', created: number) => ({ id, customer: `cus_${currency}`, currency, status: currency === 'eur' ? state.eurStatus ?? 'paid' : 'paid', created, livemode: false, status_transitions: { finalized_at: created },
      lines: { data: [{ id: `il_${id}`, amount: 1, quantity: state[currency], period: { start: JAN, end: FEB }, pricing: { price_details: { price: `p_${currency}` } } }], has_more: false } });
    if (u.pathname === '/v1/invoices') return reply({ data: [inv('in_usd', 'usd', FEB + 7_200), inv('in_eur', 'eur', FEB + 3_600)], has_more: false });
    const price = /\/v1\/prices\/p_(usd|eur)$/.exec(u.pathname);
    if (price) return reply({ id: `p_${price[1]}`, active: true, currency: price[1], type: 'recurring', billing_scheme: 'per_unit', unit_amount_decimal: '20', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_1' } });
    if (u.pathname === '/v1/billing/meters/mtr_1') return reply({ id: 'mtr_1', event_name: 'api', status: 'active', default_aggregation: { formula: 'sum' } });
    if (u.pathname.endsWith('/event_summaries')) return reply({ data: [{ id: 's', aggregated_value: 1300 }], has_more: false });
    return reply({ error: { message: 'no' } }, 404);
  };
  const scanned = async (name: string, state: Parameters<typeof stripe>[0], extra = {}) => {
    let at = NOW;
    const h = await startHub({ encryptionKey: randomBytes(32), hostedScan: true, stripeFetch: stripe(state), now: () => at, ...extra });
    const b = await new h.Browser().signIn(`owner@${name}.test`);
    const org = await b.setUp(name);
    const [p] = await h.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
    await b.post(`/o/${org.orgId}/settings/projects/${p!.id}/stripe-key`, { key: 'rk_test_51FakeRestrictedKeyForHubTests0000000000abcd' });
    return {
      scan: async () => { await b.post(`/o/${org.orgId}/settings/projects/${p!.id}/scan`, {}); at = new Date(at.getTime() + 86_400_000); },
      open: async () => (await h.db.tenant(org.orgId, (tx) => tx.query<{ currency: string; still_detected: boolean }>('select currency, still_detected from discrepancies order by currency'))).map((r) => [r.currency, r.still_detected]),
    };
  };

  it('a finding fixed in one is retired by that one\'s report, and the other stays', async () => {
    const state = { usd: 800, eur: 1050 };
    const s = await scanned('hosted', state);
    await s.scan();
    expect(await s.open()).toEqual([['eur', true], ['usd', true]]);
    state.eur = 1300;
    await s.scan();
    expect(await s.open()).toEqual([['eur', false], ['usd', true]]);
    state.usd = 1300;
    await s.scan();
    expect(await s.open()).toEqual([['eur', false], ['usd', false]]);
  });

  it('so is one on an invoice that was voided', async () => {
    const state: Parameters<typeof stripe>[0] = { usd: 800, eur: 1050 };
    const s = await scanned('voided', state);
    await s.scan();
    state.eurStatus = 'void';
    await s.scan();
    expect(await s.open()).toEqual([['eur', false], ['usd', true]]);
  });

  it('a scan that stops at its invoice limit covers only what it read', async () => {
    const r = await scanStripe(new StripeClient('rk_test_51FakeRestrictedKeyForHubTests0000000000abcd', { fetch: stripe({ usd: 800, eur: 1050 }) }), { now: NOW, days: 95, maxInvoices: 1 });
    expect(r).toMatchObject({ capped: true, scannedFrom: new Date((FEB + 7_200) * 1000).toISOString().replace('.000', ''), currencies: ['usd'] });
    expect(scanToReports(r, NOW.toISOString()).map((x) => [x.currency, x.discrepancies.length])).toEqual([['usd', 1]]);
  });
});

describe('one currency written with different decimals (2026-12-16 review)', () => {
  const february = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
  const customer = (expectedChargeMinor: number, invoicedTotalMinor: number) => ({ customer: 'cus_x', ledgerUsage: '1', billedUsage: '1', invoicedUsage: '1', expectedChargeMinor, invoicedTotalMinor });
  // January: 1,000 units at 5 yen, written with two decimals. February: 60 units at 5 yen, with none.
  const jan = report('jpy', [{ id: 'd1', minor: 500_000 }], { minorUnitDigits: 2, customers: [customer(500_000, 0)] });
  const feb = report('jpy', [], { period: february, discrepancies: [{ ...disc('jpy', { id: 'd2', minor: 300 }), period: february }], customers: [customer(300, 0)], close: { closesAt: '2026-03-02T00:00:00Z', graceSeconds: 0, state: 'grace', fixable: [{ id: 'disc_00000000000000d2', customer: 'cus_x', action: 'resend', deadline: '2026-03-01T00:00:00Z', confidence: 'confirmed', amountMinor: 300 }], fixableUnderMinor: 300, fixableOverMinor: 0, notYetSent: { events: 0, amountMinor: 0 }, notes: [] } });
  const findings = async (c: Awaited<ReturnType<typeof company>>) => c.read((tx) => tx.query<{ id: string; impact_minor: string }>('select id, impact_minor::text from discrepancies order by id'));

  it('5,000 and 300 yen are 5,300, whichever came first (before: 500,300)', async () => {
    const a = await company('digits-a', []);
    for (const r of [jan, feb]) await upload(a.org.token, r);
    expect(await findings(a)).toEqual([{ id: 'disc_00000000000000d1', impact_minor: '500000' }, { id: 'disc_00000000000000d2', impact_minor: '30000' }]);
    expect(await a.read((tx) => overview(tx, a.projectId))).toMatchObject({ currency: 'jpy', minorUnitDigits: 2, confirmedUnderMinor: 530_000 });
    expect(await a.read((tx) => closeSummary(tx, a.projectId, { start: new Date(february.start), end: new Date(february.end) }, NOW, NO_THRESHOLD))).toMatchObject({ digits: 2, expectedMinor: 30_000, open: { confirmedUnderMinor: 30_000 } });
    const [run] = await a.read((tx) => tx.query<{ close: { fixableUnderMinor: number; fixable: { amountMinor: number }[] }; summary: { confirmedUnderBilledMinor: number } }>('select close, summary from runs where period_start = $1', [february.start]));
    expect([run!.close.fixableUnderMinor, run!.close.fixable[0]!.amountMinor, run!.summary.confirmedUnderBilledMinor]).toEqual([30_000, 30_000, 30_000]);

    const b = await company('digits-b', []);
    for (const r of [feb, jan]) await upload(b.org.token, r);
    expect(await findings(b)).toEqual([{ id: 'disc_00000000000000d1', impact_minor: '5000' }, { id: 'disc_00000000000000d2', impact_minor: '300' }]);
    const page = text((await b.b.get(`${b.org.base}/discrepancies/disc_00000000000000d1`)).text);
    expect(page).toContain('5,000 JPY');
    expect(page).not.toContain('500,000 JPY');
  });

  it('an amount that would have to be rounded is refused, and nothing of the report is kept', async () => {
    const c = await company('digits-c', []);
    await upload(c.org.token, feb);
    const r = await hub.app.request('http://hub.test/api/v1/reports', { method: 'POST', body: report('jpy', [{ id: 'd3', minor: 150 }], { minorUnitDigits: 2 }), headers: { Authorization: `Bearer ${c.org.token}` } });
    expect([r.status, await r.text()]).toEqual([400, expect.stringContaining("This report writes JPY with 2 decimals and this project's earlier ones with 0")]);
    expect(await findings(c)).toHaveLength(1);
    // Another currency in the project has its own.
    await upload(c.org.token, report('usd', [{ id: 'd4', minor: 150 }]));
  });

  it('what was recovered goes back to the command line with its decimals, and is read in the report\'s own', async () => {
    const c = await company('digits-d', []);
    await upload(c.org.token, jan);
    const settled = JSON.parse(feb) as { discrepancies: Record<string, unknown>[] };
    settled.discrepancies[0] = { ...settled.discrepancies[0], status: 'resolved', resolution: { kind: 'invoiced', recoveredMinor: 300, reference: 'in_1' } };
    await upload(c.org.token, JSON.stringify(settled));
    const statuses = await (await hub.api(c.org.token, `/api/v1/statuses?start=${february.start}&end=${february.end}`)).json() as AssuranceReport;
    expect(statuses.discrepancies[0]!.resolution).toEqual({ kind: 'invoiced', recoveredMinor: 30_000, settledMinor: 30_000, minorUnitDigits: 2, reference: 'in_1' });
    expect(applyPreviousReport(JSON.parse(feb) as AssuranceReport, statuses).discrepancies[0]!.resolution).toEqual({ kind: 'invoiced', recoveredMinor: 300, settledMinor: 300, reference: 'in_1' });
  });

  it('usage revenue of two projects is added in one scale, and compared with the band in cents', async () => {
    const c = await company('digits-e', []);
    const [{ id: second }] = await c.read((tx) => tx.query<{ id: string }>("insert into projects (id, org_id, name, slug) values (gen_random_uuid(), $1, 'Two', 'two') returning id", [c.org.orgId])) as [{ id: string }];
    for (const [project, digits, minor] of [[c.projectId, 2, 12_000_000], [second, 4, 1_200_000_000]] as const) {
      await c.read((tx) => tx.query(`insert into runs (id, org_id, project_id, content_hash, period_start, period_end, currency, minor_unit_digits, generated_at, plan, customers, summary, sources, warnings, not_checked)
        values (gen_random_uuid(), $1, $2, md5(random()::text), '2026-01-01', '2026-02-01', 'usd', $3, '2026-02-01', 'p', $4, '{}', '{}', '[]', '[]')`, [c.org.orgId, project, digits, JSON.stringify([{ customer: 'a', ledgerUsage: '1', expectedChargeMinor: minor }])]));
    }
    // 120,000.00 and 120,000.0000 dollars in January: 240,000, and 80,000 a month over three.
    const u = await c.read((tx) => usageRevenueWatched(tx, 'starter', NOW));
    expect(u.months).toEqual([{ month: '2026-01', currency: 'usd', minorUnitDigits: 4, expectedMinor: 2_400_000_000n }]);
    expect([u.averageUsdMinor, u.monthsAbove]).toEqual([8_000_000n, 1]);
  });
});

describe('a customer invoiced in another currency than the plan (2026-12-16 review)', () => {
  it('was not invoiced 0.00: the total is left out, the currency named, and no difference counted', async () => {
    const plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
    const usage = ['only', 'both', 'fine'].map((customer) => ({ id: customer, customer, quantity: '1000', timestamp: '2026-01-10T00:00:00Z' }));
    const inv = (customer: string, currency: string, amountMinor: number) => ({ id: `in_${customer}_${currency}`, customer, period, currency, status: 'paid', source: 'i', totalMinor: amountMinor, lines: [{ id: 'l', kind: 'usage' as const, quantity: '1000', amountMinor }] });
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage, detectedAt: '2026-02-09T00:00:00Z', rules: { provider: 'stripe' }, invoicesSource: 'i', invoices: [inv('only', 'eur', 10_000), inv('both', 'eur', 9_000), inv('both', 'usd', 1_000), inv('fine', 'usd', 9_000)] });
    expect(r.customers.map((c) => [c.customer, c.invoicedTotalMinor, c.otherInvoiceCurrencies])).toEqual([['both', 1_000, ['eur']], ['fine', 9_000, undefined], ['only', null, ['eur']]]);
    const c = await company('abroad', []);
    await upload(c.org.token, JSON.stringify(r));
    const s = (await c.read((tx) => closeSummary(tx, c.projectId, { start: new Date(period.start), end: new Date(period.end) }, NOW, NO_THRESHOLD)))!;
    expect(s).toMatchObject({ customers: 3, invoicedCustomers: 2, otherCurrencyCustomers: 2, expectedMinor: 30_000, invoicedMinor: 10_000, differences: { lessMinor: 1_000, lessCustomers: 1, moreMinor: 0, moreCustomers: 0 } });
    const page = text((await c.b.get(`${c.org.base}/close`)).text);
    expect(page).toContain('2 customers were invoiced in another currency than USD');
    expect(page).toContain('only 100.00 in EUR');
    expect(page).toContain('both 100.00 10.00 and in EUR');
    const list = await c.read((tx) => customers(tx, c.projectId, { sort: 'difference', dir: 'asc' }));
    expect(list!.rows.map((x) => x.customer)[0]).toBe('fine');
    for (const path of ['customers', 'customers/only']) expect(text((await c.b.get(`${c.org.base}/${path}`)).text), path).toContain('in EUR');
    const csv = (await c.b.get(`${c.org.base}/close.csv?preamble=0&period=${encodeURIComponent(`${period.start}/${period.end}`)}`)).text.split('\n');

    expect(csv.filter((l) => /,(only|both|fine),/.test(l)).map((l) => l.split(',').slice(3, 9).join(',')).sort()).toEqual(['both,,100.00,10.00,,', 'fine,,100.00,90.00,10.00,0.00', 'only,,100.00,,,']);
  });
});

describe('the hub\'s sources', () => {
  it('add up amounts in one place only (src/totals.ts)', () => {
    const dir = join(__dirname, '../src');
    const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && f !== 'totals.ts');
    expect(files.length).toBeGreaterThan(40);
    const summed = files.filter((f) => /sum\s*\(\s*(abs\s*\(\s*)?(\w+\.)?(impact_minor|recovered_minor)/i.test(readFileSync(join(dir, f), 'utf8')));
    expect(summed).toEqual([]);
  });
});
