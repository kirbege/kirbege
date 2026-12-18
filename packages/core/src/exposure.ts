/**
 * Revenue at risk: what the open findings are worth, and how each can be recovered.
 *
 * One function for the CLI report and the hub's dashboard, so their numbers can never disagree. Every open
 * finding lands in exactly one recovery path; the paths add up to the totals, and a finding is counted once
 * however often it is passed in (findings have stable IDs across runs).
 *
 *   before_close  confirmed, and fixable the normal way (send the usage, cancel the duplicate) before its deadline
 *   investigate   potential or to-investigate: confirm it in the provider before acting
 *   manual        confirmed under-billing past the normal way: an invoice item or a one-off charge
 *   credit        confirmed over-billing past cancellation: a credit note or balance adjustment
 *   other         setup fixes and findings with no money attached
 *
 * Money rules, the same as the report's: confirmed totals hold confirmed findings only. Potential amounts are shown
 * beside them and never added in. "To investigate" findings (an unexplained difference) are sized in the report
 * but carry no money here. Revenue at risk is always the pair (confirmed, potential), never one sum.
 *
 * Outcomes (settled findings), the measures revenue-assurance teams report: what was prevented (fixed in the
 * provider before the invoice), billed after the invoice, credited back, and written off. Over-billing stopped before
 * the invoice is counted apart: it brings in no revenue, so it is never part of recovered. Recovered and credited
 * amounts are what someone recorded as actually recovered; written-off money counts confirmed findings only, so a
 * potential finding never becomes confirmed leakage by being written off.
 *
 * All amounts are integer minor units in one currency; findings in another currency are left out and counted.
 */
import type { AssuranceReport } from './assurance.js';
import { addMinor } from './minor.js';

export type RecoveryPath = 'before_close' | 'investigate' | 'manual' | 'credit' | 'other';
export const RECOVERY_PATHS: RecoveryPath[] = ['before_close', 'investigate', 'manual', 'credit', 'other'];

export interface ExposureFinding {
  id: string;
  customer: string;
  period: { start: string; end: string };
  category: string;
  confidence: 'confirmed' | 'potential' | 'investigate';
  /** Positive: not billed. Negative: over-billed. Null: not priced. */
  amountMinor: number | null;
  currency: string;
  /** open and investigating are open; anything else is settled. */
  status: string;
  /** The recovery action and its deadline (recovery.ts). */
  action?: string;
  deadline?: string;
  provider?: string;
  /** For settled findings: how it was settled, and what came back. */
  resolution?: string | null;
  recoveredMinor?: number | null;
  /** The provider document (invoice, invoice item, credit note) behind money billed after or credited. */
  recoveredRef?: string | null;
}

export interface Money { underMinor: number; overMinor: number; count: number }
export interface PathTotals extends Money {
  /** The earliest deadline among the path's findings, when it has one (before_close). */
  nextDeadline?: string;
}

export interface Outcome { minor: number; count: number }
export interface Outcomes {
  /** Usage not billed, resolved as usage corrected: fixed in the provider before the invoice, so it was billed. */
  prevented: Outcome;
  /** Over-billing, resolved as usage corrected: stopped before the invoice. Not revenue, so never in recovered. */
  overPrevented: Outcome;
  /** Resolved as invoiced: billed by hand after the invoice (invoice item, one-off charge). */
  billedAfter: Outcome;
  /** Resolved as credited: over-billing returned to the customer. */
  credited: Outcome;
  /** Resolved as written off. Money: the impact of confirmed findings only; count: all of them. */
  writtenOff: Outcome;
  /** Resolved as not an issue. */
  falsePositive: number;
  /** Ignored (accepted risk without a resolution). */
  ignored: number;
}

export interface Exposure {
  currency: string;
  asOf: string;
  /** Open, confirmed: proven by the data. */
  confirmed: Money;
  /** Open, potential: rests on a model of the provider's rules or a heuristic match. Never part of confirmed. */
  potential: Money;
  /** Open findings to investigate: an unexplained difference, with no money counted. */
  investigateCount: number;
  /**
   * The size of the open differences to investigate, as priced in their reports. A size, not money at risk: it is
   * never part of confirmed or potential, of a recovery path or of a category. Shown so that a first report whose
   * every finding is "to investigate" does not read as nothing found.
   */
  investigate: Money;
  /** Not billed, open: confirmed and potential, kept apart. */
  revenueAtRisk: { confirmedMinor: number; potentialMinor: number };
  paths: Record<RecoveryPath, PathTotals>;
  /** Settled findings: revenue billed after all, and over-billing credited back. */
  recoveredMinor: number;
  refundedMinor: number;
  /** Billed after or credited with no provider document recorded: shown apart, never counted as recovered. */
  unevidencedMinor: number;
  /** Every settled finding by how it was settled. */
  outcomes: Outcomes;
  customers: number;
  periods: number;
  byCategory: { category: string; confirmed: Money; potential: Money }[];
  byProvider: { provider: string; confirmed: Money; potential: Money }[];
  /** Findings left out because they are in another currency. */
  otherCurrency: number;
  openCount: number;
}

const OPEN = new Set(['open', 'investigating', 'new', 'acknowledged', 'correction_prepared']);
export const isOpenStatus = (s: string) => OPEN.has(s);
const RECOVERED = new Set(['invoiced', 'usage_corrected']);

const none = (): Outcome => ({ minor: 0, count: 0 });
const zero = (): Money => ({ underMinor: 0, overMinor: 0, count: 0 });
function add(m: Money, amount: number | null) {
  m.count++;
  if (amount !== null && amount > 0) m.underMinor = addMinor(m.underMinor, amount);
  if (amount !== null && amount < 0) m.overMinor = addMinor(m.overMinor, -amount);
}

/** The recovery path of one open finding, at a moment. */
export function recoveryPath(f: Pick<ExposureFinding, 'confidence' | 'amountMinor' | 'action' | 'deadline'>, now: Date): RecoveryPath {
  if (f.confidence !== 'confirmed') return 'investigate';
  const a = f.amountMinor;
  if (a === null || a === 0) return 'other';
  if ((f.action === 'resend' || f.action === 'cancel') && f.deadline && Date.parse(f.deadline) > now.getTime()) return 'before_close';
  return a > 0 ? 'manual' : 'credit';
}

export function exposureOf(findings: readonly ExposureFinding[], opts: { currency: string; now: Date }): Exposure {
  const cur = opts.currency.toLowerCase();
  // One finding, one count: the last copy of an ID wins (the latest evidence).
  const byId = new Map<string, ExposureFinding>();
  let otherCurrency = 0;
  for (const f of findings) {
    if (f.currency.toLowerCase() !== cur) { otherCurrency++; continue; }
    byId.set(f.id, f);
  }
  const paths = Object.fromEntries(RECOVERY_PATHS.map((p) => [p, zero()])) as Record<RecoveryPath, PathTotals>;
  const confirmed = zero(), potential = zero(), investigate = zero();
  const customers = new Set<string>(), periods = new Set<string>();
  const cats = new Map<string, { confirmed: Money; potential: Money }>();
  const provs = new Map<string, { confirmed: Money; potential: Money }>();
  let investigateCount = 0, recoveredMinor = 0, refundedMinor = 0, unevidencedMinor = 0, openCount = 0;
  const outcomes: Outcomes = { prevented: none(), overPrevented: none(), billedAfter: none(), credited: none(), writtenOff: none(), falsePositive: 0, ignored: 0 };
  for (const f of byId.values()) {
    if (!isOpenStatus(f.status)) {
      // Billed after all and credited count only with the document that shows them; corrected usage needs none.
      const needsDoc = f.resolution === 'invoiced' || f.resolution === 'credited';
      const amount = f.recoveredMinor && f.recoveredMinor > 0 ? f.recoveredMinor : 0;
      const over = f.amountMinor !== null && f.amountMinor < 0;
      const under = f.amountMinor !== null && f.amountMinor > 0;
      // A credit does not settle usage nobody billed, nor an invoice over-billing: the finding was settled as the other.
      // One with no amount is not known to be either, and what was recorded for it counts as it was settled.
      const wrongWay = (f.resolution === 'credited' && under) || (f.resolution === 'invoiced' && over);
      const back = (needsDoc && !f.recoveredRef) || wrongWay ? 0 : amount;
      if (needsDoc && !f.recoveredRef) unevidencedMinor = addMinor(unevidencedMinor, amount);
      if (back) {
        if (f.resolution && RECOVERED.has(f.resolution) && !over) recoveredMinor = addMinor(recoveredMinor, back);
        else if (f.resolution === 'credited') refundedMinor = addMinor(refundedMinor, back);
      }
      if (f.status === 'ignored') outcomes.ignored++;
      else if (f.status === 'resolved') {
        const o = f.resolution === 'usage_corrected' ? (over ? outcomes.overPrevented : outcomes.prevented) : f.resolution === 'invoiced' ? outcomes.billedAfter : f.resolution === 'credited' ? outcomes.credited : f.resolution === 'written_off' ? outcomes.writtenOff : null;
        if (f.resolution === 'not_an_issue') outcomes.falsePositive++;
        if (o) {
          o.count++;
          if (o === outcomes.writtenOff) o.minor += f.confidence === 'confirmed' && f.amountMinor ? Math.abs(f.amountMinor) : 0;
          else o.minor += back;
        }
      }
      continue;
    }
    openCount++;
    customers.add(f.customer);
    periods.add(`${f.period.start}/${f.period.end}`);
    const path = recoveryPath(f, opts.now);
    // Money in a path follows the same rule as the totals: to-investigate findings carry none.
    const money = f.confidence === 'investigate' ? null : f.amountMinor;
    add(paths[path], money);
    if (path === 'before_close' && f.deadline && (!paths[path].nextDeadline || f.deadline < paths[path].nextDeadline!)) paths[path].nextDeadline = f.deadline;
    if (f.confidence === 'investigate') { investigateCount++; add(investigate, f.amountMinor); continue; }
    const bucket = f.confidence === 'confirmed' ? 'confirmed' : 'potential';
    add(bucket === 'confirmed' ? confirmed : potential, money);
    const c = cats.get(f.category) ?? { confirmed: zero(), potential: zero() };
    add(c[bucket], money);
    cats.set(f.category, c);
    const pv = f.provider ?? 'unknown';
    const p = provs.get(pv) ?? { confirmed: zero(), potential: zero() };
    add(p[bucket], money);
    provs.set(pv, p);
  }
  const size = (m: Money) => m.underMinor + m.overMinor;
  // Largest confirmed money first, then potential.
  const sorted = <T extends { confirmed: Money; potential: Money }>(xs: T[]) => xs.sort((a, b) => size(b.confirmed) - size(a.confirmed) || size(b.potential) - size(a.potential));
  return {
    currency: cur,
    asOf: opts.now.toISOString(),
    confirmed, potential, investigateCount, investigate,
    revenueAtRisk: { confirmedMinor: confirmed.underMinor, potentialMinor: potential.underMinor },
    paths, recoveredMinor, refundedMinor, unevidencedMinor, outcomes,
    customers: customers.size, periods: periods.size,
    byCategory: sorted([...cats.entries()].map(([category, v]) => ({ category, ...v }))),
    byProvider: sorted([...provs.entries()].map(([provider, v]) => ({ provider, ...v }))),
    otherCurrency, openCount,
  };
}

/** The exposure of one report's findings (their statuses as carried by --previous). */
export function exposureFromReport(r: AssuranceReport, now: Date, provider?: string): Exposure {
  return exposureOf(r.discrepancies.map((d) => ({
    id: d.id, customer: d.customer, period: d.period, category: d.category, confidence: d.confidence,
    amountMinor: d.impact.amountMinor, currency: d.impact.currency ?? r.currency, status: d.status,
    ...(d.recovery?.action ? { action: d.recovery.action } : {}),
    ...(d.recovery?.deadline ? { deadline: d.recovery.deadline } : {}),
    ...(provider ? { provider } : {}),
    ...(d.resolution ? { resolution: d.resolution.kind, recoveredMinor: d.resolution.recoveredMinor ?? null, recoveredRef: d.resolution.reference ?? null } : {}),
  })), { currency: r.currency, now });
}
