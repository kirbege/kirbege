/**
 * Made-up projects where what is open is known, because the project was made from it. Each customer has one to three
 * invoice lines that bill too little (the third customer's: too much). A Stripe scan finds what each line lacks; a reconciliation finds what the customer's
 * records hold beyond all of them, in one finding or two. Reports arrive in any order, some late, with amounts that grow,
 * shrink and go away; people bill or credit, write off,
 * dismiss, correct and reopen; and the retention purge runs.
 *
 * After every step, for every customer and on every page that says it:
 *   - what is open is no more than the larger of what the two kinds of report find, less what was decided already;
 *   - with nothing decided, it is all of it, once;
 *   - what is recovered is no more than people recorded, and with what is open no more than was ever found;
 *   - deleting what is past its retention never makes more of it open.
 * Reviews in 2026-12 found one order of events at a time that broke one of these; the orders are drawn here (2026-12-17).
 */
import { restId } from '@kirbege/core';
import { beforeAll, expect, it } from 'vitest';
import { seeds } from '../../../vitest.generated.js';
import { closeSummary } from '../src/close.js';
import { uuid } from '../src/crypto.js';
import { createOrganization, purgeExpired } from '../src/orgs.js';
import { customerDetail, overview, setStatus, type StatusChange } from '../src/queries.js';
import { ingestReport } from '../src/reports.js';
import { NO_THRESHOLD, SCAN_PLAN } from '../src/totals.js';
import { startHub } from './helpers.js';

const january = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const DAY = 86_400_000;
const money = (minor: number) => (minor / 100).toFixed(2);
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);

function random(seed: number) {
  let a = seed * 0x9e3779b1;
  const next = () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { chance: (p: number) => next() < p, pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]! };
}

/** This one is billed too much. */
const OVER = (customer: string) => customer === 'c';

interface Found { id: string; customer: string; minor: number; lines: string[] }
const report = (scan: boolean, at: Date, findings: Found[]) => JSON.stringify({
  version: 1, generatedAt: at.toISOString(), period: scan ? { start: new Date(at.getTime() - 95 * DAY).toISOString(), end: at.toISOString() } : january,
  plan: scan ? SCAN_PLAN : 'std', currency: 'usd', minorUnitDigits: 2, sources: {}, customers: [], groups: [], noLongerDetected: [], newSincePrevious: [], warnings: [], notChecked: [], compared: [],
  summary: { customers: 0, ledgerRecords: 1, ledgerUnits: '10', billedUnits: null, discrepancies: findings.length, byConfidence: {}, byCategory: {}, confirmedUnderBilledMinor: 0, confirmedOverBilledMinor: 0, potentialUnderBilledMinor: 0, potentialOverBilledMinor: 0, investigateMinor: 0 },
  discrepancies: findings.map((f) => ({
    id: f.id, category: 'invoice_quantity', cause: 'invoice_quantity', confidence: 'confirmed', severity: 'high', customer: f.customer, period: january, title: f.id, expected: OVER(f.customer) ? '0' : String(f.minor), actual: OVER(f.customer) ? String(f.minor) : '0', measure: 'units', units: String(f.minor),
    impact: { amountMinor: OVER(f.customer) ? -f.minor : f.minor, amount: money(OVER(f.customer) ? -f.minor : f.minor), currency: 'usd', direction: OVER(f.customer) ? 'over_billed' : 'under_billed', method: 'm' }, evidence: f.lines.map((ref) => ({ kind: 'invoice', ref, detail: 'line' })), detectedAt: at.toISOString(), status: 'open',
  })),
});

let hub: Awaited<ReturnType<typeof startHub>>;
let clock = new Date('2026-02-02T00:00:00Z');
beforeAll(async () => { hub = await startHub({ now: () => clock }); }, 60_000);

/** How often each thing was there to count, over all projects. */
const had = { open: 0, recovered: 0, credited: 0, shared: 0, purged: 0 };

const id = (n: number) => `disc_${n.toString(16).padStart(16, '0')}`;

it.each(seeds(30).map((seed) => [seed]))('project %i: what is open and what is recovered stay inside what was found, whatever the order', async (seed) => {
  const r = random(seed);
  clock = new Date('2026-02-02T00:00:00Z');
  const userId = uuid();
  await hub.db.system((tx) => tx.query('insert into users (id, email) values ($1, $2)', [userId, `owner@madeup${seed}.test`]));
  const org = await createOrganization(hub.db, userId, `Made up ${seed}`, 'Billing');
  const [p] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects'));
  const projectId = p!.id;
  if (r.chance(0.5)) await hub.db.system((tx) => tx.query('update organizations set retention_days = 30 where id = $1', [org.orgId]));

  const customers = ['a', 'b', 'c'].map((name, c) => ({ name, lines: Array.from({ length: r.pick([1, 1, 2, 3]) }, (_, l) => ({ ref: `in_${name}/l${l}`, id: id(c * 16 + l + 1) })), own: r.pick([1, 1, 2]), c }));
  /** What the newest report of each kind finds. */
  const now = { scan: new Map<string, number>(), own: new Map<string, number>() };
  /** The most each finding ever came to. */
  const most = new Map<string, number>();
  /** What people decided: what was open of a finding, and all of it, when they did; and what they said was recovered. */
  const decided = new Map<string, { customer: string; amount: number; whole: number; recovered: number; noIssue: boolean }>();
  /** What each finding came to when a report last found it. */
  const last = new Map<string, number>();
  /** Found by a reconciliation, and settled as corrected before the invoice: that says nothing of a line a scan still finds wrong. */
  const corrected = new Map<string, { customer: string; recovered: number }>();
  /** Opened again by a person: open at this, whatever else was settled, until the next report of its kind. */
  const again = new Map<string, number>();
  /** What a finding grew by before it was dismissed or corrected: an issue of its own, open until the next report of its kind. */
  const apart = new Map<string, number>();
  let ever = false;
  const steps: string[] = [];
  const newest = { scan: 0, own: 0 };

  const draw = (scan: boolean): Found[] => customers.flatMap((c) => (scan
    ? c.lines.filter(() => r.chance(0.7)).map((l) => ({ id: l.id, customer: c.name, minor: r.pick([500, 1000, 2500]), lines: [l.ref] }))
    : Array.from({ length: c.own }, (_, n) => ({ id: id(1000 + c.c * 16 + n), customer: c.name, minor: r.pick([500, 1000, 3000, 6000]), lines: c.lines.map((l) => l.ref) })).filter(() => r.chance(0.7))));
  const idsOf = (c: typeof customers[number]) => ({ scan: c.lines.map((l) => l.id), own: Array.from({ length: c.own }, (_, n) => id(1000 + c.c * 16 + n)) });
  /** The two kinds find the same money; the findings of one kind are each their own. */
  const larger = (c: typeof customers[number], of: (id: string, kind: 'scan' | 'own') => number) =>
    Math.max(...(['scan', 'own'] as const).map((kind) => sum(idsOf(c)[kind].map((x) => of(x, kind)))));
  /**
   * What is settled of a finding. One that is no issue is none whatever it grows to. Any other decision is on the amount
   * of that day, and what it grows by is an issue of its own (settled.ts), with decisions of its own.
   */
  const settled = (x: string): number => {
    const [d, rest] = [decided.get(x), decided.get(restId(x))];
    const own = d ? d.amount + (d.noIssue ? Math.max(0, (last.get(x) ?? 0) - d.whole - (apart.get(x) ?? 0)) : 0) : 0;
    return own + (rest && (d || !rest.noIssue) ? settled(restId(x)) : 0);
  };
  let openBefore = customers.map(() => 0);

  const check = async (purged: boolean) => {
    const said = `seed ${seed}:\n${steps.join('\n')}`;
    const [view, close, rows, ...pages] = await hub.db.tenant(org.orgId, async (tx) => [
      await overview(tx, projectId), await closeSummary(tx, projectId, { start: new Date(january.start), end: new Date(january.end) }, clock, NO_THRESHOLD),
      await tx.query<{ id: string; shared: boolean }>('select id, counted_in is not null or part_counted_in is not null as shared from discrepancies'),
      ...(await Promise.all(customers.map((c) => customerDetail(tx, projectId, c.name)))),
    ] as const);
    // What the retention has deleted is past, and nothing is owed again for it.
    const kept = new Set(rows.map((x) => x.id));
    for (const of of [decided, corrected, now.scan, now.own]) for (const d of of.keys()) if (!kept.has(d)) of.delete(d);
    const openOf = (i: number) => (OVER(customers[i]!.name) ? pages[i]!.confirmedOverMinor : pages[i]!.confirmedUnderMinor);
    if (purged) customers.forEach((c, i) => expect(openOf(i), `${said}\n${c.name}: open after the purge`).toBeLessThanOrEqual(openBefore[i]!));
    openBefore = customers.map((_, i) => openOf(i));
    customers.forEach((c, i) => {
      const [open, recovered] = [openOf(i), OVER(c.name) ? view.refundedMinor : pages[i]!.recoveredMinor];
      const of = [...decided.values()].filter((x) => x.customer === c.name);
      const all = larger(c, (x, kind) => (corrected.has(x) ? apart.get(x) ?? 0 : Math.max(settled(x), (decided.has(x) ? last : now[kind]).get(x) ?? 0)));
      const left = Math.max(all - larger(c, settled), sum([...again].filter(([x]) => [...idsOf(c).scan, ...idsOf(c).own].includes(x)).map(([, minor]) => minor)));
      expect(open, `${said}\n${c.name}: open, with ${all} found and ${JSON.stringify(of)} decided`).toBeLessThanOrEqual(left);
      if (!ever) expect(open, `${said}\n${c.name}: open, with nothing decided`).toBe(left);
      expect(recovered, `${said}\n${c.name}: recovered`).toBeLessThanOrEqual(sum([...of, ...[...corrected.values()].filter((x) => x.customer === c.name)].map((x) => x.recovered)));
      expect(recovered + open, `${said}\n${c.name}: recovered and open`).toBeLessThanOrEqual(larger(c, (x) => most.get(x) ?? 0));
    });
    expect(view.confirmedUnderMinor, `${said}\nHome against the customers`).toBe(sum(pages.map((x) => x.confirmedUnderMinor)));
    expect(view.confirmedOverMinor, `${said}\nHome against the customers, over-billed`).toBe(sum(pages.map((x) => x.confirmedOverMinor)));
    expect(view.recoveredMinor, `${said}\nHome against the customers, recovered`).toBe(sum(pages.map((x) => x.recoveredMinor)));
    had.open += +(view.confirmedUnderMinor > 0);
    had.recovered += +(view.recoveredMinor > 0);
    had.credited += +(view.refundedMinor > 0);
    had.shared += rows.filter((x) => x.shared).length;
    if (close) expect([close.open.confirmedUnderMinor, close.open.confirmedOverMinor], `${said}\nthe close against Home`).toEqual([view.confirmedUnderMinor, view.confirmedOverMinor]);
  };

  for (let step = 0; step < 20; step++) {
    const what = r.pick(['scan', 'scan', 'own', 'own', 'decide', 'decide', 'decide', 'reopen', 'later', 'later', 'purge'] as const);
    if (what === 'later') { clock = new Date(clock.getTime() + r.pick([1, 10, 20, 35]) * DAY); steps.push(`to ${clock.toISOString().slice(0, 10)}`); continue; }
    if (what === 'scan' || what === 'own') {
      const scan = what === 'scan';
      clock = new Date(clock.getTime() + 3_600_000);
      // A job that ran a while ago may arrive after one that ran since.
      const late = r.chance(0.15);
      const at = new Date(clock.getTime() - (late ? 1.5 * 3_600_000 : 0));
      // Scans look back 95 days: January's lines leave the window in May.
      if (scan && at.getTime() - 95 * DAY > Date.parse(january.end) - DAY) continue;
      const findings = draw(scan);
      const current = at.getTime() >= newest[what];
      steps.push(`${what}${current ? '' : ' (older than the last)'}: ${findings.map((f) => `${f.customer} ${f.minor} on ${f.lines.join('+')}`).join(', ') || 'nothing'}`);
      for (const f of findings) most.set(f.id, Math.max(most.get(f.id) ?? 0, f.minor));
      await ingestReport(hub.db, { orgId: org.orgId, projectId }, report(scan, at, findings), { now: clock });
      if (current) for (const of of [again, apart]) for (const x of of.keys()) if (customers.some((c) => idsOf(c)[what].includes(x))) of.delete(x);
      if (current) { newest[what] = at.getTime(); now[what] = new Map(findings.map((f) => [f.id, f.minor])); for (const f of findings) last.set(f.id, f.minor); }
    } else if (what === 'purge') {
      steps.push(`purge on ${clock.toISOString().slice(0, 10)}`);
      had.purged += (await purgeExpired(hub.db, clock)).discrepancies;
    } else {
      const rows = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string; customer: string; minor: number; whole: number; settled: boolean; scan: boolean }>(
        `select id, customer, abs(amount_minor)::int as minor, abs(impact_minor)::int as whole, from_scan as scan, status = 'resolved' as settled from discrepancies where counted_in is null and (status = 'resolved' or (status = 'open' and still_detected)) order by id`));
      const these = rows.filter((x) => x.settled === (what === 'reopen'));
      if (these.length === 0) continue;
      const f = r.pick(these);
      const billed = { status: 'resolved', resolution: OVER(f.customer) ? 'credited' : 'invoiced', reference: 'in_fix', note: '' };
      const how: StatusChange = what === 'reopen' ? { status: 'open', note: '' } : r.pick<StatusChange>([
        { ...billed, recovered: 'full' }, { ...billed, recovered: BigInt(Math.min(f.minor, 300)) }, { status: 'resolved', resolution: 'written_off', note: 'small' }, { status: 'resolved', resolution: 'not_an_issue', note: 'agreed' },
        ...(f.scan ? [] : [{ status: 'resolved', resolution: 'usage_corrected', note: 'sent again' }])]);
      steps.push(`${what} ${f.id.slice(-4)} (${f.customer}, ${f.minor}): ${how.resolution ?? how.status}${typeof how.recovered === 'bigint' ? `, ${how.recovered} of it` : ''}`);
      await hub.db.tenant(org.orgId, (tx) => setStatus(tx, org.orgId, projectId, userId, f.id, how));
      ever = true;
      const recovered = typeof how.recovered === 'bigint' ? Number(how.recovered) : f.minor;
      if (what === 'reopen') { decided.delete(f.id); corrected.delete(f.id); again.set(f.id, f.minor); }
      else again.delete(f.id);
      if (what === 'decide' && (how.resolution === 'usage_corrected' || how.resolution === 'not_an_issue')) apart.set(f.id, Math.max(0, (last.get(f.id) ?? 0) - f.whole));
      if (how.resolution === 'usage_corrected') corrected.set(f.id, { customer: f.customer, recovered });
      else if (what === 'decide') decided.set(f.id, { customer: f.customer, amount: f.minor, whole: f.whole, recovered: how.reference ? recovered : 0, noIssue: how.resolution === 'not_an_issue' });
    }
    await check(what === 'purge');
  }
}, 60_000);

it('and they held something to count: money open, recovered and credited, found by both kinds of report, and findings past their retention', () => {
  for (const [what, times] of Object.entries(had)) expect(times, what).toBeGreaterThan(20);
});
