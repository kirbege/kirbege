/**
 * Each invoice line's money, counted once. A Stripe scan compares an invoice line with its meter; a reconciliation
 * compares the same invoice with the meter or with the customer's own records. Units that line lacks are found by both,
 * as two findings with their own evidence and IDs, and the amount was in every total, export and alert twice.
 *
 * Both findings stay. What makes two findings the same money is an invoice line both cite as evidence and the same
 * direction, never an amount that happens to be equal. Where one finds more than the other, the larger amount is what
 * the two are worth together: one finding carries what it has, and the other only what is left, if anything. It is
 * worked out again from what is stored on every upload and every decision, so nothing depends on the order things
 * arrive in, except that an amount someone decided stays where they decided it.
 */
import { Decimal } from '@kirbege/core';
import type { Tx } from './db.js';
import { ACTIVE_STATUS_SQL } from './totals.js';

/**
 * settled: a person settled or ignored it. corrected: settled as usage corrected before the invoice, which is a claim
 * about the invoice, so it counts only where nothing still finds the line short. The materiality rule's own acceptance
 * is not a decision on the money: open.
 */
type State = 'open' | 'settled' | 'corrected';

export interface Countable {
  id: string;
  /** From a Stripe scan, rather than a reconciliation. */
  scan: boolean;
  /** Not billed (1), billed too much (-1), or neither known (0). */
  sign: number;
  /** The size of its amount in minor units (0: not priced). Of one a person settled: at least what they settled here. */
  size: bigint;
  /** How sure it is: 2 confirmed, 1 potential, 0 to investigate. */
  rank: number;
  state: State;
  /** Settled as not an issue, or ignored: it says nothing against another finding. */
  dismissed: boolean;
  /** How much was counted in it when it was settled here: it keeps that, whatever it is worth since. Null: not settled here. */
  settled: bigint | null;
  /** When it was settled here, to keep amounts where they were decided first. Null: it arrived settled, with a report. */
  settledAt: number | null;
  /** A decision on it is waiting for a second person. */
  pending: boolean;
  /** Of a settled finding: how much of its amount was already counted elsewhere when it was decided. */
  elsewhere: bigint;
  /** The invoice lines it cites (invoice/line). */
  lines: string[];
  /** Its period, start/end: a reconciliation's is the billing period. */
  period: string;
  /** For a scan's finding: the billing period it was counted in before, if any. */
  countedPeriod: string | null;
}

export interface Counted {
  /** How much of its amount is counted here. */
  counted: bigint;
  /** Nothing is: this finding has it all. */
  countedIn?: string;
  /** The rest is counted in this finding. */
  partCountedIn?: string;
  /** A finding of the other kind about the same line, the other way round. */
  conflictsWith?: string;
  /** For a scan's finding: the billing period of the reconciliation that has the same line. */
  period?: string;
}

const bySize = (a: Countable, b: Countable) => (a.size === b.size ? a.id.localeCompare(b.id) : a.size > b.size ? -1 : 1);
const shareLine = (a: Countable, b: Countable) => a.lines.some((l) => b.lines.includes(l));
const sum = (xs: Countable[]) => xs.reduce((t, x) => t + x.size, 0n);
const least = (a: bigint, b: bigint) => (a < b ? a : b);
const most = (a: bigint, b: bigint) => (a > b ? a : b);
const abs = (a: bigint) => (a < 0n ? -a : a);

/** Findings in one direction tied together by the invoice lines they share, with both kinds in each group. */
function groups(findings: Countable[]): Countable[][] {
  const parent = new Map<string, string>();
  const root = (k: string): string => {
    let r = k;
    while (parent.get(r) !== undefined && parent.get(r) !== r) r = parent.get(r)!;
    for (let at = k; at !== r;) { const next = parent.get(at)!; parent.set(at, r); at = next; }
    return r;
  };
  const citing = findings.filter((f) => f.lines.length > 0);
  for (const f of citing) {
    parent.set(f.id, f.id);
    for (const l of f.lines) {
      const line = `line ${f.sign} ${l}`;
      if (!parent.has(line)) parent.set(line, line);
      parent.set(root(line), root(f.id));
    }
  }
  const out = new Map<string, Countable[]>();
  for (const f of citing) out.set(root(f.id), [...(out.get(root(f.id)) ?? []), f]);
  return [...out.values()].filter((g) => g.some((f) => f.scan) && g.some((f) => !f.scan));
}

/**
 * The order a group's findings are counted in. First what someone settled, in the order they did. Then what is open,
 * the surest first, so an estimate never takes the place of a confirmed amount; of those, the kind of report that found
 * more; and at equal worth the one a decision is waiting on, or the reconciliation's, which was compared with the
 * contract. Last, usage said to be corrected before the invoice.
 */
function order(group: Countable[]): Countable[] {
  const settled = group.filter((f) => f.state === 'settled')
    .sort((a, b) => (a.settledAt ?? Infinity) - (b.settledAt ?? Infinity) || a.id.localeCompare(b.id));
  const open = group.filter((f) => f.state === 'open');
  const out = [...settled];
  for (const rank of [2, 1, 0]) {
    const worth = (scan: boolean) => sum(group.filter((f) => f.scan === scan && f.rank >= rank && f.state !== 'corrected'));
    const waiting = (scan: boolean) => open.some((f) => f.scan === scan && f.pending);
    const [s, o] = [worth(true), worth(false)];
    const scanFirst = s === o ? waiting(true) && !waiting(false) : s > o;
    for (const scan of [scanFirst, !scanFirst]) out.push(...open.filter((f) => f.rank === rank && f.scan === scan).sort(bySize));
  }
  out.push(...group.filter((f) => f.state === 'corrected').sort((a, b) => b.rank - a.rank || bySize(a, b)));
  return out;
}

/**
 * What is counted of each finding. Findings with no entry are counted as they are, in their own period.
 *
 * The findings of one kind in a group are different money, and the two kinds are the same money, so a group is worth
 * the larger of the two sums. Each finding in turn gets what its side then has beyond what is already counted.
 */
export function countOnce(findings: Countable[]): Map<string, Counted> {
  const out = new Map<string, Counted>();
  const set = (f: Countable, c: Partial<Counted>) => out.set(f.id, { ...(out.get(f.id) ?? { counted: f.size }), ...c });

  for (const group of groups(findings)) {
    const seen = { scan: 0n, own: 0n };
    let used = 0n;
    const counted = new Map<string, bigint>();
    /** Carries an amount, or is the first to say there is one nobody could price. */
    const kept = new Set<string>();
    for (const f of order(group)) {
      const side = f.scan ? 'scan' : 'own';
      seen[side] += f.size;
      const room = most(seen.scan, seen.own) - used;
      // Decided here: it keeps what was decided. Settled in an uploaded report: what of it was not counted elsewhere.
      const here = f.settled ?? least(f.state === 'settled' ? f.size - least(f.elsewhere, f.size) : f.size, most(room, 0n));
      used += here;
      counted.set(f.id, here);
      if (f.size > 0n ? here > 0n : !group.some((x) => x.scan !== f.scan && kept.has(x.id))) kept.add(f.id);
    }
    for (const f of group) {
      const here = counted.get(f.id)!;
      if (kept.has(f.id) && here === f.size) continue;
      // The one a reader is sent to: one that carries an amount, about the same line, the largest of them.
      const others = group.filter((x) => x.scan !== f.scan && kept.has(x.id));
      const same = others.filter((x) => shareLine(x, f));
      const to = (same.length ? same : others).sort(bySize)[0];
      // Nothing has the rest (what it was counted in is gone): it is counted here again.
      if (!to) continue;
      set(f, kept.has(f.id) ? { counted: here, partCountedIn: to.id } : { counted: 0n, countedIn: to.id });
    }
  }

  const byLine = new Map<string, Countable[]>();
  for (const f of findings) for (const l of f.lines) byLine.set(l, [...(byLine.get(l) ?? []), f]);
  for (const f of findings) {
    const others = [...new Set(f.lines.flatMap((l) => byLine.get(l)!))].filter((x) => x.scan !== f.scan).sort(bySize);
    if (f.scan && others.length) {
      // The period stays while a reconciliation of it still has the line.
      const periods = others.map((x) => x.period);
      set(f, { period: f.countedPeriod && periods.includes(f.countedPeriod) ? f.countedPeriod : periods[0]! });
    }
    if (f.state !== 'open' || out.get(f.id)?.countedIn) continue;
    const against = others.find((x) => x.sign * f.sign === -1 && x.state !== 'corrected' && !x.dismissed && !out.get(x.id)?.countedIn);
    if (against) set(f, { conflictsWith: against.id });
  }
  return out;
}

/**
 * One change to what is counted at a time: uploads and decisions in an organization wait for each other. Taken before
 * any finding is read, so two never hold rows the other needs.
 */
export async function lockFindings(tx: Tx, orgId: string): Promise<void> {
  await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`upload:${orgId}`]);
}

/** Causes whose units are not what the line lacks, though they cite it: another time, or a count nobody is billed on. */
const OTHER_UNITS = ['usage_after_billing_ended', 'count_disagrees', 'other_period_invoice'];

/** Which way a finding goes: by its amount or, where it could not be priced, by its units. */
function signOf(amount: bigint, expected: string, actual: string): number {
  if (amount !== 0n) return amount > 0n ? 1 : -1;
  const NUMBER = /^-?\d{1,60}(\.\d{1,60})?$/;
  return NUMBER.test(expected) && NUMBER.test(actual) ? new Decimal(expected).comparedTo(new Decimal(actual)) : 0;
}

/** A stored finding: what it is worth today, and when a report last found it (null: the newest of its kind does not). */
interface Stored extends Countable { impact: bigint; seenAt: number | null }

/** The findings of a project whose amounts can be the same money. */
async function comparable(tx: Tx, projectId: string): Promise<Stored[]> {
  const rows = await tx.query<{
    id: string; scan: boolean; impact: string; settled_at: string | null; settled_here: string | null; confidence: string; expected: string; actual: string; settled: boolean; resolution: string | null; status: string; status_at: Date | null;
    pending: boolean; folded: boolean; elsewhere: string; refs: string[]; period_start: Date; period_end: Date; count_start: Date | null; count_end: Date | null; seen: Date | null;
  }>(
    `select id, from_scan as scan, coalesce(impact_minor, 0)::text as impact, settled_minor::text as settled_at, settled_here_minor::text as settled_here, confidence, expected, actual, status, resolution, status_at,
       status in ('resolved', 'ignored') and not accepted_by_rule as settled, pending is not null as pending,
       counted_in is not null as folded, case when part_counted_in is null then 0 else abs(elsewhere_minor) end::text as elsewhere,
       period_start, period_end, count_start, count_end, case when still_detected then last_seen_at end as seen,
       jsonb_path_query_array(evidence, '$[*] ? (@.kind == "invoice").ref') as refs
     from discrepancies
     where project_id = $1 and measure = 'units' and not (coalesce(cause, '') = any($2::text[]))
       -- Not there any more, and nobody settled it: no money of it is open or was billed.
       and not (${ACTIVE_STATUS_SQL} and not still_detected)`,
    [projectId, OTHER_UNITS],
  );
  const periodOf = (start: Date, end: Date) => `${new Date(start).toISOString()}/${new Date(end).toISOString()}`;
  return rows.map((r) => {
    const impact = BigInt(r.impact);
    const corrected = r.settled && r.resolution === 'usage_corrected';
    const at = r.settled && !corrected && r.settled_at !== null ? BigInt(r.settled_at) : null;
    const sameWay = at !== null && (impact === 0n || (at > 0n) === (impact > 0n));
    // 25.00 was billed for it, and a later report finds 10.00: the 25.00 is billed still, and is not open again in the
    // other finding about the same lines. One that is no issue is none whatever it grows to; what another grows by is a
    // finding of its own (settled.ts).
    const settled = !sameWay || r.settled_here === null ? null : abs(BigInt(r.settled_here)) + most(abs(impact) - abs(at), 0n);
    const size = most(abs(impact), settled ?? (sameWay ? abs(at) : 0n));
    return {
      id: r.id, scan: r.scan, sign: signOf(impact || (at ?? 0n), r.expected, r.actual), size, rank: r.confidence === 'confirmed' ? 2 : r.confidence === 'potential' ? 1 : 0,
      state: !r.settled ? 'open' : corrected ? 'corrected' : 'settled',
      dismissed: r.settled && (r.status === 'ignored' || r.resolution === 'not_an_issue'),
      settled,
      settledAt: r.status_at ? new Date(r.status_at).getTime() : null, pending: r.pending, elsewhere: r.folded ? size : BigInt(r.elsewhere),
      lines: [...new Set(r.refs.flatMap((x) => x.split(', ')).filter((x) => x.includes('/')))],
      period: periodOf(r.period_start, r.period_end), countedPeriod: r.count_start && r.count_end ? periodOf(r.count_start, r.count_end) : null,
      impact: abs(impact), seenAt: r.seen ? new Date(r.seen).getTime() : null,
    };
  });
}

/** Works out again what is counted where in a project, stores it, and returns the findings it compared. */
export async function recount(tx: Tx, projectId: string): Promise<(Countable & Counted)[]> {
  // Most projects have one kind of report only: nothing is shared then.
  const [has] = await tx.query<{ scan: boolean; own: boolean; marked: boolean }>(
    `select exists (select 1 from discrepancies where project_id = $1 and from_scan) as scan,
       exists (select 1 from discrepancies where project_id = $1 and not from_scan) as own,
       exists (select 1 from discrepancies where project_id = $1 and (counted_in is not null or part_counted_in is not null or conflicts_with is not null)) as marked`, [projectId]);
  if (!(has?.scan && has.own) && !has?.marked) return [];
  const findings = await comparable(tx, projectId);
  const counted = countOnce(findings);
  const set = findings.flatMap((f) => {
    const c = counted.get(f.id);
    if (!c) return [];
    const [start, end] = c.period?.split('/') ?? [null, null];
    return [{
      id: f.id, counted_in: c.countedIn ?? null, part_counted_in: c.partCountedIn ?? null, conflicts_with: c.conflictsWith ?? null,
      elsewhere_minor: c.partCountedIn ? (BigInt(f.sign) * least(f.size - c.counted, f.impact)).toString() : '0', count_start: start, count_end: end,
    }];
  });
  // The billing period a scan's finding was counted in stays when the reconciliation no longer has the line (it was
  // billed since, say): what was recovered belongs to that month's close still.
  await tx.query(
    `update discrepancies d set counted_in = n.counted_in, part_counted_in = n.part_counted_in, elsewhere_minor = n.elsewhere_minor, conflicts_with = n.conflicts_with,
       count_start = coalesce(n.count_start, d.count_start), count_end = coalesce(n.count_end, d.count_end)
     from (select x.id, y.counted_in, y.part_counted_in, coalesce(y.elsewhere_minor, 0) as elsewhere_minor, y.conflicts_with, y.count_start, y.count_end from discrepancies x
             left join jsonb_to_recordset($2::jsonb) as y(id text, counted_in text, part_counted_in text, elsewhere_minor bigint, conflicts_with text, count_start timestamptz, count_end timestamptz) on y.id = x.id
           where x.project_id = $1 and (y.id is not null or x.counted_in is not null or x.part_counted_in is not null or x.conflicts_with is not null)) n
     where d.project_id = $1 and d.id = n.id
       and (d.counted_in, d.part_counted_in, d.elsewhere_minor, d.conflicts_with, d.count_start, d.count_end)
         is distinct from (n.counted_in, n.part_counted_in, n.elsewhere_minor, n.conflicts_with, coalesce(n.count_start, d.count_start), coalesce(n.count_end, d.count_end))`,
    [projectId, JSON.stringify(set)],
  );
  return findings.map((f) => ({ ...f, ...(counted.get(f.id) ?? { counted: f.size }) }));
}

/**
 * Of the findings new in an upload, those whose money was known before: counted in another finding, or now carrying the
 * confirmed amounts of earlier ones. They are no news, and no alert.
 */
export function knownBefore(compared: (Countable & Counted)[], fresh: ReadonlySet<string>): Set<string> {
  const earlier = new Map<string, bigint>();
  for (const f of compared) if (f.countedIn && f.rank === 2 && !fresh.has(f.id)) earlier.set(f.countedIn, (earlier.get(f.countedIn) ?? 0n) + f.size);
  return new Set(compared.filter((f) => fresh.has(f.id) && (f.countedIn || (earlier.get(f.id) ?? -1n) >= f.counted)).map((f) => f.id));
}

/**
 * The settled findings that the amount of one still found rests on: those tied to it by the invoice lines they cite.
 * Without them, money billed or credited already would be open again, and could be billed twice. The retention purge
 * keeps them as long as a finding last seen on or after `since`.
 */
export async function settledBeside(tx: Tx, since: Date): Promise<{ projectId: string; id: string }[]> {
  const both = await tx.query<{ id: string }>(
    `select p.id from projects p where exists (select 1 from discrepancies where project_id = p.id and from_scan) and exists (select 1 from discrepancies where project_id = p.id and not from_scan)`);
  const out: { projectId: string; id: string }[] = [];
  for (const p of both) {
    for (const group of groups(await comparable(tx, p.id)) as Stored[][]) {
      if (group.some((f) => f.seenAt !== null && f.seenAt >= since.getTime())) out.push(...group.filter((f) => f.state !== 'open').map((f) => ({ projectId: p.id, id: f.id })));
    }
  }
  return out;
}
