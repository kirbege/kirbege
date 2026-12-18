/**
 * Splits a period at the config's price changes (`priceChanges`): each part is priced with the plan in force, so a
 * run over a month with a mid-month rate change is reconciled as parts, like dimension values (each event belongs
 * to the part its timestamp falls in).
 */
import type { AssuranceReport } from './assurance.js';
import { ledgerTime, parseTimestamp } from './meter.js';
import { isoTime } from './time.js';

export const PRICE_SEGMENT_KEY = 'price from';

export interface PriceSegment { label: string; plan: string; start: string; end: string }

/** The parts of `period` and the plan of each. One part when no change falls inside the period. */
export function priceSegments(period: { start: string; end: string }, basePlan: string, changes: { from: string; plan: string }[]): PriceSegment[] {
  const start = parseTimestamp(period.start)!;
  const end = parseTimestamp(period.end)!;
  const sorted = [...changes].map((c) => ({ t: parseTimestamp(c.from)!, plan: c.plan })).sort((a, b) => a.t - b.t);
  // The plan in force at the period's start: the last change at or before it, else the base plan.
  let plan = basePlan;
  for (const c of sorted) if (c.t <= start) plan = c.plan;
  const iso = isoTime;
  const out: PriceSegment[] = [];
  let from = start;
  for (const c of sorted.filter((x) => x.t > start && x.t < end)) {
    out.push({ label: iso(from), plan, start: iso(from), end: iso(c.t) });
    from = c.t;
    plan = c.plan;
  }
  out.push({ label: iso(from), plan, start: iso(from), end: iso(end) });
  return out;
}

/**
 * The part an instant belongs to (by its timestamp), or null outside the period. The time is read as the engine
 * reads a ledger's (ISO-8601 with a zone, or unix seconds): a row the engine counts in the period is never placed
 * outside it here.
 */
export function segmentOf(segments: PriceSegment[], timestamp: string | undefined): PriceSegment | null {
  const t = timestamp ? ledgerTime(timestamp) : null;
  if (t === null) return null;
  return segments.find((s) => t >= parseTimestamp(s.start)! && t < parseTimestamp(s.end)!) ?? null;
}

/**
 * Stripe bills the usage before a price change when the change is made, not at the period's end (verified in test
 * mode, 2026-12-05; docs/stripe-verification.md): with prorations on, a line at the old price up to the change; with
 * `proration_behavior: none`, not at all. Usage for that part that reaches the meter after the change is counted
 * but never billed. So for every part but the last, the normal way (sending the usage) works only until the change:
 * after it, the advice is to bill by hand. The last part keeps the period's own deadline.
 */
export function stripePriceChangeRecovery(report: AssuranceReport, segments: PriceSegment[], now: Date): AssuranceReport {
  const last = segments.at(-1);
  if (!last) return report;
  const day = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace(/:\d\d\.\d{3}Z$/, ' UTC');
  const discrepancies = report.discrepancies.map((d) => {
    if (d.dimension?.key !== PRICE_SEGMENT_KEY || !d.recovery) return d;
    const tooLate = d.recovery.action === 'invoice_item' && d.recovery.text.includes('Too late to send it the normal way');
    if (d.recovery.action !== 'resend' && !tooLate) return d;
    const part = segments.find((s) => s.label === d.dimension!.value);
    if (!part || part === last) return d;
    const change = parseTimestamp(part.end)!;
    const proven = d.confidence === 'confirmed';
    const prefix = proven ? '' : 'Not proven yet: confirm it with the provider first. Once confirmed: ';
    const amount = d.impact.amount === null ? 'the amount' : `${d.impact.amount} ${d.impact.currency.toUpperCase()}`;
    const who = d.customerName ? `${d.customerName} (${d.customer})` : d.customer;
    if (now.getTime() >= change || tooLate) {
      const { deadline: _deadline, identifier: _identifier, ...rest } = d.recovery;
      return { ...d, recovery: { ...rest, action: 'invoice_item' as const, text: `${prefix}Too late to send it the normal way: Stripe billed the usage before the price change when the change was made (${day(change)}), so usage for that part sent now is not billed. Bill ${amount} by hand, as an invoice item on the next invoice for ${who}.` } };
    }
    const deadline = Math.min(change, d.recovery.deadline ? Date.parse(d.recovery.deadline) : change);
    const text = d.recovery.text.replace(/ by \d{4}-\d\d-\d\d \d\d:\d\d UTC: Stripe then bills it on this period's invoice/, ` by ${day(deadline)}: Stripe bills the usage before a price change when the change is made`);
    return { ...d, recovery: { ...d.recovery, deadline: new Date(deadline).toISOString().replace(/\.\d{3}Z$/, 'Z'), text } };
  });
  return { ...report, discrepancies };
}
