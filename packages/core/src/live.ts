/**
 * Billing assertions from inside an application's own tests: the recording server evaluates what it has
 * recorded so far with the scenario file's meter and plans, and a test asserts on the result. The assertion
 * then lives next to the code that produced the traffic, in any language.
 *
 * Exactly the same evaluation as a scenario with `eventsFile`: the recorded events go through runScenario.
 */
import { ConfigError, meterNames, parseTestFile, type ScenarioDef, type TestFile } from './config.js';
import { recordingProvider, type RecordedEvent } from './recorded.js';
import { formatText } from './report.js';
import { runScenario, type ScenarioResult } from './scenario.js';

/** With no period given, every recorded event belongs to it: the whole session is one billing period. */
export const OPEN_PERIOD = { start: '1970-01-01T00:00:00Z', end: '9999-01-01T00:00:00Z' } as const;

export interface CheckOptions {
  /** Plan to price with. Default: the file's only plan. */
  plan?: string;
  period?: { start: string; end: string };
  /** Same shape as a scenario's `expect`. Omit to just compute the bill. */
  expect?: unknown;
  name?: string;
  /** Credit balance per customer, in major units, as in a scenario. */
  credits?: unknown;
  /** Meter settings for this check only, as a scenario's `meter` (the profile cannot differ from the recording's). */
  meter?: unknown;
  /**
   * Which meter to check, by event name, when the file lists several (`dimension: { key: event_name, plans }`).
   * Default: the file's `meter.eventName`. Its plan is the one the dimension maps it to.
   */
  eventName?: string;
}

export interface CustomerBill {
  usage: string;
  billableUnits: string;
  total: string;
  currency: string;
}

export interface CheckResult {
  passed: boolean;
  plan: string;
  period: { start: string; end: string };
  customers: Record<string, CustomerBill>;
  events: ScenarioResult['eventCounts'];
  /** Events that were not counted, with the reason. */
  notCounted: { id: string; customer: string; status: string; message: string }[];
  mismatches: ScenarioResult['mismatches'];
  hints: string[];
  /** The same text `kirbege run` prints for this scenario, for a test's failure message. */
  report: string;
}

export function checkRecordedEvents(file: TestFile, events: RecordedEvent[], opts: CheckOptions = {}): CheckResult {
  const plans = Object.keys(file.plans);
  const meters = meterNames(file);
  const eventName = opts.eventName ?? file.meter.eventName;
  if (opts.eventName !== undefined && !meters.includes(eventName)) {
    throw new ConfigError(`Unknown meter "${eventName}". The file's meters: ${meters.join(', ')}${meters.length === 1 ? ' (list more under dimension: { key: event_name, plans })' : ''}`);
  }
  const plan = opts.plan ?? (file.dimension?.key === 'event_name' ? file.dimension.plans[eventName] : undefined) ?? (plans.length === 1 ? plans[0]! : undefined);
  if (plan === undefined && plans.length === 0) throw new ConfigError('The file defines no plan: add one under plans');
  if (plan === undefined) throw new ConfigError(`Several plans are defined (${plans.join(', ')}); say which one with plan`);
  if (!(plan in file.plans)) throw new ConfigError(`Unknown plan "${plan}". Defined plans: ${plans.join(', ')}`);
  const period = opts.period ?? OPEN_PERIOD;
  const name = opts.name ?? 'recorded usage';
  const overrides = (opts.meter ?? {}) as { profile?: string };
  // The recording's own provider judges it: used when the file names no profile, refused when it names another.
  let provider: string | undefined;
  try {
    provider = recordingProvider(events, overrides.profile ?? file.meter.profile, 'the recording');
  } catch (err) {
    throw new ConfigError((err as Error).message);
  }

  // Validated exactly like a scenario in a file, so `expect` mistakes get the same messages.
  const scenario = {
    name,
    plan,
    period,
    meter: { ...overrides, ...(provider !== undefined ? { profile: provider } : {}), ...(eventName !== file.meter.eventName ? { eventName } : {}) },
    ...(opts.credits !== undefined ? { credits: opts.credits } : {}),
    events: events.map(({ provider: _provider, timeAssumed: _timeAssumed, scope: _scope, ...e }) => ({ ...e })),
    expect: opts.expect ?? { events: {} },
  };
  const parsed = parseTestFile({ version: 1, meter: file.meter, plans: file.plans, ...(file.dimension ? { dimension: file.dimension } : {}), scenarios: [scenario] }, 'expectation');
  const result = runScenario(parsed, parsed.scenarios[0] as ScenarioDef);
  if (result.status === 'error') throw new ConfigError(result.error ?? 'the recorded events could not be evaluated');

  const customers: Record<string, CustomerBill> = {};
  for (const c of result.customers) {
    customers[c.customerId] = { usage: c.usage, billableUnits: c.invoice.billableUnits, total: c.invoice.total, currency: c.invoice.currency };
  }
  return {
    passed: result.status === 'passed',
    plan,
    period: { ...period },
    customers,
    events: result.eventCounts,
    notCounted: result.outcomes.filter((o) => o.status !== 'counted').map((o) => ({ id: o.eventId, customer: o.customerId, status: o.status, message: o.message })),
    mismatches: result.mismatches,
    hints: result.hints,
    report: formatText({ scenarios: [result], passed: result.status === 'passed' ? 1 : 0, failed: result.status === 'failed' ? 1 : 0, errored: 0 }),
  };
}
