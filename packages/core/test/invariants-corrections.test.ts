/**
 * Invariants over generated months that hold refunds and corrections: rows with a negative quantity, which the ledger
 * subtracts and the providers take. Every rule that asks a total about a set of events was written for units that were
 * used, and read the other way round for units that were given back (2026-12-16 review: a refund missing from the send
 * log was a confirmed 1.00 under-billed on a right bill).
 *
 * What is true of each world is known, so each property says two things: a right bill confirms nothing, and a wrong one
 * confirms no more than what is wrong, in its own direction.
 */
import { describe, expect, it } from 'vitest';
import { longer, seeds } from '../../../vitest.generated.js';
import { calculateInvoice } from '@kirbege/pricing-engine';
import type { AppUsageRecord, AssuranceInput, AssuranceReport, NormalizedInvoice, SubmittedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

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
type Model = AssuranceInput['plan']['model'];
const flat: Model = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
/** Prices where a unit does not cost the same everywhere: what the right bill is does not depend on how it is worked out. */
const MODELS: Model[] = [flat,
  { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 100, unitPrice: '0' }, { upTo: 400, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.05' }] } },
  { currency: 'usd', usage: { type: 'volume', tiers: [{ upTo: 300, unitPrice: '0.10' }, { upTo: 'inf', unitPrice: '0.04' }] } },
  { currency: 'usd', minimumCharge: '20', usage: { type: 'per_unit', unitPrice: '0.10' } }];
const charge = (model: Model, q: number) => calculateInvoice(model, { usage: String(q) });
const rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' as const };
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const START = Date.parse(period.start);
const END = Date.parse(period.end);

type Event = SubmittedEvent & { customer: string; quantity: string };
interface World { ledger: AppUsageRecord[]; sent: Event[] }

/** A few customers' months: about a third of the rows give back part of what was used, and no total falls below 0. */
function world(seed: number): World {
  const r = rng(seed);
  const customers = Array.from({ length: 1 + Math.floor(r() * 3) }, (_, i) => `cus_${i}`);
  const total: Record<string, number> = {};
  const rows = Array.from({ length: 3 + Math.floor(r() * 16) }, (_, i) => {
    const customer = customers[Math.floor(r() * customers.length)]!;
    const have = total[customer] ?? 0;
    const q = have > 1 && r() < 0.35 ? -(1 + Math.floor(r() * Math.min(have - 1, 200))) : 1 + Math.floor(r() * 300);
    total[customer] = have + q;
    return { id: `evt_${seed}_${i}`, customer, quantity: String(q), t: START + 60_000 + Math.floor(r() * (END - START - 7_200_000) / 1000) * 1000 };
  });
  return {
    ledger: rows.map(({ id, customer, quantity, t }) => ({ id, customer, quantity, timestamp: iso(t) })),
    sent: rows.map(({ id, customer, quantity, t }): Event => ({ id, customer, quantity, timestamp: iso(t), receivedAt: iso(t + 2000), status: 'counted', message: 'counted' })).sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!)),
  };
}

const totals = (rows: { customer: string; quantity: string }[], everyone: { customer: string }[]) => {
  const t: Record<string, number> = Object.fromEntries(everyone.map((x) => [x.customer, 0]));
  for (const x of rows) t[x.customer] = (t[x.customer] ?? 0) + Number(x.quantity);
  return t;
};
const invoicesFor = (billed: Record<string, number>, model: Model): NormalizedInvoice[] => Object.entries(billed).map(([customer, q]) => {
  const e = charge(model, q);
  const usage = e.lines.filter((l) => l.kind === 'usage' || l.kind === 'tier_flat_fee').reduce((s, l) => s + l.amountMinor, 0);
  return { id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', source: 'invoices.json', totalMinor: e.totalMinor,
    lines: [{ id: 'il', kind: 'usage', quantity: String(q), amountMinor: usage }, ...(e.totalMinor > usage ? [{ id: 'min', kind: 'minimum' as const, amountMinor: e.totalMinor - usage }] : [])] };
});

/** What was logged as sent, what the provider counted, and what it invoiced: any of them may be left out. */
function run(w: World, seen: { log?: SubmittedEvent[]; counted?: Record<string, number>; invoiced?: Record<string, number> }, model: Model = flat): AssuranceReport {
  const input: AssuranceInput = {
    period, plan: { name: 'p', model }, aggregation: 'sum', usage: w.ledger, usageSource: 'ledger.csv', detectedAt: '2026-03-03T00:00:00Z', rules,
    ...(seen.log ? { submitted: seen.log, submittedSource: 'send.jsonl' } : {}),
    ...(seen.counted ? { providerTotals: Object.fromEntries(Object.entries(seen.counted).map(([c, q]) => [c, String(q)])), providerSource: 'stripe' } : {}),
    ...(seen.invoiced ? { invoices: invoicesFor(seen.invoiced, model), invoicesSource: 'invoices.json' } : {}),
  };
  return reconcileRevenue(input);
}

const SEEDS = seeds(400);
const confirmed = (r: AssuranceReport, customer?: string) => {
  const of = r.discrepancies.filter((d) => d.confidence === 'confirmed' && (customer === undefined || d.customer === customer)).map((d) => d.impact.amountMinor ?? 0);
  return { under: of.filter((a) => a > 0).reduce((s, a) => s + a, 0), over: Math.abs(of.filter((a) => a < 0).reduce((s, a) => s + a, 0)) };
};
const why = (r: AssuranceReport) => r.discrepancies.map((d) => `${d.customer} ${d.confidence} ${d.cause} ${d.units ?? ''} ${d.impact.amountMinor}`).join('; ');
/** What each set of rows is worth, by customer and direction. */
const worth = (rows: { customer: string; quantity: string }[], customer: string) => {
  const of = rows.filter((x) => x.customer === customer).map((x) => Number(x.quantity) * 10);
  return { up: of.filter((a) => a > 0).reduce((s, a) => s + a, 0), down: Math.abs(of.filter((a) => a < 0).reduce((s, a) => s + a, 0)) };
};
/** The provider's count, its invoices, or both, with the send log. */
const SOURCES = [{ count: true, bill: true }, { count: true, bill: false }, { count: false, bill: true }];

describe('months with refunds and corrections', () => {
  it('a right bill has no findings, whatever sources are given', () => {
    for (const seed of SEEDS) for (const s of SOURCES) for (const log of [true, false]) for (const model of MODELS) {
      const w = world(seed);
      const all = totals(w.ledger, w.ledger);
      const r = run(w, { ...(log ? { log: w.sent } : {}), ...(s.count ? { counted: all } : {}), ...(s.bill ? { invoiced: all } : {}) }, model);
      expect(r.discrepancies, `seed ${seed}, ${JSON.stringify(s)}: ${why(r)}`).toEqual([]);
    }
  }, longer(120_000)); // (5 s alone; beside the whole suite on a busy machine it passed 20. Twenty times the cases took 152 s.)

  it('lines missing anywhere in the send log, its end included, confirm nothing on a right bill', () => {
    for (const seed of SEEDS) for (const s of SOURCES) {
      const w = world(seed);
      const x = rng(seed * 31);
      const kept = w.sent.filter(() => x() > 0.35);
      const log = seed % 2 ? kept : kept.slice(0, Math.ceil(kept.length / 2));
      const all = totals(w.ledger, w.ledger);
      const r = run(w, { log, ...(s.count ? { counted: all } : {}), ...(s.bill ? { invoiced: all } : {}) }, MODELS[seed % MODELS.length]);
      expect(confirmed(r), `seed ${seed}, ${JSON.stringify(s)}: ${why(r)}`).toEqual({ under: 0, over: 0 });
    }
  });

  it('sends the log reads as dropped, though the provider counted them, confirm nothing', () => {
    for (const seed of SEEDS) for (const s of SOURCES) {
      const w = world(seed);
      const x = rng(seed * 37);
      const log = w.sent.map((e): SubmittedEvent => (x() < 0.3 ? { ...e, status: 'rejected', message: 'timestamp too old' } : e));
      const all = totals(w.ledger, w.ledger);
      const r = run(w, { log, ...(s.count ? { counted: all } : {}), ...(s.bill ? { invoiced: all } : {}) }, MODELS[seed % MODELS.length]);
      expect(confirmed(r), `seed ${seed}, ${JSON.stringify(s)}: ${why(r)}`).toEqual({ under: 0, over: 0 });
    }
  });

  it('one row lost on the way is confirmed at its price, in its own direction: usage as under-billed, a refund as over-billed', () => {
    let refunds = 0;
    for (const seed of SEEDS) {
      const w = world(seed);
      // Not the last one sent: after the log's end its absence would prove nothing.
      const at = Math.floor(rng(seed * 41)() * (w.sent.length - 1));
      const lost = w.sent[at]!;
      const arrived = w.sent.filter((e) => e !== lost);
      const got = totals(arrived, w.ledger);
      if (got[lost.customer]! < 0) continue;
      const r = run(w, { log: arrived, counted: got, invoiced: got });
      const amount = Number(lost.quantity) * 10;
      if (amount < 0) refunds++;
      expect(confirmed(r), `seed ${seed}, ${lost.quantity}: ${why(r)}`).toEqual({ under: Math.max(amount, 0), over: Math.max(-amount, 0) });
      // At any price: what is confirmed is the difference between the right bill and this one.
      for (const model of MODELS) {
        const x = run(w, { log: arrived, counted: got, invoiced: got }, model);
        const used = totals(w.ledger, w.ledger)[lost.customer]!;
        expect(confirmed(x).under - confirmed(x).over, `seed ${seed}, ${lost.quantity}: ${why(x)}`).toBe(charge(model, used).totalMinor - charge(model, got[lost.customer]!).totalMinor);
      }
    }
    expect(refunds).toBeGreaterThan(50);
  });

  it('several lost, and other lines missing from the log: never more is confirmed than was lost, in either direction', () => {
    for (const seed of SEEDS) for (const s of SOURCES) {
      const w = world(seed);
      const x = rng(seed * 43);
      const lost = new Set(w.sent.filter(() => x() < 0.2));
      const arrived = w.sent.filter((e) => !lost.has(e));
      const log = arrived.filter(() => x() > 0.15);
      const got = totals(arrived, w.ledger);
      if (Object.values(got).some((q) => q < 0)) continue;
      const r = run(w, { log, ...(s.count ? { counted: got } : {}), ...(s.bill ? { invoiced: got } : {}) });
      for (const c of Object.keys(got)) {
        const is = confirmed(r, c);
        const was = worth([...lost], c);
        expect(is.under <= was.up && is.over <= was.down, `seed ${seed}, ${JSON.stringify(s)}, ${c}: confirmed ${JSON.stringify(is)}, lost ${JSON.stringify(was)}: ${why(r)}`).toBe(true);
      }
    }
  });

  it('usage and a refund of one customer lost together: the bill shows what they leave, so both are potential, and come to it', () => {
    let both = 0;
    for (const seed of SEEDS) {
      const w = world(seed);
      const before = w.sent.slice(0, -1);
      const up = before.find((e) => Number(e.quantity) > 0);
      const down = before.find((e) => e.customer === up?.customer && Number(e.quantity) < 0);
      if (!up || !down || Number(up.quantity) === -Number(down.quantity)) continue;
      const arrived = w.sent.filter((e) => e !== up && e !== down);
      const got = totals(arrived, w.ledger);
      if (Object.values(got).some((q) => q < 0)) continue;
      both++;
      const r = run(w, { log: arrived, counted: got, invoiced: got });
      const of = r.discrepancies.filter((d) => d.customer === up.customer);
      expect(of.map((d) => [d.confidence, d.units]).sort(), `seed ${seed}: ${why(r)}`).toEqual([['potential', up.quantity], ['potential', down.quantity]].sort());
      expect(of.reduce((s, d) => s + d.impact.amountMinor!, 0)).toBe((Number(up.quantity) + Number(down.quantity)) * 10);
      // Together they are the whole difference: the evidence never says it is too small for them.
      expect(of.flatMap((d) => d.evidence.map((e) => e.detail)).filter((x) => x.includes('not all of them can be missing')), `seed ${seed}`).toEqual([]);
    }
    expect(both).toBeGreaterThan(50);
  });

  it('rows that came after the invoice closed: nothing where it bills them all the same, and their price where it does not', () => {
    for (const seed of SEEDS) {
      const w = world(seed);
      const x = rng(seed * 47);
      const isLate = new Set(w.sent.filter(() => x() < 0.25).map((e) => e.id));
      const log = w.sent.map((e): Event => (isLate.has(e.id) ? { ...e, receivedAt: iso(END + 7_200_000), status: 'late', message: 'arrived after the grace period' } : e));
      const all = totals(w.ledger, w.ledger);
      const onTime = totals(w.sent.filter((e) => !isLate.has(e.id)), w.ledger);
      const right = run(w, { log, counted: all, invoiced: all });
      expect(confirmed(right), `seed ${seed}, billed: ${why(right)}`).toEqual({ under: 0, over: 0 });
      if (Object.values(onTime).some((q) => q < 0)) continue;
      const short = run(w, { log, counted: all, invoiced: onTime });
      for (const c of Object.keys(all)) {
        const is = confirmed(short, c);
        const was = worth(w.sent.filter((e) => isLate.has(e.id)), c);
        expect(is.under - is.over, `seed ${seed}, not billed, ${c}: ${why(short)}`).toBe(was.up - was.down);
        expect(is.under <= was.up && is.over <= was.down, `seed ${seed}, not billed, ${c}: ${why(short)}`).toBe(true);
      }
    }
  });
});
