/**
 * Month-end close: one billing period's numbers for finance, and the sign-off on them.
 *
 * Every amount is an integer in minor units; shares of revenue are integer basis points (no floating point). The
 * numbers come from the latest run for the period (expected and invoiced charges per customer) and from the
 * findings for the period, counted the same way as revenue at risk: confirmed and potential are kept apart, false
 * positives count nowhere, and money billed after or credited counts only with the provider's document.
 */
import { randomUUID } from 'node:crypto';
import type { Tx } from './db.js';
import { audit, HubError } from './orgs.js';
import { formatMinor } from './money.js';
import { addMinor, csvCell } from '@kirbege/core';
import { ACTIVE_SQL as ACTIVE, BELOW_SQL, BILLING_PERIOD_RUN, CREDITED_SQL, FOUND_SQL, mainCurrency, NO_THRESHOLD, OPEN_SUMS, otherCurrencies, OVER_PREVENTED_SQL, PERIOD_END_SQL, PERIOD_START_SQL, RECOVERED_SQL, sumFindings, UNEVIDENCED_SQL, type Materiality, type OtherCurrency } from './totals.js';

export interface PeriodKey { start: Date; end: Date }

const PERIOD = /^(\d{4}-\d{2}-\d{2}T[^/]{1,40})\/(\d{4}-\d{2}-\d{2}T.{1,40})$/;

/** "2026-01-01T00:00:00.000Z/2026-02-01T00:00:00.000Z" → the period, or null. */
export function parsePeriod(s: string | undefined | null): PeriodKey | null {
  const m = s ? PERIOD.exec(s) : null;
  if (!m) return null;
  const start = new Date(m[1]!);
  const end = new Date(m[2]!);
  return Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start ? null : { start, end };
}
export const periodParam = (p: PeriodKey) => `${new Date(p.start).toISOString()}/${new Date(p.end).toISOString()}`;

/** n / d in basis points (1/100 of a percent), rounded half up; null without a denominator. Integers only. */
export function basisPoints(n: number, d: number | null): number | null {
  if (d === null || d <= 0) return null;
  const num = BigInt(n) * 10000n;
  const den = BigInt(d);
  return Number((num * 2n + den) / (den * 2n));
}
/** 123 → "1.23%". */
export const percent = (bp: number) => `${Math.trunc(bp / 100)}.${String(Math.abs(bp % 100)).padStart(2, '0')}%`;

export interface CloseCustomer {
  customer: string;
  name: string | null;
  /** Your plan's price of the usage you recorded; null when the plan the customer is on could not be told. */
  expectedMinor: number | null;
  /** What the provider's invoices charged for the period; null when invoices were not read. */
  invoicedMinor: number | null;
  /** Other currencies their invoices for the period are in, which invoicedMinor leaves out: compared with nothing. */
  otherCurrencies: string[];
  open: number;
  confirmedUnderMinor: number;
  confirmedOverMinor: number;
  potentialUnderMinor: number;
  potentialOverMinor: number;
}

/** Whether what a customer was invoiced can be held against their plan: both are known, and all of it is in the run's currency. */
export const comparable = (c: CloseCustomer): c is CloseCustomer & { invoicedMinor: number; expectedMinor: number } => c.invoicedMinor !== null && c.expectedMinor !== null && c.otherCurrencies.length === 0;

/** Open findings by how long ago they were first found. Not billed and over-billed are kept apart, never added. */
export interface AgeBucket { label: string; count: number; confirmedUnderMinor: number; confirmedOverMinor: number }

/** The numbers a sign-off records; a later difference in any of them shows as "changed since sign-off". */
export interface CloseSnapshot {
  runId: string;
  expectedMinor: number;
  invoicedMinor: number | null;
  confirmedUnderOpenMinor: number;
  confirmedOverOpenMinor: number;
  potentialUnderOpenMinor: number;
  potentialOverOpenMinor: number;
  openCount: number;
  recoveredMinor: number;
  creditedMinor: number;
  writtenOffMinor: number;
  /** Not billed, and settled with less than its amount. */
  notRecoveredMinor: number;
  /** Over-billed, and settled with less than its amount. */
  notCreditedMinor: number;
  /** Billed by hand, and credited, beyond what the finding is worth now. */
  billedBeyondMinor: number;
  creditedBeyondMinor: number;
}

export const SNAPSHOT_LABELS: Record<keyof CloseSnapshot, string> = {
  runId: 'a newer reconciliation for the period',
  expectedMinor: 'expected charges',
  invoicedMinor: 'invoiced',
  confirmedUnderOpenMinor: 'confirmed, not billed',
  confirmedOverOpenMinor: 'confirmed, over-billed',
  potentialUnderOpenMinor: 'potential, not billed',
  potentialOverOpenMinor: 'potential, over-billed',
  openCount: 'open issues',
  recoveredMinor: 'recovered',
  creditedMinor: 'credited back',
  writtenOffMinor: 'written off',
  notRecoveredMinor: 'settled, and not recovered',
  notCreditedMinor: 'settled, and not credited',
  billedBeyondMinor: 'billed beyond what is found now',
  creditedBeyondMinor: 'credited beyond what is found now',
};

/** signed: one person, no second approval required; prepared: waiting for a second person; approved: by that person. */
export type SignoffKind = 'signed' | 'prepared' | 'approved';
export interface Signoff { id: string; kind: SignoffKind; email: string | null; signed_by: string | null; signed_at: Date; note: string | null; snapshot: CloseSnapshot; prepared_by_email: string | null; prepared_at: Date | null }

export interface CloseSummary {
  period: PeriodKey;
  /** Every amount is in this currency; what is open in any other is in `others`. Counts are of findings in every currency. */
  currency: string;
  digits: number;
  others: OtherCurrency[];
  run: { id: string; generated_at: Date; uploaded_at: Date; provider: string | null; closesAt: string | null; invoiceState: string | null };
  customers: number;
  /** Customers whose invoices the run read. */
  invoicedCustomers: number;
  /** Customers whose plan could not be told: in no expected total, and compared with nothing. */
  unpricedCustomers: number;
  /** Customers invoiced in another currency, whether or not in this one too: compared with nothing. */
  otherCurrencyCustomers: number;
  /** Of the customers whose plan is known. */
  expectedMinor: number;
  invoicedMinor: number | null;
  /** Customers invoiced less, and more, than expected: kept apart, never netted. */
  differences: { lessMinor: number; lessCustomers: number; moreMinor: number; moreCustomers: number };
  /** Confirmed findings for the period in either direction, whatever their status, except false positives. */
  found: { underMinor: number; overMinor: number };
  open: { count: number; confirmedCount: number; confirmedUnderMinor: number; confirmedOverMinor: number; potentialUnderMinor: number; potentialOverMinor: number; investigate: number };
  /**
   * Of the confirmed findings, so each side adds up, with what is open, to what was found. prevented: usage not billed,
   * corrected in time. overPrevented: over-billing stopped in time, which is not revenue. notRecovered and notCredited:
   * what is left of findings settled with less than their amount, or without the document that shows it.
   * billedBeyond and creditedBeyond: what was billed or credited for a finding that a later run found to be worth less.
   * The side then adds up to that much more than was found. (These two, unevidenced and falsePositives are of every finding.)
   */
  outcomes: { preventedMinor: number; overPreventedMinor: number; billedAfterMinor: number; creditedMinor: number; writtenOffUnderMinor: number; writtenOffOverMinor: number; notRecoveredMinor: number; notCreditedMinor: number; billedBeyondMinor: number; creditedBeyondMinor: number; unevidencedMinor: number; falsePositives: number };
  /** The same of findings that were not confirmed (potential, or to investigate), settled all the same: shown apart. */
  unconfirmed: { recoveredMinor: number; overPreventedMinor: number; creditedMinor: number };
  /** Basis points of invoiced revenue: confirmed under-billing found, and what of it nobody recovered: still open, written off, or settled with less. */
  rates: { foundBp: number | null; unrecoveredBp: number | null; overBp: number | null };
  ageing: AgeBucket[];
  /** Open findings below the project's materiality threshold. */
  small: { count: number };
  materiality: Materiality;
  byCustomer: CloseCustomer[];
  snapshot: CloseSnapshot;
  signoff: Signoff | null;
  /** Labels of the numbers that differ from the latest sign-off. */
  changed: string[];
}

export interface PeriodRow {
  period_start: Date; period_end: Date; currency: string; minor_unit_digits: number;
  expectedMinor: number; invoicedMinor: number | null; confirmedUnderOpenMinor: number; openCount: number;
  signed_at: Date | null; signed_by: string | null; changed: boolean; kind: SignoffKind | null;
}

type RunCustomer = { customer: string; customerName?: string; expectedChargeMinor: number; invoicedTotalMinor: number | null; priceUnknown?: boolean; otherInvoiceCurrencies?: string[] };
type PeriodRun = { id: string; currency: string; minor_unit_digits: number; generated_at: Date; uploaded_at: Date; customers: RunCustomer[]; close: { provider?: string; closesAt?: string; state?: string } | null };

const latestRun = async (tx: Tx, projectId: string, p: PeriodKey) => (await tx.query<PeriodRun>(
  // In the project's own currency where the period has a run in it: a period's numbers do not change currency with the upload.
  `select id, currency, minor_unit_digits, generated_at, uploaded_at, customers, close from runs where project_id = $1 and period_start = $2 and period_end = $3 and ${BILLING_PERIOD_RUN} order by (lower(currency) = $4) desc, generated_at desc, uploaded_at desc limit 1`,
  [projectId, p.start, p.end, (await mainCurrency(tx, projectId))?.currency ?? ''],
))[0] ?? null;

/** Expected and invoiced per customer, with several rows (one per dimension value) added up. Expected is null when any of them is at a plan that could not be told. */
interface Charges { name: string | null; expected: number | null; invoiced: number | null; otherCurrencies: string[] }
function chargesByCustomer(run: PeriodRun): Map<string, Charges> {
  const out = new Map<string, Charges>();
  for (const c of run.customers) {
    const cur = out.get(c.customer) ?? { name: null, expected: 0, invoiced: null, otherCurrencies: [] };
    cur.name ??= c.customerName ?? null;
    cur.expected = c.priceUnknown || cur.expected === null ? null : addMinor(cur.expected, c.expectedChargeMinor);
    if (c.invoicedTotalMinor !== null) cur.invoiced = addMinor(cur.invoiced ?? 0, c.invoicedTotalMinor);
    cur.otherCurrencies = [...new Set([...cur.otherCurrencies, ...(c.otherInvoiceCurrencies ?? [])])].sort();
    out.set(c.customer, cur);
  }
  return out;
}

/** Billing periods with runs, newest first, each with its headline numbers and sign-off state. A scan's window is not one. */
export async function closePeriods(tx: Tx, projectId: string): Promise<PeriodRow[]> {
  const periods = await tx.query<{ period_start: Date; period_end: Date }>(
    `select distinct period_start, period_end from runs where project_id = $1 and ${BILLING_PERIOD_RUN} order by period_start desc, period_end desc limit 24`, [projectId]);
  const out: PeriodRow[] = [];
  for (const p of periods) {
    const s = await closeSummary(tx, projectId, { start: p.period_start, end: p.period_end }, new Date(), NO_THRESHOLD);
    if (!s) continue;
    out.push({
      period_start: p.period_start, period_end: p.period_end, currency: s.currency, minor_unit_digits: s.digits,
      expectedMinor: s.expectedMinor, invoicedMinor: s.invoicedMinor, confirmedUnderOpenMinor: s.open.confirmedUnderMinor, openCount: s.open.count,
      signed_at: s.signoff?.signed_at ?? null, signed_by: s.signoff?.email ?? null, changed: s.changed.length > 0, kind: s.signoff?.kind ?? null,
    });
  }
  return out;
}

/** Whether a Stripe scan has run in this project: the close page then says where what it found is. */
export const hasScans = async (tx: Tx, projectId: string): Promise<boolean> =>
  (await tx.query(`select 1 from runs where project_id = $1 and not (${BILLING_PERIOD_RUN}) limit 1`, [projectId])).length > 0;

const AGE_BUCKETS: { label: string; maxDays: number }[] = [
  { label: 'Up to 7 days', maxDays: 7 },
  { label: '8 to 30 days', maxDays: 30 },
  { label: '31 to 90 days', maxDays: 90 },
  { label: 'Over 90 days', maxDays: Infinity },
];

export async function closeSummary(tx: Tx, projectId: string, p: PeriodKey, now: Date, materiality: Materiality): Promise<CloseSummary | null> {
  const run = await latestRun(tx, projectId, p);
  if (!run) return null;
  const charges = chargesByCustomer(run);
  const values = [...charges.values()];
  const expectedMinor = values.reduce((t, c) => addMinor(t, c.expected ?? 0), 0);
  const compared = values.filter((c): c is typeof c & { expected: number; invoiced: number } => c.invoiced !== null && c.expected !== null && c.otherCurrencies.length === 0);
  const invoicedCustomers = values.filter((c) => c.invoiced !== null).length;
  const invoicedMinor = invoicedCustomers ? values.reduce((t, c) => addMinor(t, c.invoiced ?? 0), 0) : null;
  const currency = run.currency.toLowerCase();
  const period = [p.start, p.end];
  const inPeriod = `${PERIOD_START_SQL} = $2 and ${PERIOD_END_SQL} = $3`;
  const CONFIRMED = "confidence = 'confirmed'";
  const WRITTEN_OFF = `${CONFIRMED} and (status = 'ignored' or (status = 'resolved' and resolution = 'written_off'))`;
  const SETTLED = `${CONFIRMED} and status = 'resolved' and coalesce(resolution, '') not in ('written_off', 'not_an_issue')`;
  const totals = await sumFindings(tx, projectId, {
    where: inPeriod, params: [...period, materiality.minor, materiality.currency ?? ''],
    sums: {
      found_under: ['under', `${CONFIRMED} and ${FOUND_SQL}`], found_over: ['over', `${CONFIRMED} and ${FOUND_SQL}`],
      cu: ['under', `${ACTIVE} and ${CONFIRMED}`], co: ['over', `${ACTIVE} and ${CONFIRMED}`],
      pu: ['under', `${ACTIVE} and confidence = 'potential'`], po: ['over', `${ACTIVE} and confidence = 'potential'`],
      prevented: ['recovered', `${CONFIRMED} and status = 'resolved' and ${RECOVERED_SQL} and resolution = 'usage_corrected'`],
      over_prevented: ['recovered', `${CONFIRMED} and status = 'resolved' and ${OVER_PREVENTED_SQL}`],
      billed_after: ['recovered', `${CONFIRMED} and status = 'resolved' and ${RECOVERED_SQL} and resolution = 'invoiced'`],
      credited: ['recovered', `${CONFIRMED} and status = 'resolved' and ${CREDITED_SQL}`],
      other_recovered: ['recovered', `not (${CONFIRMED}) and status = 'resolved' and ${RECOVERED_SQL}`],
      other_prevented: ['recovered', `not (${CONFIRMED}) and status = 'resolved' and ${OVER_PREVENTED_SQL}`],
      other_credited: ['recovered', `not (${CONFIRMED}) and status = 'resolved' and ${CREDITED_SQL}`],
      unevidenced: ['recovered', `status = 'resolved' and ${UNEVIDENCED_SQL}`],
      billed_beyond: ['beyond', "status = 'resolved' and resolution = 'invoiced'"], credited_beyond: ['beyond', "status = 'resolved' and resolution = 'credited'"],
      written_off: ['size', WRITTEN_OFF], written_off_under: ['under', WRITTEN_OFF], written_off_over: ['over', WRITTEN_OFF],
      not_recovered: ['left_under', SETTLED], not_credited: ['left_over', SETTLED],
    },
    counts: {
      open: ACTIVE, open_confirmed: `${ACTIVE} and ${CONFIRMED}`, inv: `${ACTIVE} and confidence = 'investigate'`,
      false_positives: "status = 'resolved' and resolution = 'not_an_issue'", small: `${ACTIVE} and ${BELOW_SQL('$4::bigint', '$5')}`,
    },
  });
  const t = totals.find((x) => x.currency === currency);
  const counted = (k: 'open' | 'open_confirmed' | 'inv' | 'false_positives' | 'small') => totals.reduce((s, x) => s + x[k], 0);
  const ages = await sumFindings(tx, projectId, {
    where: `${inPeriod} and ${ACTIVE}`, params: [...period, now.toISOString()], counts: { count: 'true' },
    by: `case ${AGE_BUCKETS.slice(0, -1).map((b, i) => `when first_detected_at > $4::timestamptz - interval '${b.maxDays} days' then ${i}`).join(' ')} else ${AGE_BUCKETS.length - 1} end`,
    sums: { cu: ['under', CONFIRMED], co: ['over', CONFIRMED] },
  });
  const perCustomer = await sumFindings(tx, projectId, { where: `${inPeriod} and ${ACTIVE}`, params: period, by: 'customer', sums: OPEN_SUMS, counts: { open: 'true' } });
  const named = new Map((await tx.query<{ customer: string; name: string | null }>(`select customer, min(customer_name) as name from discrepancies where project_id = $1 and ${inPeriod} and ${ACTIVE} group by customer`, [projectId, ...period])).map((r) => [r.customer, r.name]));
  const openBy = new Map(perCustomer.filter((r) => r.currency === currency).map((r) => [r.key!, r]));
  const openCount = new Map<string, number>();
  for (const r of perCustomer) openCount.set(r.key!, (openCount.get(r.key!) ?? 0) + r.open);
  const names = new Set([...charges.keys(), ...openCount.keys()]);
  const byCustomer: CloseCustomer[] = [...names].map((customer) => {
    const ch = charges.get(customer);
    const o = openBy.get(customer);
    return {
      customer, name: ch?.name ?? named.get(customer) ?? null, expectedMinor: ch?.expected ?? null, invoicedMinor: ch?.invoiced ?? null, otherCurrencies: ch?.otherCurrencies ?? [],
      open: openCount.get(customer) ?? 0, confirmedUnderMinor: o?.cu ?? 0, confirmedOverMinor: o?.co ?? 0, potentialUnderMinor: o?.pu ?? 0, potentialOverMinor: o?.po ?? 0,
    };
  });
  const gap = (c: CloseCustomer) => (!comparable(c) ? 0 : Math.abs(c.invoicedMinor - c.expectedMinor));
  byCustomer.sort((a, b) => (b.confirmedUnderMinor + b.confirmedOverMinor) - (a.confirmedUnderMinor + a.confirmedOverMinor)
    || gap(b) - gap(a) || (b.potentialUnderMinor + b.potentialOverMinor) - (a.potentialUnderMinor + a.potentialOverMinor) || a.customer.localeCompare(b.customer));

  const v = (k: Exclude<keyof NonNullable<typeof t>, 'currency' | 'digits' | 'key'>) => t?.[k] ?? 0;
  const snapshot: CloseSnapshot = {
    runId: run.id, expectedMinor, invoicedMinor,
    confirmedUnderOpenMinor: v('cu'), confirmedOverOpenMinor: v('co'), potentialUnderOpenMinor: v('pu'), potentialOverOpenMinor: v('po'), openCount: counted('open'),
    recoveredMinor: addMinor(addMinor(v('prevented'), v('billed_after')), v('other_recovered')), creditedMinor: addMinor(v('credited'), v('other_credited')), writtenOffMinor: v('written_off'),
    notRecoveredMinor: v('not_recovered'), notCreditedMinor: v('not_credited'), billedBeyondMinor: v('billed_beyond'), creditedBeyondMinor: v('credited_beyond'),
  };
  const [so] = await tx.query<Signoff>(
    `select s.id, s.kind, u.email, s.signed_by, s.signed_at, s.note, s.snapshot, pu.email as prepared_by_email, ps.signed_at as prepared_at
     from period_signoffs s left join users u on u.id = s.signed_by
       left join period_signoffs ps on ps.id = s.approves left join users pu on pu.id = ps.signed_by
     where s.project_id = $1 and s.period_start = $2 and s.period_end = $3 order by s.signed_at desc, s.id limit 1`,
    [projectId, ...period],
  );
  const changed = so ? (Object.keys(SNAPSHOT_LABELS) as (keyof CloseSnapshot)[]).filter((k) => so.snapshot[k] !== snapshot[k]).map((k) => SNAPSHOT_LABELS[k]) : [];
  return {
    period: p, currency: run.currency, digits: run.minor_unit_digits, others: otherCurrencies(perCustomer, currency),
    run: { id: run.id, generated_at: run.generated_at, uploaded_at: run.uploaded_at, provider: run.close?.provider ?? null, closesAt: run.close?.closesAt ?? null, invoiceState: run.close?.state ?? null },
    customers: charges.size, invoicedCustomers, unpricedCustomers: values.filter((c) => c.expected === null).length, otherCurrencyCustomers: values.filter((c) => c.otherCurrencies.length > 0).length, expectedMinor, invoicedMinor,
    differences: {
      lessMinor: compared.reduce((t, c) => (c.invoiced < c.expected ? addMinor(t, c.expected - c.invoiced) : t), 0),
      lessCustomers: compared.filter((c) => c.invoiced < c.expected).length,
      moreMinor: compared.reduce((t, c) => (c.invoiced > c.expected ? addMinor(t, c.invoiced - c.expected) : t), 0),
      moreCustomers: compared.filter((c) => c.invoiced > c.expected).length,
    },
    found: { underMinor: v('found_under'), overMinor: v('found_over') },
    open: { count: counted('open'), confirmedCount: counted('open_confirmed'), confirmedUnderMinor: v('cu'), confirmedOverMinor: v('co'), potentialUnderMinor: v('pu'), potentialOverMinor: v('po'), investigate: counted('inv') },
    outcomes: { preventedMinor: v('prevented'), overPreventedMinor: v('over_prevented'), billedAfterMinor: v('billed_after'), creditedMinor: v('credited'), writtenOffUnderMinor: v('written_off_under'), writtenOffOverMinor: v('written_off_over'),
      notRecoveredMinor: v('not_recovered'), notCreditedMinor: v('not_credited'), billedBeyondMinor: v('billed_beyond'), creditedBeyondMinor: v('credited_beyond'), unevidencedMinor: v('unevidenced'), falsePositives: counted('false_positives') },
    unconfirmed: { recoveredMinor: v('other_recovered'), overPreventedMinor: v('other_prevented'), creditedMinor: v('other_credited') },
    rates: {
      foundBp: basisPoints(v('found_under'), invoicedMinor),
      unrecoveredBp: basisPoints(addMinor(addMinor(v('cu'), v('written_off_under')), v('not_recovered')), invoicedMinor),
      overBp: basisPoints(v('found_over'), invoicedMinor),
    },
    ageing: AGE_BUCKETS.map((b, i) => { const of = ages.filter((x) => x.key === String(i)); const a = of.find((x) => x.currency === currency); return { label: b.label, count: of.reduce((s, x) => s + x.count, 0), confirmedUnderMinor: a?.cu ?? 0, confirmedOverMinor: a?.co ?? 0 }; }),
    small: { count: counted('small') },
    materiality,
    byCustomer,
    snapshot,
    signoff: so ?? null,
    changed,
  };
}

/** Open confirmed findings at or above the materiality threshold, or in another currency than it: a sign-off then needs a note saying why. */
async function materialOpen(tx: Tx, projectId: string, p: PeriodKey, materiality: Materiality): Promise<number> {
  const [m] = await tx.query<{ k: number }>(
    `select count(*)::int as k from discrepancies where project_id = $1 and ${PERIOD_START_SQL} = $2 and ${PERIOD_END_SQL} = $3 and ${ACTIVE}
       and confidence = 'confirmed' and amount_minor is not null and amount_minor <> 0 and not ${BELOW_SQL('$4::bigint', '$5')}`,
    [projectId, p.start, p.end, materiality.minor, materiality.currency ?? ''],
  );
  return m!.k;
}

/**
 * Signs off a period: records who, when, the note and the numbers as they are now. A note is required while
 * confirmed findings at or above the materiality threshold are still open, so the sign-off says why. When the
 * organization requires a second approval, this prepares the sign-off; a different member then approves it.
 */
export async function signOffPeriod(tx: Tx, orgId: string, projectId: string, userId: string, p: PeriodKey, note: string, now: Date, materiality: Materiality, requireSecond = false): Promise<void> {
  const text = note.trim();
  if (text.length > 2000) throw new HubError('The note is at most 2000 characters');
  const s = await closeSummary(tx, projectId, p, now, materiality);
  if (!s) throw new HubError('No run for this period', 404);
  const k = await materialOpen(tx, projectId, p, materiality);
  if (k > 0 && !text) throw new HubError(`${k} confirmed issue${k === 1 ? ' is' : 's are'} still open for this period: add a note saying why you are signing off anyway`);
  const kind: SignoffKind = requireSecond ? 'prepared' : 'signed';
  await tx.query(
    'insert into period_signoffs (id, org_id, project_id, period_start, period_end, currency, signed_by, note, snapshot, kind) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
    [randomUUID(), orgId, projectId, p.start, p.end, s.currency, userId, text || null, JSON.stringify(s.snapshot), kind],
  );
  await audit(tx, orgId, { type: 'user', id: userId }, kind === 'prepared' ? 'period.sign_off_prepared' : 'period.signed_off', periodParam(p), { open: s.open.count, confirmedOpen: s.open.confirmedCount });
}

/**
 * Approves a prepared sign-off. Only a different member may approve, only the latest sign-off for the period, and
 * only while the numbers are still the ones that were prepared: otherwise it is prepared again.
 */
export async function approvePeriod(tx: Tx, orgId: string, projectId: string, userId: string, p: PeriodKey, signoffId: string, note: string, now: Date, materiality: Materiality): Promise<void> {
  const text = note.trim();
  if (text.length > 2000) throw new HubError('The note is at most 2000 characters');
  const s = await closeSummary(tx, projectId, p, now, materiality);
  if (!s) throw new HubError('No run for this period', 404);
  const so = s.signoff;
  if (!so || so.id !== signoffId || so.kind !== 'prepared') throw new HubError('There is no sign-off waiting for approval for this period (it may have been approved or prepared again)', 409);
  if (so.signed_by === userId) throw new HubError('A second person must approve: you prepared this sign-off');
  if (s.changed.length) throw new HubError(`The numbers changed after this sign-off was prepared (${s.changed.join(', ')}): it has to be prepared again`, 409);
  await tx.query(
    'insert into period_signoffs (id, org_id, project_id, period_start, period_end, currency, signed_by, note, snapshot, kind, approves) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
    [randomUUID(), orgId, projectId, p.start, p.end, s.currency, userId, text || null, JSON.stringify(s.snapshot), 'approved', so.id],
  );
  await audit(tx, orgId, { type: 'user', id: userId }, 'period.sign_off_approved', periodParam(p), { preparedBy: so.signed_by });
}

/**
 * CSV for the close file: one row per customer, then a total row. Amounts in major units. What customers were invoiced
 * below and above their plan are two columns, each added up apart, over the customers whose invoices were read: one
 * netted total read 0.00 for 50.00 too little on one customer and 50.00 too much on another, and counted a customer
 * with no invoice read as invoiced 0.00. A customer whose plan could not be told has no expected amount, and is in
 * neither; nor is one who was invoiced in another currency.
 */
export function closeCsv(s: CloseSummary): string {
  const esc = csvCell; // formulas neutralized (core)
  const m = (minor: number | null) => (minor === null ? '' : formatMinor(minor, s.digits));
  const head = ['period_start', 'period_end', 'currency', 'customer', 'customer_name', 'expected', 'invoiced', 'invoiced_below_expected', 'invoiced_above_expected', 'open_findings', 'confirmed_not_billed_open', 'confirmed_over_billed_open', 'potential_not_billed_open', 'potential_over_billed_open'];
  const ps = new Date(s.period.start).toISOString().slice(0, 10);
  const pe = new Date(s.period.end).toISOString().slice(0, 10);
  const row = (c: CloseCustomer) => [ps, pe, s.currency.toUpperCase(), c.customer, c.name ?? '', m(c.expectedMinor), m(c.invoicedMinor),
    ...(!comparable(c) ? ['', ''] : [m(Math.max(0, c.expectedMinor - c.invoicedMinor)), m(Math.max(0, c.invoicedMinor - c.expectedMinor))]), c.open, m(c.confirmedUnderMinor), m(c.confirmedOverMinor), m(c.potentialUnderMinor), m(c.potentialOverMinor)];
  const total = [ps, pe, s.currency.toUpperCase(), 'TOTAL', '', m(s.expectedMinor), m(s.invoicedMinor), ...(s.invoicedMinor === null ? ['', ''] : [m(s.differences.lessMinor), m(s.differences.moreMinor)]),
    s.open.count, m(s.open.confirmedUnderMinor), m(s.open.confirmedOverMinor), m(s.open.potentialUnderMinor), m(s.open.potentialOverMinor)];
  return [head, ...s.byCustomer.map(row), total].map((r) => r.map(esc).join(',')).join('\n') + '\n';
}
