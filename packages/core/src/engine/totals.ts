/**
 * Layer 3 against layer 1: each customer's total in the ledger against what was billed, after the event-level
 * findings. What the events explain is not reported twice; a provider shortfall that covers predicted drops
 * confirms them, and a count above the ledger is tested the same way against the sends read as counted twice.
 *
 * The two directions are not classed alike. A row in the ledger is evidence that usage happened, so a count below
 * it is confirmed. A row the ledger lacks is weak evidence that usage did not happen (an export is filtered, cut at
 * the period's edges, or fed by a second sender), so a count above it is potential: true if the ledger holds all of
 * the customer's billable usage. One ratio shared by most customers is neither: the two sides count different things.
 */
import type { AppUsageRecord, Evidence } from '../assurance.js';
import { ANSWER_UNSETTLED, claim, claimable, D, ledgerTime, proven, shownBy, stands, unproven, type Draft, type EngineContext } from './context.js';
import type { BilledSource, InvoiceLayer } from './invoices.js';
import type { GrownResend, TotalReset, UnitsDiffer } from './events.js';
import type { Settlement } from './settle.js';
import type { RepeatedRows } from './ledger.js';
import { sentAhead, traceTotals } from './trace.js';
import type { Decimal } from '../decimal.js';

/**
 * Ratios within this share of the median are one ratio. A unit or a multiplier gives every customer the same ratio
 * exactly, so the band is narrow. At 1% the accuracy benchmark held one month in 2,000 in which three customers had
 * each been over-counted by about 56% for separate reasons; at 0.1% it holds none.
 */
const RATIO_TOLERANCE = '0.001';
/** Fewer customers than this show no pattern: two customers can double for two reasons. */
const RATIO_MIN_CUSTOMERS = 3;
/** The share of the compared customers that must show the ratio. Faults planted one by one never reach it (accuracy benchmark). */
const RATIO_MIN_SHARE = '0.8';

export interface CommonRatio {
  ratio: Decimal;
  /** The customers at the ratio. */
  customers: Set<string>;
  /** Every customer compared, with its own ratio: once most share one, no customer's count is comparable with its records. */
  ratios: Map<string, Decimal>;
  compared: number;
}

/**
 * The customers billed at one common ratio of what their records (and the events matched to them) predict, when
 * they are most of the customers compared. Usage lost or added event by event moves each customer by its own amount;
 * one ratio for most of them means the two sides do not count the same thing: a unit, a multiplier at the provider,
 * a filter on one side. Their differences then prove nothing about any one customer, in either direction.
 */
export function commonRatio(predicted: Map<string, Decimal>, billed: Map<string, Decimal>, tol: Decimal): CommonRatio | null {
  const ratios: { c: string; r: Decimal }[] = [];
  const every = new Map<string, Decimal>();
  let compared = 0;
  for (const [c, want] of predicted) {
    const got = billed.get(c);
    // Nothing recorded or nothing counted is no ratio: a customer the provider counted nothing for is its own case.
    if (got === undefined || !want.greaterThan(tol) || !got.greaterThan(0)) continue;
    compared++;
    every.set(c, got.div(want));
    if (got.minus(want).abs().greaterThan(tol)) ratios.push({ c, r: got.div(want) });
  }
  if (ratios.length < RATIO_MIN_CUSTOMERS) return null;
  ratios.sort((a, b) => a.r.comparedTo(b.r));
  const median = ratios[Math.floor(ratios.length / 2)]!.r;
  const near = ratios.filter((x) => x.r.minus(median).abs().lessThanOrEqualTo(median.times(RATIO_TOLERANCE)));
  if (near.length < RATIO_MIN_CUSTOMERS || new D(near.length).lessThan(new D(compared).times(RATIO_MIN_SHARE))) return null;
  return { ratio: median, customers: new Set(near.map((x) => x.c)), ratios: every, compared };
}

/** Units that counts come in: seconds in a minute or an hour, tokens in thousands or millions, bytes in KiB, MiB or GiB. */
const UNIT_SIZES = [60, 1000, 1024, 3600, 1_000_000, 1_048_576, 1_073_741_824];
/** Whether one quantity is the other counted in a usual unit, and rounded or not: 60,500 tokens as 60.5, 60 or 61 thousand. */
export function usualUnit(a: Decimal, b: Decimal): boolean {
  const [more, less] = a.greaterThan(b) ? [a, b] : [b, a];
  return less.greaterThan(0) && more.greaterThanOrEqualTo(less.times(2)) && UNIT_SIZES.some((k) => more.div(k).minus(less).abs().lessThan(1));
}

/**
 * Totals recorded and counted that nothing shows to be in one unit: for no customer is one of the two less than twice the
 * other. Half the usage lost looks the same as seconds against minutes with an event lost, so this proves neither.
 */
function maybeAnotherUnit(pairs: { recorded: Decimal; other: Decimal }[]): boolean {
  return pairs.length > 0 && !pairs.some(({ recorded: a, other: b }) => a.lessThan(b.times(2)) && b.lessThan(a.times(2)));
}

/** What a run's totals say of whether the two sides count the same thing. */
export interface Ratios {
  /** One ratio for most customers. */
  common: CommonRatio | null;
  /** Customers too few to show one, whose count looks like another unit, or who share a ratio: nothing is confirmed, with why. */
  unclear: Map<string, string>;
}

/** The common ratio of what was billed to what the records, and the events matched to them, predict; `skip` names customers not to compare. */
export function ratioOfRecords(ledger: Map<string, Decimal>, billed: Map<string, Decimal>, explained: Map<string, Decimal>, tol: Decimal, skip: (customer: string) => boolean): Ratios {
  const predicted = new Map<string, Decimal>();
  for (const [c, l] of ledger) {
    if (skip(c)) continue;
    // A count that equals the records is at no ratio of them, whatever the send log predicts beside it (a batch it
    // reads as counted twice, which the provider did not count): that reading is tested per customer in compareTotals.
    const same = billed.get(c)?.minus(l).abs().lessThanOrEqualTo(tol) ?? false;
    predicted.set(c, same ? l : l.minus(explained.get(c) ?? new D(0)));
  }
  const common = commonRatio(predicted, billed, tol);
  const unclear = new Map<string, string>();
  if (common) return { common, unclear };
  const pairs = [...predicted].map(([c, recorded]) => ({ c, recorded, other: billed.get(c) ?? new D(0) })).filter((p) => p.recorded.greaterThan(tol) && p.other.greaterThan(0));
  const off = pairs.filter((p) => p.recorded.minus(p.other).abs().greaterThan(tol));
  const ratio = (p: typeof pairs[number]) => p.other.div(p.recorded);
  // Several customers, and none whose totals agree: nothing shows that the two sides count the same thing. (Where one's
  // agree, they do, and a customer who is off was billed wrong.)
  const agrees = off.length < pairs.length;
  const alike = agrees ? [] : off.filter((p) => off.some((x) => x !== p && ratio(p).minus(ratio(x)).abs().lessThanOrEqualTo(ratio(p).times(RATIO_TOLERANCE))));
  if (!agrees && pairs.length > 1) {
    const at = alike.length === 0 ? '' : `, and ${alike.length === 2 && pairs.length === 2 ? 'both' : alike.length} were counted at ${ratioWords(ratio(alike[0]!))} times what your records hold`;
    for (const p of off) unclear.set(p.c, `none of the ${pairs.length} customers compared was counted at what your records hold${at}: a unit, a multiplier or a filter on one side does that, and so do ${pairs.length} separate losses`);
  } else if (maybeAnotherUnit(pairs)) {
    for (const p of off) unclear.set(p.c, `${p.c} was counted at ${ratioWords(ratio(p))} times what your records hold, and no customer's count is close enough to their records to show that the two sides count the same thing: tokens against thousands, or seconds against minutes, look like this too`);
  }
  return { common, unclear };
}

/** Says of a finding in units that the two sides do not count the same thing: what its units are worth is then not known. */
function unitsNotKnown(d: Draft, ref: string, why: string): void {
  if (d.units === undefined || d.measure !== 'units' || d.cause === 'systematic_difference' || d.amountMinor !== undefined) return;
  d.confidence = 'investigate';
  d.amountMinor = null;
  d.method = `Not priced: ${why}. What these units are worth is not known until both sides count the same thing.`;
  d.evidence.push({ kind: 'model', ref, detail: `to investigate, and not priced: ${why}` });
}

/** Invoice lines named as evidence of one total: a report holds at most 50 pieces of evidence for a finding. */
const MAX_LINES_CITED = 25;

/** What a count above the ledger rests on, said on every finding that claims it. */
/** What a finding rests on where the count is the recorder's, in a test (submittedByRecorder). */
const recorderCounted = (input: EngineContext['input']): Evidence => ({ kind: 'model', ref: input.submittedSource ?? 'recording', detail: 'a test: Kirbege\'s recorder answered every request as the provider, so what it counted, by its model of the provider\'s rules, stands for the provider\'s count. Against the real provider the same sends may be counted differently' });
const assumesComplete = (customer: string): Evidence => ({ kind: 'model', ref: 'assumption', detail: `potential, not confirmed: it is an over-charge only if your records hold all of ${customer}'s billable usage for the period (no second sender, no rows filtered out, nothing cut at the period's edges)` });

/** "2", "1000", "0.001", "1.25": a ratio for a sentence. */
const ratioWords = (r: Decimal) => new D(r.toSignificantDigits(4)).toString();

/** How a total that stands behind a finding is written: taken off again where the findings together are more than it shows. */
const COVERS = 'which covers this event';

/**
 * The last word on what the send log says about one customer: what is confirmed never exceeds the difference between the
 * records and what was billed. `difference` is that difference (positive: billed less), and `left` what it leaves for
 * these findings once everything else known about the customer is taken out; a side is confirmed only when both hold
 * all of it. Findings that point both ways can cancel out, and then nothing but the log says that any of them stands.
 */
function confirmOnlyShown(findings: Draft[], difference: Decimal, left: Decimal, tol: Decimal, why: (claimed: Decimal) => Evidence): void {
  for (const side of [1, -1]) {
    const claims = findings.filter((d) => proven(d) && d.units!.times(side).greaterThan(0));
    const claimed = claims.reduce((s, d) => s.plus(d.units!.times(side)), new D(0));
    const shown = D.min(difference.times(side), left.times(side));
    if (claims.length === 0 || shown.greaterThanOrEqualTo(claimed.minus(tol))) continue;
    for (const d of claims) {
      unproven(d);
      d.evidence = [...d.evidence.filter((e) => !e.detail.endsWith(COVERS)), why(claimed)];
    }
  }
}

export function compareTotals(
  ctx: EngineContext,
  layers: {
    ledger: Map<string, Decimal>; unmappedRows: Map<string, AppUsageRecord[]>; billedSource: BilledSource; billed: Map<string, Decimal>;
    invoicesFor: InvoiceLayer['invoicesFor']; modelDropped: Map<string, Draft[]>; explained: Map<string, Decimal>; eventLevel: boolean;
    /** Where a customer's running total fell inside the period, on a meter that keeps the last value (engine/events.ts). */
    resets?: Map<string, TotalReset[]>;
    /** Sends not counted because their identifier was already used, though they carried more units (engine/events.ts). */
    grown?: Map<string, GrownResend[]>;
    /** "Never sent" events dated after the send log's end: confirmed or withdrawn here by what was billed. */
    afterLog?: Map<string, Draft[]>;
    /** "Never sent" events inside the send log's time: kept confirmed only if what was billed shows the shortfall too. */
    absentFromLog?: Map<string, Draft[]>;
    /** Usage quantities on invoices, per customer: the evidence for the above when the provider's count was not read. */
    invoicedUsage?: Map<string, Decimal>;
    /** Customers whose invoiced quantity is the period's usage (engine/invoices.ts): only theirs is such evidence. */
    invoicedUsageExact?: Set<string>;
    /** Customers with ledger rows that have no time (they may belong to another period): never confirmed here. */
    undated?: Set<string>;
    /** Units of ledger rows that repeat another exactly, per customer (engine/ledger.ts): never confirmed. */
    repeated?: RepeatedRows;
    /** Customers whose provider usage could not be read, with why: compared with nothing, reported to investigate. */
    unread?: Map<string, string>;
    /** Units counted after the invoice was finalized, per customer, when only totals were compared (assurance.ts). */
    lateUnits?: Map<string, Decimal>;
    /** Sends the model reads as counted beyond the ledger (engine/events.ts): what was billed confirms or refutes them. */
    modelExcess?: Map<string, Draft[]>;
    /** Findings read from the send log and the ledger side by side (engine/events.ts): kept unless the count says otherwise. */
    sentWrong?: Map<string, Draft[]>;
    /** Customers whose invoiced usage is not this period's (engine/invoices.ts): compared, and never confirmed. */
    invoicedOutside?: Set<string>;
    /** Whether a customer's invoices may not hold all of the period's usage yet, and the customers left out for it (engine/invoices.ts). */
    awaiting?: InvoiceLayer['awaiting'];
    awaited?: Set<string>;
    /** Customers whose invoice is compared, and where less on it is not proof of a loss, with why (engine/invoices.ts). */
    unsure?: InvoiceLayer['unsure'];
    /** Customers whose usage lines bill part of the period only (engine/invoices.ts). */
    partBilled?: InvoiceLayer['partBilled'];
    /** When each customer was billed for something, where that is not all of the period (engine/invoices.ts). */
    billedTime?: InvoiceLayer['billedTime'];
    /** Units counted after the customer's billing ended, above their records: on no invoice, so no excess (engine/settle.ts). */
    uncharged?: Settlement['uncharged'];
    /** What the requests in the send log predict was counted, per customer (engine/events.ts), where a send log was read. */
    predicted?: Map<string, Decimal>;
    /** Customers whose records are compared with their invoice, or not at all, whatever the provider counted (engine/settle.ts). */
    settled?: Settlement['counts'];
    /** Whether the totals show that both sides count the same thing, where it was worked out before that. */
    ratios?: Ratios;
    /** The events sent say that the two sides do not, or may not, count the same thing (engine/events.ts). */
    unitsDiffer?: UnitsDiffer | null;
  },
): string[] {
  const { input, aggregation, drafts, notChecked, tol, rowUnits, fmt } = ctx;
  // What stands behind an event the provider did not count. Where other findings move the customer's total as well (a
  // repeat counted, a quantity sent too high), the net difference is not what covers the event: what is left is.
  const shortBy = (gap: Decimal, room: Decimal) => {
    const side = room.isNegative() ? 'above' : 'below';
    return gap.minus(room).abs().lessThanOrEqualTo(tol)
      ? `${fmt(gap.abs())} ${side} the ledger`
      : `${fmt(room.abs())} ${side} the ledger once the units the other findings explain are taken out`;
  };
  const { ledger, unmappedRows, billedSource, billed, invoicesFor, modelDropped, explained, eventLevel } = layers;
  const afterLog = layers.afterLog ?? new Map<string, Draft[]>();
  const absentFromLog = layers.absentFromLog ?? new Map<string, Draft[]>();
  const undated = layers.undated ?? new Set<string>();
  const repeated: RepeatedRows = layers.repeated ?? new Map();
  const unread = layers.unread ?? new Map<string, string>();
  const { warnings } = ctx;
  // Invoices that bill less than the ledger while one for the period is still to come (or was not read): what is missing
  // from them may be on that one, so it is no shortfall.
  const partlyInvoiced = (c: string, invoiced: Decimal) => Boolean(layers.awaiting?.(c)) && (ledger.get(c) ?? new D(0)).minus(invoiced).greaterThan(tol);
  // An invoice that bills part of the period, short of a ledger that may hold usage from the rest of it: the shortfall
  // may be that usage, which is not the invoice's to bill.
  const outsideBilled = (c: string, invoiced: Decimal) => layers.partBilled?.get(c)?.holdsUsage === false && (ledger.get(c) ?? new D(0)).minus(invoiced).greaterThan(tol);
  for (const [c, rows] of unmappedRows) {
    const u = aggregation === 'last' ? new D(rows.at(-1)!.quantity) : rows.reduce((t, r) => t.plus(rowUnits(r)), new D(0));
    drafts.push({
      category: 'unmapped_customer', confidence: 'investigate', customer: c, key: 'unmapped',
      cause: 'unmapped_customer',
      title: `${c} has ${fmt(u)} units of usage but no ${input.unmapped!.provider} customer in ${input.unmapped!.source}: add it to the map, or set the customer up for billing`,
      expected: fmt(u), actual: '0', measure: 'units', units: u,
      evidence: [{ kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${rows.reduce((n, r) => n + (r.count ?? 1), 0)} rows, ${fmt(u)} units` }, { kind: 'model', ref: input.unmapped!.source, detail: `no ${input.unmapped!.provider} customer is mapped to ${c}` }],
    });
  }
  const customers = [...new Set([...ledger.keys(), ...billed.keys(), ...invoicesFor.keys()])].sort();

  // One ratio for most customers, against the provider's count or the invoices: found before any customer is judged,
  // because a count that is not comparable can neither confirm nor refute anything about one of them.
  const comparedWith = billedSource === 'invoice' ? 'invoices' : 'provider';
  let common: CommonRatio | null = null;
  let unclear = new Map<string, string>();
  /** Customers with a difference that no event explains: where the events explain all of it, a unit does not. */
  const leftOver = new Set<string>();
  if (billedSource === 'provider' || billedSource === 'invoice') {
    const skip = (c: string) => undated.has(c) || (billedSource === 'provider' && unread.has(c)) || (billedSource === 'invoice' && (!layers.invoicedUsageExact?.has(c) || partlyInvoiced(c, billed.get(c) ?? new D(0)) || outsideBilled(c, billed.get(c) ?? new D(0))));
    ({ common, unclear } = layers.ratios ?? ratioOfRecords(ledger, billed, explained, tol, skip));
    if (common) {
      const n = common.customers.size;
      const times = ratioWords(common.ratio);
      warnings.push(`${n} of the ${common.compared} customers compared were ${billedSource === 'invoice' ? 'invoiced for' : 'counted at'} ${times} times what your records hold, each within 0.1% of that ratio. Usage lost or added event by event does not move every customer alike: the two sides most likely count different things (a unit, a multiplier at the ${billedSource === 'invoice' ? 'provider' : 'provider or in its export'}, a filter on one side). Their differences are reported to investigate and no amount is claimed. If both sides do count the same thing, each of these customers is billed ${times} times what you recorded.`);
    }
  }

  // The event-level findings that say a customer was counted beyond the ledger, as they stand before the totals are
  // compared: what they claim is not claimed again by a total.
  const countedBeyond = new Map<string, Draft[]>();
  for (const d of drafts) if (d.units?.isNegative()) countedBeyond.set(d.customer, [...(countedBeyond.get(d.customer) ?? []), d]);
  const withdrawn = new Set<Draft>();
  const withdraw = (ds: Draft[]) => {
    const out = new Set(ds);
    let kept = 0;
    for (const d of drafts) if (!out.has(d)) drafts[kept++] = d;
    drafts.length = kept;
    for (const d of ds) withdrawn.add(d);
  };
  // The customers the ledger has any row for (billable or not, in the period or not): the export covers them, so
  // "nothing recorded in the period" is a statement about their usage and not about the export.
  const knownToLedger = new Set<string>();
  // A lead on a count above the ledger, from the ledger itself: the units each customer's records mark as not
  // billable in the period. (Usage dated before the period would be another, but a compact read of the ledger keeps
  // no row from outside the period, and a report must not depend on how the ledger was read.)
  const nonBillable = new Map<string, Decimal>();
  for (const r of input.usage) {
    knownToLedger.add(r.customer);
    if (r.billable !== false || r.count === 0) continue;
    const t = r.timestamp === undefined ? null : ledgerTime(r.timestamp);
    if (t !== null && (t < ctx.start || t >= ctx.end)) continue;
    nonBillable.set(r.customer, (nonBillable.get(r.customer) ?? new D(0)).plus(rowUnits(r)));
  }

  /**
   * How much of a surplus is a count above the ledger itself, and so a potential over-charge. Only against the
   * provider's count, invoices that state the period's usage, or the count of Kirbege's recorder where it answered
   * every request as the provider in a test (submittedByRecorder). Never more than the count stands above the recorded
   * total once the events already reported as counted beyond the ledger are taken off: a surplus that exists only
   * because the send log predicts a shortfall the count does not show is the model and the count disagreeing. And
   * nothing for a customer the ledger has no row for at all: the export may not cover them.
   */
  const firmExcess = (c: string, l: Decimal, b: Decimal, residual: Decimal): Decimal => {
    const comparable = billedSource === 'provider' || (billedSource === 'invoice' && Boolean(layers.invoicedUsageExact?.has(c)))
      || (billedSource === 'model' && input.submittedByRecorder === true);
    if (!comparable || !(l.greaterThan(0) || knownToLedger.has(c))) return new D(0);
    const reported = (countedBeyond.get(c) ?? []).reduce((t, d) => (withdrawn.has(d) ? t : t.minus(d.units!)), new D(0));
    return D.max(D.min(residual.neg(), b.minus(l).minus(reported)), 0);
  };

  // Billed for another customer's event, by the send log, and the provider gave no total for them: nothing it counted
  // shows the charge, and there is no total to price it from.
  const uncounted = new Set<string>();
  if (billedSource === 'provider') {
    for (const [c, ds] of layers.sentWrong ?? []) {
      if (billed.has(c) || ledger.has(c)) continue;
      uncounted.add(c);
      for (const d of ds) {
        unproven(d);
        d.amountMinor = null;
        d.method = `Not priced: no usage total was read for ${c}, so what these units cost them is not known.`;
        d.evidence.push({ kind: 'provider_total', ref: input.providerSource ?? 'provider', detail: `no usage total was read for ${c}, so the provider's count does not show this` });
      }
    }
  }

  // Totals: ledger vs billed, after event-level findings.
  if (billedSource) {
    for (const c of customers) {
      if (uncounted.has(c)) continue;
      const l = ledger.get(c) ?? new D(0);
      const why = billedSource === 'provider' ? unread.get(c) : undefined;
      if (why !== undefined) {
        // Nothing to compare with: what the events already prove stands; the rest is unknown.
        const rest = l.minus(explained.get(c) ?? new D(0));
        if (rest.abs().greaterThan(tol)) {
          drafts.push({
            category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'total',
            cause: 'provider_unread',
            title: `${input.providerSource ?? 'The provider'} gave no usage to compare for ${c} (${why}), so ${fmt(rest)} units in the ledger could not be compared`,
            expected: fmt(l), actual: 'unknown', measure: 'units', units: rest,
            evidence: [
              { kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${fmt(l)} billable units in the period` },
              { kind: 'provider_total', ref: input.providerSource ?? 'provider', detail: `${c}: ${why}` },
            ],
          });
        }
        continue;
      }
      const unpaid = billedSource === 'provider' ? layers.uncharged?.get(c) ?? new D(0) : new D(0);
      const b = (billed.get(c) ?? new D(0)).minus(unpaid);
      const gap = l.minus(b); // positive = units not billed
      const countedFor = unpaid.isZero() ? `${fmt(b)} for ${c}` : `${fmt(b.plus(unpaid))} for ${c} (${fmt(unpaid)} of them after its billing ended, and on no invoice)`;
      // An event of 0 units changes no total, so no total shows whether it was counted: none confirms or withdraws it.
      const moves = (ds: Draft[] | undefined) => (ds ?? []).filter((d) => !d.units!.isZero());
      const potentials = moves(modelDropped.get(c));
      const sum = (ds: Draft[]) => ds.reduce((s, d) => s.plus(d.units!), new D(0));
      // The shortfall the findings explain on the send log's word alone (sends it reads as dropped, events it lacks),
      // as the blocks below leave it. A count is read as showing an excess only without it: a repeat and a predicted
      // drop of the same size would otherwise each stand behind the other under a count that equals the ledger.
      const usage = (ds: Draft[]) => sum(ds.filter((d) => d.units!.isPositive()));
      let predictedShort = usage(potentials);
      // And the other way round: the excess the send log alone predicts (sends it reads as counted beyond the ledger),
      // which the count has not tested yet. A count is read as showing a shortfall only without it, so a "never sent"
      // event or a predicted drop is not confirmed by a count that is short only if those sends were counted.
      const beyond = moves(layers.modelExcess?.get(c));
      // A negative send the ledger lacks is a correction: it takes units off the count, and is no excess itself.
      const corrections = beyond.filter((d) => d.units!.isPositive());
      let over = beyond.filter((d) => d.units!.isNegative());
      const predictedOver = over.reduce((s, d) => s.plus(d.units!.abs()), new D(0));
      let sentWrong = moves(layers.sentWrong?.get(c)).filter((d) => !withdrawn.has(d));
      // Everything read from the send log for this customer, and the difference the count leaves for it once the rest is
      // taken out: what confirmOnlyShown holds the confirmed ones to, after the blocks below have judged each kind.
      const fromLog = [...potentials, ...moves(absentFromLog.get(c)), ...moves(afterLog.get(c)), ...beyond, ...sentWrong];
      const leftForLog = gap.minus(explained.get(c) ?? new D(0)).plus(sum(fromLog));
      const restsOnExcess = (says: string) => `${says}, which is short by these units only if the ${fmt(predictedOver)} units the send log alone reads as counted beyond the ledger for ${c} were counted as well: the count does not show the shortfall on its own`;
      // "Never sent" events inside the send log's time. The log's silence alone is not proof: a send log is written
      // after the request and can miss a line (a crash between the two, a failed write, a sender that does not log).
      // Where the provider's count or an invoice was read, it must show the shortfall as well. If it covers these
      // events (beyond what the certain findings explain) they stay confirmed; if it shows none, the gap is in the
      // log and nothing is reported; in between, they cannot all be missing, so none is confirmed.
      // An invoice is such evidence only when its quantity is this period's usage: one that reaches outside the
      // period (a month-to-date draft read for a day) or shows no quantity leaves the findings on the log's word.
      const absent = moves(absentFromLog.get(c));
      const partial: boolean = billedSource !== 'provider' && partlyInvoiced(c, (billedSource === 'invoice' ? b : layers.invoicedUsage?.get(c)) ?? new D(0));
      const invoiceProves: boolean = Boolean(layers.invoicedUsageExact?.has(c)) && !outsideBilled(c, (billedSource === 'invoice' ? b : layers.invoicedUsage?.get(c)) ?? new D(0));
      // An invoice whose lines leave a doubt (a draft, usage nobody could place) is short for a reason it may hold itself.
      const unsure = layers.unsure?.get(c);
      // Most customers are billed at one ratio of their records: what was billed is then not comparable with any
      // compared customer's records, whether this one is at the ratio or off it (a difference on top of the unit).
      const at = layers.settled?.get(c);
      const held = !at && (common?.ratios.has(c) ?? false);
      const proof: { kind: 'provider' | 'invoice'; total: Decimal } | null = held ? null : billedSource === 'provider' ? { kind: 'provider', total: b }
        : billedSource === 'invoice' ? (invoiceProves ? { kind: 'invoice', total: b } : null)
        : billedSource === 'model' && invoiceProves && layers.invoicedUsage?.has(c) ? { kind: 'invoice', total: layers.invoicedUsage.get(c)! } : null;
      if (proof) for (const d of absentFromLog.get(c) ?? []) if (d.units!.isZero()) claimable(d); // the log's silence is all there is
      if (absent.length > 0 && proof && !undated.has(c)) {
        const shortfall = l.minus(proof.total);
        // Against the provider's count, sent events the model predicts dropped (and events after the log's end) may
        // be part of the shortfall too: they do not reduce what is left for these. Against an invoice read beside
        // the model's totals, only these events were explained from the ledger, so the whole shortfall is theirs.
        const certain = proof.kind === billedSource ? (explained.get(c) ?? new D(0)).minus(sum(absent)).minus(sum(potentials)).minus(sum(afterLog.get(c) ?? [])) : new D(0);
        const room = shortfall.minus(certain);
        const fromInvoice = proof.kind === 'invoice';
        const source = (fromInvoice ? input.invoicesSource : input.providerSource) ?? (fromInvoice ? 'invoice' : 'provider');
        const says = `${fromInvoice ? `the invoice bills ${fmt(proof.total)} for ${c}` : `the provider counted ${countedFor}`}`;
        const { covered, refuted, part } = shownBy(room, absent, tol);
        const explain = (units: Decimal) => { if (proof.kind === billedSource) explained.set(c, (explained.get(c) ?? new D(0)).plus(units)); };
        if (covered.length > 0) {
          const claimed = sum(covered);
          // What the count is short by on its own, without the excess the send log alone predicts beside it. (What the
          // log predicts as missing is already left out of `certain`, so a refund the count lacks needs no such test.)
          const shown = proof.kind !== billedSource || !claimed.isPositive() || room.minus(predictedOver).greaterThanOrEqualTo(claimed.minus(tol));
          for (const d of covered) {
            if (!shown) unproven(d);
            // An invoice that may not bill everything yet is short for that reason alone: it stands behind nothing.
            if (fromInvoice && (partial || unsure)) continue;
            if (shown && d.cause !== 'never_sent') {
              // Sent, with an error for an answer: the total says it was not counted, and that it was unsettled is no longer so.
              stands(d);
              d.evidence = d.evidence.filter((e) => e.detail !== ANSWER_UNSETTLED);
            }
            d.evidence.push({ kind: fromInvoice ? 'invoice' : 'provider_total', ref: source, detail: shown ? `${says}, ${shortBy(shortfall, room)}, ${COVERS}` : restsOnExcess(says) });
          }
          predictedShort = predictedShort.plus(usage(covered));
        }
        if (refuted.length > 0) {
          withdraw(refuted);
          // Against the model's totals (which lack these events too) they still explain the model's own gap.
          explain(sum(refuted).neg());
          const unlogged = refuted.filter((d) => d.cause === 'never_sent').length;
          const errors = refuted.length - unlogged;
          if (unlogged > 0) warnings.push(`${unlogged} ${unlogged === 1 ? 'event' : 'events'} for ${c} ${unlogged === 1 ? 'is' : 'are'} not in the send log, but ${says}, which leaves no usage unaccounted for: the send log has a gap (a crash or a failed write between a request and its log line, or a sender that does not write to it), so ${unlogged === 1 ? 'it is' : 'they are'} not reported as never sent.`);
          if (errors > 0) warnings.push(`${errors} ${errors === 1 ? 'event' : 'events'} for ${c} got an error for an answer (a 5xx, a timeout or a conflict), but ${says}, which leaves no usage unaccounted for: the provider had taken ${errors === 1 ? 'it' : 'them'}, so ${errors === 1 ? 'it is' : 'they are'} not reported.`);
        }
        if (part.length > 0) {
          const claimed = sum(part);
          for (const d of part) {
            claimable(d);
            d.evidence.push({ kind: fromInvoice ? 'invoice' : 'provider_total', ref: source, detail: `${says}, only ${fmt(room.abs())} units ${room.isNegative() ? 'above' : 'short of'} the ledger for these ${fmt(claimed.abs())}: not all of them can be missing${d.cause === 'never_sent' ? ', and the send log may have a gap' : ''}` });
          }
          explain(room.minus(claimed));
          predictedShort = predictedShort.plus(D.max(room, 0));
        }
      }
      // Provider totals confirm model-predicted drops when the provider's shortfall covers them, beyond what the
      // other findings already explain (a never-sent event explains its own units; it cannot also prove a drop).
      if (billedSource === 'provider' && !held) {
        const predicted = potentials.reduce((s, d) => s.plus(d.units!), new D(0));
        const afterLogUnits = (afterLog.get(c) ?? []).reduce((s, d) => s.plus(d.units!), new D(0));
        const otherExplained = (explained.get(c) ?? new D(0)).minus(predicted).minus(afterLogUnits);
        const room = gap.minus(otherExplained);
        if (!undated.has(c) && potentials.length > 0) {
          // (No tolerance: a difference has to hold all of a drop that only the model predicts.)
          const { covered, refuted, part } = shownBy(room, potentials, new D(0));
          const claimed = sum(covered);
          const shown = !claimed.isPositive() || room.minus(predictedOver).greaterThanOrEqualTo(claimed);
          for (const d of covered) {
            if (shown) stands(d);
            d.evidence.push({ kind: 'provider_total', ref: input.providerSource ?? 'provider', detail: shown ? `the provider counted ${countedFor}, ${shortBy(gap, room)}, ${COVERS}` : restsOnExcess(`the provider counted ${countedFor}`) });
          }
          // Units given back that the model reads as refused, and the count shows taken: they explain nothing, and left
          // in, they would turn into a shortfall nobody has.
          const taken = refuted.filter((d) => d.units!.isNegative());
          if (taken.length > 0) {
            withdraw(taken);
            explained.set(c, (explained.get(c) ?? new D(0)).minus(sum(taken)));
            warnings.push(`${taken.length} negative ${taken.length === 1 ? 'send' : 'sends'} for ${c} ${taken.length === 1 ? 'reads' : 'read'} in the send log as not counted (${fmt(sum(taken).neg())} units given back), but the provider counted ${countedFor}, which holds ${taken.length === 1 ? 'it' : 'them'}: not reported.`);
          }
          if (part.some((d) => d.units!.isNegative())) explained.set(c, (explained.get(c) ?? new D(0)).minus(sum(part)).plus(room));
        }
      }
      // "Never sent" events after the send log's end: what was billed decides. A shortfall that covers them (beyond
      // what the other findings explain) confirms them; none at all means they were sent after the log was copied.
      const pending = moves(afterLog.get(c));
      if (pending.length > 0 && !undated.has(c) && !held && (billedSource === 'provider' || billedSource === 'invoice')) {
        const predicted = pending.reduce((s, d) => s.plus(d.units!), new D(0));
        const otherExplained = (explained.get(c) ?? new D(0)).minus(predicted);
        const room = gap.minus(otherExplained);
        const source = (billedSource === 'provider' ? input.providerSource : input.invoicesSource) ?? billedSource;
        const { covered, refuted, part } = shownBy(room, pending, tol);
        predictedShort = predictedShort.plus(usage([...covered, ...part]));
        if (covered.length > 0) {
          const claimed = sum(covered);
          const says = `${billedSource === 'provider' ? 'the provider counted' : 'the invoice bills'} ${countedFor}`;
          const shown = !claimed.isPositive() || room.minus(predictedOver).greaterThanOrEqualTo(claimed);
          for (const d of covered) {
            if (shown && !(billedSource === 'invoice' && (partial || unsure || outsideBilled(c, b)))) stands(d);
            d.evidence.push({ kind: billedSource === 'provider' ? 'provider_total' : 'invoice', ref: source, detail: shown ? `${says}, ${shortBy(gap, room)}, ${COVERS}` : restsOnExcess(says) });
          }
        }
        if (part.some((d) => d.units!.isNegative())) explained.set(c, otherExplained.plus(room));
        if (refuted.length > 0) {
          withdraw(refuted);
          explained.set(c, (explained.get(c) ?? new D(0)).minus(sum(refuted)));
          const n = refuted.length;
          warnings.push(`${n} ${n === 1 ? 'event' : 'events'} for ${c} after the send log's end ${n === 1 ? 'is' : 'are'} not in the send log, but ${billedSource === 'provider' ? 'the provider counted' : 'the invoice bills'} ${c}${covered.length ? ' with them' : '\'s full usage'}: ${n === 1 ? 'it was' : 'they were'} sent after the log was copied, so ${n === 1 ? 'it is' : 'they are'} not reported.`);
        }
      }
      // Sends the model reads as counted beyond the ledger: a repeat of an event, an event the ledger lacks or marks as
      // not billable. "Counted" is a prediction from the send log. Where the provider's count was read (or an invoice
      // that states the period's usage), it is the evidence, as it is for a shortfall. A count above the ledger that
      // covers them (beyond what the other findings explain) stands behind them, and confirms a repeat under the same
      // identifier: the ledger holds that event once and the provider counted it twice. A count that shows no excess
      // refutes them: the provider did not count them, or they were cancelled since; left in, their units would turn
      // into a shortfall nobody has. In between, they cannot all have been counted, so none is confirmed. A count
      // that covers them only together with a shortfall the send log alone predicts (an event it lacks, a send it
      // reads as dropped) shows no excess of its own: they are kept as they were read, and none is confirmed.
      const tested = proof !== null && proof.kind === billedSource && !undated.has(c) && !(billedSource === 'provider' && !billed.has(c));
      const countSays = `${billedSource === 'invoice' ? 'the invoice bills' : 'the provider counted'} ${countedFor}`;
      const countEv = (detail: string): Evidence => ({ kind: billedSource === 'invoice' ? 'invoice' : 'provider_total', ref: (billedSource === 'invoice' ? input.invoicesSource : input.providerSource) ?? billedSource, detail });
      if (corrections.length > 0 && tested) {
        // Corrections first: what they take back is not an excess any more, so the two are read together against the
        // count, with the sends counted too high (a quantity, another customer's event) the corrections may be for.
        const excess = [...over, ...sentWrong.filter((d) => d.units!.isNegative())];
        const gross = sum(excess).neg();
        const credit = sum(corrections);
        const net = gross.minus(credit);
        const others = (explained.get(c) ?? new D(0)).plus(net); // what is left once all of these are taken out
        const surplus = others.minus(gap); // counted above the ledger, beyond what the other findings explain
        const named = `${corrections.length} negative ${corrections.length === 1 ? 'send' : 'sends'} for ${c} (${fmt(credit)} units) ${corrections.length === 1 ? 'is' : 'are'} not in the ledger`;
        const settled = () => {
          over = [];
          const gone = new Set(excess);
          sentWrong = sentWrong.filter((d) => !gone.has(d));
        };
        if (surplus.abs().lessThanOrEqualTo(tol)) {
          withdraw([...excess, ...corrections]);
          explained.set(c, others);
          settled();
          warnings.push(`${named}, and ${countSays}, no more and no less than the ledger and the other findings account for: ${excess.length ? `${excess.length === 1 ? 'the send' : `the ${excess.length} sends`} counted too high (${fmt(gross)} units) ${excess.length === 1 ? 'has' : 'have'} been corrected already, so ${excess.length === 1 ? 'it is' : 'they are'} not reported` : `the provider did not count ${corrections.length === 1 ? 'it' : 'them'}, so ${corrections.length === 1 ? 'it is' : 'they are'} not reported`}.`);
        } else if (excess.length > 0 && surplus.greaterThanOrEqualTo(gross.minus(tol))) {
          // The count shows the whole excess: the corrections did not take. The excess is judged below, as without them.
          withdraw(corrections);
          explained.set(c, (explained.get(c) ?? new D(0)).minus(credit));
          warnings.push(`${named}, and ${countSays}, which still holds everything the ${excess.length === 1 ? 'send' : 'sends'} counted too high added (${fmt(gross)} units): the provider did not take the ${corrections.length === 1 ? 'correction' : 'corrections'} off.`);
        } else {
          // Corrected in part, or past the excess: the count shows by how much, and not which send is still billed.
          if (surplus.isNegative() && surplus.minus(net).abs().greaterThan(tol)) {
            withdraw(excess);
            explained.set(c, others.plus(D.min(credit, surplus.neg())));
          } else {
            for (const d of excess) {
              unproven(d);
              d.evidence.push(countEv(`${countSays}, ${surplus.isNegative() ? `${fmt(surplus.neg())} units less` : `only ${fmt(surplus)} units more`} than the ledger and the other findings account for: negative sends took back ${fmt(credit)} of the ${fmt(gross)} units counted too high, and nothing shows which`));
            }
            explained.set(c, others.minus(surplus));
          }
          for (const d of corrections) {
            claimable(d);
            d.evidence.push(countEv(`${countSays}: it holds ${corrections.length === 1 ? 'this negative send' : 'these negative sends'}, at least in part. Potential, not confirmed: a correction your records do not hold lowers the bill only if nothing was counted too high before it`));
          }
          settled();
        }
      }
      if (over.length > 0 && tested) {
        const claimed = predictedOver;
        const others = (explained.get(c) ?? new D(0)).plus(claimed);
        const surplus = others.minus(gap); // counted above the ledger, beyond what the other findings explain
        const shown = surplus.minus(predictedShort).greaterThanOrEqualTo(claimed.minus(tol));
        const fromInvoice = proof.kind === 'invoice';
        const kind = fromInvoice ? 'invoice' as const : 'provider_total' as const;
        const source = (fromInvoice ? input.invoicesSource : input.providerSource) ?? (fromInvoice ? 'invoice' : 'provider');
        const says = `${fromInvoice ? 'the invoice bills' : 'the provider counted'} ${countedFor}`;
        if (surplus.greaterThanOrEqualTo(claimed.minus(tol))) {
          for (const d of over) {
            if (!shown) {
              unproven(d);
              d.evidence.push({ kind, ref: source, detail: `${says}, which covers this event only if the ${fmt(predictedShort)} units the send log alone reads as not counted for ${c} are missing as well: the count does not show the excess on its own` });
              continue;
            }
            d.evidence.push({ kind, ref: source, detail: `${says}, ${fmt(surplus)} units more than the ledger and the other findings account for, ${COVERS}` });
            // The same identifier, counted more often than the ledger holds it: the provider's own count shows it.
            if (d.cause === 'resent_after_window' && !fromInvoice) stands(d);
            // An event the ledger lacks, in a count above the ledger: the same finding as the count alone gives. Only for
            // a customer the ledger knows: with no row of theirs at all, the export may leave them out (firmExcess).
            if (d.cause === 'not_in_ledger' && (l.greaterThan(0) || knownToLedger.has(c))) {
              claimable(d);
              d.evidence.push(assumesComplete(c));
            }
          }
        } else if (surplus.lessThanOrEqualTo(tol)) {
          withdraw(over);
          explained.set(c, others);
          const n = over.length;
          warnings.push(`${n} ${n === 1 ? 'send' : 'sends'} for ${c} ${n === 1 ? 'reads' : 'read'} in the send log as counted beyond the ledger (${fmt(claimed)} units: a repeat, or an event the ledger lacks or marks as not billable), but ${says}, no more than the ledger and the other findings account for: ${unpaid.isZero() ? `the provider did not count ${n === 1 ? 'it' : 'them'}, or ${n === 1 ? 'it was' : 'they were'} cancelled since` : `nobody was charged for ${n === 1 ? 'it' : 'them'}`}, so ${n === 1 ? 'it is' : 'they are'} not reported.`);
        } else {
          for (const d of over) {
            unproven(d);
            d.evidence.push({ kind, ref: source, detail: `${says}, only ${fmt(surplus)} units more than the ledger and the other findings account for, against the ${fmt(claimed)} these sends carry: not all of them can have been counted` });
          }
          explained.set(c, others.minus(surplus));
        }
      }
      // A test recording, with no count read from a provider or an invoice: Kirbege's recorder answered every request as
      // the provider, so what it counted is the count (submittedByRecorder). An event it counted that the ledger lacks
      // is then the same finding as a count above the ledger (firmExcess): potential, for a customer the ledger knows.
      // A production send log never sets it, and the same event read from one stays to investigate.
      // Negative sends the ledger lacks are read first, as they are against a provider's count: what they took back is
      // no excess any more. All of it: the recorder counted neither, and neither is reported. A part: the count is
      // above the ledger by less than these sends carry, and which of them is still counted is not known, so none is
      // claimed.
      if (billedSource === 'model' && input.submittedByRecorder === true && !undated.has(c)) {
        const beyondLedger = over.filter((d) => !withdrawn.has(d));
        const takenBack = corrections.filter((d) => !withdrawn.has(d));
        const gross = sum(beyondLedger).neg();
        const credit = sum(takenBack);
        if (takenBack.length > 0 && beyondLedger.length > 0 && gross.minus(credit).abs().lessThanOrEqualTo(tol)) {
          withdraw([...beyondLedger, ...takenBack]);
          explained.set(c, (explained.get(c) ?? new D(0)).plus(gross).minus(credit));
          over = [];
          const n = beyondLedger.length;
          warnings.push(`${takenBack.length} negative ${takenBack.length === 1 ? 'send' : 'sends'} for ${c} (${fmt(credit)} units) ${takenBack.length === 1 ? 'is' : 'are'} not in the ledger, and ${takenBack.length === 1 ? 'takes' : 'take'} back what ${n === 1 ? 'the send' : `the ${n} sends`} counted beyond the ledger added (${fmt(gross)} units): the recorder, as the provider in this test, counted ${countedFor} with both in, so neither is reported.`);
        } else if (takenBack.length > 0) {
          for (const d of beyondLedger) {
            d.evidence.push({ kind: 'model', ref: input.submittedSource ?? 'recording', detail: `negative sends the ledger lacks took back ${fmt(credit)} of the ${fmt(gross)} units these sends added for ${c}: which of them is still counted is not known, so none is rated above "to investigate"` });
          }
        } else if (l.greaterThan(0) || knownToLedger.has(c)) {
          for (const d of beyondLedger) {
            if (d.cause !== 'not_in_ledger') continue;
            claimable(d);
            d.evidence.push(recorderCounted(input), assumesComplete(c));
          }
        }
      }
      // Findings read from the send log and the ledger side by side: another quantity, another customer, refused in the
      // provider's report. The log says what was sent; only the count says what stands now, and a difference put right
      // since (by hand, from another sender) is in it and not in the log. A count that holds these findings' units, on
      // top of what the others explain, keeps them. A count equal to the ledger confirms none: it shows nothing wrong.
      if (sentWrong.length > 0 && tested) {
        const net = sum(sentWrong);
        const short = sum(sentWrong.filter((d) => d.units!.isPositive()));
        const high = short.minus(net);
        const others = (explained.get(c) ?? new D(0)).minus(net);
        const room = gap.minus(others); // the difference the count leaves for these
        const nothing = gap.abs().lessThanOrEqualTo(tol);
        const oneWay = short.isZero() || high.isZero();
        const covered = room.minus(net).abs().lessThanOrEqualTo(tol) || (high.isZero() ? room.greaterThanOrEqualTo(short) : short.isZero() && room.neg().greaterThanOrEqualTo(high));
        const open = [...potentials, ...absent, ...pending, ...over].some((d) => !withdrawn.has(d) && !proven(d));
        if (nothing || !covered) {
          const refuted = oneWay && !open && (high.isZero() ? room.lessThanOrEqualTo(tol) : room.greaterThanOrEqualTo(tol.neg()));
          if (refuted) {
            const n = sentWrong.length;
            withdraw(sentWrong);
            explained.set(c, others);
            warnings.push(`${n} ${n === 1 ? 'event' : 'events'} for ${c} ${n === 1 ? 'reads' : 'read'} in the send log as sent wrong (another quantity, another customer, or refused: ${fmt(net.abs())} units), but ${countSays}, which leaves no such difference: it was put right since, or the provider counted something else than the log says, so ${n === 1 ? 'it is' : 'they are'} not reported.`);
          } else {
            for (const d of sentWrong) {
              unproven(d);
              d.evidence.push(countEv(nothing
                ? `${countSays}, exactly what the ledger holds: this finding and others for ${c} cancel out, or none of them stands`
                : `${countSays}, which leaves ${fmt(room)} units of difference for findings that add up to ${fmt(net)}: not all of them can still stand`));
            }
            if (!room.minus(net).abs().lessThanOrEqualTo(tol)) explained.set(c, others.plus(D.max(D.min(room, short), high.neg())));
          }
        } else if (oneWay) {
          // The count holds what these findings say was sent wrong: it is what stands behind them, so they say so.
          for (const d of sentWrong) d.evidence.push(countEv(`${countSays}, ${shortBy(gap, room)}, ${d.cause === 'systematic_difference' ? 'which covers these events' : COVERS}`));
        }
      }
      // Last, all of them together. Each kind was tested above against what the others leave, and two that cancel out (a
      // quantity sent too low beside a repeat) can each pass for the other's sake, under a count that shows neither.
      const complete = proof !== null && (proof.kind === billedSource || !(partial || unsure));
      if (complete && !undated.has(c) && (tested || proof.kind !== billedSource)) {
        const difference = l.minus(proof.total);
        confirmOnlyShown(fromLog.filter((d) => !withdrawn.has(d)), difference, proof.kind === billedSource ? leftForLog : difference, tol, (claimed) => ({
          kind: proof.kind === 'invoice' ? 'invoice' : 'provider_total', ref: (proof.kind === 'invoice' ? input.invoicesSource : input.providerSource) ?? proof.kind,
          detail: `${proof.kind === 'invoice' ? `the invoice bills ${fmt(proof.total)} for ${c}` : `the provider counted ${countedFor}`}, ${difference.abs().lessThanOrEqualTo(tol)
            ? 'exactly what the ledger holds: this finding and others for this customer cancel out, or none of them stands'
            : `${fmt(difference.abs())} units ${difference.isPositive() ? 'less' : 'more'} than the ledger holds, which does not show the ${fmt(claimed)} units of these findings on its own`}`,
        }));
      }
      // Where the count is not between the records and the invoice, `b` is the invoice's (or the records', and nothing is
      // left): from here on the records are compared with the invoice, as in a run with no count.
      const src: BilledSource = at ? 'invoice' : billedSource;
      // A customer with no invoice at all is reported once, as missing_invoice.
      if (src === 'invoice' && !invoicesFor.has(c)) continue;
      let residual = gap.minus(explained.get(c) ?? new D(0));
      // No more can be missing than was billed below the records. Past that, a shortfall is there only because findings
      // read from the send log say that more was counted (a refund that did not arrive), and the count does not show it.
      // (A guard: each kind of finding is judged against the count above, and no generated month has reached this.)
      const below = D.max(gap, 0);
      if (src !== 'model' && residual.greaterThan(below)) {
        const unshown = residual.minus(below);
        if (unshown.greaterThan(tol)) warnings.push(`The send log reads ${fmt(unshown)} units of ${c}'s as counted beyond the records or not yet taken back, and ${src === 'invoice' ? 'the invoice' : 'the provider'}'s total does not show them: nothing is reported as missing for them.`);
        residual = below;
      }
      // Read from the send log's dates, with nothing to match event by event: usage sent beyond what the ledger holds up to
      // the time it was sent, and still beyond it at the period's last send. Looked for even where the totals agree: units
      // sent twice and units never sent can cancel out exactly.
      const ahead = src === 'model' && !eventLevel && !undated.has(c) ? sentAhead(ctx, c) : undefined;
      if (!ahead && (residual.abs().lessThanOrEqualTo(tol) || residual.isZero())) continue;
      leftOver.add(c);
      const fromProvider = src === 'provider';
      // The provider counted more than the send log's requests predict: units that reached it another way, or a send the
      // log lacks. Not where the requests themselves carry the excess (the same send twice, with no identifier).
      const aboveSent = fromProvider && Boolean(input.submitted) && (layers.predicted === undefined || b.greaterThan((layers.predicted.get(c) ?? new D(0)).plus(tol)));
      let shortfall = residual.isPositive();
      if (shortfall && src === 'invoice' && (at ? partlyInvoiced(c, b) : partial)) {
        layers.awaited?.add(c);
        continue;
      }
      const evidence: Evidence[] = [
        { kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${fmt(l)} billable units in the period` },
        { kind: src === 'provider' ? 'provider_total' : src === 'invoice' ? 'invoice' : 'model', ref: (src === 'provider' ? input.providerSource : src === 'invoice' ? input.invoicesSource : input.submittedSource) ?? src, detail: src === 'model' && layers.lateUnits?.has(c) ? `${c}: ${fmt(b)} units counted, ${fmt(layers.lateUnits.get(c)!)} of them after the invoice was finalized and so on no invoice` : at ? `${c}: ${fmt(at.invoiced!)} units billed, where the provider counted ${fmt(at.counted)}` : `${c}: ${fmt(b)} units billed` },
        // The lines themselves, where the invoice is what was compared: a reader finds them, and the hub can tell that
        // another finding is about the same ones.
        ...(src === 'invoice' ? invoicesFor.get(c)!.flatMap((i) => i.lines.filter((x) => x.kind === 'usage').map((x): Evidence => ({ kind: 'invoice', ref: `${i.id}/${x.id}`, detail: `${x.description ?? 'usage'}: quantity ${x.quantity ?? '?'}` }))).slice(0, MAX_LINES_CITED) : []),
      ];
      if (eventLevel && !at) {
        const ex = explained.get(c) ?? new D(0);
        const units = (n: Decimal) => `${fmt(n.abs())} ${n.abs().equals(1) ? 'unit' : 'units'}`;
        const way = (n: Decimal) => (n.isNegative() ? 'billed beyond the ledger' : 'missing');
        const detail = gap.isZero() ? `what was billed is what the ledger holds, and the event-by-event findings explain ${units(ex)} ${way(ex)}`
          : `what was billed is ${units(gap)} ${gap.isNegative() ? 'above' : 'below'} the ledger, and the event-by-event findings explain ${ex.isZero() || ex.isNegative() === gap.isNegative() ? `${fmt(ex.abs())} of them` : `${units(ex)} the other way (${way(ex)})`}`;
        evidence.push({ kind: 'model', ref: 'events', detail });
      }
      if (held && common) {
        const atRatio = common.customers.has(c);
        const others = common.customers.size - (atRatio ? 1 : 0);
        const times = ratioWords(common.ratio);
        const verb = src === 'invoice' ? 'invoiced for' : 'counted at';
        drafts.push({
          category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'total',
          cause: 'systematic_difference',
          title: atRatio
            ? `${c} was ${verb} ${times} times the ledger's units, like ${others} other ${others === 1 ? 'customer' : 'customers'}: the two sides may not count the same thing`
            : `${c} was ${verb} ${ratioWords(common.ratios.get(c)!)} times the ledger's units, where ${others} other customers were ${verb} ${times} times: the two sides may not count the same thing, so this difference cannot be read on its own`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual,
          evidence: [...evidence, { kind: 'model', ref: 'all customers', detail: `${common.customers.size} of the ${common.compared} customers compared with the ${comparedWith} differ from their records by ${times} times, each within 0.1% of that ratio` }],
        });
        continue;
      }
      // Sends refused as duplicates that carried more than the event already counted: the growth was never counted.
      // It explains a shortfall up to its size, as a finding of its own; what is left goes on below.
      const resent = shortfall && !undated.has(c) ? (layers.grown?.get(c) ?? []) : [];
      if (resent.length) {
        const growth = resent.reduce((t, g) => t.plus(g.resent.minus(g.counted)), new D(0));
        const u = growth.lessThan(residual) ? growth : residual;
        const one = resent[0]!;
        drafts.push({
          category: 'missing_usage', confidence: 'potential', customer: c, key: 'resend_grew',
          cause: 'resend_grew',
          title: `${resent.length === 1 ? 'A send' : `${resent.length} sends`} for ${c} repeated an identifier already counted, with more units than the first (${one.id}: ${fmt(one.counted)} counted, ${fmt(one.resent)} sent again${resent.length > 1 ? '; …' : ''}): ${fmt(u)} units were not counted`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: u,
          evidence: [...evidence, ...resent.slice(0, 5).map((g): Evidence => ({ kind: 'submitted', ref: g.ref, detail: `${c}: ${g.id} sent again at ${g.at} with ${fmt(g.resent)} units, after ${fmt(g.counted)} were counted under it: not counted` })), { kind: 'model', ref: 'meter model', detail: 'the provider keeps the first event under an identifier, whatever a later one carries' }],
        });
        if (residual.minus(u).abs().lessThanOrEqualTo(tol)) continue;
        residual = residual.minus(u);
      }
      // Sent ahead of the records (above): reported on its own and taken out of the difference, so that units sent twice
      // and units never sent are not netted into one smaller total.
      if (ahead) {
        const firm = input.submittedByRecorder === true && (l.greaterThan(0) || knownToLedger.has(c));
        drafts.push({
          category: firm ? 'not_in_ledger' : 'unexplained_difference', confidence: firm ? 'potential' : 'investigate', customer: c, key: 'sent_ahead',
          cause: 'sent_ahead_of_usage',
          title: `From ${ahead.at}, ${fmt(ahead.units)} more units had been sent for ${c} than your records hold up to then, to the period's last send: most often usage sent twice, which ${firm ? 'the recorder, as the provider in this test, counted' : 'the provider counts'} twice`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: ahead.units.neg(),
          evidence: [
            ...evidence, ...ahead.evidence,
            { kind: 'model', ref: 'by time', detail: 'a sender that dates usage before it happens (a total dated at the start of the time it covers) reads the same way: check how the sends are dated' },
            ...(firm
              ? [recorderCounted(input), assumesComplete(c)]
              : [{ kind: 'model', ref: input.submittedSource ?? 'send log', detail: 'read from the send log alone, with no count from the provider: to investigate' } satisfies Evidence]),
          ],
        });
        residual = residual.plus(ahead.units);
        shortfall = residual.isPositive();
        if (residual.abs().lessThanOrEqualTo(tol) || residual.isZero()) continue;
      }
      // A running total that fell inside the period explains a shortfall on a meter that keeps the last value: the
      // provider bills the value after the fall. It is said on either finding below; it names the cause only where
      // nothing but the model's prediction says so.
      const fell = shortfall ? (layers.resets?.get(c) ?? []) : [];
      if (fell.length) {
        const before = fell.reduce((t, r) => t.plus(r.from), new D(0));
        evidence.push({ kind: 'submitted', ref: input.submittedSource ?? 'send log', detail: `${c}: the total sent fell ${fell.length === 1 ? 'once' : `${fell.length} times`} inside the period (${fell.slice(0, 3).map((r) => `${fmt(r.from)} → ${fmt(r.to)} at ${r.at}`).join('; ')}${fell.length > 3 ? '; …' : ''}); the totals before ${fell.length === 1 ? 'the fall come' : 'each fall add up'} to ${fmt(before)} units` });
      }
      // Where the ledger and what was sent part: usage after the last send of the period, usage a send carried in
      // from the period before, the day they differ most. Facts for the reader; the confidence does not change.
      const trace = undated.has(c) || fell.length || at ? { evidence: [] } as ReturnType<typeof traceTotals> : traceTotals(ctx, c, residual);
      evidence.push(...trace.evidence);
      // With no identifier on any event, the direction of the difference is the only other lead there is.
      if (!fell.length && !at && input.submitted?.length && input.submitted.every((e) => e.id.startsWith('auto:'))) {
        evidence.push({ kind: 'model', ref: 'direction', detail: shortfall
          ? 'less was sent than recorded: for events sent with no identifier, that is most often usage never sent, at the end of the period or after a failed run'
          : 'more was sent than recorded: for events sent with no identifier, that is most often one send repeated, which the provider counts twice' });
      }
      // A shortfall against what the provider counted or invoiced is the same fact with or without a send log: the
      // ledger has usage that is not billed. A send log adds detail; it must not weaken the finding (the accuracy
      // benchmark found it did). Only the model's own prediction is not proof.
      // Without event matching, repeated ledger rows are part of the shortfall: up to their units it may be the export
      // repeating rows (no loss) or an ID that repeats (lost), so that part is potential and only the rest is confirmed.
      const part = shortfall && src === 'invoice' && outsideBilled(c, b) ? layers.partBilled!.get(c)! : undefined;
      // Short of the provider's count, and the customer used something outside the time they are billed for: what it did
      // not count may be that usage, which nobody owes.
      const unsubscribed = shortfall && fromProvider && !undated.has(c) ? layers.billedTime?.get(c) : undefined;
      const notOwed = unsubscribed && !unsubscribed.holdsUsage ? unsubscribed : undefined;
      // (Compared event by event, those with an ID have findings of their own; those with none are in the totals only.)
      const all = shortfall && src !== 'model' && !undated.has(c) && !part && !notOwed ? repeated.get(c) : undefined;
      const rep = !eventLevel || at ? all : all?.unnamed;
      if (rep?.units.greaterThan(0)) {
        const maybe = D.min(residual, rep.units);
        drafts.push({
          category: 'missing_usage', confidence: 'potential', customer: c, key: 'repeated',
          cause: 'ledger_duplicate',
          title: `${fmt(maybe)} of the units ${src === 'invoice' ? 'the invoice did not bill' : 'the provider did not count'} for ${c} come from ${rep.rows === 1 ? '1 ledger row that repeats' : `${rep.rows} ledger rows that repeat`} another row exactly (same quantity and time, and the same ID or none)`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: maybe,
          evidence: [...evidence, { kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${rep.rows === 1 ? '1 row repeats' : `${rep.rows} rows repeat`} another exactly, ${fmt(rep.units)} units: repeated export rows (nothing lost) or distinct usage that looks the same (lost)` }],
        });
        if (residual.minus(maybe).abs().lessThanOrEqualTo(tol)) continue;
        residual = residual.minus(maybe);
      }
      if (part) {
        drafts.push({
          category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'total',
          cause: 'other_period_invoice',
          title: `The invoice bills ${fmt(residual)} units less than the ledger for ${c}, and it bills ${part.time === 'none of it' ? 'none of this time' : `part of the period only (${part.time})`}: usage from the rest of it may not be billable, so the two cannot be compared`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual, evidence,
        });
      } else if (notOwed) {
        drafts.push({
          category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'total',
          cause: 'other_period_invoice',
          title: `The provider counted ${fmt(residual)} units less than the ledger for ${c}${eventLevel && !at ? ', beyond what the event-by-event findings explain' : ''}, and ${notOwed.by === 'invoices' ? 'the invoices charge them for' : 'their subscription is billed for'} ${notOwed.time === 'none of it' ? 'none of the period' : `part of the period only (${notOwed.time})`}: usage from the rest of it may not be billable, so this may be no loss`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual, evidence,
        });
      } else if (shortfall && src === 'invoice' && layers.invoicedOutside?.has(c)) {
        drafts.push({
          category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'total',
          cause: 'other_period_invoice',
          title: `The invoice bills ${fmt(residual)} units less than the ledger for ${c}, and its usage is not this period's alone: the two cannot be compared`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual, evidence,
        });
      } else if (shortfall && src !== 'model' && !undated.has(c)) {
        const doubt = src === 'invoice' ? unsure : undefined;
        if (doubt) evidence.push({ kind: 'invoice', ref: input.invoicesSource ?? 'invoice', detail: `potential, not confirmed: ${doubt}` });
        drafts.push({
          category: 'missing_usage', ...claim(doubt ? null : 'usage_under'), customer: c, key: 'total',
          cause: 'provider_shortfall',
          title: `The ${src === 'invoice' ? 'invoice bills' : 'provider counted'} ${fmt(residual)} units less than the ledger for ${c}${eventLevel && !at ? ', beyond what the event-by-event findings explain' : ''}`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual, evidence,
        });
      } else if (fell.length && !undated.has(c)) {
        const first = fell[0]!;
        drafts.push({
          category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'total',
          cause: 'total_reset',
          title: `The running total sent for ${c} fell from ${fmt(first.from)} to ${fmt(first.to)} at ${first.at}${fell.length > 1 ? ` (and ${fell.length - 1} more ${fell.length === 2 ? 'time' : 'times'})` : ''}, inside the period: the meter keeps the last value, so ${fmt(residual)} units in the ledger are not in what it bills`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual, evidence,
        });
      } else if (trace.boundary?.kind === 'tail') {
        drafts.push({
          category: 'delayed_usage', confidence: 'investigate', customer: c, key: 'total',
          cause: 'period_tail',
          title: `${fmt(residual)} units in the ledger for ${c} are dated after the last send counted in this period (${trace.boundary.at}): sent later or not at all, they are not on this period's bill`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual, evidence,
        });
      } else if (trace.boundary?.kind === 'head') {
        drafts.push({
          category: 'delayed_usage', confidence: 'investigate', customer: c, key: 'total',
          cause: 'period_head',
          title: `${fmt(residual.neg())} units billed to ${c} in this period match usage your ledger dates before it, after the last send of the period before (${trace.boundary.at}): billed a period late, not usage your records lack`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual, evidence,
        });
      } else if (!shortfall && !undated.has(c) && firmExcess(c, l, b, residual).greaterThan(tol)) {
        // The mirror of provider_shortfall, one class lower: the count is the provider's own, and it is an
        // over-charge only if the ledger is complete, which nothing in the inputs can show.
        const side = src === 'invoice' ? 'invoice' : src === 'model' ? 'recorder' : 'provider';
        const excess = firmExcess(c, l, b, residual);
        const hints: Evidence[] = [];
        const free = nonBillable.get(c);
        // The excess is the quantity the records mark as not billable: the likeliest reading by far is that this
        // usage was sent and billed. Two totals of one size are not proof that the same events were counted, so the
        // finding stays potential and says what it looks like.
        const marked = free?.greaterThan(0) && free.minus(excess).abs().lessThanOrEqualTo(tol) ? free : undefined;
        if (marked) {
          hints.push({ kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: your records mark ${fmt(marked)} units in the period as not billable, the same quantity as the excess` });
        }
        const times = l.greaterThan(0) ? b.div(l) : null;
        if (times?.greaterThanOrEqualTo(2) && times.isInteger()) {
          hints.push({ kind: 'model', ref: 'multiple', detail: `${c}: the ${side} ${side === 'invoice' ? 'bills' : 'counted'} exactly ${times.toString()} times the recorded total: every event may have been counted ${times.toString()} times (a batch sent again), or the two sides do not count the same thing` });
        }
        if (!l.greaterThan(0)) hints.push({ kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: your records have rows for this customer, and no billable usage in the period` });
        if (side === 'recorder') hints.push(recorderCounted(input));
        if (aboveSent) hints.push({ kind: 'model', ref: 'send log', detail: 'the provider counted more than the requests in the send log predict: usage that reached it another way (a second sender, a manual entry), or a send the log does not hold' });
        drafts.push({
          category: 'not_in_ledger', confidence: 'potential', customer: c, key: 'total',
          cause: marked ? 'non_billable_counted' : 'provider_excess',
          title: `The ${side === 'invoice' ? 'invoice bills' : side === 'recorder' ? 'recorder, as the provider in this test, counted' : 'provider counted'} ${fmt(excess)} units more than the ledger for ${c}${eventLevel && !at ? ', beyond what the event-by-event findings explain' : ''}${marked ? ': the quantity your records mark as not billable, which looks to have been sent and billed' : ''}`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: excess.neg(),
          evidence: [...evidence, ...hints, assumesComplete(c)],
        });
        // What is left is above what the events predict and not above the ledger: the send log's reading and the
        // count disagree, which is no excess over the records.
        const rest = residual.plus(excess);
        if (rest.abs().greaterThan(tol)) {
          drafts.push({
            category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'total',
            cause: 'unexplained',
            title: `${fmt(rest.neg())} units billed to ${c} beyond what the requests sent predict, and no event explains it`,
            expected: fmt(l), actual: fmt(b), measure: 'units', units: rest, evidence,
          });
        }
      } else {
        drafts.push({
          category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'total',
          cause: 'unexplained',
          title: shortfall
            // Only the model's prediction, or a customer with undated rows, reaches here as a shortfall: others are confirmed above.
            ? undated.has(c)
              ? `${fmt(residual)} units in the ledger for ${c} are not billed, but some of ${c}'s ledger rows have no time and may belong to another period`
              : `${fmt(residual)} units in the ledger for ${c} are not billed and no event explains it`
            : b.greaterThan(l.plus(tol))
              ? `${fmt(residual.neg())} units billed to ${c} beyond the ledger and no event explains it${aboveSent ? ' (the provider counted more than the requests sent predict)' : ''}`
              // Billed no more than the ledger holds: the units are beyond what the other findings leave, not beyond the records.
              : `${fmt(residual.neg())} units billed to ${c} beyond what ${input.submitted ? 'the requests sent predict' : 'the other findings leave'}, and no event explains it`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual, evidence,
        });
      }
    }
    // One ratio for most customers, or for most events: no unit is worth what the plan says, on either side, and what the
    // send log says of one event is in those units too. (A customer settled against their invoice is not judged by the count.)
    const common_ = common;
    if (common_) {
      const why = `${common_.customers.size} of the ${common_.compared} customers compared were ${billedSource === 'invoice' ? 'invoiced for' : 'counted at'} ${ratioWords(common_.ratio)} times what your records hold, so the two sides may not count the same thing`;
      for (const d of drafts) if (!layers.settled?.has(d.customer)) unitsNotKnown(d, 'all customers', why);
    }
    const events = layers.unitsDiffer;
    for (const d of drafts) {
      if (events && !events.same.has(d.customer)) {
        if (events.common) { unitsNotKnown(d, 'all events', events.why); continue; }
        if (proven(d) && d.units) { unproven(d); d.evidence.push({ kind: 'model', ref: 'all events', detail: `potential, not confirmed: ${events.why}` }); }
      }
      const why = leftOver.has(d.customer) ? unclear.get(d.customer) : undefined;
      if (why === undefined || !proven(d) || !d.units) continue;
      unproven(d);
      d.evidence.push({ kind: 'model', ref: comparedWith === 'invoices' ? 'invoices' : 'the count', detail: `potential, not confirmed: ${why}` });
    }
  } else {
    notChecked.push('Billed usage: no recording, provider totals or invoices were given, so only the expected bill was calculated.');
  }
  return customers;
}
