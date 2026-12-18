/**
 * Unusual usage, from the ledger totals each run carries. Only periods that have ended are judged (a period in
 * progress always looks low), against a baseline: each customer's median over up to six earlier ended periods (the
 * latest run of each), so one odd month does not set off the next. Customers too small to matter (both under 1% of
 * the baseline total) are skipped. The thresholds are the project's (default: below half, or above three times).
 */
import { Decimal } from '@kirbege/core';
import type { Tx } from './db.js';
import { audit, HubError } from './orgs.js';
import { BILLING_PERIOD_RUN } from './totals.js';

export interface Thresholds { dropBelow: number; spikeAbove: number }

export interface Anomaly { customer: string; kind: 'stopped' | 'dropped' | 'spiked' | 'submitted_stopped' | 'submitted_dropped'; previous: string; current: string; changePct: number | null }

export const DROP_BELOW = 0.5;
export const SPIKE_ABOVE = 3;
export const NOISE_SHARE = 0.01;
export const BASELINE_PERIODS = 6;
const DEFAULTS: Thresholds = { dropBelow: DROP_BELOW, spikeAbove: SPIKE_ABOVE };

type CustomerTotals = { customer: string; ledgerUsage: string; billedUsage?: string | null; billedSource?: string | null; dimension?: { value: string } }[];

function totals(rows: CustomerTotals, field: 'ledgerUsage' | 'billedUsage' = 'ledgerUsage'): Map<string, Decimal> {
  const m = new Map<string, Decimal>();
  for (const r of rows) {
    const key = r.dimension ? `${r.customer} (${r.dimension.value})` : r.customer;
    m.set(key, (m.get(key) ?? new Decimal(0)).plus(r[field] || '0'));
  }
  return m;
}

/** Whether a run says what the provider itself counted (not Kirbege's model of it) for every customer. */
const hasProviderCounts = (rows: CustomerTotals) => rows.length > 0 && rows.every((r) => r.billedUsage !== null && r.billedUsage !== undefined && r.billedSource === 'provider');

/**
 * Usage that reached the provider fell by more than half (or stopped) from the previous period, while the app's
 * own records did not: the integration broke. When the records fell too, compareUsage already reports it. Only
 * runs with the provider's own counts for every customer are judged (never Kirbege's model of the provider).
 */
export function compareSubmitted(previous: CustomerTotals, current: CustomerTotals, t: Thresholds = DEFAULTS): Anomaly[] {
  if (!hasProviderCounts(previous) || !hasProviderCounts(current)) return [];
  const prev = totals(previous, 'billedUsage');
  const cur = totals(current, 'billedUsage');
  const prevLedger = totals(previous);
  const curLedger = totals(current);
  const prevTotal = [...prev.values()].reduce((s, v) => s.plus(v), new Decimal(0));
  const floor = prevTotal.times(NOISE_SHARE);
  const out: Anomaly[] = [];
  for (const customer of [...prev.keys()].sort()) {
    const p = prev.get(customer)!;
    const c = cur.get(customer) ?? new Decimal(0);
    if (p.lessThan(floor) || !p.greaterThan(0)) continue;
    if (!c.lessThan(p.times(t.dropBelow))) continue;
    // The app's own records held: they did not fall below half of the previous period.
    const lp = prevLedger.get(customer) ?? new Decimal(0);
    const lc = curLedger.get(customer) ?? new Decimal(0);
    if (lp.greaterThan(0) && lc.lessThan(lp.times(t.dropBelow))) continue;
    out.push({ customer, kind: c.isZero() ? 'submitted_stopped' : 'submitted_dropped', previous: p.toString(), current: c.toString(), changePct: c.minus(p).div(p).times(100).round().toNumber() });
  }
  return out;
}

export function compareUsage(previous: CustomerTotals, current: CustomerTotals, t: Thresholds = DEFAULTS): Anomaly[] {
  const prev = totals(previous);
  const cur = totals(current);
  const prevTotal = [...prev.values()].reduce((s, v) => s.plus(v), new Decimal(0));
  const floor = prevTotal.times(NOISE_SHARE);
  const out: Anomaly[] = [];
  for (const customer of [...new Set([...prev.keys(), ...cur.keys()])].sort()) {
    const p = prev.get(customer) ?? new Decimal(0);
    const c = cur.get(customer) ?? new Decimal(0);
    if (p.lessThan(floor) && c.lessThan(floor)) continue;
    const pct = p.isZero() ? null : c.minus(p).div(p).times(100).round().toNumber();
    if (p.greaterThan(0) && c.isZero()) out.push({ customer, kind: 'stopped', previous: p.toString(), current: '0', changePct: -100 });
    else if (p.greaterThan(0) && c.lessThan(p.times(t.dropBelow))) out.push({ customer, kind: 'dropped', previous: p.toString(), current: c.toString(), changePct: pct });
    else if (p.greaterThan(0) && c.greaterThan(p.times(t.spikeAbove))) out.push({ customer, kind: 'spiked', previous: p.toString(), current: c.toString(), changePct: pct });
  }
  return out;
}

const median = (xs: Decimal[]): Decimal => {
  const v = [...xs].sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : v[mid - 1]!.plus(v[mid]!).div(2);
};

/**
 * The baseline of several earlier runs as one set of totals: each customer's median (a customer missing from a run
 * counts 0 there). Provider counts are kept only when every run has them, so compareSubmitted judges them or nothing.
 */
export function baselineOf(runs: CustomerTotals[]): CustomerTotals {
  const ledger = runs.map((r) => totals(r));
  const provider = runs.every(hasProviderCounts) ? runs.map((r) => totals(r, 'billedUsage')) : null;
  const keys = [...new Set(ledger.flatMap((m) => [...m.keys()]))].sort();
  return keys.map((customer) => ({
    customer,
    ledgerUsage: median(ledger.map((m) => m.get(customer) ?? new Decimal(0))).toString(),
    ...(provider ? { billedUsage: median(provider.map((m) => m.get(customer) ?? new Decimal(0))).toString(), billedSource: 'provider' } : {}),
  }));
}

/** Judges a run against its baseline and stores what is new. Returns the anomalies not seen before. */
export async function detectAnomalies(tx: Tx, orgId: string, projectId: string, run: { id: string; periodStart: string; periodEnd: string; currency: string; customers: CustomerTotals }, now: Date): Promise<Anomaly[]> {
  if (new Date(run.periodEnd) > now) return [];
  // The latest run of each of up to six earlier ended periods, in the same currency: a run in another holds other
  // customers. A Stripe scan is of no period and holds no usage: six of them between two months were a baseline of zero.
  const earlier = await tx.query<{ customers: CustomerTotals }>(
    `select customers from (select distinct on (period_end) period_end, customers from runs
       where project_id = $1 and period_end <= $2 and id <> $3 and lower(currency) = lower($5) and ${BILLING_PERIOD_RUN} order by period_end desc, generated_at desc) r
     order by period_end desc limit $4`,
    [projectId, run.periodStart, run.id, BASELINE_PERIODS, run.currency],
  );
  if (earlier.length === 0) return [];
  const [p] = await tx.query<{ d: string; s: string }>('select anomaly_drop_below as d, anomaly_spike_above as s from projects where id = $1', [projectId]);
  const t: Thresholds = p ? { dropBelow: Number(p.d), spikeAbove: Number(p.s) } : DEFAULTS;
  const baseline = baselineOf(earlier.map((r) => r.customers));
  const found = [...compareUsage(baseline, run.customers, t), ...compareSubmitted(baseline, run.customers, t)];
  const fresh: Anomaly[] = [];
  for (const a of found) {
    const rows = await tx.query(
      `insert into usage_anomalies (org_id, project_id, period_start, period_end, customer, kind, previous, current, change_pct, first_run_id, baseline_periods)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict do nothing returning customer`,
      [orgId, projectId, run.periodStart, run.periodEnd, a.customer, a.kind, a.previous, a.current, a.changePct, run.id, earlier.length],
    );
    if (rows.length) fresh.push(a);
  }
  return fresh;
}

/**
 * A person's review of one flag: a real problem (usage not recorded or not sent, recorded twice) or an expected change
 * (the customer really used more or less). Recorded once, with who, when and why, in the audit log too.
 */
export async function reviewAnomaly(tx: Tx, orgId: string, projectId: string, userId: string,
  key: { customer: string; kind: string; periodStart: string; periodEnd: string }, review: 'problem' | 'expected', note: string, now: Date): Promise<void> {
  const rows = await tx.query<{ review: string | null }>(
    'select review from usage_anomalies where project_id = $1 and customer = $2 and kind = $3 and period_start = $4 and period_end = $5',
    [projectId, key.customer, key.kind, key.periodStart, key.periodEnd],
  );
  if (!rows[0]) throw new HubError('No such unusual usage', 404);
  if (rows[0].review) throw new HubError('Already reviewed');
  const text = note.trim().slice(0, 1000);
  await tx.query(
    `update usage_anomalies set review = $6, review_note = $7, reviewed_by = $8, reviewed_at = $9
     where project_id = $1 and customer = $2 and kind = $3 and period_start = $4 and period_end = $5`,
    [projectId, key.customer, key.kind, key.periodStart, key.periodEnd, review, text || null, userId, now],
  );
  await audit(tx, orgId, { type: 'user', id: userId }, 'anomaly.reviewed', projectId, { customer: key.customer, kind: key.kind, periodStart: key.periodStart, periodEnd: key.periodEnd, review, ...(text ? { note: text } : {}) });
}
