import { Decimal } from './decimal.js';
import { calculateInvoice, type Invoice } from '@kirbege/pricing-engine';
import { ConfigError, meterNames, resolveMeter, resolvePlan, type ScenarioDef, type TestFile } from './config.js';
import { processEvents, type EventOutcome, type EventStatus, type UsageEvent } from './meter.js';

/** An event's quantity as an exact decimal, or null when it is not a finite number (the meter refuses those). */
function quantityOf(q: unknown): Decimal | null {
  try {
    const d = new Decimal(q as string | number | Decimal);
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

export interface Mismatch {
  /** e.g. "customers.cus_1.total" or "events.duplicate" */
  path: string;
  expected: string;
  actual: string;
  /** actual − expected, for numeric amounts. */
  difference?: string;
}

export interface CustomerResult {
  customerId: string;
  usage: string;
  invoice: Invoice;
}

export interface ScenarioResult {
  name: string;
  description?: string;
  plan: string;
  status: 'passed' | 'failed' | 'error';
  /** Set when status = 'error' (the scenario could not be evaluated). */
  error?: string;
  customers: CustomerResult[];
  outcomes: EventOutcome[];
  eventCounts: Record<EventStatus, number>;
  mismatches: Mismatch[];
  /** Human-readable explanations of likely causes, when the scenario failed. */
  hints: string[];
  durationMs: number;
}

export interface RunResult {
  scenarios: ScenarioResult[];
  passed: number;
  failed: number;
  errored: number;
}

const STATUSES: EventStatus[] = ['counted', 'duplicate', 'rejected', 'outside_period', 'late', 'cancelled', 'adjustment', 'superseded'];

function decimalEquals(a: string | number, b: string | number): boolean {
  try {
    return new Decimal(String(a)).equals(new Decimal(String(b)));
  } catch {
    return String(a) === String(b);
  }
}

const decimalsIn = (s: string): number => (s.includes('.') ? s.split('.')[1]!.length : 0);

function difference(actual: string, expected: string | number): string | undefined {
  try {
    const a = new Decimal(actual);
    const e = new Decimal(String(expected));
    // Keep the precision the user is looking at, e.g. "2.00" - "1.40" → "+0.60".
    const d = a.minus(e).toFixed(Math.max(a.decimalPlaces(), e.decimalPlaces(), decimalsIn(actual), decimalsIn(String(expected))));
    return d.startsWith('-') ? d : `+${d}`;
  } catch {
    return undefined;
  }
}

function toEvents(s: ScenarioDef, meterEventName: string): UsageEvent[] {
  return s.events.map((e) => {
    const ev: UsageEvent = {
      id: e.id,
      eventName: e.eventName ?? s.defaults?.eventName ?? meterEventName,
      customerId: e.customer ?? s.defaults?.customer ?? '(correction)',
      quantity: e.quantity ?? 1,
      timestamp: e.timestamp,
    };
    if (e.receivedAt !== undefined) ev.receivedAt = e.receivedAt;
    if (e.idempotencyKey !== undefined) ev.idempotencyKey = e.idempotencyKey;
    if (e.batch !== undefined) ev.batch = e.batch;
    if (e.cancels !== undefined) ev.cancels = e.cancels;
    if (e.metadata !== undefined) ev.metadata = e.metadata;
    return ev;
  });
}

function buildHints(s: ScenarioDef, events: UsageEvent[], outcomes: EventOutcome[], mismatches: Mismatch[]): string[] {
  const hints: string[] = [];
  const usageTooHigh = mismatches.some((m) => /usage$|billableUnits$/.test(m.path) && m.difference?.startsWith('+'));
  const usageTooLow = mismatches.some((m) => /usage$|billableUnits$/.test(m.path) && m.difference?.startsWith('-'));
  const usageMismatch = mismatches.some((m) => /usage$|billableUnits$/.test(m.path));
  const totalMismatch = mismatches.some((m) => m.path.endsWith('total'));

  if (usageTooHigh || totalMismatch) {
    // Same customer + quantity + timestamp but different identifiers → likely an un-deduplicated retry.
    const groups = new Map<string, string[]>();
    events.forEach((e, i) => {
      if (outcomes[i]?.status !== 'counted') return;
      const k = `${e.customerId}|${String(e.quantity)}|${e.timestamp}`;
      groups.set(k, [...(groups.get(k) ?? []), e.id]);
    });
    for (const ids of groups.values()) {
      if (ids.length > 1) {
        hints.push(
          `Events ${ids.join(', ')} have the same customer, quantity and timestamp but different identifiers, so all were counted. ` +
            'If they are retries of one request, send the same idempotencyKey.',
        );
      }
    }
    // Retries usually carry a fresh timestamp. Same customer and quantity, a few minutes apart, different
    // identifiers, and the repeats account EXACTLY for a customer's excess usage: report them as likely retries.
    const RETRY_MS = 5 * 60_000;
    for (const m of mismatches) {
      const match = /^(?:customers\.(.+)\.)?usage$/.exec(m.path);
      if (!match || !m.difference?.startsWith('+')) continue;
      const customer = match[1] ?? events.find((_, i) => outcomes[i]?.status === 'counted')?.customerId;
      const excess = new Decimal(m.difference.slice(1));
      const counted = events
        .map((e, i) => ({ e, i, ts: Date.parse(e.timestamp) }))
        .filter(({ e, i }) => outcomes[i]?.status === 'counted' && e.customerId === customer)
        .sort((a, b) => a.ts - b.ts);
      const repeats: { first: string; again: string; q: Decimal; gap: number }[] = [];
      counted.forEach((c, i) => {
        const prev = counted.slice(0, i).reverse().find((p) => String(p.e.quantity) === String(c.e.quantity) && c.ts - p.ts <= RETRY_MS && p.ts !== c.ts);
        if (prev && (prev.e.idempotencyKey ?? prev.e.id) !== (c.e.idempotencyKey ?? c.e.id)) {
          repeats.push({ first: prev.e.id, again: c.e.id, q: quantityOf(c.e.quantity) ?? new Decimal(0), gap: Math.round((c.ts - prev.ts) / 1000) });
        }
      });
      const sum = repeats.reduce((acc, r) => acc.plus(r.q), new Decimal(0));
      if (repeats.length && sum.eq(excess)) {
        hints.push(
          `${customer}'s excess of ${m.difference.slice(1)} equals ${repeats.length === 1 ? 'one event that repeats' : `${repeats.length} events that repeat`} an earlier quantity seconds later under a new identifier: ` +
            `${repeats.map((r) => `${r.again} (repeats ${r.first}, ${r.gap}s later)`).join(', ')}. ` +
            'If these are retries, the identifier must stay the same across attempts.',
        );
      }
    }
    for (const o of outcomes) {
      if (o.dedupeWindowExpiredFor) {
        hints.push(`Event ${o.eventId} reused the identifier of ${o.dedupeWindowExpiredFor} but arrived after the dedupe window, so it was counted twice.`);
      }
    }
  }
  const unexpected = mismatches.filter((m) => /^customers\.[^.]+$/.test(m.path));
  if (unexpected.length) {
    hints.push(`Usage was attributed to customer(s) not listed in expect.customers: ${unexpected.map((m) => m.path.slice('customers.'.length)).join(', ')}. Check how events map to customers.`);
  }
  if (usageTooLow || totalMismatch || unexpected.length) {
    const by = (st: EventStatus) => outcomes.filter((o) => o.status === st);
    const late = by('late');
    if (late.length) hints.push(`${late.length} event(s) arrived after the period's billing cutoff and were not billed: ${late.map((o) => o.eventId).join(', ')}.`);
    const outside = by('outside_period');
    if (outside.length) {
      hints.push(`${outside.length} event(s) fall outside [${s.period.start}, ${s.period.end}) — the period end is exclusive: ${outside.map((o) => o.eventId).join(', ')}.`);
    }
    const rejected = by('rejected');
    for (const o of rejected) hints.push(`Event ${o.eventId} was rejected: ${o.message}.`);
    const dup = by('duplicate');
    for (const o of dup.filter((d) => d.duplicateOfCustomer)) {
      hints.push(
        `Event ${o.eventId} (customer ${o.customerId}) reused an identifier already sent for customer ${o.duplicateOfCustomer}, so its usage was dropped. ` +
          'Identifiers are unique across the whole account: include something customer-specific in them.',
      );
    }
    if (dup.length && usageTooLow) {
      hints.push(`${dup.length} event(s) were dropped as duplicates: ${dup.map((o) => `${o.eventId} (repeats ${o.duplicateOf})`).join(', ')}. Distinct requests need distinct identifiers.`);
    }
    for (const o of by('cancelled')) hints.push(`Event ${o.eventId} was cancelled by correction ${o.cancelledBy}, so its usage is not billed.`);
    const replaced = by('superseded');
    if (replaced.length) hints.push(`${replaced.length} event(s) were replaced by a later event in the same window: the meter keeps one event per customer and window (meter.eventTimeWindow). Send one total per window, or remove the window from the meter: ${replaced.map((o) => `${o.eventId} (kept: ${o.supersededBy})`).join(', ')}.`);
  }
  // Missing usage: a shortfall that no dropped event accounts for was never sent at all (revenue leakage).
  for (const m of mismatches) {
    const match = /^(?:customers\.(.+)\.)?usage$/.exec(m.path);
    if (!match || !m.difference?.startsWith('-')) continue;
    const customer = match[1] ?? events.find((e) => e.cancels === undefined)?.customerId;
    const shortfall = new Decimal(m.difference.slice(1));
    const dropped = events.reduce((acc, e, i) => {
      const st = outcomes[i]?.status;
      const q = quantityOf(e.quantity);
      return e.customerId === customer && st !== 'counted' && st !== 'adjustment' && q ? acc.plus(q) : acc;
    }, new Decimal(0));
    if (shortfall.gt(dropped)) {
      const unexplained = shortfall.minus(dropped).toFixed();
      hints.push(
        dropped.gt(0)
          ? `Dropped events explain only ${dropped.toFixed()} of ${customer}'s shortfall of ${m.difference.slice(1)}; the other ${unexplained} was never sent to the provider (revenue leakage). Look for errors swallowed after retries ran out, or usage sent under another customer ID.`
          : `${customer}'s usage is ${m.difference.slice(1)} short and none of its events was dropped: that usage was never sent to the provider (revenue leakage). Look for errors swallowed after retries ran out, or usage sent under another customer ID.`,
      );
    }
  }
  if (totalMismatch && !usageMismatch) {
    hints.push('Usage matches but the amount does not: the difference comes from pricing (tiers, allowance, base fee, minimum, credits or rounding). Compare the invoice lines below.');
  }
  return hints;
}

export function runScenario(file: TestFile, s: ScenarioDef): ScenarioResult {
  const started = performance.now();
  const result: ScenarioResult = {
    name: s.name,
    plan: s.plan,
    status: 'passed',
    customers: [],
    outcomes: [],
    eventCounts: Object.fromEntries(STATUSES.map((st) => [st, 0])) as Record<EventStatus, number>,
    mismatches: [],
    hints: [],
    durationMs: 0,
  };
  if (s.description !== undefined) result.description = s.description;

  try {
    const meter = resolveMeter(file, s);
    const plan = resolvePlan(file, s.plan);
    const all = toEvents(s, meter.eventName);
    const processed = processEvents(meter, all, s.period);
    const { usageByCustomer } = processed;
    // Events of the file's other meters still take their identifiers (where the provider shares them across
    // meters), but they are those meters' events: this check neither counts them nor calls them refused.
    const siblings = new Set(meterNames(file).filter((n) => n !== meter.eventName));
    const mine = all.map((e) => !siblings.has(e.eventName));
    const events = all.filter((_, i) => mine[i]);
    const outcomes = processed.outcomes.filter((_, i) => mine[i]);
    result.outcomes = outcomes;
    for (const o of outcomes) result.eventCounts[o.status]++;

    // Bill every customer that has events or expectations (a customer with no usage still owes the base fee).
    const ids = new Set<string>([
      ...events.filter((e) => e.cancels === undefined).map((e) => e.customerId),
      ...Object.keys(s.expect.customers ?? {}),
      ...(s.defaults?.customer ? [s.defaults.customer] : []),
    ]);
    for (const customerId of [...ids].sort()) {
      const usage = usageByCustomer[customerId] ?? '0';
      if (new Decimal(usage).isNegative()) {
        throw new Error(`Customer ${customerId} has negative aggregated usage (${usage}); cannot price a negative quantity`);
      }
      const credits = s.credits?.[customerId];
      const invoice = calculateInvoice(plan, credits === undefined ? { usage } : { usage, credits });
      result.customers.push({ customerId, usage, invoice });
    }

    // Assertions
    const ex = s.expect;
    const customerExpectations: Record<string, { usage?: string | number; billableUnits?: string | number; total?: string | number }> = {};
    if (ex.customers) Object.assign(customerExpectations, ex.customers);
    if (ex.usage !== undefined || ex.billableUnits !== undefined || ex.total !== undefined) {
      if (result.customers.length !== 1) {
        throw new Error(
          `expect.usage/total shorthand needs exactly one customer, but this scenario bills ${result.customers.length} (${result.customers.map((c) => c.customerId).join(', ')}). Use expect.customers.`,
        );
      }
      const only = { ...ex } as Record<string, unknown>;
      customerExpectations[result.customers[0]!.customerId] = Object.fromEntries(
        ['usage', 'billableUnits', 'total'].filter((k) => only[k] !== undefined).map((k) => [k, only[k]]),
      );
    }
    const shorthand = ex.customers === undefined;
    for (const [customerId, exp] of Object.entries(customerExpectations)) {
      const actual = result.customers.find((c) => c.customerId === customerId)!;
      const prefix = shorthand ? '' : `customers.${customerId}.`;
      const check = (field: string, expected: string | number | undefined, value: string): void => {
        if (expected === undefined || decimalEquals(value, expected)) return;
        const m: Mismatch = { path: `${prefix}${field}`, expected: String(expected), actual: value };
        const diff = difference(value, expected);
        if (diff !== undefined) m.difference = diff;
        result.mismatches.push(m);
      };
      check('usage', exp.usage, actual.usage);
      check('billableUnits', exp.billableUnits, actual.invoice.billableUnits);
      check('total', exp.total, actual.invoice.total);
    }
    // Attribution: with an explicit customer list, usage booked to anyone else is a failure.
    if (ex.customers) {
      for (const c of result.customers) {
        if (!(c.customerId in ex.customers) && !new Decimal(c.usage).isZero()) {
          result.mismatches.push({ path: `customers.${c.customerId}`, expected: 'not billed (not in expect.customers)', actual: `usage ${c.usage}, total ${c.invoice.total}` });
        }
      }
    }
    for (const [id, expected] of Object.entries(ex.eventStatus ?? {})) {
      const actual = events.map((e, i) => (e.id === id ? outcomes[i]!.status : null)).filter((x): x is EventStatus => x !== null);
      const want = Array.isArray(expected) ? expected : [expected];
      if (want.length !== actual.length || want.some((w, i) => w !== actual[i])) {
        result.mismatches.push({ path: `eventStatus.${id}`, expected: want.join(', '), actual: actual.join(', ') });
      }
    }
    for (const [st, expected] of Object.entries(ex.events ?? {})) {
      const value = result.eventCounts[st as EventStatus];
      if (expected !== undefined && value !== expected) {
        result.mismatches.push({ path: `events.${st}`, expected: String(expected), actual: String(value) });
      }
    }

    if (result.mismatches.length) {
      result.status = 'failed';
      result.hints = buildHints(s, events, outcomes, result.mismatches);
    }
  } catch (err) {
    result.status = 'error';
    result.error = (err as Error).message;
  }
  result.durationMs = Math.round(performance.now() - started);
  return result;
}

export function runTestFile(file: TestFile, opts: { only?: string[] } = {}): RunResult {
  if (file.scenarios.length === 0) {
    // Passing with nothing checked would be a green build that proves nothing.
    throw new ConfigError('The file has no scenarios to run. It can still configure `kirbege record --config` (assertions in your own tests) and `kirbege drift`.');
  }
  const selected = opts.only?.length ? file.scenarios.filter((s) => opts.only!.includes(s.name)) : file.scenarios;
  const scenarios = selected.map((s) => runScenario(file, s));
  return {
    scenarios,
    passed: scenarios.filter((s) => s.status === 'passed').length,
    failed: scenarios.filter((s) => s.status === 'failed').length,
    errored: scenarios.filter((s) => s.status === 'error').length,
  };
}
