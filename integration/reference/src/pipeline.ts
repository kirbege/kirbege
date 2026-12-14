/**
 * The simulated billing pipeline: it reads its own copy of the usage bus, maps accounts to Stripe test-mode customers,
 * and sends one Stripe meter event per usage event, with the idempotency key as the identifier. Faults make it
 * misbehave the way real pipelines do. What it sends is written as a send log in `kirbege record` format, which is
 * what the recorder would have captured in front of a real pipeline.
 */
import { CONTRACT } from './contract.js';
import type { Fault } from './faults.js';
import { customerByAccount, iso, ms, PERIOD, type UsageEvent } from './model.js';
import { child } from './prng.js';

export interface Submission {
  identifier: string;
  /** The idempotency key of the usage it carries (the identifier, unless a fault changed it). */
  usageKey: string;
  eventName: string;
  stripeCustomer: string;
  value: string;
  /** Unix seconds: the usage time. */
  timestamp: number;
  sentAt: string;
}

export interface Injection {
  fault: Fault;
  /** The idempotency keys of the usage events the fault touched (empty for invoice faults). */
  keys: string[];
}

export interface PipelineResult {
  submissions: Submission[];
  injected: Injection[];
}

const SEND_DELAY_MS = 2000;

/** Picks `count` events deterministically from the candidates. */
function choose(seed: number, fault: Fault, candidates: UsageEvent[], count: number): UsageEvent[] {
  const r = child(seed, `fault:${fault.kind}:${fault.customer}`);
  const pool = [...candidates].sort((a, b) => a.idempotencyKey.localeCompare(b.idempotencyKey));
  if (pool.length < count) throw new Error(`fault ${fault.kind}: only ${pool.length} candidate events for ${fault.customer}`);
  const out: UsageEvent[] = [];
  while (out.length < count) out.push(pool.splice(r.int(0, pool.length - 1), 1)[0]!);
  return out;
}

export function runPipeline(bus: readonly UsageEvent[], faults: readonly Fault[], seed: number): PipelineResult {
  const end = ms(PERIOD.end);
  const start = ms(PERIOD.start);
  // First emissions only, for choosing which events a fault touches (a retry carries the same key).
  const firsts = new Map<string, UsageEvent>();
  for (const e of bus) if (!firsts.has(e.idempotencyKey)) firsts.set(e.idempotencyKey, e);
  const ordinary = (e: UsageEvent) => e.billable && ms(e.timestamp) >= start && ms(e.timestamp) < end && ms(e.receivedAt) < end;

  const injected: Injection[] = [];
  const drop = new Set<string>();
  const dup = new Set<string>();
  const reattribute = new Map<string, string>();
  const multiply = new Map<string, number>();
  const delay = new Map<string, string>();
  const billAnyway = new Set<string>();
  const skew = new Map<string, number>();
  const shareWith = new Map<string, string>();
  const runKey = (computeKey: string) => computeKey.replace(/:compute$/, ':run');
  for (const f of faults) {
    if (f.kind === 'wrong_price' || f.kind === 'missing_credit' || f.kind === 'unexpected_charge' || f.kind === 'wrong_tier_mode') { injected.push({ fault: f, keys: [] }); continue; }
    const meter = f.kind === 'failed_job_billed' ? 'trigger_task_runs' : f.kind === 'shared_identifier' ? 'trigger_compute_seconds' : f.meter;
    const of = [...firsts.values()].filter((e) => e.customerId === f.customer && e.eventType === meter);
    const picked = f.kind === 'failed_job_billed'
      ? choose(seed, f, of.filter((e) => !e.billable && ms(e.timestamp) >= start && ms(e.timestamp) < end), f.count)
      : f.kind === 'too_old_backfill'
        ? choose(seed, f, of.filter((e) => ordinary(e) && ms(e.timestamp) < ms(f.before)), f.count)
        // Only runs whose run event is billed: its identifier is the one the compute event collides with.
        : f.kind === 'shared_identifier'
          ? choose(seed, f, of.filter((e) => ordinary(e) && firsts.get(runKey(e.idempotencyKey))?.billable === true), f.count)
          : choose(seed, f, of.filter(ordinary), f.count);
    const keys = picked.map((e) => e.idempotencyKey);
    injected.push({ fault: f, keys });
    for (const k of keys) {
      if (f.kind === 'missing_events') drop.add(k);
      else if (f.kind === 'duplicate_events') dup.add(k);
      else if (f.kind === 'wrong_customer') reattribute.set(k, f.to);
      else if (f.kind === 'wrong_quantity') multiply.set(k, f.factor);
      else if (f.kind === 'late_events') delay.set(k, f.sentAt);
      else if (f.kind === 'failed_job_billed') billAnyway.add(k);
      else if (f.kind === 'too_old_backfill') delay.set(k, f.sentAt);
      else if (f.kind === 'clock_skew') skew.set(k, f.aheadMinutes);
      else if (f.kind === 'shared_identifier') shareWith.set(k, runKey(k));
    }
  }

  const submissions: Submission[] = [];
  const retried = new Set<string>();
  for (const e of bus) {
    const k = e.idempotencyKey;
    if (!e.billable && !billAnyway.has(k)) continue;
    if (drop.has(k)) continue;
    const account = reattribute.get(k) ?? e.customerId;
    const customer = customerByAccount.get(account);
    if (!customer) continue;
    const value = multiply.has(k) ? scale(e.quantity, multiply.get(k)!) : e.quantity;
    // A shared identifier's compute event goes out a second after its run event, which Stripe keeps.
    const sentAt = delay.get(k) ?? iso(ms(e.receivedAt) + SEND_DELAY_MS + (shareWith.has(k) ? 1000 : 0));
    // A fast clock dates the event when the pipeline thinks it is: ahead of the real sending time.
    const timestamp = skew.has(k) ? Math.floor((ms(sentAt) + skew.get(k)! * 60_000) / 1000) : Math.floor(ms(e.timestamp) / 1000);
    const sub: Submission = { identifier: shareWith.get(k) ?? k, usageKey: k, eventName: CONTRACT[e.eventType].eventName, stripeCustomer: customer.stripe, value, timestamp, sentAt };
    submissions.push(sub);
    if (dup.has(k) && !retried.has(k)) {
      // A retry after a timeout that builds a fresh identifier instead of reusing the key.
      retried.add(k);
      submissions.push({ ...sub, identifier: `${k}-retry-1`, sentAt: iso(ms(sentAt) + 45_000) });
    }
  }
  submissions.sort((a, b) => ms(a.sentAt) - ms(b.sentAt) || a.identifier.localeCompare(b.identifier));
  return { submissions, injected };
}

/** A decimal string times a whole number, exactly. */
function scale(q: string, factor: number): string {
  const [i, f = ''] = q.split('.');
  const digits = BigInt(i! + f) * BigInt(factor);
  if (!f) return digits.toString();
  const s = digits.toString().padStart(f.length + 1, '0');
  const frac = s.slice(-f.length).replace(/0+$/, '');
  return `${s.slice(0, -f.length)}${frac ? `.${frac}` : ''}`;
}

/**
 * The send log, one JSON line per request, in the shape `kirbege record` writes for Stripe meter events. With
 * `answers` (Stripe's HTTP status per submission), each line carries the outcome and status, as the recorder writes
 * them; without, the requests alone.
 */
export function recordingJsonl(subs: readonly Submission[], answers?: readonly number[]): string {
  return subs.map((s, i) => JSON.stringify({
    provider: 'stripe', sentAt: s.sentAt,
    ...(answers ? { outcome: answers[i]! < 300 ? 'accepted' : 'rejected', status: answers[i]! } : {}),
    body: { event_name: s.eventName, identifier: s.identifier, timestamp: String(s.timestamp), payload: { stripe_customer_id: s.stripeCustomer, value: s.value } },
  })).join('\n') + '\n';
}
