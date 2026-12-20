/**
 * The drill (`kirbege drill`): one application, run through a fixed set of failures placed around the end of a
 * billing period, each scored against a run with no failure.
 *
 * The rule needs no ledger: for the same usage, every scenario must bill each customer the same units in the same
 * period as the baseline. Units missing from both periods were lost, extra units were billed twice, and units that
 * left the period for the next one moved. What each scenario bills is the provider's rules as Kirbege models
 * them, applied to what the application sent: a drill result is a test result, never a measured loss.
 */
import { Decimal } from './decimal.js';
import { METER_PROFILES, METER_PROFILE_NAMES, ledgerTime, parseTimestamp, processEvents, type MeterConfig, type MeterProfile, type UsageEvent } from './meter.js';
import { mdText } from './markdown.js';
import { parseRecording, type RecordingOptions } from './recorded.js';
import type { LedgerRow } from './reconcile.js';

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

export interface DrillWindow { from: string; to: string }

export interface DrillScenario {
  name: string;
  /** What is done to the application, in a sentence. */
  title: string;
  /** What the application must do for the scenario to match the baseline. */
  passes: string;
  /** Faults for the recorder: a preset by request number, or windows by its clock. */
  faults: { preset?: string; outages?: (DrillWindow & { status?: number })[]; unanswered?: DrillWindow[] };
  /** The application's own job must not run in this window (KIRBEGE_DRILL_DOWN_FROM / _TO). */
  down?: DrillWindow;
}

export interface DrillPlanOptions {
  periodStart: string;
  periodEnd: string;
  /** How often the application's job runs, in seconds. Default one hour. Windows are sized to hold at least one run. */
  everySeconds?: number;
}

/** The scenarios, in the order they are run. The first is the baseline. */
export function drillScenarios(opts: DrillPlanOptions): DrillScenario[] {
  const start = parseTimestamp(opts.periodStart);
  const end = parseTimestamp(opts.periodEnd);
  if (start === null || end === null) throw new Error('The drill needs a billing period: --period-start and --period-end as ISO-8601 times with a timezone');
  if (end <= start) throw new Error(`The period's end (${opts.periodEnd}) must be after its start (${opts.periodStart})`);
  const every = (opts.everySeconds ?? 3600) * 1000;
  if (!(every > 0)) throw new Error('--every must be a positive number of seconds');
  const w = (from: number, to: number): DrillWindow => ({ from: iso(from), to: iso(to) });
  // A day before the period ends, or halfway through a period shorter than two days.
  const mid = end - start > 48 * HOUR + 2 * every ? end - 24 * HOUR : start + Math.floor((end - start) / 2);
  const long = Math.max(3 * HOUR, 2 * every);
  return [
    { name: 'baseline', title: 'Nothing fails', passes: 'This run is what every other one is compared with.', faults: {} },
    {
      name: 'request-faults', title: 'Single requests fail: a lost answer, a 503, a timeout, two rate limits and a two-hour delay (requests 2 to 8)',
      passes: 'Each failed request is sent again under the same identifier, and a request whose answer was lost is not counted twice.',
      faults: { preset: 'flaky-network' },
    },
    {
      name: 'outage-across-period-end', title: `The provider is down from ${iso(end - every)} to ${iso(end + every)}, across the end of the period`,
      passes: 'Usage from before the period ended is still sent, dated when it happened, before the invoice closes.',
      faults: { outages: [w(end - every, end + every)] },
    },
    {
      name: 'long-outage-across-period-end', title: `The provider is down from ${iso(end - long)} to ${iso(end + long)}`,
      passes: 'Nothing is dropped when the outage outlasts the retries; usage that arrives after the invoice closed is known about.',
      faults: { outages: [w(end - long, end + long)] },
    },
    {
      name: 'unanswered-run', title: `The provider accepts every request from ${iso(mid)} to ${iso(mid + every)} and no answer arrives`,
      passes: 'The next run sends the same events under the same identifiers, so the provider drops them as repeats: nothing twice, nothing lost.',
      faults: { unanswered: [w(mid, mid + every)] },
    },
    {
      name: 'unanswered-at-period-end', title: `The same for the last run of the period, from ${iso(end - every)} to ${iso(end)}`,
      passes: 'As above, and the usage stays in the period it happened in.',
      faults: { unanswered: [w(end - every, end)] },
    },
    {
      name: 'rate-limited-at-period-end', title: `Every request from ${iso(end - every)} to ${iso(end)} is answered 429`,
      passes: 'Rate-limited requests are retried later, not dropped, and are dated when the usage happened.',
      faults: { outages: [{ ...w(end - every, end), status: 429 }] },
    },
    {
      name: 'job-down-across-period-end', title: `The application's own job does not run from ${iso(end - Math.max(5 * HOUR, 2 * every))} to ${iso(end + Math.max(6 * HOUR, 2 * every))}`,
      passes: 'When the job starts again it sends what it missed, dated when it happened; what arrives after the invoice closed is known about.',
      faults: {},
      down: w(end - Math.max(5 * HOUR, 2 * every), end + Math.max(6 * HOUR, 2 * every)),
    },
  ];
}

/** Units billed to one customer on one meter: in the period, in the period after it, and counted on no invoice. */
export interface DrillUnits { customer: string; eventName: string; period: string; next: string; late: string }

export interface DrillTotalsOptions {
  periodStart: string;
  periodEnd: string;
  /** The meter's settings (from the config); the recording's provider profile otherwise. */
  meter?: Omit<MeterConfig, 'eventName'>;
  recording?: RecordingOptions;
}

/** What the provider would bill from one scenario's recording, by Kirbege's model of its rules. */
export function drillTotals(text: string, source: string, opts: DrillTotalsOptions): DrillUnits[] {
  const recorded = parseRecording(text, source, opts.recording ?? {});
  const start = parseTimestamp(opts.periodStart)!;
  const end = parseTimestamp(opts.periodEnd)!;
  const provider = recorded.find((e) => e.provider)?.provider;
  const base = opts.meter ?? METER_PROFILES[(METER_PROFILE_NAMES as readonly string[]).includes(provider ?? '') ? (provider as MeterProfile) : 'stripe'];
  const events: UsageEvent[] = recorded.map((e) => ({
    id: e.id, eventName: e.eventName, customerId: e.customer, quantity: e.quantity, timestamp: e.timestamp,
    ...(e.receivedAt !== undefined ? { receivedAt: e.receivedAt } : {}),
    ...(e.idempotencyKey !== undefined ? { idempotencyKey: e.idempotencyKey } : {}),
    ...(e.batch !== undefined ? { batch: e.batch } : {}),
    ...(e.cancels !== undefined ? { cancels: e.cancels } : {}),
  }));
  const out = new Map<string, { customer: string; eventName: string; period: Decimal; next: Decimal; late: Decimal }>();
  const row = (customer: string, eventName: string) => {
    const k = `${customer}\u0000${eventName}`;
    const r = out.get(k) ?? { customer, eventName, period: new Decimal(0), next: new Decimal(0), late: new Decimal(0) };
    out.set(k, r);
    return r;
  };
  const quantity = (q: string | number) => { try { return new Decimal(q); } catch { return new Decimal(0); } };
  for (const eventName of [...new Set(recorded.filter((e) => e.cancels === undefined).map((e) => e.eventName))].sort()) {
    const meter: MeterConfig = { ...base, eventName };
    const inPeriod = processEvents(meter, events, { start: iso(start), end: iso(end) });
    for (const [customer, units] of Object.entries(inPeriod.usageByCustomer)) row(customer, eventName).period = new Decimal(units);
    inPeriod.outcomes.forEach((o, i) => {
      if (o.status !== 'late' || events[i]!.eventName !== eventName) return;
      // Arrived after the invoice closed. A provider that bills late usage on the next invoice bills it there.
      const r = row(o.customerId, eventName);
      if (meter.lateEvents === 'billed_next_period') r.next = r.next.plus(quantity(events[i]!.quantity));
      else r.late = r.late.plus(quantity(events[i]!.quantity));
    });
    const after = processEvents(meter, events, { start: iso(end), end: iso(end + (end - start)) });
    for (const [customer, units] of Object.entries(after.usageByCustomer)) { const r = row(customer, eventName); r.next = r.next.plus(units); }
  }
  return [...out.values()].sort((a, b) => a.customer.localeCompare(b.customer) || a.eventName.localeCompare(b.eventName))
    .map((r) => ({ customer: r.customer, eventName: r.eventName, period: r.period.toString(), next: r.next.toString(), late: r.late.toString() }));
}

/** The same shape from the application's own record of usage (a ledger), by each row's time. Rows of other periods are left out. */
export function drillLedgerTotals(rows: LedgerRow[], opts: { periodStart: string; periodEnd: string; eventName: string }): DrillUnits[] {
  const start = parseTimestamp(opts.periodStart)!;
  const end = parseTimestamp(opts.periodEnd)!;
  const out = new Map<string, { period: Decimal; next: Decimal }>();
  for (const r of rows) {
    if (r.billable === false || r.timestamp === undefined) continue;
    const t = ledgerTime(r.timestamp);
    if (t === null || t < start || t >= end + (end - start)) continue;
    const c = out.get(r.customer) ?? { period: new Decimal(0), next: new Decimal(0) };
    let q: Decimal;
    try { q = new Decimal(r.quantity); } catch { continue; }
    if (t < end) c.period = c.period.plus(q); else c.next = c.next.plus(q);
    out.set(r.customer, c);
  }
  return [...out.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([customer, c]) => ({ customer, eventName: opts.eventName, period: c.period.toString(), next: c.next.toString(), late: '0' }));
}

export interface DrillDifference {
  customer: string;
  eventName: string;
  /** In neither period's bill, though the reference has them. */
  lost: string;
  /** Of `lost`: counted by the provider after the invoice closed, on no invoice. */
  lostLate: string;
  /** Billed beyond the reference. */
  extra: string;
  /** Billed in the next period instead of this one. */
  moved: string;
  /** Billed in this period instead of the next. */
  movedBack: string;
}

/** One run's units against the reference's (the baseline, or the ledger), customer by customer. Empty: the same. */
export function drillCompare(reference: DrillUnits[], run: DrillUnits[]): DrillDifference[] {
  const key = (u: DrillUnits) => `${u.customer}\u0000${u.eventName}`;
  const ref = new Map(reference.map((u) => [key(u), u]));
  const got = new Map(run.map((u) => [key(u), u]));
  const out: DrillDifference[] = [];
  const zero = new Decimal(0);
  const pos = (d: Decimal) => (d.greaterThan(0) ? d : zero);
  for (const k of [...new Set([...ref.keys(), ...got.keys()])].sort()) {
    const a = ref.get(k);
    const b = got.get(k);
    const [customer, eventName] = k.split('\u0000') as [string, string];
    const dPeriod = new Decimal(b?.period ?? 0).minus(a?.period ?? 0);
    const dNext = new Decimal(b?.next ?? 0).minus(a?.next ?? 0);
    const dLate = new Decimal(b?.late ?? 0).minus(a?.late ?? 0);
    const total = dPeriod.plus(dNext);
    const lost = pos(total.neg());
    const extra = pos(total);
    const moved = Decimal.min(pos(dPeriod.neg()), pos(dNext));
    const movedBack = Decimal.min(pos(dPeriod), pos(dNext.neg()));
    if (lost.isZero() && extra.isZero() && moved.isZero() && movedBack.isZero()) continue;
    out.push({ customer, eventName, lost: lost.toString(), lostLate: Decimal.min(lost, pos(dLate)).toString(), extra: extra.toString(), moved: moved.toString(), movedBack: movedBack.toString() });
  }
  return out;
}

export interface DrillRun {
  scenario: string;
  title: string;
  passes: string;
  /** not_run: the command failed, or the scenario needs something the command did not do. */
  status: 'baseline' | 'same' | 'differs' | 'not_run';
  note?: string;
  requests?: number;
  units?: DrillUnits[];
  differences?: DrillDifference[];
  /**
   * Problems `check` found in this run's recording, by name: what in the sending explains the difference.
   * `titleInTotal`: the title with no meter named ("units of 2 meters"), where the title splits the units by meter.
   */
  problems?: { check: string; title: string; titleInTotal?: string }[];
  recording?: string;
}

export interface DrillResult {
  periodStart: string;
  periodEnd: string;
  /** The provider the application sent to (stripe, metronome, …), as the baseline's recording names it. */
  provider?: string;
  runs: DrillRun[];
  /** The baseline against the application's own record of usage, when it wrote one. */
  ledger?: { source: string; differences: DrillDifference[] };
}

const sum = (ds: DrillDifference[], f: (d: DrillDifference) => string) => ds.reduce((t, d) => t.plus(f(d)), new Decimal(0));

/** "lost 1592 units; 742 moved to the next period", for a list of differences. */
export function describeDifferences(ds: DrillDifference[], reference = 'the reference'): string {
  const lost = sum(ds, (d) => d.lost);
  const late = sum(ds, (d) => d.lostLate);
  const extra = sum(ds, (d) => d.extra);
  const moved = sum(ds, (d) => d.moved);
  const back = sum(ds, (d) => d.movedBack);
  const u = (d: Decimal) => `${d.toString()} ${d.equals(1) ? 'unit' : 'units'}`;
  const parts: string[] = [];
  if (!lost.isZero()) parts.push(`${u(lost)} not billed${late.isZero() ? '' : late.equals(lost) ? ' (arrived after the invoice closed)' : ` (${late.toString()} of them arrived after the invoice closed)`}`);
  if (!extra.isZero()) parts.push(`${u(extra)} billed beyond ${reference}`);
  if (!moved.isZero()) parts.push(`${u(moved)} billed in the next period instead`);
  if (!back.isZero()) parts.push(`${u(back)} billed in this period instead of the next`);
  return parts.join('; ');
}

/** A run's differences grouped by customer, in the order they come. */
function byCustomer(ds: DrillDifference[]): [string, DrillDifference[]][] {
  const m = new Map<string, DrillDifference[]>();
  for (const d of ds) m.set(d.customer, [...(m.get(d.customer) ?? []), d]);
  return [...m];
}

export function formatDrill(r: DrillResult): string {
  const out: string[] = [];
  out.push(`Drill · billing period ${r.periodStart} to ${r.periodEnd}`);
  out.push('Each scenario is compared with the baseline: the same usage must be billed to the same customers in the same period.');
  out.push('What is billed is the provider\'s rules as Kirbege models them, applied to what the application sent. A test result, not a measured loss.');
  const customers = (ds: DrillDifference[]) => { const n = new Set(ds.map((d) => d.customer)).size; return `${n} ${n === 1 ? 'customer' : 'customers'}`; };
  for (const run of r.runs) {
    out.push('');
    const mark = run.status === 'differs' ? '✗' : run.status === 'not_run' ? '?' : '✓';
    out.push(`${mark} ${run.scenario}: ${run.title}`);
    if (run.status === 'baseline') {
      const units = (run.units ?? []).reduce((t, u) => t.plus(u.period).plus(u.next), new Decimal(0));
      const n = new Set((run.units ?? []).map((u) => u.customer)).size;
      out.push(`  ${run.requests ?? 0} requests; ${units.toString()} units billed across the period and the next, for ${n} ${n === 1 ? 'customer' : 'customers'}.`);
      if (r.ledger) {
        out.push(r.ledger.differences.length
          ? `  ✗ Against your own record of usage (${r.ledger.source}): ${describeDifferences(r.ledger.differences)}, for ${customers(r.ledger.differences)}. With nothing failing, this is how the application sends at the end of a period.`
          : `  ✓ Matches your own record of usage (${r.ledger.source}) in both periods.`);
      }
    } else if (run.status === 'same') {
      out.push(`  Billed the same as the baseline (${run.requests ?? 0} requests).`);
    } else if (run.status === 'differs') {
      out.push(`  ${describeDifferences(run.differences ?? [])}, for ${customers(run.differences ?? [])}.`);
      // Several customers: whose units were lost and whose billed twice, which the total alone does not say.
      const each = byCustomer(run.differences ?? []);
      if (each.length > 1) out.push(`  ${each.slice(0, 5).map(([c, ds]) => `${c}: ${describeDifferences(ds)}`).join(' · ')}${each.length > 5 ? ` · ${each.length - 5} more in the JSON` : ''}`);
      out.push(`  To pass: ${run.passes}`);
    } else {
      out.push(`  Not run: ${run.note ?? 'no result'}`);
    }
    // A check line under a run that bills the same reads as a contradiction unless the two are put together, on the
    // line itself: a reader who stops at it must not take a ✓ run for a loss.
    const billedAnyway = run.status === 'same';
    for (const p of run.problems ?? []) out.push(`  · ${billedAnyway ? 'check, billed anyway' : 'check'}: ${p.title}`);
    if (billedAnyway && run.problems?.length) out.push('    The totals still match the baseline, so that usage was billed through other requests (another identifier, or a later total). Not a difference: `kirbege check` on the run\'s recording shows the requests.');
    if (run.status !== 'not_run' && run.note) out.push(`  Note: ${run.note}`);
  }
  const differs = r.runs.filter((x) => x.status === 'differs').length;
  const notRun = r.runs.filter((x) => x.status === 'not_run').length;
  const compared = r.runs.length - 1;
  out.push('');
  if (r.ledger?.differences.length) out.push('The baseline does not match your own record of usage.');
  if (compared > 0) out.push(differs === 0 && notRun === 0 ? `All ${compared} scenarios billed the same as the baseline.`
    : `${differs} of ${compared} scenarios ${differs === 1 ? 'differs' : 'differ'} from the baseline${notRun ? `, ${notRun} not run` : ''}. Each run's recording is beside the result: \`kirbege check <scenario>.jsonl\` says what in the sending explains it.`);
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// The scorecard: what a drill found, with no customer identifier, event or file path. It is what `drill --upload`
// sends to a hub, so that a team can show its usage reporting was tested, release by release.

/** The differences of one run, added up over its customers. */
export interface DrillDifferenceTotals { lost: string; lostLate: string; extra: string; moved: string; movedBack: string; customers: number }

export interface DrillScorecardRun {
  scenario: string;
  title: string;
  status: DrillRun['status'];
  requests: number;
  /** The baseline: units billed across the period and the next, and for how many customers. */
  units?: string;
  customers?: number;
  differences?: DrillDifferenceTotals;
  problems?: { check: string; title: string }[];
  note?: string;
}

export interface DrillScorecard {
  schema: 1;
  /** When the drill finished. Two drills with the same result are still two drills. */
  generatedAt: string;
  periodStart: string;
  periodEnd: string;
  provider?: string;
  /** The commit and branch or tag that was drilled, when the CI says. */
  commit?: string;
  ref?: string;
  runs: DrillScorecardRun[];
  /** The baseline against the application's own record of usage. */
  ledger?: DrillDifferenceTotals;
}

const totalsOf = (ds: DrillDifference[]): DrillDifferenceTotals => ({
  lost: sum(ds, (d) => d.lost).toString(), lostLate: sum(ds, (d) => d.lostLate).toString(), extra: sum(ds, (d) => d.extra).toString(),
  moved: sum(ds, (d) => d.moved).toString(), movedBack: sum(ds, (d) => d.movedBack).toString(), customers: new Set(ds.map((d) => d.customer)).size,
});
/** A note without the paths of the machine it was written on: file names only. */
const withoutPaths = (text: string) => text.replace(/(?:[A-Za-z]:)?(?:[\\/][^\s\\/:'"]+)+[\\/]([^\s\\/:'"]+)/g, '$1').slice(0, 500);

/** The longest title a scorecard holds. */
const SCORECARD_TITLE = 300;

export function drillScorecard(r: DrillResult, source: { generatedAt: string; commit?: string; ref?: string }): DrillScorecard {
  return {
    schema: 1, generatedAt: source.generatedAt, periodStart: r.periodStart, periodEnd: r.periodEnd,
    ...(r.provider ? { provider: r.provider } : {}),
    ...(source.commit ? { commit: source.commit } : {}), ...(source.ref ? { ref: source.ref } : {}),
    runs: r.runs.map((run) => ({
      scenario: run.scenario, title: run.title, status: run.status, requests: run.requests ?? 0,
      ...(run.status === 'baseline' ? {
        units: (run.units ?? []).reduce((t, u) => t.plus(u.period).plus(u.next), new Decimal(0)).toString(),
        customers: new Set((run.units ?? []).map((u) => u.customer)).size,
      } : {}),
      ...(run.status === 'differs' ? { differences: totalsOf(run.differences ?? []) } : {}),
      // A scorecard keeps verdicts and totals: the title with no meter's name in it, and never longer
      // than what is accepted when it is sent (parseDrillScorecard).
      ...(run.problems?.length ? { problems: run.problems.map((p) => ({ check: p.check, title: (p.titleInTotal ?? p.title).slice(0, SCORECARD_TITLE) })) } : {}),
      // A note can quote an error of the command: only for a run that could not be scored, and without paths.
      ...(run.status === 'not_run' && run.note ? { note: withoutPaths(run.note) } : {}),
    })),
    ...(r.ledger ? { ledger: totalsOf(r.ledger.differences) } : {}),
  };
}

const STATUSES: readonly DrillRun['status'][] = ['baseline', 'same', 'differs', 'not_run'];
const NUMBER = /^\d{1,30}(\.\d{1,18})?$/;

/**
 * Reads a scorecard someone sent, keeping only the fields above: anything else in the body is dropped, so a
 * scorecard can never carry a customer identifier or an event into where it is stored. Throws on a wrong shape.
 */
export function parseDrillScorecard(body: unknown): DrillScorecard {
  const fail = (what: string): never => { throw new Error(`Not a drill scorecard: ${what}`); };
  const obj = (v: unknown, what: string) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : fail(what));
  const text = (v: unknown, max: number, what: string) => (typeof v === 'string' && v.length >= 1 && v.length <= max ? v : fail(what));
  const time = (v: unknown, what: string) => { const t = text(v, 40, what); return parseTimestamp(t) === null ? fail(what) : t; };
  const count = (v: unknown, what: string) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1_000_000_000 ? v : fail(what));
  const amount = (v: unknown, what: string) => (typeof v === 'string' && NUMBER.test(v) ? v : fail(what));
  const totals = (v: unknown, what: string): DrillDifferenceTotals => {
    const d = obj(v, what);
    return { lost: amount(d.lost, `${what}.lost`), lostLate: amount(d.lostLate, `${what}.lostLate`), extra: amount(d.extra, `${what}.extra`), moved: amount(d.moved, `${what}.moved`), movedBack: amount(d.movedBack, `${what}.movedBack`), customers: count(d.customers, `${what}.customers`) };
  };
  const b = obj(body, 'send a JSON object');
  if (b.schema !== 1) fail('schema must be 1');
  const generatedAt = time(b.generatedAt, 'generatedAt is an ISO-8601 time');
  const periodStart = time(b.periodStart, 'periodStart is an ISO-8601 time');
  const periodEnd = time(b.periodEnd, 'periodEnd is an ISO-8601 time');
  if (parseTimestamp(periodEnd)! <= parseTimestamp(periodStart)!) fail('periodEnd must be after periodStart');
  if (!Array.isArray(b.runs) || b.runs.length < 1 || b.runs.length > 32) fail('runs: 1 to 32 scenarios');
  const seen = new Set<string>();
  const runs = (b.runs as unknown[]).map((raw, i): DrillScorecardRun => {
    const r = obj(raw, `runs[${i}]`);
    const scenario = text(r.scenario, 64, `runs[${i}].scenario`);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(scenario)) fail(`runs[${i}].scenario: lowercase letters, digits and hyphens`);
    if (seen.has(scenario)) fail(`runs[${i}].scenario: ${scenario} is there twice`);
    seen.add(scenario);
    const status = STATUSES.includes(r.status as DrillRun['status']) ? r.status as DrillRun['status'] : fail(`runs[${i}].status`);
    if ((status === 'baseline') !== (i === 0)) fail('the first run, and only the first, is the baseline');
    const problems = r.problems === undefined ? [] : Array.isArray(r.problems) && r.problems.length <= 20 ? r.problems as unknown[] : fail(`runs[${i}].problems: at most 20`);
    return {
      scenario, title: text(r.title, 300, `runs[${i}].title`), status, requests: count(r.requests, `runs[${i}].requests`),
      ...(status === 'baseline' ? { units: amount(r.units, `runs[${i}].units`), customers: count(r.customers, `runs[${i}].customers`) } : {}),
      ...(status === 'differs' ? { differences: totals(r.differences, `runs[${i}].differences`) } : {}),
      ...(problems.length ? { problems: problems.map((raw2, j) => {
        const q = obj(raw2, `runs[${i}].problems[${j}]`);
        const check = text(q.check, 40, `runs[${i}].problems[${j}].check`);
        if (!/^[a-z_]+$/.test(check)) fail(`runs[${i}].problems[${j}].check`);
        return { check, title: text(q.title, SCORECARD_TITLE, `runs[${i}].problems[${j}].title`) };
      }) } : {}),
      ...(status === 'not_run' && r.note !== undefined ? { note: text(r.note, 500, `runs[${i}].note`) } : {}),
    };
  });
  const provider = b.provider === undefined ? undefined : text(b.provider, 40, 'provider');
  if (provider !== undefined && !/^[a-z0-9_-]+$/.test(provider)) fail('provider');
  const commit = b.commit === undefined ? undefined : text(b.commit, 64, 'commit');
  if (commit !== undefined && !/^[0-9a-f]{7,64}$/.test(commit)) fail('commit: a hexadecimal commit id');
  const ref = b.ref === undefined ? undefined : text(b.ref, 200, 'ref');
  return {
    schema: 1, generatedAt, periodStart, periodEnd, ...(provider ? { provider } : {}), ...(commit ? { commit } : {}), ...(ref ? { ref } : {}), runs,
    ...(b.ledger !== undefined ? { ledger: totals(b.ledger, 'ledger') } : {}),
  };
}

/** A scorecard's totals in words: "60 units not billed; 5 units billed in the next period instead". Empty when nothing differs. */
export function describeDifferenceTotals(t: DrillDifferenceTotals): string {
  return describeDifferences([{ customer: '', eventName: '', lost: t.lost, lostLate: t.lostLate, extra: t.extra, moved: t.moved, movedBack: t.movedBack }], 'the baseline');
}

/** One line for a scorecard: "3 of 7 scenarios differ from the baseline, 1 not run". */
export function drillVerdict(c: Pick<DrillScorecard, 'runs' | 'ledger'>): { compared: number; differs: number; notRun: number; ledgerDiffers: boolean; text: string } {
  const compared = Math.max(0, c.runs.length - 1);
  const differs = c.runs.filter((r) => r.status === 'differs').length;
  const notRun = c.runs.filter((r) => r.status === 'not_run').length;
  const d = c.ledger;
  const ledgerDiffers = Boolean(d && [d.lost, d.extra, d.moved, d.movedBack].some((v) => !new Decimal(v).isZero()));
  const text = compared === 0 ? (notRun ? 'The baseline did not run' : 'Baseline only')
    : differs === 0 && notRun === 0 ? `All ${compared} scenarios billed the same as the baseline`
    : `${differs} of ${compared} ${differs === 1 ? 'scenario differs' : 'scenarios differ'} from the baseline${notRun ? `, ${notRun} not run` : ''}`;
  return { compared, differs, notRun, ledgerDiffers, text };
}

// ---------------------------------------------------------------------------------------------------------------
// Two drills compared: the reporting you run today and the reporting written for the provider you are moving to,
// put through the same failures. It answers, before either sends a real event, whether the new one bills the same.

export type DrillParityVerdict = 'match' | 'regression' | 'improvement' | 'differs' | 'not_compared';

export interface DrillParityRow {
  scenario: string;
  title: string;
  verdict: DrillParityVerdict;
  /** Each side against its own baseline. */
  from?: DrillRun['status'];
  to?: DrillRun['status'];
  /** The new reporting against the old one, in your own customer IDs. Empty when they bill the same. */
  differences: DrillDifference[];
  note?: string;
}

export interface DrillParity {
  periodStart: string;
  periodEnd: string;
  fromLabel: string;
  toLabel: string;
  rows: DrillParityRow[];
  /** Customers one side billed that the map does not name (their provider IDs). */
  unmapped: { from: string[]; to: string[] };
}

export interface DrillParityOptions {
  fromLabel?: string;
  toLabel?: string;
  /** Provider customer ID to your own, for each side (`customers --from <old> --to <new>` writes them). Without one, IDs are compared as they are. */
  fromToApp?: Map<string, string>;
  toToApp?: Map<string, string>;
  /** Old event name to new, when the two sides name their meters differently and have more than one. */
  meters?: Map<string, string>;
}

export function compareDrills(from: DrillResult, to: DrillResult, opts: DrillParityOptions = {}): DrillParity {
  const same = (a: string, b: string) => parseTimestamp(a) === parseTimestamp(b);
  if (!same(from.periodStart, to.periodStart) || !same(from.periodEnd, to.periodEnd)) {
    throw new Error(`The two drills cover different billing periods (${from.periodStart} to ${from.periodEnd}, and ${to.periodStart} to ${to.periodEnd}). Run both with the same --period-start and --period-end.`);
  }
  const namesOf = (r: DrillResult) => [...new Set(r.runs.flatMap((x) => (x.units ?? []).map((u) => u.eventName)))].sort();
  const fromNames = namesOf(from);
  const toNames = namesOf(to);
  const meters = new Map<string, string>(opts.meters ?? []);
  if (meters.size === 0) {
    if (fromNames.length === 1 && toNames.length === 1) meters.set(fromNames[0]!, toNames[0]!);
    else for (const n of fromNames) if (toNames.includes(n)) meters.set(n, n);
  }
  const unpairedFrom = fromNames.filter((n) => !meters.has(n));
  const paired = new Set(meters.values());
  const unpairedTo = toNames.filter((n) => !paired.has(n));
  if (unpairedFrom.length || unpairedTo.length) {
    throw new Error(`The two drills name their meters differently (${fromNames.join(', ') || 'none'}, and ${toNames.join(', ') || 'none'}). Say which is which: --meter <old name>=<new name>, once for each.`);
  }
  const unmapped = { from: new Set<string>(), to: new Set<string>() };
  const mapped = (units: DrillUnits[] | undefined, toApp: Map<string, string> | undefined, side: 'from' | 'to'): DrillUnits[] => {
    const byKey = new Map<string, DrillUnits>();
    for (const u of units ?? []) {
      const customer = toApp?.get(u.customer) ?? u.customer;
      if (toApp && !toApp.has(u.customer)) unmapped[side].add(u.customer);
      const eventName = side === 'from' ? meters.get(u.eventName)! : u.eventName;
      const k = `${customer}\u0000${eventName}`;
      const prev = byKey.get(k);
      byKey.set(k, prev
        ? { ...prev, period: new Decimal(prev.period).plus(u.period).toString(), next: new Decimal(prev.next).plus(u.next).toString(), late: new Decimal(prev.late).plus(u.late).toString() }
        : { customer, eventName, period: u.period, next: u.next, late: u.late });
    }
    return [...byKey.values()];
  };
  const scored = (r: DrillRun | undefined) => Boolean(r && r.status !== 'not_run' && r.units);
  const toBy = new Map(to.runs.map((r) => [r.scenario, r]));
  const fromBy = new Map(from.runs.map((r) => [r.scenario, r]));
  const rows: DrillParityRow[] = [];
  for (const scenario of [...from.runs.map((r) => r.scenario), ...to.runs.map((r) => r.scenario).filter((n) => !fromBy.has(n))]) {
    const a = fromBy.get(scenario);
    const b = toBy.get(scenario);
    const base = { scenario, title: (a ?? b)!.title, ...(a ? { from: a.status } : {}), ...(b ? { to: b.status } : {}) };
    if (!scored(a) || !scored(b)) {
      const missing = [!a ? 'not in the old drill' : !scored(a) ? `not run in the old drill${a.note ? ` (${a.note})` : ''}` : '', !b ? 'not in the new drill' : !scored(b) ? `not run in the new drill${b.note ? ` (${b.note})` : ''}` : ''].filter(Boolean);
      rows.push({ ...base, verdict: 'not_compared', differences: [], note: missing.join('; ') });
      continue;
    }
    const differences = drillCompare(mapped(a!.units, opts.fromToApp, 'from'), mapped(b!.units, opts.toToApp, 'to'));
    const verdict: DrillParityVerdict = differences.length === 0 ? 'match'
      : scenario === 'baseline' ? 'differs'
      : a!.status === 'same' && b!.status === 'differs' ? 'regression'
      : a!.status === 'differs' && b!.status === 'same' ? 'improvement'
      : 'differs';
    rows.push({ ...base, verdict, differences });
  }
  return {
    periodStart: from.periodStart, periodEnd: from.periodEnd,
    fromLabel: opts.fromLabel ?? from.provider ?? 'the old reporting', toLabel: opts.toLabel ?? to.provider ?? 'the new reporting',
    rows, unmapped: { from: [...unmapped.from].sort(), to: [...unmapped.to].sort() },
  };
}

/** Whether the new reporting may replace the old one, by this comparison. Improvements pass. */
export function drillParityPasses(p: DrillParity): boolean {
  return p.rows.length > 0 && p.rows.every((r) => r.verdict === 'match' || r.verdict === 'improvement');
}

export function formatDrillParity(p: DrillParity): string {
  const out: string[] = [];
  const customers = (ds: DrillDifference[]) => { const n = new Set(ds.map((d) => d.customer)).size; return `${n} ${n === 1 ? 'customer' : 'customers'}`; };
  const own = (s: DrillRun['status'] | undefined) => (s === 'differs' ? 'differs from its own baseline' : s === 'same' ? 'same as its own baseline' : s === 'baseline' ? 'baseline' : 'not run');
  out.push(`Drill parity · ${p.fromLabel} → ${p.toLabel} · billing period ${p.periodStart} to ${p.periodEnd}`);
  out.push(`For the same usage and the same failure, ${p.toLabel} must bill each customer the same units in the same period as ${p.fromLabel}.`);
  out.push('What is billed is each provider\'s rules as Kirbege models them, applied to what each application sent. A test result, not a measured loss.');
  for (const r of p.rows) {
    out.push('');
    const mark = r.verdict === 'match' || r.verdict === 'improvement' ? '✓' : r.verdict === 'not_compared' ? '?' : '✗';
    out.push(`${mark} ${r.scenario}: ${r.title}`);
    if (r.verdict === 'not_compared') { out.push(`  Not compared: ${r.note ?? 'no result'}`); continue; }
    const against = `Against ${p.fromLabel}, ${p.toLabel} has ${describeDifferences(r.differences, `what ${p.fromLabel} billed`)}, for ${customers(r.differences)}.`;
    if (r.verdict === 'match') {
      out.push(r.scenario === 'baseline' ? '  With nothing failing, both bill the same.'
        : r.from === 'differs' ? '  Both bill the same, and both differ from their own baseline: the new reporting carries the old one\'s weakness over.'
        : '  Both bill the same.');
    } else if (r.scenario === 'baseline') {
      out.push(`  ${against} With nothing failing, the two do not bill the same: settle this before reading the scenarios below.`);
    } else if (r.verdict === 'regression') {
      out.push(`  ${against} ${p.fromLabel} billed this scenario the same as its baseline: this is new with the switch.`);
    } else if (r.verdict === 'improvement') {
      out.push(`  ${p.toLabel} bills this scenario the same as its baseline; ${p.fromLabel} did not. ${against}`);
    } else {
      out.push(`  ${against} (${p.fromLabel}: ${own(r.from)}; ${p.toLabel}: ${own(r.to)}.)`);
    }
  }
  out.push('');
  for (const [side, ids] of [[p.fromLabel, p.unmapped.from], [p.toLabel, p.unmapped.to]] as const) {
    if (ids.length) out.push(`${ids.length} ${ids.length === 1 ? 'customer' : 'customers'} billed by ${side} ${ids.length === 1 ? 'is' : 'are'} not in the map and compared by provider ID: ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ', …' : ''}`);
  }
  const n = (v: DrillParityVerdict) => p.rows.filter((r) => r.verdict === v).length;
  const bad = [n('regression') ? `${n('regression')} new with the switch` : '', n('differs') ? `${n('differs')} billed differently` : '', n('not_compared') ? `${n('not_compared')} not compared` : ''].filter(Boolean);
  out.push(bad.length === 0
    ? `All ${p.rows.length} scenarios bill the same on both${n('improvement') ? ` or better on ${p.toLabel} (${n('improvement')})` : ''}.`
    : `${p.rows.length - n('regression') - n('differs') - n('not_compared')} of ${p.rows.length} scenarios bill the same${n('improvement') ? ' or better' : ''}; ${bad.join(', ')}.`);
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// Markdown, for a pull request comment or a sign-off report.

/**
 * A drill's result can be read back from a file (the GitHub Action posts `drill.json` on a pull request under the
 * repository's name), so every text in it is written as text: no link, no @mention, no markup, whatever the file holds.
 */
const md = (t: unknown) => mdText(String(t ?? ''));
/** A scenario's own name, as code. One that is not such a name came from somewhere else, and is written as text. */
const scenarioName = (s: string) => (/^[a-z0-9][a-z0-9-]*$/.test(s) ? `\`${s}\`` : md(s));
const NOTICE = 'What is billed is the provider\'s rules as Kirbege models them, applied to what the application sent. A test result, not a measured loss.';

/** A drill's result as Markdown: one table row a scenario. Totals only, as the text form prints them. */
export function formatDrillMarkdown(r: DrillResult, opts: { title?: string; runUrl?: string } = {}): string {
  const n = (ds: DrillDifference[]) => { const c = new Set(ds.map((d) => d.customer)).size; return `${c} ${c === 1 ? 'customer' : 'customers'}`; };
  const differs = r.runs.filter((x) => x.status === 'differs').length;
  const notRun = r.runs.filter((x) => x.status === 'not_run').length;
  const compared = Math.max(0, r.runs.length - 1);
  const ledgerDiffers = (r.ledger?.differences.length ?? 0) > 0;
  const ok = differs === 0 && notRun === 0 && !ledgerDiffers && r.runs[0]?.status === 'baseline';
  const head = r.runs[0]?.status !== 'baseline' ? 'the baseline did not run'
    : compared === 0 ? 'baseline only'
    : differs === 0 && notRun === 0 ? `all ${compared} scenarios billed the same as the baseline`
    : `${differs} of ${compared} ${differs === 1 ? 'scenario differs' : 'scenarios differ'} from the baseline${notRun ? `, ${notRun} not run` : ''}`;
  const out: string[] = [];
  out.push(`### ${ok ? '✅' : '❌'} ${md(opts.title ?? 'Usage reporting drill')}: ${head}`);
  out.push('');
  out.push(`Billing period under test: ${md(r.periodStart)} to ${md(r.periodEnd)}. Each scenario must bill the same customers the same units in the same period as the run where nothing failed.`);
  if (r.ledger) out.push('', ledgerDiffers ? `**With nothing failing, the baseline does not match the application's own record of usage:** ${describeDifferences(r.ledger.differences)}, for ${n(r.ledger.differences)}.` : 'With nothing failing, the baseline matches the application\'s own record of usage.');
  out.push('', '| | Scenario | Result | What the send log shows |', '|---|---|---|---|');
  for (const run of r.runs) {
    const mark = run.status === 'differs' ? '❌' : run.status === 'not_run' ? '❔' : '✅';
    const result = run.status === 'baseline' ? `Baseline: ${md(run.requests ?? 0)} requests`
      : run.status === 'same' ? 'Same as the baseline'
      : run.status === 'differs' ? `**${describeDifferences(run.differences ?? [])}**, for ${n(run.differences ?? [])}. To pass: ${md(run.passes)}`
      : `Not run: ${md(run.note ?? 'no result')}`;
    out.push(`| ${mark} | ${md(run.title)}<br>${scenarioName(run.scenario)} | ${result} | ${(run.problems ?? []).map((p) => md(p.title)).join('<br>') || '—'} |`);
  }
  out.push('', `<sub>${NOTICE}${opts.runUrl ? ` [Workflow run](${opts.runUrl}).` : ''}</sub>`);
  return `${out.join('\n')}\n`;
}

/** Two drills compared, as a Markdown section for a migration sign-off report. */
export function formatDrillParityMarkdown(p: DrillParity): string {
  const n = (ds: DrillDifference[]) => { const c = new Set(ds.map((d) => d.customer)).size; return `${c} ${c === 1 ? 'customer' : 'customers'}`; };
  const pass = drillParityPasses(p);
  const count = (v: DrillParityVerdict) => p.rows.filter((r) => r.verdict === v).length;
  const [from, to] = [md(p.fromLabel), md(p.toLabel)];
  const label: Record<DrillParityVerdict, string> = { match: 'Same', improvement: `Better on ${to}`, regression: 'New with the switch', differs: 'Billed differently', not_compared: 'Not compared' };
  const out: string[] = [];
  out.push('## Reporting under failure', '');
  out.push(`**${pass ? 'PASS' : 'FAIL'}**: ${p.rows.length - count('regression') - count('differs') - count('not_compared')} of ${p.rows.length} scenarios bill the same${count('improvement') ? ' or better' : ''} on ${to}${count('regression') ? `; ${count('regression')} new with the switch` : ''}${count('differs') ? `; ${count('differs')} billed differently` : ''}${count('not_compared') ? `; ${count('not_compared')} not compared` : ''}.`);
  out.push('', `The usage reporting written for ${to} and the one in use for ${from} were each run through the same failures around the end of the billing period ${md(p.periodStart)} to ${md(p.periodEnd)}, against a stand-in for the provider (\`kirbege drill\`). For the same usage and the same failure, both must bill each customer the same units in the same period.`);
  out.push('', '| | Scenario | Result | Difference |', '|---|---|---|---|');
  for (const r of p.rows) {
    const mark = r.verdict === 'match' || r.verdict === 'improvement' ? '✅' : r.verdict === 'not_compared' ? '❔' : '❌';
    const diff = r.verdict === 'not_compared' ? r.note ?? ''
      : r.differences.length ? `${p.toLabel} has ${describeDifferences(r.differences, `what ${p.fromLabel} billed`)}, for ${n(r.differences)}`
      : r.from === 'differs' && r.scenario !== 'baseline' ? 'None; both differ from their own baseline' : 'None';
    out.push(`| ${mark} | ${md(r.title)}<br>${scenarioName(r.scenario)} | ${label[r.verdict]} | ${md(diff)} |`);
  }
  for (const [side, ids] of [[from, p.unmapped.from], [to, p.unmapped.to]] as const) {
    if (ids.length) out.push('', `${ids.length} ${ids.length === 1 ? 'customer' : 'customers'} billed by ${side} ${ids.length === 1 ? 'is' : 'are'} not in the map and compared by provider ID.`);
  }
  out.push('', `<sub>${NOTICE.replace('the provider\'s rules', 'each provider\'s rules').replace('what the application sent', 'what each application sent')} It does not replace the comparison of invoices above.</sub>`);
  return `${out.join('\n')}\n`;
}

/**
 * What got worse between two scorecards of the same project: a scenario that billed the same as its baseline and
 * now differs or did not run, and a baseline that matched the usage record and no longer does. One line each.
 */
export function drillRegressions(previous: Pick<DrillScorecard, 'runs' | 'ledger'>, current: Pick<DrillScorecard, 'runs' | 'ledger'>): string[] {
  const before = new Map(previous.runs.map((r) => [r.scenario, r]));
  const out: string[] = [];
  for (const r of current.runs) {
    const was = before.get(r.scenario);
    if (!was || (was.status !== 'same' && was.status !== 'baseline')) continue;
    if (r.status === 'differs') out.push(`${r.scenario}: billed the same as the baseline before; now ${r.differences ? `${describeDifferenceTotals(r.differences)}, for ${r.differences.customers} ${r.differences.customers === 1 ? 'customer' : 'customers'}` : 'it differs'}`);
    else if (r.status === 'not_run') out.push(`${r.scenario}: ran before; now not run${r.note ? ` (${r.note})` : ''}`);
  }
  if (previous.ledger && current.ledger && !drillVerdict(previous).ledgerDiffers && drillVerdict(current).ledgerDiffers) {
    out.push(`baseline: matched the usage record before; now ${describeDifferenceTotals(current.ledger)}, for ${current.ledger.customers} ${current.ledger.customers === 1 ? 'customer' : 'customers'}`);
  }
  return out;
}
