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
import { addMinor, csvCell, exactMinor } from '@kirbege/core';
import { ACTIVE_STATUS_SQL, CREDITED_SQL, RECOVERED_SQL, UNEVIDENCED_SQL } from './queries.js';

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
  /** Your plan's price of the usage you recorded. */
  expectedMinor: number;
  /** What the provider's invoices charged for the period; null when invoices were not read. */
  invoicedMinor: number | null;
  open: number;
  confirmedUnderMinor: number;
  confirmedOverMinor: number;
  potentialUnderMinor: number;
  potentialOverMinor: number;
}

/** Open findings by how long ago they were first found. Not billed and over-billed are kept apart, never added. */
export interface AgeBucket { label: string; count: number; confirmedUnderMinor: number; confirmedOverMinor: number }

/** The numbers a sign-off records; a later difference in any of them shows as "changed since sign-off". */
export interface CloseSnapshot {
  runId: string;
  expectedMinor: number;
  invoicedMinor: number | null;
  confirmedUnderOpenMinor: number;
  confirmedOverOpenMinor: number;
  potentialOpenMinor: number;
  openCount: number;
  recoveredMinor: number;
  creditedMinor: number;
  writtenOffMinor: number;
}

export const SNAPSHOT_LABELS: Record<keyof CloseSnapshot, string> = {
  runId: 'a newer reconciliation for the period',
  expectedMinor: 'expected charges',
  invoicedMinor: 'invoiced',
  confirmedUnderOpenMinor: 'confirmed, not billed',
  confirmedOverOpenMinor: 'confirmed, over-billed',
  potentialOpenMinor: 'potential',
  openCount: 'open issues',
  recoveredMinor: 'recovered',
  creditedMinor: 'credited back',
  writtenOffMinor: 'written off',
};

/** signed: one person, no second approval required; prepared: waiting for a second person; approved: by that person. */
export type SignoffKind = 'signed' | 'prepared' | 'approved';
export interface Signoff { id: string; kind: SignoffKind; email: string | null; signed_by: string | null; signed_at: Date; note: string | null; snapshot: CloseSnapshot; prepared_by_email: string | null; prepared_at: Date | null }

export interface CloseSummary {
  period: PeriodKey;
  currency: string;
  digits: number;
  run: { id: string; generated_at: Date; uploaded_at: Date; provider: string | null; closesAt: string | null; invoiceState: string | null };
  customers: number;
  /** Customers whose invoices the run read. */
  invoicedCustomers: number;
  expectedMinor: number;
  invoicedMinor: number | null;
  /** Customers invoiced less, and more, than expected: kept apart, never netted. */
  differences: { lessMinor: number; lessCustomers: number; moreMinor: number; moreCustomers: number };
  /** Confirmed findings for the period in either direction, whatever their status, except false positives. */
  found: { underMinor: number; overMinor: number };
  open: { count: number; confirmedCount: number; confirmedUnderMinor: number; confirmedOverMinor: number; potentialUnderMinor: number; potentialOverMinor: number; investigate: number };
  outcomes: { preventedMinor: number; billedAfterMinor: number; creditedMinor: number; writtenOffMinor: number; unevidencedMinor: number; falsePositives: number };
  /** Basis points of invoiced revenue: confirmed under-billing found, and what of it is still open or written off. */
  rates: { foundBp: number | null; unrecoveredBp: number | null; overBp: number | null };
  ageing: AgeBucket[];
  /** Open findings below the project's materiality threshold. */
  small: { count: number; minor: number };
  materialityMinor: number;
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

type RunCustomer = { customer: string; customerName?: string; expectedChargeMinor: number; invoicedTotalMinor: number | null };
type PeriodRun = { id: string; currency: string; minor_unit_digits: number; generated_at: Date; uploaded_at: Date; customers: RunCustomer[]; close: { provider?: string; closesAt?: string; state?: string } | null };

const latestRun = async (tx: Tx, projectId: string, p: PeriodKey) => (await tx.query<PeriodRun>(
  'select id, currency, minor_unit_digits, generated_at, uploaded_at, customers, close from runs where project_id = $1 and period_start = $2 and period_end = $3 order by generated_at desc, uploaded_at desc limit 1',
  [projectId, p.start, p.end],
))[0] ?? null;

/** Expected and invoiced per customer, with several rows (one per dimension value) added up. */
function chargesByCustomer(run: PeriodRun): Map<string, { name: string | null; expected: number; invoiced: number | null }> {
  const out = new Map<string, { name: string | null; expected: number; invoiced: number | null }>();
  for (const c of run.customers) {
    const cur = out.get(c.customer) ?? { name: null, expected: 0, invoiced: null };
    cur.name ??= c.customerName ?? null;
    cur.expected = addMinor(cur.expected, c.expectedChargeMinor);
    if (c.invoicedTotalMinor !== null) cur.invoiced = addMinor(cur.invoiced ?? 0, c.invoicedTotalMinor);
    out.set(c.customer, cur);
  }
  return out;
}

/** A count or a sum of minor units from Postgres (BIGINT arrives as digits): exact, or an error; never a rounded number. */
const n = (v: string | number | null | undefined) => exactMinor(v ?? 0);

/** Periods with runs, newest first, each with its headline numbers and sign-off state. */
export async function closePeriods(tx: Tx, projectId: string): Promise<PeriodRow[]> {
  const periods = await tx.query<{ period_start: Date; period_end: Date }>(
    'select distinct period_start, period_end from runs where project_id = $1 order by period_start desc, period_end desc limit 24', [projectId]);
  const out: PeriodRow[] = [];
  for (const p of periods) {
    const s = await closeSummary(tx, projectId, { start: p.period_start, end: p.period_end }, new Date(), 0);
    if (!s) continue;
    out.push({
      period_start: p.period_start, period_end: p.period_end, currency: s.currency, minor_unit_digits: s.digits,
      expectedMinor: s.expectedMinor, invoicedMinor: s.invoicedMinor, confirmedUnderOpenMinor: s.open.confirmedUnderMinor, openCount: s.open.count,
      signed_at: s.signoff?.signed_at ?? null, signed_by: s.signoff?.email ?? null, changed: s.changed.length > 0, kind: s.signoff?.kind ?? null,
    });
  }
  return out;
}

const AGE_BUCKETS: { label: string; maxDays: number }[] = [
  { label: 'Up to 7 days', maxDays: 7 },
  { label: '8 to 30 days', maxDays: 30 },
  { label: '31 to 90 days', maxDays: 90 },
  { label: 'Over 90 days', maxDays: Infinity },
];

export async function closeSummary(tx: Tx, projectId: string, p: PeriodKey, now: Date, materialityMinor: number): Promise<CloseSummary | null> {
  const run = await latestRun(tx, projectId, p);
  if (!run) return null;
  const charges = chargesByCustomer(run);
  const values = [...charges.values()];
  const expectedMinor = values.reduce((t, c) => addMinor(t, c.expected), 0);
  const invoicedCustomers = values.filter((c) => c.invoiced !== null).length;
  const invoicedMinor = invoicedCustomers ? values.reduce((t, c) => addMinor(t, c.invoiced ?? 0), 0) : null;
  const params = [projectId, p.start, p.end];
  const inPeriod = 'project_id = $1 and period_start = $2 and period_end = $3';
  const ACTIVE = `${ACTIVE_STATUS_SQL} and still_detected`;
  const NOT_FALSE = "not (status = 'resolved' and coalesce(resolution, '') = 'not_an_issue')";
  const [t] = await tx.query<Record<string, string | number>>(
    `select
       coalesce(sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor > 0 and ${NOT_FALSE}), 0)::bigint as found_under,
       coalesce(-sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor < 0 and ${NOT_FALSE}), 0)::bigint as found_over,
       count(*) filter (where ${ACTIVE})::int as open,
       count(*) filter (where ${ACTIVE} and confidence = 'confirmed')::int as open_confirmed,
       coalesce(sum(impact_minor) filter (where ${ACTIVE} and confidence = 'confirmed' and impact_minor > 0), 0)::bigint as cu,
       coalesce(-sum(impact_minor) filter (where ${ACTIVE} and confidence = 'confirmed' and impact_minor < 0), 0)::bigint as co,
       coalesce(sum(impact_minor) filter (where ${ACTIVE} and confidence = 'potential' and impact_minor > 0), 0)::bigint as pu,
       coalesce(-sum(impact_minor) filter (where ${ACTIVE} and confidence = 'potential' and impact_minor < 0), 0)::bigint as po,
       count(*) filter (where ${ACTIVE} and confidence = 'investigate')::int as inv,
       coalesce(sum(recovered_minor) filter (where status = 'resolved' and resolution = 'usage_corrected'), 0)::bigint as prevented,
       coalesce(sum(recovered_minor) filter (where status = 'resolved' and ${RECOVERED_SQL} and resolution = 'invoiced'), 0)::bigint as billed_after,
       coalesce(sum(recovered_minor) filter (where status = 'resolved' and ${CREDITED_SQL}), 0)::bigint as credited,
       coalesce(sum(recovered_minor) filter (where status = 'resolved' and ${UNEVIDENCED_SQL}), 0)::bigint as unevidenced,
       coalesce(sum(abs(impact_minor)) filter (where confidence = 'confirmed' and (status = 'ignored' or (status = 'resolved' and resolution = 'written_off'))), 0)::bigint as written_off,
       coalesce(sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor > 0 and (status = 'ignored' or (status = 'resolved' and resolution = 'written_off'))), 0)::bigint as written_off_under,
       count(*) filter (where status = 'resolved' and resolution = 'not_an_issue')::int as false_positives,
       count(*) filter (where ${ACTIVE} and impact_minor is not null and impact_minor <> 0 and abs(impact_minor) < $4)::int as small,
       coalesce(sum(abs(impact_minor)) filter (where ${ACTIVE} and impact_minor is not null and impact_minor <> 0 and abs(impact_minor) < $4), 0)::bigint as small_minor
     from discrepancies where ${inPeriod}`,
    [...params, materialityMinor],
  );
  const ages = await tx.query<{ bucket: number; count: number; cu: string | number; co: string | number }>(
    `select case ${AGE_BUCKETS.slice(0, -1).map((b, i) => `when first_detected_at > $4::timestamptz - interval '${b.maxDays} days' then ${i}`).join(' ')} else ${AGE_BUCKETS.length - 1} end as bucket,
       count(*)::int as count,
       coalesce(sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor > 0), 0)::bigint as cu,
       coalesce(-sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor < 0), 0)::bigint as co
     from discrepancies where ${inPeriod} and ${ACTIVE} group by 1`,
    [...params, now.toISOString()],
  );
  const perCustomer = await tx.query<{ customer: string; name: string | null; open: number; cu: string | number; co: string | number; pu: string | number; po: string | number }>(
    `select customer, min(customer_name) as name, count(*)::int as open,
       coalesce(sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor > 0), 0)::bigint as cu,
       coalesce(-sum(impact_minor) filter (where confidence = 'confirmed' and impact_minor < 0), 0)::bigint as co,
       coalesce(sum(impact_minor) filter (where confidence = 'potential' and impact_minor > 0), 0)::bigint as pu,
       coalesce(-sum(impact_minor) filter (where confidence = 'potential' and impact_minor < 0), 0)::bigint as po
     from discrepancies where ${inPeriod} and ${ACTIVE} group by customer`,
    params,
  );
  const openBy = new Map(perCustomer.map((r) => [r.customer, r]));
  const names = new Set([...charges.keys(), ...openBy.keys()]);
  const byCustomer: CloseCustomer[] = [...names].map((customer) => {
    const ch = charges.get(customer);
    const o = openBy.get(customer);
    return {
      customer, name: ch?.name ?? o?.name ?? null, expectedMinor: ch?.expected ?? 0, invoicedMinor: ch?.invoiced ?? null,
      open: o?.open ?? 0, confirmedUnderMinor: n(o?.cu), confirmedOverMinor: n(o?.co), potentialUnderMinor: n(o?.pu), potentialOverMinor: n(o?.po),
    };
  });
  const gap = (c: CloseCustomer) => (c.invoicedMinor === null ? 0 : Math.abs(c.invoicedMinor - c.expectedMinor));
  byCustomer.sort((a, b) => (b.confirmedUnderMinor + b.confirmedOverMinor) - (a.confirmedUnderMinor + a.confirmedOverMinor)
    || gap(b) - gap(a) || (b.potentialUnderMinor + b.potentialOverMinor) - (a.potentialUnderMinor + a.potentialOverMinor) || a.customer.localeCompare(b.customer));

  const r = t!;
  const snapshot: CloseSnapshot = {
    runId: run.id, expectedMinor, invoicedMinor,
    confirmedUnderOpenMinor: n(r.cu), confirmedOverOpenMinor: n(r.co), potentialOpenMinor: addMinor(n(r.pu), -n(r.po)), openCount: n(r.open),
    recoveredMinor: addMinor(n(r.prevented), n(r.billed_after)), creditedMinor: n(r.credited), writtenOffMinor: n(r.written_off),
  };
  const [so] = await tx.query<Signoff>(
    `select s.id, s.kind, u.email, s.signed_by, s.signed_at, s.note, s.snapshot, pu.email as prepared_by_email, ps.signed_at as prepared_at
     from period_signoffs s left join users u on u.id = s.signed_by
       left join period_signoffs ps on ps.id = s.approves left join users pu on pu.id = ps.signed_by
     where s.project_id = $1 and s.period_start = $2 and s.period_end = $3 order by s.signed_at desc, s.id limit 1`,
    params,
  );
  const changed = so ? (Object.keys(SNAPSHOT_LABELS) as (keyof CloseSnapshot)[]).filter((k) => so.snapshot[k] !== snapshot[k]).map((k) => SNAPSHOT_LABELS[k]) : [];
  return {
    period: p, currency: run.currency, digits: run.minor_unit_digits,
    run: { id: run.id, generated_at: run.generated_at, uploaded_at: run.uploaded_at, provider: run.close?.provider ?? null, closesAt: run.close?.closesAt ?? null, invoiceState: run.close?.state ?? null },
    customers: charges.size, invoicedCustomers, expectedMinor, invoicedMinor,
    differences: {
      lessMinor: values.reduce((t, c) => (c.invoiced !== null && c.invoiced < c.expected ? t + c.expected - c.invoiced : t), 0),
      lessCustomers: values.filter((c) => c.invoiced !== null && c.invoiced < c.expected).length,
      moreMinor: values.reduce((t, c) => (c.invoiced !== null && c.invoiced > c.expected ? t + c.invoiced - c.expected : t), 0),
      moreCustomers: values.filter((c) => c.invoiced !== null && c.invoiced > c.expected).length,
    },
    found: { underMinor: n(r.found_under), overMinor: n(r.found_over) },
    open: { count: n(r.open), confirmedCount: n(r.open_confirmed), confirmedUnderMinor: n(r.cu), confirmedOverMinor: n(r.co), potentialUnderMinor: n(r.pu), potentialOverMinor: n(r.po), investigate: n(r.inv) },
    outcomes: { preventedMinor: n(r.prevented), billedAfterMinor: n(r.billed_after), creditedMinor: n(r.credited), writtenOffMinor: n(r.written_off), unevidencedMinor: n(r.unevidenced), falsePositives: n(r.false_positives) },
    rates: {
      foundBp: basisPoints(n(r.found_under), invoicedMinor),
      unrecoveredBp: basisPoints(addMinor(n(r.cu), n(r.written_off_under)), invoicedMinor),
      overBp: basisPoints(n(r.found_over), invoicedMinor),
    },
    ageing: AGE_BUCKETS.map((b, i) => { const a = ages.find((x) => Number(x.bucket) === i); return { label: b.label, count: a?.count ?? 0, confirmedUnderMinor: n(a?.cu), confirmedOverMinor: n(a?.co) }; }),
    small: { count: n(r.small), minor: n(r.small_minor) },
    materialityMinor,
    byCustomer,
    snapshot,
    signoff: so ?? null,
    changed,
  };
}

/** Open confirmed findings at or above the materiality threshold: a sign-off then needs a note saying why. */
async function materialOpen(tx: Tx, projectId: string, p: PeriodKey, materialityMinor: number): Promise<number> {
  const [m] = await tx.query<{ k: number }>(
    `select count(*)::int as k from discrepancies where project_id = $1 and period_start = $2 and period_end = $3 and ${ACTIVE_STATUS_SQL} and still_detected
       and confidence = 'confirmed' and impact_minor is not null and abs(impact_minor) >= $4 and impact_minor <> 0`,
    [projectId, p.start, p.end, materialityMinor],
  );
  return m!.k;
}

/**
 * Signs off a period: records who, when, the note and the numbers as they are now. A note is required while
 * confirmed findings at or above the materiality threshold are still open, so the sign-off says why. When the
 * organization requires a second approval, this prepares the sign-off; a different member then approves it.
 */
export async function signOffPeriod(tx: Tx, orgId: string, projectId: string, userId: string, p: PeriodKey, note: string, now: Date, materialityMinor: number, requireSecond = false): Promise<void> {
  const text = note.trim();
  if (text.length > 2000) throw new HubError('The note is at most 2000 characters');
  const s = await closeSummary(tx, projectId, p, now, materialityMinor);
  if (!s) throw new HubError('No run for this period', 404);
  const k = await materialOpen(tx, projectId, p, materialityMinor);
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
export async function approvePeriod(tx: Tx, orgId: string, projectId: string, userId: string, p: PeriodKey, signoffId: string, note: string, now: Date, materialityMinor: number): Promise<void> {
  const text = note.trim();
  if (text.length > 2000) throw new HubError('The note is at most 2000 characters');
  const s = await closeSummary(tx, projectId, p, now, materialityMinor);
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

/** CSV for the close file: one row per customer, then a total row. Amounts in major units. */
export function closeCsv(s: CloseSummary): string {
  const esc = csvCell; // formulas neutralized (core)
  const m = (minor: number | null) => (minor === null ? '' : formatMinor(minor, s.digits));
  const head = ['period_start', 'period_end', 'currency', 'customer', 'customer_name', 'expected', 'invoiced', 'invoiced_minus_expected', 'open_findings', 'confirmed_not_billed_open', 'confirmed_over_billed_open', 'potential_not_billed_open', 'potential_over_billed_open'];
  const ps = new Date(s.period.start).toISOString().slice(0, 10);
  const pe = new Date(s.period.end).toISOString().slice(0, 10);
  const row = (c: CloseCustomer) => [ps, pe, s.currency.toUpperCase(), c.customer, c.name ?? '', m(c.expectedMinor), m(c.invoicedMinor),
    c.invoicedMinor === null ? '' : m(c.invoicedMinor - c.expectedMinor), c.open, m(c.confirmedUnderMinor), m(c.confirmedOverMinor), m(c.potentialUnderMinor), m(c.potentialOverMinor)];
  const total = [ps, pe, s.currency.toUpperCase(), 'TOTAL', '', m(s.expectedMinor), m(s.invoicedMinor), s.invoicedMinor === null ? '' : m(s.invoicedMinor - s.expectedMinor),
    s.open.count, m(s.open.confirmedUnderMinor), m(s.open.confirmedOverMinor), m(s.open.potentialUnderMinor), m(s.open.potentialOverMinor)];
  return [head, ...s.byCustomer.map(row), total].map((r) => r.map(esc).join(',')).join('\n') + '\n';
}
