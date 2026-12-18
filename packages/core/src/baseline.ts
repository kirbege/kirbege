import { Decimal } from './decimal.js';
import type { RunResult } from './scenario.js';
import type { EventStatus } from './meter.js';
import { ConfigError } from './config.js';

/**
 * A baseline is a small, stable snapshot of computed billing results, meant to be committed to git.
 * Keys are sorted and volatile data (durations, event logs) is excluded so diffs stay readable.
 */
export interface BaselineCustomer {
  currency: string;
  usage: string;
  billableUnits: string;
  total: string;
}

export interface Baseline {
  format: 'kirbege-baseline';
  version: 1;
  /**
   * `events`: how many events ended in each state (counted, duplicate, rejected, ...), zeros left out. Totals can
   * stay the same while a retry starts arriving twice and being dropped; the counts show it. Absent in baselines
   * written before counts were kept: those scenarios' counts are not compared until the baseline is updated.
   */
  scenarios: Record<string, { plan: string; customers: Record<string, BaselineCustomer>; events?: Record<string, number> }>;
}

export type BaselineField = 'usage' | 'billableUnits' | 'total' | 'currency';
/** The `customer` of a change in event counts, which belong to the scenario and not to one customer. */
export const BASELINE_EVENTS = '(events)';

export interface BaselineChange {
  scenario: string;
  customer: string;
  /** A customer's field, or with customer `(events)` an event state (duplicate, rejected, ...). */
  field: BaselineField | EventStatus;
  previous: string;
  current: string;
  /** current − previous; absent for currency changes. */
  difference?: string;
  /** Percent change, 2 dp. null when previous is 0 (any change from zero is unbounded) or for currency. */
  percent: string | null;
  /** True when the change exceeds the tolerance and therefore fails the run. */
  regression: boolean;
}

export interface BaselineComparison {
  changes: BaselineChange[];
  /** Scenario or customer present now but not in the baseline (informational). */
  added: { scenario: string; customer?: string }[];
  /** Present in the baseline but not produced by this run (informational). */
  removed: { scenario: string; customer?: string }[];
  regressions: number;
  tolerancePercent: number;
}

function sortKeys<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]!]));
}

/** Build a baseline from a run. Errored scenarios produce no results and are omitted. */
export function createBaseline(run: RunResult, previous?: Baseline): Baseline {
  const scenarios: Baseline['scenarios'] = { ...(previous?.scenarios ?? {}) };
  for (const s of run.scenarios) {
    if (s.status === 'error') continue;
    const customers: Record<string, BaselineCustomer> = {};
    for (const c of s.customers) {
      customers[c.customerId] = {
        currency: c.invoice.currency,
        usage: c.usage,
        billableUnits: c.invoice.billableUnits,
        total: c.invoice.total,
      };
    }
    const events = sortKeys(Object.fromEntries(Object.entries(s.eventCounts).filter(([, n]) => n > 0)));
    scenarios[s.name] = { plan: s.plan, customers: sortKeys(customers), events };
  }
  return { format: 'kirbege-baseline', version: 1, scenarios: sortKeys(scenarios) };
}

export function serializeBaseline(b: Baseline): string {
  return `${JSON.stringify(b, null, 2)}\n`;
}

export function parseBaseline(raw: unknown, source = 'baseline'): Baseline {
  const b = raw as Partial<Baseline> | null;
  if (!b || typeof b !== 'object' || b.format !== 'kirbege-baseline' || b.version !== 1 || typeof b.scenarios !== 'object' || b.scenarios === null) {
    throw new ConfigError(`${source} is not a kirbege baseline (expected {"format": "kirbege-baseline", "version": 1, ...}). Create one with --update-baseline.`);
  }
  for (const [name, s] of Object.entries(b.scenarios)) {
    if (!s || typeof s !== 'object' || typeof s.customers !== 'object' || s.customers === null) {
      throw new ConfigError(`${source}: scenario "${name}" is malformed`);
    }
    if (s.events !== undefined && (typeof s.events !== 'object' || s.events === null || Object.values(s.events).some((n) => !Number.isInteger(n) || n < 0))) {
      throw new ConfigError(`${source}: scenarios["${name}"].events must map event states to whole numbers`);
    }
    for (const [cid, c] of Object.entries(s.customers)) {
      for (const f of ['currency', 'usage', 'billableUnits', 'total'] as const) {
        if (typeof c?.[f] !== 'string') throw new ConfigError(`${source}: scenarios["${name}"].customers["${cid}"].${f} must be a string`);
      }
    }
  }
  return b as Baseline;
}

/**
 * Compare a run against a baseline.
 * Only scenarios that were run (and did not error) are compared, so `--only` and broken
 * scenarios are not reported as removed. Scenarios deleted from the config are, when
 * `configScenarios` is given.
 */
export function compareBaseline(
  baseline: Baseline,
  run: RunResult,
  opts: {
    tolerancePercent?: number;
    /** All scenario names in the config; baseline scenarios not in this list are reported as removed. */
    configScenarios?: string[];
  } = {},
): BaselineComparison {
  const tolerance = opts.tolerancePercent ?? 0;
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new ConfigError(`tolerance must be a non-negative number, got ${tolerance}`);
  const current = createBaseline(run);
  const result: BaselineComparison = { changes: [], added: [], removed: [], regressions: 0, tolerancePercent: tolerance };

  for (const s of run.scenarios) {
    if (s.status === 'error') continue;
    const prev = baseline.scenarios[s.name];
    const now = current.scenarios[s.name]!;
    if (!prev) {
      result.added.push({ scenario: s.name });
      continue;
    }
    for (const cid of Object.keys(prev.customers).sort()) {
      if (!(cid in now.customers)) result.removed.push({ scenario: s.name, customer: cid });
    }
    // Event counts are exact: no tolerance makes one more duplicate or one more refused event acceptable.
    if (prev.events) {
      for (const state of [...new Set([...Object.keys(prev.events), ...Object.keys(now.events ?? {})])].sort()) {
        const before = prev.events[state] ?? 0;
        const after = now.events?.[state] ?? 0;
        if (before === after) continue;
        result.changes.push({ scenario: s.name, customer: BASELINE_EVENTS, field: state as EventStatus, previous: String(before), current: String(after), difference: `${after > before ? '+' : ''}${after - before}`, percent: null, regression: true });
      }
    }
    for (const [cid, c] of Object.entries(now.customers)) {
      const p = prev.customers[cid];
      if (!p) {
        result.added.push({ scenario: s.name, customer: cid });
        continue;
      }
      if (p.currency !== c.currency) {
        result.changes.push({ scenario: s.name, customer: cid, field: 'currency', previous: p.currency, current: c.currency, percent: null, regression: true });
      }
      for (const field of ['usage', 'billableUnits', 'total'] as const) {
        const before = new Decimal(p[field]);
        const after = new Decimal(c[field]);
        if (before.equals(after)) continue;
        const diff = after.minus(before);
        const dp = Math.max(before.decimalPlaces(), after.decimalPlaces(), (c[field].split('.')[1] ?? '').length);
        const percent = before.isZero() ? null : diff.dividedBy(before.abs()).times(100).toDecimalPlaces(2);
        const regression = percent === null || percent.abs().greaterThan(tolerance);
        const fmtDiff = diff.toFixed(dp);
        result.changes.push({
          scenario: s.name,
          customer: cid,
          field,
          previous: p[field],
          current: c[field],
          difference: fmtDiff.startsWith('-') ? fmtDiff : `+${fmtDiff}`,
          percent: percent === null ? null : `${percent.isNegative() ? '' : '+'}${percent.toFixed(2)}`,
          regression,
        });
      }
    }
  }
  if (opts.configScenarios) {
    const inConfig = new Set(opts.configScenarios);
    for (const name of Object.keys(baseline.scenarios)) if (!inConfig.has(name)) result.removed.push({ scenario: name });
  }
  result.regressions = result.changes.filter((c) => c.regression).length;
  return result;
}

export function formatBaselineText(cmp: BaselineComparison, opts: { color?: boolean; source?: string } = {}): string {
  const paint = (code: string, t: string): string => (opts.color ? `\x1b[${code}m${t}\x1b[0m` : t);
  if (!cmp.changes.length && !cmp.added.length && !cmp.removed.length) {
    return `Baseline: no changes${opts.source ? ` vs ${opts.source}` : ''}.\n`;
  }
  const out = [`Baseline changes${opts.source ? ` vs ${opts.source}` : ''}:`];
  for (const c of cmp.changes) {
    const mark = c.regression ? paint('31', '✗') : paint('33', '~');
    const delta = c.difference ? ` (${c.difference}${c.percent ? `, ${c.percent}%` : c.customer === BASELINE_EVENTS ? '' : ', from zero'})` : '';
    out.push(`  ${mark} ${c.scenario} › ${c.customer} ${c.field}: ${c.previous} → ${c.current}${delta}`);
  }
  for (const a of cmp.added) out.push(`  ${paint('32', '+')} ${a.customer ? `${a.scenario} › ${a.customer}` : `scenario "${a.scenario}"`} is new (not in baseline)`);
  for (const r of cmp.removed) out.push(`  ${paint('2', '-')} ${r.customer ? `${r.scenario} › ${r.customer}` : `scenario "${r.scenario}"`} is in the baseline but was not produced`);
  if (cmp.regressions) {
    out.push(
      `${cmp.regressions} change(s) exceed the ${cmp.tolerancePercent}% tolerance. If intended, accept them with --update-baseline.`,
    );
  } else if (cmp.changes.length) {
    out.push(`All changes are within the ${cmp.tolerancePercent}% tolerance.`);
  }
  return `${out.join('\n')}\n`;
}

