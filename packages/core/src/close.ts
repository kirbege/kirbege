/**
 * Before the invoice closes. Every provider bills a period's usage only if it arrives before that period's invoice is
 * finalized (Stripe: 1 hour after the period ends by default, up to 72 hours; Lago, Orb and Metronome: the account's
 * grace period). After that, usage sent for the period is never billed, and the only fix is billing by hand. So the
 * useful time to reconcile is just before the close, and the useful questions are: when does it close, what can
 * still be fixed the normal way until then, and how long do events take to reach the provider, compared with the
 * grace period?
 */
import { providerName } from './labels.js';
import type { AssuranceReport, SubmittedEvent } from './assurance.js';
import { duration } from './engine/events.js';
import { parseTimestamp } from './meter.js';
import { addMinor } from './minor.js';
import type { RecoveryRules } from './recovery.js';
import { isoSeconds } from './time.js';

export interface CloseFix {
  id: string;
  customer: string;
  action: 'resend' | 'cancel';
  /** The last moment the normal fix works. */
  deadline: string;
  confidence: 'confirmed' | 'potential';
  /** Signed: positive is money not billed, negative is money over-billed. */
  amountMinor: number | null;
  cause?: string;
}

export interface DeliveryStats {
  /** Events in the send log with a real arrival time. */
  events: number;
  p50Seconds: number;
  p95Seconds: number;
  maxSeconds: number;
  /** The slowest few, for a place to start looking. */
  slowest: { id: string; customer: string; seconds: number }[];
  /** Events for this period that arrived after its invoice closed: never on this invoice. */
  afterClose: number;
}

export interface CloseWindow {
  provider?: string;
  /** When the provider finalizes the invoice for this period: the period's end plus the grace period. */
  closesAt: string;
  graceSeconds: number;
  /** At the time of the run: the period is still running, it has ended but the invoice is open, or it is closed. */
  state: 'period_open' | 'grace' | 'closed';
  /** Open findings that can still be fixed the normal way, earliest deadline first. */
  fixable: CloseFix[];
  /** What the confirmed fixable findings are worth: under-billed and over-billed, minor units, both ≥ 0. */
  fixableUnderMinor: number;
  fixableOverMinor: number;
  /** Events newer than the send log: not a loss yet. */
  notYetSent: { events: number; amountMinor: number };
  delivery?: DeliveryStats;
  /** Risks and caveats, as sentences. */
  notes: string[];
}

const iso = isoSeconds;

/** The value below which `share` of the sorted values fall (nearest rank). */
function percentile(sorted: number[], share: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(share * sorted.length) - 1))]!;
}

/** How to lengthen the grace period, per provider: the cheap fix when deliveries are slower than it. */
const LENGTHEN: Record<string, string> = {
  stripe: 'or lengthen the finalization grace period in Stripe\'s Billing settings (up to 72 hours)',
  lago: 'or lengthen the grace period in Lago\'s invoicing settings',
  orb: 'or lengthen Orb\'s grace period for late events',
  metronome: 'or ask Metronome to lengthen the account\'s grace period',
};

/**
 * Customers whose invoice for the period is already finalized (CustomerSummary.invoiceFinalized, from the invoices
 * read) count as closed whatever the clock says: a first invoice or a mid-period one closes early.
 */
export function closeWindow(report: AssuranceReport, opts: { rules: RecoveryRules; submitted?: SubmittedEvent[]; now: Date }): CloseWindow {
  const { rules } = opts;
  const now = opts.now.getTime();
  const periodEnd = parseTimestamp(report.period.end)!;
  const periodStart = parseTimestamp(report.period.start)!;
  const grace = rules.lateArrivalGraceSeconds;
  const closes = periodEnd + grace * 1000;
  const P = providerName(rules.provider);
  const notes: string[] = [];
  const finalized = new Set(report.customers.filter((c) => c.invoiceFinalized).map((c) => c.customer));
  const billedCustomers = report.customers.map((c) => c.customer);
  const allFinalized = billedCustomers.length > 0 && billedCustomers.every((c) => finalized.has(c));
  const state: CloseWindow['state'] = now >= closes || allFinalized ? 'closed' : now < periodEnd ? 'period_open' : 'grace';
  if (finalized.size > 0 && !allFinalized && now < closes) {
    notes.push(`${finalized.size} customer${finalized.size === 1 ? '\'s invoice is' : 's\' invoices are'} already finalized (${[...finalized].sort().slice(0, 5).join(', ')}${finalized.size > 5 ? ', ...' : ''}): usage sent for them now is not billed on it.`);
  }

  const fixable: CloseFix[] = [];
  let under = 0;
  let over = 0;
  const notYet = { events: 0, amountMinor: 0 };
  for (const d of report.discrepancies) {
    if (d.status !== 'open' && d.status !== 'investigating') continue;
    if (d.cause === 'not_yet_sent') {
      notYet.events++;
      notYet.amountMinor = addMinor(notYet.amountMinor, d.impact.amountMinor ?? 0);
      continue;
    }
    const r = d.recovery;
    if (!r || (r.action !== 'resend' && r.action !== 'cancel') || !r.deadline || d.confidence === 'investigate') continue;
    if ((parseTimestamp(r.deadline) ?? 0) <= now || finalized.has(d.customer)) continue;
    fixable.push({ id: d.id, customer: d.customer, action: r.action, deadline: r.deadline, confidence: d.confidence, amountMinor: d.impact.amountMinor, ...(d.cause ? { cause: d.cause } : {}) });
    if (d.confidence === 'confirmed' && d.impact.amountMinor !== null) {
      if (d.impact.amountMinor > 0) under = addMinor(under, d.impact.amountMinor); else over = addMinor(over, -d.impact.amountMinor);
    }
  }
  fixable.sort((a, b) => a.deadline.localeCompare(b.deadline) || a.customer.localeCompare(b.customer));

  // Delivery: from when the usage happened to when the provider received it, for this period's events.
  let delivery: DeliveryStats | undefined;
  const timed = (opts.submitted ?? [])
    .filter((e) => !e.arrivalAssumed && !e.timeAssumed && e.receivedAt && e.status !== 'adjustment')
    .map((e) => ({ e, t: parseTimestamp(e.timestamp), at: parseTimestamp(e.receivedAt!) }))
    .filter((x): x is { e: SubmittedEvent; t: number; at: number } => x.t !== null && x.at !== null && x.t >= periodStart && x.t < periodEnd);
  // Events sent with no time of their own: the provider dates them on arrival, so there is no delay to measure, and
  // one that waits in a queue across the end of a period is billed in the next.
  const undated = (opts.submitted ?? []).filter((e) => {
    const t = e.timeAssumed && e.status !== 'adjustment' ? parseTimestamp(e.timestamp) : null;
    return t !== null && t >= periodStart && t < periodEnd;
  }).length;
  if (undated > 0) notes.push(`${undated} event${undated === 1 ? ' was' : 's were'} sent with no time of ${undated === 1 ? 'its' : 'their'} own, so ${P} dated ${undated === 1 ? 'it' : 'them'} on arrival: how long ${undated === 1 ? 'it' : 'they'} took cannot be measured, and usage that waits in a queue or a retry across the end of a period is billed in the next one. Send the time the usage happened as the event's timestamp.`);
  if (timed.length > 0) {
    const lag = timed.map((x) => ({ ...x, ms: Math.max(0, x.at - x.t) }));
    const sorted = lag.map((x) => x.ms).sort((a, b) => a - b);
    const p95 = percentile(sorted, 0.95);
    delivery = {
      events: lag.length,
      p50Seconds: Math.round(percentile(sorted, 0.5) / 1000),
      p95Seconds: Math.round(p95 / 1000),
      maxSeconds: Math.round(sorted[sorted.length - 1]! / 1000),
      slowest: [...lag].sort((a, b) => b.ms - a.ms).slice(0, 3).map((x) => ({ id: x.e.id, customer: x.e.customer, seconds: Math.round(x.ms / 1000) })),
      afterClose: lag.filter((x) => x.at >= closes).length,
    };
    const graceText = grace ? duration(grace * 1000) : 'zero';
    const late = lag.filter((x) => x.ms > grace * 1000);
    if (lag.length < DELIVERY_PERCENTILE_MIN) {
      // Too few events for a percentile to mean anything: count them instead ("1 of 7", not "5%").
      if (late.length > 0) {
        const worst = Math.max(...late.map((x) => x.ms));
        notes.push(`${late.length} of ${lag.length} event${lag.length === 1 ? '' : 's'} took longer than the ${graceText} grace period to reach ${P} (the slowest ${duration(worst)}, ${delivery.slowest[0]!.id})${worst >= 86_400_000 ? ': that looks like a backlog, not end-of-period lag. Find what holds events back.' : ': an event that slow at the end of a period misses its invoice.'}`);
      }
    } else if (p95 > grace * 1000 && p95 >= 86_400_000) {
      notes.push(`5% of events take longer than ${duration(p95)} to reach ${P}, far more than the ${graceText} grace period: that is a backlog, not end-of-period lag, and whatever is in it at the end of a period misses the invoice. Find what holds events back (the slowest is ${delivery.slowest[0]!.id}).`);
    } else if (p95 > grace * 1000) {
      notes.push(`5% of events take longer than ${duration(p95)} to reach ${P}, more than the ${graceText} grace period: usage from the last ${duration(p95 - grace * 1000)} of a period is often too late for its invoice and never billed. Flush the queue when a period ends, ${LENGTHEN[rules.provider ?? ''] ?? 'or lengthen the provider\'s grace period'}.`);
    } else if (delivery.maxSeconds * 1000 > grace * 1000) {
      notes.push(`The slowest event took ${duration(delivery.maxSeconds * 1000)} to reach ${P}, more than the ${graceText} grace period: an event that slow at the end of a period misses its invoice.`);
    }
    if (delivery.afterClose > 0) notes.push(`${delivery.afterClose} event${delivery.afterClose === 1 ? '' : 's'} for this period reached ${P} after the invoice closed (${iso(closes)}): ${delivery.afterClose === 1 ? 'it is' : 'they are'} not on this period's invoice.`);
  }

  if (grace === 0 && rules.provider !== 'stripe') notes.push(`The grace period is 0 (meter.lateArrivalGraceSeconds): set it to your ${P} account's, or the close time here is too early.`);
  if (rules.provider === 'stripe') notes.push('Stripe finalizes some invoices without the grace period: a subscription\'s first invoice when it charges automatically, and invoices cut mid-period (a cancellation, a plan change, a threshold) bill only usage sent before they were created.');

  return {
    ...(rules.provider ? { provider: rules.provider } : {}),
    closesAt: iso(closes),
    graceSeconds: grace,
    state,
    fixable,
    fixableUnderMinor: under,
    fixableOverMinor: over,
    notYetSent: notYet,
    ...(delivery ? { delivery } : {}),
    notes,
  };
}

const day = (t: string) => `${t.slice(0, 16).replace('T', ' ')} UTC`;

/** Below this many events, delivery is described by counts and the slowest event, never by a 95th percentile. */
export const DELIVERY_PERCENTILE_MIN = 20;

/** "median 4s · 95% within 2m · slowest 41 days", without the percentile when there are too few events for one. */
export function deliverySummary(d: DeliveryStats, fmt: (seconds: number) => string, sep = ' · '): string {
  return [`median ${fmt(d.p50Seconds)}`, ...(d.events >= DELIVERY_PERCENTILE_MIN ? [`95% within ${fmt(d.p95Seconds)}`] : []), `slowest ${fmt(d.maxSeconds)}`].join(sep);
}

/** The close window as text lines, for the terminal report. `m` formats minor units with the currency. */
export function formatClose(r: AssuranceReport, m: (minor: number) => string): string[] {
  const c = r.close;
  if (!c) return [];
  const P = providerName(c.provider);
  const now = parseTimestamp(r.generatedAt) ?? 0;
  const closes = parseTimestamp(c.closesAt)!;
  const grace = c.graceSeconds ? `grace ${duration(c.graceSeconds * 1000)}` : 'no grace period';
  const out: string[] = [];
  if (c.state === 'closed') {
    out.push(`${now < closes ? `${P} has already finalized this period's invoices, before the usual close at ${day(c.closesAt)}` : `${P} closed this period's invoice at ${day(c.closesAt)} (${grace})`}: usage sent for it now is not billed; what is still wrong is billed or credited by hand.`);
  } else {
    out.push(`${P} closes this period's invoice at ${day(c.closesAt)}, in ${duration(closes - now)} (${grace}${c.state === 'period_open' ? '; the period is still running' : '; the period has ended'}).`);
    if (c.fixable.length) {
      const money = [c.fixableUnderMinor ? `${m(c.fixableUnderMinor)} not billed` : '', c.fixableOverMinor ? `${m(c.fixableOverMinor)} over-billed` : ''].filter(Boolean).join(', ');
      out.push(`  Fix before then, the normal way (${c.fixable.length})${money ? `: ${money}, confirmed` : ''}:`);
      const byId = new Map(r.discrepancies.map((d) => [d.id, d]));
      for (const f of c.fixable.slice(0, 8)) {
        const d = byId.get(f.id);
        const who = d?.customerName ? `${d.customerName} (${f.customer})` : f.customer;
        const amount = f.amountMinor ? ` (${m(Math.abs(f.amountMinor))} ${f.amountMinor > 0 ? 'not billed' : 'over-billed'}${f.confidence === 'potential' ? ', potential' : ''})` : '';
        out.push(`    ${day(f.deadline)} · ${who} · ${f.action === 'cancel' ? 'cancel the duplicate' : 'send the usage'}${amount}`);
      }
      if (c.fixable.length > 8) out.push(`    …and ${c.fixable.length - 8} more`);
    } else {
      out.push('  Nothing found that needs fixing before then.');
    }
  }
  if (c.notYetSent.events) out.push(`  Not in the send log yet: ${c.notYetSent.events} event${c.notYetSent.events === 1 ? '' : 's'}${c.notYetSent.amountMinor ? ` (${m(c.notYetSent.amountMinor)})` : ''}, newer than its last event: ${c.notYetSent.events === 1 ? 'it' : 'they'} may still be on ${c.notYetSent.events === 1 ? 'its' : 'their'} way. Run again shortly before the close.`);
  const d = c.delivery;
  if (d) {
    const slow = d.slowest[0];
    out.push(`Delivery to ${P}: ${d.events} event${d.events === 1 ? '' : 's'} · ${deliverySummary(d, (x) => duration(x * 1000))}${slow ? ` (${slow.id}, ${slow.customer})` : ''}`);
  }
  for (const n of c.notes) out.push(`  ! ${n}`);
  return out;
}

/** The close window for the Markdown summary. */
export function formatCloseMarkdown(r: AssuranceReport, m: (minor: number) => string): string[] {
  const c = r.close;
  if (!c) return [];
  const P = providerName(c.provider);
  const out: string[] = [];
  if (c.state === 'closed') out.push(`${P} has closed this period's invoice${(parseTimestamp(r.generatedAt) ?? 0) < (parseTimestamp(c.closesAt) ?? 0) ? ' early' : ` (${day(c.closesAt)})`}: corrections now are by hand.`);
  else {
    const money = [c.fixableUnderMinor ? `${m(c.fixableUnderMinor)} not billed` : '', c.fixableOverMinor ? `${m(c.fixableOverMinor)} over-billed` : ''].filter(Boolean).join(', ');
    out.push(`**${P} closes this period's invoice at ${day(c.closesAt)}.** ${c.fixable.length ? `${c.fixable.length} finding${c.fixable.length === 1 ? '' : 's'} can still be fixed the normal way before then${money ? ` (${money}, confirmed)` : ''}.` : 'Nothing found that needs fixing before then.'}`);
  }
  if (c.notYetSent.events) out.push('', `${c.notYetSent.events} event${c.notYetSent.events === 1 ? ' is' : 's are'} not in the send log yet (newer than its last event).`);
  if (c.delivery) out.push('', `Delivery to ${P}: ${c.delivery.events} event${c.delivery.events === 1 ? '' : 's'}, ${deliverySummary(c.delivery, (x) => duration(x * 1000), ', ')}.`);
  for (const n of c.notes) out.push('', `> ${n}`);
  return out;
}
