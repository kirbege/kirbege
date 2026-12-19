/**
 * Where a customer's ledger and what was sent part, for a difference in totals that no event explains.
 *
 * Both sides are dated, so there is more to say than "the totals differ": usage dated after the last send of the
 * period, sends that the provider counts in the next period, usage dated before this period and after the last send
 * of the one before, and the day and hour in which the two differ most. Each line is a fact from the two inputs. It
 * locates a difference; it does not prove its cause, so what it is said on stays "to investigate".
 */
import type { Evidence, SubmittedEvent } from '../assurance.js';
import { isoSeconds } from '../time.js';
import { maxOf, minOf } from '../extent.js';
import { parseTimestamp } from '../meter.js';
import { D, ledgerTime, type EngineContext } from './context.js';
import type { Decimal } from '../decimal.js';

export interface TotalsTrace {
  evidence: Evidence[];
  /**
   * The difference is the size of one of the two period-boundary amounts: `tail`, usage dated after the last send
   * counted in the period; `head`, usage dated before the period that a send after its start carried into it.
   */
  boundary?: { kind: 'tail' | 'head'; at: string; units: Decimal };
}

const HOUR = 3_600_000;
const DAY = 86_400_000;

type UsageRow = EngineContext['input']['usage'][number];
/** Each customer's ledger rows and sends, and how far the ledger reaches: read once for a run, not once for a customer. */
interface Grouped { rows: Map<string, UsageRow[]>; sends: Map<string, SubmittedEvent[]>; ledgerEnd: number }
const groupedBy = new WeakMap<object, Grouped>();
function grouped(input: EngineContext['input']): Grouped {
  let g = groupedBy.get(input);
  if (g) return g;
  g = { rows: new Map(), sends: new Map(), ledgerEnd: -Infinity };
  for (const r of input.usage) {
    const list = g.rows.get(r.customer);
    if (list) list.push(r); else g.rows.set(r.customer, [r]);
    const t = r.timestamp === undefined ? null : ledgerTime(r.timestamp);
    if (t !== null && t > g.ledgerEnd) g.ledgerEnd = t;
  }
  for (const e of input.submitted ?? []) {
    const list = g.sends.get(e.customer);
    if (list) list.push(e); else g.sends.set(e.customer, [e]);
  }
  groupedBy.set(input, g);
  return g;
}

/** `residual`: ledger minus billed, after everything the events explain (positive: not billed). */
export function traceTotals(ctx: EngineContext, customer: string, residual: Decimal): TotalsTrace {
  const { input, start, end, aggregation, tol, rowUnits, fmt } = ctx;
  const out: TotalsTrace = { evidence: [] };
  if (!input.submitted || aggregation !== 'sum') return out;
  const sentRef = input.submittedSource ?? 'send log';
  const ledgerRef = input.usageSource ?? 'ledger';
  const mine = grouped(input);
  const rows: { t: number; u: Decimal }[] = [];
  for (const r of mine.rows.get(customer) ?? []) {
    if (r.billable === false || r.count === 0) continue;
    // One undated row and nothing here can be placed in time.
    const t = r.timestamp === undefined ? null : ledgerTime(r.timestamp);
    if (t === null) return out;
    rows.push({ t, u: rowUnits(r) });
  }
  const sends: { t: number; u: Decimal; e: SubmittedEvent }[] = [];
  for (const e of mine.sends.get(customer) ?? []) {
    const t = parseTimestamp(e.timestamp);
    if (t !== null && (e.status === 'counted' || e.status === 'late' || e.status === 'outside_period')) sends.push({ t, u: new D(e.quantity), e });
  }
  if (rows.length === 0 || sends.length === 0) return out;
  const sum = (xs: { u: Decimal }[]) => xs.reduce((s, x) => s.plus(x.u), new D(0));
  const same = (a: Decimal, b: Decimal) => a.minus(b).abs().lessThanOrEqualTo(tol);
  const inPeriod = sends.filter((s) => s.t >= start && s.t < end);

  if (residual.isPositive()) {
    // Less billed than recorded: what the ledger holds after the last send dated in the period.
    const last = inPeriod.reduce((m, s) => Math.max(m, s.t), -Infinity);
    const after = sends.filter((s) => s.t >= end).sort((a, b) => a.t - b.t);
    if (Number.isFinite(last)) {
      const tail = sum(rows.filter((r) => r.t > last && r.t < end));
      if (tail.greaterThan(0)) {
        const whole = same(tail, residual);
        out.evidence.push({ kind: 'ledger', ref: ledgerRef, detail: `${customer}: ${fmt(tail)} units are dated after the last send counted in this period (${isoSeconds(last)})${whole ? ', the size of the difference' : ''}` });
        if (whole) out.boundary = { kind: 'tail', at: isoSeconds(last), units: tail };
      }
    }
    if (after.length) {
      out.evidence.push({ kind: 'submitted', ref: after[0]!.e.ref ?? sentRef, detail: `${customer}: the first send after the period ended is dated ${isoSeconds(after[0]!.t)} and carries ${fmt(after[0]!.u)} units, counted in the next period` });
    }
  } else {
    // More billed than recorded: usage dated before the period that no send dated before it had carried.
    const before = sends.filter((s) => s.t < start).reduce((m, s) => Math.max(m, s.t), -Infinity);
    const first = inPeriod.sort((a, b) => a.t - b.t)[0];
    if (Number.isFinite(before) && first) {
      const head = sum(rows.filter((r) => r.t > before && r.t < start));
      if (head.greaterThan(0)) {
        const whole = same(head, residual.neg());
        out.evidence.push({ kind: 'ledger', ref: ledgerRef, detail: `${customer}: ${fmt(head)} units are dated before this period and after the last send of the one before (${isoSeconds(before)})${whole ? ', the size of the difference' : ''}; the first send of this period is dated ${isoSeconds(first.t)}` });
        if (whole) out.boundary = { kind: 'head', at: isoSeconds(before), units: head };
      }
    }
  }

  // The day, and in it the hour, in which the two differ most (UTC). A sender that reports a little behind shifts
  // usage between neighbouring hours, so this is a place to look, not a cause.
  // By loops: one customer's rows and sends in a period can be more than Math.max(...list) can take.
  const times = function* () { for (const r of rows) yield r.t; for (const s of inPeriod) yield s.t; };
  const span = maxOf(times()) - minOf(times());
  if (!out.boundary && inPeriod.length > 0 && span > DAY) {
    const worst = (size: number, from: number, to: number) => {
      const diff = new Map<number, { l: Decimal; s: Decimal }>();
      const at = (t: number) => { const k = Math.floor(t / size) * size; let v = diff.get(k); if (!v) diff.set(k, v = { l: new D(0), s: new D(0) }); return v; };
      for (const r of rows) if (r.t >= from && r.t < to) at(r.t).l = at(r.t).l.plus(r.u);
      for (const s of inPeriod) if (s.t >= from && s.t < to) at(s.t).s = at(s.t).s.plus(s.u);
      let best: { k: number; l: Decimal; s: Decimal } | undefined;
      for (const [k, v] of diff) if (!best || v.s.minus(v.l).abs().greaterThan(best.s.minus(best.l).abs())) best = { k, ...v };
      return best && !best.s.equals(best.l) ? best : undefined;
    };
    const words = (b: { l: Decimal; s: Decimal }) => `${fmt(b.l)} recorded, ${fmt(b.s)} sent (${fmt(b.s.minus(b.l).abs())} ${b.s.greaterThan(b.l) ? 'more sent than recorded' : 'more recorded than sent'})`;
    const day = worst(DAY, start, end);
    if (day) {
      const hour = worst(HOUR, day.k, day.k + DAY);
      out.evidence.push({ kind: 'model', ref: 'by day', detail: `${customer}: the two differ most on ${isoSeconds(day.k).slice(0, 10)} (UTC): ${words(day)}${hour ? `; in that day, most in the hour from ${isoSeconds(hour.k).slice(11, 16)}: ${words(hour)}` : ''}` });
    }
  }
  return out;
}

/** Usage sent beyond what the ledger records up to the time it was sent, that stays to the period's last send. */
export interface SentAhead {
  units: Decimal;
  /** The first send from which the excess holds. */
  at: string;
  evidence: Evidence[];
}

/**
 * Sent twice, read from the times alone, for events with no identifier to match. At each send of the period, what
 * had been sent so far (each send at its own date) is set against what the ledger records up to then. A sender that
 * reports behind is at or below the ledger there; usage sent twice puts it above, and it stays above at every later
 * send, since nothing takes it back. The excess is the most it stays above from some send to the last. So the
 * difference in totals is not netted: units sent twice and units never sent are reported apart.
 *
 * Only where the two agreed at most sends before it: a sender that dates a total before the usage in it (an hour's
 * total at the hour's start) is above the ledger at nearly every send, and nothing can be read from that.
 *
 * And only where the excess is seen at more than one send, the first of them dated no later than the ledger's last
 * row: a send that landed after the usage export was taken is above the records too, and is not usage sent twice.
 */
export function sentAhead(ctx: EngineContext, customer: string): SentAhead | undefined {
  const { input, start, end, aggregation, tol, rowUnits, fmt } = ctx;
  if (!input.submitted || aggregation !== 'sum') return undefined;
  const mine = grouped(input);
  const sends: { t: number; u: Decimal; ref?: string }[] = [];
  // The last send dated before the period: usage up to it was sent then, and is no part of this period's sends. Such
  // a send is outside the period, not counted in it, so it is looked for among all of the customer's sends.
  let before = -Infinity;
  for (const e of mine.sends.get(customer) ?? []) {
    if (e.status !== 'counted' && e.status !== 'late' && e.status !== 'outside_period') continue;
    const t = parseTimestamp(e.timestamp);
    if (t === null) { if (e.status === 'counted') return undefined; continue; }
    if (t < start) before = Math.max(before, t);
    else if (t < end && e.status === 'counted') sends.push({ t, u: new D(e.quantity), ...(e.ref !== undefined ? { ref: e.ref } : {}) });
  }
  const rows: { t: number; u: Decimal }[] = [];
  for (const r of mine.rows.get(customer) ?? []) {
    if (r.billable === false || r.count === 0) continue;
    const t = r.timestamp === undefined ? null : ledgerTime(r.timestamp);
    if (t === null) return undefined;
    // Usage of the period, and usage from before it that no send before the period carried.
    if (t < end && (t >= start || t > before)) rows.push({ t, u: rowUnits(r) });
  }
  if (sends.length < 2) return undefined;
  sends.sort((a, b) => a.t - b.t);
  rows.sort((a, b) => a.t - b.t);
  // At each send time: sent so far minus recorded so far.
  const at: { t: number; sent: Decimal; recorded: Decimal; diff: Decimal; ref?: string }[] = [];
  let sent = new D(0);
  let recorded = new D(0);
  let r = 0;
  for (let i = 0; i < sends.length; i++) {
    sent = sent.plus(sends[i]!.u);
    if (i + 1 < sends.length && sends[i + 1]!.t === sends[i]!.t) continue;
    while (r < rows.length && rows[r]!.t <= sends[i]!.t) recorded = recorded.plus(rows[r++]!.u);
    at.push({ t: sends[i]!.t, sent, recorded, diff: sent.minus(recorded), ...(sends[i]!.ref !== undefined ? { ref: sends[i]!.ref } : {}) });
  }
  // From the last send back: the least the difference is from each send on; the largest of those, and where it starts.
  // Not starting at the last send: one send above the records, with none after it, shows nothing that lasts. What it
  // alone adds (a send that landed after the usage export was taken) is left in the difference, and an excess that
  // has held since an earlier send is still found under it.
  let least: Decimal | undefined;
  let best = new D(0);
  let from = -1;
  for (let i = at.length - 1; i >= 0; i--) {
    least = least === undefined || at[i]!.diff.lessThan(least) ? at[i]!.diff : least;
    if (i < at.length - 1 && least.greaterThanOrEqualTo(best) && least.greaterThan(tol)) { best = least; from = i; }
  }
  if (from <= 0) return undefined;
  // Where the ledger ends before the first send above it, the export may simply be older than the send log.
  if (at[from]!.t > mine.ledgerEnd) return undefined;
  const agreed = at.slice(0, from).filter((x) => x.diff.lessThanOrEqualTo(tol)).length;
  if (agreed * 2 <= from) return undefined;
  const first = at[from]!;
  // Where it went above the records and did not come back: the send after the last at which the two agreed.
  let began = from;
  while (began > 0 && at[began - 1]!.diff.greaterThan(tol)) began--;
  const rose = began < from ? ` It went above them at ${isoSeconds(at[began]!.t)} and has not come back.` : '';
  return {
    units: best, at: isoSeconds(first.t),
    evidence: [{
      kind: 'submitted', ref: first.ref ?? input.submittedSource ?? 'send log',
      detail: `${customer}: by ${isoSeconds(first.t)}, ${fmt(first.sent)} units had been sent, dated up to then, and your records hold ${fmt(first.recorded)} up to then; at every later send of the period at least ${fmt(best)} more had been sent than recorded.${rose} Before that, the two agreed at ${agreed} of ${from} ${from === 1 ? 'send' : 'sends'}`,
    }],
  };
}
