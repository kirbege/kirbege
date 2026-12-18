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

/** `residual`: ledger minus billed, after everything the events explain (positive: not billed). */
export function traceTotals(ctx: EngineContext, customer: string, residual: Decimal): TotalsTrace {
  const { input, start, end, aggregation, tol, rowUnits, fmt } = ctx;
  const out: TotalsTrace = { evidence: [] };
  if (!input.submitted || aggregation !== 'sum') return out;
  const sentRef = input.submittedSource ?? 'send log';
  const ledgerRef = input.usageSource ?? 'ledger';
  const rows: { t: number; u: Decimal }[] = [];
  for (const r of input.usage) {
    if (r.customer !== customer || r.billable === false || r.count === 0) continue;
    // One undated row and nothing here can be placed in time.
    const t = r.timestamp === undefined ? null : ledgerTime(r.timestamp);
    if (t === null) return out;
    rows.push({ t, u: rowUnits(r) });
  }
  const sends: { t: number; u: Decimal; e: SubmittedEvent }[] = [];
  for (const e of input.submitted) {
    if (e.customer !== customer) continue;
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
