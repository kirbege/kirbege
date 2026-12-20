/**
 * Invariants of the reconciliation, checked over many generated worlds rather than hand-picked examples.
 *
 * A "world" is a month of usage for a few customers that is consistent end to end: every ledger event was sent,
 * counted and invoiced at the plan's price. Each property changes the world in one known way (or not at all) and
 * states what the report must then say. A seeded generator keeps every run reproducible: a failure prints its seed.
 */
import { describe, expect, it } from 'vitest';
import { seeds } from '../../../vitest.generated.js';
import { exposureFromReport, type AppUsageRecord, type AssuranceInput, type AssuranceReport, type NormalizedInvoice, type SubmittedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

/** mulberry32: small, fast, deterministic. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const period = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
const plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
const NOW = '2026-03-03T00:00:00Z'; // after the close: nothing is still "on its way"
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

interface World { ledger: AppUsageRecord[]; sent: SubmittedEvent[]; counted: Record<string, number>; invoiced: Record<string, number> }

function world(seed: number): World {
  const r = rng(seed);
  const customers = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => `cus_${i}`);
  const start = Date.parse(period.start);
  const span = Date.parse(period.end) - start - 3_600_000;
  const ledger: AppUsageRecord[] = [];
  const sent: SubmittedEvent[] = [];
  const n = 1 + Math.floor(r() * 25);
  for (let i = 0; i < n; i++) {
    const customer = customers[Math.floor(r() * customers.length)]!;
    const t = start + Math.floor(r() * span / 1000) * 1000;
    const quantity = String(1 + Math.floor(r() * 500));
    const id = `evt_${seed}_${i}`;
    ledger.push({ id, customer, quantity, timestamp: iso(t) });
    sent.push({ id, customer, quantity, timestamp: iso(t), receivedAt: iso(t + 1000 + Math.floor(r() * 5000)), status: 'counted', message: 'counted' });
  }
  sent.sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
  const counted: Record<string, number> = {};
  for (const e of ledger) counted[e.customer] = (counted[e.customer] ?? 0) + Number(e.quantity);
  return { ledger, sent, counted, invoiced: { ...counted } };
}

function invoicesOf(w: World): NormalizedInvoice[] {
  return Object.entries(w.invoiced).map(([customer, q]) => ({
    id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', source: 'invoices.json', totalMinor: q * 10,
    lines: [{ id: 'il', kind: 'usage', quantity: String(q), amountMinor: q * 10 }],
  }));
}

function run(w: World, use: { sent?: boolean; counted?: boolean; invoices?: boolean } = { sent: true, counted: true, invoices: true }): AssuranceReport {
  const input: AssuranceInput = {
    period, plan, aggregation: 'sum', usage: w.ledger, usageSource: 'ledger.csv', detectedAt: NOW, rules,
    ...(use.sent ? { submitted: w.sent, submittedSource: 'send.jsonl' } : {}),
    ...(use.counted ? { providerTotals: Object.fromEntries(Object.entries(w.counted).map(([c, q]) => [c, String(q)])), providerSource: 'stripe' } : {}),
    ...(use.invoices ? { invoices: invoicesOf(w), invoicesSource: 'invoices.json' } : {}),
  };
  return reconcileRevenue(input);
}

const SEEDS = seeds(150);
const SOURCES = [
  { sent: true, counted: true, invoices: true },
  { sent: true, counted: true },
  { sent: true, invoices: true },
  { counted: true, invoices: true },
  { sent: true },
];
const confirmedMinor = (r: AssuranceReport) => r.summary.confirmedUnderBilledMinor + r.summary.confirmedOverBilledMinor;
const fingerprint = (r: AssuranceReport) => r.discrepancies.map((d) => `${d.id} ${d.confidence} ${d.impact.amountMinor}`).sort();

describe('invariants over generated worlds', () => {
  it('a consistent world has no findings, whatever sources are given', () => {
    for (const seed of SEEDS) for (const use of SOURCES) {
      const r = run(world(seed), use);
      expect(r.discrepancies, `seed ${seed}, sources ${JSON.stringify(use)}`).toEqual([]);
    }
  });

  it('the order of rows changes nothing', () => {
    for (const seed of SEEDS) {
      const w = world(seed);
      const r = rng(seed * 7);
      const shuffle = <T>(xs: T[]) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; } return a; };
      // Break the world first, so there is something to report.
      const lost = w.sent.shift()!;
      w.counted[lost.customer]! -= Number(lost.quantity);
      w.invoiced[lost.customer]! -= Number(lost.quantity);
      const a = run(w);
      const b = run({ ...w, ledger: shuffle(w.ledger), sent: shuffle(w.sent) });
      expect(fingerprint(b), `seed ${seed}`).toEqual(fingerprint(a));
    }
  });

  it('an event lost on the way is confirmed, once, at its price', () => {
    for (const seed of SEEDS) {
      const w = world(seed);
      // Lose the first event sent: earlier than the send log's end, so its absence is proof.
      const lost = w.sent.shift()!;
      if (w.sent.length === 0) continue;
      w.counted[lost.customer]! -= Number(lost.quantity);
      w.invoiced[lost.customer]! -= Number(lost.quantity);
      const r = run(w);
      expect(r.summary.confirmedUnderBilledMinor, `seed ${seed}`).toBe(Number(lost.quantity) * 10);
      expect(r.summary.confirmedOverBilledMinor, `seed ${seed}`).toBe(0);
      expect(r.discrepancies.filter((d) => d.confidence === 'confirmed').map((d) => d.cause), `seed ${seed}`).toEqual(['never_sent']);
    }
  });

  it('a send log copied too early never creates a confirmed loss when the provider counted everything', () => {
    for (const seed of SEEDS) for (const use of [{ sent: true, counted: true, invoices: true }, { sent: true, counted: true }, { sent: true, invoices: true }]) {
      const w = world(seed);
      const cut = Math.floor(rng(seed * 13)() * w.sent.length);
      const r = run({ ...w, sent: w.sent.slice(0, cut) }, use);
      expect(confirmedMinor(r), `seed ${seed}, cut ${cut}, ${JSON.stringify(use)}`).toBe(0);
    }
  });

  it('a gap anywhere in the send log never creates a confirmed loss when the provider counted or invoiced everything', () => {
    // A send log is written after each request: a crash, a failed write or a sender that does not log leaves a hole
    // in the middle. The provider's count (or the invoice) says the usage arrived, so the hole is in the log.
    for (const seed of SEEDS) for (const use of [{ sent: true, counted: true, invoices: true }, { sent: true, counted: true }, { sent: true, invoices: true }]) {
      const w = world(seed);
      const r0 = rng(seed * 31);
      const kept = w.sent.filter(() => r0() > 0.3);
      const r = run({ ...w, sent: kept }, use);
      expect(confirmedMinor(r), `seed ${seed}, ${w.sent.length - kept.length} lines missing, ${JSON.stringify(use)}`).toBe(0);
      expect(r.discrepancies.filter((d) => d.cause === 'never_sent' && d.confidence === 'confirmed'), `seed ${seed}`).toEqual([]);
    }
  });

  it('an event missing from the log is confirmed against the provider\'s count only as far as that count is short', () => {
    for (const seed of SEEDS) {
      const w = world(seed);
      if (w.sent.length < 3) continue;
      // Two lines are missing from the log; the provider really lacks only the first event.
      const [lost, gap] = [w.sent[0]!, w.sent[1]!];
      if (lost.customer !== gap.customer) continue;
      w.counted[lost.customer]! -= Number(lost.quantity);
      const r = run({ ...w, sent: w.sent.slice(2) }, { sent: true, counted: true });
      const never = r.discrepancies.filter((d) => d.cause === 'never_sent');
      // Which of the two is missing cannot be told from a total: neither is confirmed, and no more than the
      // provider's shortfall is counted as explained.
      expect(never.map((d) => d.confidence), `seed ${seed}`).toEqual(['potential', 'potential']);
      expect(r.summary.confirmedUnderBilledMinor, `seed ${seed}`).toBe(0);
      expect(r.discrepancies.filter((d) => d.category === 'unexplained_difference'), `seed ${seed}`).toEqual([]);
    }
  });

  it('with only a send log, nothing missing from its end is confirmed', () => {
    for (const seed of SEEDS) {
      const w = world(seed);
      const r = run({ ...w, sent: w.sent.slice(0, Math.floor(w.sent.length / 2)) }, { sent: true });
      expect(r.summary.confirmedUnderBilledMinor, `seed ${seed}`).toBe(0);
    }
  });

  it('one customer\'s data never changes another customer\'s findings', () => {
    for (const seed of SEEDS) {
      const w = world(seed);
      const lost = w.sent.shift()!;
      w.counted[lost.customer]! -= Number(lost.quantity);
      w.invoiced[lost.customer]! -= Number(lost.quantity);
      const before = run(w).discrepancies.filter((d) => d.customer === lost.customer).map((d) => `${d.id} ${d.impact.amountMinor}`);
      // A new customer, consistent or broken, leaves the first customer's findings as they were.
      const extra: World = {
        ledger: [...w.ledger, { id: `x_${seed}`, customer: 'cus_new', quantity: '77', timestamp: '2026-02-10T00:00:00Z' }],
        sent: w.sent,
        counted: { ...w.counted, cus_new: 50 },
        invoiced: { ...w.invoiced, cus_new: 40 },
      };
      const after = run(extra).discrepancies.filter((d) => d.customer === lost.customer).map((d) => `${d.id} ${d.impact.amountMinor}`);
      expect(after, `seed ${seed}`).toEqual(before);
    }
  });

  it('the totals add up: confirmed never includes potential, and the recovery paths cover each open finding once', () => {
    for (const seed of SEEDS) {
      const w = world(seed);
      const r = rng(seed * 31);
      // Several faults at once: a lost event, a truncated log, a short invoice.
      if (w.sent.length > 2) {
        const lost = w.sent.splice(1, 1)[0]!;
        w.counted[lost.customer]! -= Number(lost.quantity);
        w.invoiced[lost.customer]! -= Number(lost.quantity);
      }
      const cust = Object.keys(w.invoiced)[0]!;
      if (r() < 0.5) w.invoiced[cust] = Math.max(0, w.invoiced[cust]! - 3);
      const report = run({ ...w, sent: w.sent.slice(0, Math.max(1, w.sent.length - Math.floor(r() * 3))) });
      // The hub refuses a report that holds one ID twice, and a status set on one finding would be set on both.
      expect(new Set(report.discrepancies.map((d) => d.id)).size, `seed ${seed}`).toBe(report.discrepancies.length);
      const sum = (conf: string, sign: 1 | -1) => report.discrepancies.filter((d) => d.confidence === conf && Math.sign(d.impact.amountMinor ?? 0) === sign).reduce((s, d) => s + Math.abs(d.impact.amountMinor ?? 0), 0);
      expect(report.summary.confirmedUnderBilledMinor, `seed ${seed}`).toBe(sum('confirmed', 1));
      expect(report.summary.confirmedOverBilledMinor, `seed ${seed}`).toBe(sum('confirmed', -1));
      expect(report.summary.potentialUnderBilledMinor, `seed ${seed}`).toBe(sum('potential', 1));
      const e = exposureFromReport(report, new Date(NOW));
      const paths = Object.values(e.paths).reduce((s, p) => s + p.count, 0);
      expect(paths, `seed ${seed}`).toBe(report.discrepancies.filter((d) => d.status === 'open').length);
      // Every finding that moves money and is not proven says so.
      for (const d of report.discrepancies) {
        if (d.confidence !== 'confirmed' && d.recovery && ['resend', 'cancel', 'invoice_item', 'credit'].includes(d.recovery.action)) {
          expect(d.recovery.text, `seed ${seed}`).toMatch(/^Not proven yet/);
        }
      }
    }
  });
});
