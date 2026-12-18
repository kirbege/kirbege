/**
 * What findings add up to. Every total of amounts the hub shows is made here, and always per currency: a project can
 * hold findings in several (a Stripe scan uploads one report for each), and dollars added to euros is a number nobody
 * is owed. Nothing else in the hub adds amounts in SQL (a test in test/currencies.test.ts reads the sources for it).
 */
import { addMinor, exactMinor } from '@kirbege/core';
import type { Tx } from './db.js';
import { money } from './money.js';

/**
 * Which amount is added up: what was not billed, what was billed too much, the size of either way together, or what
 * was recovered; and, of settled findings, what was not recovered of either. Not billed and over-billed are two amounts
 * and are never netted. A finding adds its `amount_minor`: its impact, less what is counted in another finding about the
 * same invoice lines (counted-once.ts).
 */
export type SumKind = 'under' | 'over' | 'size' | 'recovered' | 'left_under' | 'left_over' | 'beyond';
const SUM: Record<SumKind, (where: string) => string> = {
  under: (w) => `coalesce(sum(amount_minor) filter (where amount_minor > 0 and (${w})), 0)::bigint`,
  over: (w) => `coalesce(-sum(amount_minor) filter (where amount_minor < 0 and (${w})), 0)::bigint`,
  size: (w) => `coalesce(sum(abs(amount_minor)) filter (where ${w}), 0)::bigint`,
  recovered: (w) => `coalesce(sum(${RECOVERED_AMOUNT_SQL}) filter (where ${w}), 0)::bigint`,
  left_under: (w) => `coalesce(sum(${NOT_RECOVERED_SQL}) filter (where amount_minor > 0 and (${w})), 0)::bigint`,
  left_over: (w) => `coalesce(sum(${NOT_RECOVERED_SQL}) filter (where amount_minor < 0 and (${w})), 0)::bigint`,
  beyond: (w) => `coalesce(sum(${BEYOND_SQL}) filter (where ${w}), 0)::bigint`,
};

/**
 * SQL: revenue recovered. Billed after all counts only with its document; corrected usage needs none. Only findings of
 * usage not billed: over-billing stopped before the invoice brings in no revenue, and is counted apart.
 */
export const RECOVERED_SQL = "(coalesce(amount_minor, 0) >= 0 and (resolution = 'usage_corrected' or (resolution = 'invoiced' and recovered_ref is not null)))";
/** SQL: over-billing stopped before the invoice went out, by correcting the usage. */
export const OVER_PREVENTED_SQL = "(resolution = 'usage_corrected' and amount_minor < 0)";
/**
 * SQL: money credited back, only with its document. Never of usage that was not billed, which a credit does not settle;
 * a finding with no amount is not known to be that, and its credit counts (as a bill by hand for one does, above).
 */
export const CREDITED_SQL = "(resolution = 'credited' and recovered_ref is not null and coalesce(amount_minor, 0) <= 0)";
export const UNEVIDENCED_SQL = "(resolution in ('invoiced', 'credited') and recovered_ref is null)";

/**
 * SQL: what of a finding's recovered money is counted here. Where part of its amount is counted in another finding
 * (counted-once.ts), that one has its own recovered money, so this one's is at most its own part.
 */
export const RECOVERED_AMOUNT_SQL = 'case when part_counted_in is null then recovered_minor else least(recovered_minor, abs(amount_minor)) end';
/** SQL: what a settled finding is worth beyond the money counted as recovered, stopped or credited for it. */
const NOT_RECOVERED_SQL = `greatest(abs(amount_minor) - case when ${RECOVERED_SQL} or ${OVER_PREVENTED_SQL} or ${CREDITED_SQL} then coalesce(${RECOVERED_AMOUNT_SQL}, 0) else 0 end, 0)`;
/**
 * SQL: of a finding billed by hand or credited, with its document: the part of it beyond what the finding is worth now. A
 * later run found less than was settled (a record corrected since, say), and that part may be owed back the other way.
 */
export const BEYOND_SQL = `greatest(case when recovered_ref is null then 0 else coalesce(${RECOVERED_AMOUNT_SQL}, 0) end - abs(coalesce(amount_minor, 0)), 0)`;
/**
 * SQL: the billing period a finding is counted in, for the close, the trend and every list of one period: its own,
 * except a Stripe scan's finding that a reconciliation also has, which is of that reconciliation's period.
 */
export const PERIOD_START_SQL = 'coalesce(count_start, period_start)';
export const PERIOD_END_SQL = 'coalesce(count_end, period_end)';

/** SQL: a finding someone still has to decide about, by its status alone. */
export const ACTIVE_STATUS_SQL = "status in ('open', 'acknowledged', 'investigating', 'correction_prepared')";
/**
 * SQL: an open finding. The newest report of its kind still finds it, and its amount is counted here and not in another
 * finding about the same invoice lines (counted-once.ts).
 */
export const ACTIVE_SQL = `${ACTIVE_STATUS_SQL} and still_detected and counted_in is null`;
/**
 * SQL: what a period's "found" adds up: everything but false positives, and but what a later report no longer finds and
 * nobody settled. Such a finding was corrected at the source or never was one, and no money of it is open or recovered.
 */
export const FOUND_SQL = `not (status = 'resolved' and coalesce(resolution, '') = 'not_an_issue') and not (${ACTIVE_STATUS_SQL} and not still_detected)`;

export type SumRow<S extends string, C extends string> = { currency: string; digits: number; key: string | null } & Record<S | C, number>;

/**
 * Findings of a project added up, one row for each currency (and each value of `by`). The conditions are SQL written in
 * this repository, never anything from a request; values go in `params`, from $2 on ($1 is the project). A finding whose
 * amount is counted in another (counted-once.ts) is in no sum and no count, settled or not.
 */
export async function sumFindings<S extends string, C extends string = never>(tx: Tx, projectId: string, q: {
  where?: string; params?: unknown[]; by?: string; sums: Record<S, [SumKind, string]>; counts?: Record<C, string>;
}): Promise<SumRow<S, C>[]> {
  const sums = Object.entries(q.sums) as [S, [SumKind, string]][];
  const counts = Object.entries(q.counts ?? {}) as [C, string][];
  const rows = await tx.query<Record<string, string | number | null>>(
    `select lower(currency) as currency, (${q.by ?? 'null'})::text as key${sums.map(([n, [kind, w]]) => `, ${SUM[kind](w)} as "${n}"`).join('')}${counts.map(([n, w]) => `, count(*) filter (where ${w})::int as "${n}"`).join('')}
     from discrepancies where project_id = $1 and counted_in is null${q.where ? ` and (${q.where})` : ''} group by 1, 2 order by 1, 2`,
    [projectId, ...(q.params ?? [])],
  );
  const digits = await digitsOf(tx, projectId, rows.map((r) => String(r.currency)));
  return rows.map((r) => ({
    currency: String(r.currency), digits: digits.get(String(r.currency))!, key: r.key === null ? null : String(r.key),
    ...Object.fromEntries([...sums, ...counts].map(([n]) => [n, exactMinor(r[n] ?? 0)])),
  }) as SumRow<S, C>);
}

/**
 * How many decimals the project writes each of these currencies with. Every run in a currency has the same ones
 * (reports.ts converts an upload that does not), so any run in it says.
 */
export async function digitsOf(tx: Tx, projectId: string, currencies: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const c of new Set(currencies.map((x) => x.toLowerCase()))) {
    const [r] = await tx.query<{ d: number }>('select minor_unit_digits as d from runs where project_id = $1 and lower(currency) = $2 limit 1', [projectId, c]);
    out.set(c, r?.d ?? 2);
  }
  return out;
}

/** These findings, each with the decimals of its own currency: 1,234 JPY in a project in dollars is not 12.34. */
export async function withDigits<T extends { currency: string }>(tx: Tx, projectId: string, rows: T[]): Promise<(T & { digits: number })[]> {
  const digits = await digitsOf(tx, projectId, rows.map((r) => r.currency));
  return rows.map((r) => ({ ...r, digits: digits.get(r.currency.toLowerCase())! }));
}

/**
 * SQL: the run is for a billing period. A Stripe scan is not: it reads a moving window (the last 95 days), and each of
 * its findings keeps its own invoice line's period, so nothing is ever found "for" the window. Taken as a period, every
 * scan window was one with 0.00 confirmed, whatever the scan had found in it.
 */
export const SCAN_PLAN = 'stripe scan';
export const BILLING_PERIOD_RUN = `plan <> '${SCAN_PLAN}'`;

/**
 * The run a project's totals are shown in the currency of: the newest upload. One scan uploads a report for each
 * currency, with one time on all of them: of those, the currency with the most findings so far (counted over all runs,
 * settled ones too, so the page does not change currency when one scan finds a little more in another).
 */
const MAIN_RUN = (project: string) => `(select m.* from (
    select distinct on (lower(r.currency)) r.* from runs r
      join (select generated_at, period_start, period_end from runs where project_id = ${project} order by uploaded_at desc, generated_at desc, id limit 1) n
        on n.generated_at = r.generated_at and n.period_start = r.period_start and n.period_end = r.period_end
    where r.project_id = ${project} order by lower(r.currency), r.uploaded_at desc) m
  order by (select count(*) from discrepancies d where d.project_id = ${project} and lower(d.currency) = lower(m.currency)) desc, lower(m.currency) limit 1)`;

export async function mainRun<T>(tx: Tx, projectId: string): Promise<T | null> {
  return (await tx.query<T & object>(`select * from ${MAIN_RUN('$1')} x`, [projectId]))[0] ?? null;
}

/** For a query over projects: one column of each project's main run. */
export const mainRunColumn = (project: string, column: 'currency' | 'minor_unit_digits') => `(select x.${column} from ${MAIN_RUN(project)} x)`;

/** The currency a project's totals are in, with its decimals. Null before the first run. */
export async function mainCurrency(tx: Tx, projectId: string): Promise<{ currency: string; digits: number } | null> {
  const [r] = await tx.query<{ currency: string; minor_unit_digits: number }>(`select currency, minor_unit_digits from ${MAIN_RUN('$1')} x`, [projectId]);
  return r ? { currency: r.currency.toLowerCase(), digits: r.minor_unit_digits } : null;
}

/** A project's materiality threshold: an amount in one currency. It says nothing about a finding in another. */
export interface Materiality { minor: number; currency: string | null; digits: number }
export const NO_THRESHOLD: Materiality = { minor: 0, currency: null, digits: 2 };
/** A threshold in other decimals. Rounded up: below 25.50 yen is below 26, since no amount in yen lies between. */
export function thresholdInDigits(minor: bigint, from: number, to: number): bigint {
  if (to >= from) return minor * 10n ** BigInt(to - from);
  const unit = 10n ** BigInt(from - to);
  return (minor + unit - 1n) / unit;
}
/** A finding's amount against the threshold: below it only in its own currency. (SQL: the threshold is in `minor` and `currency`.) */
export const BELOW_SQL = (minor: string, currency: string) => `(amount_minor is not null and amount_minor <> 0 and lower(currency) = ${currency} and abs(amount_minor) < ${minor})`;

/** What is open, and what was recovered, in a currency other than the one the totals beside it are in. */
export interface OtherCurrency { currency: string; digits: number; open: number; recoveredMinor: number; confirmedUnderMinor: number; confirmedOverMinor: number; potentialUnderMinor: number; potentialOverMinor: number }

/** "12.00 EUR not billed and 3.00 EUR over-billed, confirmed; 4.00 EUR not billed, potential (3 open issues); 5.00 EUR recovered", for each currency. */
export function otherCurrenciesText(others: OtherCurrency[]): string {
  return others.map((o) => {
    const ways = (under: number, over: number, sure: string) => {
      const parts = [under ? `${money(under, o.digits, o.currency)} not billed` : '', over ? `${money(over, o.digits, o.currency)} over-billed` : ''].filter(Boolean);
      return parts.length ? [`${parts.join(' and ')}, ${sure}`] : [];
    };
    const amounts = [...ways(o.confirmedUnderMinor, o.confirmedOverMinor, 'confirmed'), ...ways(o.potentialUnderMinor, o.potentialOverMinor, 'potential')];
    const recovered = o.recoveredMinor ? `${money(o.recoveredMinor, o.digits, o.currency)} recovered` : '';
    if (o.open === 0) return recovered;
    return `${amounts.length ? amounts.join('; ') : `no confirmed or potential amount in ${o.currency.toUpperCase()}`} (${o.open} open issue${o.open === 1 ? '' : 's'})${recovered ? `; ${recovered}` : ''}`;
  }).join('. ');
}

/** The sums every "what is open" total is made of: by confidence, and by direction. */
export const OPEN_SUMS = {
  cu: ['under', "confidence = 'confirmed'"], co: ['over', "confidence = 'confirmed'"],
  pu: ['under', "confidence = 'potential'"], po: ['over', "confidence = 'potential'"],
} satisfies Record<string, [SumKind, string]>;

/** The rows in another currency than `main`, added up for each currency: what the totals leave out, to be said beside them. `settled`: what was recovered, where the page shows that too. */
export function otherCurrencies(rows: SumRow<'cu' | 'co' | 'pu' | 'po', 'open'>[], main: string | null, settled: Pick<SumRow<'recovered', never>, 'currency' | 'digits' | 'recovered'>[] = []): OtherCurrency[] {
  const out = new Map<string, OtherCurrency>();
  const none = (r: { currency: string; digits: number }): OtherCurrency => ({ currency: r.currency, digits: r.digits, open: 0, recoveredMinor: 0, confirmedUnderMinor: 0, confirmedOverMinor: 0, potentialUnderMinor: 0, potentialOverMinor: 0 });
  for (const r of rows) {
    if (r.currency === main?.toLowerCase() || r.open === 0) continue;
    const o = out.get(r.currency) ?? none(r);
    o.open += r.open;
    o.confirmedUnderMinor = addMinor(o.confirmedUnderMinor, r.cu);
    o.confirmedOverMinor = addMinor(o.confirmedOverMinor, r.co);
    o.potentialUnderMinor = addMinor(o.potentialUnderMinor, r.pu);
    o.potentialOverMinor = addMinor(o.potentialOverMinor, r.po);
    out.set(r.currency, o);
  }
  for (const r of settled) {
    if (r.currency === main?.toLowerCase() || r.recovered === 0) continue;
    const o = out.get(r.currency) ?? none(r);
    o.recoveredMinor = addMinor(o.recoveredMinor, r.recovered);
    out.set(r.currency, o);
  }
  return [...out.values()];
}
